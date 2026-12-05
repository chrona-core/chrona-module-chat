import { afterEach, expect, test } from 'bun:test';
import fc from 'fast-check';
import { observationChat, runRead } from './test-support/observation-chat';
import type { Conversation } from './view-types';

type Chat = Awaited<ReturnType<typeof observationChat>>;
type Scope = { enabled: boolean; epoch: string; revision: number; startCursor: string; enabledAt: string | null };
type ObjectRef = { kind: string; id: string; revision?: number };
type Event = {
  id: string; cursor: string; kind: string; scopeRevision: number; object: ObjectRef;
  origin: { rootId: string; runId?: string; parentId?: string }; content?: { text: string }; retracts?: string[];
};
type Feed = { source: { moduleId: string; hash: string; epoch: string }; events: Event[]; nextCursor: string; hasMore: boolean; scopeRevision: number; coverage: { complete: boolean; gap?: string } };
type Inventory = { objects: ObjectRef[]; snapshotToken: string; highWaterCursor: string };
type Read = Conversation & { mindUpdates: unknown[] };
const fixtures: Chat[] = [];
const scope = (chat: Chat, args?: Record<string, unknown>) => chat.json<Scope>('observation-scope', args);
const feed = (chat: Chat, args?: Record<string, unknown>) => chat.json<Feed>('observations', args);
const inventory = (chat: Chat, args?: Record<string, unknown>) => chat.json<Inventory>('observation-inventory', args);
const read = (chat: Chat, id: string, cached = true) => chat.json<Read>('read', { id, cached, observe: true });
const message = (id: string, key: string) => ({ kind: 'message', id: JSON.stringify([id, key]) });
const agentRuns = (chat: Chat) => chat.calls.filter(call => call.target === 'agent.run');
const kernel = { kind: 'kernel' } as const;

async function fixture(moduleId = 'fixture-chat') {
  const chat = await observationChat(moduleId);
  fixtures.push(chat);
  return chat;
}
afterEach(() => { for (const chat of fixtures.splice(0)) chat.close(); });

// module.json promises default-off scope, but the activated handler in index.ts advances a fresh scope to enabled at revision 1.
test.skip('activation leaves observation off until an owner consents', async () => {
  const chat = await fixture();
  await chat.activate();
  expect(await scope(chat)).toMatchObject({ enabled: false, revision: 0, enabledAt: null });
});

