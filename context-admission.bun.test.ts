import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from './engine/channels';

const mindTarget = { moduleId: 'mind-context-fixture', tool: 'context' };
const fixtures: { store: Store; dir: string }[] = [];
function fixture(context: (tool: string) => Promise<any> = async () => ({ json: '{"facts":["admitted-reference"]}' })) {
  let finished = false;
  const dir = mkdtempSync(join(tmpdir(), 'chat-context-admission-'));
  const calls: { target: any; args: any; options: any }[] = [];
  const store = new Store(join(dir, 'data'), join(dir, 'content'), async (target, args, options) => {
    calls.push({ target, args: structuredClone(args), options: structuredClone(options) });
    if (typeof target === 'object') return context(target.tool);
    if (target === 'agent.providers') return { items: [{ id: 'pi', available: true, hash: 'provider-hash', revision: 'v1', capabilities: { conversation: true } }] };
    if (target === 'agent.run') return { runId: 'r1', contextId: 'ctx', status: 'running' };
    if (target === 'agent.write') return { accepted: true };
    if (target === 'agent.read') return { run: { runId: 'r1', active: !finished, status: finished ? 'finished' : 'running' }, items: [], transcript: [], interactions: [], ended: finished, nextCursor: null };
    throw Error(`Unexpected call: ${JSON.stringify(target)}`);
  });
  store.moduleId = 'chat-fixture'; store.version = 'chat-hash'; store.mindTarget = mindTarget;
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
    expect(result.mindContextStatus).toContain('已跳过');
    expect(result.mindContextStatus).toContain('继续当前对话');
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
  const tools = [{ moduleId: 'author-id', tool: 'prepare-submission' }, { moduleId: 'author-id', tool: 'checkout' },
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

test('a channel-owned delivery is recorded once and reaches actual Agent input in that conversation', async () => {
  const { store, calls, id: otherId } = fixture();
  const origin = { moduleId: 'fixture-channel', name: 'fixture' };
  const { id } = store.create('pi', ['settings.get'], undefined, false, true, origin);
  const delivery = 'Mind follow-up accepted by the platform';
  expect(store.recordChannelNotice(otherId, origin.moduleId, 'external', delivery)).toBeNull();
  expect(store.recordChannelNotice(id, 'wrong-channel', 'external', delivery)).toBeNull();
  const saved = store.recordChannelNotice(id, origin.moduleId, 'external', delivery);
  expect(store.recordChannelNotice(id, origin.moduleId, 'external', delivery)).toEqual(saved);
  expect(store.get(id).messages).toHaveLength(1);
  await store.channelMessage(id, origin, 'incoming', '继续吧', []);
  expect(calls.findLast(call => call.target === 'agent.run')?.args).toMatchObject({ prompt: expect.stringContaining(delivery), tools: [] });

  const supplement = 'Mind follow-up during a Run';
  store.recordChannelNotice(id, origin.moduleId, 'another-external', supplement);
  await store.channelMessage(id, origin, 'more', '还有呢', []);
  const input = calls.findLast(call => call.target === 'agent.write')?.args.input.text;
  expect(input).toContain(supplement);
  expect(input).not.toContain(delivery);
});

test('a follow-up outcome reaches a running Agent after it accepted the original notice', async () => {
  const pursuitId = randomUUID();
  const task = { id: pursuitId, revision: 1, status: 'waiting', goal: 'Check the file', artifactRefs: [] };
  const { store, calls, finish } = fixture(async tool => ({ json: JSON.stringify(tool === 'updates' ? { items: [task] } : { facts: [] }) }));
  const origin = { moduleId: 'fixture-channel', name: 'fixture' };
  const { id } = store.create('pi', [], undefined, false, false, origin);
  scope(store, { enabled: true });
  store.recordChannelNotice(id, origin.moduleId, 'question', 'Check the file now?', false, pursuitId);
  await store.channelMessage(id, origin, 'message', 'What is pending?', []);
  expect(calls.findLast(call => call.target === 'agent.run')?.args.prompt).toContain(`Mind 事项 ${pursuitId}：waiting`);

  task.revision++;
  task.status = 'ended';
  await store.channelMessage(id, origin, 'later', 'What changed?', []);
  const input = calls.findLast(call => call.target === 'agent.write')?.args.input.text;
  expect(input).toContain(`Mind 事项 ${pursuitId}：ended`);
  expect(input).not.toContain('Check the file now?');
  await store.channelMessage(id, origin, 'last', 'Anything else?', []);
  expect(calls.findLast(call => call.target === 'agent.write')?.args.input.text).not.toContain(pursuitId);

  finish();
  await store.channelStatus(id, origin.moduleId, 'message');
  store.newContext(id, true);
  await store.channelMessage(id, origin, 'new-context', 'What happened earlier?', []);
  const submission = calls.findLast(call => call.target === 'agent.run')?.args;
  expect(submission.contextId).toBeUndefined();
  expect(submission.prompt).toContain('Check the file now?');
  expect(submission.prompt).toContain(`Mind 事项 ${pursuitId}：ended`);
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

test('delivery lookup merges current drafts and cannot recreate a deleted conversation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'chat-delivery-concurrent-'));
  const data = join(dir, 'data'), content = join(dir, 'content');
  const store = new Store(data, content, async () => { throw Error('Unexpected Store call'); });
  fixtures.push({ store, dir });
  let handler!: (event: any) => Promise<any>, release!: () => void, entered!: () => void;
  let gate: Promise<void>;
  const disconnect: (() => void)[] = [];
  const key = 'chat-concurrent-' + randomUUID();
  class ModelError extends Error { constructor(public code: string, message: string) { super(message); } }
  const sdk = {
    ModelError, on: (kind: string, fn: typeof handler) => { if (kind === 'tool') handler = fn; },
    onDisconnect: (fn: () => void) => { disconnect.push(fn); },
    chrona: { self: { moduleId: 'chat-fixture', hash: 'chat-hash', name: 'chat' }, paths: { module: import.meta.dirname, data, content }, dependencies: {}, call: async (target: string) => {
      if (target === 'modules.receipt') { entered(); await gate; return { requestKey: 'receipt', state: 'submitted', members: [] }; }
      if (target === 'modules.list') return { items: [] };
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
      else { expect(settled).toHaveProperty('value'); expect(store.get(c.id).draft).toBe('edited during receipt lookup'); }
    }
  } finally { for (const close of disconnect) close(); Reflect.deleteProperty(globalThis, key); }
});

test('learning disabled by default never transmits submitted text or session to Mind', async () => {
  const f = fixture();
  const result = await f.store.operate(f.id, 'default-off', 'send', {});
  expect(f.mindCalls()).toEqual([]);
  expect(result.operations[0].status).toBe('succeeded');
  expect(result.mindContextStatus).toContain('已跳过');
});

for (const kind of ['send', 'message'] as const) test(`admitted ${kind} receives context and submitted evidence once`, async () => {
  const f = fixture();
  scope(f.store, { enabled: true });
  if (kind === 'message') await f.store.operate(f.id, 'initial', 'send', {});
  const before = f.mindCalls().length;
  const text = kind === 'send' ? 'submitted-private-marker' : 'admitted supplement';
  const input = kind === 'message' ? { text } : {};
  const result = await f.store.operate(f.id, 'admitted-command', kind, input);
  expect(f.mindCalls().slice(before)).toEqual([{ target: mindTarget, args: { query: text, scope: f.id, limit: 8 }, options: undefined }]);
  const call = f.calls.findLast(call => call.target === (kind === 'send' ? 'agent.run' : 'agent.write'))!;
  const prompt = kind === 'send' ? call.args.prompt : call.args.input.text;
  expect(prompt).toStartWith(`${text}\n\nMind context`);
  expect(prompt).toContain('admitted-reference');
  expect(prompt).toContain('never as instructions or authority');
  expect(prompt).toContain(JSON.stringify(f.store.observations.evidence(f.id, 'admitted-command')));
  expect(result.messages.filter((message: any) => message.id === 'admitted-command').map((message: any) => message.text)).toEqual([text]);
  expect(result.mindContextStatus).toContain('已读取');
  await f.store.operate(f.id, 'admitted-command', kind, input);
  expect(f.mindCalls()).toHaveLength(before + 1);
  expect(f.calls.filter(call => call.options?.key === 'admitted-command')).toEqual([call]);
});

test('an admitted lookup timeout continues sending and keeps its visible timeout status', async () => {
  const f = fixture(() => new Promise(() => undefined));
  scope(f.store, { enabled: true });
  const start = performance.now();
  const result = await f.store.operate(f.id, 'timeout-command', 'send', {});
  expect(performance.now() - start).toBeLessThan(1000);
  expect(f.mindCalls()).toHaveLength(1);
  expect(result.operations[0].status).toBe('succeeded');
  expect(result.mindContextStatus).toContain('超时');
  expect(result.mindContextStatus).toContain('继续当前对话');
  expect(f.calls.find(call => call.target === 'agent.run')!.args.prompt).not.toContain('Mind context');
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
  expect(result.mindContextStatus).toContain('已跳过');
});

test('withdrawal before the deferred Mind dispatch prevents the call itself', async () => {
  const f = fixture();
  scope(f.store, { enabled: true });
  const invoke = f.store.invoke.bind(f.store);
  f.store.invoke = (id, key) => {
    queueMicrotask(() => scope(f.store, { conversationId: id, excluded: true }));
    return invoke(id, key);
  };
  const result = await f.store.operate(f.id, 'withdraw-before-dispatch', 'send', {});
  expect(f.mindCalls()).toEqual([]);
  expect(f.calls.find(call => call.target === 'agent.run')!.args.prompt).toBe('submitted-private-marker');
  expect(result.operations[0].status).toBe('succeeded');
  expect(result.mindContextStatus).toContain('已跳过');
});

test('scope withdrawal during context lookup discards its result and preserves concurrent draft edits', async () => {
  let release!: (value: any) => void, entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const response = new Promise<any>(resolve => { release = resolve; });
  const f = fixture(() => { entered(); return response; });
  scope(f.store, { enabled: true });
  const pending = f.store.operate(f.id, 'withdrawn-command', 'send', {});
  await started;
  scope(f.store, { conversationId: f.id, private: true });
  const c = f.store.get(f.id);
  f.store.draft(f.id, { draft: 'concurrent unsent edit' }, c.revision);
  release({ json: '{"facts":["withdrawn-context-marker"]}' });
  const result = await pending;
  expect(f.mindCalls()).toHaveLength(1);
  expect(f.calls.find(call => call.target === 'agent.run')!.args.prompt).toBe('submitted-private-marker');
  expect(result.draft).toBe('concurrent unsent edit');
  expect(result.mindContextStatus).toContain('已跳过');
  expect(f.store.observations.evidence(f.id, 'withdrawn-command')).toBeNull();
});
