/// <reference types="bun" />
import { on, onDisconnect, chrona, ModelError } from 'chrona';
import { boundedUpload, createHttpTransfers } from 'chrona/transport';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { storage } from 'chrona/storage';
import { Store } from './engine/channels';
import { digest, stable, type ChannelImage } from './engine/store';
import { attachRunUserInputs, committedTranscript } from './engine/reconciler';
import { receiptWithMembers, submittedReceipts } from './delivery';
import { createMindUpdatesReader } from './mind-updates';
import { discoverTools, defaultTools } from './tool-selection';
import { workspaceTool } from './workspace';
import { bindDirectory, browseDirectories, inspectEnvironment, sameHost, supports } from './projects';
import { attachDelegations, DELEGATION_REQUEST_PREFIX, projectDelegation, type DelegationInput } from './engine/delegations';
import type { ChatMessage, Conversation, Delivery, ModuleDirectory, Project, Run, TranscriptItem } from './view-types';
import { catalog, providerModels, channelConversationToolPolicy, chatSettings, getProvider, newConversationProvider, providers } from './provider-catalog';
import { observeConversations } from './conversation-observer';
import { boundedJson, windowView, type WindowRequest } from './engine/message-window';
type ToolArgs = WindowRequest & { receiptOnly?: boolean; archive?: boolean; model?: string; thinking?: string; deferModels?: boolean; modelsFor?: string; providerHash?: string; id: string; requestKey: string; requestId: string; emptyTools?: boolean; observe?: boolean; cached?: boolean; patch: string;
 key: string; kind: string; input: string; confirmed: boolean; revision: number; attachmentId: string; ref: string; pursuitId?: string; type: string; receiptId?: string; questionId?: string; runId: string; cursor?: string;
 projectId?: string; conversationId?: string; messageId?: string; replyId: string; channelModuleId?: string; admission?: string; providerId?: string; workspace?: { path: string }; path?: string; includeHidden?: boolean;
 relative?: string; base?: string; binding?: string; action?: string; values?: Record<string, unknown>; name?: string; archiveConversations?: boolean; pinned?: boolean; archived?: boolean; allowDelegation?: boolean; defaults?: Project['defaults'];
 text: string; userReply?: boolean; quote?: string; quoteRef?: string; images?: {name: string; mime: string; base64: string}[] };