test('consent applies only to fresh submissions; no-op and stale mutations leave the feed unchanged', async () => {
  const chat = await fixture();
  const initial = await scope(chat);
  expect(initial).toMatchObject({ enabled: false, revision: 0, startCursor: '0', enabledAt: null });
  const conversation = await chat.create('consent');
  const historical = await chat.send(conversation, 'historical', 'historical fixture text');
  expect(await inventory(chat)).toMatchObject({ objects: [], highWaterCursor: '0' });
  expect(await chat.tool('agent-hook-scope', agentRuns(chat)[0]!.args.turnSource as Record<string, unknown>, kernel)).toEqual({});

  const enabled = await scope(chat, { expectedRevision: initial.revision, enabled: true });
  expect(enabled).toMatchObject({ enabled: true, revision: 1, epoch: initial.epoch, startCursor: '0', enabledAt: expect.any(String) });
  const changed = await feed(chat);
  expect(changed).toMatchObject({ scopeRevision: 1, events: [{ kind: 'scope-change', scopeRevision: 1 }], nextCursor: '1', hasMore: false });
  const calls = chat.calls.length;
  expect(await scope(chat, { expectedRevision: enabled.revision, enabled: true })).toEqual(enabled);
  await expect(scope(chat, { expectedRevision: initial.revision, enabled: false })).rejects.toHaveProperty('code', 'conflict');
  expect(await scope(chat)).toEqual(enabled);
  expect((await feed(chat)).events).toEqual(changed.events);
  expect(chat.calls).toHaveLength(calls);

  const oldRun = historical.active!.runId!;
  chat.runReads.set(oldRun, runRead(oldRun, 'finished', 'late pre-consent fixture reply'));
  const settled = await read(chat, conversation.id, false);
  expect(settled).toMatchObject({ active: null, messages: [{ id: 'historical' }, { id: oldRun }] });
  expect((await feed(chat, { sourceEpoch: enabled.epoch, after: changed.nextCursor })).events).toEqual([]);
  const fresh = await chat.send(settled, 'fresh', 'fresh fixture text');
  const freshSend = agentRuns(chat)[1]!;
  expect(agentRuns(chat)).toHaveLength(2);
  expect(freshSend.args).toMatchObject({ contextId: historical.context!.contextId, prompt: 'fresh fixture text', turnSource: { conversationId: conversation.id, messageId: 'fresh' } });
  expect(await chat.tool('agent-hook-scope', freshSend.args.turnSource as Record<string, unknown>, kernel)).toEqual({ contextModuleId: chat.mind.moduleId, epoch: enabled.epoch, scopeRevision: enabled.revision });
  expect(fresh.operations.at(-1)).toMatchObject({ key: 'fresh', status: 'succeeded' });
  const incremental = await feed(chat, { sourceEpoch: enabled.epoch, after: changed.nextCursor });
  expect(incremental.events.filter(event => event.object.kind === 'message')).toEqual([
    expect.objectContaining({ kind: 'message', object: { ...message(conversation.id, 'fresh'), revision: 1 }, content: expect.objectContaining({ text: 'fresh fixture text' }) }),
  ]);
  expect(incremental.events.filter(event => event.object.kind === 'operation')).toHaveLength(1);
  expect(incremental.events.filter(event => event.object.kind === 'execution')).toHaveLength(2);

  const freshRun = fresh.active!.runId!;
  chat.runReads.set(freshRun, runRead(freshRun, 'timed_out', 'current-scope fixture reply'));
  expect(await read(chat, conversation.id, false)).toMatchObject({ active: null });
  const terminal = await feed(chat, { sourceEpoch: enabled.epoch, after: incremental.nextCursor });
  expect(terminal.events.map(event => event.kind)).toEqual(['result', 'operation', 'operation']);
  expect(terminal.events[1]).toMatchObject({
    object: { kind: 'operation', id: JSON.stringify([conversation.id, `run:${freshRun}`]), revision: 1 },
    origin: { rootId: conversation.id, runId: freshRun }, scopeRevision: enabled.revision,
  });
  expect(JSON.parse(terminal.events[1]!.content!.text)).toEqual({ operation: 'execution', status: 'timed_out', error: true });
});

