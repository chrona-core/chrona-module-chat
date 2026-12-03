import { chrona, ModelError, type CallTarget, type CallOptions } from 'chrona';
import { rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { discoverTools } from './tool-selection';
import { inspectEnvironment, offlineEnvironment, supports } from './projects';
import type { Project, ProviderConfig, ProviderList } from './view-types';

type InputSchema = { properties?: Record<string, InputSchema | undefined> };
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
export async function newConversationProvider() {
 const preference = await configuredProvider();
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
export async function providers(call: typeof chrona.call = chrona.call): Promise<ProviderList> {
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
  const moduleId = chrona.dependencies.web;
  if (moduleId) await chrona.call({ moduleId, tool: 'publish' }, { topic: 'chat.settings.updated', invalidate: ['settings'] })
   .catch(() => console.error(JSON.stringify({ component: 'chat', event: 'settings_publish_failed' })));
 }
 const options: { value: string; label: string; description?: string }[] = conversations.map(provider => ({ value: provider.id, label: provider.name, description: provider.available ? '当前在线' : '当前离线' }));
 if (current && !options.some(option => option.value === current)) options.push({ value: current, label: current, description: '未注册' });
 return { version: 1, sections: [{ id: 'defaults', title: '新对话默认设置',
  description: '未绑定特定项目默认提供方时，新建通用对话优先使用的执行提供方。',
  fields: [{ key: 'defaultProvider', kind: 'select', label: '默认提供方', placeholder: '自动（仅有一个可用提供方时自动选中）', options }],
 }], values: { defaultProvider: current ?? '' } };
}
export async function getProvider(id: string | undefined) {
 if (!id) throw new ModelError('invalid', '请选择目录所在节点的提供方');
 const result = await chrona.call('agent.providers', { id }) as ProviderList;
 const provider = result.items.find(item => item.id === id);
 if (!provider) throw new ModelError('not_found', '提供方不存在');
 return provider;
}
export async function catalog(projects: () => Project[], callId?:string){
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
 return {providers:registered.items,tools,configs,projects:projects()};
 }finally{console.error(JSON.stringify({component:'chat',event:'catalog_timing',callId,startedAt,durationMs:performance.now()-started,spans}));}
}
