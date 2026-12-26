import { projectDelegation } from './delegations';
import { submittedReceipts } from '../delivery';
import type { Database } from 'bun:sqlite';
import type { ChatMessage, Conversation, Run, TranscriptItem } from '../view-types';
import { latestSubagents } from '../subagent-projections';
import { providerTelemetry } from '../controller/provider-telemetry';
import { assistantText, hasCompletedReply } from './conversation-list';
import { activePreview, bounds, messageBody, projectMessage, projectRun, sliceBody, type StoredPage, type WindowRequest } from './message-window';

type JsonRow = { value: string };
type Header = JsonRow & { total: number; generation: number; stats: string };
type Stats = { latest?: { id: string; at: string | null }; lastRun?: Run; cost?: number; incomplete: number;
  contextId?: string; context?: { used: number; window: number }; tasks?: Record<string, string> };
const emptyStats = (): Stats => ({ incomplete: 0 });
const conflict = () => Object.assign(new Error('会话已变化，请刷新后重试'), { code: 'conflict' });
const chunkSize = 32768;
export const checkpointFields = ['baseline', 'rawTail', 'seen', 'drained'] as const;
const encode = JSON.stringify;
const parse = (row: JsonRow) => JSON.parse(row.value);

// A working set contains only the rows participating in a command. Missing rows
// never mean deletion. Keep its optimistic lock outside JSON and wire objects.
type Loaded = { generation: number; messages: Map<string, string>; operations: Map<string, string>; metadataOnly: boolean };
export class History {
  private loaded = new WeakMap<object, Loaded>();
  constructor(private db: Database) {
    db.exec(`PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;`);
    db.transaction(() => {
      const version = db.query<{ user_version: number }, []>('PRAGMA user_version').get()!.user_version;
      if (version === 2) return;
      if (version || db.query("SELECT 1 FROM sqlite_master WHERE type='table'").get()) throw Error('需要独立的 Chat v2 数据库');
      db.exec(`CREATE TABLE conversations(id TEXT PRIMARY KEY, value TEXT NOT NULL, total INTEGER NOT NULL DEFAULT 0,
          generation INTEGER NOT NULL DEFAULT 0, stats TEXT NOT NULL DEFAULT '{}');
        CREATE TABLE deliveries(cid TEXT NOT NULL REFERENCES conversations ON DELETE CASCADE, id TEXT NOT NULL,
          value TEXT NOT NULL, PRIMARY KEY(cid,id));
        CREATE INDEX delivery_order ON deliveries(cid);
        CREATE TABLE queues(cid TEXT PRIMARY KEY REFERENCES conversations ON DELETE CASCADE, value TEXT NOT NULL);
        CREATE TABLE drafts(cid TEXT PRIMARY KEY REFERENCES conversations ON DELETE CASCADE, value TEXT NOT NULL);
        CREATE TABLE checkpoints(cid TEXT PRIMARY KEY REFERENCES conversations ON DELETE CASCADE, value TEXT NOT NULL);
        CREATE TABLE child_previews(cid TEXT PRIMARY KEY REFERENCES conversations ON DELETE CASCADE, value TEXT NOT NULL);
        CREATE TABLE live_previews(cid TEXT PRIMARY KEY REFERENCES conversations ON DELETE CASCADE, value TEXT NOT NULL);
        CREATE TABLE checkpoint_parts(cid TEXT NOT NULL REFERENCES conversations ON DELETE CASCADE, kind TEXT NOT NULL,
          pos INTEGER NOT NULL, part INTEGER NOT NULL, value BLOB NOT NULL, PRIMARY KEY(cid,kind,pos,part)) WITHOUT ROWID;
        CREATE TABLE attachments(cid TEXT NOT NULL REFERENCES conversations ON DELETE CASCADE, id TEXT NOT NULL,
          value TEXT NOT NULL, PRIMARY KEY(cid,id)) WITHOUT ROWID;
        CREATE TABLE operations(cid TEXT NOT NULL REFERENCES conversations ON DELETE CASCADE, key TEXT NOT NULL,
          status TEXT NOT NULL, value TEXT NOT NULL, preview TEXT NOT NULL, UNIQUE(cid,key));
        CREATE INDEX operation_order ON operations(cid);
        CREATE INDEX operation_key ON operations(key);
        CREATE INDEX outstanding ON operations(cid) WHERE status NOT IN ('succeeded','failed','rejected');
        CREATE TABLE messages(cid TEXT NOT NULL REFERENCES conversations ON DELETE CASCADE, seq INTEGER NOT NULL,
          id TEXT NOT NULL, run_id TEXT, revision INTEGER NOT NULL, completed INTEGER NOT NULL,
          header TEXT NOT NULL, preview TEXT NOT NULL, PRIMARY KEY(cid,seq), UNIQUE(cid,id));
        CREATE INDEX message_run ON messages(cid,run_id);
        CREATE TABLE runs(cid TEXT NOT NULL, seq INTEGER NOT NULL, value TEXT NOT NULL, PRIMARY KEY(cid,seq),
          FOREIGN KEY(cid,seq) REFERENCES messages ON DELETE CASCADE);
        CREATE TABLE run_items(cid TEXT NOT NULL, seq INTEGER NOT NULL, kind TEXT NOT NULL, pos INTEGER NOT NULL,
          part INTEGER NOT NULL, value BLOB NOT NULL, PRIMARY KEY(cid,seq,kind,pos,part),
          FOREIGN KEY(cid,seq) REFERENCES messages ON DELETE CASCADE) WITHOUT ROWID;
        CREATE TABLE bodies(cid TEXT NOT NULL, seq INTEGER NOT NULL, start INTEGER NOT NULL, value TEXT NOT NULL,
          PRIMARY KEY(cid,seq,start), FOREIGN KEY(cid,seq) REFERENCES messages ON DELETE CASCADE) WITHOUT ROWID;
        CREATE TABLE searchable(cid TEXT NOT NULL, seq INTEGER NOT NULL, pos INTEGER NOT NULL, value TEXT NOT NULL,
          PRIMARY KEY(cid,seq,pos), FOREIGN KEY(cid,seq) REFERENCES messages ON DELETE CASCADE) WITHOUT ROWID;
        CREATE TABLE changes(cid TEXT NOT NULL REFERENCES conversations ON DELETE CASCADE, generation INTEGER NOT NULL,
          seq INTEGER NOT NULL, PRIMARY KEY(cid,generation,seq)) WITHOUT ROWID;
        PRAGMA user_version=2;`);
    }).immediate();
  }
  header(id: string) {
    return this.db.query<Header, [string]>('SELECT * FROM conversations WHERE id=?').get(id);
  }
  private require(id: string) {
    const row = this.header(id);
    if (!row) throw Object.assign(new Error('会话不存在'), { code: 'not_found' });
    return row;
  }
  operation(id: string, key: string) {
    const row = this.db.query<JsonRow, [string, string]>('SELECT value FROM operations WHERE cid=? AND key=?').get(id, key);
    return row && parse(row);
  }
  run(id: string, runId: string): Run | undefined {
    const row = this.db.query<JsonRow, [string, string]>(`SELECT r.value FROM messages m JOIN runs r USING(cid,seq)
      WHERE m.cid=? AND m.run_id=? LIMIT 1`).get(id, runId);
    return row ? parse(row) : undefined;
  }
  transcript(id: string, runId: string, cursor?: string) {
    const record = this.db.query<{ seq: number; revision: number }, [string, string]>(
      'SELECT seq,revision FROM messages JOIN runs USING(cid,seq) WHERE cid=? AND run_id=?').get(id, runId);
    if (!record) return { status: 'unsupported' as const };
    const prefix = 'archive:' + record.seq + ':' + record.revision + ':';
    // Resolve oversized entries from the same revision without flattening tools into prose.
    if (cursor?.startsWith(prefix + 'item:') || cursor?.startsWith(prefix + 'text:')) {
      const kind = cursor.startsWith(prefix + 'text:') ? 'text' : 'transcript';
      const [pos, part] = cursor.slice(prefix.length + 5).split(':').map(Number);
      if (cursor !== prefix + (kind === 'text' ? 'text:' : 'item:') + pos + ':' + part || !Number.isSafeInteger(pos) || !Number.isSafeInteger(part)) return { status: 'expired' as const };
      const rows = this.db.query<{ part: number; value: Uint8Array }, [string, number, string, number, number]>(
        "SELECT part,value FROM run_items WHERE cid=? AND seq=? AND kind=? AND pos=? AND part>=? ORDER BY part LIMIT 9").all(id, record.seq, kind, pos, part);
      if (rows[0]?.part !== part) return { status: 'expired' as const };
      const next = rows[8];
      return { status: 'available' as const, items: [], gaps: [], fragment: Buffer.concat(rows.slice(0, 8).map(row => row.value)).toString('base64'),
        nextCursor: next ? cursor.slice(0, cursor.lastIndexOf(':') + 1) + next.part : null };
    }
    const start = cursor ? Number(cursor.slice(prefix.length)) : 0;
    if (cursor && (cursor !== prefix + start || !Number.isSafeInteger(start) || start < 0)) return { status: 'expired' as const };
    using rows = this.db.prepare<{ pos: number; part: number; value: Uint8Array }, [string, number, number]>(
      "SELECT pos,part,value FROM run_items WHERE cid=? AND seq=? AND kind='transcript' AND pos>=? ORDER BY pos,part");
    const items: TranscriptItem[] = [], gaps: string[] = [];
    let nextCursor: string | null = null, bytes = 0;
    let chunks: Uint8Array[] = [], length = 0, index = start;
    function finish() {
      if (!length) return;
      if (length > 128 * 1024) gaps.push('oversized:' + index);
      else items.push(JSON.parse(Buffer.concat(chunks).toString()));
      chunks = []; length = 0;
    }
    for (const row of rows.iterate(id, record.seq, start)) {
      if (row.pos !== index) {
        finish(); index = row.pos;
        if (index - start >= 50 || bytes >= 768 * 1024) { nextCursor = prefix + index; break; }
      }
      length += row.value.length;
      if (length <= 128 * 1024) { chunks.push(row.value); bytes += row.value.length; }
    }
    finish();
    const textCursor = !start && this.db.query("SELECT 1 FROM run_items WHERE cid=? AND seq=? AND kind='text' AND pos=0 AND part=0 AND length(value)>2").get(id, record.seq)
      ? prefix + 'text:0:0' : undefined;
    return { status: 'available' as const, items, gaps, nextCursor, start, textCursor, itemPrefix: prefix + 'item:' };
  }
  private auxiliary(c: any, all: boolean) {
    delete c.queuePaused;
    const queue = this.db.query<JsonRow, [string]>('SELECT value FROM queues WHERE cid=?').get(c.id);
    if (queue) c.queue = parse(queue);
    c.deliveries = this.db.query<JsonRow, [string, number]>('SELECT value FROM deliveries WHERE cid=? ORDER BY rowid DESC LIMIT ?')
      .all(c.id, all ? -1 : 20).reverse().map(parse);
  }
  private draft(id: string) {
    return this.db.query<JsonRow, [string]>('SELECT value FROM drafts WHERE cid=?').get(id)?.value ?? '';
  }
  private hydrate(id: string, seq: number, header: string) {
    const message = JSON.parse(header);
    const run = this.db.query<JsonRow, [string, number]>('SELECT value FROM runs WHERE cid=? AND seq=?').get(id, seq);
    if (run) message.run = parse(run);
    const items = this.db.query<{ kind: string; pos: number; value: Uint8Array }, [string, number]>(
      'SELECT kind,pos,value FROM run_items WHERE cid=? AND seq=? ORDER BY kind,pos,part');
    let last = '', pos = 0, chunks: Uint8Array[] = [];
    function flush() {
      if (!chunks.length) return;
      const value = JSON.parse(Buffer.concat(chunks).toString());
      if (last === 'text') message.text = value;
      else message.run[last][pos] = value;
      chunks = [];
    }
    for (const row of items.iterate(id, seq)) {
      if (row.kind !== last || row.pos !== pos) flush();
      last = row.kind; pos = row.pos; chunks.push(row.value);
    }
    flush();
    return message;
  }
  message(id: string, key: string) {
    const row = this.db.query<{ seq: number; header: string }, [string, string]>('SELECT seq,header FROM messages WHERE cid=? AND id=?').get(id, key);
    return row && this.hydrate(id, row.seq, row.header);
  }
  private track(c: any, generation: number, metadataOnly: boolean) {
    this.loaded.set(c, { generation, metadataOnly, messages: new Map(c.messages.map((m: any) => [m.id, encode(m)])),
      operations: new Map(c.operations.map((op: any) => [op.key, encode(op)])) });
    return c;
  }
  load(id: string, mode: 'full' | 'work' | 'metadata' = 'full', key?: string) {
    const row = this.require(id), c = parse(row);
    c.draft = this.draft(id);
    this.auxiliary(c, mode === 'full');
    if (mode !== 'metadata') {
      const checkpoint = this.db.query<JsonRow, [string]>('SELECT value FROM checkpoints WHERE cid=?').get(id);
      if (checkpoint) {
        Object.assign(c, parse(checkpoint));
        let kind = '', pos = 0, chunks: Uint8Array[] = [];
        function flush() {
          if (!chunks.length) return;
          const items = kind === 'context' ? c.context.transcript : c.active[kind];
          items[pos] = JSON.parse(Buffer.concat(chunks).toString());
          chunks = [];
        }
        for (const part of this.db.query<{ kind: string; pos: number; value: Uint8Array }, [string]>(
          'SELECT kind,pos,value FROM checkpoint_parts WHERE cid=? ORDER BY kind,pos,part').iterate(id)) {
          if (part.kind !== kind || pos !== part.pos) flush();
          kind = part.kind; pos = part.pos; chunks.push(part.value);
        }
        flush();
      }
    }
    if (mode === 'full') {
      c.operations = this.db.query<JsonRow, [string]>('SELECT value FROM operations WHERE cid=? ORDER BY rowid').all(id).map(parse);
      c.messages = this.db.query<{ seq: number; header: string }, [string]>('SELECT seq,header FROM messages WHERE cid=? ORDER BY seq')
        .all(id).map(m => this.hydrate(id, m.seq, m.header));
    } else {
      c.operations = this.db.query<JsonRow, [string, string, string | null, string | null]>(`SELECT value FROM operations WHERE rowid IN (
        SELECT rowid FROM operations WHERE cid=? AND status NOT IN ('succeeded','failed','rejected')
        UNION SELECT rowid FROM operations WHERE cid=? AND key IN (?,?)) ORDER BY rowid`).all(id, id, key ?? null, c.active?.key ?? null).map(parse);
      const keys = new Set<string>();
      if (key) keys.add(key);
        for (const op of c.operations) {
        if (op.args?.runId && op.args.runId !== c.active?.runId) keys.add(op.args.runId);
        for (const notice of op.channelNoticeIds ?? []) keys.add(notice);
      }
      c.messages = [...keys].map(k => this.message(id, k)).filter(Boolean);
    }
    return this.track(c, row.generation, mode === 'metadata');
  }
  // A retained suffix can start inside a Run. Only fold through a completed
  // assistant turn whose final projected message matches the Provider boundary.
  compactedThrough(cid: string, contextId: string, boundary: string) {
    using rows = this.db.prepare<JsonRow & { seq: number }, [string, string]>(
      "SELECT seq,value FROM runs WHERE cid=? AND json_extract(value,'$.contextId')=? ORDER BY seq DESC");
    for (const row of rows.iterate(cid, contextId)) {
      const run = parse(row);
      if (run.lastMessageId) {
        if (run.lastMessageId === boundary) return row.seq;
        continue;
      }
      // Legacy rows split UTF-8 at byte offsets. Reassemble one item at a time from the end.
      using parts = this.db.prepare<{ part: number; value: Uint8Array }, [string, number]>(
        "SELECT part,value FROM run_items WHERE cid=? AND seq=? AND kind='transcript' ORDER BY pos DESC,part DESC");
      const chunks: Uint8Array[] = [];
      for (const part of parts.iterate(cid, row.seq)) {
        chunks.push(part.value);
        if (part.part !== 0) continue;
        const item = JSON.parse(Buffer.concat(chunks.reverse()).toString());
        chunks.length = 0;
        if (!item.messageId) continue;
        if (item.messageId === boundary) return row.seq;
        break;
      }
    }
  }
  private putMessage(cid: string, seq: number, message: ChatMessage, revision: number) {
    const { run, text, ...header } = message;
    for (const file of message.attachments ?? []) this.db.run('INSERT INTO attachments VALUES (?,?,?) ON CONFLICT(cid,id) DO NOTHING', [cid, file.id, encode(file)]);
    const preview = projectMessage(message, seq);
    this.db.run(`INSERT INTO messages VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(cid,seq) DO UPDATE SET
      header=excluded.header,preview=excluded.preview,revision=excluded.revision,completed=excluded.completed,run_id=excluded.run_id`,
      [cid, seq, message.id, run?.runId ?? message.runId ?? null, revision, Number(hasCompletedReply(message)), encode(header), encode(preview)]);
    const insert = this.db.query('INSERT INTO run_items VALUES (?,?,?,?,?,?)');
    function item(kind: string, pos: number, data: unknown) {
      const buf = Buffer.from(encode(data));
      for (let at = 0; at < buf.length; at += chunkSize) insert.run(cid, seq, kind, pos, at, buf.subarray(at, at + chunkSize));
    }
    if (text !== undefined) item('text', 0, text);
    if (run) {
      const { transcript, events, ...meta } = run;
      for (const field of checkpointFields) Reflect.deleteProperty(meta, field);
      const last = transcript?.findLast(item => 'messageId' in item && item.messageId);
      this.db.run('INSERT INTO runs VALUES (?,?,?)', [cid, seq, encode({ ...meta, lastMessageId: last && 'messageId' in last ? last.messageId : undefined,
        transcript: transcript && [], events: events && [] })]);
      transcript?.forEach((value, i) => item('transcript', i, value));
      events?.forEach((value, i) => item('events', i, value));
    }
    const blocks = message.role === 'user' ? [text] : message.role === 'assistant' ? assistantText(message) : [];
    blocks.forEach((value, index) => {
      if (value) this.db.run('INSERT INTO searchable VALUES (?,?,?,?)', [cid, seq, index, value.toLowerCase()]);
    });
    if (preview.abbreviated) {
      const body = messageBody(message);
      for (let start = 0; start < body.length;) {
        const part = sliceBody(body, start);
        this.db.run('INSERT INTO bodies VALUES (?,?,?,?)', [cid, seq, start, part.text]);
        start += part.text.length;
      }
    }
    this.db.run('INSERT INTO changes VALUES (?,?,?)', [cid, revision, seq]);
  }
  detail(id: string, seq: number, offset = 0) {
    const part = this.db.query<JsonRow & { next: number | null }, [string, number, number]>(`SELECT value,
      (SELECT min(start) FROM bodies b WHERE b.cid=a.cid AND b.seq=a.seq AND b.start>a.start) AS next
      FROM bodies a WHERE cid=? AND seq=? AND start=?`).get(id, seq, offset);
    if (!part) throw Object.assign(new Error('无效的正文分段'), { code: 'invalid' });
    return { text: part.value, next: part.next };
  }
  contains(id: string, query: string) {
    return !!this.db.query('SELECT 1 FROM searchable WHERE cid=? AND instr(value,?)>0 LIMIT 1').get(id, query);
  }
  private record(stats: Stats, message: ChatMessage) {
    const run = message.run;
    stats.lastRun = run && { error: run.error, executionError: run.executionError, stopConfirmed: run.stopConfirmed, observedStatus: run.observedStatus };
    if (hasCompletedReply(message)) stats.latest = { id: message.id, at: message.at ?? null };
    if (!run) return;
    for (const task of latestSubagents([run]).values()) if (task.execution === 'provider') {
      stats.tasks ??= {};
      if (task.status === 'waiting' || task.status === 'running') stats.tasks[task.id] = task.status;
      else delete stats.tasks[task.id];
    }
    if (!run.runId) return;
    const usage = providerTelemetry({ messages: [message], context: { contextId: run.contextId } } as Conversation);
    if (usage.cost !== undefined) stats.cost = (stats.cost ?? 0) + usage.cost;
    if (!usage.complete) stats.incomplete++;
    if (run.compactions?.some(item => item.state === 'completed')) stats.context = undefined;
    if (usage.context) { stats.contextId = run.contextId; stats.context = usage.context; }
  }
  private checkpoint(id: string, active: any, context: any) {
    const write = this.db.query(`INSERT INTO checkpoint_parts VALUES (?,?,?,?,?) ON CONFLICT(cid,kind,pos,part)
      DO UPDATE SET value=excluded.value WHERE value<>excluded.value`);
    const state = active && { ...active };
    for (const kind of ['context', 'baseline', 'transcript', 'rawTail', 'events']) {
      const entries = kind === 'context' ? context?.transcript : active?.[kind];
      if (kind !== 'context' && entries) state[kind] = [];
      this.db.run('DELETE FROM checkpoint_parts WHERE cid=? AND kind=? AND pos>=?', [id, kind, entries?.length ?? 0]);
      entries?.forEach((value: unknown, pos: number) => {
        const bytes = Buffer.from(encode(value));
        for (let at = 0; at < bytes.length; at += chunkSize) write.run(id, kind, pos, at, bytes.subarray(at, at + chunkSize));
        this.db.run('DELETE FROM checkpoint_parts WHERE cid=? AND kind=? AND pos=? AND part>=?', [id, kind, pos, bytes.length]);
      });
    }
    const checkpoint = encode({ active: state, context: context && { ...context, transcript: context.transcript && [] } });
    this.db.run('INSERT INTO checkpoints VALUES (?,?) ON CONFLICT(cid) DO UPDATE SET value=excluded.value WHERE value<>excluded.value', [id, checkpoint]);
    this.db.run('INSERT INTO live_previews VALUES (?,?) ON CONFLICT(cid) DO UPDATE SET value=excluded.value WHERE value<>excluded.value',
      [id, encode(active ? activePreview(active) : null)]);
  }
  // Called inside the same IMMEDIATE transaction as observation publication.
  persist(c: any, row = this.header(c.id)) {
    const { id, draft, messages, operations, active, context, deliveries, queue, ...rest } = c;
    const loaded = this.loaded.get(c);
    if (row ? loaded?.generation !== row.generation : !!loaded) throw conflict();
    const generation = (row?.generation ?? 0) + 1;
    let total = row?.total ?? 0;
    const stats: Stats = row ? JSON.parse(row.stats) : emptyStats();
    const meta = { ...rest, id, queuePaused: !!(queue?.paused && queue.items.length), context: context && { ...context, transcript: undefined },
      active: active && { ...projectRun(active), events: undefined, transcript: undefined, liveReply: undefined } };
    if (!row) this.db.run('INSERT INTO conversations(id,value) VALUES (?,?)', [id, encode(meta)]);
    if (queue) this.db.run('INSERT INTO queues VALUES (?,?) ON CONFLICT(cid) DO UPDATE SET value=excluded.value WHERE value<>excluded.value', [id, encode(queue)]);
    else this.db.run('DELETE FROM queues WHERE cid=?', [id]);
    for (const receipt of deliveries ?? []) this.db.run(`INSERT INTO deliveries VALUES (?,?,?) ON CONFLICT(cid,id)
      DO UPDATE SET value=excluded.value WHERE value<>excluded.value`, [id, receipt.receiptId, encode(receipt)]);
    if (!loaded?.metadataOnly) this.checkpoint(id, active, context);
    this.db.run('INSERT INTO drafts VALUES (?,?) ON CONFLICT(cid) DO UPDATE SET value=excluded.value WHERE value<>excluded.value', [id, draft ?? '']);
    const previous: any[] = [], changed: any[] = [], added: any[] = [];
    let rebuild = false;
    for (const message of messages) {
      const prior = loaded?.messages.get(message.id);
      if (prior === encode(message)) continue;
      const existing = this.db.query<{ seq: number }, [string, string]>('SELECT seq FROM messages WHERE cid=? AND id=?').get(id, message.id);
      if (existing) {
        if (!prior) throw conflict();
        previous.push(JSON.parse(prior)); changed.push(message);
        for (const table of ['runs','run_items','bodies','searchable']) this.db.run(`DELETE FROM ${table} WHERE cid=? AND seq=?`, [id, existing.seq]);
        rebuild = true;
      } else added.push(message);
      this.putMessage(id, existing?.seq ?? ++total, message, generation);
      if (!rebuild) this.record(stats, message);
    }
    if (rebuild) {
      for (const key of Object.keys(stats)) Reflect.deleteProperty(stats, key);
      stats.incomplete = 0;
      for (const stored of this.db.query<JsonRow, [string]>('SELECT preview AS value FROM messages WHERE cid=? ORDER BY seq').iterate(id)) this.record(stats, parse(stored));
    }
    for (const receipt of submittedReceipts({ messages: [...changed, ...added] })) {
      this.db.run('INSERT INTO deliveries VALUES (?,?,?) ON CONFLICT(cid,id) DO NOTHING', [id, receipt.receiptId, encode(receipt)]);
    }
    const oldOps: any[] = [], changedOps: any[] = [];
    for (const op of operations) {
      const prior = loaded?.operations.get(op.key), value = encode(op);
      if (prior === value) continue;
      if (prior) oldOps.push(JSON.parse(prior));
      changedOps.push(op);
      const { key, kind, status, stage, notAccepted, error, recoveryNotice, input } = op;
      const preview = encode({ key, kind, status, stage, notAccepted, error, recoveryNotice,
        input: ['prepared','unknown','unconfirmed'].includes(status) ? input : undefined });
      this.db.run(`INSERT INTO operations VALUES (?,?,?,?,?) ON CONFLICT(cid,key) DO UPDATE SET status=excluded.status,value=excluded.value,preview=excluded.preview`,
        [id, key, status, value, preview]);
    }
    this.db.run('UPDATE conversations SET value=?,total=?,generation=?,stats=? WHERE id=?', [encode(meta), total, generation, encode(stats), id]);
    this.db.run('DELETE FROM changes WHERE cid=? AND generation<=?', [id, generation - 512]);
    const prior = row && parse(row);
    const before = prior && { ...prior, messages: previous, operations: oldOps, queue: { paused: prior.queuePaused } };
    const request = c.delegation?.requestKey;
    if (request && !loaded?.metadataOnly && (active?.key === request || added.some(m => m.run?.key === request) || changedOps.some(op => op.key === request))) {
      const prompt = this.db.query<JsonRow, [string, string]>('SELECT preview AS value FROM messages WHERE cid=? AND id=?').get(id, request);
      const projection = projectDelegation({ ...c, messages: prompt ? [parse(prompt), ...messages] : messages });
      this.db.run('INSERT INTO child_previews VALUES (?,?) ON CONFLICT(cid) DO UPDATE SET value=excluded.value', [id, encode(projection)]);
    }
    const updated = new Set(changedOps);
    const relevant = operations.filter((op: any) => updated.has(op) || op.key === before?.active?.key || !['succeeded','rejected','failed'].includes(op.status));
    return { before, after: { ...c, messages: [...changed, ...added], operations: relevant }, added,
      commit: () => this.track(c, generation, !!loaded?.metadataOnly) };
  }
  activePreview(id: string) {
    const row = this.db.query<JsonRow, [string]>('SELECT value FROM live_previews WHERE cid=?').get(id);
    return row && parse(row);
  }
  page(id: string, args: WindowRequest, key?: string): StoredPage {
    const row = this.require(id), c = parse(row), stats: Stats = JSON.parse(row.stats);
    const { start, limit, forward } = bounds(args, row.total);
    using rows = this.db.prepare<{ seq: number; revision: number; preview: string }, [string, number, number]>(
      `SELECT seq,revision,preview FROM messages WHERE cid=? AND seq ${forward ? '>=' : '<='} ? ORDER BY seq ${forward ? 'ASC' : 'DESC'} LIMIT ?`);
    const entries: StoredPage['entries'] = [];
    c.messages = [];
    let size = 0;
    for (const entry of rows.iterate(id, start, limit)) {
      const bytes = Buffer.byteLength(entry.preview);
      size += bytes;
      if (size > 1024 * 1024 && entries.length) break;
      c.messages.push(JSON.parse(entry.preview));
      entries.push({ version: `${entry.seq}:${entry.revision}`, bytes });
    }
    c.draft = this.draft(id);
    this.auxiliary(c, false);
    if (c.active) c.active = this.activePreview(id);
    c.operations = this.db.query<JsonRow, [string, string, string, string, string | null]>(`SELECT preview AS value FROM operations WHERE cid=? AND rowid IN (
      SELECT rowid FROM (SELECT rowid FROM operations WHERE cid=? ORDER BY rowid DESC LIMIT 100)
      UNION SELECT rowid FROM operations WHERE cid=? AND status NOT IN ('succeeded','failed','rejected')
      UNION SELECT rowid FROM operations WHERE cid=? AND key=?) ORDER BY rowid`).all(id, id, id, id, key ?? null).map(parse);
    c.generation = row.generation;
    if (args.sinceGeneration !== undefined) {
      const since = args.sinceGeneration;
      if (!Number.isSafeInteger(since) || since < 0 || since > row.generation || since < row.generation - 512) c.reset = true;
      else {
        const changes = this.db.query<{ seq: number }, [string, number]>(
          'SELECT DISTINCT seq FROM changes WHERE cid=? AND generation>? LIMIT 101').all(id, since);
        if (changes.length > 100) c.reset = true;
        else c.changedSeqs = changes.map(change => change.seq);
      }
    }
    c.latestCompletedReply = stats.latest ?? null;
    c.unread = !!stats.latest && c.readReplyId !== stats.latest.id;
    const live = providerTelemetry({ ...c, messages: [] });
    c.usageSummary = { complete: !stats.incomplete && live.complete,
      cost: stats.cost === undefined && live.cost === undefined ? undefined : (stats.cost ?? 0) + (live.cost ?? 0),
      context: live.context ?? (!c.active?.compactions?.some((entry: {state: string}) => entry.state === 'completed') && stats.contextId === c.context?.contextId ? stats.context : undefined) };
    return { conversation: c as Conversation, total: row.total, entries, start, forward, known: args.known };
  }
}
