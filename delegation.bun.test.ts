import { afterEach, expect, spyOn, test } from 'bun:test';
import { subagentProjectionSchema } from '../Chrona/packages/contracts/src/steward/subagent-projection';
import { Store } from './engine/channels';
import { observationChat, runRead } from './test-support/observation-chat';
import type { Conversation, ConversationSummary, SubagentProjection, TranscriptItem } from './view-types';

type Fixture = Awaited<ReturnType<typeof observationChat>>;
const fixtures: Fixture[] = [];
afterEach(() => { for (const chat of fixtures.splice(0)) chat.close(); });

async function setup(observe = false, tools: Conversation['settings']['tools'] = []) {
  const chat = await observationChat('delegation-chat', undefined, observe);
  fixtures.push(chat);
  chat.providers[0]!.capabilities.restrictedDelegation = true;
  let root = await chat.create('parent');
  if (tools.length) root = await chat.json<Conversation>('draft', { id: root.id, revision: root.revision, patch: JSON.stringify({ settings: { ...root.settings, tools } }) });
  const parent = await chat.send(root, 'parent-turn', 'Start delegation');
  const parentRunId = parent.active!.runId!;
  const scope = (id: string, executionRunId = parentRunId) => ({ executionRunId, id, key: id });
  const delegate = (id: string, args: Record<string, unknown> = {}, executionRunId = parentRunId) =>
    chat.json<SubagentProjection>('delegate', { prompt: 'Search for an answer', role: 'Research', ...args }, { kind: 'module', module: 'chat', moduleId: chat.self.moduleId, hash: chat.self.hash }, scope(id, executionRunId));
  return { chat, parent, parentRunId, delegate, scope };
}

function stopReply(chat: Fixture, runId: string) {
  const pending = chat.holdNext('agent.stop');
  void pending.started.then(call => {
    expect(call.args).toEqual({ runId });
    chat.runReads.set(runId, runRead(runId, 'cancelled'));
    pending.release({ runId, stopConfirmed: true });
  });
}

function projection(items: TranscriptItem[] | undefined) {
  return items?.find(item => item.kind !== 'text' && item.subagent?.execution === 'chrona' && 'subagent' in item);
}

test('[CHAT-060] dispatch is rooted in verified event scope and only forwards requested tools to restricted kernel admission', async () => {
  const tool = { moduleId: 'selected-module-id', tool: 'summary' };
  const { chat, parentRunId, delegate } = await setup(false, ['modules.tools', tool]);
  chat.directoryPages.set('modules.list', args => ({ items: args.name === 'selected' ? [{ id: tool.moduleId, name: 'selected' }] : [] }));
  const tools = ['modules.tools', 'selected.summary', 'other.tool'];
  await expect(chat.tool('delegate', { prompt: 'Run', role: 'Worker' })).rejects.toMatchObject({ code: 'forbidden' });
  await expect(delegate('wrong-args', { workspace: { path: '/foreign' } })).rejects.toMatchObject({ code: 'invalid' });
  await expect(delegate('wrong-parent', {}, 'other-run')).rejects.toMatchObject({ code: 'forbidden' });
  delete chat.providers[0]!.capabilities.restrictedDelegation;
  await expect(delegate('unsupported-provider')).rejects.toMatchObject({ code: 'unavailable' });
  expect(chat.store.activeRuns().some(row => row.delegation)).toBe(false);
  chat.providers[0]!.capabilities.restrictedDelegation = true;
  const inspection = { query: 'environment', scope: 'provider', version: 1 } as const;
  chat.providers[0]!.inspections = [inspection];
  chat.providers.push({ ...chat.providers[0]!, id: 'remote-node-pi' });
  chat.inspections.set('pi:environment', () => ({ locality: 'local', hostId: 'local', hostName: 'Local' }));
  chat.inspections.set('remote-node-pi:environment', () => ({ locality: 'remote', hostId: 'node', hostName: 'Node' }));
  await expect(delegate('wrong-host', { providerId: 'remote-node-pi' })).rejects.toMatchObject({ code: 'forbidden' });
  const launch = chat.holdNext('agent.run');
  const waiting = delegate('child', { tools, timeoutSeconds: 600 });
  const call = await launch.started;
  const [reserved] = chat.store.activeRuns().filter(row => row.delegation);
  expect(reserved?.delegation).toMatchObject({ parentRunId, requestKey: call.options?.key });
  expect(Date.parse(reserved!.delegation!.deadlineAt) - Date.now()).toBeGreaterThan(599_000);
  expect(call.args).toEqual({ parentRunId, delegationTimeoutSeconds: 600, tools: ['modules.tools', tool], providerId: 'pi',
    providerOptions: {}, prompt: 'Search for an answer', lane: 'background', kind: 'conversation' });
  launch.release({ runId: 'child-run', contextId: 'child-context', status: 'queued' });
  const child = await waiting;
  expect(subagentProjectionSchema.parse(child)).toMatchObject({ id: reserved!.id, runId: 'child-run', status: 'queued' });
  expect(await delegate('child', { tools, timeoutSeconds: 600 })).toEqual(child);
  await expect(delegate('child', { tools: [] })).rejects.toMatchObject({ code: 'conflict' });
  expect(chat.calls.filter(item => item.target === 'agent.run' && item.args.parentRunId)).toHaveLength(1);
  expect(chat.calls.some(item => item.target === 'modules.tools')).toBe(false);
});

