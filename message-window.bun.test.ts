import { expect, test } from 'bun:test';
import { boundedJson, windowView } from './engine/message-window';
import { historyFixture } from './test-support/history';
import { materializeWindow } from './view-types';

function messages(count: number) {
  return Array.from({ length: count }, (_, n) => ({ id: String(n + 1), role: 'user', text: `line ${n + 1}` }));
}

test('[CHAT-090] older and newer pages keep stable boundaries during appends', () => {
  using f = historyFixture();
  const c = f.store.work(f.id);
  c.messages.push(...messages(100));
  f.store.save(c);
  const tail = f.page();
  expect(tail.window?.first).toBe(51);
  c.messages.push({ id: 'new', role: 'user', text: 'appended' });
  f.store.save(c);
  expect(f.page({ beforeSeq: tail.window!.first }).messages.at(-1)?.seq).toBe(50);
  expect(f.page({ afterSeq: 50 }).messages).toEqual(tail.messages);
  expect(f.page({ afterSeq: 100 }).messages.map(row => row.id)).toEqual(['new']);
  expect(f.page({ beforeSeq: 1 }).messages).toEqual([]);
  expect(() => f.page({ beforeSeq: 3, afterSeq: 1 })).toThrow();
  expect(() => f.page({ limit: 101 })).toThrow();
});

test('[CHAT-090] changed old entries and new entries arrive once; stale or absent baseline is rejected', () => {
  using f = historyFixture();
  const c = f.store.work(f.id);
  c.messages.push(...messages(60));
  f.store.save(c);
  const tail = f.page(), known = tail.window!.versions.join(',');
  expect(f.page({ known }).messages).toEqual([]);
  c.messages[35].text = 'corrected';
  c.messages.push({ id: '61', role: 'user', text: 'new' });
  f.store.save(c);
  const patch = f.page({ known });
  expect(patch.messages.map(row => row.seq)).toEqual([36, 61]);
  expect(materializeWindow(undefined, patch)).toBeUndefined();
  expect(materializeWindow({ ...tail, id: 'other' }, patch)).toBeUndefined();
  const merged = materializeWindow(tail, patch);
  expect(merged).toEqual(f.page());
  expect(materializeWindow(merged, patch)).toEqual(merged);
  c.messages.push(...messages(120).slice(61));
  f.store.save(c);
  expect(materializeWindow(tail, f.page({ known }))).toEqual(f.page());
});

test('[CHAT-090] a decorated Run changes its display version independently of the archived message', () => {
  using f = historyFixture();
  const c = f.store.work(f.id);
  c.messages.push({ id: 'run', role: 'assistant', text: '', run: { runId: 'run' } });
  f.store.save(c);
  const read = (inputId: string, known?: string) => windowView(f.store.history.page(f.id, { known }),
    run => ({ ...run, transcript: [{ kind: 'user', inputDigest: 'digest', inputId }] }));
  const original = f.page();
  const decorated = read('a', original.window!.versions.join(','));
  expect(decorated.messages).toHaveLength(1);
  const known = decorated.window!.versions.join(',');
  expect(read('a', known).messages).toEqual([]);
  expect(read('b', known).messages[0].run?.transcript).toMatchObject([{ inputId: 'b' }]);
  expect(f.page()).toEqual(original);
});

test('[CHAT-090] oversize tool result stays readable without sending or deleting recovery data', () => {
  using f = historyFixture();
  const c = f.store.work(f.id);
  const text = 'a'.repeat(32767) + '😀' + '中'.repeat(40000);
  const recovery = [{ id: 'private-baseline' }];
  c.messages.push({ id: 'run', role: 'assistant', text: '', run: { runId: 'run', transcript: [{ kind: 'result', text }] } });
  c.context = { providerId: 'pi', transcript: recovery };
  f.store.save(c);
  const page = f.page();
  expect(page.messages[0].abbreviated).toBe(true);
  expect(boundedJson(page).length).toBeLessThan(4096);
  expect(boundedJson(page)).not.toContain('private-baseline');
  expect(f.store.work(f.id).context.transcript).toEqual(recovery);
  let body = '', offset: number | null = 0;
  while (offset !== null) {
    const part = f.store.history.detail(f.id, 1, offset);
    expect(part.text).not.toMatch(/[\uD800-\uDBFF]$/);
    body += part.text; offset = part.next;
  }
  expect(body).toBe(text);
});

test('[CHAT-090] byte limit shortens a page, preserves outstanding receipts and rejects oversize escaped frames', () => {
  using f = historyFixture();
  const c = f.store.work(f.id);
  c.messages.push(...messages(51).map(row => ({ ...row, text: '中'.repeat(30000) })));
  c.operations.push({ key: 'key', kind: 'message', input: { text: 'check' }, status: 'unknown' });
  f.store.save(c);
  const tail = f.page();
  expect(tail.messages.length).toBeLessThan(15);
  expect(tail.operations[0].input).toEqual({ text: 'check' });
  expect(f.page({ beforeSeq: tail.window!.first }).messages.at(-1)?.seq).toBe(tail.window!.first - 1);
  expect(() => boundedJson('"'.repeat(7_000_000))).toThrow(/响应过大/);
  expect(boundedJson('ok')).toBe('"ok"');
});
