import { on, onDisconnect, chrona, ModelError, type CallTarget, type CallOptions } from 'chrona';
import { readFileSync } from 'node:fs';
import { rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Store } from './state';
import { receiptWithMembers, submittedReceipts } from './delivery';
import { readMindUpdates } from './mind-updates';
import { mindTaskCall } from './mind-tasks';
import { discoverTools, defaultTools } from './tool-selection';
import { bindDirectory, browseDirectories, inspectEnvironment, offlineEnvironment, sameHost, supports } from './projects';
import type { Conversation, Delivery, ModuleDirectory, Project, ProviderConfig, ProviderList } from './view-types';
type InputSchema = { properties?: Record<string, InputSchema | undefined> };
type ToolArgs = { id: string; requestKey: string; requestId: string; emptyTools?: boolean; observe?: boolean; cached?: boolean; patch: string;
 key: string; kind: string; input: string; confirmed: boolean; revision: number; attachmentId: string; ref: string; pursuitId?: string; type: string; receiptId?: string; runId: string; cursor?: string;
 projectId?: string; conversationId?: string; providerId?: string; workspace?: { path: string }; path?: string; includeHidden?: boolean;
 action?: string; values?: Record<string, unknown>; name?: string; archiveConversations?: boolean; pinned?: boolean; archived?: boolean; defaults?: Project['defaults'];
 text: string; userReply?: boolean; quote?: string; images?: {name: string; mime: string; base64: string}[] };