const store = new Store(storage.resource('conversations', 'tree'), storage.resource('images', 'tree'), chrona.call, chrona.paths.content);
const transfers = createHttpTransfers();
onDisconnect(transfers.close);
const imageRef = /^chat\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[0-9a-f]{64})$/;
const readMindUpdates = createMindUpdatesReader(chrona.call);
store.version=chrona.self.hash;
store.moduleId=chrona.self.moduleId;
async function deliveries(c:Conversation){
 const receipts=submittedReceipts(c) as Delivery[];
 for(const d of receipts){try{
  d.receipt=receiptWithMembers(await chrona.call('modules.receipt',{receiptId:d.receiptId}));const r=d.receipt;
  d.requestKey=r.requestKey;d.approvalId=r.approvalId;d.state=({submitted:'候选已提交',pending_approval:'待批准',approved:'候选已批准',rejected:'候选已拒绝'} as Record<string,string>)[r.state]??'未知';
  const installed=await chrona.call('modules.list',{detail:true,limit:100}) as ModuleDirectory;
  d.members=[];for(const member of r.members){const m=installed.items.find(m=>m.id===member.moduleId);const activated=m?.activeHash===member.hash&&m.health?.activation?.hash===member.hash&&m.health.activation.status==='verified';d.members.push({...member,implementationCheck:member.status,activation:activated?'已安装激活':'未知或尚未激活',health:m?.health??null,pageIdentity:'未知：公开 web.pages 只返回调用应用自己的页面，未提供其他应用的版本绑定页面查询',browserAcceptance:'未知，需要独立浏览器证据'});
  }
 }catch(e){d.error=(e as Error).message;d.state='回执核对未知';}}
 const current=store.metadata(c.id) as Conversation;
 const updates=new Map(receipts.map(receipt=>[receipt.receiptId,receipt]));
 current.deliveries=[...current.deliveries.filter(receipt=>!updates.has(receipt.receiptId)),...receipts];
 return store.save(current);
}
const structuredChannelTools = new Set(['channel-open', 'channel-send', 'channel-status', 'channel-record-notice', 'channel-quote']);
const changeTools = new Set(['create', 'worktree', 'execute', 'edit', 'delete', 'upload', 'detach', 'draft', 'channel-open', 'channel-send', 'channel-record-notice']);
const { live, publishConversation, wakeObserver, close } = observeConversations(store);
function publishLater(id: string, invalidate = false) {
 // Publish after the SDK releases the tool event context.
 setTimeout(() => void publishConversation(id, invalidate), 0);
}
store.onCompletedReply = id => publishLater(id, true);
store.onDelegationChanged = id => publishLater(id, true);
onDisconnect(close);
function conversationView(id: string, args: WindowRequest = {}, key?: string, observed?: Conversation) {
 const { conversation, page } = store.history.page(id, args, key);
 if (observed?.active?.runId && observed.active.runId === conversation.active?.runId) conversation.active = observed.active;
 const runIds = [conversation.active?.runId, ...conversation.messages.map(m => m.run?.runId)].filter((id): id is string => !!id);
 const children = store.childPreviews(conversation.id, runIds);
 const messagesById = new Map(conversation.messages.map(message => [message.id, message]));
 const refused = new Set(conversation.operations.filter(operation => operation.kind === 'message' &&
  (operation.status === 'failed' || operation.status === 'rejected')).map(operation => operation.key));
 const supplements = new Map<string, ChatMessage[]>();
 for (const message of [...conversation.messages].sort((a,b) => a.seq! - b.seq!)) {
  if (!message.runId || message.role !== 'user' || refused.has(message.id)) continue;
  const inputs = supplements.get(message.runId) ?? [];
  inputs.push(message);
  supplements.set(message.runId, inputs);
 }
 const decorate = (run: Run) => {
  const related = children.filter(child => child.delegation.parentRunId === run.runId);
  if (!related.length && (!run.runId || !supplements.has(run.runId)) &&
      !run.transcript?.some(item => (item.kind === 'tool' || item.kind === 'result') && item.subagent?.execution === 'chrona')) return run;
  const view = attachRunUserInputs(run, run.key ? messagesById.get(run.key) : undefined, run.runId ? supplements.get(run.runId) ?? [] : []);
  return { ...view, transcript: attachDelegations(view.transcript ?? [], related, id => live.get(id)?.reply) };
 };
 return windowView(conversation, args, decorate, page);
}
on('tool',async event=>{
 const a=event.args as ToolArgs;let result:unknown;

 try{
  switch(event.id){
   case 'catalog':result=a.modelsFor ? await providerModels(a.modelsFor, a.providerHash, a.path) : await catalog(() => store.projects(), event.call?.id, a.deferModels);break;
   case 'list':result=Object.keys(a).length ? store.search(a) : {items:store.list()};break;
   case 'locate-question': {
    const caller = event.caller;
    if (event.call?.executionRunId || caller?.kind !== 'owner' && !(caller?.kind === 'module' && caller.moduleId === chrona.dependencies.web))
      throw new ModelError('forbidden', '仅供用户定位待处理请求');
    const row = store.activeConversationForRun(a.runId);
    result = {};
    if (!row) break;
    const { id } = JSON.parse(row.value) as Conversation;
    const { active } = await store.syncRun(id, false) as Conversation;
    if (!active || active.runId !== a.runId || active.ended || active.stopRequested) break;
    if (active.error) throw new ModelError('unavailable', '暂时无法核对请求，请重试');
    const question = active.interactions?.find(item => item.status === 'pending' &&
      (!a.questionId || item.id === a.questionId) && (!item.expiresAt || Date.parse(item.expiresAt) > Date.now()));
    if (question) result = { id, questionId: question.id };
    break;
   }
   case 'mark-read': {
    const caller = event.caller;
    const web = caller?.kind === 'module' && caller.moduleId === chrona.dependencies.web;
    if (event.call?.executionRunId || caller?.kind !== 'owner' && !web) throw new ModelError('forbidden', '已读确认仅供所有者和已绑定的 Web 使用');
    const marked = store.markRead(a.id, a.replyId);
    if (marked.changed) publishLater(a.id, true);
    result = marked;
    break;
   }
   case 'settings':
    if (event.call?.executionRunId) throw new ModelError('forbidden', '默认提供方设置需要用户操作');
    return { result: await chatSettings(event.params, a.action, a.values) };
   case 'workspace':
   case 'worktree': {
    const caller = event.caller;
    if (event.call?.executionRunId || caller?.kind !== 'owner' && !(caller?.kind === 'module' && caller.moduleId === chrona.dependencies.web))
      throw new ModelError('forbidden', '工作区操作需要用户确认');
    result = await workspaceTool(store, event.id, a, chrona.call, getProvider);
    break;
   }
   case 'browse-directories':
    if (event.call?.executionRunId) throw new ModelError('forbidden', '目录浏览需要用户操作');
    result = await browseDirectories(chrona.call, await getProvider(a.providerId), a.path, a.includeHidden); break;
   case 'project': {
    if (event.call?.executionRunId) throw new ModelError('forbidden', '项目设置需要用户操作');
    if (a.action === 'list') result = { items: store.projects() };
    else if (a.action === 'create') {
     const binding = a.conversationId ? store.metadata(a.conversationId).workspace : await bindDirectory(chrona.call, await getProvider(a.providerId), a.path!);
     if (!binding || (a.name !== undefined && a.name.length > 120)) throw new ModelError('invalid', '项目目录或名称无效');
     const { locality, hostId, hostName, path } = binding;
     result = store.createProject({ locality, hostId, hostName, path }, a.name);
    } else if (a.action === 'update') {
     const project = store.project(a.id);
     if (a.defaults?.providerId && a.defaults.providerId !== project.defaults?.providerId) {
      const environment = await inspectEnvironment(chrona.call, await getProvider(a.defaults.providerId));
      if (!sameHost(project.binding, environment)) throw new ModelError('invalid', '默认提供方必须属于项目节点');
     }
     if (a.defaults?.tools && (a.defaults.tools.length > 200 || new Set(a.defaults.tools).size !== a.defaults.tools.length || a.defaults.tools.some(tool => !/^[\w-]+\.[\w-]+$/.test(tool)))) {
      throw new ModelError('invalid', '默认工具列表无效');
     }
     if (a.name !== undefined && (!a.name.trim() || a.name.length > 120)) throw new ModelError('invalid', '项目名称须为 1 至 120 字符');
     result = store.updateProject(a.id, { ...(a.name !== undefined ? { name: a.name.trim() } : {}),
      ...(a.pinned !== undefined ? { pinned: a.pinned } : {}), ...(a.archived !== undefined ? { archived: a.archived } : {}),
      ...(a.defaults !== undefined ? { defaults: a.defaults } : {}),
      ...(a.allowDelegation !== undefined ? { allowDelegation: a.allowDelegation } : {}) });
    } else if (a.action === 'remove' && a.confirmed) result = store.removeProject(a.id, a.archiveConversations);
    else throw new ModelError('invalid', '项目操作无效或尚未确认');
    break;
   }
   case 'create': {
    if (event.call?.executionRunId) throw new ModelError('forbidden', '新建会话需要用户操作');
    if (a.requestKey.startsWith('worktree:') || a.requestKey.startsWith(DELEGATION_REQUEST_PREFIX)) throw new ModelError('invalid', '新建会话不能使用委派请求标识');
    result = store.created(a.requestKey, a.emptyTools === true);
    if (result) break;
    if (a.projectId && a.workspace) throw new ModelError('invalid', '请选择项目或临时目录');
    const project = a.projectId ? store.project(a.projectId) : undefined;
    const selected = a.providerId || project?.defaults?.providerId;
    const binding = project?.binding ?? (a.workspace ? await bindDirectory(chrona.call, await getProvider(selected), a.workspace.path) : undefined);
    let provider = selected ?? '';
    if (project && !provider) {
     const { items } = await providers();
     const matching = await Promise.all(items.filter(item => item.available && item.capabilities.conversation && supports(item, 'environment')).map(async item => {
      try { return sameHost(project.binding, await inspectEnvironment(chrona.call, item)) ? item.id : ''; }
      catch { return ''; }
     }));
     provider = matching.find(Boolean) ?? '';
    } else if (!binding && !provider) provider = await newConversationProvider(event.params);
    if (project && provider && provider !== project.defaults?.providerId && !sameHost(project.binding, await inspectEnvironment(chrona.call, await getProvider(provider)))) {
     throw new ModelError('invalid', '提供方必须属于项目节点');
    }
    const catalog = a.emptyTools ? [] : await discoverTools(chrona.call);
    const preferred = project?.defaults?.tools;
    const tools = preferred && !a.emptyTools ? defaultTools(catalog.filter(tool => preferred.includes(`${tool.module}.${tool.name}`))) : defaultTools(catalog);
    const defaults = project?.defaults?.providerId && project.defaults.providerId !== provider ? undefined : project?.defaults;
    result = store.create(provider, tools, a.requestKey, a.emptyTools === true, !a.emptyTools && !preferred, undefined,
     binding ? { ...binding, projectId: project?.id ?? null } : undefined, a.model === undefined ? defaults : { model: a.model, thinking: a.thinking });
    break;
   }
   case 'agent-hook-scope': {
    if (event.caller?.kind !== 'kernel' || !a.conversationId || !a.messageId) throw new ModelError('forbidden', 'Only the kernel may resolve a submitted turn');
    return { result: store.hookScope({ conversationId: a.conversationId, messageId: a.messageId, channelModuleId: a.channelModuleId, admission: a.admission }, chrona.dependencies.mind) };
   }
   case 'channel-origin': {
    if (event.caller?.kind !== 'module' || event.caller.moduleId !== chrona.dependencies.mind) throw new ModelError('forbidden', 'Only the configured Mind may check an observed conversation route');
    const conversation = store.metadata(a.id);
    const admission = store.observations.admission(a.id);
    result = admission && conversation.origin ? { ...conversation.origin, admission } : null;
    break;
   }
   case 'channel-quote': {
    const caller = event.caller;
    if (caller?.kind !== 'module' || event.call?.executionRunId) throw new ModelError('forbidden', 'An active external channel is required');
    result = store.channelQuote(a.runId, caller.moduleId, a.quoteRef ?? '');
    break;
   }
   case 'channel-open': case 'channel-send': case 'channel-status': case 'channel-record-notice': {
    const caller = event.caller;
    if (caller?.kind !== 'module' || event.call?.executionRunId) throw new ModelError('forbidden', 'An active external channel is required');
    let declaration;
    try { declaration = await chrona.call('modules.tools', { target: { moduleId: caller.moduleId, tool: 'channel-capabilities' } }); }
    catch (error) {
     if (!(error instanceof ModelError) || error.code !== 'not_found') throw error;
     throw new ModelError('forbidden', 'The application has no declared Chat channel capability');
    }
    if (!declaration || !('source' in declaration) || declaration.source.hash !== caller.hash || declaration.admission.readOnly !== true)
     throw new ModelError('forbidden', 'The application has no declared Chat channel capability');
    if (event.id === 'channel-open' && (!a.requestKey.trim() || a.requestKey.length > 128) ||
     event.id !== 'channel-open' && (!a.id || a.id.length > 128 || !a.requestId.trim() || a.requestId.length > 200) ||
     event.id === 'channel-send' && (a.text.length > 20_000 || (a.quote?.length ?? 0) > 8_000 || a.quoteRef !== undefined && (a.quote !== undefined || !/^[0-9a-f]{64}$/.test(a.quoteRef)) || (a.images?.length ?? 0) > 10) ||
     event.id === 'channel-record-notice' && (!a.text.trim() || a.text.length > 4_000 || a.pursuitId !== undefined && !/^[a-f0-9-]{36}$/.test(a.pursuitId))) {
     throw new ModelError('invalid', '渠道会话请求超出允许范围');
    }
    const origin = { moduleId: caller.moduleId, name: caller.module };
    if (event.id === 'channel-open') {
     const key = `channel:${digest(JSON.stringify([caller.moduleId, a.requestKey]))}`;
     const previous = store.created(key);
     if (previous) { result = { id: previous.id }; break; }
     const policy = channelConversationToolPolicy(event.params);
     const provider = await newConversationProvider(event.params);
     let tools: ReturnType<typeof defaultTools> = [];
     if (policy.mode !== 'none') {
      const catalog = await discoverTools(chrona.call);
      tools = policy.mode === 'all'
       ? defaultTools(catalog)
       : defaultTools(catalog.filter(tool => policy.tools.includes(`${tool.module}.${tool.name}`)));
     }
     result = { id: store.create(provider, tools, key, false, policy.mode === 'all', origin).id };
     break;
    }
    if (event.id === 'channel-send') {
     const delivery = await store.channelMessage(a.id, origin, a.requestId, a.text, a.images ?? [], a.quote, a.quoteRef);
     result = delivery ? { accepted: true } : null;
    } else if (event.id === 'channel-record-notice') result = store.recordChannelNotice(a.id, origin.moduleId, a.requestId, a.text, a.userReply === true, a.pursuitId);
    else result = await store.channelStatus(a.id, origin.moduleId, a.requestId);
    break;
   }
   case 'delegate': {
    const runId = event.call?.executionRunId;
    if (!runId || !event.call?.id) throw new ModelError('forbidden', '委派只能由当前 Chat 父任务调用');
    const deadline = Math.min(Date.now() + 40_000, (Date.parse(event.call.deadlineAt ?? '') || Infinity) - 1000);
    const input = event.args as DelegationInput;
    const child = await store.reserveDelegation(runId, event.call.id, event.call.key ?? undefined, input, deadline);
    wakeObserver();
    // Start admission while the parent tool call is live. The observer can recover the same receipt.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
     await Promise.race([store.invoke(child.id, child.delegation.requestKey),
      new Promise<void>(resolve => { timer = setTimeout(resolve, Math.max(0, deadline - Date.now())); })]);
    } finally { clearTimeout(timer); }
    let projection = projectDelegation(store.get(child.id), live.get(child.id)?.reply);
    if (input.wait) {
     while (projection.status === 'queued' || projection.status === 'running') {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await new Promise(resolve => setTimeout(resolve, Math.min(250, remaining)));
      projection = projectDelegation(store.get(child.id), live.get(child.id)?.reply);
     }
    }
    result = projection;
    break;
   }
   case 'delegate-status': case 'delegate-stop': {
    const caller = event.caller;
    const parentRunId = event.call?.executionRunId;
    const web = event.id === 'delegate-stop' && caller?.kind === 'module' && caller.moduleId === chrona.dependencies.web;
    if (!parentRunId && caller?.kind !== 'owner' && !web) throw new ModelError('forbidden', '子代理操作仅供父任务、所有者和已绑定的停止入口使用');
    const id = a.runId ?? a.id;
    if (a.runId !== undefined && a.id !== undefined || typeof id !== 'string' || !id.trim() || id.length > 128) {
     throw new ModelError('invalid', '请提供一个子代理执行或会话标识');
    }
    const child = store.delegatedConversation(a.id ?? null, a.runId ?? null);
    if (!child || parentRunId && child.delegation.parentRunId !== parentRunId) throw new ModelError('not_found', '未找到此子代理');
    if (event.id === 'delegate-stop') {
     const stopped = await store.stopDelegation(child.id);
     wakeObserver();
     publishLater(child.id);
     result = projectDelegation(stopped);
    } else result = projectDelegation(child, live.get(child.id)?.reply);
    break;
   }
   case 'read':{
    if (a.detailSeq !== undefined) { result=store.history.detail(a.id,a.detailSeq,a.offset); break; }
    const cached = a.cached === true || a.beforeSeq !== undefined || a.afterSeq !== undefined || a.known !== undefined;
    const conversation = cached ? store.metadata(a.id) : await store.syncRun(a.id,a.observe!==true);
    if (cached && conversation.active) conversation.active = store.history.activePreview(a.id);
    const admission = store.observations.admission(a.id);
    const latest=live.get(a.id), output=store.liveOutput(a.id, conversation.active?.runId);
    if (conversation.active && output) conversation.active = { ...conversation.active, liveReply: output.text, outputSequence: output.sequence };
    if (a.cached === true && conversation.active && latest?.transcript && latest.runId === conversation.active.runId && !conversation.active.ended &&
     stable(committedTranscript(latest.transcript)) === stable(conversation.active.transcript ?? [])) {
     conversation.active = { ...conversation.active, liveReply: output?.text ?? latest.reply, transcript: latest.transcript };
    }
    const source=store.observations.scopeTool();
    const updates=admission?await readMindUpdates(chrona.dependencies.mind,a.id,
     {epoch:source.epoch,scopeRevision:source.revision}):[];
    const current=store.observations.scopeTool();
    result={...conversationView(a.id,a,undefined,conversation),mindUpdates:admission&&current.epoch===source.epoch&&current.revision===source.revision?updates:[]};break;
   }
   case 'run-file-preview': {
    if (event.caller?.kind !== 'module' || event.caller.moduleId !== chrona.dependencies.web || event.call?.executionRunId) {
     throw new ModelError('forbidden', 'Web owns browser Run previews');
    }
    const conversation = store.metadata(a.id) as Conversation;
    const run = conversation.active?.runId === a.runId ? conversation.active : store.history.run(a.id, a.runId);
    if (!run || run.providerId !== a.providerId) throw new ModelError('not_found', 'Run does not belong to this conversation and Provider');
    return { result: await chrona.call('agent.inspect', { runId: a.runId, query: 'preview', version: 2, args: event.args.preview as Record<string, never> }) };
   }
   case 'run-template':
   case 'run-commands': {
    if (event.call?.executionRunId) throw new ModelError('forbidden', '目录和模板仅供用户查看');
    if (event.id === 'run-commands' && !a.runId) {
      const { context, active, settings } = store.metadata(a.id);
      if (active || !context || settings.providerId !== context.providerId) throw new ModelError('conflict', '会话已变化');
      const p = await getProvider(context.providerId, true);
      if (p.hash !== context.hash || p.revision !== context.revision || !p.inspections?.some(entry =>
        entry.query === 'commands' && entry.scope === 'provider' && entry.version === 2)) throw new ModelError('conflict', '提供方已变化');
      const { data } = await chrona.call<{data: {commands: {name: string; source: string}[]}}>('agent.inspect',
        { providerId: p.id, query: 'commands', version: 2, args: {} });
      const latest = store.metadata(a.id);
      if (latest.active || latest.context?.contextId !== context.contextId || latest.settings.providerId !== p.id)
        throw new ModelError('conflict', '会话已变化');
      const commands = new Map<string, unknown>();
      for (const entry of data.commands) if (entry.source === 'builtin' && /^[^\s/\\\p{Cc}\p{Cf}]{1,128}$/u.test(entry.name))
        commands.set(entry.name, { name: entry.name, source: entry.source });
      for (const entry of context.applicationHash === store.version ? context.commands ?? [] : []) if (!commands.has(entry.name)) commands.set(entry.name, entry);
      result = { contextId: context.contextId, commands: [...commands.values()] };
      break;
    }
    const current = () => {
      const run = store.metadata(a.id).active;
      return run?.runId === a.runId && !run.ended && !run.stopRequested;
    };
    if (!current()) throw new ModelError('conflict', '原任务已结束或已切换');
    if (event.id === 'run-template') {
      const { data } = await chrona.call<{ data: { text: string } }>('agent.inspect', { runId: a.runId, query: 'template', version: 1, args: { name: a.name! } });
      if (!current() || typeof data?.text !== 'string' || data.text.length > 16000) throw new ModelError('conflict', '无法核对当前模板');
      result = { runId: a.runId, name: a.name, text: data.text };
      break;
    }
    const lookup = await chrona.call('agent.inspect', { runId: a.runId, query: 'commands', version: 1, args: {} }) as { data: { commands?: unknown[] } };
    if (!current()) throw new ModelError('conflict', '原任务已结束或已切换');
    const commands = new Map<string, { name: string; source: string; description?: string }>();
    for (const value of Array.isArray(lookup.data?.commands) ? lookup.data.commands : []) {
      const entry = value as Record<string, unknown>;
      if (!entry || typeof entry.name !== 'string' || !/^[^\s/\\\p{Cc}\p{Cf}]{1,128}$/u.test(entry.name) ||
          typeof entry.source !== 'string' || !['skill', 'extension', 'prompt'].includes(entry.source)) continue;
      if (!commands.has(entry.name)) commands.set(entry.name, { name: entry.name, source: entry.source,
        ...(typeof entry.description === 'string' && { description: entry.description.slice(0, 500) }) });
    }
    result = { runId: a.runId, commands: [...commands.values()] };
    break;
   }
   case 'transcript-page': {
    const c = store.metadata(a.id) as Conversation;
    if (c.active?.runId !== a.runId && !store.history.run(a.id, a.runId)) {
     throw new ModelError('not_found', '执行记录不属于此对话');
    }
    if (a.archive || a.cursor?.startsWith('archive:')) {
     result = store.history.transcript(a.id, a.runId, a.cursor); break;
    }
    try {
     const reply = await chrona.call('agent.read', {runId: a.runId, transcriptPage: {limit: 50, ...(a.cursor ? {cursor: a.cursor} : {})}});
     if (!('transcriptPage' in reply)) throw new ModelError('failed', '执行记录分页响应缺失');
     const page = reply.transcriptPage as { items: TranscriptItem[] };
     result = { status: 'available', ...page, items: attachDelegations(page.items, store.childPreviews(a.id, [a.runId]), id => live.get(id)?.reply, false) };
    } catch (error) {
     if (!(error instanceof ModelError)) throw error;
     if (error.reason === 'cursor_expired') result = { status: 'expired' };
     else if (error.reason === 'unsupported') result = a.cursor ? { status: 'unsupported' } : store.history.transcript(a.id, a.runId);
     else throw error;
    }
    break;
   }
   case 'draft': {
    const patch=JSON.parse(a.patch);
    if (patch.settings && event.call?.executionRunId) throw new ModelError('forbidden', '会话工具设置需要用户决定');
    result=store.draft(a.id,patch,a.revision);
    break;
   }
   case 'edit': {
    const patch = JSON.parse(a.patch);
    if (patch?.notifyCompletion !== undefined && (event.call?.executionRunId ||
        !(event.caller?.kind === 'owner' || event.caller?.kind === 'module' && event.caller.moduleId === chrona.dependencies.web)))
      throw new ModelError('forbidden', '完成提醒需要用户操作');
    if (patch?.newContext === true) {
     if (event.call?.executionRunId) throw new ModelError('forbidden', '清空上下文需要用户操作');
     result = store.newContext(a.id, patch.confirmed === true);
    } else result = store.edit(a.id, patch);
    break;
   }
   case 'delete':result=store.delete(a.id,a.confirmed);break;
   case 'upload':result=store.upload(a.id,a as ToolArgs & ChannelImage);break;
   case 'detach':result=store.detach(a.id,a.attachmentId);break;
   case 'attachment-content': {
    const ref = imageRef.exec(a.ref);
    if (!ref) throw new ModelError('invalid', '无效的对话附件引用');
    return { result: store.image(ref[1]!, ref[2]!) };
   }
   case 'file-transfer': {
    if (event.caller?.kind !== 'module' || event.caller.moduleId !== chrona.dependencies.web) throw new ModelError('forbidden', 'Web owns the browser file transfer');
    if (a.action === 'read') {
     const ref = imageRef.exec(a.ref);
     if (!ref) throw new ModelError('invalid', '无效的对话附件引用');
     return { result: transfers.offer('GET', () => {
      const { mime, path } = store.imageFile(ref[1]!, ref[2]!);
      return new Response(Bun.file(path), { headers: { 'content-type': mime } });
     }) };
    }
    const id = /^chat\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/.exec(a.ref)?.[1];
    const { name, mime } = event.args;
    if (a.action !== 'write' || !id || typeof name !== 'string' || typeof mime !== 'string') throw new ModelError('invalid', '无效的对话附件上传参数');
    return { result: transfers.offer('POST', async request => {
     const bytes = Buffer.from(await new Response(boundedUpload(request, 2 * 1024 * 1024)).arrayBuffer());
     const conversation = store.upload(id, { name, mime, bytes });
     publishLater(id);
     return Response.json(conversation);
    }) };
   }
   case 'execute': {
    if (event.call?.executionRunId) throw new ModelError('forbidden', '会话执行控制需要用户操作');
    result=await store.dispatch(a.id,a.key,a.kind,typeof a.input === 'string' ? JSON.parse(a.input) : a.input);
    break;
   }
   case 'observations':result=store.observations.observations(a);break;
   case 'request-status': {
    const caller=event.caller;
    const owner=caller?.kind==='owner';
    if(!owner&&!(caller?.kind==='module'&&caller.moduleId===chrona.dependencies.mind))throw new ModelError('forbidden','请求状态仅供所有者和 Mind 核对');
    result=store.requestStatus(a.requestId,!owner);break;
   }
   case 'snapshot':result=store.observations.snapshot(a);break;
   case 'observation-inventory':result=store.observations.inventory(a);break;
   case 'observation-scope':result=store.observations.scopeTool(a);break;
   case 'delivery':{const c=store.work(a.id) as Conversation;if(a.receiptId&&!c.deliveries.some(d=>d.receiptId===a.receiptId))c.deliveries.push({receiptId:a.receiptId,state:'待核对用户指定回执'});result=await deliveries(c);break;}
   default:throw Error('未知工具');
  }
  if (result && changeTools.has(event.id)) {
   const id = event.id === 'channel-record-notice' ? a.id : (result as { id?: string }).id ?? a.id;
   if (event.id === 'delete' && id) live.delete(id);
   if ((result as Conversation).active?.runId || event.id === 'channel-send') wakeObserver();
   if (id) {
    const invalidate = event.id === 'worktree' || event.id === 'delete' || event.id === 'create' || event.id === 'edit' || event.id === 'channel-open' || event.id === 'channel-send' || event.id === 'execute' ||
      (event.id === 'draft' && !!(result as Conversation).queue?.paused);
    publishLater(id, invalidate);
   }
  }
  if (event.id === 'execute' && a.receiptOnly) {
    const { key, kind, status, error, recoveryNotice } = store.history.operation(a.id, a.key);
    result = { id: a.id, operations: [{ key, kind, status, error, recoveryNotice }] };
  } else if (event.id === 'draft' && a.receiptOnly) {
    const { id, revision, autoTools } = result as Conversation;
    result = { id, revision, autoTools };
  } else if (event.id === 'execute') {
    result = conversationView(a.id, {}, a.key, result as Conversation);
  } else if (!(result as Conversation)?.window && Array.isArray((result as Conversation)?.messages) && Array.isArray((result as Conversation).operations)) {
    result = conversationView((result as Conversation).id);
  }
  return { result: structuredChannelTools.has(event.id) ? result : { json: boundedJson(result) } };
 }catch(e){const error=e as Error & {code?:string};console.error(JSON.stringify({component:'chat',event:event.id,error:error.message}));throw new ModelError(error.code??'failed',error.message);}
});
on('activated',async()=>{
 // The approved integration observes future sent facts by default; any explicit scope choice wins.
 const learning=store.observations.scopeTool();if(learning.revision===0&&!learning.enabled)store.observations.scopeTool({expectedRevision:0,enabled:true});
});
on('register', async () => {
 const moduleId = chrona.dependencies.web;
 if (!moduleId) throw Error('web 未安装或未绑定');
 const meta = JSON.parse(readFileSync(join(chrona.paths.module, 'meta.json'), 'utf8'));
 await chrona.call({moduleId,tool:'page-set'},{id:'main',title:meta.title,layout:'workspace',...('icon' in meta?{icon:meta.icon}:{}),description:meta.descriptionEn,
  localizations:{'zh-CN':{title:meta.titleZh,description:meta.description}},content:{tool:'attachment-content'},transfer:{tool:'file-transfer'},javascript:readFileSync(join(chrona.paths.module,'dist/ui.js'),'utf8'),css:readFileSync(join(chrona.paths.module,'dist/ui.css'),'utf8'),tools:['catalog','list','project','browse-directories','workspace','worktree','create','read','locate-question','mark-read','run-commands','run-template','transcript-page','delegate-stop','draft','edit','delete','upload','detach','execute','delivery','observation-scope']});
});
