import { changeQueue, queueBinding } from './turn-queue';
import { unlinkSync } from 'node:fs';
import { join, posix, win32 } from 'node:path';
import { defaultConfirmationTimeoutSeconds, defaultTools, delegatedTools, discoverTools, targetKey, validateTools } from '../tool-selection';
import { browseDirectories, inspectEnvironment, sameHost } from '../projects';
import type { ChatMessage, ProviderEnvironment, ProviderList, Run, ToolTarget } from '../view-types';
import { ConversationStore, digest, now, pending, stable, type Call, type ChannelImage } from './store';
import { DELEGATION_REQUEST_PREFIX, MAX_ACTIVE_CHILDREN, MAX_CHILDREN_PER_RUN, MAX_DELEGATION_DEPTH,
  delegationError, delegationInput, type DelegatedConversation, type Delegation, type DelegationInput } from './delegations';

const refusalCodes = new Set(['invalid', 'forbidden', 'conflict', 'not_found', 'unavailable', 'failed']);
const missingRunRetryMs = 10_000;
export type TranscriptRecord = { id?: string; [field: string]: unknown };
type TranscriptSnapshot = {
  baseline?: TranscriptRecord[]; transcript?: TranscriptRecord[]; rawTail?: TranscriptRecord[];
  gaps?: { reason: string; message: string }[];
};
export function mergeTranscript(run: TranscriptSnapshot, incoming: TranscriptRecord[]) {
  const first = incoming[0];
  if (first?.kind === 'text' && first.at === '' && (first.id === 'pi:transcript-tail-truncated' ||
    (first.id === undefined && typeof first.text === 'string' && first.text.startsWith('[Pi transcript gap] ') &&
      first.text.includes('inspected items omitted from this bounded tail.')))) {
    incoming = incoming.slice(1);
    run.gaps ??= [];
    if (!run.gaps.some(gap => gap.reason === 'transcript_tail_truncated')) {
      run.gaps.push({ reason: 'transcript_tail_truncated', message: '本次只读取了最近一段对话记录。' });
    }
  }
  if (incoming.every(item => typeof item.id === 'string')) {
    const baseline = new Set((run.baseline ?? []).map(item => item.id));
    const saved = run.transcript ?? [];
    const positions = new Map(saved.map((item, index) => [item.id, index]));
    const updates = new Map(incoming.filter(item => !baseline.has(item.id)).map(item => [item.id!, item]));
    const before = new Map<string, TranscriptRecord[]>();
    const appended: TranscriptRecord[] = [];
    let pending: TranscriptRecord[] = [];
    for (const [id, item] of updates) {
      const index = positions.get(id);
      if (index === undefined) { pending.push(item); continue; }
      // Structured items carry a provider order. A new segment may settle before an already known tool.
      for (const candidate of pending) {
        if (candidate.kind === 'user' || typeof candidate.messageId === 'string') {
          const items = before.get(id) ?? [];
          items.push(candidate);
          before.set(id, items);
        } else appended.push(candidate);
      }
      pending = [];
    }
    run.transcript = [...saved.flatMap(item => item.id === undefined ? [item] : [...(before.get(item.id) ?? []), updates.get(item.id) ?? item]), ...appended, ...pending];
    run.rawTail = incoming;
    return;
  }
  // Without stable IDs, a Provider snapshot cannot establish identity across reads.
  run.transcript = incoming;
  run.rawTail = incoming;
  run.gaps ??= [];
  if (!run.gaps.some(gap => gap.reason === 'missing_record_ids')) {
    run.gaps.push({ reason: 'missing_record_ids', message: 'Provider 未提供稳定记录标识，显示最近一次完整快照；无法确认跨次读取的历史连续性。' });
  }
}
export function attachRunUserInputs(run: Run, original: ChatMessage | undefined, messages: ChatMessage[]): Run {
  const transcript = run.transcript;
  if (!run.runId || !messages.length || !transcript?.some(item => item.kind === 'user')) return run;
  const initialDigest = original?.role === 'user' ? digest(original.text) : undefined;
  const pendingInputs = new Map<string, string[]>();
  for (const message of messages) {
    if (message.role !== 'user' || message.runId !== run.runId) continue;
    const inputDigest = digest(message.text);
    const queue = pendingInputs.get(inputDigest) ?? [];
    queue.push(message.id);
    pendingInputs.set(inputDigest, queue);
  }
  const startsWithInitial = !run.gaps?.length && transcript[0]?.kind === 'user' && transcript[0].inputDigest === initialDigest;
  const observed = new Map<string, number>();
  for (const item of startsWithInitial ? transcript.slice(1) : transcript) {
    if (item.kind === 'user') observed.set(item.inputDigest, (observed.get(item.inputDigest) ?? 0) + 1);
  }
  const matched = new Map([...pendingInputs].filter(([hash, ids]) =>
    (hash !== initialDigest || startsWithInitial) && observed.get(hash) === ids.length));
  return { ...run, transcript: transcript.map((item, index) => {
    if (item.kind !== 'user') return item;
    const { id, at, inputDigest } = item;
    const inputId = index === 0 && startsWithInitial ? undefined : matched.get(inputDigest)?.shift();
    return { kind: 'user', id, at, inputDigest, ...(inputId ? { inputId } : {}) };
  }) };
}

function projectLiveTranscript(run: TranscriptSnapshot, incoming: TranscriptRecord[]) {
  const saved = run.transcript ?? [];
  if (incoming.some(item => item.partial !== true && !item.id)) {
    const snapshot: TranscriptSnapshot = {};
    mergeTranscript(snapshot, incoming);
    return snapshot.transcript;
  }
  const savedIds = new Set(saved.map(item => item.id));
  const baselineIds = new Set(run.baseline?.map(item => item.id));
  const before = new Map<string, TranscriptRecord[]>();
  const outputs = new Map<string, string>();
  let partials: TranscriptRecord[] = [];
  for (const item of incoming) {
    if (item.partial === true) {
      if (!item.id || !savedIds.has(item.id) && !baselineIds.has(item.id)) partials.push(item);
      continue;
    }
    if (!item.id || !savedIds.has(item.id)) continue;
    if (item.kind === 'tool' && typeof item.output === 'string') outputs.set(item.id, item.output);
    if (partials.length) {
      before.set(item.id, partials);
      partials = [];
    }
  }
  return [...saved.flatMap(item => {
    if (!item.id) return [item];
    const output = outputs.get(item.id);
    return [...(before.get(item.id) ?? []), output === undefined ? item : { ...item, output }];
  }), ...partials];
}

export function committedTranscript<Item extends TranscriptRecord | NonNullable<Run['transcript']>[number]>(items: Item[]) {
  return items.filter(item => !('partial' in item && item.partial === true)).map(item => {
    if (item.kind !== 'tool' || typeof item.output !== 'string') return item;
    const { output: _, ...call } = item;
    return call;
  });
}

