import { expect, spyOn, test } from 'bun:test';
import fc from 'fast-check';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultTools } from './tool-selection';
import { Store } from './engine/channels';
import { attachRunUserInputs, mergeTranscript } from './engine/reconciler';
import { digest } from './engine/store';
import { workspaceTool } from './workspace';
import type { ChatMessage, Run, TranscriptItem } from './view-types';

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function readResult(runId = 'r1', ended = false, nextCursor: string | null = ended ? null : '1') {
  return {
    run: { runId, active: !ended, status: ended ? 'finished' : 'running' },
    items: [{ sequence: 1, kind: 'text', payload: { text: 'output' } }],
    transcript: [{ kind: 'text', at: '1', text: 'output' }],
    interactions: [], ended, nextCursor,
  };
}
async function fixture(fn: (f: any) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'chat-reconcile-'));
  const calls: any[] = [], reads: (() => Promise<any>)[] = [];
  let recovered: any = null;
  let runs = 0, commandError = '', stopConfirmed = false;
  const store = new Store(join(dir, 'data'), join(dir, 'content'), async (target, args, options) => {
    calls.push(structuredClone({ target, args, options }));
    if (target === 'agent.providers') return { items: [{ id: 'pi', available: true, hash: 'h', revision: 'v', capabilities: { conversation: true } }] };
    if (target === 'agent.recover') {
      if (recovered instanceof Error) throw recovered;
      return recovered;
    }
    if (target === 'agent.read') return reads.length ? reads.shift()!() : readResult(args.runId);
    if (commandError) throw Object.assign(Error('reply unknown'), { code: commandError });
    if (target === 'agent.run') return { runId: `r${++runs}`, contextId: 'ctx', status: 'running' };
    if (target === 'agent.stop') return { runId: args.runId, stopConfirmed };
    if (target === 'agent.write') return { accepted: true };
    throw Error('unexpected target ' + target);
  });
  let c = store.create('pi');
  c = store.draft(c.id, { draft: 'first' }, c.revision);
  await store.operate(c.id, 'send1', 'send', {});
  const hold = () => {
    const started = deferred<void>(), result = deferred<any>();
    reads.push(() => { started.resolve(); return result.promise; });
    return { started: started.promise, resolve: result.resolve, reject: result.reject };
  };
  try {
    await fn({ store, id: c.id, calls, reads, hold, proof(value: any) { recovered = value; }, commandError(value: string) { commandError = value; }, confirmStop() { stopConfirmed = true; } });
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
}

test('[CHAT-094] retries update the same record, failed and interrupted compactions keep the history open', async () => {
  await fixture(async ({store,id,reads}: any) => {
    const event = (sequence:number, state:string, key='one') => ({sequence,kind:'session',payload:{value:{type:'compaction',
      id:key, reason:'overflow', state, ...(state === 'failed' && {error:'summary unavailable'})}}});
    reads.push(async () => ({...readResult(), items:[event(1,'running'),event(2,'retrying')]}));
    const first = await store.reconcile(id);
    expect(first.active.compactions).toMatchObject([{state:'retrying'}]);
    reads.push(async () => ({...readResult('r1',true), items:[event(2,'retrying'),event(3,'failed'),event(4,'cancelled','two'),event(5,'running','three')]}));
    await store.reconcile(id);
    const saved = store.history.page(id,{}).conversation;
    expect(saved.messages.find((item: ChatMessage) => item.run)?.run.compactions).toMatchObject([{state:'failed',error:'summary unavailable'}, {state:'cancelled'}, {state:'interrupted'}]);
    expect(saved.context.compactedThrough).toBeUndefined();
  });
});

test('[CHAT-086] [CHAT-087] worktree intent stays bound across concurrent creation, loss of provider and deleted targets', async () => {
  await fixture(async ({ store }: any) => {
    const workspace = { locality: 'remote', hostName: 'Node', hostId: 'node', path: '/repo', projectId: null };
    const { id } = store.create('p', [], undefined, false, false, undefined, workspace);
    const base = 'a'.repeat(40);
    const provider = { id: 'p', moduleId: 'module', hash: 'one', available: true, capabilities: { conversation: true },
      inspections: ['environment', 'directories', 'workspace'].map(query => ({ query, version: 1, scope: 'provider' as const })) };
    const calls: string[] = [];
    const call = async (target: any, args: any, options: any) => {
      if (target === 'agent.inspect') {
        if (args.query === 'environment') return { data: workspace };
        if (args.query === 'directories') return { data: { currentPath: args.args.path, roots: [], entries: [] } };
        expect(args.args.path).toBe('/repo');
        if (args.args.action === 'list') return { data: { entries: [{ name: 'build', kind: 'directory', ignored: true }, { name: '.git', kind: 'directory' }], truncated: false } };
        return { data: { head: base, changes: '', patch: '', truncated: false } };
      }
      expect(target).toEqual({ moduleId: 'module', tool: 'worktree' });
      expect(options.expectedTarget.hash).toBe('one');
      calls.push(options.key);
      return { path: '/tree', base };
    };
    const run = (tool: 'workspace' | 'worktree', input: any) => workspaceTool(store, tool, { id, ...input }, call as any, async () => provider);
    await expect(run('workspace', { action: 'list', relative: '../outside' })).rejects.toThrow();
    expect(await run('workspace', { action: 'list' })).toEqual({ entries: [{ name: 'build', kind: 'directory', ignored: true }], truncated: false });
    const queries: string[] = [];
    await workspaceTool(store, 'workspace', { id, action: 'list' }, (async (_: string, args: any) => {
      queries.push(args.query);
      expect(args).toMatchObject({ version: 2, args: { path: '/repo', locality: 'remote', hostId: 'node' } });
      return { data: { entries: [], truncated: false } };
    }) as any, async (_, declarationsOnly) => {
      expect(declarationsOnly).toBe(true);
      return { ...provider, available: false, inspections: [...provider.inspections, { query: 'workspace', version: 2, scope: 'provider' }] };
    });
    expect(queries).toEqual(['workspace']);
    const { binding } = await run('workspace', { action: 'review' }) as any;
    const intent = { binding, base, confirmed: true, requestKey: 'key' };
    await expect(run('worktree', { ...intent, confirmed: false })).rejects.toThrow();
    provider.hash = 'two';
    await expect(run('worktree', intent)).rejects.toThrow();
    expect(calls).toHaveLength(0);
    provider.hash = 'one';
    const [a, b] = await Promise.all([run('worktree', intent), run('worktree', intent)]) as any[];
    expect(a.id).toBe(b.id);
    expect(new Set(calls).size).toBe(1);
    expect(store.get(a.id)).toMatchObject({ workspace: { path: '/tree', worktree: { source: '/repo', base, conversationId: id } }, settings: { tools: [] }, autoTools: false });
    provider.available = false;
    expect(await run('worktree', intent)).toEqual(a);
    await expect(run('worktree', { ...intent, base: 'b'.repeat(40) })).rejects.toThrow();
    store.delete(a.id, true);
    await expect(run('worktree', intent)).rejects.toThrow();
  });
});

