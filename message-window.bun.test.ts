import { expect, test } from 'bun:test';
import { boundedJson, detail, windowView } from './engine/message-window';
import { materializeWindow, type Conversation } from './view-types';

function fixture(count: number) {
  return { id: 'old', operations: [], active: null, messages: Array.from({ length: count }, (_, n) => ({
    id: String(n + 1), role: 'user', text: `line ${n + 1}`,
  })) } as unknown as Conversation;
}

test('[CHAT-090] older and newer pages keep stable boundaries during appends', () => {
  const c = fixture(10000);
  const tail = windowView(c);
  expect(tail.window?.first).toBe(9951);
  c.messages.push({ id: 'new', role: 'user', text: 'appended' });
  const prev = windowView(c, { beforeSeq: tail.window!.first });
  expect(prev.messages.at(-1)?.seq).toBe(9950);
  expect(windowView(c, { afterSeq: 9950 }).messages).toEqual(tail.messages);
  expect(windowView(c, { afterSeq: 10000 }).messages.map(row => row.id)).toEqual(['new']);
  expect(windowView(c, { beforeSeq: 1 }).messages).toEqual([]);
  expect(() => windowView(c, { beforeSeq: 3, afterSeq: 1 })).toThrow();
  expect(() => windowView(c, { limit: 101 })).toThrow();
});

test('[CHAT-090] changed old entries and new entries arrive once; stale or absent baseline is rejected', () => {
  const c = fixture(60), tail = windowView(c);
  const known = tail.window!.versions.join(',');
  expect(windowView(c, { known }).messages).toEqual([]);
  c.messages[35] = { ...c.messages[35], text: 'corrected' };
  c.messages.push({ id: '61', role: 'user', text: 'new' });
  const patch = windowView(c, { known });
  expect(patch.messages.map(row => row.seq)).toEqual([36, 61]);
  expect(materializeWindow(undefined, patch)).toBeUndefined();
  expect(materializeWindow({ ...tail, id: 'other' }, patch)).toBeUndefined();
  const merged = materializeWindow(tail, patch);
  expect(merged).toEqual(windowView(c));
  expect(materializeWindow(merged, patch)).toEqual(merged);
  expect(materializeWindow(tail, windowView(fixture(5000), { known }))).toEqual(windowView(fixture(5000)));
});

test('[CHAT-090] oversize tool result stays readable without sending or deleting recovery data', () => {
  const c = fixture(1);
  const text = 'a'.repeat(32767) + '😀' + '中'.repeat(40000);
  const recovery = 'hidden'.repeat(2_000_000);
  const run = { runId: 'run', baseline: recovery, rawTail: recovery, transcript: [{ kind: 'result' as const, text }] };
  c.messages[0] = { id: 'run', role: 'assistant', text: '', run };
  c.context = Object.assign({ providerId: 'pi' }, { transcript: recovery });
  const page = windowView(c);
  expect(page.messages[0].abbreviated).toBe(true);
  expect(boundedJson(page).length).toBeLessThan(4096);
  expect(c.messages[0].run).toBe(run);
  let body = '', offset: number | null = 0;
  while (offset !== null) {
    const part = detail(c, 1, offset);
    expect(part.text).not.toMatch(/[\uD800-\uDBFF]$/);
    body += part.text; offset = part.next;
  }
  expect(body).toBe(text);
});

test('[CHAT-090] byte limit shortens a page, preserves outstanding receipts and rejects oversize escaped frames', () => {
  const c = fixture(51);
  for (const row of c.messages) row.text = '中'.repeat(30000);
  c.operations.push({ key: 'key', kind: 'message', input: { text: 'check' }, status: 'unknown' });
  const tail = windowView(c);
  expect(tail.messages.length).toBeLessThan(15);
  expect(tail.operations[0].input).toEqual({ text: 'check' });
  expect(windowView(c, { beforeSeq: tail.window!.first }).messages.at(-1)?.seq).toBe(tail.window!.first - 1);
  expect(() => boundedJson('"'.repeat(7_000_000))).toThrow(/响应过大/);
  expect(boundedJson('ok')).toBe('"ok"');
});
