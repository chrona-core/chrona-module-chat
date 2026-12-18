import { afterEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { join } from 'node:path';
import { observationChat, runRead } from './test-support/observation-chat';
import type { Conversation, ConversationSummary } from './view-types';

type Chat = Awaited<ReturnType<typeof observationChat>>;
type Page = { items: (ConversationSummary & { lastCompletedReplyAt: string | null })[]; nextCursor: string | null };
const fixtures: Chat[] = [];
const web = { kind: 'module', module: 'web', moduleId: 'fixture-web', hash: 'web-hash' } as const;
const owner = { kind: 'owner' } as const;
const t1 = '2026-01-01T09:00:00.000Z';
const t2 = '2026-01-02T09:00:00.000Z';
const t3 = '2026-01-03T09:00:00.000Z';
const list = (chat: Chat, args?: Record<string, unknown>) => chat.json<Page>('list', args);
const read = (chat: Chat, id: string, cached = true) => chat.json<Conversation>('read', { id, cached, observe: true });
const mark = (chat: Chat, id: string, replyId: string) => chat.json('mark-read', { id, replyId }, web);
const reply = (id: string, text: string, at = t1): Conversation['messages'][number] => ({ id, role: 'assistant', text, at });

test('[CHAT-082] attention includes each waiting, paused or uncertain conversation once and supports search', async () => {
  const chat = await fixture();
  const rows = await Promise.all(['paused', 'unknown', 'both', 'error'].map(key => chat.create(key)));
  for (const [index, row] of rows.entries()) changeStored(chat, row.id, value => {
    value.title = 'Inbox ' + index;
    if (index === 0 || index === 2) value.queue = { paused: true, binding: 'b', version: 2, items: [{ id: 'q', runId: 'r', text: 'secret draft' }] };
    if (index === 1 || index === 2) value.operations.push({ key: 'old', status: 'version-blocked', kind: 'send' });
    if (index === 3) value.messages = [{ ...reply('r', ''), run: { executionError: 'failed' } }];
  });
  const pending = await list(chat, { attention: true, archived: false });
  expect(pending.items.map(row => row.id).sort()).toEqual(rows.slice(0, 3).map(row => row.id).sort());
  expect(JSON.stringify(pending)).not.toContain('secret draft');
  expect((await list(chat, { attention: true, query: 'Inbox 2' })).items).toMatchObject([{ needsCheck: true, queuePaused: true }]);
  const first = await list(chat, { attention: true, limit: 1 });
  await expect(list(chat, { cursor: first.nextCursor })).rejects.toThrow();
});

test('[CHAT-089] completion is opt-in, failure notifies once, no private text leaves Chat', async () => {
  const chat = await fixture();
  const notices = () => chat.calls.filter(call => typeof call.target !== 'string' && call.target.tool === 'send');
  const c = await chat.create('notice');
  const done = await finish(chat, await chat.send(c, 'one', 'private message'), 'finished', 'private answer');
  expect(notices()).toHaveLength(0);
  const updated = await chat.json<Conversation>('edit', { id: done.id, patch: JSON.stringify({ notifyCompletion: true }) }, web);
  const again = await finish(chat, await chat.send(updated, 'two', 'private question'), 'finished', 'private result');
  expect(notices()).toHaveLength(1);
  await finish(chat, await chat.send(again, 'three', 'private prompt'), 'failed');
  await read(chat, c.id, false);
  expect(notices().map(call => call.args.title)).toEqual(['对话执行已完成', '对话执行未完成']);
  expect(JSON.stringify(notices())).not.toContain('private');
});

test('[CHAT-089] failed verification cannot reopen a cached question', async () => {
  const chat = await fixture();
  const c = await chat.send(await chat.create('question'), 'question-run', 'run');
  const runId = c.active!.runId!;
  changeStored(chat, c.id, row => {
    row.active!.interactions = [{ id: 'q', status: 'pending', question: { method: 'input', title: '', message: '', options: [] } }];
  });
  const args = { runId, questionId: 'q' };
  chat.runReads.set(runId, Error('offline'));
  await expect(chat.tool('locate-question', args, web)).rejects.toMatchObject({ code: 'unavailable' });
  await expect(chat.tool('locate-question', args, { ...web, moduleId: 'other' })).rejects.toMatchObject({ code: 'forbidden' });
  chat.runReads.set(runId, runRead(runId));
  expect(await chat.json('locate-question', args, web)).toEqual({});
});

test('[CHAT-089] a read failure pauses a queued turn and alerts once without leaking the error', async () => {
  const chat = await fixture();
  const c = await chat.send(await chat.create('offline'), 'start', 'run');
  const runId = c.active!.runId!;
  changeStored(chat, c.id, row => {
    row.queue = { paused: false, binding: 'b', version: 1, items: [{ id: 'q', runId, text: 'private draft' }] };
  });
  chat.runReads.set(runId, Error('private failure'));
  expect((await read(chat, c.id, false)).queue?.paused).toBe(true);
  await read(chat, c.id, false);
  const alerts = chat.calls.filter(call => typeof call.target !== 'string' && call.target.tool === 'send');
  expect(alerts.map(call => call.args.title)).toEqual(['对话队列异常暂停']);
  expect(JSON.stringify(alerts)).not.toContain('private');
});

test('[CHAT-026] confirmed owner cancellation is not a failed conversation', async () => {
  const chat = await fixture();
  const { id } = await chat.create('stopped');
  for (const stopConfirmed of [true, false]) {
    changeStored(chat, id, row => { row.messages = [{ ...reply('r', ''), run: {
      observedStatus: 'cancelled', stopConfirmed, executionError: 'Cancelled by owner',
    } }]; });
    expect((await list(chat)).items[0]?.runState).toBe(stopConfirmed ? undefined : 'error');
  }
});

async function fixture(directory?: string) {
  const chat = await observationChat('conversation-list-fixture', directory);
  fixtures.push(chat);
  return chat;
}
afterEach(() => { for (const chat of fixtures.reverse().splice(0)) chat.close(); });

function changeStored(chat: Chat, id: string, change: (row: Conversation & { readReplyId?: string | null }) => void) {
  using db = new Database(join(chat.directory, 'data/chat.sqlite'));
  const { value } = db.query<{ value: string }, [string]>('SELECT value FROM conversations WHERE id=?').get(id)!;
  const row = JSON.parse(value);
  change(row);
  db.run('UPDATE conversations SET value=? WHERE id=?', [JSON.stringify(row), id]);
}

async function finish(chat: Chat, conversation: Conversation, status: string, text?: string) {
  const runId = conversation.active!.runId!;
  chat.runReads.set(runId, runRead(runId, status, text));
  return read(chat, conversation.id, false);
}

test('[CHAT-057] list combines keyword, status, unread, archive, project, provider and inclusive time bounds', async () => {
  const chat = await fixture();
  const records = ['match', 'title', 'user', 'archived', 'other-project', 'other-provider', 'read', 'old-reply', 'old-update', 'drafts', 'error', 'running', 'waiting'];
  const ids = new Map<string, string>();
  for (const name of records) {
    const { id } = await chat.create(name);
    ids.set(name, id);
    changeStored(chat, id, row => {
      row.title = name === 'title' ? 'Release 数据库' : name;
      row.updatedAt = name === 'old-update' ? t1 : t3;
      row.archived = name === 'archived';
      row.workspace = { locality: 'local', hostId: 'local', hostName: 'Local', path: '/workspace', projectId: name === 'other-project' ? 'other' : 'project' };
      row.settings.providerId = name === 'other-provider' ? 'other' : 'pi';
      if (name === 'drafts') {
        row.draft = 'draft-only release 数据库';
        row.active = { transcript: [{ kind: 'text', text: 'partial-only release 数据库' }], liveReply: 'live-only' };
        row.messages = [{ ...reply('tool-only', ''), run: { transcript: [
          { kind: 'tool', args: 'args-only release 数据库' }, { kind: 'result', text: 'result-only release 数据库' },
        ] } }];
        return;
      }
      row.messages = [{ ...reply('reply', '', name === 'old-reply' ? t1 : t2), run: { transcript: [
        { kind: 'text', messageId: 'first', text: name === 'title' || name === 'user' ? 'Reply' : 'ReLEA' },
        { kind: 'text', messageId: 'first', text: name === 'title' || name === 'user' ? '' : 'SE 项目数据库迁移' },
      ], ...(name === 'error' ? { executionError: 'failed' } : {}) } }];
      if (name === 'user') row.messages.unshift({ id: 'user', role: 'user', text: 'Release 数据库', at: t1 });
      if (name === 'read') row.readReplyId = 'reply';
      if (name === 'running') row.active = { runId: 'running' };
      if (name === 'waiting') row.active = { interactions: [{ id: 'decision', status: 'pending', question: { title: '', message: '', method: '', options: [] } }] };
    });
  }
  const args = { query: '  数据库 ', statuses: ['idle', 'error'], unread: true, archived: false, projectId: 'project', providerId: 'pi',
    updatedFrom: '2026-01-03T10:00:00+01:00', updatedTo: t3, completedFrom: t2, completedTo: t2 };
  const before = chat.calls.length;
  const page = await list(chat, args);
  expect(page.items.map(row => row.id)).toEqual(['match', 'title', 'user', 'error'].map(name => ids.get(name)!).sort());
  expect(page.items.every(row => row.unread && row.lastCompletedReplyAt === t2)).toBe(true);
  expect(page.nextCursor).toBeNull();
  const { items: running } = await list(chat, { query: 'RELEASE', statuses: ['waiting', 'running'] });
  expect(running.map(row => row.id)).toEqual(['running', 'waiting'].map(name => ids.get(name)!).sort());
  for (const word of ['draft-only', 'partial-only', 'live-only', 'args-only', 'result-only']) {
    expect(await list(chat, { query: word })).toEqual({ items: [], nextCursor: null });
  }
  expect(await list(chat, { unread: false, query: 'release' })).toMatchObject({ items: [{ id: ids.get('read'), unread: false }] });
  expect(chat.calls).toHaveLength(before);
});

test('[CHAT-057] explicit pages use time and ID positions while the legacy list retains its pinned envelope', async () => {
  const chat = await fixture();
  for (let i = 0; i < 28; i++) {
    const { id } = await chat.create(`page-${i}`);
    changeStored(chat, id, row => {
      row.pinned = i === 0;
      row.updatedAt = i < 26 ? t1 : t3;
      row.messages = i === 25 ? [] : [reply('reply', 'same query', i < 26 ? t2 : t1)];
    });
  }
  const legacy = await list(chat);
  expect(Object.keys(legacy)).toEqual(['items']);
  expect(legacy.items).toHaveLength(28);
  expect(legacy.items[0]).toMatchObject({ pinned: true, updatedAt: t1 });
  expect(legacy.items[0]).not.toHaveProperty('lastCompletedReplyAt');
  expect(legacy.items[0]).not.toHaveProperty('readReplyId');
  expect((await list(chat, { archived: false })).items).toHaveLength(25);
  for (const sortBy of ['updatedAt', 'lastCompletedReplyAt'] as const) for (const direction of ['asc', 'desc'] as const) {
    const args = { sortBy, direction };
    const all = (await list(chat, { ...args, limit: 100 })).items;
    const expected = [...all].sort((a, b) => {
      const at = a[sortBy], bt = b[sortBy];
      if (at === bt) return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
      if (!at) return 1;
      if (!bt) return -1;
      return direction === 'asc' ? at.localeCompare(bt) : bt.localeCompare(at);
    });
    expect(all.map(row => row.id)).toEqual(expected.map(row => row.id));
    const first = await list(chat, { ...args, limit: 7 });
    expect(first.nextCursor).not.toBeNull();
    expect(await list(chat, { ...args, limit: 7 })).toEqual(first);
    const next = await list(chat, { ...args, limit: 3, cursor: first.nextCursor });
    expect([...first.items, ...next.items]).toEqual(expected.slice(0, 10));
    const rest = await list(chat, { ...args, limit: 100, cursor: next.nextCursor });
    expect(rest).toEqual({ items: expected.slice(10), nextCursor: null });
    await expect(list(chat, { ...args, archived: false, cursor: first.nextCursor })).rejects.toMatchObject({ code: 'invalid' });
  }
  for (const args of [{ statuses: [] }, { statuses: ['idle', 'idle'] }, { statuses: ['done'] }, { limit: 101 }, { limit: 1.5 },
    { sortBy: 'title' }, { direction: 'DESC' }, { unread: 'true' }, { query: ' ' }, { typo: false }, { cursor: 'invalid!' },
    { updatedFrom: '2026-01-01' }, { updatedFrom: '2026-02-31T09:00:00Z' }, { updatedFrom: t3, updatedTo: t1 },
    { completedFrom: t2, completedTo: t1 }, { completedFrom: '2026-01-01T09:00:00' }]) {
    await expect(list(chat, args)).rejects.toMatchObject({ code: 'invalid' });
  }
});

test('[CHAT-058] reading legacy history does not mark the first newly archived output read', async () => {
  const chat = await fixture();
  const c = await chat.send(await chat.create('legacy'), 'legacy-active', 'continue the history');
  const legacy = reply('legacy-reply', 'historical answer');
  changeStored(chat, c.id, row => {
    delete row.readReplyId;
    row.messages.unshift(legacy);
  });
  const oldState = { unread: false, latestCompletedReply: { id: legacy.id, at: t1 } };
  expect(await read(chat, c.id)).toMatchObject(oldState);
  expect(await list(chat, { unread: true })).toEqual({ items: [], nextCursor: null });
  const runId = c.active!.runId!;
  const held = chat.holdNext('agent.read');
  const rendering = read(chat, c.id, false);
  await held.started;
  held.release({ ...runRead(runId), transcript: [{ id: 'partial', kind: 'text', text: 'live partial', partial: true }] });
  expect(await rendering).toMatchObject({ ...oldState, active: { liveReply: 'live partial' } });
  await expect(mark(chat, c.id, runId)).rejects.toMatchObject({ code: 'not_found' });
  await Bun.sleep(5);
  const published = chat.holdNext('fixture-web.publish');
  const completed = await finish(chat, c, 'succeeded', 'first new archived reply');
  expect((await published.started).args).toEqual({ topic: 'conversation.updated', payload: { id: c.id, list: true }, invalidate: ['runs', 'today', 'recent-chat'] });
  published.release({ subscribers: 0 });
  expect(completed).toMatchObject({ active: null, unread: true, latestCompletedReply: { id: runId, at: expect.any(String) } });
  expect(await read(chat, c.id, false)).toMatchObject({ unread: true });
  expect(await list(chat)).toMatchObject({ items: [{ id: c.id, unread: true }] });
  expect(await chat.json('request-status', { requestId: 'legacy-active' })).toMatchObject({ replyGenerated: true });
  expect(await chat.json('delivery', { id: c.id })).toMatchObject({ id: c.id });
  await expect(chat.tool('mark-read', { id: c.id, replyId: runId }, owner, { executionRunId: 'agent-run' })).rejects.toMatchObject({ code: 'forbidden' });
  await expect(chat.tool('mark-read', { id: c.id, replyId: runId }, chat.mind)).rejects.toMatchObject({ code: 'forbidden' });
  expect(await read(chat, c.id)).toMatchObject({ unread: true });
});

test('[CHAT-058] the exact read watermark survives reload, interleaved reconciliation and out-of-order tabs', async () => {
  let chat = await fixture();
  const c = await chat.create('conversation');
  const unrelated = await chat.create('unrelated');
  const first = await chat.send(c, 'first', 'first');
  const firstDone = await finish(chat, first, 'succeeded', 'first reply');
  const firstId = firstDone.latestCompletedReply!.id;
  const second = await chat.send(firstDone, 'second', 'second');
  const secondId = second.active!.runId!;
  const delayed = chat.holdNext('agent.read');
  const reconciling = read(chat, c.id, false);
  await delayed.started;
  const beforeAck = await list(chat);
  expect(await mark(chat, c.id, firstId)).toEqual({ id: c.id, changed: true, unread: false });
  const afterAck = await list(chat);
  expect(afterAck.items.map(row => [row.id, row.updatedAt])).toEqual(beforeAck.items.map(row => [row.id, row.updatedAt]));
  expect(afterAck.items.find(row => row.id === c.id)).not.toHaveProperty('unread');
  delayed.release(runRead(secondId, 'succeeded', 'second reply'));
  expect(await reconciling).toMatchObject({ unread: true, latestCompletedReply: { id: secondId } });
  expect(await mark(chat, c.id, firstId)).toEqual({ id: c.id, changed: false, unread: true });
  await expect(mark(chat, unrelated.id, secondId)).rejects.toMatchObject({ code: 'not_found' });
  const { directory } = chat;
  chat.stop();
  chat = await fixture(directory);
  expect(await read(chat, c.id)).toMatchObject({ unread: true, latestCompletedReply: { id: secondId } });
  expect(await chat.json('mark-read', { id: c.id, replyId: secondId }, owner)).toEqual({ id: c.id, changed: true, unread: false });
  expect(await mark(chat, c.id, firstId)).toEqual({ id: c.id, changed: false, unread: false });
  expect(await mark(chat, c.id, secondId)).toEqual({ id: c.id, changed: false, unread: false });
  chat.stop();
  chat = await fixture(directory);
  expect(await list(chat, { unread: true })).toEqual({ items: [], nextCursor: null });
  expect(await read(chat, c.id)).toMatchObject({ unread: false, latestCompletedReply: { id: secondId } });
});

test('[CHAT-058] a tool-only or empty failed run keeps the previous output, while a failed run with archived text counts', async () => {
  const chat = await fixture();
  const c = await chat.create('no-output');
  const failed = await chat.send(c, 'failed-empty', 'fail without text');
  const failedId = failed.active!.runId!;
  const failedDone = await finish(chat, failed, 'failed', ' \n ');
  expect(failedDone).toMatchObject({ unread: false, latestCompletedReply: null });
  await expect(mark(chat, c.id, failedId)).rejects.toMatchObject({ code: 'not_found' });
  const toolOnly = await chat.send(failedDone, 'tool-only', 'tool only');
  const toolRunId = toolOnly.active!.runId!;
  const held = chat.holdNext('agent.read');
  const settling = read(chat, c.id, false);
  await held.started;
  held.release({ ...runRead(toolRunId, 'succeeded'), transcript: [
    { id: 'call', kind: 'tool', tool: 'read' }, { id: 'result', kind: 'result', text: 'tool output' },
  ] });
  const toolDone = await settling;
  expect(toolDone).toMatchObject({ active: null, unread: false, latestCompletedReply: null });
  const failedWithText = await chat.send(toolDone, 'failed-text', 'fail after visible output');
  const withTextId = failedWithText.active!.runId!;
  const archived = await finish(chat, failedWithText, 'failed', 'Visible text before failure');
  expect(archived).toMatchObject({ unread: true, latestCompletedReply: { id: withTextId } });
  expect((await list(chat, { statuses: ['error'], query: 'before failure' })).items).toMatchObject([{ id: c.id, unread: true }]);
  await mark(chat, c.id, withTextId);
  const empty = await chat.send(archived, 'empty', 'return no text');
  expect(await finish(chat, empty, 'succeeded')).toMatchObject({ unread: false, latestCompletedReply: { id: withTextId } });

  const qq = { kind: 'module', module: 'qq', moduleId: 'fixture-qq', hash: 'fixture-qq-version' } as const;
  const channel = await chat.json<{ id: string }>('channel-open', { requestKey: 'notice' }, qq);
  const notice = await chat.json<{ id: string }>('channel-record-notice', { id: channel.id, requestId: 'notification', text: 'searchable notification' }, qq);
  expect(await read(chat, channel.id)).toMatchObject({ unread: false, latestCompletedReply: null });
  expect((await list(chat, { query: 'notification' })).items).toMatchObject([{ id: channel.id, unread: false }]);
  await expect(mark(chat, channel.id, notice.id)).rejects.toMatchObject({ code: 'not_found' });
});