test.each(['accepted', 'refused', 'unknown'])('[CHAT-081] queued follow-up stays on the selected Run when %s', async mode => {
  await fixture(async ({ store, id, calls, commandError }: any) => {
    const input = { version: 1, runId: 'r1', text: 'keep this', queueItemId: 'one' };
    await store.operate(id, 'one', 'queue', { action: 'add', version: 0, runId: 'r1', text: input.text });
    store.draft(id, { draft: 'later' }, store.get(id).revision);
    for (const change of [{ version: 0 }, { text: 'different' }, { runId: 'wrong' }]) {
      const stale = await store.operate(id, JSON.stringify(change), 'message', { ...input, ...change });
      expect(stale.operations.at(-1).status).toBe('rejected');
      expect(stale.queue.items).toHaveLength(1);
    }
    commandError(mode === 'refused' ? 'forbidden' : mode === 'unknown' ? 'transport' : '');
    const result = await store.operate(id, 'now', 'message', input);
    expect(result.queue.items).toEqual(mode === 'refused' ? [{ id: 'one', runId: 'r1', text: input.text }] : []);
    if (mode === 'refused') expect(result.queue.paused).toBe(true);
    expect(result.operations.at(-1).status).toBe(mode === 'refused' ? 'rejected' : mode === 'unknown' ? 'unknown' : 'succeeded');
    commandError('');
    const replay = await store.operate(id, 'now', 'message', input);
    expect(replay.draft).toBe('later');
    expect(replay.messages.filter((m: ChatMessage) => m.id === 'now')).toHaveLength(1);
    const writes = calls.filter((c: any) => c.target === 'agent.write');
    expect(writes).toHaveLength(mode === 'unknown' ? 2 : 1);
    for (const write of writes) expect(write).toMatchObject({ options: { key: 'now' }, args: { runId: 'r1', input: { kind: 'message', text: input.text } } });
    expect(calls.filter((c: any) => c.target === 'agent.run')).toHaveLength(1);
  });
});

test('[CHAT-081] queue survives reopen, rejects stale edits and reserves a single turn without consuming a later draft', async () => {
  await fixture(async ({ store, id, calls, reads }: any) => {
    const first = { action: 'add', version: 0, runId: 'r1', text: 'queued one' };
    await store.operate(id, 'q1', 'queue', first);
    await store.operate(id, 'q1', 'queue', first);
    const stale = await store.operate(id, 'stale', 'queue', first);
    expect(stale.operations.at(-1).status).toBe('rejected');
    await store.operate(id, 'q2', 'queue', { ...first, version: 1, text: 'two' });
    await store.operate(id, 'edit', 'queue', { action: 'edit', version: 2, itemId: 'q2', text: 'updated' });
    await store.operate(id, 'move', 'queue', { action: 'up', version: 3, itemId: 'q2' });
    await store.operate(id, 'remove', 'queue', { action: 'remove', version: 4, itemId: 'q1' });
    expect(store.list()[0].queue).toBeUndefined();
    store.draft(id, { draft: 'later draft' }, store.get(id).revision);
    await store.advanceQueue(id);
    expect(calls.filter((c: any) => c.target === 'agent.run')).toHaveLength(1);
    reads.push(async () => readResult('r1', true));
    await store.reconcile(id, false);
    const next = new Store(store.data, store.content, store.call);
    try {
      expect(next.readyQueues()).toEqual([{ id }]);
      await Promise.all([next.advanceQueue(id), next.advanceQueue(id)]);
      expect(calls.filter((c: any) => c.target === 'agent.run').map((c: any) => c.args.prompt)).toEqual(['first', 'updated']);
      expect(next.get(id).draft).toBe('later draft');
      expect(next.get(id).queue.items).toHaveLength(0);
    } finally { next.close(); }
  });
});