export class RunReconciler extends ConversationStore {
  private readonly toolSnapshots = new Map<string, TranscriptRecord[]>();
  private readonly outputByConversation = new Map<string, { runId: string; cursor: string; text: string; sequence: number; transcriptReadAt: number }>();
  liveOutput(id: string, runId?: string) {
    const output = this.outputByConversation.get(id);
    return output?.runId === runId ? output : undefined;
  }
  private readonly reads = new Map<string, symbol>();
  private readonly runReadRetry = new Map<string, number>();
  private invoking = new Map<string, Promise<void>>();
  runReadRetryAt(runId: string | undefined) {
    return runId ? this.runReadRetry.get(runId) ?? 0 : 0;
  }
  private delegationParent(runId: string) {
    const row = this.activeConversationForRun(runId);
    const c = row && this.work(JSON.parse(row.value).id);
    if (!c || c.active.ended || c.active.stopRequested) throw delegationError('forbidden', '委派需要当前活动的 Chat 父任务');
    if ((c.delegation?.depth ?? 0) + 1 > MAX_DELEGATION_DEPTH) throw delegationError('forbidden', '已达到最大子代理递归深度');
    return c;
  }
  async reserveDelegation(parentRunId: string, callId: string, callKey: string | undefined, input: DelegationInput, callbackDeadline: number) {
    const request = delegationInput(input);
    const prefix = `${DELEGATION_REQUEST_PREFIX}${digest(parentRunId).slice(0, 40)}:`;
    const key = `${prefix}${digest(callKey || callId)}`;
    const prior = () => {
      const c = this.created(key, true);
      if (!c) return null;
      const op = c.operations.find((item: any) => item.key === key);
      if (stable(op?.input) !== stable(request)) throw delegationError('conflict', '同一委派调用的请求不能改变');
      return c as DelegatedConversation;
    };
    const existing = prior();
    if (existing) return existing;
    const parent = this.delegationParent(parentRunId);
    const sourceProvider = parent.active.providerId;
    const explicitTarget = request.projectId || request.directory || request.nodeId;
    const authorized = explicitTarget ? this.projects().filter(item => item.allowDelegation && !item.archived &&
      (!request.nodeId || item.binding.hostId === request.nodeId)) : [];
    const project = request.projectId ? authorized.find(item => item.id === request.projectId) :
      authorized.find(item => item.id === parent.workspace?.projectId) ?? (request.nodeId && authorized.length === 1 ? authorized[0] : undefined);
    if (explicitTarget && !project) throw delegationError('forbidden', '请选择用户允许委派的项目');
    const requestedProvider = request.providerId ?? project?.defaults?.providerId;
    if (!sourceProvider) throw delegationError('unavailable', '父任务的提供方不可用');
    if (!project && parent.workspace?.locality === 'remote' && requestedProvider && requestedProvider !== sourceProvider) {
      throw delegationError('forbidden', '绑定远端目录的子代理必须继承父任务的提供方');
    }
    const call: Call = (target, args) => {
      const remaining = callbackDeadline - Date.now();
      if (remaining < 1000) throw delegationError('unavailable', '委派调用等待时间已结束');
      return this.call(target, args, { timeoutMs: remaining });
    };
    const provider = async (id: string) => {
      const { items }: ProviderList = await call('agent.providers', { id });
      const p = items.find(item => item.id === id);
      if (!p?.available || !p.capabilities.conversation) throw delegationError('unavailable', '子代理的提供方不可用');
      return p;
    };
    const source = await provider(sourceProvider);
    if (source.hash !== parent.active.hash || source.revision !== parent.active.revision) throw delegationError('conflict', '父任务的提供方版本已改变');
    let selected = requestedProvider && requestedProvider !== sourceProvider ? await provider(requestedProvider) : source;
    let environment: ProviderEnvironment | undefined;
    if (project && !requestedProvider) {
      const sourceEnvironment = await inspectEnvironment(call, source).catch(() => undefined);
      if (source.capabilities.restrictedDelegation && sameHost(project.binding, sourceEnvironment)) environment = sourceEnvironment;
      else {
        const { items }: ProviderList = await call('agent.providers', {});
        const candidates = await Promise.all(items.filter(item => item.id !== sourceProvider && item.available && item.capabilities.conversation &&
          item.capabilities.restrictedDelegation && Boolean(item.capabilities.remote) === (project.binding.locality === 'remote')).map(async item => ({
          item, environment: await inspectEnvironment(call, item).catch(() => undefined),
        })));
        const matches = candidates.filter(candidate => sameHost(project.binding, candidate.environment));
        if (matches.length !== 1) throw delegationError(matches.length ? 'conflict' : 'unavailable', '请指定项目节点上可用的受限提供方');
        ({ item: selected, environment } = matches[0]!);
      }
    }
    const providerId = selected.id;
    if (selected.capabilities.restrictedDelegation !== true) throw delegationError('unavailable', '所选提供方尚不支持受限委派');
    let target: { root: string; path: string; locality: 'local' | 'remote'; providerRevision: string } | undefined;
    if (project) {
      if (!selected.revision) throw delegationError('unavailable', '所选提供方未报告版本');
      environment ??= await inspectEnvironment(call, selected);
      if (!sameHost(project.binding, environment) || (request.nodeId && request.nodeId !== environment.hostId)) {
        throw delegationError('forbidden', '提供方不在获准的项目节点上');
      }
      const paths = environment.platform === 'win32' ? win32 : posix;
      const root = project.binding.path;
      const path = request.directory ?? root;
      if (!paths.isAbsolute(path)) throw delegationError('invalid', '委派需要绝对目录');
      const listing = await browseDirectories(call, selected, path);
      const delta = paths.relative(root, listing.currentPath);
      if (delta === '..' || delta.startsWith(`..${paths.sep}`) || paths.isAbsolute(delta)) {
        throw delegationError('forbidden', '委派目录必须位于获准项目内');
      }
      target = { root, path: listing.currentPath, locality: project.binding.locality, providerRevision: selected.revision };
    } else if (parent.workspace || providerId !== sourceProvider) {
      const environment = await inspectEnvironment(call, selected);
      const binding = parent.workspace ?? await inspectEnvironment(call, source);
      if (!sameHost(binding, environment) || !parent.workspace && binding.locality === 'remote' && binding.defaultCwd !== environment.defaultCwd) {
        throw delegationError('forbidden', '子代理必须使用父任务所在的节点和目录');
      }
    }
    const depth = (parent.delegation?.depth ?? 0) + 1;
    const selectedTools = (parent.active.settings?.tools ?? []) as ToolTarget[];
    const requested = new Set(request.tools.filter(tool => depth < MAX_DELEGATION_DEPTH || tool !== 'chat.delegate' && tool !== `${this.moduleId}.delegate`));
    const appTools = selectedTools.filter((tool): tool is Exclude<ToolTarget, string> => typeof tool !== 'string' && !tool.moduleId.startsWith('system:'));
    const unresolved = new Set<string>();
    for (const tool of requested) {
      if (selectedTools.some(target => targetKey(target) === tool)) continue;
      const [name, method] = tool.split('.') as [string, string];
      if (/^[a-z][a-z0-9-]{1,40}$/.test(name) && appTools.some(target => target.tool === method)) unresolved.add(name);
    }
    for (const name of unresolved) {
      const { items } = await call('modules.list', { name, limit: 1 });
      const identity = items.find((item: { name: string }) => item.name === name);
      if (identity) for (const target of appTools.filter(tool => tool.moduleId === identity.id)) {
        if (requested.has(`${name}.${target.tool}`)) requested.add(targetKey(target));
      }
    }
    // Only translate selectors present in the submitted settings. The kernel checks the actual bound tools and their policy.
    const tools = selectedTools.filter(target => requested.has(targetKey(target)) &&
      !(depth >= MAX_DELEGATION_DEPTH && (target === 'chat.delegate' || typeof target !== 'string' && target.moduleId === this.moduleId && target.tool === 'delegate')));
    return this.db.transaction(() => {
      const existing = prior();
      if (existing) return existing;
      const current = this.delegationParent(parentRunId);
      if (Date.now() >= callbackDeadline) throw delegationError('unavailable', '委派调用等待时间已结束');
      const count = this.db.query<{ count: number }, [string]>('SELECT count(*) AS count FROM create_requests WHERE request_key GLOB ?').get(`${prefix}*`)!.count;
      if (count >= MAX_CHILDREN_PER_RUN) throw delegationError('conflict', `每个父任务最多可委派 ${MAX_CHILDREN_PER_RUN} 个子代理`);
      const active = this.delegatedChildren(current.id).filter(child => (child.active as any)?.key === child.delegation.requestKey);
      if (active.length >= MAX_ACTIVE_CHILDREN) throw delegationError('conflict', `每个父会话最多可同时运行 ${MAX_ACTIVE_CHILDREN} 个子代理`);
      if (project && stable(this.project(project.id)) !== stable(project)) throw delegationError('conflict', '项目授权在委派期间已变更');
      const model = request.model ?? (providerId === sourceProvider ? current.active.settings?.model : undefined);
      const thinking = providerId === sourceProvider ? current.active.settings?.thinking : undefined;
      const c = this.create(providerId, [], key, true, false);
      if (project && target) c.workspace = { ...project.binding, path: target.path, projectId: project.id };
      else if (current.workspace) c.workspace = current.workspace;
      const createdAt = now();
      c.delegation = { parentConversationId: current.id, parentRunId, parentCallId: callId, parentCallKey: callKey,
        requestKey: key, batchId: request.batchId, depth, role: request.role, providerId, model,
        deadlineAt: new Date(Date.parse(createdAt) + request.timeoutSeconds * 1000).toISOString() } satisfies Delegation;
      c.title = request.role;
      c.titleExplicit = true;
      c.settings = { ...c.settings, model: model ?? '', thinking: thinking ?? '' };
      c.active = { key, status: 'queued', providerId, hash: selected.hash, revision: selected.revision,
        settings: structuredClone(c.settings), cursor: '', seen: [], events: [], interactions: [], transcript: [], baseline: [] };
      const snapshot = { draft: request.prompt, revision: -1, attachments: [] };
      const args = { parentRunId, delegationTimeoutSeconds: request.timeoutSeconds, providerId, prompt: request.prompt, lane: 'background', tools, kind: 'conversation',
        ...(target ? { delegationTarget: target } : {}),
        providerOptions: { ...(model ? { model } : {}), ...(thinking ? { thinking } : {}) } };
      c.messages.push({ id: key, role: 'user', text: request.prompt, attachments: [], at: createdAt });
      c.operations.push({ protocol: 'sync-agent-v2', applicationHash: this.version, key, kind: 'send', input: request,
        target: 'agent.run', args, status: 'prepared', snapshot, createdAt, errors: [] });
      return this.save(c) as DelegatedConversation;
    }).immediate();
  }
  async reconcileDelegation(id: string) {
    let c = this.get(id);
    const d = c.delegation as Delegation | undefined;
    if (!d || c.active?.key !== d.requestKey) return c;
    if (!d.stopReason && !c.active.ended && Date.parse(d.deadlineAt) <= Date.now()) {
      d.stopReason = 'timeout';
      this.save(c);
    }
    if (!c.active.runId) {
      const op = c.operations.find((item: any) => item.key === d.requestKey);
      if (!d.stopReason && op?.args?.delegationTarget) {
        const project = this.projects().find(item => item.id === c.workspace?.projectId);
        if (!project?.allowDelegation || project.archived || project.binding.path !== op.args.delegationTarget.root ||
            !sameHost(project.binding, c.workspace)) {
          d.stopReason = 'requested';
          this.save(c);
        }
      }
      if (!d.stopReason) await this.invoke(id, d.requestKey);
      else if (!this.invoking.has(stable([id, d.requestKey]))) {
        await this.recoverSend(id, d.requestKey, { requestKey: d.requestKey,
          ...(op.applicationHash && op.applicationHash !== this.version ? { sourceHash: op.applicationHash } : {}) });
      }
      c = this.get(id);
    }
    if (c.delegation.stopReason && c.active?.key === d.requestKey && c.active.runId && (!c.active.ended || c.active.stopRequested) && !c.active.stopConfirmed) {
      const runId = c.active.runId;
      return this.operate(id, `delegate-stop:${runId}`, 'stop', { runId });
    }
    return this.reconcile(id, false);
  }
  stopDelegation(id: string) {
    const c = this.get(id);
    if (c.delegation && c.active?.key === c.delegation.requestKey && !c.active.ended && !c.delegation.stopReason) {
      c.delegation.stopReason = 'requested';
      this.save(c);
    }
    return this.reconcileDelegation(id);
  }
  // Consumers requesting the entire domain object (e.g. channel integrations)
  // are distinct from Web and the background observer, which never need the archive.
  async operate(id: string, key: string, kind: string, input: any, channelImages?: ChannelImage[]) {
    return this.snapshot(await this.dispatch(id, key, kind, input, channelImages));
  }
  private snapshot(current: any) {
    const stored = this.get(current.id);
    if (stored.active && stored.active.runId === current.active?.runId) stored.active = current.active;
    return stored;
  }
  async dispatch(id: string, key: string, kind: string, input: any, channelImages?: ChannelImage[]) {
    try { return await this.perform(id, key, kind, input, undefined, undefined, channelImages); }
    catch (e: any) {
      const c = this.work(id, key);
      // No saved operation means perform never reached its external write. Record that proof.
      // Existing operations and storage/transport failures after dispatch are never recast as refusal.
      if (!key || c.operations.some((op: any) => op.key === key)) throw e;
      const error = { code: e.code ?? 'invalid', message: e.message ?? String(e), at: now() };
      c.operations.push({ protocol: 'sync-agent-v2', applicationHash: this.version, key, kind, input, sourceAdmission: this.observations.admission(id), status: 'rejected', stage: 'preflight', notAccepted: true, error: error.message, errorCode: error.code, errors: [error], createdAt: now() });
      return this.save(c);
    }
  }
  async advanceQueue(id: string) {
    const c = this.work(id);
    // A crash may leave a reserved turn without its receipt. Recover only the original key.
    const reserved = c.active?.key;
    if (reserved?.startsWith('queued:') && !c.active.runId && c.operations.some((op: any) => op.key === reserved && op.status === 'prepared')) {
      await this.invoke(id, reserved);
      return;
    }
    const q = c.queue;
    if (!q?.items.length || q.paused || c.active || c.operations.some(pending)) return;
    const head = q.items[0];
    const key = 'queued:' + digest(stable([id, head.id, q.version]));
    try {
      await this.perform(id, key, 'send', { queueSource: head.runId, snapshot: { draft: head.text, revision: -1, attachmentIds: [], settings: c.settings } },
        undefined, undefined, undefined, undefined, q.version);
    } catch (error) {
      const latest = this.metadata(id);
      if (latest.queue?.version !== q.version || latest.active) return;
      latest.queue.paused = true;
      latest.queue.error = error instanceof Error ? error.message : String(error);
      latest.queue.version++;
      this.save(latest);
    }
  }
  private async perform(id: string, key: string, kind: string, input: any,
    providers?: Awaited<ReturnType<Call>>, catalog?: any[], channelImages?: ChannelImage[], environment?: ProviderEnvironment, queueVersion?: number): Promise<ReturnType<ConversationStore['get']>> {
    let c = this.work(id, key);
    if (!key || key.length > 128) throw Error('需要稳定调用 key');
    const prior = c.operations.find((o: any) => o.key === key);
    if (prior) {
      if (queueVersion !== undefined || prior.kind === 'queue' && kind === 'queue' && stable(prior.input) === stable(input)) return c;
      if (stable(prior.input) !== stable(input) || prior.kind !== kind) throw Error('同一调用 key 的请求不能改变');
      if (pending(prior) && !(prior.kind === 'send' && key.startsWith('channel:'))) await this.invoke(id, key);
      return this.syncRun(id, false);
    }
    if (key.startsWith('queued:') && queueVersion === undefined) throw Error('无效的队列请求');
    if (kind === 'queue') {
      if ((input.action === 'resume' || input.action === 'add') && c.operations.some(pending)) throw Error('已有未确认请求，请先核对原请求');
      c.queue = changeQueue(c, key, input);
      c.operations.push({ key, kind, input, protocol: 'sync-agent-v2', status: 'succeeded', createdAt: now() });
      return this.save(c);
    }
    if (kind === 'send' && c.queue?.items.length && !c.queue.paused && queueVersion === undefined) throw Error('请先暂停或清空队列');
    if (queueVersion !== undefined && (!c.queue?.items.length || c.queue.version !== queueVersion || c.queue.paused ||
        c.queue.binding !== queueBinding(c) || c.archived)) throw Error('会话或配置已变化，请核对后继续队列');
    const independentControl = (kind === 'stop' || kind === 'message') && c.active?.runId;
    if (!independentControl && c.operations.some(pending)) throw Error('已有未确认请求，请先核对原请求');
    if (kind === 'send' && c.active) throw Error('已有任务或未读完记录，请先核对');
    if (kind !== 'send' && kind !== 'revoke-tool-allowances' && !c.active?.runId) throw Error('没有可控制的已知任务');
    let target = 'agent.run', args: any;
    let snapshot = { draft: c.draft, revision: c.revision, attachments: structuredClone(c.attachments) };
    if (kind !== 'send' && input.runId && input.runId !== c.active?.runId) throw Error('原任务已变化，不能将旧操作应用到下一轮');
    if (channelImages) snapshot = { draft: input.text, revision: -1, attachments: [] };
    if (kind === 'send' && input.snapshot) {
      const s = input.snapshot;
      if (typeof s.draft !== 'string' || !Array.isArray(s.attachmentIds) || !s.settings) throw Error('发送快照无效');
      const attachments = s.attachmentIds.map((id: string) => c.attachments.find((a: any) => a.id === id));
      if (attachments.some((a: any) => !a)) throw Error('原发送引用的图片已不在待发送列表，未启动任务');
      snapshot = { draft: s.draft, revision: s.revision, attachments };
    }
    let queuedMessage;
    if (kind === 'message' && c.active?.stopRequested) throw Error('正在停止');
    if (kind === 'message' && input.queueItemId !== undefined) {
      const q = c.queue;
      if (!input.runId || c.active.ended || c.archived || !q || q.binding !== queueBinding(c)) throw Error('会话或配置已变化，请核对后继续队列');
      const index = q.items.findIndex((item: { id: string }) => item.id === input.queueItemId);
      if (index < 0 || q.items[index].text !== input.text) throw Error('队列已变化，请核对后重试');
      queuedMessage = { index, item: q.items[index] };
      changeQueue(c, key, { action: 'remove', version: input.version, itemId: input.queueItemId });
    }
    if (kind === 'message') snapshot = { draft: input.text, revision: input.draftSnapshot?.revision ?? -1, attachments: [] };
    const sending = { ...c, ...snapshot, settings: { ...(input.snapshot?.settings ?? c.settings), confirmTools: c.settings.confirmTools,
      confirmationTimeoutSeconds: c.settings.confirmationTimeoutSeconds ?? defaultConfirmationTimeoutSeconds } };
    if (kind === 'send') {
      if (!sending.draft.trim() && !sending.attachments.length && !channelImages?.length) throw Error('请输入消息');
      // Older channel conversations inherited Chat's automatically selected tools. Channels use explicit selections.
      const autoTools = c.autoTools && !c.origin;
      if (c.autoTools && c.origin) sending.settings = {...sending.settings, tools: []};
      // Provider discovery yields. Re-enter against current conversation state before reserving a send.
      if (!providers) {
        const providerId = sending.settings.providerId;
        if (!providerId) throw Error('请先选择可用的对话提供方');
        const [available, tools] = await Promise.all([this.call('agent.providers', { id: providerId }),
          autoTools ? discoverTools(this.call) : undefined]);
        const provider = available.items.find((entry: any) => entry.id === providerId);
        if (c.workspace && !provider?.available) throw Error(`执行节点 ${c.workspace.hostName} 当前不可用`);
        const environment = c.workspace ? await inspectEnvironment(this.call, provider) : undefined;
        if (c.workspace?.worktree && (await browseDirectories(this.call, provider, c.workspace.path)).currentPath !== c.workspace.path)
          throw Error('工作树路径已变化，请检查目录');
        return this.perform(id, key, kind, input, available, tools, channelImages, environment, queueVersion);
      }
      if (catalog && autoTools) sending.settings = {...sending.settings, tools:defaultTools(catalog)};
      const p = providers.items.find((p: any) => p.id === sending.settings.providerId);
      if (!p?.available || !p.capabilities.conversation) {
        const previousId = sending.settings.providerId;
        if (previousId.startsWith('remote-') && (p ? !p.inspections?.some((entry: any) => entry.query === 'environment') : !previousId.endsWith('-pi'))) {
          throw Error(`远端提供方 ${previousId} 不可用，请在新会话选择对应主机的 Pi 提供方（${previousId}-pi）`);
        }
        throw Error('请先选择可用的对话提供方');
      }
      const expected = input.commandTarget;
      if (expected && (expected.providerId !== p.id || expected.hash !== p.hash || expected.revision !== p.revision ||
          expected.contextId !== c.context?.contextId || c.revision !== snapshot.revision || !p.inspections?.some((entry: any) =>
            entry.query === 'commands' && (entry.scope === 'run' && entry.version === 1 || entry.scope === 'provider' && entry.version === 2)))) throw Error('提供方或上下文已变化，请重新确认命令');
      const sessionCommands = p.inspections?.some((entry: any) => entry.query === 'commands' && entry.scope === 'provider' && entry.version === 2);
      const command = expected && sessionCommands ? /^\/([^\s/]+)(?:\s|$)/u.exec(sending.draft)?.[1] : undefined;
      if (expected && sessionCommands && (!command || !c.context || c.context.hash !== p.hash || c.context.revision !== p.revision))
        throw Error('命令需要有效的会话上下文');
      if (queueVersion !== undefined) {
        if (c.context && (c.context.hash !== p.hash || c.context.revision !== p.revision || c.context.applicationHash !== this.version)) throw Error('提供方或应用版本已变化');
        if (autoTools && stable(sending.settings.tools) !== stable(c.settings.tools)) throw Error('可用工具已变化，请核对设置');
        c.queue.items.shift();
        c.queue.version++;
      }
      if (c.workspace && !sameHost(c.workspace, environment)) throw Error('所选提供方不在此对话绑定的执行节点上');
      if (c.context && c.context.providerId !== p.id) {
        throw Error(channelImages ? '提供方已改变，请发送 /new 开始新会话。' : '提供方已改变，请新建会话');
      }
      if ((sending.attachments.length || channelImages?.length) && !p.capabilities.images) throw Error('此提供方不支持图片');
      validateTools(sending.settings.tools);
      if (channelImages?.length) {
        const attachments = [];
        try {
          for (const [index, image] of channelImages.entries()) attachments.push(this.storeImage(image, digest(stable([id, key, index]))));
        } catch (error) {
          for (const attachment of attachments) unlinkSync(join(this.content, attachment.file));
          throw error;
        }
        snapshot.attachments = sending.attachments = attachments;
      }
      const prompt = channelImages && (input.quote || input.quoteRef) ? [sending.draft, input.quote
        ? `Quoted message supplied with this input:\n${input.quote}` : `Quoted message reference supplied with this input: ${input.quoteRef}`].join('\n\n') : sending.draft;
      args = { providerId: p.id, ...(c.workspace?.locality === 'local' ? { cwd: c.workspace.path } : {}), ...(c.context ? { contextId: c.context.contextId } : {}), prompt, attachments: sending.attachments.map((a: any) => a.ref), lane: 'foreground', tools: delegatedTools(sending.settings), confirmationTimeoutSeconds: sending.settings.confirmationTimeoutSeconds, providerOptions: { ...(command && { command }), ...(c.workspace?.locality === 'remote' ? { remoteCwd: c.workspace.path } : {}), ...(sending.settings.model ? { model: sending.settings.model } : {}), ...(sending.settings.thinking ? { thinking: sending.settings.thinking } : {}) }, kind: 'conversation' };
      c.active = { key, status: '正在提交', liveTranscript: p.capabilities.liveTranscript === true, remote: p.capabilities.remote === true, incrementalOutput: p.capabilities.incrementalOutput === true, providerId: p.id, hash: p.hash, revision: p.revision, settings: structuredClone(sending.settings), cursor: '', seen: [], events: [], interactions: [], transcript: [], baseline: c.context?.transcript ?? [] };
    } else if (kind === 'stop') {
      target = 'agent.stop'; args = { runId: c.active.runId };
      if (c.queue?.items.length) { c.queue.paused = true; c.queue.version++; }
      c.active.stopRequested = true; c.active.status = '正在确认停止';
    } else if (kind === 'message') {
      if (!input.text?.trim()) throw Error('补充指令不能为空');
      target = 'agent.write'; args = { runId: c.active.runId, input: { kind: 'message', text: input.text } };
    } else if (kind === 'revoke-tool-allowances') {
      if (!c.context || input.contextId !== c.context.contextId) throw Error('会话执行上下文已变化');
      target = 'agent.write'; args = { contextId: c.context.contextId, input: { kind: 'clear-tool-allowances' } };
    } else if (kind === 'answer') {
      target = 'agent.write'; args = { runId: c.active.runId, input: { kind: 'answer', questionId: input.questionId, answer: input.answer } };
    } else throw Error('未知操作');
    const createdAt = now();
    if (kind === 'revoke-tool-allowances' && c.queue?.items.length) { c.queue.paused = true; c.queue.version++; }
    const sourceAdmission = this.observations.admission(id);
    if (kind === 'send') {
      args.turnSource = { conversationId: id, messageId: key, ...(sourceAdmission ? { admission: sourceAdmission } : {}),
        ...(channelImages && c.origin ? { channelModuleId: c.origin.moduleId } : {}) };
    }
    // Submission is a user fact even when the Provider later refuses the execution.
    // Preflight refusals above retain only the draft and a visible operation error.
    if (kind === 'send' || kind === 'message') c.messages.push({ id: key, role: 'user', text: snapshot.draft, attachments: snapshot.attachments, ...(kind === 'message' ? { runId: c.active.runId } : {}), at: createdAt });
    c.operations.push({ protocol: 'sync-agent-v2', applicationHash: this.version, key, kind, input, queuedMessage, target, args, sourceAdmission, status: 'prepared', snapshot, createdAt, errors: [] });
    const children = kind === 'stop' ? this.db.transaction(() => {
      this.save(c);
      return this.markChildStops(args.runId);
    }).immediate() : (this.save(c), []);
    await Promise.all([this.invoke(id, key), ...children.map(async child => {
      try { await this.reconcileDelegation(child.id); }
      catch (error) { console.error(JSON.stringify({ component: 'chat', event: 'child_stop_failed', id: child.id, error: String(error) })); }
    })]);
    return this.syncRun(id, false);
  }
  async invoke(id: string, key: string) {
    const identity = stable([id, key]);
    const running = this.invoking.get(identity);
    if (running) return running;
    const task = this.invokeOnce(id, key);
    this.invoking.set(identity, task);
    try { await task; } finally { this.invoking.delete(identity); }
  }
  private async invokeOnce(id: string, key: string) {
    let c = this.work(id, key), op = c.operations.find((o: any) => o.key === key);
    if (!op || !pending(op)) return;
    if (key === c.delegation?.requestKey && (c.delegation.stopReason || Date.parse(c.delegation.deadlineAt) <= Date.now())) return;
    if (this.version && op.applicationHash && op.applicationHash !== this.version) {
      if (op.kind === 'send' && op.protocol === 'sync-agent-v2') {
        await this.recoverSend(id, op.key, { sourceHash: op.applicationHash, requestKey: op.key });
        return;
      }
      op.status = 'version-blocked'; op.recoveryNotice = '原命令绑定其他应用版本，当前版本无法核对；保留未知占用，不重放。'; this.save(c); return;
    }
    if (op.protocol !== 'sync-agent-v2') {
      op.status = 'legacy-unverified';
      op.recoveryNotice = '旧版使用被宿主禁止的异步调用；缺少原始未受理证据，保留原记录且不重发。';
      this.save(c); return;
    }
    try {
      // The Agent keeps its own command receipt. Exact same key and arguments reconcile it.
      const output = await this.call(op.target, op.args, { key: op.key });
      c = this.work(id, key); op = c.operations.find((o: any) => o.key === key);
      if (op.kind === 'stop' && op.output?.stopConfirmed === true) return;
      op.output = output; op.status = op.kind === 'stop' && output.stopConfirmed !== true ? 'unconfirmed' : 'succeeded';
      this.apply(c, op);
    } catch (e: any) {
      c = this.work(id, key); op = c.operations.find((o: any) => o.key === key);
      if (op.kind === 'stop' && op.output?.stopConfirmed === true) return;
      const error = { code: e.code ?? 'transport', message: e.message ?? String(e), at: now() };
      op.errors ??= [];
      const last = op.errors.at(-1);
      if (last?.code === error.code && last.message === error.message) last.repeats = (last.repeats ?? 1) + 1;
      else op.errors.push(error);
      op.error = error.message; op.errorCode = error.code;
      const refusal = refusalCodes.has(error.code) && !op.effectUnknown;
      op.status = refusal ? 'rejected' : 'unknown';
      if (!refusal) {
        op.effectUnknown = true;
        if (c.queue?.items.length && !c.queue.paused) { c.queue.paused = true; c.queue.version++; }
      }
      if (refusal && op.queuedMessage) {
        c.queue.items.splice(op.queuedMessage.index, 0, op.queuedMessage.item);
        c.queue.paused = true;
        c.queue.error = error.message;
        c.queue.version++;
      }
      if (refusal && op.kind === 'send' && c.active?.key === key) {
        if (key.startsWith('queued:') && c.queue) {
          c.queue.items.unshift({ id: key, runId: op.input.queueSource, text: op.snapshot.draft });
          c.queue.paused = true;
          c.queue.error = error.message;
          c.queue.version++;
        }
        c.active = null;
      }
    }
    this.save(c);
  }
  apply(c: any, op: any) {
    if (op.applied && op.kind !== 'stop') return;
    const out = op.output;
    if (op.kind === 'send') {
      if (!out?.runId || !out.contextId) throw Error('执行回执不完整');
      if (c.active?.key !== op.key) throw Error('执行回执与原请求不一致');
      Object.assign(c.active, { runId: out.runId, contextId: out.contextId, status: out.status });
      c.context = { ...(c.context?.contextId === out.contextId && c.context?.hash === c.active.hash && c.context?.revision === c.active.revision
        ? { commands: c.context.applicationHash === this.version ? c.context.commands : undefined, compactedThrough: c.context.compactedThrough } : {}), applicationHash: this.version, contextId: out.contextId, providerId: c.active.providerId, hash: c.active.hash, revision: c.active.revision, transcript: c.context?.transcript ?? [] };
      if (!c.messages.some((m: any) => m.id === op.key)) c.messages.push({ id: op.key, role: 'user', text: op.snapshot.draft, attachments: op.snapshot.attachments, at: op.createdAt });
      if (c.revision === op.snapshot.revision && c.draft === op.snapshot.draft) { c.draft = ''; c.revision++; }
      c.attachments = c.attachments.filter((a: any) => !op.snapshot.attachments.some((b: any) => b.id === a.id));
    } else {
      const runId = op.args.runId;
      const run = c.active?.runId === runId ? c.active : c.messages.find((m: any) => m.run?.runId === runId)?.run;
      if (op.kind === 'stop') {
        if (out?.runId !== runId) throw Error('停止回执身份不一致');
        if (run) { run.stopRequested = true; run.stopConfirmed = out.stopConfirmed === true; run.status = run.stopConfirmed ? '已停止' : '停止未确认'; }
      }
      if (op.kind === 'message' && !c.messages.some((m: any) => m.id === op.key)) {
        c.messages.push({ id: op.key, role: 'user', text: op.input.text, runId, at: op.createdAt });
        if (c.revision === op.snapshot.revision && c.draft === op.snapshot.draft) { c.draft = ''; c.revision++; }
      }
    }
    if (op.channelNoticeIds?.length) {
      for (const notice of c.messages) if (op.channelNoticeIds.includes(notice.id)) notice.contextAccepted = true;
    }
    if (op.followUpRevisions) {
      if (op.kind === 'send' && !op.args.contextId) c.followUpRevisions = {};
      c.followUpRevisions ??= {};
      for (const [id, revision] of Object.entries(op.followUpRevisions)) {
        c.followUpRevisions[id] = Math.max(c.followUpRevisions[id] ?? 0, revision as number);
      }
    }
    op.applied = true;
  }
  private async recoverSend(id: string, key: string, args: Record<string,string>) {
    let proof;
    try { proof = await this.call('agent.recover', args); }
    catch (error) {
      const code = (error as { code?: string } | null)?.code;
      console.error(JSON.stringify({ component: 'chat', event: 'recover_send_failed', id, runId: args.runId, code, error: String(error) }));
      if (args.runId && code === 'not_found') {
        const { active } = this.metadata(id);
        if (active?.runId === args.runId && active.key === key) this.runReadRetry.set(args.runId, Date.now() + missingRunRetryMs);
      }
      return;
    }
    const c = this.work(id, key), op = c.operations.find((item: any) => item.key === key);
    if (!op || c.active?.key !== key || (c.active.runId && c.active.runId !== proof.runId)) return;
    if (args.runId) this.runReadRetry.delete(args.runId);
    if (proof.state === 'unadmitted' || (proof.state === 'stopped' && proof.effectsPending === false)) {
      op.status = proof.state === 'unadmitted' ? 'rejected' : 'succeeded';
      op.recoveryNotice = proof.state === 'unadmitted' ? '原请求未受理，可以重新发送。' : '上次执行已停止，可继续对话。';
      c.contextNotice = op.recoveryNotice;
      if (proof.runId) {
        op.output = { ...op.output, runId:proof.runId, contextId:proof.contextId };
        this.apply(c, op);
        for (const stop of c.operations.filter((item:any)=>item.kind==='stop' && item.args?.runId===proof.runId && pending(item))) {
          stop.output = {runId:proof.runId,stopConfirmed:true}; stop.status = 'succeeded'; this.apply(c,stop);
        }
        c.messages.push({id:proof.runId,role:'assistant',text:'',at:now(),run:{...c.active,runId:proof.runId,accessBlocked:false,observedStatus:'stopped',stopConfirmed:true,status:'已停止'}});
      }
      if (c.queue?.items.length) { c.queue.paused = true; c.queue.version++; }
      c.active = null; c.context = null;
    } else if (proof.state === 'current' && proof.runId && proof.contextId && (op.key.startsWith('channel:') || op.args?.parentRunId) && op.applicationHash === this.version) {
      op.output = { runId: proof.runId, contextId: proof.contextId, status: '已受理' };
      op.status = 'succeeded';
      this.apply(c, op);
    } else {
      c.active.accessBlocked = true; c.active.error = '正在核对上次执行及其外部操作。';
    }
    this.save(c);
  }
  async reconcile(id: string, recover = true, waitMs = 0) {
    return this.snapshot(await this.syncRun(id, recover, waitMs));
  }
  async syncRun(id: string, recover = true, waitMs = 0) {
    let c = this.metadata(id);
    if (!c.active && !c.operations.some(pending)) return c;
    if (recover) for (const op of c.operations.filter(pending)) {
      if (op.kind === 'send' && op.key.startsWith('channel:')) {
        if (c.active?.key === op.key && !c.active.runId) await this.recoverChannelSend(c, op);
      } else if (!op.key.startsWith('channel:') && op.key !== c.delegation?.requestKey) await this.invoke(id, op.key);
    }
    c = this.work(id);
    if (!c.active?.runId) return c;
    let a = c.active;
    const runId = a.runId, key = a.key;
    if (this.runReadRetryAt(runId) > Date.now()) return c;
    const incremental = a.incrementalOutput === true;
    const readCursor = () => incremental ? this.liveOutput(id, runId)?.cursor ?? '' : a.cursor ?? '';
    let cursor = readCursor();
    let liveTranscript: TranscriptRecord[] | undefined;
    if (this.version && c.context?.applicationHash !== this.version) {
      await this.recoverSend(id, key, {runId, contextId:a.contextId ?? c.context?.contextId}); return this.work(id);
    }
    const read = Symbol();
    let before = stable(c);
    this.reads.set(id, read);
    try {
      // Terminal is a Run state, not the end of the event cursor. Drain bounded pages.
      for (let page = 0; page < 5; page++) {
        cursor = readCursor();
        // Tool output can change without producing another text or progress event.
        const live = incremental && a.liveTranscript === true;
        const results = new Set(a.transcript?.filter((part: TranscriptRecord) => part.kind === 'result').map((part: TranscriptRecord) => part.callId));
        const pendingTool = live && (this.toolSnapshots.has(runId) || a.transcript?.some((part: TranscriptRecord) => part.kind === 'tool' && !results.has(part.callId)));
        const waitingForFirstOutput = live && !this.liveOutput(id, runId)?.sequence && !a.transcript?.length;
        // Questions may arrive between subscriptions without advancing the event cursor.
        const wait = pendingTool ? 0 : live ? Math.min(waitMs, 1_000) : waitMs;
        const r = await this.call('agent.read', incremental ? { runId, cursor, view: 'events', limit: 100, waitMs: page === 0 ? wait : 0 }
          : { runId, cursor, limit: 100, waitMs: 0, live: true });
        const toolProgress = live && r.items.some((item: any) => item.kind === 'progress' && item.payload.value.tool);
        const newQuestion = live && r.interactions?.some((item: any) => item.status === 'pending' &&
          !a.interactions?.some((old: any) => old.id === item.id));
        // Remote can append calls and results without any progress event, even after prose.
        const remoteDue = live && a.remote && Date.now() - (this.liveOutput(id, runId)?.transcriptReadAt ?? 0) >= 1_000;
        const refresh = live && !r.ended && (remoteDue || pendingTool || toolProgress || newQuestion ||
          (waitingForFirstOutput && wait > 0 && !r.items.length));
        if (refresh || incremental && r.ended && !r.nextCursor) {
          const snapshot = await this.call('agent.read', { runId, limit: 100, ...(refresh && { live: true }) });
          r.transcript = snapshot.transcript;
          r.transcriptState = snapshot.transcriptState;
        }
        // Drafts and controls can change while the gateway is reading. Merge only
        // into the current actor; another reader may also have advanced its cursor.
        c = this.work(id);
        if (c.active?.runId !== runId || c.active.key !== key || (incremental ? this.liveOutput(id, runId)?.cursor ?? '' : c.active.cursor ?? '') !== cursor) return c;
        a = c.active;
        if (r.run.runId !== runId) throw Error('执行身份不一致');
        if (this.reads.get(id) !== read && r.transcript?.some((item: TranscriptRecord) => item.partial === true || item.kind === 'tool' && typeof item.output === 'string')) return c;
        this.runReadRetry.delete(runId);
        before = stable(c);
        const seen = new Set(a.seen);
        const output = this.liveOutput(id, runId) ?? { runId, cursor: '', sequence: 0, text: '', transcriptReadAt: 0 };
        for (const item of r.items) {
          if (item.kind === 'session') {
            if (seen.has(item.sequence)) continue;
            seen.add(item.sequence);
            const value = item.payload.value;
            if (value.type === 'commands') c.context.commands = value.commands;
            if (value.type === 'compaction') {
              const { lastMessageId, type, ...entry } = value;
              entry.sequence = item.sequence;
              const records: NonNullable<Run['compactions']> = a.compactions ??= [];
              const previous = records.find(record => record.id === entry.id);
              if (previous && previous.state !== 'running' && previous.state !== 'retrying') continue;
              if (previous) Object.assign(previous, entry);
              else records.push(entry);
              if (entry.state === 'completed' && lastMessageId) {
                const boundary = this.history.compactedThrough(id, a.contextId, lastMessageId);
                if (boundary) c.context.compactedThrough = Math.max(c.context.compactedThrough ?? 0, boundary);
              }
            }
          } else if (incremental && item.kind === 'output') {
            const { from, text, sequence } = item.payload.value;
            if (sequence === output.sequence + 1 && from >= 0 && from <= output.text.length && typeof text === 'string') {
              output.text = output.text.slice(0, from) + text;
              output.sequence = sequence;
            }
          } else if (!seen.has(item.sequence)) { seen.add(item.sequence); (a.events ??= []).push(item); }
        }
        a.seen = [...seen];
        if (incremental) {
          if (refresh) output.transcriptReadAt = Date.now();
          if (r.nextCursor) output.cursor = r.nextCursor;
          this.outputByConversation.set(id, output);
          cursor = output.cursor;
        } else if (r.nextCursor) a.cursor = r.nextCursor;
        a.interactions = r.interactions;
        if (r.transcript) {
          const incoming = (r.transcript as TranscriptRecord[]).filter(item => !incremental || item.kind === 'tool' || !item.partial || item.thinking === true);
          mergeTranscript(a, committedTranscript(incoming));
          // Subsequent turns only compare provider identities. Do not copy every
          // previous tool response into rawTail, the context and the next baseline.
          a.rawTail = a.rawTail?.map(({ id }: TranscriptRecord) => ({ id }));
          if (!r.ended) {
            const pending = incoming.filter(item => item.kind === 'tool' && item.callId && item.toolPhase &&
              !incoming.some(result => result.kind === 'result' && result.callId === item.callId));
            if (pending.length) this.toolSnapshots.set(runId, pending);
            else this.toolSnapshots.delete(runId);
          }
          if (!r.ended && incoming.some(item => item.partial === true || item.kind === 'tool' && typeof item.output === 'string')) {
            liveTranscript = projectLiveTranscript(a, incoming);
          }
        }
        if (!incremental || r.ended && !r.nextCursor) a.transcriptState = r.transcriptState ?? { status: r.transcript ? 'available' : 'pending', reason: '执行已结束，回复仍待读取。' };
        a.ended = r.ended; a.runActive = r.run.active; a.observedStatus = r.run.status; a.drained = r.ended && !r.nextCursor;
        if (c.delegation?.requestKey === key && r.ended && !r.run.active) {
          for (const op of c.operations.filter((item: any) => item.kind === 'stop' && pending(item) && item.args?.runId === runId)) {
            op.output = { ...r.run, stopConfirmed: true };
            op.status = 'succeeded';
            this.apply(c, op);
          }
        }
        a.status = a.stopRequested ? (a.stopConfirmed ? '已停止' : '停止未确认') : r.run.status;
        a.executionError = r.run.error === 'Pi run aborted' ? '执行已中断' : r.run.error ??
          (['failed', 'timed_out', 'provider_unavailable'].includes(r.run.status) ? '执行未完成' : null);
        a.error = a.transcriptState?.status === 'available' ? null : a.transcriptState?.reason;
        if (!r.ended || !r.nextCursor) break;
        if (page < 4) this.save(c);
      }
      const uncertain = c.operations.some((op: any) => pending(op) && (op.args?.runId === a.runId || op.key === a.key));
      if (a.ended && !a.runActive && a.drained && a.transcriptState?.status !== 'pending' && (!a.stopRequested || a.stopConfirmed) && !uncertain) {
        if (incremental && a.transcriptState?.status === 'unavailable' && !a.transcript?.some((item: TranscriptRecord) => item.kind === 'text' && item.thinking !== true)) {
          const text = this.liveOutput(id, runId)?.text;
          if (text) a.transcript = [...(a.transcript ?? []), { id: runId, kind: 'text', text, at: now() }];
        }
        const tools = this.toolSnapshots.get(runId);
        this.toolSnapshots.delete(runId);
        if (tools && (a.stopConfirmed || a.executionError || ['cancelled', 'stopped'].includes(a.observedStatus))) {
          const transcript: TranscriptRecord[] = a.transcript ??= [];
          for (const tool of tools) {
            if (transcript.some(item => item.kind === 'result' && item.callId === tool.callId)) continue;
            const call = transcript.find(item => item.kind === 'tool' && item.callId === tool.callId);
            if (call && !call.toolPhase) call.toolPhase = tool.toolPhase;
            else if (!call) transcript.push({ kind: 'tool', at: tool.at, tool: tool.tool, callId: tool.callId,
              args: tool.args, argumentChars: tool.argumentChars, toolPhase: tool.toolPhase });
          }
        }
        for (const record of a.compactions ?? []) {
          if (record.state === 'running' || record.state === 'retrying') record.state = a.stopConfirmed ? 'cancelled' : 'interrupted';
        }
        c.context.transcript = a.rawTail ?? [];
        c.messages.push({ id: a.runId, role: 'assistant', text: '', at: now(), run: structuredClone(a) });
        if (c.queue?.items.length && (a.observedStatus !== 'finished' || a.executionError || a.error || a.stopRequested || a.stopConfirmed)) {
          c.queue.paused = true;
          c.queue.version++;
        }
        c.active = null;
        this.outputByConversation.delete(id);
      } else if (a.ended && !a.stopRequested) a.status = a.drained ? '执行已结束，正在读取回复' : '正在读取剩余记录';
    } catch (e: any) {
      c = this.work(id);
      if (c.active?.runId !== runId || c.active.key !== key || (incremental ? this.liveOutput(id, runId)?.cursor ?? '' : c.active.cursor ?? '') !== cursor) return c;
      a = c.active;
      before = stable(c);
      console.error(JSON.stringify({ component: 'chat', event: 'run_read_failed', id, runId, code: e.code, error: e.message }));
      if (e.code === 'not_found') {
        if (this.reads.get(id) !== read) return c;
        // The Run may be inaccessible while its effects remain unresolved.
        this.runReadRetry.set(runId, Date.now() + missingRunRetryMs);
      }
      a.error = e.message;
      if (c.queue?.items.length && !c.queue.paused) {
        c.queue.paused = true;
        c.queue.error = '状态暂不可核对';
        c.queue.version++;
      }
      a.status = a.stopRequested ? (a.stopConfirmed ? '已停止' : '停止未确认') : '状态暂不可核对';
    } finally {
      if (this.reads.get(id) === read) this.reads.delete(id);
    }
    if (stable(c) !== before) this.save(c);
    if (!c.active) return c;
    const output = this.liveOutput(id, runId);
    if (incremental && output) return { ...c, active: { ...c.active, liveReply: output.text, outputSequence: output.sequence, ...(liveTranscript && { transcript: liveTranscript }) } };
    if (!liveTranscript) return c;
    const liveReply = liveTranscript.filter(item => item.kind === 'text' && item.partial === true && item.thinking !== true).map(item => item.text).join('');
    return { ...c, active: { ...c.active, liveReply: liveReply || undefined, transcript: liveTranscript } };
  }
  protected async recoverChannelSend(c: any, op: any) {
    if (this.invoking.has(stable([c.id, op.key]))) return;
    await this.recoverSend(c.id, op.key, { requestKey: op.key, ...(op.applicationHash !== this.version ? { sourceHash: op.applicationHash } : {}) });
  }
}
