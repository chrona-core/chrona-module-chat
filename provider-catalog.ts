import { chrona, ModelError, type CallTarget, type CallOptions } from 'chrona';
import { rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { discoverTools } from './tool-selection';
import { inspectEnvironment, offlineEnvironment, supports } from './projects';
import type { Project, ProviderConfig, ProviderList } from './view-types';

type InputSchema = { properties?: Record<string, InputSchema | undefined> };
export type ChannelToolMode = 'none' | 'selected' | 'all';
type ChatSetup = { provider: string | null; channelToolMode: ChannelToolMode; channelTools: string[] };
const setupPath = join(chrona.paths.data, 'chat-setup.json');
const providerIdPattern = /^[a-z][a-z0-9-]{0,63}$/;
const toolNamePattern = /^[\w-]+\.[\w-]+$/;
const channelToolModes = new Set<ChannelToolMode>(['none', 'selected', 'all']);
function parseChannelToolList(raw: unknown): string[] {
 if (typeof raw !== 'string') throw new ModelError('invalid', '外部渠道默认工具列表格式无效');
 const items = raw.split(/[\n,]+/).map(item => item.trim()).filter(Boolean);
 if (items.length > 200 || new Set(items).size !== items.length || items.some(item => !toolNamePattern.test(item))) {
  throw new ModelError('invalid', '外部渠道默认工具列表无效，请使用逗号或换行分隔不重复的 module.tool');
 }
 return items;
}
async function readSetup(): Promise<ChatSetup> {
 const file = Bun.file(setupPath);
 if (!await file.exists()) return { provider: null, channelToolMode: 'none', channelTools: [] };
 const raw = await file.json() as { provider?: unknown; channelToolMode?: unknown; channelTools?: unknown };
 const provider = raw?.provider ?? null;
 if (provider !== null && (typeof provider !== 'string' || !providerIdPattern.test(provider))) {
  throw Error('默认 Provider 配置无效');
 }
 const mode = raw?.channelToolMode ?? 'none';
 if (typeof mode !== 'string' || !channelToolModes.has(mode as ChannelToolMode)) {
  throw Error('外部渠道工具策略配置无效');
 }
 const tools = raw?.channelTools ?? [];
 if (!Array.isArray(tools) || tools.length > 200 || new Set(tools).size !== tools.length || tools.some(item => typeof item !== 'string' || !toolNamePattern.test(item))) {
  throw Error('外部渠道默认工具列表配置无效');
 }
 return { provider, channelToolMode: mode as ChannelToolMode, channelTools: tools };
}
export async function channelConversationToolPolicy(): Promise<{ mode: ChannelToolMode; tools: string[] }> {
 const setup = await readSetup();
 return { mode: setup.channelToolMode, tools: setup.channelTools };
}
export async function newConversationProvider() {
 const preference = (await readSetup()).provider;
 const registered = typeof preference === 'string' ? await chrona.call('agent.providers', { id: preference }) as ProviderList : await providers();
 const conversations = registered.items.filter(provider => provider.capabilities.conversation);
 if (typeof preference === 'string') return conversations.some(provider => provider.id === preference) ? preference : '';
 const available = conversations.filter(provider => provider.available);
 return available.length === 1 ? available[0].id : '';
}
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
export async function providers(call: (target: 'agent.providers', args: { cursor?: string }) => Promise<unknown> = chrona.call): Promise<ProviderList> {
 const items: ProviderList['items'] = [];
 let cursor: string | undefined;
 do {
  const page = await call('agent.providers', cursor ? { cursor } : {}) as ProviderList & { nextCursor?: string | null };
  items.push(...page.items);
  cursor = page.nextCursor ?? undefined;
 } while (cursor);
 return { items };
}
export async function chatSettings(action = 'read', values?: Record<string, unknown>) {
 if (action !== 'read' && action !== 'write') throw new ModelError('invalid', '设置操作格式无效');
 const setup = await readSetup();
 const conversations = (await providers()).items.filter(provider => provider.capabilities.conversation);
 if (action === 'write') {
  if (!values || typeof values !== 'object' || Array.isArray(values)) throw new ModelError('invalid', '设置值格式无效');
  if (values.defaultProvider !== undefined) {
   const selected = values.defaultProvider;
   if (typeof selected !== 'string' || (selected && !providerIdPattern.test(selected))) {
    throw new ModelError('invalid', '默认 Provider 配置无效');
   }
   if (selected && !conversations.some(provider => provider.id === selected)) throw new ModelError('invalid', '请选择已注册的对话提供方');
   setup.provider = selected || null;
  }
  if (values.channelToolMode !== undefined) {
   if (typeof values.channelToolMode !== 'string' || !channelToolModes.has(values.channelToolMode as ChannelToolMode)) {
    throw new ModelError('invalid', '外部渠道工具策略无效');
   }
   setup.channelToolMode = values.channelToolMode as ChannelToolMode;
  }
  if (values.channelTools !== undefined) {
   setup.channelTools = parseChannelToolList(values.channelTools);
  }
  const temporary = `${setupPath}.${crypto.randomUUID()}.tmp`;
  try {
   await writeFile(temporary, JSON.stringify(setup, null, 2) + '\n', { mode: 0o600 });
   await rename(temporary, setupPath);
  } finally { await rm(temporary, { force: true }); }
  const moduleId = chrona.dependencies.web;
  if (moduleId) await chrona.call({ moduleId, tool: 'publish' }, { topic: 'chat.settings.updated', invalidate: ['settings'] })
   .catch(() => console.error(JSON.stringify({ component: 'chat', event: 'settings_publish_failed' })));
 }
 const options: { value: string; label: string; description?: string }[] = conversations.map(provider => ({ value: provider.id, label: provider.name, description: provider.available ? '当前在线' : '当前离线' }));
 if (setup.provider && !options.some(option => option.value === setup.provider)) options.push({ value: setup.provider, label: setup.provider, description: '未注册' });
 return {
  version: 1,
  sections: [
   {
    id: 'defaults',
    title: '新对话默认设置',
    description: '未绑定特定项目默认提供方时，新建通用对话优先使用的执行提供方。',
    fields: [{ key: 'defaultProvider', kind: 'select', label: '默认提供方', placeholder: '自动（仅有一个可用提供方时自动选中）', options }],
   },
   {
    id: 'channel-tools',
    title: '外部渠道默认工具',
    description: '控制 QQ 等外部渠道新建对话时默认启用的可委派工具，仅影响后续新创建的渠道对话。',
    fields: [
     {
      key: 'channelToolMode',
      kind: 'select',
      label: '工具启用策略',
      options: [
       { value: 'none', label: '不启用工具', description: '最保守：新渠道对话默认不附带工具' },
       { value: 'selected', label: '仅启用指定工具', description: '按下方白名单启用可用工具' },
       { value: 'all', label: '启用全部可委派工具', description: '与 Web 新对话一致，高危操作仍需审批' },
      ],
     },
     {
      key: 'channelTools',
      kind: 'string',
      label: '指定工具白名单',
      description: '仅在“仅启用指定工具”模式生效，逗号或换行分隔 module.tool（如 files.read, chat.list）。',
      placeholder: 'files.read, chat.list',
      monospace: true,
     },
    ],
   },
  ],
  values: {
   defaultProvider: setup.provider ?? '',
   channelToolMode: setup.channelToolMode,
   channelTools: setup.channelTools.join(', '),
  },
 };
}
export async function getProvider(id: string | undefined, declarationsOnly = false) {
 if (!id) throw new ModelError('invalid', '请选择目录所在节点的提供方');
 const result = await chrona.call('agent.providers', { id, ...(declarationsOnly && { declarationsOnly }) }) as ProviderList;
 const provider = result.items.find(item => item.id === id);
 if (!provider) throw new ModelError('not_found', '提供方不存在');
 return provider;
}
async function readProviderModels(id: string, call: (target: CallTarget, args: Record<string, unknown>, options: CallOptions) => Promise<unknown>, cwd?: string) {
 const deadline = Date.now() + 20_000;
 for (let attempt = 0; ; attempt++) {
  let cursor: string | null = null;
  const visited = new Set<string>();
  const models: ProviderConfig['models'] = [];
  let defaultModel: string | null = null;
  try {
   do {
    const timeoutMs = deadline - Date.now();
    if (timeoutMs <= 0) throw Error('模型目录读取超时');
    const page = readModelsPage(await call('agent.inspect', { providerId: id, query: 'models', version: 1, args: { ...(cursor && { cursor }), ...(cwd && { cwd }) } }, { timeoutMs }));
    defaultModel = page.defaultModel;
    models.push(...page.models);
    cursor = page.nextCursor;
    if (cursor && visited.has(cursor)) throw Error('模型目录分页游标重复');
    if (cursor) visited.add(cursor);
   } while (cursor && visited.size < 50);
   return { models, defaultModel, warning: cursor ? '模型目录仅显示前 50 页' : '' };
  } catch (error) {
   if (attempt === 0 && cursor && error instanceof ModelError && error.code === 'conflict') continue;
   throw error;
  }
 }
}
export async function providerModels(id: string, hash?: string, cwd?: string) {
 const provider = await getProvider(id);
 if (!provider.available || provider.hash !== hash || !supports(provider, 'models')) throw new ModelError('conflict', '提供方已变化，请刷新模型目录');
 return readProviderModels(id, chrona.call, cwd);
}
export async function catalog(projects: () => Project[], callId?:string, deferModels = false){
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
  if(!deferModels && p.configuration){
   try{const target={moduleId:p.moduleId,tool:p.configuration.tool};const contract=await call('modules.tools',{target});const schema=(contract as {inputSchema?:InputSchema}).inputSchema;
    // This is a read-only view of the discovered configuration contract.
    if(schema?.properties?.view){const view=await call(target,{view:true});cfg.view=view;}
   }catch(e){warnings.push((e as Error).message);console.error(JSON.stringify({component:'chat',event:'configuration_read_failed',provider:p.id,error:String(e)}));}
  }
  })(),(async()=>{
  if (!p.available || !supports(p, 'models')) return;
  if (deferModels) { cfg.modelsPending = true; return; }
  try {
   const result = await readProviderModels(p.id, call);
   Object.assign(cfg, result);
   warnings.push(result.warning);
  } catch (error) { warnings.push((error as Error).message); }
  })()]);cfg.warning=warnings.filter(Boolean).join('；');
 }));
 return {providers:registered.items,tools,configs,projects:projects(), ...(chrona.dependencies.notify && { notifications: true })};
 }finally{console.error(JSON.stringify({component:'chat',event:'catalog_timing',callId,startedAt,durationMs:performance.now()-started,spans}));}
}