test('[CHAT-081] a restart between reservation and receipt reconciles the original operation once', async () => {
  await fixture(async ({ store, id, calls, reads }: any) => {
    await store.operate(id, 'q1', 'queue', { action: 'add', version: 0, runId: 'r1', text: 'reserved' });
    reads.push(async () => readResult('r1', true));
    await store.reconcile(id, false);
    store.invoke = async () => {};
    await store.advanceQueue(id);
    const reserved = store.get(id).active.key;
    expect(store.get(id).operations.at(-1).status).toBe('prepared');
    const next = new Store(store.data, store.content, store.call);
    try {
      expect(next.readyQueues()).toEqual([{ id }]);
      await Promise.all([next.advanceQueue(id), next.advanceQueue(id)]);
      expect(next.readyQueues()).toEqual([]);
      expect(next.get(id).active.runId).toBe('r2');
      expect(calls.filter((call: any) => call.target === 'agent.run').map((call: any) => call.options.key)).toEqual(['send1', reserved]);
    } finally { next.close(); }
  });
});

test.each(['stop', 'failure', 'settings', 'pause', 'unknown', 'rejected', 'offline'])('[CHAT-081] queue preserves work after %s', async mode => {
  await fixture(async ({ store, id, calls, reads, commandError }: any) => {
    await store.operate(id, 'q1', 'queue', { action: 'add', version: 0, runId: 'r1', text: 'next' });
    if (mode === 'stop') await store.operate(id, 'stop', 'stop', { runId: 'r1' });
    if (mode === 'settings') store.draft(id, { settings: { ...store.get(id).settings, model: 'new' } }, store.get(id).revision);
    if (mode === 'pause') await store.operate(id, 'pause', 'queue', { action: 'pause', version: 1 });
    const end = readResult('r1', true);
    if (mode === 'failure') end.run.status = 'failed';
    if (mode === 'offline') {
      reads.push(async () => { throw Object.assign(Error('offline'), { code: 'transport' }); });
      await store.reconcile(id, false);
      expect(store.get(id).queue.paused).toBe(true);
    }
    reads.push(async () => end);
    await store.reconcile(id, false);
    if (mode === 'unknown' || mode === 'rejected') commandError(mode === 'unknown' ? 'transport' : 'unavailable');
    await store.advanceQueue(id);
    await store.advanceQueue(id);
    const row = store.get(id);
    if (mode === 'unknown') {
      expect(row.operations.at(-1).status).toBe('unknown');
      expect(row.active.key).toStartWith('queued:');
    } else {
      expect(row.queue.paused).toBe(true);
      expect(row.queue.items[0].text).toBe('next');
    }
    expect(calls.filter((c: any) => c.target === 'agent.run')).toHaveLength(['unknown', 'rejected'].includes(mode) ? 2 : 1);
  });
});

test('[CHAT-019] a recovered admitted send preserves its historical image and a later draft', async()=>{
 const dir=mkdtempSync(join(tmpdir(),'chat-recovered-image-'));
 const store=new Store(join(dir,'data'),join(dir,'content'),async(target)=>{
  if(target==='agent.providers')return {items:[{id:'pi',available:true,hash:'h',revision:'v',capabilities:{conversation:true,images:true}}]};
  if(target==='agent.recover')return {state:'stopped',effectsPending:false,runId:'r',contextId:'ctx'};
  throw Object.assign(Error('lost reply'),{code:'unknown'});
 });
 try{
  store.version='old';let c=store.create('pi');c=store.upload(c.id,{base64:'iVBORw0KGgo=',name:'old.png',mime:'image/png'});
  const attachment=c.attachments[0].id;c=store.draft(c.id,{draft:'original'},c.revision);c=await store.operate(c.id,'send','send',{});
  expect(c.operations).toEqual([expect.objectContaining({ key: 'send', status: 'unknown' })]);
  expect(() => store.detach(c.id, attachment)).toThrow('待确认的发送仍引用此图片');
  expect(store.get(c.id).attachments.map((item: { id: string }) => item.id)).toEqual([attachment]);
  store.draft(c.id,{draft:'next message'},c.revision);store.version='new';c=await store.reconcile(c.id);
  expect(c.attachments).toEqual([]);expect(c.draft).toBe('next message');store.detach(c.id,attachment);
  expect(c.messages).toEqual(expect.arrayContaining([expect.objectContaining({ text: 'original', attachments: [expect.objectContaining({ id: attachment })] })]));
  expect(store.image(c.id,attachment).base64).toBe('iVBORw0KGgo=');
 }finally{store.close();rmSync(dir,{recursive:true,force:true});}
});

test('default tools retain every available tool across a large catalog', () => {
 const tools = Array.from({ length: 105 }, (_, i) => ({ target: { moduleId: `app${i}`, tool: 'lookup' } }));
 expect(defaultTools([...tools, { target: { moduleId: 'unavailable', tool: 'lookup' }, available: false }]))
  .toEqual(tools.map(tool => tool.target));
});

test('saving an unchanged tool list explicitly switches to manual selection', () => {
 const dir = mkdtempSync(join(tmpdir(), 'chat-tools-'));
 try {
  const store = new Store(dir, dir, async () => ({}));
  const c = store.create('pi', [], undefined, false, true);
  expect(store.draft(c.id, { settings: c.settings, autoTools: false }, c.revision).autoTools).toBe(false);
 } finally {
  rmSync(dir, { recursive: true, force: true });
 }
});

