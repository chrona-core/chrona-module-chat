import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from './engine/channels';

const mindTarget = { moduleId: 'mind-context-fixture', tool: 'context' };
const fixtures: { store: Store; dir: string }[] = [];
function fixture(write: (args: any) => unknown = () => ({ accepted: true })) {
  let finished = false;
  const dir = mkdtempSync(join(tmpdir(), 'chat-context-admission-'));
  const calls: { target: any; args: any; options: any }[] = [];
  const store = new Store(join(dir, 'data'), join(dir, 'content'), async (target, args, options) => {
    calls.push({ target, args: structuredClone(args), options: structuredClone(options) });
    if (target === 'agent.providers') return { items: [{ id: 'pi', available: true, hash: 'provider-hash', revision: 'v1', capabilities: { conversation: true } }] };
    if (target === 'agent.run') return { runId: 'r1', contextId: 'ctx', status: 'running' };
    if (target === 'agent.write') return write(args);
    if (target === 'agent.read') return { run: { runId: 'r1', active: !finished, status: finished ? 'finished' : 'running' }, items: [], transcript: [], interactions: [], ended: finished, nextCursor: null };
    throw Error(`Unexpected call: ${JSON.stringify(target)}`);
  });
  store.moduleId = 'chat-fixture'; store.version = 'chat-hash';
  fixtures.push({ store, dir });
  const c = store.create('pi');
  store.draft(c.id, { draft: 'submitted-private-marker' }, c.revision);
  return { store, id: c.id, calls, finish: () => { finished = true; }, mindCalls: () => calls.filter(call => typeof call.target === 'object') };
}
function scope(store: Store, patch: any) {
  return store.observations.scopeTool({ expectedRevision: store.observations.scopeTool().revision, ...patch });
}
afterEach(() => {
  for (const { store, dir } of fixtures.splice(0)) {
    store.close(); rmSync(dir, { recursive: true, force: true });
  }
});

for (const mode of ['private', 'excluded', 'global-off'] as const) {
  for (const kind of ['send', 'message'] as const) test(`${mode} ${kind} skips Mind entirely and still reaches Agent`, async () => {
    const f = fixture();
    if (kind === 'message') await f.store.operate(f.id, 'initial', 'send', {});
    scope(f.store, { enabled: true });
    scope(f.store, mode === 'global-off' ? { enabled: false } : { conversationId: f.id, [mode]: true });
    expect(f.store.observations.admission(f.id)).toBeNull();
    const text = kind === 'send' ? 'submitted-private-marker' : ' supplement-private-marker\n';
    const result = await f.store.operate(f.id, 'private-command', kind, kind === 'message' ? { text } : {});
    expect(f.mindCalls()).toEqual([]);
    const call = f.calls.findLast(call => call.target === (kind === 'send' ? 'agent.run' : 'agent.write'))!;
    expect(kind === 'send' ? call.args.prompt : call.args.input.text).toBe(text);
    expect(call.options).toEqual({ key: 'private-command' });
    expect(result.operations.at(-1).status).toBe('succeeded');
    expect(f.store.observations.evidence(f.id, 'private-command')).toBeNull();
  });
}

test('existing conversations default to a day and forward saved per-tool preferences to the kernel', async () => {
  const { store, id, calls } = fixture();
  const conversation = store.get(id);
  store.draft(id, { settings: { ...conversation.settings, tools: ['secrets.remove', 'secrets.set', 'secrets.list'],
    confirmTools: { 'secrets.set': false } } }, conversation.revision);
  await store.operate(id, 'owner-write-default', 'send', {});
  expect(calls.find(call => call.target === 'agent.run')?.args).toMatchObject({
    confirmationTimeoutSeconds: 86_400,
    tools: ['secrets.remove', { moduleId: 'system:secrets', tool: 'set', confirmation: false }, 'secrets.list'],
  });
});

test('Author preparation skips confirmation while submit and other applications keep their policy', async () => {
  const { store, id, calls } = fixture();
  const conversation = store.get(id);
  const tools = [{ moduleId: 'author-id', tool: 'template' }, { moduleId: 'author-id', tool: 'checkout' },
    { moduleId: 'author-id', tool: 'submit' }, { moduleId: 'another-id', tool: 'validate' }];
  store.draft(id, { settings: { ...conversation.settings, tools } }, conversation.revision);
  await store.operate(id, 'author-preparation', 'send', {});
  expect(calls.find(call => call.target === 'agent.run')?.args.tools).toEqual(tools);
  expect(calls.some(call => call.target === 'modules.list')).toBe(false);
});

