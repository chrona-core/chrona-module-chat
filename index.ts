import { on, onDisconnect, chrona, ModelError, type CallTarget, type CallOptions } from 'chrona';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Store } from './state';
import { receiptWithMembers, submittedReceipts } from './delivery';
import { readMindUpdates } from './mind-updates';
import { mindTaskCall } from './mind-tasks';
import { discoverTools, defaultTools } from './tool-selection';
import type { Conversation, Delivery, ModuleDirectory, ProviderConfig, ProviderList } from './view-types';
type InputSchema = { properties?: Record<string, InputSchema | undefined> };
type ToolArgs = { id: string; requestKey: string; requestId: string; emptyTools?: boolean; observe?: boolean; patch: string;
 key: string; kind: string; input: string; confirmed: boolean; revision: number; attachmentId: string; type: string; receiptId?: string };
const store=new Store(chrona.paths.data,chrona.paths.content,chrona.call);
async function configuredProvider(): Promise<string | null | undefined> {
 const file = Bun.file(join(chrona.paths.data, 'chat-setup.json'));
 if (!await file.exists()) return undefined;
 const value = (await file.json() as { provider?: unknown })?.provider;
 if (value !== null && (typeof value !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(value))) {
  throw Error('默认 Provider 配置无效');
 }
 return value;
}
async function newConversationProvider() {
 const preference = await configuredProvider();
 if (preference === null) return '';
 const providers = await chrona.call('agent.providers', typeof preference === 'string' ? { id: preference } : {}) as ProviderList;
 const conversations = providers.items.filter(provider => provider.capabilities.conversation);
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
async function catalog(callId?:string){
 const started=performance.now(),startedAt=new Date().toISOString();
 const spans:{target:string;startMs:number;durationMs:number}[]=[];
 const call=async<T=unknown>(target:CallTarget,args?:Record<string,unknown>,options?:CallOptions):Promise<T>=>{
  const start=performance.now();
  try{return await chrona.call<T>(target,args,options);}
  finally{spans.push({target:typeof target==='string'?target:`${target.moduleId}.${target.tool}`,startMs:start-started,durationMs:performance.now()-start});}
 };
 try{
 const [providers,tools]=await Promise.all([call('agent.providers',{}) as Promise<ProviderList>,discoverTools(call)]);
 const configs:Record<string,ProviderConfig>={};
 await Promise.all(providers.items.map(async p=>{
  const cfg:ProviderConfig={models:[],defaultModel:null,warning:''};configs[p.id]=cfg;
  const warnings:string[]=[];
  await Promise.all([(async()=>{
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
 return {providers:providers.items,tools,configs};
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
on('tool',async event=>{
 const a=event.args as ToolArgs;let result:unknown;
 try{
  if (['read','execute','new-context','observations','snapshot','observation-inventory','observation-scope'].includes(event.id) && !store.version) {
   const modules=await chrona.call('modules.list',{name:'chat',limit:1}) as ModuleDirectory;
   const self=modules.items.find(m=>m.name==='chat');
   store.version=self?.activeHash??''; store.moduleId=self?.id??'';
   if (!store.version) throw Error('无法核对 Chat 当前版本');
  }
  switch(event.id){
   case 'catalog':result=await catalog(event.call?.id);break;
   case 'list':result={items:store.list()};break;
   case 'default-provider': return { result: { provider: await configuredProvider() ?? null } };
   case 'task-view':case 'task-control':result=await mindTaskCall((target,args)=>chrona.call(target,args),chrona.dependencies,event.caller,event.id,a);break;
   case 'create': {
    result = store.created(a.requestKey, a.emptyTools === true);
    if (result) break;
    const provider = await newConversationProvider();
    const catalog = a.emptyTools ? [] : await discoverTools(chrona.call);
    result = store.create(provider, defaultTools(catalog), a.requestKey, a.emptyTools === true, a.emptyTools !== true);
    break;
   }
   case 'read':{
    const conversation=await store.reconcile(a.id,a.observe!==true),admission=store.observations.admission(a.id);
    const source=store.observations.scopeTool();
    const updates=admission?await readMindUpdates((target,args)=>chrona.call(target,args),chrona.dependencies.mind,a.id,
     {epoch:source.epoch,scopeRevision:source.revision}):[];
    const current=store.observations.scopeTool();
    result={...conversation,mindUpdates:admission&&current.epoch===source.epoch&&current.revision===source.revision?updates:[]};break;
   }
   case 'draft':result=store.draft(a.id,JSON.parse(a.patch),a.revision);break;
   case 'edit':result=store.edit(a.id,JSON.parse(a.patch));break;
   case 'delete':result=store.delete(a.id,a.confirmed);break;
   case 'upload':result=store.upload(a.id,a);break;
   case 'detach':result=store.detach(a.id,a.attachmentId);break;
   case 'new-context':result=store.newContext(a.id,a.confirmed);break;
   case 'image':result=store.image(a.id,a.attachmentId);break;
   case 'execute':store.mindTarget=chrona.dependencies.mind?{moduleId:chrona.dependencies.mind,tool:'context'}:null;result=await store.operate(a.id,a.key,a.kind,typeof a.input === 'string' ? JSON.parse(a.input) : a.input);break;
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
  return {result:{json:JSON.stringify(result)}};
 }catch(e){const error=e as Error & {code?:string};console.error(JSON.stringify({component:'chat',event:event.id,error:error.message}));throw new ModelError(error.code??'failed',error.message);}
});
on('activated',async()=>{
 // The approved integration observes future sent facts by default; any explicit scope choice wins.
 const learning=store.observations.scopeTool();if(learning.revision===0&&!learning.enabled)store.observations.scopeTool({expectedRevision:0,enabled:true});
 await chrona.call(dep('web','page-set'),{id:'main',title:'Chat',layout:'workspace',javascript:readFileSync(join(chrona.paths.module,'dist/ui.js'),'utf8'),css:readFileSync(join(chrona.paths.module,'dist/ui.css'),'utf8'),tools:['catalog','list','create','read','draft','edit','delete','upload','detach','image','execute','native','delivery','new-context','observation-scope','task-view','task-control']});
});

// Chat remains responsible for observing its own foreground Run after the browser closes.
// This only reads existing Agent runs; uncertain commands keep their original receipt and are never replayed here.
let observing=false;
const observationTimer=setInterval(()=>{if(observing)return;observing=true;void(async()=>{
 try{
  const active=(store.list() as Pick<Conversation,'id'|'active'>[]).filter(c=>c.active?.runId).slice(0,20);if(!active.length)return;
  if(!store.version){const directory=await chrona.call('modules.list',{name:'chat',limit:1}) as ModuleDirectory;const self=directory.items.find(m=>m.name==='chat');if(!self?.activeHash)throw Error('Chat active identity unavailable');store.version=self.activeHash;store.moduleId=self.id;}
  for(const row of active)await store.reconcile(row.id,false);
 }catch(error){console.error(JSON.stringify({component:'chat',event:'foreground_observation_failed',error:error instanceof Error?error.message.slice(0,500):'unknown'}));}
 finally{observing=false;}
})();},10000);
observationTimer.unref();
onDisconnect(()=>{clearInterval(observationTimer);});
