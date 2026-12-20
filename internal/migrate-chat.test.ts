import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { copyFileSync, mkdirSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConversationStore } from '../engine/store';
import { migrate } from './migrate-chat';

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'chat-convert-'));
  const input = join(dir, 'old.sqlite'), output = join(dir, 'chat.sqlite');
  const db = new Database(input);
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;
    CREATE TABLE conversations(id TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE projects(id TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE create_requests(request_key TEXT PRIMARY KEY, empty_tools INTEGER NOT NULL, conversation_id TEXT NOT NULL);
    CREATE TABLE worktree_requests(request_key TEXT PRIMARY KEY, intent TEXT NOT NULL);
    CREATE TABLE observation_meta(id INTEGER PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE observation_scopes(id TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE observation_objects(kind TEXT, id TEXT, conversation_id TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(kind,id));
    CREATE TABLE observation_events(seq INTEGER PRIMARY KEY AUTOINCREMENT, conversation_id TEXT, value TEXT NOT NULL, at TEXT NOT NULL);
    CREATE TABLE observation_withdrawals(kind TEXT, id TEXT, PRIMARY KEY(kind,id));
    INSERT INTO observation_meta VALUES(1,'{"epoch":"old","revision":42,"enabled":false}');`);
  return { dir, input, output, db,
    add(id: string, fields = {}) {
      const c = { id, title: 'test', updatedAt: '2025-01-01', pinned: true, archived: false, draft: 'draft', revision: 9,
        settings: { providerId: 'pi', tools: [], model: '', thinking: '' }, attachments: [], context: null, active: null,
        messages: [{ id: 'reply', role: 'assistant', text: 'done' }], operations: [], deliveries: [], ...fields };
      db.run('INSERT INTO conversations VALUES(?,?)', [id, JSON.stringify(c)]);
      return c;
    },
    cli() { return Bun.spawnSync([process.execPath, join(import.meta.dir, 'migrate-chat.ts'), input, output]); },
    open() { return new ConversationStore(dir, join(dir, 'content'), async () => { throw Error('offline'); }); },
    [Symbol.dispose]() { db.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test('[CHAT-091] CLI converts WAL snapshot, checkpoints, attachment index and retained cursors', () => {
  using f = fixture();
  f.db.exec(`INSERT INTO projects VALUES('p','{"id":"p"}');
    INSERT INTO create_requests VALUES('deleted-key',1,'deleted');
    INSERT INTO worktree_requests VALUES('w','intent');
    INSERT INTO observation_scopes VALUES('a','{"private":true}');
    INSERT INTO observation_objects VALUES('message','m','a','{}');
    INSERT INTO observation_withdrawals VALUES('message','removed');
    INSERT INTO observation_events VALUES(9007199254740993,NULL,'{}','today'); DELETE FROM observation_events;`);
  const transcript = [{ kind: 'text', text: '完整😀'.repeat(30000) }];
  const file = { id: 'image', file: 'image.png', ref: 'chat/image.png', name: 'photo', mime: 'image/png' };
  const c = f.add('a', { readReplyId: null, messages: [{ id: 'm', role: 'user', text: 'find me', attachments: [file] },
    { id: 'reply', role: 'assistant', text: '', run: { runId: 'r', transcript, events: [], rawTail: transcript, baseline: [] } }],
    active: { key: 'op', runId: 'live', cursor: 'cursor', transcript, rawTail: transcript, baseline: transcript, events: [] },
    context: { contextId: 'ctx', transcript }, queue: { version: 2, paused: true, items: [{ text: 'next' }] },
    operations: [{ key: 'op', status: 'unknown', kind: 'send' }], deliveries: [{ receiptId: 'receipt', state: 'pending' }] });
  f.add('b');
  const wal = readFileSync(f.input + '-wal');
  const result = f.cli();
  expect(result.stderr.toString()).toBe('');
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout.toString())).toMatchObject({ conversations: 2, messages: 3, tables: { observation_events: 0 } });
  expect(readFileSync(f.input + '-wal').equals(wal)).toBe(true);
  expect(statSync(f.output).mode & 0o777).toBe(0o600);
  const s = f.open();
  try {
    expect(s.get('a')).toEqual({ ...c, messages: [c.messages[0], { id: 'reply', role: 'assistant', text: '', run: { runId: 'r', transcript, events: [] } }] });
    expect(s.get('b').readReplyId).toBe('reply');
    expect(s.work('a', 'op').active.cursor).toBe('cursor');
    expect(s.history.contains('a', 'find me')).toBe(true);
    expect(s.imageFile('a', 'image').path).toBe(join(s.content, file.file));
    expect(s.db.query('SELECT * FROM create_requests').get()).toEqual({ request_key: 'deleted-key', empty_tools: 1, conversation_id: 'deleted' });
    expect(s.db.query('SELECT value FROM observation_meta').get()).toEqual(f.db.query('SELECT value FROM observation_meta').get());
    s.db.run("INSERT INTO observation_events(value,at) VALUES('{}','tomorrow')");
    expect(s.db.query('SELECT CAST(seq AS TEXT) AS seq FROM observation_events').get()).toEqual({ seq: '9007199254740994' });
  } finally { s.close(); }
});

test('[CHAT-092] published entry upgrades only the staged V1 copy with WAL and keeps setup and references', () => {
  using f = fixture();
  const source = join(import.meta.dir, '..');
  const code = join(f.dir, 'code'), data = join(f.dir, 'data');
  const material = JSON.parse(readFileSync(join(source, 'chrona-material.json'), 'utf8'));
  for (const path of material.source) {
    mkdirSync(join(code, path, '..'), { recursive: true });
    copyFileSync(join(source, path), join(code, path));
  }
  const { migrate: entry, schema } = JSON.parse(readFileSync(join(code, 'module.json'), 'utf8')).data;
  const sdk = process.env.CHRONA_SDK ?? join(source, '..', 'Chrona/packages/app-sdk');
  const run = (from = 1) => Bun.spawnSync([process.execPath, '--no-install', '--preload', join(sdk, 'chrona-sdk-loader.ts'), join(code, entry)], {
    cwd: code, env: { CHRONA_DATA: data, CHRONA_SDK: sdk }, stdin: Buffer.from(JSON.stringify({ migrate: { from, to: schema } })),
  });
  mkdirSync(data);
  const db = join(data, 'chat.sqlite');
  writeFileSync(join(data, 'chat-setup.json'), '{}');
  expect(run(0).exitCode).not.toBe(0);
  expect(run().exitCode).toBe(0);
  writeFileSync(db + '-wal', 'orphan');
  expect(run().exitCode).not.toBe(0);
  writeFileSync(db, 'invalid-private-record');
  const failed = run();
  expect(failed.exitCode).not.toBe(0);
  expect(failed.stderr.toString()).not.toContain('invalid-private-record');
  expect(readFileSync(db, 'utf8')).toBe('invalid-private-record');
  const image = { id: 'image', file: 'photo.png', ref: 'chat/photo.png', name: 'photo', mime: 'image/png' };
  f.add('a', { messages: [{ id: 'm', role: 'user', text: 'old', attachments: [image] }],
    active: { key: 'op', runId: 'live', cursor: 'cursor', events: [], transcript: [], baseline: [], rawTail: [] },
    operations: [{ key: 'op', status: 'unknown', kind: 'send' }] });
  for (const suffix of ['', '-wal', '-shm']) copyFileSync(f.input + suffix, db + suffix);
  const result = run();
  expect(result.stderr.toString()).toBe('');
  expect(result.exitCode).toBe(0);
  expect(readdirSync(data).sort()).toEqual(['chat-setup.json', 'chat.sqlite']);
  expect(readFileSync(join(data, 'chat-setup.json'), 'utf8')).toBe('{}');
  expect(f.db.query('PRAGMA user_version').get()).toEqual({ user_version: 0 });
  const store = new ConversationStore(data, join(f.dir, 'content'), async () => { throw Error('offline'); });
  try {
    expect(store.get('a')?.draft).toBe('draft');
    expect(store.work('a', 'op').active.cursor).toBe('cursor');
    expect(store.imageFile('a', 'image').path).toBe(join(store.content, 'photo.png'));
  } finally { store.close(); }
  expect(run().exitCode).not.toBe(0);
});

test('[CHAT-091] failure on second row leaves no published data; retry from corrected copy succeeds', () => {
  using f = fixture();
  f.add('a'); f.db.run("INSERT INTO conversations VALUES('b','private-broken-json')");
  const bad = f.cli();
  expect(bad.exitCode).toBe(1);
  expect(bad.stderr.toString()).toContain('第 2');
  expect(bad.stderr.toString()).not.toContain('private');
  expect(readdirSync(f.dir).every(name => name.startsWith('old.sqlite'))).toBe(true);
  f.db.run("DELETE FROM conversations WHERE id='b'");
  expect(migrate(f.input, f.output).conversations).toBe(1);
  expect(() => migrate(f.output, join(f.dir, 'again'))).toThrow();
});

for (const fields of [{ id: 'wrong' }, { operations: Array(2).fill({ key: 'op', status: 'unknown' }) },
  { deliveries: Array(2).fill({ receiptId: 'r' }) }, { messages: Array(2).fill({ id: 'm', role: 'user', text: 'hello' }) }]) {
  test('[CHAT-091] reject invalid identity: ' + Object.keys(fields)[0], () => {
    using f = fixture(); f.add('a', fields);
    expect(() => migrate(f.input, f.output)).toThrow();
    expect(existsSync(f.output)).toBe(false);
  });
}

test('[CHAT-091] refuses overwrites, orphan sidecars and unrecognized tables', () => {
  using f = fixture();
  expect(() => migrate(f.input, f.input)).toThrow();
  writeFileSync(f.output + '-wal', 'keep');
  expect(() => migrate(f.input, f.output)).toThrow();
  expect(readFileSync(f.output + '-wal', 'utf8')).toBe('keep');
  f.db.exec('CREATE TABLE extra(value TEXT)');
  expect(() => migrate(f.input, join(f.dir, 'new'))).toThrow('V1');
});

test('[CHAT-091] V1 conversation larger than the 32 MiB channel limit opens in bounded pages', () => {
  using f = fixture();
  const text = 'x'.repeat(65536);
  f.add('large', { messages: Array.from({ length: 513 }, (_, i) => ({ id: String(i), role: 'user', text })) });
  expect(migrate(f.input, f.output).messages).toBe(513);
  const s = f.open();
  try {
    const ids: string[] = [];
    while (ids.length < 513) {
      const page = s.history.page('large', { afterSeq: ids.length }).conversation.messages;
      expect(page.length).toBeGreaterThan(0);
      expect(page.length).toBeLessThanOrEqual(50);
      ids.push(...page.map(m => m.id));
    }
    expect(ids).toEqual(Array.from({ length: 513 }, (_, i) => String(i)));
  } finally { s.close(); }
}, 30000);