test('[CHAT-065] explicit delegation requires an authorized project on the selected node and a directory under its root', async () => {
  const { chat, delegate, scope } = await setup();
  const selected = { ...chat.providers[0]!, id: 'remote-target-pi', capabilities: { ...chat.providers[0]!.capabilities, remote: true }, inspections: [
    { query: 'environment', scope: 'provider', version: 1 }, { query: 'directories', scope: 'provider', version: 1 },
  ] } as typeof chat.providers[number];
  chat.providers.push(selected);
  chat.inspections.set('remote-target-pi:environment', () => ({ locality: 'remote', hostId: 'target', hostName: 'Target', platform: 'linux' }));
  chat.inspections.set('remote-target-pi:directories', args => ({ currentPath: args.path, entries: [], roots: [] }));
  const project = chat.store.createProject({ locality: 'remote', hostId: 'target', hostName: 'Target', path: '/project' });
  const target = { projectId: project.id, nodeId: 'target', providerId: selected.id, directory: '/project/src', model: 'fixture/model' };
  await expect(delegate('denied-project', target)).rejects.toMatchObject({ code: 'forbidden' });
  await expect(chat.tool('project', { action: 'update', id: project.id, allowDelegation: true }, { kind: 'owner' }, scope('grant')).then(String))
    .rejects.toMatchObject({ code: 'forbidden' });
  await chat.json('project', { action: 'update', id: project.id, allowDelegation: true });
  await expect(delegate('escaped-project', { ...target, directory: '/project-other' })).rejects.toMatchObject({ code: 'forbidden' });
  await expect(delegate('wrong-project-node', { ...target, nodeId: 'other' })).rejects.toMatchObject({ code: 'forbidden' });
  const child = await delegate('allowed-project', target);
  expect(chat.store.get(child.id).workspace).toMatchObject({ projectId: project.id, path: '/project/src', hostId: 'target' });
  expect(chat.calls.findLast(call => call.target === 'agent.run')?.args).toMatchObject({ providerId: selected.id,
    delegationTarget: { root: '/project', path: '/project/src', locality: 'remote', providerRevision: selected.revision },
    providerOptions: { model: 'fixture/model' }, tools: [] });
  const atRoot = await delegate('node-project', { nodeId: target.nodeId });
  expect(chat.store.get(atRoot.id).workspace).toMatchObject({ projectId: project.id, path: '/project' });
  await chat.json('project', { action: 'update', id: project.id, allowDelegation: false });
  await expect(delegate('revoked-project', target)).rejects.toMatchObject({ code: 'forbidden' });
});