test('upgraded Chat releases a stopped run only after outstanding effects settle', async () => {
 await fixture(async ({store,id,calls,proof}: any) => {
   const current=store.get(id);current.operations.push({key:'stop1',kind:'stop',target:'agent.stop',args:{runId:'r1'},applicationHash:'old',status:'unknown'});store.save(current);
   store.version = 'new';
   proof({state:'stopped',runId:'r1',contextId:'ctx',effectsPending:true});
   expect((await store.reconcile(id)).active.runId).toBe('r1');
   proof({state:'stopped',runId:'r1',contextId:'ctx',effectsPending:false});
   const next=await store.reconcile(id);expect(next.active).toBeNull();expect(next.operations.find((o:any)=>o.key==='stop1').status).toBe('succeeded');
   expect(calls.filter((c:any)=>c.target==='agent.run')).toHaveLength(1);
 });
});

test.each(['read', 'recover'])('[CHAT-025] agent.%s not_found backs off without releasing the active Run', async (method) => {
  await fixture(async ({ store, id, reads, calls, proof }: any) => {
    const missing = Object.assign(Error('Run not found'), { code: 'not_found' });
    if (method === 'read') reads.push(async () => { throw missing; });
    else {
      store.version = 'new';
      proof(missing);
    }
    const target = `agent.${method}`;
    const count = () => calls.filter((call: any) => call.target === target).length;
    const initial = count();
    expect((await store.reconcile(id, false)).active.runId).toBe('r1');
    expect(store.activeRuns().map((row: { id: string }) => row.id)).toEqual([id]);
    expect((await store.reconcile(id, false)).active.runId).toBe('r1');
    expect(count()).toBe(initial + 1);

    const retryAt = store.runReadRetryAt('r1');
    expect(retryAt - Date.now()).toBeGreaterThan(9000);
    if (method === 'read') reads.push(async () => readResult('r1', true));
    else proof({ state: 'stopped', effectsPending: false, runId: 'r1', contextId: 'ctx' });
    const clock = spyOn(Date, 'now').mockReturnValue(retryAt);
    try {
      expect((await store.reconcile(id, false)).active).toBeNull();
    } finally { clock.mockRestore(); }
    expect(count()).toBe(initial + 2);
    expect(store.runReadRetryAt('r1')).toBe(0);
    expect(store.activeRuns()).toEqual([]);
    expect(calls.filter((call: any) => call.target === 'agent.run')).toHaveLength(1);
  });
});

test('exact request status reads persisted evidence without replay and honors the sharing boundary', async () => {
  await fixture(async ({ store, id, calls, reads }: any) => {
    const count = calls.length;
    expect(store.requestStatus('different-request', false)).toEqual({ found: false, ambiguous: false });
    expect(store.requestStatus('send1', false)).toMatchObject({ found: true, requestRecorded: true, execution: { runId: 'r1', terminalConfirmed: false }, replyGenerated: false });
    expect(calls).toHaveLength(count);
    reads.push(async () => readResult('r1', true));
    await store.reconcile(id, false);
    expect(store.requestStatus('send1', false)).toMatchObject({ found: true, execution: { runId: 'r1', terminalConfirmed: true }, replyGenerated: true });
    const admission = store.observations.admission.bind(store.observations);
    store.observations.admission = () => null;
    try { expect(store.requestStatus('send1', true)).toEqual({ found: false, ambiguous: false }); }
    finally { store.observations.admission = admission; }
  });
});