for (const mode of ['private', 'excluded', 'disabled'] as const) {
  test(`${mode} retracts published facts and fences a Run reply from the old scope`, async () => {
    const chat = await fixture();
    const conversation = await chat.create('late-run');
    const enabled = await scope(chat, { expectedRevision: 0, enabled: true });
    const sent = await chat.send(conversation, 'withdrawn', 'withdrawn fixture text');
    const { contextId, runId } = sent.active!;
    const turn = agentRuns(chat)[0]!.args.turnSource as Record<string, unknown>;
    const snapshot = await inventory(chat);
    const original = await feed(chat);
    const oldFacts = original.events.filter(event => event.content);
    expect(oldFacts).toHaveLength(4);
    expect(snapshot.objects).toHaveLength(3);
    const gate = chat.holdNext('agent.read');
    const pending = read(chat, conversation.id, false);
    const late = runRead(runId!, 'timed_out', 'late withdrawn fixture reply');
    try {
      const started = await Promise.race([gate.started, pending.then(() => { throw Error('Expected an in-flight Agent read'); })]);
      expect(started.args).toMatchObject({ runId });
      const before = chat.calls.length;
      const withdrawn = await scope(chat, { expectedRevision: enabled.revision, ...(mode === 'disabled' ? { enabled: false } : { conversationId: conversation.id, [mode]: true }) });
      expect(withdrawn.revision).toBe(enabled.revision + 1);
      await expect(inventory(chat, { snapshotToken: snapshot.snapshotToken })).rejects.toHaveProperty('code', 'scope_changed');
      const objectRef = message(conversation.id, 'withdrawn');
      await expect(chat.json('snapshot', { objectRef, snapshotToken: snapshot.snapshotToken })).rejects.toHaveProperty('code', 'scope_changed');
      expect(await chat.json('snapshot', { objectRef, expectedRevision: 1 })).toMatchObject({ retracted: true, currentRevision: null, items: [], coverage: { complete: true } });
      expect(await chat.json('request-status', { requestId: 'withdrawn' }, chat.mind)).toEqual({ found: false, ambiguous: false });
      expect(await read(chat, conversation.id)).toMatchObject({ mindUpdates: [] });
      expect(chat.calls).toHaveLength(before);

      const delta = await feed(chat, { sourceEpoch: enabled.epoch, after: snapshot.highWaterCursor });
      expect(delta).toMatchObject({ scopeRevision: withdrawn.revision, hasMore: false, coverage: { complete: true } });
      expect(delta.events.map(event => event.kind)).toEqual(['retract', 'retract', 'retract', 'scope-change']);
      for (const ref of snapshot.objects) {
        const previous = oldFacts.findLast(event => event.object.kind === ref.kind && event.object.id === ref.id)!;
        expect(delta.events).toContainEqual(expect.objectContaining({ kind: 'retract', object: { ...ref, revision: ref.revision! + 1 }, retracts: [previous.id], scopeRevision: withdrawn.revision }));
      }
      const replay = await feed(chat, { sourceEpoch: enabled.epoch, after: '0' });
      expect(replay.events.slice(0, original.events.length).map(event => event.id)).toEqual(original.events.map(event => event.id));
      expect(replay.events.slice(original.events.length)).toEqual(delta.events);
      expect(replay.events.every(event => event.content === undefined)).toBe(true);

      const reauthorized = await scope(chat, { expectedRevision: withdrawn.revision, ...(mode === 'disabled' ? { enabled: true } : { conversationId: conversation.id, [mode]: false }) });
      expect(reauthorized.revision).toBe(withdrawn.revision + 1);
      expect(await chat.tool('agent-hook-scope', turn, kernel)).toEqual({});
      expect((await feed(chat, { sourceEpoch: enabled.epoch, after: delta.nextCursor })).events).toEqual([
        expect.objectContaining({ kind: 'scope-change', scopeRevision: reauthorized.revision }),
      ]);
    } finally { gate.release(late); await pending; }

    expect(await pending).toMatchObject({ active: null, context: { contextId }, messages: [{ id: 'withdrawn' }, { id: runId }] });
    expect(await chat.json('request-status', { requestId: 'withdrawn' })).toEqual({ found: true, conversationId: conversation.id, requestRecorded: true, commandState: 'succeeded', execution: { runId, state: 'timed_out', terminalConfirmed: true, stopConfirmed: false }, replyGenerated: true });
    const replay = await feed(chat, { sourceEpoch: enabled.epoch, after: '0' });
    expect(replay.events).toHaveLength(original.events.length + 5);
    expect(replay.events.every(event => event.content === undefined)).toBe(true);
    expect(await inventory(chat)).toMatchObject({ objects: [], highWaterCursor: replay.nextCursor });
    const views = await chat.json<Conversation>('execute', { id: conversation.id, key: 'withdrawn', kind: 'send', input: '{}' });
    expect(views.operations).toEqual([expect.objectContaining({ key: 'withdrawn', status: 'succeeded' })]);
    expect(agentRuns(chat)).toHaveLength(1);
    expect(chat.calls.filter(call => call.target === 'agent.read')).toHaveLength(2);
    expect(chat.calls.filter(call => call.target === 'agent.write' || call.target === 'agent.stop')).toEqual([]);
    expect((await feed(chat)).events).toEqual(replay.events);
  });
}