test('a conversation can save a shorter tool confirmation timeout', async () => {
  const { store, id, calls } = fixture();
  const conversation = store.get(id);
  expect(() => store.draft(id, { settings: { ...conversation.settings, confirmationTimeoutSeconds: 61 } }, conversation.revision)).toThrow();
  store.draft(id, { settings: { ...conversation.settings, confirmationTimeoutSeconds: 180 } }, conversation.revision);
  await store.operate(id, 'custom-timeout', 'send', {});
  expect(calls.find(call => call.target === 'agent.run')?.args.confirmationTimeoutSeconds).toBe(180);
});

test('channel notices stay in history and a quote travels separately from exact user input', async () => {
  const { store, calls, id: otherId } = fixture();
  const origin = { moduleId: 'fixture-channel', name: 'fixture' };
  const { id } = store.create('pi', ['settings.get'], undefined, false, true, origin);
  const notice = 'Mind follow-up accepted by the platform';
  expect(store.recordChannelNotice(otherId, origin.moduleId, 'external', notice)).toBeNull();
  const saved = store.recordChannelNotice(id, origin.moduleId, 'external', notice);
  expect(store.recordChannelNotice(id, origin.moduleId, 'external', notice)).toEqual(saved);
  const text = '/fixture  argument  \n';
  await store.channelMessage(id, origin, 'incoming', text, [], 'Quoted text');
  const args = calls.findLast(call => call.target === 'agent.run')!.args;
  expect(args).toMatchObject({ prompt: `${text}\n\nQuoted message supplied with this input:\nQuoted text`, tools: [], turnSource: { channelModuleId: origin.moduleId } });
  expect(store.hookScope(args.turnSource, mindTarget.moduleId)).toEqual({ channelModuleId: origin.moduleId });
  expect(store.hookScope({ ...args.turnSource, channelModuleId: 'another-channel' }, mindTarget.moduleId)).toEqual({});
  expect(store.get(id).messages).toContainEqual(expect.objectContaining({ id: saved!.id, text: notice }));
  await store.channelMessage(id, origin, 'more', '  还有呢\n', []);
  expect(calls.findLast(call => call.target === 'agent.write')?.args.input.text).toBe('  还有呢\n');
});

test('Chat titles use the first submitted text and preserve explicit renames', async () => {
  const { store, id } = fixture();
  expect(store.get(id).title).toBe('新会话');
  const draft = store.get(id);
  store.draft(id, { draft: `  排查\n ${'𠮷'.repeat(60)} ` }, draft.revision);
  const sent = await store.operate(id, 'initial', 'send', {});
  const expected = `排查 ${'𠮷'.repeat(56)}…`;
  expect(sent.title).toBe(expected);

  // Simulate a conversation created by the previous version.
  store.db.query('UPDATE conversations SET value = ? WHERE id = ?').run(JSON.stringify({ ...sent, title: '新会话' }), id);
  expect(store.get(id).title).toBe(expected);
  expect(store.list().find(item => item.id === id)?.title).toBe(expected);
  store.edit(id, { title: '手动命名' });
  expect(store.get(id).title).toBe('手动命名');
  store.edit(id, { title: '新会话' });
  expect(store.get(id).title).toBe('新会话');
});

test('a supplement at the Agent length limit reaches the provider intact', async () => {
  const f = fixture();
  await f.store.operate(f.id, 'initial', 'send', {});
  scope(f.store, { enabled: true });
  const text = '补'.repeat(20_000);
  await f.store.operate(f.id, 'full-length', 'message', { text });
  expect(f.calls.findLast(call => call.target === 'agent.write')?.args.input.text).toBe(text);
});

test('[CHAT-023] a new supplement reaches the same Provider Run while an earlier receipt is pending or unknown', async () => {
  const started = Promise.withResolvers<void>();
  const receipt = Promise.withResolvers<never>();
  const f = fixture(args => {
    if (args.input.text === 'first') { started.resolve(); return receipt.promise; }
    return { accepted: true };
  });
  await f.store.operate(f.id, 'start', 'send', {});
  const send = (key: string, text: string) => f.store.operate(f.id, key, 'message', { runId: 'r1', text });
  const first = send('first', 'first');
  try {
    await started.promise;
    await send('second', 'second');
    expect(f.store.get(f.id).operations.find((op: any) => op.key === 'first').status).toBe('prepared');
  } finally { receipt.reject(Error('receipt lost')); await first; }
  await send('third', 'second');
  expect(f.calls.filter(call => call.target === 'agent.write').map(call => [call.args.runId, call.args.input.text, call.options.key])).toEqual([
    ['r1', 'first', 'first'], ['r1', 'second', 'second'], ['r1', 'second', 'third'],
  ]);
});