test('delayed read merges into the latest draft, settings, metadata, messages and operations', async () => {
  await fixture(async ({ store, id, hold }: any) => {
    const read = hold(), poll = store.reconcile(id, false);
    await read.started;
    let c = store.get(id);
    const settings = { ...c.settings, model: 'new-model', thinking: 'high' };
    store.draft(id, { draft: 'new draft', settings }, c.revision);
    store.edit(id, { title: 'new title', pinned: true, archived: true });
    store.upload(id, { name: 'tiny.png', mime: 'image/png', base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==' });
    await store.operate(id, 'more', 'message', { text: 'new instruction' });
    const current = store.get(id);
    read.resolve(readResult());
    c = await poll;
    for (const field of ['draft', 'settings', 'revision', 'title', 'pinned', 'archived', 'attachments', 'messages', 'operations']) expect(c[field]).toEqual(current[field]);
    expect(c.active.events).toHaveLength(1);
    expect(store.get(id)).toEqual(c);
  });
});

for (const outcome of ['unknown', 'unconfirmed', 'confirmed']) {
  test(`delayed terminal read preserves concurrent ${outcome} stop and its receipt`, async () => {
    await fixture(async ({ store, id, hold, commandError, confirmStop }: any) => {
      const read = hold(), poll = store.reconcile(id, false);
      await read.started;
      if (outcome === 'unknown') commandError('unknown');
      if (outcome === 'confirmed') confirmStop();
      await store.operate(id, 'stop1', 'stop', { runId: 'r1' });
      const operations = store.get(id).operations;
      read.resolve(readResult('r1', true));
      const c = await poll;
      expect(c.operations).toEqual(operations);
      if (outcome === 'confirmed') {
        expect(c.active).toBeNull();
        expect(c.messages.at(-1).run.stopConfirmed).toBe(true);
      } else {
        expect(c.active.runId).toBe('r1');
        expect(c.active.stopRequested).toBe(true);
        expect(c.active.status).toBe('停止未确认');
        expect(c.messages.some((m: any) => m.role === 'assistant')).toBe(false);
      }
    });
  });
}

for (const failure of [false, true]) {
  test(`[JOURNEY-004] late read ${failure ? 'error' : 'completion'} cannot change a newer active run`, async () => {
    await fixture(async ({ store, id, reads, hold }: any) => {
      const read = hold(), poll = store.reconcile(id, false);
      await read.started;
      reads.push(async () => readResult('r1', true));
      await store.reconcile(id, false);
      let c = store.get(id);
      store.draft(id, { draft: 'second' }, c.revision);
      await store.operate(id, 'send2', 'send', {});
      const current = store.get(id);
      expect(current.active.runId).toBe('r2');
      if (failure) read.reject(Error('old read failed'));
      else read.resolve(readResult('r1', true));
      c = await poll;
      expect(c).toEqual(current);
      expect(store.get(id)).toEqual(current);
    });
  });
}

test('[JOURNEY-004] late same-run response cannot rewind a cursor advanced by another reader', async () => {
  await fixture(async ({ store, id, reads, hold }: any) => {
    const read = hold(), poll = store.reconcile(id, false);
    await read.started;
    const newer = readResult('r1', false, '3');
    newer.items = [{ sequence: 2, kind: 'text', payload: { text: 'new output' } }];
    newer.transcript[0].text = 'output extended';
    reads.push(async () => newer);
    const current = await store.reconcile(id, false);
    read.resolve(readResult('r1', false, '2'));
    expect(await poll).toEqual(current);
    expect(store.get(id)).toEqual(current);
  });
});

test('each bounded page is merged and saved before the next await', async () => {
  await fixture(async ({ store, id, reads, hold }: any) => {
    reads.push(async () => readResult('r1', true, '2'));
    const read = hold(), poll = store.reconcile(id, false);
    await read.started;
    let c = store.get(id);
    expect(c.active.cursor).toBe('2');
    c = store.draft(id, { draft: 'edited on page two' }, c.revision);
    const revision = c.revision;
    read.resolve(readResult('r1', true));
    c = await poll;
    expect(c.draft).toBe('edited on page two');
    expect(c.revision).toBe(revision);
    expect(c.active).toBeNull();
    expect(c.messages.at(-1).run.events).toHaveLength(1);
  });
});

test('[JOURNEY-004] read failure preserves concurrent draft and stop state', async () => {
  await fixture(async ({ store, id, hold, commandError }: any) => {
    const read = hold(), poll = store.reconcile(id, false);
    await read.started;
    let c = store.get(id);
    store.draft(id, { draft: 'new draft' }, c.revision);
    commandError('unknown');
    await store.operate(id, 'stop1', 'stop', {});
    const current = store.get(id);
    read.reject(Error('read unavailable'));
    c = await poll;
    expect(c.draft).toBe('new draft');
    expect(c.revision).toBe(current.revision);
    expect(c.operations).toEqual(current.operations);
    expect(c.active.stopRequested).toBe(true);
    expect(c.active.status).toBe('停止未确认');
    expect(c.active.error).toBe('read unavailable');
  });
});

test('[JOURNEY-004] recover=false never replays an unknown command; recover=true reuses its exact intent', async () => {
  await fixture(async ({ store, id, calls, reads, commandError }: any) => {
    commandError('unknown');
    await store.operate(id, 'more', 'message', { text: 'original instruction' });
    const original = calls.find((c: any) => c.target === 'agent.write');
    const before = calls.length;
    reads.push(async () => readResult('r1', true));
    let c = await store.reconcile(id, false);
    expect(calls.slice(before).map((c: any) => c.target)).toEqual(['agent.read']);
    expect(c.operations.at(-1).status).toBe('unknown');
    expect(c.active.runId).toBe('r1');
    commandError('');
    c = store.get(id);
    store.draft(id, { draft: 'newer unrelated draft' }, c.revision);
    reads.push(async () => readResult('r1', true));
    c = await store.reconcile(id, true);
    expect(calls.filter((c: any) => c.target === 'agent.write')).toEqual([original, original]);
    expect(c.messages.filter((m: any) => m.id === 'more')).toHaveLength(1);
    expect(c.draft).toBe('newer unrelated draft');
    expect(c.active).toBeNull();
  });
});

test('recover=false leaves an unknown send without a run ID untouched', async () => {
  await fixture(async ({ store, id, reads, calls, commandError }: any) => {
    reads.push(async () => readResult('r1', true));
    let c = await store.reconcile(id, false);
    store.draft(id, { draft: 'second' }, c.revision);
    commandError('unknown');
    await store.operate(id, 'send2', 'send', {});
    const current = store.get(id), before = calls.length;
    expect(current.active.runId).toBeUndefined();
    c = await store.reconcile(id, false);
    expect(c).toEqual(current);
    expect(calls).toHaveLength(before);
  });
});

for (const failure of [false, true]) {
  test(`[JOURNEY-004] overlapping terminal reads archive once when the delayed read ${failure ? 'fails' : 'succeeds'}`, async () => {
    await fixture(async ({ store, id, reads, hold }: any) => {
      const read = hold(), poll = store.reconcile(id, false);
      await read.started;
      reads.push(async () => readResult('r1', true));
      const current = await store.reconcile(id, false);
      if (failure) read.reject(Error('old read failed'));
      else read.resolve(readResult('r1', true));
      expect(await poll).toEqual(current);
      expect(store.get(id)).toEqual(current);
      expect(current.messages.filter((m: any) => m.role === 'assistant')).toHaveLength(1);
    });
  });
}

for (const status of ['pending', 'missing', 'unavailable']) {
  test(`terminal read preserves transcript availability: ${status}`, async () => {
    await fixture(async ({ store, id, reads }: any) => {
      reads.push(async () => {
        const r: any = readResult('r1', true);
        delete r.transcript;
        if (status !== 'missing') r.transcriptState = { status, reason: 'reply unavailable' };
        return r;
      });
      const c = await store.reconcile(id, false);
      if (status === 'unavailable') {
        expect(c.active).toBeNull();
        expect(c.messages.at(-1).run.transcriptState).toEqual({ status, reason: 'reply unavailable' });
      } else {
        expect(c.active.runId).toBe('r1');
        expect(c.messages.filter((m: any) => m.role === 'assistant')).toHaveLength(0);
        reads.push(async () => readResult('r1', true));
        expect((await store.reconcile(id, false)).messages.at(-1).run.transcript).toHaveLength(1);
      }
    });
  });
}

test('channel status settles the original reply once even when notices arrive out of order', async () => {
  await fixture(async ({ store, calls, reads }) => {
    const origin = { moduleId: 'fixture-channel', name: 'qq' };
    const { id } = store.create('pi', [], undefined, false, false, origin);
    const requestId = 'channel-request';
    const text = 'Original channel message';
    expect(await store.channelStatus(id, origin.moduleId, requestId)).toEqual({ found: false });
    const accepted = await store.channelMessage(id, origin, requestId, text, []);
    expect(accepted).toMatchObject({ found: true, commandState: 'succeeded', reply: null,
      execution: { runId: 'r2', terminalConfirmed: false, streamPending: true } });
    const secondNotice = store.recordChannelNotice(id, origin.moduleId, 'notice-2', 'Second notice');
    const firstNotice = store.recordChannelNotice(id, origin.moduleId, 'notice-1', 'First notice');
    expect(store.recordChannelNotice(id, origin.moduleId, 'notice-2', 'Second notice')).toEqual(secondNotice);
    expect(() => store.recordChannelNotice(id, origin.moduleId, 'notice-2', 'Changed notice')).toThrow('投递回执对应的通知内容已不同');

    reads.push(async () => readResult('r2', true));
    const settled = await store.channelStatus(id, origin.moduleId, requestId);
    expect(settled).toMatchObject({ commandState: 'succeeded', replyGenerated: true, reply: { id: 'reply:r2', text: 'output' },
      execution: { runId: 'r2', terminalConfirmed: true, streamPending: false } });
    expect(await store.channelStatus(id, 'another-channel', requestId)).toBeNull();
    expect(await store.channelMessage(id, origin, requestId, text, [])).toEqual(settled);
    expect(store.get(id).messages.map((message: { id: string }) => message.id).slice(1)).toEqual([secondNotice!.id, firstNotice!.id, 'r2']);
    expect(calls.filter((call: { target: string; args: { prompt?: string } }) => call.target === 'agent.run' && call.args.prompt === text)).toHaveLength(1);
  });
});

test('overlapping Run receipts merge once and repeated terminal reads preserve history', async () => {
  const sequences = fc.uniqueArray(fc.integer({ min: 2, max: 200 }), { minLength: 2, maxLength: 10 });
  await fc.assert(fc.asyncProperty(sequences, fc.string({ minLength: 1, maxLength: 40 }), async (sequenceNumbers, text) => {
    await fixture(async ({ store, id, calls, reads }) => {
      const items = sequenceNumbers.map(sequence => ({ sequence, kind: 'text', payload: { text: `event ${sequence}` } }));
      const transcript = sequenceNumbers.map(sequence => ({ id: `record-${sequence}`, at: '2', kind: 'text', text: `receipt ${text} ${sequence}` }));
      const early = { ...readResult(), items: items.slice(0, 1), transcript: transcript.slice(0, 1) };
      const overlap = { ...readResult(), items: [...items.slice(1), items[0]!], transcript: [...transcript.slice(1), transcript[0]!] };
      reads.push(async () => early, async () => overlap, async () => overlap);
      await store.reconcile(id);
      const merged = await store.reconcile(id);
      expect(merged.active.events.slice(1)).toEqual(items);
      expect(merged.active.transcript.slice(1)).toEqual(transcript);
      expect((await store.reconcile(id)).active).toEqual(merged.active);

      reads.push(async () => ({ ...readResult('r1', true), items, transcript }));
      const settled = await store.reconcile(id);
      expect(settled.active).toBeNull();
      expect(settled.messages.map((message: { id: string }) => message.id)).toEqual(['send1', 'r1']);
      expect(settled.messages[1].run).toMatchObject({ events: merged.active.events, transcript: merged.active.transcript });
      expect(store.requestStatus('send1', false)).toMatchObject({ commandState: 'succeeded', replyGenerated: true,
        execution: { runId: 'r1', state: 'finished', terminalConfirmed: true } });
      expect(await store.reconcile(id)).toEqual(settled);
      expect(calls.filter((call: { target: string }) => call.target === 'agent.run')).toHaveLength(1);
    });
  }), { numRuns: 30 });
});

test('draft saves the complete user text', async () => {
  await fixture(async ({ store, id }: any) => {
    const draft = 'x'.repeat(200001);
    store.draft(id, { draft }, store.get(id).revision);
    expect(store.get(id).draft).toBe(draft);
  });
});

test('transcript record identities retain identical operations and update only their own blocks', () => {
  const item = { kind: 'tool', at: 'same', tool: 'bash', args: '{}' };
  const run: any = { baseline: [{ ...item, id: 'old' }], transcript: [] };
  mergeTranscript(run, [{ ...item, id: 'old' }, { ...item, id: 'a' }, { ...item, id: 'b' }]);
  expect(run.transcript.map((x: any) => x.id)).toEqual(['a', 'b']);
  mergeTranscript(run, [{ ...item, id: 'b', args: '{"done":true}' }, { ...item, id: 'c' }]);
  expect(run.transcript.map((x: any) => x.id)).toEqual(['a', 'b', 'c']);
  expect(run.transcript[1].args).toBe('{"done":true}');
});


test.each([undefined, 'pi:transcript-tail-truncated'])('preserves records when a Pi read is truncated (%s)', (id) => {
  const earlier = { id: 'earlier', at: '1', kind: 'text', text: 'earlier' };
  const latest = { id: 'latest', at: '2', kind: 'text', text: 'latest' };
  const notice = { id, at: '', kind: 'text', text: '[Pi transcript gap] 1 inspected items omitted from this bounded tail.' };
  const run: Parameters<typeof mergeTranscript>[0] = {};
  mergeTranscript(run, [earlier]);
  mergeTranscript(run, [notice, latest]);
  mergeTranscript(run, [notice, latest]);
  expect(run.transcript).toEqual([earlier, latest]);
  expect(run.rawTail).toEqual([latest]);
  expect(run.gaps?.map(gap => gap.reason)).toEqual(['transcript_tail_truncated']);

  mergeTranscript(run, [{ at: '3', kind: 'text', text: 'unidentified record' }]);
  expect(run.gaps?.map(gap => gap.reason)).toContain('missing_record_ids');
});

test('[CHAT-028] displays live thinking, reply segments and tool output in order without storing partials', async () => {
  await fixture(async ({ store, id, reads }) => {
    const thinking = { kind: 'text', text: 'Plan', thinking: true, partial: true, id: 'reasoning', messageId: 'model' };
    const intro = { kind: 'text', text: 'Checking', id: 'intro', messageId: 'model' };
    const tool = { kind: 'tool', tool: 'read', args: '{}', output: 'Reading', id: 'tool', messageId: 'model' };
    const answer = { kind: 'text', text: 'Answer', partial: true, id: 'answer', messageId: 'next' };
    reads.push(async () => ({ ...readResult(), transcript: [thinking, intro, tool, answer] }));
    const live = (await store.reconcile(id, false)).active;
    expect(live.transcript.slice(-4)).toEqual([thinking, intro, tool, answer]);
    expect(live.liveReply).toBe('Answer');
    const saved = store.get(id).active.transcript;
    expect(saved.slice(-2).map((item: TranscriptItem) => item.id)).toEqual(['intro', 'tool']);
    expect(saved.map((item: TranscriptItem) => item.id)).not.toContain('reasoning');
    expect(saved.map((item: TranscriptItem) => item.id)).not.toContain('answer');
    expect(saved.at(-1)).not.toHaveProperty('output');

    const { partial: _thoughtPartial, ...completedThinking } = thinking;
    const { output: _toolOutput, ...completedTool } = tool;
    const { partial: _answerPartial, ...completedAnswer } = answer;
    const completed = [completedThinking, intro, completedTool, completedAnswer];
    reads.push(async () => ({ ...readResult('r1', true), transcript: completed }));
    const archived = (await store.reconcile(id, false)).messages.at(-1).run.transcript;
    expect(archived.slice(-4)).toEqual(completed);
  });
});

test('[CHAT-023] matches repeated supplements at native user items and skips the initial prompt', () => {
  const input = 'same exact message';
  const messages: ChatMessage[] = [
    { id: 'initial', role: 'user', text: input },
    { id: 'same-1', role: 'user', text: input, runId: 'r1' },
    { id: 'same-2', role: 'user', text: input, runId: 'r1' },
    { id: 'different', role: 'user', text: 'other input', runId: 'r1' },
    { id: 'same-3', role: 'user', text: input, runId: 'different-run' },
  ];
  const user = (value: string, id: string): TranscriptItem => ({ kind: 'user', id, inputDigest: digest(value) });
  const transcript: TranscriptItem[] = [
    user(input, 'opening'),
    { kind: 'text', id: 'reply', text: 'before supplements' },
    user('provider context', 'provider'), user('other input', 'other'), user(input, 'repeat-first'), user(input, 'repeat-second'),
  ];
  const matched = (items: TranscriptItem[], gaps?: Run['gaps']) =>
    attachRunUserInputs({ key: 'initial', runId: 'r1', transcript: items, gaps }, messages[0], messages.slice(1)).transcript
      ?.flatMap(item => item.kind === 'user' ? [[item.id, item.inputId]] : []);
  expect(matched(transcript)).toEqual([
    ['opening', undefined], ['provider', undefined], ['other', 'different'], ['repeat-first', 'same-1'], ['repeat-second', 'same-2'],
  ]);
  expect(matched(transcript.slice(0, -1))?.at(-1)).toEqual(['repeat-first', undefined]);
  expect(matched(transcript.slice(-2), [{ reason: 'transcript_tail_truncated', message: 'gap' }])).toEqual([
    ['repeat-first', undefined], ['repeat-second', undefined],
  ]);
});

test('live text grows in the read response and leaves only the completed record in history', async () => {
  await fixture(async ({ store, id, reads }) => {
    for (const text of ['正在', '正在生成']) {
      reads.push(async () => ({ ...readResult(), transcript: [{ id: 'r1', kind: 'text', at: '1', text, partial: true }] }));
      expect((await store.reconcile(id, false)).active.liveReply).toBe(text);
      expect(store.get(id).active.liveReply).toBeUndefined();
      expect(store.get(id).active.transcript.some((item: {partial?: boolean}) => item.partial)).toBe(false);
    }
    const terminal = { ...readResult('r1', true), transcript: [
      { id: 'first', kind: 'text', at: '1', text: '开始', messageId: 'output-1' },
      { id: 'call', kind: 'tool', at: '1', tool: 'tool_batch', args: '{}', callId: 'c1', messageId: 'output-1' },
      { id: 'result', kind: 'result', at: '1', tool: 'tool_batch', text: 'result', callId: 'c1', error: false,
        batchDetails: { total: 1, succeeded: 1, failed: 0, items: [{ index: 0, toolName: 'read', isError: false, resultText: 'result', truncated: false }] } },
      { id: 'final', kind: 'text', at: '1', text: '已经生成', messageId: 'output-2' },
    ] };
    reads.push(async () => terminal);
    const final = await store.reconcile(id, false);
    expect(final.active).toBeNull();
    expect(final.messages.at(-1).run.transcript.slice(-terminal.transcript.length)).toEqual(terminal.transcript);
    expect(store.get(id).messages.at(-1).run.transcript.slice(-terminal.transcript.length)).toEqual(terminal.transcript);
    expect(final.messages.at(-1).run.liveReply).toBeUndefined();
  });
});


test('[CHAT-028] live tool text stays out of storage even when its call leaves the transcript tail', async () => {
  await fixture(async ({ store, id, reads }) => {
    const call = { id: 'older-call', kind: 'tool', tool: 'bash', callId: 'older', args: '{}' };
    for (const output of ['first', 'first\nsecond']) {
      reads.push(async () => ({ ...readResult(), transcript: [{ ...call, output }] }));
      expect((await store.reconcile(id, false)).active.transcript).toContainEqual({ ...call, output });
      expect(store.get(id).active.transcript).toContainEqual(call);
      expect(store.get(id).active.transcript).not.toContainEqual({ ...call, output });
    }
    reads.push(async () => ({ ...readResult('r1', true), transcript: [{ id: 'final', kind: 'text', text: 'Finished' }] }));
    const final = await store.reconcile(id, false);
    expect(final.active).toBeNull();
    expect(final.messages.at(-1).run.transcript).toContainEqual(call);
    expect(final.messages.at(-1).run.transcript.find((item: { id: string }) => item.id === call.id)).not.toHaveProperty('output');
  });
});

test.each(['generating', 'executing'])('[CHAT-028] interruption keeps the observed %s phase when final history omits the call', async toolPhase => {
  await fixture(async ({ store, id, reads }) => {
    const draft = { id: 'r1', kind: 'tool', tool: 'bash', callId: 'one', args: '{}', partial: true, toolPhase, argumentChars: 146442 };
    reads.push(async () => ({ ...readResult(), transcript: [draft] }));
    expect((await store.reconcile(id, false)).active.transcript).toContainEqual(draft);
    expect(store.get(id).active.transcript ?? []).not.toContainEqual(draft);
    const terminal = readResult('r1', true);
    reads.push(async () => ({ ...terminal, run: { ...terminal.run, status: 'failed', error: 'Pi run aborted' }, transcript: [] }));
    const result = await store.reconcile(id, false);
    expect(result.messages.at(-1).run.transcript).toContainEqual(expect.objectContaining({ toolPhase, callId: 'one', argumentChars: 146442 }));
  });
});

test('an interrupted run retains its failure and available transcript on subsequent reads', async () => {
  await fixture(async ({ store, id, reads }) => {
    const transcript = [{ id: 'partial-reply', kind: 'text', at: '1', text: '中断前的回复' }];
    const terminal = readResult('r1', true);
    reads.push(async () => ({ ...terminal, run: { ...terminal.run, status: 'failed', error: 'Pi run aborted' }, items: [], transcript }));
    const settled = await store.reconcile(id, false);
    expect(settled.active).toBeNull();
    expect((await store.reconcile(id, false)).messages.at(-1).run).toMatchObject({
      executionError: '执行已中断', error: null, transcript: expect.arrayContaining(transcript),
    });
  });
});

test('a delayed partial cannot reappear after a newer read saves the reply with the same cursor', async () => {
  await fixture(async ({ store, id, hold, reads }) => {
    const older = hold(), pendingRead = store.reconcile(id, false);
    await older.started;
    const complete = { id: 'final', kind: 'text', at: '1', text: '完整回复' };
    reads.push(async () => ({ ...readResult('r1', false, null), transcript: [complete] }));
    expect((await store.reconcile(id, false)).active.transcript).toContainEqual(complete);
    older.resolve({ ...readResult('r1', false, null), transcript: [{ id: 'r1', kind: 'text', at: '1', text: '旧正文', partial: true }] });
    expect((await pendingRead).active.liveReply).toBeUndefined();
    expect(store.get(id).active.transcript).toContainEqual(complete);
  });
});