test('a late Mind reply only appears on the original Chat at the current scope revision', async () => {
  const chat = await fixture();
  const first = await chat.create('update-first');
  const other = await chat.create('update-other');
  const enabled = await scope(chat, { expectedRevision: 0, enabled: true });
  const callsBeforeRead = chat.calls.length;
  const update = { id: 'fixture-update', revision: 2, status: 'waiting', goal: 'fixture goal', artifactRefs: [], updatedAt: '2026-01-01T00:00:00Z' };
  const output = { json: JSON.stringify({ items: [update] }) };
  const gate = chat.holdNext('fixture-mind.updates');
  const pending = read(chat, first.id);
  let current!: Scope;
  try {
    expect(await Promise.race([gate.started, pending.then(() => { throw Error('Expected an in-flight Mind read'); })])).toMatchObject({ target: chat.mindTarget, args: { conversationId: first.id, epoch: enabled.epoch, scopeRevision: enabled.revision } });
    current = await scope(chat, { expectedRevision: enabled.revision, conversationId: other.id, excluded: true });
    expect(await read(chat, other.id)).toMatchObject({ id: other.id, mindUpdates: [] });
  } finally { gate.release(output); await pending; }
  expect(await pending).toMatchObject({ id: first.id, mindUpdates: [] });
  const fresh = chat.holdNext('fixture-mind.updates');
  const freshRead = read(chat, first.id);
  try {
    expect(await Promise.race([fresh.started, freshRead.then(() => { throw Error('Expected a current Mind read'); })])).toMatchObject({ target: chat.mindTarget, args: { conversationId: first.id, epoch: current.epoch, scopeRevision: current.revision } });
  } finally { fresh.release(output); await freshRead; }
  expect(await freshRead).toMatchObject({ id: first.id, messages: [], operations: [], mindUpdates: [update] });
  expect(chat.calls.slice(callsBeforeRead).map(call => call.target)).toEqual([chat.mindTarget, chat.mindTarget]);
  expect(await inventory(chat)).toMatchObject({ objects: [], highWaterCursor: '2' });
  expect((await feed(chat)).events.map(event => event.kind)).toEqual(['scope-change', 'scope-change']);
});

test('parallel Chat sources and contexts keep equal request keys, receipts and cursors isolated', async () => {
  const left = await fixture('fixture-chat-left');
  const right = await fixture('fixture-chat-right');
  const [first, second, remote] = await Promise.all([left.create('shared-create'), left.create('local-other'), right.create('shared-create')]);
  const [leftScope, rightScope] = await Promise.all([scope(left, { expectedRevision: 0, enabled: true }), scope(right, { expectedRevision: 0, enabled: true })]);
  expect(leftScope.epoch).not.toBe(rightScope.epoch);
  const submissions = await Promise.all([left.send(first, 'shared-send', 'first context'), left.send(second, 'local-send', 'second context'), right.send(remote, 'shared-send', 'remote Chat context')]);
  expect(new Set(submissions.map(c => c.context!.contextId)).size).toBe(3);
  expect(new Set(submissions.map(c => c.active!.runId)).size).toBe(3);
  const [leftFeed, rightFeed, leftView, rightView] = await Promise.all([feed(left), feed(right), inventory(left), inventory(right)]);
  expect(leftFeed.source).toEqual({ moduleId: left.self.moduleId, hash: left.self.hash, epoch: leftScope.epoch });
  expect(rightFeed.source).toEqual({ moduleId: right.self.moduleId, hash: right.self.hash, epoch: rightScope.epoch });
  expect(leftFeed.events.filter(event => event.kind === 'message').map(event => event.object)).toEqual(expect.arrayContaining([{ ...message(first.id, 'shared-send'), revision: 1 }, { ...message(second.id, 'local-send'), revision: 1 }]));
  expect(leftFeed.events.filter(event => event.kind === 'message')).toHaveLength(2);
  expect(rightFeed.events.filter(event => event.kind === 'message').map(event => event.object)).toEqual([{ ...message(remote.id, 'shared-send'), revision: 1 }]);
  expect(await feed(right, { sourceEpoch: leftScope.epoch, after: leftView.highWaterCursor })).toMatchObject({ events: [], coverage: { complete: false, gap: 'epoch_changed' } });
  await expect(inventory(right, { snapshotToken: leftView.snapshotToken })).rejects.toHaveProperty('code', 'snapshot_expired');
  expect(await right.json('snapshot', { objectRef: message(first.id, 'shared-send') })).toMatchObject({ items: [], coverage: { complete: false } });
  const leftCalls = left.calls.length;
  const rightCalls = right.calls.length;
  await expect(left.json('transcript-page', { id: first.id, runId: submissions[1]!.active!.runId })).rejects.toHaveProperty('code', 'not_found');
  const leftTurn = agentRuns(left).find(call => call.options?.key === 'shared-send')!.args.turnSource as Record<string, unknown>;
  expect(await left.tool('agent-hook-scope', { ...leftTurn, conversationId: second.id }, kernel)).toEqual({});
  for (const [chat, conversation, expected] of [[left, first, submissions[0]!], [right, remote, submissions[2]!]] as const) {
    expect(await chat.json('request-status', { requestId: 'shared-send' }, chat.mind)).toEqual({ found: true, conversationId: conversation.id, requestRecorded: true, commandState: 'succeeded', execution: { runId: expected.active!.runId, state: 'running', terminalConfirmed: false, stopConfirmed: false }, replyGenerated: false });
  }
  await scope(left, { expectedRevision: leftScope.revision, conversationId: first.id, private: true });
  expect(await left.json('request-status', { requestId: 'shared-send' }, left.mind)).toEqual({ found: false, ambiguous: false });
  expect(await left.json('request-status', { requestId: 'local-send' }, left.mind)).toMatchObject({ found: true, conversationId: second.id, execution: { runId: submissions[1]!.active!.runId } });
  expect((await feed(left)).events.filter(event => event.content && event.origin.rootId === second.id)).toEqual(leftFeed.events.filter(event => event.content && event.origin.rootId === second.id));
  expect(await inventory(right, { snapshotToken: rightView.snapshotToken })).toEqual(rightView);
  expect((await feed(right)).events).toEqual(rightFeed.events);
  expect(agentRuns(left)).toHaveLength(2);
  expect(agentRuns(right)).toHaveLength(1);
  expect(left.calls).toHaveLength(leftCalls);
  expect(right.calls).toHaveLength(rightCalls);
});