test('concurrent sends reserve one Run and provider preflight preserves draft edits', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'chat-send-admission-'));
  let release!: () => void, entered!: () => void, runs = 0;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  const prompts: string[] = [];
  const store = new Store(join(dir, 'data'), join(dir, 'content'), async (target, args) => {
    if (target === 'agent.providers') {
      expect(args).toEqual({ id: 'pi' });
      entered(); await gate;
      return { items: [{ id: 'pi', available: true, hash: 'h', revision: 'v', capabilities: { conversation: true } }] };
    }
    if (target === 'agent.run') { runs++; prompts.push(args.prompt); return { runId: 'r1', contextId: 'ctx', status: 'running' }; }
    if (target === 'agent.read') return { run: { runId: 'r1', active: true, status: 'running' }, items: [], interactions: [], ended: false };
    throw Error(`Unexpected call: ${JSON.stringify(target)}`);
  });
  fixtures.push({ store, dir }); store.version = 'chat-hash';
  const conversation = store.create('pi');
  store.draft(conversation.id, { draft: 'original' }, conversation.revision);
  const first = store.operate(conversation.id, 'send-one', 'send', {});
  await started;
  const second = store.operate(conversation.id, 'send-two', 'send', {});
  const current = store.get(conversation.id);
  store.draft(conversation.id, { draft: 'edited during preflight' }, current.revision);
  release();
  await Promise.all([first, second]);
  expect(runs).toBe(1);
  expect(prompts[0]).toStartWith('edited during preflight');
  expect(store.get(conversation.id).operations).toHaveLength(2);
  expect(store.get(conversation.id).operations.filter((op: any) => op.status === 'rejected')).toHaveLength(1);
});

test('[CHAT-030] delivery lookup merges current drafts and cannot recreate a deleted conversation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'chat-delivery-concurrent-'));
  const data = join(dir, 'data'), content = join(dir, 'content');
  const store = new Store(data, content, async () => { throw Error('Unexpected Store call'); });
  fixtures.push({ store, dir });
  let handler!: (event: any) => Promise<any>, release!: () => void, entered!: () => void;
  let gate: Promise<void>;
  const candidates = ['a', 'b', 'c'].map(id => ({ moduleId: id, hash: id.repeat(64), status: 'passed' }));
  const verified = (hash: string) => ({ activation: { hash, status: 'verified' } });
  const installed = { items: [
    { id: 'a', activeHash: candidates[0]!.hash, health: verified(candidates[0]!.hash) },
    { id: 'b', activeHash: candidates[1]!.hash, health: verified('wrong-hash') },
    { id: 'c', activeHash: 'wrong-hash', health: verified(candidates[2]!.hash) },
  ] };
  const disconnect: (() => void)[] = [];
  const key = 'chat-concurrent-' + randomUUID();
  class ModelError extends Error { constructor(public code: string, message: string) { super(message); } }
  const sdk = {
    ModelError, on: (kind: string, fn: typeof handler) => { if (kind === 'tool') handler = fn; },
    onDisconnect: (fn: () => void) => { disconnect.push(fn); },
    chrona: { self: { moduleId: 'chat-fixture', hash: 'chat-hash', name: 'chat' }, paths: { module: import.meta.dirname, data, content }, dependencies: {}, call: async (target: string, args: { receiptId?: string; detail?: boolean; limit?: number }) => {
      if (target === 'modules.receipt') {
        if (args.receiptId !== 'receipt-id' && args.receiptId !== 'unavailable') throw Error('Unexpected receipt ID');
        if (args.receiptId === 'unavailable') throw Error('原回执暂不可读取');
        entered(); await gate;
        return { receiptId: args.receiptId, requestKey: 'original-key', approvalId: 'approval-id', state: 'pending_approval', members: candidates };
      }
      if (target === 'modules.list') {
        expect(args).toEqual({ detail: true, limit: 100 });
        return installed;
      }
      throw Error('Unexpected tool: ' + target);
    } },
  };
  Reflect.set(globalThis, key, sdk);
  try {
    const build = await Bun.build({ entrypoints: [join(import.meta.dirname, 'index.ts')], target: 'bun', plugins: [{
      name: 'chat-concurrent-sdk', setup(build) {
        build.onResolve({ filter: /^chrona$/ }, () => ({ path: 'sdk', namespace: 'chat-concurrent-sdk' }));
        build.onLoad({ filter: /.*/, namespace: 'chat-concurrent-sdk' }, () => ({ loader: 'js', contents:
          `const sdk=globalThis[${JSON.stringify(key)}]; export const {chrona,on,onDisconnect,ModelError}=sdk;` }));
      },
    }] });
    expect(build.success).toBe(true);
    const entry = join(dir, 'entry.mjs'); writeFileSync(entry, await build.outputs[0]!.text());
    await import(pathToFileURL(entry).href);
    for (const deleted of [false, true]) {
      const c = store.create('pi');
      const started = new Promise<void>(resolve => { entered = resolve; });
      gate = new Promise<void>(resolve => { release = resolve; });
      const lookup = handler({ id: 'delivery', args: { id: c.id, receiptId: 'receipt-id' } });
      const result = lookup.then(value => ({ value }), error => ({ error }));
      await started;
      if (deleted) store.delete(c.id, true);
      else store.draft(c.id, { draft: 'edited during receipt lookup' }, c.revision);
      release();
      const settled = await result;
      if (deleted) { expect(settled).toHaveProperty('error'); expect(() => store.get(c.id)).toThrow(); }
      else {
        expect(settled).toHaveProperty('value');
        const updated = store.get(c.id);
        expect(updated.draft).toBe('edited during receipt lookup');
        expect(updated.deliveries).toEqual([expect.objectContaining({ receiptId: 'receipt-id', requestKey: 'original-key', approvalId: 'approval-id', state: '待批准' })]);
        expect(updated.deliveries[0].members.map((member: { moduleId: string; activation: string }) => [member.moduleId, member.activation])).toEqual([
          ['a', '已安装激活'], ['b', '未知或尚未激活'], ['c', '未知或尚未激活'],
        ]);
        for (const member of updated.deliveries[0].members) {
          expect(member).toMatchObject({ implementationCheck: 'passed', pageIdentity: expect.stringMatching(/^未知/), browserAcceptance: expect.stringMatching(/^未知/) });
        }
        await handler({ id: 'delivery', args: { id: c.id, receiptId: 'unavailable' } });
        expect(store.get(c.id).deliveries).toContainEqual(expect.objectContaining({ receiptId: 'unavailable', state: '回执核对未知', error: '原回执暂不可读取' }));
      }
    }
  } finally { for (const close of disconnect) close(); Reflect.deleteProperty(globalThis, key); }
});

