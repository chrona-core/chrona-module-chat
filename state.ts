import { Database } from 'bun:sqlite';
import { mkdirSync, writeFileSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { defaultConfirmationTimeoutSeconds, defaultTools, delegatedTools, discoverTools, validateTools } from './tool-selection';
import { Observations } from './observations';
import { boundedMindContext } from './frontend-context';
import { readMindUpdates } from './mind-updates';
import { inspectEnvironment, sameHost, sameWorkspace } from './projects';
import type { Conversation, ConversationWorkspace, Project, ProjectBinding, ProviderEnvironment } from './view-types';
export type Call = (target: any, args?: any, options?: any) => Promise<any>;
const now = () => new Date().toISOString();
const stable = (x: any): string => JSON.stringify(x);
const pending = (op: any) => !['succeeded', 'rejected', 'failed'].includes(op.status);
const refusalCodes = new Set(['invalid', 'forbidden', 'conflict', 'not_found', 'unavailable', 'failed']);
const defaultTitle = '新会话';
export type ConversationOrigin = { moduleId: string; name: string };
type ChannelImage = { name: string; mime: string; base64: string };
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
function conversationTitle(conversation: { title: string; titleExplicit?: boolean; messages: { role: string; text?: string }[] }) {
  if (conversation.title !== defaultTitle || conversation.titleExplicit) return conversation.title;
  const firstText = conversation.messages.find(message => message.role === 'user' && message.text?.trim())?.text;
  if (!firstText) return defaultTitle;
  const characters = Array.from(firstText.trim().replace(/\s+/gu, ' '));
  return characters.length > 60 ? `${characters.slice(0, 59).join('').trimEnd()}…` : characters.join('');
}
type TranscriptRecord = { id?: string; [field: string]: unknown };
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
    const saved = run.transcript ??= [];
    const positions = new Map(saved.map((item, index) => [item.id, index]));
    for (const item of incoming) {
      if (baseline.has(item.id)) continue;
      const index = positions.get(item.id);
      if (typeof index === 'number') saved[index] = item;
      else { positions.set(item.id, saved.length); saved.push(item); }
    }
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
export class Store {
  private readonly reads = new Map<string, symbol>();
  db: Database;
  version = '';
  moduleId = '';
  mindTarget: { moduleId: string; tool: string } | null = null;
  observations: Observations;
  private invoking = new Map<string, Promise<void>>();
  constructor(public data: string, public content: string, public call: Call) {
    mkdirSync(data, { recursive: true }); mkdirSync(content, { recursive: true });
    this.db = new Database(join(data, 'chat.sqlite'));
    this.db.run('PRAGMA journal_mode=WAL');
    this.db.run('CREATE TABLE IF NOT EXISTS conversations (id TEXT PRIMARY KEY, value TEXT NOT NULL)');
    this.db.run('CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, value TEXT NOT NULL)');
    this.db.run('CREATE TABLE IF NOT EXISTS create_requests (request_key TEXT PRIMARY KEY, empty_tools INTEGER NOT NULL, conversation_id TEXT NOT NULL)');
    this.observations = new Observations(this.db, () => ({ moduleId: this.moduleId, hash: this.version }));
  }
  save(c: any) {
    return this.db.transaction(() => {
      const row = this.db.query('SELECT value FROM conversations WHERE id=?').get(c.id) as any;
      const before = row ? JSON.parse(row.value) : null;
      c.title = conversationTitle(c);
      c.updatedAt = now();
      this.db.query('INSERT OR REPLACE INTO conversations VALUES (?,?)').run(c.id, stable(c));
      this.observations.saved(before, c);
      return c;
    }).immediate();
  }
  get(id: string) {
    const row = this.db.query('SELECT value FROM conversations WHERE id=?').get(id) as any;
    if (!row) throw Error('会话不存在');
    const c = JSON.parse(row.value);
    c.title = conversationTitle(c);
    return c;
  }
  requestStatus(requestId: string, sharedOnly: boolean) {
    if (typeof requestId !== 'string' || !requestId || requestId.length > 128) throw Error('原请求标识无效');
    const rows = this.db.query<{ id: string; value: string }, [string]>(`SELECT c.id,c.value FROM conversations AS c WHERE EXISTS (
      SELECT 1 FROM json_each(c.value,'$.operations') AS op
      WHERE json_extract(op.value,'$.key')=? AND json_extract(op.value,'$.kind') IN ('send','message'))`).all(requestId);
    const matches = rows.filter(row => !sharedOnly || this.observations.admission(row.id));
    if (matches.length !== 1) return { found: false, ambiguous: matches.length > 1 };
    const c = JSON.parse(matches[0]!.value), op = c.operations.find((value: any) => value.key === requestId);
    const request = c.messages.find((message: any) => message.role === 'user' && message.id === requestId);
    const runId = op.kind === 'send' ? op.output?.runId ?? (c.active?.key === requestId ? c.active.runId : undefined) : op.args?.runId;
    const reply = runId && c.messages.find((message: any) => message.role === 'assistant' && message.run?.runId === runId);
    const active = c.active && (c.active.key === requestId || !!runId && c.active.runId === runId) ? c.active : null;
    const run = active ?? reply?.run;
    return { found: true, conversationId: c.id, requestRecorded: !!request, commandState: op.status,
      execution: runId || active ? { runId: runId ?? null, state: run?.accessBlocked ? 'unknown' : run?.observedStatus ?? run?.status ?? null,
        terminalConfirmed: !!reply && !active, stopConfirmed: run?.stopConfirmed === true } : null,
      replyGenerated: op.kind === 'send' && !!reply && (typeof reply.text === 'string' && !!reply.text.trim() ||
        !!run?.transcript?.some((entry: TranscriptRecord) => entry.kind === 'text' && typeof entry.text === 'string' && entry.text.trim())) };
  }
  list() {
    return (this.db.query('SELECT value FROM conversations').all() as any[]).map(r => JSON.parse(r.value))
      .map(({ messages, operations, ...c }) => ({ ...c, title: conversationTitle({ ...c, messages }), messageCount: messages.length }))
      .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt.localeCompare(a.updatedAt));
  }
  projects(): Project[] {
    return this.db.query<{ value: string }, []>('SELECT value FROM projects').all().map(row => JSON.parse(row.value))
      .sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || a.name.localeCompare(b.name));
  }
  project(id: string): Project {
    const row = this.db.query<{ value: string }, [string]>('SELECT value FROM projects WHERE id=?').get(id);
    if (!row) throw Error('项目不存在');
    return JSON.parse(row.value);
  }
  private saveProject(project: Project) {
    this.db.run('INSERT OR REPLACE INTO projects VALUES (?,?)', [project.id, stable(project)]);
    return project;
  }
  private projectConversations(project: Project, attach: boolean, archive = false) {
    const rows = this.db.query<{ value: string }, []>("SELECT value FROM conversations WHERE json_type(value,'$.workspace')='object'").all();
    for (const row of rows) {
      const conversation = JSON.parse(row.value);
      const workspace = conversation.workspace as ConversationWorkspace;
      if (attach ? workspace.projectId === null && sameWorkspace(project.binding, workspace) : workspace.projectId === project.id) {
        workspace.projectId = attach ? project.id : null;
        if (archive) conversation.archived = true;
        conversation.revision++;
        this.save(conversation);
      }
    }
  }
  createProject(binding: ProjectBinding, name?: string) {
    return this.db.transaction(() => {
      const existing = this.projects().find(project => !project.archived && sameWorkspace(project.binding, binding));
      const project = existing ?? this.saveProject({ id: randomUUID(), name: name?.trim() || binding.path.split(/[\\/\\\\]/).filter(Boolean).at(-1)?.slice(0, 120) || binding.path,
        binding, createdAt: now(), updatedAt: now() });
      this.projectConversations(project, true);
      return project;
    }).immediate();
  }
  updateProject(id: string, patch: Partial<Pick<Project, 'name' | 'pinned' | 'archived' | 'defaults'>>) {
    return this.db.transaction(() => {
      const project = this.project(id);
      if (patch.archived === false && this.projects().some(other => other.id !== id && !other.archived && sameWorkspace(project.binding, other.binding))) throw Error('该目录已有项目');
      return this.saveProject({ ...project, ...patch, updatedAt: now() });
    }).immediate();
  }
  removeProject(id: string, archive = false) {
    return this.db.transaction(() => {
      this.projectConversations(this.project(id), false, archive);
      this.db.run('DELETE FROM projects WHERE id=?', [id]);
      return { id };
    }).immediate();
  }
  activeRuns() {
    return this.db.query<{ id: string; value: string }, []>(
      "SELECT id, json_extract(value,'$.active') AS value FROM conversations WHERE json_type(value,'$.active.runId')='text'",
    ).all().map(row => ({ id: row.id, active: JSON.parse(row.value) as NonNullable<Conversation['active']> }));
  }
  created(requestKey: string, emptyTools = false) {
    if (typeof requestKey !== 'string' || !requestKey.trim() || requestKey.length > 128) throw Error('新建会话需要1至128字符的稳定requestKey');
    const prior = this.db.query('SELECT empty_tools, conversation_id FROM create_requests WHERE request_key=?').get(requestKey) as any;
    if (!prior) return null;
    if (!!prior.empty_tools !== emptyTools) throw Error('同一新建requestKey不能更改工具模式');
    // Keep the receipt after deletion: an old retry must never resurrect a conversation.
    try { return this.get(prior.conversation_id); } catch { throw Error('此新建请求对应的会话已删除，请使用新的requestKey'); }
  }
  create(providerId = '', tools: any[] = [], requestKey?: string, emptyTools = false, autoTools = false, origin?: ConversationOrigin, workspace?: ConversationWorkspace, defaults?: Project['defaults']) {
    return this.db.transaction(() => {
      if (requestKey !== undefined) { const prior = this.created(requestKey, emptyTools); if (prior) return prior; }
      validateTools(tools);
      if (workspace?.projectId) {
        const project = this.project(workspace.projectId);
        if (project.archived || !sameWorkspace(project.binding, workspace)) throw Error('项目不可用');
      }
      const c = this.save({ id: randomUUID(), ...(origin ? { origin } : {}), ...(workspace ? { workspace } : {}), title: defaultTitle, pinned: false, archived: false, draft: '', attachments: [], autoTools, settings: { providerId, model: defaults?.model ?? '', thinking: defaults?.thinking ?? '', tools: structuredClone(tools) }, context: null, active: null, messages: [], operations: [], deliveries: [], revision: 0 });
      if (requestKey !== undefined) this.db.query('INSERT INTO create_requests VALUES (?,?,?)').run(requestKey, Number(emptyTools), c.id);
      return c;
    }).immediate();
  }
  draft(id: string, patch: any, revision: number) {
    const c = this.get(id);
    if (!Number.isInteger(revision) || c.revision !== revision) throw Error('草稿已在其他窗口更新，请核对后编辑');
    if (typeof patch.draft === 'string') c.draft = patch.draft;
    if (patch.settings) {
      const s = patch.settings;
      if (!['providerId', 'model', 'thinking'].every(k => typeof s[k] === 'string') || !Array.isArray(s.tools)) throw Error('无效的会话设置');
      validateTools(s.tools);
      if (s.confirmationTimeoutSeconds !== undefined && (s.confirmationTimeoutSeconds % 60 !== 0 || s.confirmationTimeoutSeconds < 60 || s.confirmationTimeoutSeconds > 86_400)) throw Error('工具确认等待时间须为 1 至 1440 的整数分钟');
      if (s.confirmTools !== undefined && (!s.confirmTools || typeof s.confirmTools !== 'object' || Array.isArray(s.confirmTools) ||
        Object.values(s.confirmTools).some(fields => fields !== false && (!Array.isArray(fields) || fields.length > 16 || fields.some(field => typeof field !== 'string' || !field.length || field.length > 100))))) throw Error('无效的工具确认设置');
      if (patch.autoTools === false || stable(c.settings.tools) !== stable(s.tools)) c.autoTools = false;
      c.settings = s;
    }
    c.revision++;
    return this.save(c);
  }
  edit(id: string, patch: any) {
    const c = this.get(id);
    for (const k of ['title', 'pinned', 'archived']) if (k in patch) {
      if (k === 'title' && (typeof patch[k] !== 'string' || !patch[k].trim() || patch[k].length > 120)) throw Error('名称须为1至120个字符');
      if (k !== 'title' && typeof patch[k] !== 'boolean') throw Error('标记须为布尔值');
      c[k] = patch[k];
      if (k === 'title') c.titleExplicit = true;
    }
    return this.save(c);
  }
  delete(id: string, confirmed: boolean) {
    const c = this.get(id);
    if (!confirmed) throw Error('需要确认删除');
    if (c.active || c.operations.some(pending)) throw Error('任务或请求尚未确认，暂不能删除');
    const files = new Set([...c.attachments, ...c.messages.flatMap((m: any) => m.attachments ?? [])].map((a: any) => a.file));
    for (const file of files) { try { unlinkSync(join(this.content, String(file))); } catch (e: any) { if (e.code !== 'ENOENT') throw e; } }
    return this.db.transaction(() => {
      this.db.query('DELETE FROM conversations WHERE id=?').run(id);
      this.observations.deleted(id);
      return { deleted: id };
    }).immediate();
  }
  private storeImage(args: ChannelImage, id: string = randomUUID()) {
    const types: any = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
    if (!types[args.mime]) throw Error('仅支持 PNG、JPEG、GIF、WebP；PDF 不支持自动解析');
    const bytes = Buffer.from(args.base64, 'base64');
    if (!bytes.length || bytes.length > 2 * 1024 * 1024) throw Error('单张图片须小于2MiB');
    const magic = (args.mime === 'image/png' && bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) || (args.mime === 'image/jpeg' && bytes[0] === 255 && bytes[1] === 216) || (args.mime === 'image/gif' && bytes.toString('ascii', 0, 3) === 'GIF') || (args.mime === 'image/webp' && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP');
    if (!magic) throw Error('图片内容与格式不匹配');
    const file = id + '.' + types[args.mime];
    writeFileSync(join(this.content, file), bytes, { mode: 0o600 });
    return { id, file, ref: 'chat/' + file, name: String(args.name).slice(0, 200), mime: args.mime, size: bytes.length };
  }
  upload(id: string, args: ChannelImage) {
    const c = this.get(id);
    if (c.attachments.length >= 10) throw Error('最多10个附件');
    c.attachments.push(this.storeImage(args));
    c.revision++;
    return this.save(c);
  }
  detach(id: string, attachmentId: string) {
    const c = this.get(id), a = c.attachments.find((a: any) => a.id === attachmentId);
    if (!a) return c;
    if (c.operations.some((o: any) => o.kind === 'send' && pending(o) && o.snapshot?.attachments?.some((x: any) => x.id === a.id))) throw Error('待确认的发送仍引用此图片，请先核对请求');
    c.attachments = c.attachments.filter((x: any) => x.id !== attachmentId);
    unlinkSync(join(this.content, a.file)); c.revision++;
    return this.save(c);
  }
  image(id: string, attachmentId: string) {
    const c = this.get(id), a = [...c.attachments, ...c.messages.flatMap((m: any) => m.attachments ?? [])].find((a: any) => a.id === attachmentId);
    if (!a) throw Error('附件不属于此会话');
    return { mime: a.mime, base64: readFileSync(join(this.content, a.file)).toString('base64') };
  }
  async operate(id: string, key: string, kind: string, input: any, channelImages?: ChannelImage[]) {
    try { return await this.perform(id, key, kind, input, undefined, undefined, channelImages); }
    catch (e: any) {
      const c = this.get(id);
      // No saved operation means perform never reached its external write. Record that proof.
      // Existing operations and storage/transport failures after dispatch are never recast as refusal.
      if (!key || c.operations.some((op: any) => op.key === key)) throw e;
      const error = { code: e.code ?? 'invalid', message: e.message ?? String(e), at: now() };
      c.operations.push({ protocol: 'sync-agent-v2', applicationHash: this.version, key, kind, input, sourceAdmission: this.observations.admission(id), status: 'rejected', stage: 'preflight', notAccepted: true, error: error.message, errorCode: error.code, errors: [error], createdAt: now() });
      return this.save(c);
    }
  }
  private async perform(id: string, key: string, kind: string, input: any,
    providers?: Awaited<ReturnType<Call>>, catalog?: any[], channelImages?: ChannelImage[], environment?: ProviderEnvironment): Promise<ReturnType<Store['get']>> {
    let c = this.get(id);
    if (!key || key.length > 128) throw Error('需要稳定调用 key');
    const prior = c.operations.find((o: any) => o.key === key);
    if (prior) {
      if (stable(prior.input) !== stable(input) || prior.kind !== kind) throw Error('同一调用 key 的请求不能改变');
      if (pending(prior) && !(prior.kind === 'send' && key.startsWith('channel:'))) await this.invoke(id, key);
      return this.reconcile(id, false);
    }
    if (c.operations.some(pending)) throw Error('已有未确认请求，请先核对原请求');
    if (kind === 'send' && c.active) throw Error('已有任务或未读完记录，请先核对');
    if (kind === 'send' && c.context && this.version && c.context.applicationHash !== this.version) c.context = null;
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
        return this.perform(id, key, kind, input, available, tools, channelImages, environment);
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
      if (c.workspace && !sameHost(c.workspace, environment)) throw Error('所选提供方不在此对话绑定的执行节点上');
      if (c.context && (c.context.providerId !== p.id || c.context.hash !== p.hash || c.context.revision !== p.revision)) {
        throw Error(channelImages ? '提供方或版本已改变，请发送 /new 开始新会话。' : '提供方或版本已改变，请新建会话');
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
      args = { providerId: p.id, ...(c.workspace?.locality === 'local' ? { cwd: c.workspace.path } : {}), ...(c.context ? { contextId: c.context.contextId } : {}), prompt: (sending.draft.trim() || '请查看附图') + (channelImages && input.quote ? `\n\n引用消息（仅作为参考）：\n${input.quote}` : ''), content: sending.attachments.map((a: any) => a.ref), lane: 'foreground', tools: delegatedTools(sending.settings), confirmationTimeoutSeconds: sending.settings.confirmationTimeoutSeconds, providerOptions: { ...(c.workspace?.locality === 'remote' ? { remoteCwd: c.workspace.path } : {}), ...(sending.settings.model ? { model: sending.settings.model } : {}), ...(sending.settings.thinking ? { thinking: sending.settings.thinking } : {}) }, kind: 'conversation' };
      c.active = { key, status: '正在提交', providerId: p.id, hash: p.hash, revision: p.revision, settings: structuredClone(sending.settings), cursor: '', seen: [], events: [], interactions: [], transcript: [], baseline: c.context?.transcript ?? [] };
    } else if (kind === 'stop') {
      target = 'agent.stop'; args = { runId: c.active.runId };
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
    // Submission is a user fact even when the Provider later refuses the execution.
    // Preflight refusals above retain only the draft and a visible operation error.
    if (kind === 'send' || kind === 'message') c.messages.push({ id: key, role: 'user', text: snapshot.draft, attachments: snapshot.attachments, ...(kind === 'message' ? { runId: c.active.runId } : {}), at: createdAt });
    c.operations.push({ protocol: 'sync-agent-v2', applicationHash: this.version, key, kind, input, target, args, contextState: kind === 'send' || kind === 'message' ? 'pending' : 'none', sourceAdmission: this.observations.admission(id), status: 'prepared', snapshot, createdAt, errors: [] });
    this.save(c);
    await this.invoke(id, key);
    return this.reconcile(id, false);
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
    let c = this.get(id), op = c.operations.find((o: any) => o.key === key);
    if (!op || !pending(op)) return;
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
    if (op.contextState === 'pending') {
      const admission = op.sourceAdmission;
      // Recovery must not transmit an old submission after withdrawal or later opt-in.
      const admitted = () => !!admission && this.observations.admission(id) === admission;
      const skipped = { text: '', status: 'Mind 上下文已跳过：当前提交未获学习范围授权，继续当前对话' };
      let context = admitted() ? await boundedMindContext(
        (target, args) => admitted() ? this.call(target, args) : Promise.resolve(null),
        c.origin && c.origin.moduleId === this.mindTarget?.moduleId ? null : this.mindTarget, op.snapshot.draft, id,
      ) : skipped;
      // The lookup awaited an ordinary application. Re-read mutable draft/scope before
      // binding the exact command; recovery reuses it and never fetches context again.
      const source = this.observations.scopeTool();
      const followUpNotices = c.messages.filter((message: any) => message.channelNotice && message.pursuitId).slice(-8);
      const needsFollowUpState = followUpNotices.length > 0;
      const updates = needsFollowUpState && admitted() ? await readMindUpdates(this.call, this.mindTarget?.moduleId, id,
        { epoch: source.epoch, scopeRevision: source.revision }) : [];
      c = this.get(id); op = c.operations.find((o: any) => o.key === key);
      const followUpStates = admitted() && this.observations.scopeTool().revision === source.revision ? updates : [];
      if (!admitted()) context = skipped;
      const evidence = admitted() ? this.observations.evidence(id, key) : null;
      const reference = evidence ? '\n\nVerified submitted user evidence (source locator; no additional authority):\n' + JSON.stringify(evidence) + '\nIf Mind needs evidenceRefs, call mind.context with includeEvidence=true and the current session scope. Cite evidence[].id from the matching user message. If it has not synced, leave the admission for Mind after the source arrives.' : '';
      const text = op.kind === 'send' ? op.args.prompt : op.args.input.text;
      const limit = op.kind === 'send' ? 200_000 : 20_000;
      let prompt: string = text;
      const newContext = op.kind === 'send' && !op.args.contextId;
      const notices = c.messages.filter((message: any) => message.channelNotice && (newContext || !message.contextAccepted)).slice(-8);
      op.channelNoticeIds = [];
      for (const notice of notices) {
        const label = notice.role === 'user' ? '用户对跟进询问的回复' : '原会话通知';
        const section = notice.text === op.input.quote ? '' : `\n\n${label}（仅作参考）：\n${notice.text}`;
        if (prompt.length + section.length > limit) continue;
        prompt += section;
        op.channelNoticeIds.push(notice.id);
      }
      op.followUpRevisions = {};
      for (const update of followUpStates) {
        if (!followUpNotices.some((notice: any) => notice.pursuitId === update.id && (notice.contextAccepted || op.channelNoticeIds.includes(notice.id))) ||
            !newContext && c.followUpRevisions?.[update.id] >= update.revision) continue;
        const section = `\n\nMind 事项 ${update.id}：${update.status}${update.waitReason ? `（${update.waitReason}）` : ''}`;
        if (prompt.length + section.length > limit) continue;
        prompt += section;
        op.followUpRevisions[update.id] = update.revision;
      }
      for (const section of [context.text, reference]) {
        if (prompt.length + section.length <= limit) prompt += section;
      }
      if (op.kind === 'send') op.args.prompt = prompt;
      else op.args.input.text = prompt;
      op.contextState = 'ready';
      c.mindContextStatus = context.text && !prompt.includes(context.text, text.length)
        ? '本轮消息达到长度上限，已省略 Mind 参考上下文' : context.status;
      this.save(c);
    }
    try {
      // The Agent keeps its own command receipt. Exact same key and arguments reconcile it.
      const output = await this.call(op.target, op.args, { key: op.key });
      c = this.get(id); op = c.operations.find((o: any) => o.key === key);
      op.output = output; op.status = op.kind === 'stop' && output.stopConfirmed !== true ? 'unconfirmed' : 'succeeded';
      this.apply(c, op);
    } catch (e: any) {
      c = this.get(id); op = c.operations.find((o: any) => o.key === key);
      const error = { code: e.code ?? 'transport', message: e.message ?? String(e), at: now() };
      op.errors ??= [];
      const last = op.errors.at(-1);
      if (last?.code === error.code && last.message === error.message) last.repeats = (last.repeats ?? 1) + 1;
      else op.errors.push(error);
      op.error = error.message; op.errorCode = error.code;
      const refusal = refusalCodes.has(error.code) && !op.effectUnknown;
      op.status = refusal ? 'rejected' : 'unknown';
      if (!refusal) op.effectUnknown = true;
      if (refusal && op.kind === 'send' && c.active?.key === key) c.active = null;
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
      c.context = { applicationHash: this.version, contextId: out.contextId, providerId: c.active.providerId, hash: c.active.hash, revision: c.active.revision, transcript: c.context?.transcript ?? [] };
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
    catch (error) { console.error(JSON.stringify({component:'chat',event:'recover_send_failed',error:String(error)})); return; }
    const c = this.get(id), op = c.operations.find((item: any) => item.key === key);
    if (!op || c.active?.key !== key || (c.active.runId && c.active.runId !== proof.runId)) return;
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
      c.active = null; c.context = null;
    } else if (proof.state === 'current' && proof.runId && proof.contextId && op.key.startsWith('channel:') && op.applicationHash === this.version) {
      op.output = { runId: proof.runId, contextId: proof.contextId, status: '已受理' };
      op.status = 'succeeded';
      this.apply(c, op);
    } else {
      c.active.accessBlocked = true; c.active.error = '正在核对上次执行及其外部操作。';
    }
    this.save(c);
  }
  async reconcile(id: string, recover = true) {
    let c = this.get(id);
    if (recover) for (const op of c.operations.filter(pending)) {
      if (op.kind === 'send' && op.key.startsWith('channel:')) {
        if (c.active?.key === op.key && !c.active.runId) await this.recoverChannelSend(c, op);
      } else if (!op.key.startsWith('channel:')) await this.invoke(id, op.key);
    }
    c = this.get(id);
    if (!c.active?.runId) return c;
    let a = c.active;
    const runId = a.runId, key = a.key;
    let cursor = a.cursor ?? '';
    let liveReply: string | undefined;
    if (this.version && c.context?.applicationHash !== this.version) {
      await this.recoverSend(id, key, {runId, contextId:a.contextId ?? c.context?.contextId}); return this.get(id);
    }
    const read = Symbol();
    let before = stable(c);
    this.reads.set(id, read);
    try {
      // Terminal is a Run state, not the end of the event cursor. Drain bounded pages.
      for (let page = 0; page < 5; page++) {
        cursor = a.cursor ?? '';
        const r = await this.call('agent.read', { runId, cursor, limit: 100, waitMs: 0, live: true });
        // Drafts and controls can change while the gateway is reading. Merge only
        // into the current actor; another reader may also have advanced its cursor.
        c = this.get(id);
        if (c.active?.runId !== runId || c.active.key !== key || (c.active.cursor ?? '') !== cursor) return c;
        a = c.active;
        if (r.run.runId !== runId) throw Error('执行身份不一致');
        if (this.reads.get(id) !== read && r.transcript?.some((item: TranscriptRecord) => item.partial === true)) return c;
        before = stable(c);
        const seen = new Set(a.seen);
        for (const item of r.items) if (!seen.has(item.sequence)) { seen.add(item.sequence); (a.events ??= []).push(item); }
        a.seen = [...seen]; if (r.nextCursor) a.cursor = r.nextCursor; a.interactions = r.interactions;
        if (r.transcript) {
          const partial = r.transcript.find((item: TranscriptRecord) => item.partial === true);
          if (!r.ended && typeof partial?.text === 'string') liveReply = partial.text;
          mergeTranscript(a, r.transcript.filter((item: TranscriptRecord) => item.partial !== true));
        }
        a.transcriptState = r.transcriptState ?? { status: r.transcript ? 'available' : 'pending', reason: '执行已结束，回复仍待读取。' };
        a.ended = r.ended; a.runActive = r.run.active; a.observedStatus = r.run.status; a.drained = r.ended && !r.nextCursor;
        a.status = a.stopRequested ? (a.stopConfirmed ? '已停止' : '停止未确认') : r.run.status;
        a.executionError = r.run.error === 'Pi run aborted' ? '执行已中断' : r.run.error ??
          (['failed', 'timed_out', 'provider_unavailable'].includes(r.run.status) ? '执行未完成' : null);
        a.error = a.transcriptState.status === 'available' ? null : a.transcriptState.reason;
        if (!r.ended || !r.nextCursor) break;
        if (page < 4) this.save(c);
      }
      const uncertain = c.operations.some((op: any) => pending(op) && (op.args?.runId === a.runId || op.key === a.key));
      if (a.ended && !a.runActive && a.drained && a.transcriptState?.status !== 'pending' && (!a.stopRequested || a.stopConfirmed) && !uncertain) {
        c.context.transcript = a.rawTail ?? [];
        c.messages.push({ id: a.runId, role: 'assistant', text: '', at: now(), run: structuredClone(a) });
        c.active = null;
      } else if (a.ended && !a.stopRequested) a.status = a.drained ? '执行已结束，正在读取回复' : '正在读取剩余记录';
    } catch (e: any) {
      c = this.get(id);
      if (c.active?.runId !== runId || c.active.key !== key || (c.active.cursor ?? '') !== cursor) return c;
      a = c.active;
      before = stable(c);
      console.error(JSON.stringify({ component: 'chat', event: 'run_read_failed', id, runId, error: e.message }));
      a.error = e.message;
      a.status = a.stopRequested ? (a.stopConfirmed ? '已停止' : '停止未确认') : '状态暂不可核对';
    } finally {
      if (this.reads.get(id) === read) this.reads.delete(id);
    }
    if (stable(c) !== before) this.save(c);
    return c.active && liveReply ? { ...c, active: { ...c.active, liveReply } } : c;
  }
  channelConversation(id: string, moduleId: string) {
    const row = this.db.query<{value: string}, [string]>('SELECT value FROM conversations WHERE id=?').get(id);
    const c = row && JSON.parse(row.value);
    return c?.origin?.moduleId === moduleId ? c : null;
  }
  recordChannelNotice(id: string, moduleId: string, externalId: string, text: string, userReply = false, pursuitId?: string) {
    const c = this.channelConversation(id, moduleId);
    if (!c) return null;
    const messageId = `notice:${digest(stable([moduleId, id, externalId, userReply]))}`;
    const prior = c.messages.find((message: any) => message.id === messageId);
    if (prior && (prior.text !== text || prior.pursuitId !== pursuitId)) throw Error('投递回执对应的通知内容已不同');
    const at = prior?.at ?? now();
    if (!prior) {
      c.messages.push({ id: messageId, role: userReply ? 'user' : 'assistant', channelNotice: true, text, at, ...(pursuitId ? { pursuitId } : {}) });
      this.save(c);
    }
    return { id: messageId, at };
  }
  async channelMessage(id: string, origin: ConversationOrigin, requestId: string, text: string, images: ChannelImage[], quote?: string) {
    const c = this.channelConversation(id, origin.moduleId);
    if (!c) return null;
    const key = `channel:${digest(stable([origin.moduleId, id, requestId]))}`;
    const input = { text, quote, images: images.map(({name, mime, base64}) => ({ name, mime, digest: digest(base64) })) };
    const current = await this.reconcile(id, false);
    const kind = current.operations.find((op: any) => op.key === key)?.kind ??
      (current.active?.runActive && text.trim() && !images.length && !quote ? 'message' : 'send');
    const result = await this.operate(id, key, kind, input, kind === 'send' ? images : undefined);
    return this.channelResult(result, key);
  }
  async channelStatus(id: string, moduleId: string, requestId: string) {
    const c = this.channelConversation(id, moduleId);
    if (!c) return null;
    const key = `channel:${digest(stable([moduleId, id, requestId]))}`;
    const op = c.operations.find((row: any) => row.key === key);
    if (!op) return { found: false };
    if (pending(op) && op.kind === 'send' && c.active?.key === key && !c.active.runId) await this.recoverChannelSend(c, op);
    return this.channelResult(await this.reconcile(id, false), key);
  }
  private async recoverChannelSend(c: any, op: any) {
    if (this.invoking.has(stable([c.id, op.key]))) return;
    await this.recoverSend(c.id, op.key, { requestKey: op.key, ...(op.applicationHash !== this.version ? { sourceHash: op.applicationHash } : {}) });
  }
  private channelResult(c: any, key: string) {
    const op = c.operations.find((row: any) => row.key === key);
    if (!op) return { found: false };
    const runId = op.output?.runId ?? op.args?.runId ?? null;
    const settled = runId && c.messages.find((row: any) => row.role === 'assistant' && row.run?.runId === runId);
    const message = op.kind === 'send' ? settled : null;
    const run = settled?.run ?? (runId && c.active?.runId === runId ? c.active : null);
    const answer = message && (message.text || message.run.transcript?.filter((part: TranscriptRecord) => part.kind === 'text').map((part: TranscriptRecord) => part.text).join('\n'));
    const error = op.recoveryNotice || op.error || run?.executionError;
    return { found: true, commandState: op.status, execution: runId ? { runId, state: run?.observedStatus ?? run?.status ?? null,
      active: run?.runActive ?? null, terminalConfirmed: !!settled, streamPending: !settled } : null,
      supplemental: op.kind === 'message', replyGenerated: !!answer && !error,
      reply: message ? { id: `reply:${runId}`, text: error ? `${error}${answer ? `\n\n${answer}` : ''}` : answer || '处理已结束，没有新的文字回复。' }
        : op.status === 'rejected' ? { id: `reply:${key.slice(8)}`, text: error || '消息未受理，请重试。' } : null };
  }
  newContext(id: string, confirmed: boolean) {
    const c = this.get(id);
    if (!confirmed || c.active || c.operations.some(pending)) throw Error('仍有未确认执行，不能切换上下文');
    c.context = null; c.contextNotice = '已显式开始新执行上下文，保留 Chat 消息；旧 Provider 上下文不会续接。';
    return this.save(c);
  }
  close() { this.db.close(); }
}