test('[CHAT-060] depth is durable and the first-level tool request drops chat.delegate', async () => {
  const { chat, delegate } = await setup(false, [{ moduleId: 'delegation-chat', tool: 'delegate' }, 'modules.list']);
  const child = await delegate('first', { tools: ['chat.delegate', `${chat.self.moduleId}.delegate`, 'modules.list'] });
  expect(chat.calls.findLast(item => item.target === 'agent.run')?.args.tools).toEqual(['modules.list']);
  expect(chat.store.get(child.id)).toMatchObject({ autoTools: false, settings: { tools: [] }, delegation: { depth: 1 } });
  await expect(delegate('second', {}, child.runId)).rejects.toMatchObject({ code: 'forbidden', message: expect.stringContaining('递归深度') });
});

test('[CHAT-061] concurrent reservations enforce active and total quotas even after deletion', async () => {
  const { chat, delegate } = await setup();
  const attempts = await Promise.allSettled(Array.from({ length: 5 }, (_, i) => delegate(`parallel-${i}`)));
  const accepted = attempts.flatMap(attempt => attempt.status === 'fulfilled' ? [attempt.value] : []);
  expect(accepted).toHaveLength(4);
  expect(attempts.find(attempt => attempt.status === 'rejected')).toMatchObject({ reason: { code: 'conflict', message: expect.stringContaining('同时运行 4') } });
  for (const child of accepted) {
    chat.runReads.set(child.runId!, runRead(child.runId!, 'finished', 'Done'));
    await chat.store.syncDelegation(child.id);
    await chat.json('delete', { id: child.id, confirmed: true });
  }
  await delegate('fifth');
  await delegate('sixth');
  await expect(delegate('seventh')).rejects.toMatchObject({ code: 'conflict', message: expect.stringContaining('最多可委派 6') });
  expect(chat.calls.filter(item => item.target === 'agent.run' && item.args.parentRunId)).toHaveLength(6);
});

test('[CHAT-062] parent stop recovers lost admission and an expired reservation stops after reopening SQLite', async () => {
  const { chat, parent, parentRunId, delegate } = await setup();
  const stopped: string[] = [];
  const store = chat.store;
  const baseCall = store.call;
  let receipt: { runId: string; contextId: string } | undefined;
  const call: Store['call'] = async (target, args, options) => {
    if (target === 'agent.run' && args.parentRunId === parentRunId) {
      receipt = await baseCall(target, args, options);
      throw Object.assign(Error('lost child receipt'), { code: 'unknown' });
    }
    if (target === 'agent.recover') return { state: 'current', ...receipt };
    if (target === 'agent.stop') {
      stopped.push(args.runId);
      chat.runReads.set(args.runId, runRead(args.runId, 'cancelled'));
      return { runId: args.runId, stopConfirmed: true };
    }
    return baseCall(target, args, options);
  };
  store.call = call;
  const queued = await delegate('cascade');
  expect(queued.status).toBe('queued');
  expect(queued.runId).toBeUndefined();
  await chat.json('execute', { id: parent.id, key: 'parent-stop', kind: 'stop', input: { runId: parentRunId } });
  expect(stopped).toEqual([parentRunId, receipt!.runId]);
  expect(chat.calls.filter(item => item.target === 'agent.run' && item.args.parentRunId === parentRunId)).toHaveLength(1);
  expect(await chat.json('delegate-status', { runId: receipt!.runId })).toMatchObject({ status: 'cancelled' });

  const next = await chat.send(await chat.create('another-parent'), 'another-turn', 'Run another task');
  const expired = await delegate('deadline', {}, next.active!.runId);
  const row = store.get(expired.id);
  row.delegation.deadlineAt = '2000-01-01T00:00:00.000Z';
  store.save(row);
  const reopened = new Store(store.data, store.content, call);
  reopened.version = store.version;
  try {
    await reopened.syncDelegation(expired.id);
    expect(stopped).toContain(expired.runId!);
    expect(await chat.json('delegate-status', { id: expired.id })).toMatchObject({ status: 'cancelled', error: '子代理已达到执行时限' });
  } finally { reopened.close(); }
});