const store=new Store(chrona.paths.data,chrona.paths.content,chrona.call);
store.version=chrona.self.hash;
store.moduleId=chrona.self.moduleId;
const setupPath = join(chrona.paths.data, 'chat-setup.json');
const providerIdPattern = /^[a-z][a-z0-9-]{0,63}$/;
async function configuredProvider(): Promise<string | null | undefined> {
 const file = Bun.file(setupPath);
 if (!await file.exists()) return undefined;
 const value = (await file.json() as { provider?: unknown })?.provider;
 if (value !== null && (typeof value !== 'string' || !providerIdPattern.test(value))) {
  throw Error('默认 Provider 配置无效');
 }
 return value;
}
async function newConversationProvider() {
 const preference = await configuredProvider();
 const registered = typeof preference === 'string' ? await chrona.call('agent.providers', { id: preference }) as ProviderList : await providers();
 const conversations = registered.items.filter(provider => provider.capabilities.conversation);
 if (typeof preference === 'string') return conversations.some(provider => provider.id === preference) ? preference : '';
 const available = conversations.filter(provider => provider.available);
 return available.length === 1 ? available[0].id : '';
}
const dep=(name:string,tool:string)=>{const moduleId=chrona.dependencies[name];if(!moduleId)throw Error(name+' 未安装或未绑定');return {moduleId,tool};};
function readModelsPage(value: unknown): {defaultModel:string|null;nextCursor:string|null;models:ProviderConfig['models']} {
 if(!value || typeof value!=='object' || !('data' in value) || !value.data || typeof value.data!=='object') throw Error('模型目录响应无效');
 const {defaultModel,nextCursor,models}=value.data as Record<string,unknown>;
 if((defaultModel!==null && typeof defaultModel!=='string') || (nextCursor!==null && typeof nextCursor!=='string') || !Array.isArray(models) || models.length>100) throw Error('模型目录分页无效');
 const items=models.map((model:unknown)=>{
  if(!model || typeof model!=='object') throw Error('模型条目无效');
  const {id,label,effort}=model as Record<string,unknown>;
  if(typeof id!=='string' || !id || typeof label!=='string' || !label) throw Error('模型条目无效');
  if(effort===null) return {value:id,label,effort};
  if(!effort || typeof effort!=='object') throw Error('模型思考强度无效');
  const {options,default:initial}=effort as Record<string,unknown>;
  if(!Array.isArray(options) || !options.length || options.length>32 || options.some(v=>typeof v!=='string' || !v) || (initial!==null && (typeof initial!=='string' || !options.includes(initial)))) throw Error('模型思考强度无效');
  return {value:id,label,effort:{options,default:initial}};
 });
 return {defaultModel,nextCursor,models:items};
}
async function providers(call: typeof chrona.call = chrona.call): Promise<ProviderList> {
 const items: ProviderList['items'] = [];
 let cursor: string | undefined;
 do {
  const page = await call('agent.providers', cursor ? { cursor } : {}) as ProviderList & { nextCursor?: string | null };
  items.push(...page.items);
  cursor = page.nextCursor ?? undefined;
 } while (cursor);
 return { items };
}
async function chatSettings(action = 'read', values?: ToolArgs['values']) {
 if (action !== 'read' && action !== 'write') throw new ModelError('invalid', '设置操作格式无效');
 const selected = values?.defaultProvider;
 if (action === 'write' && (typeof selected !== 'string' || (selected && !providerIdPattern.test(selected)))) {
  throw new ModelError('invalid', '默认 Provider 配置无效');
 }
 const conversations = (await providers()).items.filter(provider => provider.capabilities.conversation);
 let current = await configuredProvider();
 if (action === 'write' && typeof selected === 'string') {
  if (selected && !conversations.some(provider => provider.id === selected)) throw new ModelError('invalid', '请选择已注册的对话提供方');
  current = selected || null;
  const temporary = `${setupPath}.${crypto.randomUUID()}.tmp`;
  try {
   await writeFile(temporary, JSON.stringify({ provider: current }, null, 2) + '\n', { mode: 0o600 });
   await rename(temporary, setupPath);
  } finally { await rm(temporary, { force: true }); }
  if (chrona.dependencies.web) await chrona.call(dep('web', 'publish'), { topic: 'chat.settings.updated', invalidate: ['settings'] })
   .catch(() => console.error(JSON.stringify({ component: 'chat', event: 'settings_publish_failed' })));
 }
 const options: { value: string; label: string; description?: string }[] = conversations.map(provider => ({ value: provider.id, label: provider.name, description: provider.available ? '当前在线' : '当前离线' }));
 if (current && !options.some(option => option.value === current)) options.push({ value: current, label: current, description: '未注册' });
 return { version: 1, sections: [{ id: 'defaults', title: '新对话默认设置',
  description: '未绑定特定项目默认提供方时，新建通用对话优先使用的执行提供方。',
  fields: [{ key: 'defaultProvider', kind: 'select', label: '默认提供方', placeholder: '自动（仅有一个可用提供方时自动选中）', options }],
 }], values: { defaultProvider: current ?? '' } };
}
async function getProvider(id: string | undefined) {
 if (!id) throw new ModelError('invalid', '请选择目录所在节点的提供方');
 const result = await chrona.call('agent.providers', { id }) as ProviderList;
 const provider = result.items.find(item => item.id === id);
 if (!provider) throw new ModelError('not_found', '提供方不存在');
 return provider;
}
async function catalog(callId?:string){
 const started=performance.now(),startedAt=new Date().toISOString();
 const spans:{target:string;startMs:number;durationMs:number}[]=[];
 const call=async<T=unknown>(target:CallTarget,args?:Record<string,unknown>,options?:CallOptions):Promise<T>=>{
  const start=performance.now();
  try{return await chrona.call<T>(target,args,options);}
  finally{spans.push({target:typeof target==='string'?target:`${target.moduleId}.${target.tool}`,startMs:start-started,durationMs:performance.now()-start});}
 };
 try{
 const [registered,tools]=await Promise.all([providers(call),discoverTools(call, true)]);
 const configs:Record<string,ProviderConfig>={};
 await Promise.all(registered.items.map(async p=>{
  const cfg:ProviderConfig={models:[],defaultModel:null,warning:''};configs[p.id]=cfg;
  const warnings:string[]=[];
  await Promise.all([(async()=>{
  if (!supports(p, 'environment')) return;
  cfg.environment = offlineEnvironment(p);
  cfg.offline = !p.available;
  if (!p.available) { cfg.offlineReason = '执行节点或驱动当前不可用'; return; }
  try { cfg.environment = await inspectEnvironment(call, p); }
  catch (error) { cfg.offlineReason = String((error as Error).message); cfg.offline = true; }
  })(),(async()=>{
  if(p.configuration){
   try{const target={moduleId:p.moduleId,tool:p.configuration.tool};const contract=await call('modules.tools',{target});const schema=(contract as {inputSchema?:InputSchema}).inputSchema;
    // This is a read-only view of the discovered configuration contract.
    if(schema?.properties?.view){const view=await call(target,{view:true});cfg.view=view;}
   }catch(e){warnings.push((e as Error).message);console.error(JSON.stringify({component:'chat',event:'configuration_read_failed',provider:p.id,error:String(e)}));}
  }
  })(),(async()=>{
  if(p.available && p.inspections?.some(item=>item.query==='models' && item.scope==='provider' && item.version===1)){
   try{
    for(let attempt=0;attempt<2;attempt++){
     let cursor:string|null=null;
     const visited=new Set<string>();
     const models:ProviderConfig['models']=[];
     let defaultModel:string|null=null;
     try{
      do{
       const page=readModelsPage(await call('agent.inspect',{providerId:p.id,query:'models',version:1,args:cursor ? {cursor} : {}}));
       defaultModel=page.defaultModel;
       models.push(...page.models);
       cursor=page.nextCursor;
       if(cursor && visited.has(cursor)) throw Error('模型目录分页游标重复');
       if(cursor) visited.add(cursor);
      }while(cursor && visited.size<50);
     }catch(error){
      if(attempt===0 && cursor && error instanceof ModelError && error.code==='conflict') continue;
      throw error;
     }
     cfg.models=models;
     cfg.defaultModel=defaultModel;
     if(cursor) warnings.push('模型目录仅显示前 50 页');
     break;
    }
   }catch(e){warnings.push((e as Error).message);console.error(JSON.stringify({component:'chat',event:'models_read_failed',provider:p.id,error:String(e)}));}
  }
  })()]);cfg.warning=warnings.filter(Boolean).join('；');
 }));
 return {providers:registered.items,tools,configs,projects:store.projects()};
 }finally{console.error(JSON.stringify({component:'chat',event:'catalog_timing',callId,startedAt,durationMs:performance.now()-started,spans}));}
}
async function deliveries(c:Conversation){
 const receipts=submittedReceipts(c) as Delivery[];
 for(const d of receipts){try{
  d.receipt=receiptWithMembers(await chrona.call<NonNullable<Delivery['receipt']>>('modules.receipt',{receiptId:d.receiptId}));const r=d.receipt;
  d.requestKey=r.requestKey;d.approvalId=r.approvalId;d.state=({submitted:'候选已提交',pending_approval:'待批准',approved:'候选已批准',rejected:'候选已拒绝'} as Record<string,string>)[r.state]??'未知';
  const installed=await chrona.call('modules.list',{limit:100}) as ModuleDirectory;
  d.members=[];for(const member of r.members){const m=installed.items.find(m=>m.id===member.moduleId);const activated=m?.activeHash===member.hash&&m.health?.activation?.hash===member.hash&&m.health.activation.status==='verified';d.members.push({...member,implementationCheck:member.status,activation:activated?'已安装激活':'未知或尚未激活',health:m?.health??null,pageIdentity:'未知：公开 web.pages 只返回调用应用自己的页面，未提供其他应用的版本绑定页面查询',browserAcceptance:'未知，需要独立浏览器证据'});
  }
 }catch(e){d.error=(e as Error).message;d.state='回执核对未知';}}
 const current=store.get(c.id) as Conversation;
 const updates=new Map(receipts.map(receipt=>[receipt.receiptId,receipt]));
 current.deliveries=[...current.deliveries.filter(receipt=>!updates.has(receipt.receiptId)),...receipts];
 return store.save(current);
}
const live = new Map<string, { runId: string; reply?: string | null }>();
const changeTools = new Set(['create', 'execute', 'edit', 'delete', 'upload', 'detach', 'draft', 'channel-open', 'channel-send', 'channel-record-notice']);
const pendingPublications = new Map<string, boolean>();
async function publishConversation(id: string, invalidate = false) {
 try {
  await chrona.call(dep('web', 'publish'), { topic: 'conversation.updated', payload: { id }, ...(invalidate ? { invalidate: ['runs', 'today', 'recent-chat'] } : {}) });
 } catch (error) {
  pendingPublications.set(id, (pendingPublications.get(id) ?? false) || invalidate);
  console.error(JSON.stringify({ component: 'chat', event: 'web_publish_failed', id, error: String(error) }));
 }
}
function visibleRun(run: Conversation['active'], reply?: string | null) {
 return JSON.stringify(run && [run.runId, run.transcript, run.events?.length, run.interactions, run.ended, run.observedStatus, run.stopRequested, run.stopConfirmed, run.executionError, run.error, reply]);
}
on('tool',async event=>{
 const a=event.args as ToolArgs;let result:unknown;

 try{
  switch(event.id){
   case 'catalog':result=await catalog(event.call?.id);break;
   case 'list':result={items:store.list()};break;
   case 'default-provider': return { result: { provider: await configuredProvider() ?? null } };
   case 'settings':
    if (event.call?.executionRunId) throw new ModelError('forbidden', '默认提供方设置需要用户操作');
    return { result: await chatSettings(a.action, a.values) };
   case 'task-view':case 'task-control':result=await mindTaskCall((target,args)=>chrona.call(target,args),chrona.dependencies,event.caller,event.id,a);break;
   case 'browse-directories':
    if (event.call?.executionRunId) throw new ModelError('forbidden', '目录浏览需要用户操作');
    result = await browseDirectories(chrona.call, await getProvider(a.providerId), a.path, a.includeHidden); break;
   case 'project': {
    if (event.call?.executionRunId) throw new ModelError('forbidden', '项目设置需要用户操作');
    if (a.action === 'list') result = { items: store.projects() };
    else if (a.action === 'create') {
     const binding = a.conversationId ? store.get(a.conversationId).workspace : await bindDirectory(chrona.call, await getProvider(a.providerId), a.path!);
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
      ...(a.defaults !== undefined ? { defaults: a.defaults } : {}) });
    } else if (a.action === 'remove' && a.confirmed) result = store.removeProject(a.id, a.archiveConversations);
    else throw new ModelError('invalid', '项目操作无效或尚未确认');
    break;
   }
   case 'create': {
    result = store.created(a.requestKey, a.emptyTools === true);
    if (result) break;
    if ((a.projectId || a.workspace) && event.call?.executionRunId) throw new ModelError('forbidden', '工作目录需要用户选择');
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
    } else if (!binding && !provider) provider = await newConversationProvider();
    if (project && provider && provider !== project.defaults?.providerId && !sameHost(project.binding, await inspectEnvironment(chrona.call, await getProvider(provider)))) {
     throw new ModelError('invalid', '提供方必须属于项目节点');
    }
    const catalog = a.emptyTools ? [] : await discoverTools(chrona.call);
    const preferred = project?.defaults?.tools;
    const tools = preferred && !a.emptyTools ? defaultTools(catalog.filter(tool => preferred.includes(`${tool.module}.${tool.name}`))) : defaultTools(catalog);
    const defaults = project?.defaults?.providerId && project.defaults.providerId !== provider ? undefined : project?.defaults;
    result = store.create(provider, tools, a.requestKey, a.emptyTools === true, !a.emptyTools && !preferred, undefined,
     binding ? { ...binding, projectId: project?.id ?? null } : undefined, defaults);
    break;
   }
   case 'channel-origin': {
    if (event.caller?.kind !== 'module' || event.caller.moduleId !== chrona.dependencies.mind) throw new ModelError('forbidden', 'Only the configured Mind may check an observed conversation route');
    const conversation = store.get(a.id);
    const admission = store.observations.admission(a.id);
    result = admission && conversation.origin ? { ...conversation.origin, admission } : null;
    break;
   }
   case 'channel-open': case 'channel-send': case 'channel-status': case 'channel-record-notice': {
    const caller = event.caller;
    if (caller?.kind !== 'module' || caller.module !== 'qq') throw new ModelError('forbidden', '渠道会话仅供已安装的 QQ 应用调用');
    if (event.id === 'channel-open' && (!a.requestKey.trim() || a.requestKey.length > 128) ||
     event.id !== 'channel-open' && (!a.id || a.id.length > 128 || !a.requestId.trim() || a.requestId.length > 200) ||
     event.id === 'channel-send' && (a.text.length > 20_000 || (a.quote?.length ?? 0) > 8_000 || (a.images?.length ?? 0) > 10) ||
     event.id === 'channel-record-notice' && (!a.text.trim() || a.text.length > 4_000 || a.pursuitId !== undefined && !/^[a-f0-9-]{36}$/.test(a.pursuitId))) {
     throw new ModelError('invalid', '渠道会话请求超出允许范围');
    }
    const origin = { moduleId: caller.moduleId, name: caller.module };
    if (event.id === 'channel-open') {
     const key = `channel:${new Bun.CryptoHasher('sha256').update(JSON.stringify([caller.moduleId, a.requestKey])).digest('hex')}`;
     const previous = store.created(key);
     if (previous) { result = { id: previous.id }; break; }
     const provider = await newConversationProvider();
     result = { id: store.create(provider, [], key, false, false, origin).id };
     break;
    }
    store.mindTarget = chrona.dependencies.mind ? {moduleId:chrona.dependencies.mind,tool:'context'} : null;
    if (event.id === 'channel-send') {
     const delivery = await store.channelMessage(a.id, origin, a.requestId, a.text, a.images ?? [], a.quote);
     result = delivery ? { accepted: true } : null;
    } else if (event.id === 'channel-record-notice') result = store.recordChannelNotice(a.id, origin.moduleId, a.requestId, a.text, a.userReply === true, a.pursuitId);
    else result = await store.channelStatus(a.id, origin.moduleId, a.requestId);
    break;
   }
   case 'read':{
    const conversation=a.cached===true ? {...store.get(a.id)} as Conversation : await store.reconcile(a.id,a.observe!==true) as Conversation,admission=store.observations.admission(a.id);
    const latest=live.get(a.id);
    if(conversation.active && latest && latest.runId===conversation.active.runId && latest.reply && !conversation.active.ended) conversation.active={...conversation.active,liveReply:latest.reply};
    const source=store.observations.scopeTool();
    const updates=admission?await readMindUpdates((target,args)=>chrona.call(target,args),chrona.dependencies.mind,a.id,
     {epoch:source.epoch,scopeRevision:source.revision}):[];
    const current=store.observations.scopeTool();
    result={...conversation,mindUpdates:admission&&current.epoch===source.epoch&&current.revision===source.revision?updates:[]};break;
   }
   case 'transcript-page': {
    const c = store.get(a.id) as Conversation;
    if (c.active?.runId !== a.runId && !c.messages.some(message => message.run?.runId === a.runId)) {
     throw new ModelError('not_found', '执行记录不属于此对话');
    }
    try {
     const reply = await chrona.call('agent.read', {runId: a.runId, transcriptPage: {limit: 50, ...(a.cursor ? {cursor: a.cursor} : {})}});
     if (!('transcriptPage' in reply)) throw new ModelError('failed', '执行记录分页响应缺失');
     result = { status: 'available', ...reply.transcriptPage };
    } catch (error) {
     if (!(error instanceof ModelError)) throw error;
     if (error.reason === 'cursor_expired') result = { status: 'expired' };
     else if (error.reason === 'unsupported') result = { status: 'unsupported' };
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
    if (patch?.newContext === true) {
     if (event.call?.executionRunId) throw new ModelError('forbidden', '清空上下文需要用户操作');
     result = store.newContext(a.id, patch.confirmed === true);
    } else result = store.edit(a.id, patch);
    break;
   }
   case 'delete':result=store.delete(a.id,a.confirmed);break;
   case 'upload':result=store.upload(a.id,a);break;
   case 'detach':result=store.detach(a.id,a.attachmentId);break;
   case 'attachment-content': {
    const ref = /^chat\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/.exec(a.ref);
    if (!ref) throw new ModelError('invalid', '无效的对话附件引用');
    return { result: store.image(ref[1]!, ref[2]!) };
   }
   case 'execute': {
    if (['answer', 'revoke-tool-allowances', 'send'].includes(a.kind) && event.call?.executionRunId) {
     throw new ModelError('forbidden', '会话确认和撤销需要用户决定');
    }
    store.mindTarget=chrona.dependencies.mind?{moduleId:chrona.dependencies.mind,tool:'context'}:null;
    result=await store.operate(a.id,a.key,a.kind,typeof a.input === 'string' ? JSON.parse(a.input) : a.input);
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
   case 'native':{const c=store.get(a.id) as Conversation;const runId=c.active?.runId??[...c.messages].reverse().find(m=>m.run)?.run?.runId;if(!runId)throw Error('需要已有执行；不会为发现配置启动新任务');if(!['get_state','get_available_models'].includes(a.type))throw Error('仅开放原生只读状态/模型查询');result=await chrona.call('agent.native',{runId,request:{type:a.type}},{key:a.key});break;}
   case 'delivery':{const c=store.get(a.id) as Conversation;if(a.receiptId&&!c.deliveries.some(d=>d.receiptId===a.receiptId))c.deliveries.push({receiptId:a.receiptId,state:'待核对用户指定回执'});result=await deliveries(c);break;}
   default:throw Error('未知工具');
  }
  if (result && changeTools.has(event.id)) {
   const id = event.id === 'channel-record-notice' ? a.id : (result as { id?: string }).id ?? a.id;
   if (event.id === 'delete' && id) live.delete(id);
   if ((result as Conversation).active?.runId || event.id === 'channel-send') wakeObserver();
   if (id) void publishConversation(id, event.id === 'delete' || event.id === 'create' || event.id === 'edit' || event.id === 'channel-open' || event.id === 'channel-send' || event.id === 'execute');
  }
  return {result:{json:JSON.stringify(result)}};
 }catch(e){const error=e as Error & {code?:string};console.error(JSON.stringify({component:'chat',event:event.id,error:error.message}));throw new ModelError(error.code??'failed',error.message);}
});
on('activated',async()=>{
 // The approved integration observes future sent facts by default; any explicit scope choice wins.
 const learning=store.observations.scopeTool();if(learning.revision===0&&!learning.enabled)store.observations.scopeTool({expectedRevision:0,enabled:true});
 await chrona.call(dep('web','page-set'),{id:'main',title:'Chat',layout:'workspace',icon:'message-square',description:'Start a conversation or continue ongoing work.',content:{tool:'attachment-content'},javascript:readFileSync(join(chrona.paths.module,'dist/ui.js'),'utf8'),css:readFileSync(join(chrona.paths.module,'dist/ui.css'),'utf8'),tools:['catalog','list','project','browse-directories','create','read','transcript-page','draft','edit','delete','upload','detach','execute','native','delivery','observation-scope','task-view','task-control']});
});

