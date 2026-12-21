import { test, expect } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from './engine/channels';
import { History } from './engine/history';
import { windowView, type WindowRequest } from './engine/message-window';
import { materializeWindow } from './view-types';

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'chat-sql-'));
  const open = () => new Store(dir, join(dir, 'files'), async () => { throw Error('unexpected dispatch'); });
  let store = open();
  const { id } = store.create('pi');
  return { id, get store() { return store; }, open,
    reopen() { store.close(); store = open(); },
    page(args: WindowRequest = {}) {
      const { conversation, page } = store.history.page(id, args);
      return windowView(conversation, args, undefined, page);
    },
    [Symbol.dispose]() { store.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test('[CHAT-091] indexed pages, single-row correction and persisted delta tokens over 10000 messages', () => {
  using f = fixture();
  const c = f.store.get(f.id);
  for (let i = 1; i <= 10000; i++) c.messages.push({ id: String(i), role: 'user', text: `item ${i}` });
  f.store.save(c);
  const tail = f.page();
  expect(tail.messages.map(m => m.seq)).toEqual(Array.from({ length: 50 }, (_, i) => 9951 + i));
  expect(f.page({ beforeSeq: 9951 }).messages.at(-1)?.seq).toBe(9950);
  expect(f.page({ afterSeq: 10000 }).messages).toEqual([]);
  const args = { known: tail.window!.versions.join(','), sinceGeneration: tail.generation };
  f.reopen();
  expect(f.page(args).messages).toEqual([]);
  const work = f.store.work(f.id, '9970');
  expect(work.messages).toHaveLength(1);
  work.messages[0].text = 'edited';
  work.messages.push({ id: 'next', role: 'user', text: 'append' });
  f.store.save(work);
  const patch = f.page(args);
  expect(patch.changedSeqs).toEqual([9970, 10001]);
  expect(patch.messages.map(m => m.text)).toEqual(['edited', 'append']);
  expect(materializeWindow(tail, patch)?.messages).toEqual(f.page().messages);
  expect(f.store.list()[0].messageCount).toBe(10001);
  expect(f.store.search({ query: 'EDITED' }).items).toHaveLength(1);
  const plan = f.store.db.query('EXPLAIN QUERY PLAN SELECT preview FROM messages WHERE cid=? AND seq<? ORDER BY seq DESC LIMIT 50').all(f.id, 500);
  expect(JSON.stringify(plan)).toContain('SEARCH messages USING INDEX');
  expect(JSON.stringify(plan)).not.toContain('TEMP B-TREE');
});

test('[CHAT-091] draft and sidebar are isolated from archive and checkpoint writes; checkpoint resumes after restart', () => {
  using f = fixture();
  const c = f.store.get(f.id);
  const output = '工具😀'.repeat(50000);
  const transcript = [{ kind: 'result', text: output }];
  c.active = { key: 'sending', runId: 'live', transcript, baseline: transcript, rawTail: transcript, cursor: 'resume', events: [] };
  c.context = { contextId: 'ctx', transcript };
  c.messages.push({ id: 'r', role: 'assistant', text: '', run: { runId: 'r', transcript, baseline: transcript, rawTail: transcript } });
  f.store.save(c);
  f.reopen();
  expect(f.store.get(f.id).active).toEqual(c.active);
  expect(f.store.history.header(f.id)!.value.length).toBeLessThan(2048);
  expect(f.page().messages[0].abbreviated).toBe(true);
  const db = f.store.db;
  for (const table of ['messages','runs','run_items','checkpoint_parts','checkpoints','bodies']) {
    for (const op of ['INSERT','UPDATE','DELETE']) db.exec(`CREATE TEMP TRIGGER guard_${table}_${op} BEFORE ${op} ON ${table} BEGIN SELECT RAISE(ABORT,'rewrote history'); END`);
  }
  f.store.draft(f.id, { draft: 'new draft' }, c.revision);
  expect(f.store.list()[0].messageCount).toBe(1);
  expect(f.page().draft).toBe('new draft');
  expect(f.store.get(f.id).messages[0].run.transcript).toEqual(transcript);
  let offset: number | null = 0, text = '';
  while (offset !== null) {
    const part = f.store.history.detail(f.id, 1, offset);
    expect(part.text.length).toBeLessThanOrEqual(32768);
    text += part.text;
    offset = part.next;
  }
  expect(text).toBe(output);
  expect(() => f.store.history.detail(f.id, 1, 123)).toThrow();
});

test('[CHAT-091] failed transaction publishes nothing; stale writers cannot overwrite newer receipts', () => {
  using f = fixture();
  const other = f.open();
  try {
    const stale = other.work(f.id);
    const c = f.store.work(f.id);
    c.messages.push({ id: 'one', role: 'user', text: 'saved' });
    c.operations.push({ key: 'one', kind: 'send', status: 'prepared', input: { text: 'saved' } });
    f.store.db.exec("CREATE TEMP TRIGGER fail_write BEFORE INSERT ON operations BEGIN SELECT RAISE(ABORT,'interrupted'); END");
    expect(() => f.store.save(c)).toThrow(/interrupted/);
    expect(other.get(f.id).messages).toEqual([]);
    expect(other.get(f.id).operations).toEqual([]);
    f.store.db.exec('DROP TRIGGER fail_write');
    f.store.save(c);
    stale.title = 'lost update';
    expect(() => other.save(stale)).toThrow(/会话已变化/);
    expect(other.get(f.id).operations[0].key).toBe('one');
    expect(other.get(f.id).messages).toHaveLength(1);
    expect(other.db.query('PRAGMA foreign_key_check').all()).toEqual([]);
  } finally { other.close(); }
});

test('[CHAT-091] local transcript pages are isolated by conversation, report oversized items and expire after changes', () => {
  using f = fixture();
  const { store, id } = f;
  const c = store.work(id);
  const transcript = Array.from({ length: 60 }, (_, i) => ({ kind: 'text', text: String(i) }));
  transcript[15].text = '中文🙂'.repeat(40000);
  c.messages.push({ id: 'm', role: 'assistant', text: '全文'.repeat(4000), run: { runId: 'r', transcript } });
  store.save(c);
  const page = store.history.transcript(id, 'r');
  expect(page.items).toHaveLength(49);
  expect(page.gaps).toEqual(['oversized:15']);
  expect(JSON.parse(Buffer.from(store.history.transcript(id, 'r', page.textCursor).fragment!, 'base64').toString())).toBe('全文'.repeat(4000));
  const cursor = page.itemPrefix + '15:0';
  const first = store.history.transcript(id, 'r', cursor);
  expect(first.nextCursor).toBeTruthy();
  const last = store.history.transcript(id, 'r', first.nextCursor!);
  expect(last.nextCursor).toBeNull();
  expect(JSON.parse(Buffer.concat([first, last].map(p => Buffer.from(p.fragment!, 'base64'))).toString())).toEqual(transcript[15]);
  expect(store.history.transcript(id, 'r', page.nextCursor!).items).toEqual(transcript.slice(50));
  expect(store.history.transcript(store.create().id, 'r')).toEqual({ status: 'unsupported' });
  const edit = store.work(id, 'm');
  edit.messages[0].text = 'correction';
  store.save(edit);
  expect(store.history.transcript(id, 'r', page.nextCursor!)).toEqual({ status: 'expired' });
  expect(store.history.transcript(id, 'r', cursor)).toEqual({ status: 'expired' });
});

test('[CHAT-091] expired cursor resets even with matching versions; delete cascades only its own records', () => {
  using f = fixture();
  const { store, id } = f;
  const other = store.create();
  const c = store.work(id);
  c.messages.push({ id: 'm', role: 'user', text: 'initial' });
  store.save(c);
  const prior = f.page();
  let revision = c.revision;
  for (let i = 0; i < 513; i++) store.draft(id, { draft: 'd' + i }, revision++);
  const reset = f.page({ sinceGeneration: prior.generation, known: prior.window!.versions.join(',') });
  expect(reset.reset).toBe(true);
  expect(reset.messages).toEqual(prior.messages);
  expect(store.db.query('SELECT count(*) AS n FROM changes').get()).toEqual({ n: 0 });
  store.delete(id, true);
  expect(store.db.query('SELECT count(*) AS n FROM run_items').get()).toEqual({ n: 0 });
  expect(store.get(other.id).id).toBe(other.id);
});

test('[CHAT-091] old database is refused without any conversion or schema change', () => {
  using db = new Database(':memory:');
  db.exec("CREATE TABLE conversations(id TEXT PRIMARY KEY,value TEXT); INSERT INTO conversations VALUES('legacy','original')");
  expect(() => new History(db)).toThrow(/v2/);
  expect(db.query('SELECT * FROM conversations').all()).toEqual([{ id: 'legacy', value: 'original' }]);
  expect(db.query('PRAGMA user_version').get()).toEqual({ user_version: 0 });
});