test('[CHAT-062] confirmed terminal evidence releases a child after a lost stop response and cascades despite pending parent writes', async () => {
  const { chat, parent, parentRunId, delegate } = await setup();
  const child = await delegate('lost-stop');
  const base = chat.store.call;
  chat.store.call = async (target, args, options) => {
    if (target === 'agent.write') throw Object.assign(Error('lost write'), { code: 'unknown' });
    if (target === 'agent.stop') {
      chat.runReads.set(args.runId, runRead(args.runId, 'cancelled'));
      throw Object.assign(Error('lost stop'), { code: 'unknown' });
    }
    return base(target, args, options);
  };
  await chat.store.operate(parent.id, 'unknown-write', 'message', { runId: parentRunId, text: 'Supplement' });
  expect(chat.store.get(parent.id).operations.find((op: any) => op.key === 'unknown-write')?.status).toBe('unknown');
  await chat.store.operate(parent.id, 'stop-parent-with-pending', 'stop', { runId: parentRunId });
  expect(chat.store.get(child.id).active).toBeNull();
  expect(chat.store.get(child.id).operations.find((op: any) => op.kind === 'stop')).toMatchObject({ status: 'succeeded', output: { stopConfirmed: true } });
});

test('[CHAT-063] child is hidden from history and search, but readable and stoppable from the bound Web entry', async () => {
  const { chat, parent, delegate, scope } = await setup();
  const child = await delegate('hidden', { role: 'Unique child title' });
  expect(await chat.json<{ items: ConversationSummary[] }>('list')).toMatchObject({ items: [{ id: parent.id }] });
  expect(await chat.json('list', { query: 'Unique child title' })).toMatchObject({ items: [] });
  expect(await chat.json<Conversation>('read', { id: child.id, cached: true })).toMatchObject({ id: child.id, title: 'Unique child title' });
  await expect(chat.tool('delegate-status', { runId: child.runId }, { kind: 'owner' }, scope('lookup', 'unrelated'))).rejects.toMatchObject({ code: 'not_found' });
  stopReply(chat, child.runId!);
  expect(await chat.json('delegate-stop', { runId: child.runId }, { kind: 'module', module: 'web', moduleId: 'fixture-web', hash: 'web-hash' })).toMatchObject({ status: 'cancelled' });
});

test('[CHAT-069] an idle parent retains its background child status in the sidebar list', async () => {
  const { chat, parent, delegate } = await setup();
  const child = await delegate('background');
  const archived = chat.store.get(parent.id);
  archived.messages.push({ id: 'archived', role: 'assistant', text: 'Parent finished', run: { ...archived.active, ended: true, executionError: 'Parent error' } });
  archived.active = null;
  chat.store.save(archived);
  expect(await chat.json('list', { statuses: ['running'] })).toMatchObject({ items: [{ id: parent.id, runState: 'running' }] });
  const delegated = chat.store.get(child.id);
  delegated.active.interactions = [{ id: 'approval', status: 'pending' }];
  chat.store.save(delegated);
  expect(await chat.json('list', { statuses: ['waiting'] })).toMatchObject({ items: [{ id: parent.id, runState: 'waiting' }] });
  expect(await chat.json('read', { id: child.id, cached: true })).toMatchObject({ delegation: { parentConversationId: parent.id } });
  delegated.active = null;
  chat.store.save(delegated);
  expect(await chat.json('list', { statuses: ['error'] })).toMatchObject({ items: [{ id: parent.id, runState: 'error' }] });
});

test('[CHAT-064] waiting and status use the live child preview until the original Run archives its final reply', async () => {
  const { chat, parent, delegate } = await setup(true);
  const store = chat.store, call = store.call;
  const archive = spyOn(store, 'get');
  const runId = 'preview-run';
  const observed = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  let partial = true;
  store.call = async (target, args, options) => {
    if (target === 'agent.run') return { runId, contextId: 'child-context', status: 'running' };
    if (target !== 'agent.read' || args.runId !== runId) return call(target, args, options);
    if (partial) {
      partial = false;
      return { ...runRead(runId), transcript: [{ kind: 'text', partial: true, text: 'Working' }] };
    }
    observed.resolve();
    await finish.promise;
    return runRead(runId, 'finished', 'Final answer');
  };
  const waiting = delegate('preview', { wait: true });
  try {
    await observed.promise;
    const live = await chat.json<SubagentProjection>('delegate-status', { runId });
    expect(live).toMatchObject({ status: 'running', summary: 'Working' });
    expect(await chat.json('delegate-status', { id: live.id })).toEqual(live);
    const view = await chat.json<Conversation>('read', { id: parent.id, cached: true });
    expect(projection(view.active?.transcript)).toMatchObject({ subagent: live });
  } finally { finish.resolve(); }
  const completed = await waiting;
  expect(completed).toMatchObject({ status: 'completed', summary: 'Final answer', runId });
  expect(await chat.json('delegate-status', { id: completed.id })).toEqual(completed);
  expect(await delegate('preview')).toEqual(completed);
  expect(archive).not.toHaveBeenCalled();
});