test('learning disabled by default never transmits submitted text or session to Mind', async () => {
  const f = fixture();
  const result = await f.store.operate(f.id, 'default-off', 'send', {});
  expect(f.mindCalls()).toEqual([]);
  expect(result.operations[0].status).toBe('succeeded');
  expect(f.store.hookScope(f.calls.find(call => call.target === 'agent.run')!.args.turnSource, mindTarget.moduleId)).toEqual({});
});

test('an admitted send binds its scope while running supplements keep their exact text', async () => {
  const f = fixture();
  scope(f.store, { enabled: true });
  await f.store.operate(f.id, 'admitted-command', 'send', {});
  const args = f.calls.find(call => call.target === 'agent.run')!.args;
  expect(args.prompt).toBe('submitted-private-marker');
  expect(f.store.hookScope(args.turnSource, mindTarget.moduleId)).toMatchObject({ contextModuleId: mindTarget.moduleId, epoch: expect.any(String), scopeRevision: expect.any(Number) });
  scope(f.store, { conversationId: f.id, private: true });
  expect(f.store.hookScope(args.turnSource, mindTarget.moduleId)).toEqual({});
  await f.store.operate(f.id, 'supplement', 'message', { text: '  中文补充 \n' });
  expect(f.calls.findLast(call => call.target === 'agent.write')!.args.input.text).toBe('  中文补充 \n');
  expect(f.mindCalls()).toEqual([]);
});

for (const originallyAdmitted of [false, true]) test(`pending recovery cannot gain admission through later opt-in (initially ${originallyAdmitted})`, async () => {
  const f = fixture();
  if (originallyAdmitted) scope(f.store, { enabled: true });
  const invoke = f.store.invoke.bind(f.store);
  f.store.invoke = async () => undefined;
  await f.store.operate(f.id, 'held-command', 'send', {});
  if (originallyAdmitted) scope(f.store, { enabled: false });
  scope(f.store, { enabled: true });
  f.store.invoke = invoke;
  const result = await f.store.operate(f.id, 'held-command', 'send', {});
  expect(f.mindCalls()).toEqual([]);
  expect(f.calls.find(call => call.target === 'agent.run')!.args.prompt).toBe('submitted-private-marker');
  expect(result.operations[0].status).toBe('succeeded');
  expect(f.store.hookScope(f.calls.find(call => call.target === 'agent.run')!.args.turnSource, mindTarget.moduleId)).toEqual({});
});
