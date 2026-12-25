import { Database } from 'bun:sqlite';
import { chmodSync, linkSync, lstatSync, mkdtempSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { submittedReceipts } from '../delivery';
import { latestCompletedReply } from '../engine/conversation-list';
import { checkpointFields } from '../engine/history';
import { ConversationStore } from '../engine/store';
import type { Conversation } from '../view-types';

const shared = ['projects', 'create_requests', 'worktree_requests', 'observation_meta',
  'observation_scopes', 'observation_objects', 'observation_events', 'observation_withdrawals', 'sqlite_sequence'];
export class MigrationError extends Error {}
function check(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new MigrationError(reason);
}
function integrity(db: Database) {
  check(db.query<{ integrity_check: string }, []>('PRAGMA integrity_check(1)').get()?.integrity_check === 'ok'
    && !db.query('PRAGMA foreign_key_check').get(), '数据库完整性检查失败');
}
function columns(db: Database, table: string) {
  return db.query(`SELECT name,type,CAST("notnull" AS TEXT) AS required,CAST(pk AS TEXT) AS pk,CAST(hidden AS TEXT) AS hidden
    FROM pragma_table_xinfo(?) ORDER BY cid`).all(table);
}
function validate(source: Database, target: Database) {
  const tables = source.query<{ name: string }, []>("SELECT name FROM sqlite_schema WHERE type IN ('table','view','trigger')").all();
  check(source.query<{ user_version: bigint }, []>('PRAGMA user_version').get()?.user_version === 0n
    && isDeepStrictEqual(tables.map(t => t.name).sort(), ['conversations', ...shared].sort())
    && isDeepStrictEqual(columns(source, 'conversations'), columns(target, 'projects')),
    '不是支持的 Chat V1 数据库');
  for (const table of shared) {
    check(isDeepStrictEqual(columns(source, table), columns(target, table)), '表结构不匹配: ' + table);
  }
  check(source.query('SELECT 1 FROM observation_meta WHERE id=1 AND json_valid(value)').get(), '缺少观察元数据');
  check(source.query(`SELECT 1 WHERE (SELECT count(*) FROM sqlite_sequence)<=1
    AND NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name IS NOT 'observation_events' OR typeof(seq)!='integer')
    AND coalesce((SELECT seq FROM sqlite_sequence),0)>=coalesce((SELECT max(seq) FROM observation_events),0)`).get(), '观察事件序列无效');
  integrity(source);
}

function copyShared(source: Database, target: Database, table: string) {
  // Copy sqlite_sequence last, including when all events have been pruned.
  target.run('DELETE FROM ' + table);
  const select = 'SELECT * FROM ' + table + ' ORDER BY rowid';
  const insert = target.query('INSERT INTO ' + table + ' VALUES (' + columns(target, table).map(() => '?').join(',') + ')');
  let count = 0;
  for (const row of source.query<Record<string, string | bigint | null>, []>(select).iterate()) {
    insert.run(...Object.values(row)); count++;
  }
  // Compare integer columns as decimal strings on both connections, including 64-bit cursors.
  const fields = columns(target, table).map(({ name, type }: any) =>
    type === 'INTEGER' || name === 'seq' ? 'CAST(' + name + ' AS TEXT) AS ' + name : name);
  const compare = 'SELECT ' + fields.join(',') + ' FROM ' + table + ' ORDER BY rowid';
  const original = source.query(compare).iterate();
  for (const row of target.query(compare).iterate()) {
    check(isDeepStrictEqual(row, original.next().value), '复制核对失败: ' + table);
  }
  check(original.next().done, '复制不完整: ' + table);
  return count;
}

function convert(store: ConversationStore, id: string, value: string) {
  const c: Conversation & { readReplyId?: string | null } = JSON.parse(value);
  const key = (v: unknown) => typeof v === 'string' && v.length > 0;
  check(key(id) && c?.id === id && Array.isArray(c.messages) && Array.isArray(c.operations)
    && Array.isArray(c.attachments) && typeof c.draft === 'string' && key(c.settings?.providerId)
    && c.messages.every(m => key(m.id) && key(m.role)) && c.operations.every(op => key(op.key) && key(op.status))
    && (c.deliveries ?? []).every(d => key(d.receiptId)), '会话结构或标识无效');
  if (c.readReplyId === undefined) c.readReplyId = latestCompletedReply(c)?.id ?? null;
  // save() would change timestamps, read position and observation history.
  store.history.persist(c);
  for (const message of c.messages) {
    if (message.run) {
      for (const field of checkpointFields) Reflect.deleteProperty(message.run, field);
    }
    for (const file of message.attachments ?? []) {
      const stored = store.db.query<{value: string}, [string, string]>('SELECT value FROM attachments WHERE cid=? AND id=?').get(id, file.id);
      check(key(file.id) && stored && isDeepStrictEqual(JSON.parse(stored.value), file), '附件索引冲突');
    }
  }
  c.deliveries = submittedReceipts({ messages: c.messages, deliveries: c.deliveries });
  check(isDeepStrictEqual(store.get(id), c), '会话回读不一致或存在重复键');
  return c.messages.length;
}

function build(source: Database, dir: string) {
  const store = new ConversationStore(dir, join(dir, 'content'), async () => { throw Error('offline'); });
  const db = store.db;
  try {
    validate(source, db);
    const tables = db.transaction(() => Object.fromEntries(shared.map(table => [table, copyShared(source, db, table)])))();
    let conversations = 0, messages = 0;
    const write = db.transaction((id: string, value: string) => convert(store, id, value));
    for (const row of source.query<{ id: string; value: string }, []>('SELECT id,value FROM conversations ORDER BY rowid').iterate()) {
      try { messages += write(row.id, row.value); }
      catch (error) {
        throw new MigrationError('第 ' + (conversations + 1) + ' 条会话: ' + (error instanceof MigrationError ? error.message : '解析或写入失败'));
      }
      conversations++;
    }
    check(db.query('SELECT count(*) FROM conversations HAVING count(*)=? AND coalesce(sum(total),0)=?').get(conversations, messages), '总计不符');
    integrity(db);
    check(db.query<{busy: number}, []>('PRAGMA wal_checkpoint(TRUNCATE)').get()?.busy === 0, 'WAL 合并失败');
    return { conversations, messages, tables };
  } finally { store.close(); }
}

function unused(path: string) {
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    check(!lstatSync(path + suffix, { throwIfNoEntry: false }), '目标库或关联文件已存在');
  }
}
export function migrate(input: string, output: string) {
  const target = resolve(output);
  check(!['-wal','-shm','-journal'].some(s => target === resolve(input) + s), '目标路径与源库冲突');
  unused(target);
  const dir = mkdtempSync(join(dirname(target), '.chat-v2-'));
  try {
    const source = new Database(resolve(input), { readonly: true, safeIntegers: true });
    let report;
    try {
      source.exec('PRAGMA trusted_schema=OFF; BEGIN');
      report = build(source, dir);
    } finally { source.close(); }
    const file = join(dir, 'chat.sqlite');
    chmodSync(file, 0o600);
    unused(target);
    linkSync(file, target);
    return report;
  } finally { rmSync(dir, { force: true, recursive: true }); }
}

if (import.meta.main) {
  const args = Bun.argv.slice(2);
  if (args.length !== 2 || args.some(a => !a || a.startsWith('-'))) {
    console.error('bun internal/migrate-chat.ts <V1 副本> <新 V2 数据库>');
    process.exitCode = 2;
  } else {
    const log = console.error;
    try {
      // Receipt parsing can log fragments of private tool output.
      console.error = () => {};
      console.log(JSON.stringify(migrate(args[0]!, args[1]!)));
    } catch (error) {
      log(error instanceof MigrationError ? error.message : '迁移失败，请检查源库、目标目录、权限及剩余空间');
      process.exitCode = 1;
    } finally { console.error = log; }
  }
}