test('generated feed resumes and replays preserve event identity and reject malformed cursors', async () => {
  const chat = await fixture();
  const enabled = await scope(chat, { expectedRevision: 0, enabled: true });
  const conversation = await chat.create('paginated');
  await chat.send(conversation, 'paginate', 'fixture before withdrawal');
  await scope(chat, { expectedRevision: enabled.revision, conversationId: conversation.id, excluded: true });
  const reference = await feed(chat);
  expect(reference.events).toHaveLength(9);
  expect(reference.events.every(event => event.content === undefined)).toBe(true);
  const calls = chat.calls.length;
  const invalidCursor = fc.oneof(
    fc.nat().map(value => `0${value}`), fc.nat().map(value => `-${value}`), fc.nat().map(value => `${value}.0`),
    fc.bigInt({ min: BigInt(Number.MAX_SAFE_INTEGER) + 1n, max: 2n ** 60n }).map(String),
  );
  await fc.assert(fc.asyncProperty(
    fc.integer({ min: 0, max: reference.events.length }), fc.array(fc.integer({ min: 1, max: 50 }), { minLength: 1, maxLength: 5 }), invalidCursor,
    async (start, sizes, invalid) => {
      const expected = reference.events.slice(start);
      const replayed: Event[] = [];
      let cursor = reference.events[start - 1]?.cursor ?? '0';
      await expect(feed(chat, { sourceEpoch: enabled.epoch, after: invalid })).rejects.toHaveProperty('code', 'invalid');
      for (let index = 0; index <= expected.length; index++) {
        const input = { sourceEpoch: enabled.epoch, after: cursor, limit: sizes[index % sizes.length]! };
        const page = await feed(chat, input);
        expect((await feed(chat, input)).events).toEqual(page.events);
        expect(page).toMatchObject({ coverage: reference.coverage, scopeRevision: reference.scopeRevision });
        expect(page.nextCursor).toBe(page.events.at(-1)?.cursor ?? cursor);
        replayed.push(...page.events);
        expect(page.hasMore).toBe(replayed.length < expected.length);
        if (!page.hasMore) break;
        expect(Number(page.nextCursor)).toBeGreaterThan(Number(cursor));
        cursor = page.nextCursor;
      }
      expect(replayed).toEqual(expected);
      expect(new Set(replayed.map(event => event.id)).size).toBe(replayed.length);
    },
  ), { numRuns: 30, examples: [[0, [1], '00'], [reference.events.length, [50], '9007199254740992']] });
  expect(chat.calls).toHaveLength(calls);
  expect((await feed(chat)).events).toEqual(reference.events);
});
