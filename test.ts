import { strict as assert } from 'node:assert';
import { mkdtemp,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { startModule } from 'chrona/testing';
import { runStateChecks } from './state-checks';
import { runRegistrationChecks } from './registration-checks';
assert.equal(await runStateChecks(),16);
assert.equal((await runRegistrationChecks()).page,'main');
const directory=await mkdtemp(join(tmpdir(),'chat-sdk-v2-'));
const oldData=process.env.CHRONA_DATA,oldContent=process.env.CHRONA_CONTENT;
process.env.CHRONA_DATA=join(directory,'data');process.env.CHRONA_CONTENT=join(directory,'content');
let stopped=false;
let legacyProviderVisible = true;
let projectProvidersVisible = false;
let releaseProviders!:()=>void;const providersGate=new Promise<void>(resolve=>{releaseProviders=resolve;});
const run={runId:'sdk-run',contextId:'sdk-context',status:'running',active:true};
const m=await startModule('index.ts',{self:{moduleId:'chat',name:'chat',hash:'fixture-hash'},stubs:{
  'modules.list':()=>({items:[{id:'chat',name:'chat',activeHash:'fixture-hash'}],nextCursor:null}),
  'modules.tools':(args: {target?: {moduleId?:string;tool?:string}})=>args.target?.tool==='channel-capabilities'
    ? args.target.moduleId==='qq-id' ? {source:{hash:'qq-v1'},admission:{readOnly:true}} : null
    : args.target ? {inputSchema:{properties:{}}} : ({items:[{target:{moduleId:'chat',tool:'list'},description:'self'}],nextCursor:null}),
  'agent.providers':async({id, cursor}: {id?: string; cursor?: string})=>{
    await providersGate;
    const pi={id:'pi',name:'Pi',available:true,hash:'p',revision:'v',moduleId:'pi',configuration:{tool:'configure'},inspections:['models','environment','directories'].map(query=>({query,scope:'provider',version:1})),capabilities:{conversation:true,images:true}};
    const others=[{...pi,id:'offline',name:'Offline',available:false,inspections:[],configuration:undefined},{...pi,id:'completion',name:'Completion',inspections:[],configuration:undefined,capabilities:{conversation:false,images:false}}].filter(p=>p.id!=='offline'||legacyProviderVisible);
    if(projectProvidersVisible) others.push(...['local-alt', 'remote-beta-pi'].map(id => ({ ...pi, id, name:id, configuration:undefined })));
    if(id)return {items:[pi,...others].filter(p=>p.id===id),nextCursor:null};
    return cursor ? {items:others,nextCursor:null} : {items:[pi],nextCursor:'others'};
  },
  'agent.inspect':({providerId,query,args}:{providerId:string;query:string;args?:{path?:string;cwd?:string}})=>{
    if(query==='environment')return {query,version:1,data:{...(providerId==='remote-beta-pi' ? { locality:'remote',hostId:'beta',hostName:'Beta' } : { locality:'local',hostId:'local',hostName:'Local' }),driver:'pi',driverLabel:'Pi'}};
    if(query==='directories')return {query,version:1,data:{currentPath:resolve(args?.path??directory),parentPath:null,roots:[],entries:[],truncated:false}};
    if(query==='models' && args?.cwd) return {query,version:1,data:{defaultModel:args.cwd===directory?'pi/astra':null,nextCursor:null,models:[]}};
    assert.equal(query,'models');return {query,version:1,data:{defaultModel:'pi/example',nextCursor:null,models:[{id:'pi/example',label:'Example',effort:{options:['low','high'],default:'low'}}]}};
  },
  'agent.run':(a:{tools: unknown; prompt: string; cwd?: string; providerOptions?: unknown},o:{mode?: string; key?: string})=>{assert.notEqual(o.mode,'async');assert.ok(o.key);assert.deepEqual(a.tools,a.prompt==='QQ hello'?[]:[{moduleId:'chat',tool:'list'}]);if(a.prompt==='Project hello'){assert.equal(a.cwd,directory);assert.deepEqual(a.providerOptions,{model:'pi/example',thinking:'high'});}return a.prompt==='QQ hello'?{...run,runId:'qq-run',contextId:'qq-context'}:run;},
  'agent.stop':(_a:unknown,o:{mode?: string})=>{assert.notEqual(o.mode,'async');stopped=true;return {...run,status:'finished',active:false,stopConfirmed:true};},
  'agent.read':({runId}:{runId:string})=>({run:{...run,runId,status:stopped?'finished':'running',active:!stopped},items:[],nextCursor:stopped?null:'cursor',ended:stopped,interactions:[],transcript:runId==='qq-run'?[{id:'qq-answer',kind:'text',text:'QQ answer'}]:[]}),
  'web.page-set':()=>({id:'main',revision:'fixture'}),
  'web.publish':()=>({published:true})
}});
const now=new Date().toISOString();
const qq={kind:'module' as const,module:'qq',moduleId:'qq-id',hash:'qq-v1'};
const mind={kind:'module' as const,module:'mind',moduleId:'mind-id',hash:'mind-v1'};
async function tool(id:string,args:Record<string,unknown>={},caller: typeof qq | {kind:'owner';via:string}={kind:'owner',via:'test'}){
  const reply=await m.send({trigger:{kind:'tool',id,args,caller,firedAt:now},now,params:{}});
  if(reply.error)throw Error(reply.error);
  return reply.result.result;
}
async function send(...args: Parameters<typeof tool>){return JSON.parse((await tool(...args)).json);}
try {
  const catalogRead=send('catalog');
  for(let i=0;i<100&&!m.calls.some((call:{params:{target:unknown}})=>call.params.target==='modules.tools');i++)await new Promise(resolve=>setTimeout(resolve,5));
  const discoveryStarted=m.calls.some((call:{params:{target:unknown}})=>call.params.target==='modules.tools');
  releaseProviders();const catalog=await catalogRead;
  assert.ok(discoveryStarted,'tool discovery must not wait for Provider health');
  assert.deepEqual(catalog.configs.pi.models,[{value:'pi/example',label:'Example',effort:{options:['low','high'],default:'low'}}]);
  const fast=await send('catalog',{deferModels:true});
  assert.equal(fast.configs.pi.modelsPending,true);
  assert.deepEqual((await send('catalog',{modelsFor:'pi',providerHash:'p'})).models,catalog.configs.pi.models);
  await assert.rejects(send('catalog',{modelsFor:'pi',providerHash:'stale'}));
  const chosen=await send('create',{requestKey:'selected-model',providerId:'pi',model:'pi/example',thinking:'high'});
  assert.equal(chosen.settings.model,'pi/example');
  assert.equal((await send('create',{requestKey:'selected-model'})).settings.thinking,'high');
  let c=await send('create',{requestKey:'sdk-create'});const duplicate=await send('create',{requestKey:'sdk-create'});assert.equal(c.id,duplicate.id);assert.equal(c.settings.providerId,'pi');assert.deepEqual(c.settings.tools,[{moduleId:'chat',tool:'list'}]);
  c=await send('draft',{id:c.id,revision:0,patch:JSON.stringify({draft:'SDK hello'})});
  c=await send('execute',{id:c.id,key:'sdk-start',kind:'send',input:'{}'});assert.equal(c.active.runId,'sdk-run');
  await send('execute',{id:c.id,key:'sdk-start',kind:'send',input:'{}'});
  assert.equal(m.calls.filter((x:{params:{target: unknown}})=>x.params.target==='agent.run').length,1);
  c=await send('execute',{id:c.id,key:'sdk-stop',kind:'stop',input:'{}'});assert.equal(c.active,null);assert.equal(c.messages.at(-1).run.stopConfirmed,true);
  assert.equal(m.calls.some((x:{method: string})=>x.method==='callStatus'),false);
  const q=await tool('channel-open',{requestKey:'same-key'},qq);
  await assert.rejects(tool('channel-open',{requestKey:'same-key'},mind),/The application has no declared Chat channel capability/);
  assert.deepEqual(await tool('channel-open',{requestKey:'same-key'},qq),q);
  const list=await send('list');
  assert.deepEqual(list.items.find((row:{id:string})=>row.id===q.id).origin,{moduleId:'qq-id',name:'qq'});
  const args={id:q.id,requestId:'original',text:'QQ hello'};
  await assert.rejects(tool('channel-send',args,mind),/The application has no declared Chat channel capability/);
  await assert.rejects(tool('channel-status',{id:q.id,requestId:'original'},mind),/The application has no declared Chat channel capability/);
  await assert.rejects(tool('channel-record-notice',args,mind),/The application has no declared Chat channel capability/);
  const sent=await tool('channel-send',args,qq);
  assert.deepEqual(sent,{accepted:true});
  assert.equal((await tool('channel-status',{id:q.id,requestId:'original'},qq)).reply.text,'QQ answer');
  assert.deepEqual(await tool('channel-send',args,qq),sent);
  assert.equal(m.calls.filter((x:{params:{target: unknown}})=>x.params.target==='agent.run').length,2);
  assert.equal((await send('read',{id:q.id})).messages[0].text,'QQ hello');
  const project=await send('project',{action:'create',providerId:'pi',path:directory,name:'Local example'});
  await send('project',{action:'update',id:project.id,defaults:{providerId:'pi',model:'pi/example',thinking:'high',tools:['chat.list']}});
  projectProvidersVisible=true;
  assert.equal((await send('catalog',{modelsFor:'remote-beta-pi',providerHash:'p',path:directory})).defaultModel,'pi/astra');
  try {
    const pathAlias=`${directory}/.`;
    const listing=await send('browse-directories',{providerId:'pi',path:pathAlias});
    assert.equal(listing.currentPath,directory);
    assert.equal((await send('project',{action:'create',providerId:'pi',path:pathAlias})).id,project.id);
    const remote=await send('project',{action:'create',providerId:'remote-beta-pi',path:pathAlias});
    assert.notEqual(remote.id,project.id);
    assert.deepEqual(remote.binding,{locality:'remote',hostId:'beta',hostName:'Beta',path:directory});
    await assert.rejects(send('project',{action:'update',id:project.id,defaults:{providerId:'remote-beta-pi'}}),/默认提供方必须属于项目节点/);
    await assert.rejects(send('create',{requestKey:'wrong-node-provider',projectId:project.id,providerId:'remote-beta-pi'}),/提供方必须属于项目节点/);
    const alternate=await send('create',{requestKey:'alternate-provider',projectId:project.id,providerId:'local-alt'});
    assert.deepEqual(alternate.settings,{providerId:'local-alt',model:'',thinking:'',tools:[{moduleId:'chat',tool:'list'}]});
    const empty=await send('create',{requestKey:'project-empty-tools',projectId:project.id,emptyTools:true});
    assert.deepEqual(empty.settings,{providerId:'pi',model:'pi/example',thinking:'high',tools:[]});
    assert.equal(empty.autoTools,false);
  } finally { projectProvidersVisible=false; }
  let projectChat=await send('create',{requestKey:'project-create',projectId:project.id});
  assert.equal(projectChat.workspace.projectId,project.id);
  assert.deepEqual(projectChat.settings,{providerId:'pi',model:'pi/example',thinking:'high',tools:[{moduleId:'chat',tool:'list'}]});
  projectChat=await send('draft',{id:projectChat.id,revision:0,patch:JSON.stringify({draft:'Project hello'})});
  await send('execute',{id:projectChat.id,key:'project-run',kind:'send',input:'{}'});
  assert.equal(m.calls.filter((x:{params:{target: unknown}})=>x.params.target==='agent.run').length,3);
  await send('project',{action:'remove',id:project.id,confirmed:true});
  const retained=await send('read',{id:projectChat.id,cached:true});
  assert.equal(retained.workspace.projectId,null);
  assert.equal(retained.workspace.path,directory);
  assert.equal(retained.messages[0].text,'Project hello');
  assert.equal((await send('edit',{id:c.id,patch:JSON.stringify({newContext:true,confirmed:true})})).context,null);
  const initial=await tool('settings',{action:'read'});
  assert.equal(initial.version,1);
  assert.deepEqual(initial.values,{defaultProvider:'',channelToolMode:'none',channelTools:''});
  assert.deepEqual(initial.sections[0].fields[0].options.map((option:{value:string})=>option.value),['pi','offline']);
  const settings=(defaultProvider:unknown)=>tool('settings',{action:'write',values:{defaultProvider}});
  assert.deepEqual((await settings('offline')).values,{defaultProvider:'offline',channelToolMode:'none',channelTools:''});
  assert.deepEqual((await tool('settings',{action:'read'})).values,{defaultProvider:'offline',channelToolMode:'none',channelTools:''});
  assert.equal((await send('create',{requestKey:'offline-preference'})).settings.providerId,'offline');
  for(const invalid of ['missing','completion','../pi',2]) await assert.rejects(settings(invalid));
  assert.deepEqual(await Bun.file(join(directory,'data','chat-setup.json')).json(),{provider:'offline',channelToolMode:'none',channelTools:[]});
  legacyProviderVisible=false;
  assert.deepEqual((await tool('settings')).sections[0].fields[0].options.at(-1),{value:'offline',label:'offline',description:'未注册'});
  assert.deepEqual((await settings('')).values,{defaultProvider:'',channelToolMode:'none',channelTools:''});
  assert.deepEqual((await tool('settings',{action:'read'})).values,{defaultProvider:'',channelToolMode:'none',channelTools:''});
  assert.deepEqual(await Bun.file(join(directory,'data','chat-setup.json')).json(),{provider:null,channelToolMode:'none',channelTools:[]});
  assert.equal((await send('create',{requestKey:'automatic-preference'})).settings.providerId,'pi');
  const publications=m.calls.filter((call:{params:{args?:{topic?:string}}})=>call.params.args?.topic==='chat.settings.updated');
  assert.equal(publications.length,2);
  assert.deepEqual(publications[0].params.args.invalidate,['settings']);
  const result=await m.send({trigger:{kind:'activated',id:'activated',firedAt:now},now,params:{}});assert.equal(result.error,undefined);
  assert.equal((await m.send({trigger:{kind:'register',id:'register',firedAt:now},now,params:{}})).error,undefined);
  console.log(JSON.stringify({stateChecks:16,registration:'passed',sdk:'passed'}));
}finally{
  await m.stop();
  if(oldData===undefined)delete process.env.CHRONA_DATA;else process.env.CHRONA_DATA=oldData;
  if(oldContent===undefined)delete process.env.CHRONA_CONTENT;else process.env.CHRONA_CONTENT=oldContent;
  await rm(directory,{recursive:true,force:true});
}