// Observe existing runs independently of the browser and keep partial text in memory.
let observationTimer: ReturnType<typeof setTimeout>;
let disconnected = false;
function scheduleObservation(delay: number) {
 if (disconnected) return;
 observationTimer = setTimeout(() => void observe(), delay);
 observationTimer.unref();
}
let observing = false;
async function observe() {
 observing = true;
 let active = false;
 try {
  await Promise.all([...pendingPublications].map(([id, invalidate]) => {
   pendingPublications.delete(id);
   return publishConversation(id, invalidate);
  }));
  const rows = store.activeRuns();
  active = rows.length > 0;
  await Promise.all(rows.map(async row => {
   try {
    const run = row.active;
    const previous = live.get(row.id);
    const next = await store.reconcile(row.id, false) as Conversation;
    const visible = next.active;
    if (visible?.runId && !visible.ended) live.set(row.id, {runId: visible.runId, reply: visible.liveReply});
    else live.delete(row.id);
    const ended = !visible || !run.ended && !!visible.ended;
    if (ended || visibleRun(run, previous?.reply) !== visibleRun(visible, visible?.liveReply)) await publishConversation(row.id, ended);
   } catch (error) {
    console.error(JSON.stringify({component:'chat',event:'foreground_observation_failed',id:row.id,error:String(error)}));
   }
  }));
 } catch (error) {
  console.error(JSON.stringify({ component: 'chat', event: 'foreground_inventory_failed', error: String(error) }));
 } finally {
  observing = false;
  scheduleObservation(active ? 250 : pendingPublications.size ? 1_000 : 10_000);
 }
}
function wakeObserver() {
 if (observing || disconnected) return;
 clearTimeout(observationTimer);
 scheduleObservation(250);
}
scheduleObservation(10_000);
onDisconnect(()=>{disconnected=true;clearTimeout(observationTimer);});