test('[CHAT-064] approval releases bounded callback wait and reaches parent reads, timeline and sidebar', async () => {
  const { chat, parent, parentRunId, delegate, scope } = await setup(true);
  const launch = chat.holdNext('agent.run');
  const waiting = delegate('approval-call', { wait: true });
  await launch.started;
  const runId = 'approval-run';
  const text = '\0'.repeat(2000) + '界'.repeat(1000);
  const transcript = Array.from({ length: 40 }, (_, i) => ({ id: `${i}`, kind: 'result', tool: text, callId: text, text,
    subagent: { version: 1, id: 'nested', execution: 'provider' } }));
  const approval = { id: 'approval-1', status: 'pending', source: 'tool-confirmation', question: { title: 'test.apply', message: text, method: 'confirm' } };
  const read = chat.holdNext('agent.read');
  launch.release({ runId, contextId: 'approval-context', status: 'running' });
  const intercepted = await read.started;
  const childRead = { ...runRead(runId), transcript, interactions: [approval] };
  chat.runReads.set(runId, childRead as unknown as ReturnType<typeof runRead>);
  read.release(intercepted.args.runId === runId ? childRead : runRead(String(intercepted.args.runId)));
  const child = await waiting;
  expect(subagentProjectionSchema.parse(child)).toMatchObject({ status: 'waiting', pendingApproval: { id: 'approval-1', tool: 'test.apply' }, stepCount: 40 });
  expect(child.steps).toHaveLength(16);
  expect(child.steps!.every(step => !('subagent' in step) && step.text!.length <= 640)).toBe(true);
  const parentView = await chat.json<Conversation>('read', { id: parent.id, cached: true });
  expect(projection(parentView.active?.transcript)).toMatchObject({ subagent: child });
  const firstPage = chat.holdNext('agent.read');
  const firstReading = chat.json<{ items: TranscriptItem[] }>('transcript-page', { id: parent.id, runId: parentRunId });
  await firstPage.started;
  const earlier = Array.from({ length: 50 }, (_, i) => ({ id: `earlier-${i}`, kind: 'text', text: 'Earlier entry' }));
  firstPage.release({ transcriptPage: { items: earlier, nextCursor: 'next-page' } });
  expect((await firstReading).items).toEqual(earlier);
  const page = chat.holdNext('agent.read');
  const readingPage = chat.json<{ items: TranscriptItem[] }>('transcript-page', { id: parent.id, runId: parentRunId, cursor: 'next-page' });
  await page.started;
  page.release({ transcriptPage: { items: [{ kind: 'tool', callId: 'approval-call', tool: 'm_chat_delegate', args: '{}' }], nextCursor: null } });
  expect((await readingPage).items).toEqual([{ kind: 'tool', callId: 'approval-call', tool: 'm_chat_delegate', args: '{}', subagent: child }]);
  expect(await chat.json('list', { statuses: ['waiting'] })).toMatchObject({ items: [{ id: parent.id, runState: 'waiting' }] });
  expect(chat.calls.filter(call => typeof call.target !== 'string' && call.target.tool === 'publish' && (call.args.payload as { id?: string })?.id === parent.id).length).toBeGreaterThan(1);
  const deadlineAt = new Date(Date.now() + 2_300).toISOString();
  const detached = await chat.json<SubagentProjection>('delegate', { prompt: 'Continue in background', role: 'Research', wait: true, timeoutSeconds: 1800 },
    { kind: 'owner' }, { ...scope('separate-wait'), deadlineAt });
  expect(detached).toMatchObject({ runId: expect.any(String), status: 'running' });
  expect(chat.store.get(detached.id).delegation.stopReason).toBeUndefined();
});
