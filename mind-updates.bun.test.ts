import { expect, test } from 'bun:test';
import { createMindUpdatesReader } from './mind-updates';

const source = { epoch: 'current-chat-epoch', scopeRevision: 7 };
const update = { id: 'goal', revision: 2, status: 'waiting', goal: '交付应用中心', waitReason: '需要补齐公开材料接口', nextStep: '任务负责人继续处理', artifactRefs: [], updatedAt: '2026-11-14T07:00:00Z' };
const reply = { json: JSON.stringify({ items: [update] }) };

test('[CHAT-046] concurrent reads share a routed request and accept a response after 500 ms', async () => {
  const calls: unknown[] = [];
  const read = createMindUpdatesReader(async (target, args, options) => {
    calls.push({ target, args, options });
    await Bun.sleep(550);
    return reply;
  });
  expect(await read(undefined, 'original-chat', source)).toEqual([]);
  const reads = await Promise.all([read('actual-mind', 'original-chat', source), read('actual-mind', 'original-chat', source)]);
  expect(reads).toEqual([[update], [update]]);
  expect(calls).toEqual([{ target: { moduleId: 'actual-mind', tool: 'updates' }, args: { conversationId: 'original-chat', ...source }, options: { timeoutMs: 1500 } }]);
});

test('[CHAT-046] a timed out optional status backs off only for the same conversation and scope', async () => {
  let calls = 0;
  const slow = Promise.withResolvers<unknown>();
  const read = createMindUpdatesReader(async () => ++calls === 1 ? slow.promise : reply);
  const pending = read('mind', 'chat', source);
  expect(await pending).toEqual([]);
  slow.resolve(reply);
  expect(await read('mind', 'chat', source)).toEqual([]);
  expect(calls).toBe(1);
  expect(await read('mind', 'other-chat', source)).toEqual([update]);
  expect(await read('mind', 'chat', { ...source, scopeRevision: 8 })).toEqual([update]);
  expect(calls).toBe(3);
});

test('[CHAT-046] malformed optional status never breaks the conversation', async () => {
  for (const value of [null, { json: 'invalid' }, { json: '{"items":[{"goal":42}]}' }]) {
    const read = createMindUpdatesReader(async () => value);
    expect(await read('mind', 'chat', source)).toEqual([]);
  }
});
