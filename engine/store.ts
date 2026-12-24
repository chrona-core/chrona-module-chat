import { Database } from 'bun:sqlite';
import { mkdirSync, writeFileSync, readFileSync, unlinkSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { defaultConfirmationTimeoutSeconds, validateTools } from '../tool-selection';
import { Observations } from '../observations';
import { confirmedCancellation } from '../view-types';
import { sameWorkspace } from '../projects';
import { History } from './history';
import { latestSubagents } from '../subagent-projections';
import type { Conversation, ConversationWorkspace, Project, ProjectBinding } from '../view-types';
import { hasCompletedReply, searchConversations } from './conversation-list';
import type { DelegatedConversation, Delegation } from './delegations';
export type Call = (target: any, args?: any, options?: any) => Promise<any>;
export const now = () => new Date().toISOString();
export const stable = (x: any): string => JSON.stringify(x);
export const pending = (op: any) => !['succeeded', 'rejected', 'failed'].includes(op.status);
const defaultTitle = '新会话';
const activeRunFilter = "json_type(value,'$.active.runId')='text' OR json_extract(value,'$.active.key')=json_extract(value,'$.delegation.requestKey')";
export type ConversationOrigin = { moduleId: string; name: string };
export type ChannelImage = { name: string; mime: string; base64: string };
type UploadImage = { name: string; mime: string; bytes: Buffer };
export const digest = (value: string) => createHash('sha256').update(value).digest('hex');
function conversationTitle(conversation: { title: string; titleExplicit?: boolean; messages: { role: string; text?: string }[] }) {
  if (conversation.title !== defaultTitle || conversation.titleExplicit) return conversation.title;
  const firstText = conversation.messages.find(message => message.role === 'user' && message.text?.trim())?.text;
  if (!firstText) return defaultTitle;
  const characters = Array.from(firstText.trim().replace(/\s+/gu, ' '));
  return characters.length > 60 ? `${characters.slice(0, 59).join('').trimEnd()}…` : characters.join('');
}
type TranscriptRecord = { id?: string; [field: string]: unknown };
function taskNotice(before: Conversation, next: Conversation) {
  const run = next.messages.length > before.messages.length ? next.messages.at(-1)?.run : undefined;
  if (run && confirmedCancellation(run)) return;
  const unknown = next.operations.findLast(op => ['unknown', 'unconfirmed', 'version-blocked'].includes(op.status));
  if (unknown && !before.operations.some(op => op.key === unknown.key && op.status === unknown.status))
    return { key: 'check:' + digest(unknown.key), title: '对话请求待核对' };
  if (next.queue?.paused && next.queue.items.length && !before.queue?.paused && next.queue.error)
    return { key: 'queue:' + next.queue.version, title: '对话队列异常暂停' };
  if (!run?.runId || run.stopRequested) return;
  if (run.executionError || run.error) return { key: 'failed:' + run.runId, title: '对话执行未完成' };
  if (next.notifyCompletion && !next.queue?.items.length && run.observedStatus === 'finished')
    return { key: 'finished:' + run.runId, title: '对话执行已完成' };
}

export class ConversationStore {
  db: Database;
  history: History;
  version = '';
  moduleId = '';
  observations: Observations;
  onQueueReady?: (id: string) => void;
  onTaskNotice?: (id: string, key: string, title: string) => void;
  onCompletedReply?: (id: string) => void;
  onDelegationChanged?: (parentId: string) => void;
  constructor(public data: string, public content: string, public call: Call, private contentRoot = content) {
    mkdirSync(data, { recursive: true }); mkdirSync(content, { recursive: true });
    this.db = new Database(join(data, 'chat.sqlite'));
    try { this.history = new History(this.db); }
    catch (error) { this.db.close(); throw error; }
    this.db.run('PRAGMA journal_mode=WAL');
    this.db.run(`CREATE INDEX IF NOT EXISTS child_runs ON conversations(json_extract(value,'$.delegation.parentConversationId'),json_extract(value,'$.delegation.parentRunId'))`);
    this.db.run(`CREATE INDEX IF NOT EXISTS conversations_active_runs ON conversations(id) WHERE ${activeRunFilter}`);
    this.db.run(`CREATE INDEX IF NOT EXISTS conversations_delegation_parent ON conversations(json_extract(value,'$.delegation.parentConversationId'))
      WHERE json_extract(value,'$.delegation.parentConversationId') IS NOT NULL`);
    this.db.run('CREATE TABLE IF NOT EXISTS worktree_requests (request_key TEXT PRIMARY KEY, intent TEXT NOT NULL)');
    this.db.run('CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, value TEXT NOT NULL)');
    this.db.run('CREATE TABLE IF NOT EXISTS create_requests (request_key TEXT PRIMARY KEY, empty_tools INTEGER NOT NULL, conversation_id TEXT NOT NULL)');
    this.observations = new Observations(this.db, () => ({ moduleId: this.moduleId, hash: this.version }));
  }
  save(c: any) {
    let parentToRefresh: string | undefined;
    let notice: { key: string; title: string } | undefined;
    const change = this.db.transaction(() => {
      const row = this.history.header(c.id);
      c.readReplyId = row ? JSON.parse(row.value).readReplyId : null;
      c.title = conversationTitle(c);
      c.updatedAt = now();
      const delta = this.history.persist(c);
      const { before, after } = delta;
      this.observations.saved(before, after);
      if (before && this.onTaskNotice && !c.archived && !c.origin && !c.delegation) notice = taskNotice(before, after);
      const delegation = c.delegation as Delegation | undefined;
      if (delegation && (before?.active?.key === delegation.requestKey || c.active?.key === delegation.requestKey)) {
        parentToRefresh = delegation.parentConversationId;
      }
      return delta;
    }).immediate();
    change.commit();
    const appendedReply = change.added.some(hasCompletedReply);
    if (c.queue?.items.length && !c.queue.paused && !c.active && !c.operations.some(pending)) this.onQueueReady?.(c.id);
    if (notice) this.onTaskNotice?.(c.id, notice.key, notice.title);
    if (appendedReply) this.onCompletedReply?.(c.id);
    if (parentToRefresh) this.onDelegationChanged?.(parentToRefresh);
    return c;
  }
  markRead(id: string, replyId: string) {
    if (typeof id !== 'string' || !id || id.length > 128 || typeof replyId !== 'string' || !replyId || replyId.length > 128) {
      throw Object.assign(new Error('无效的会话或回复标识'), { code: 'invalid' });
    }
    return this.db.transaction(() => {
      const row = this.history.header(id);
      const position = this.db.query<{ seq: number }, [string, string | null]>('SELECT seq FROM messages WHERE cid=? AND id=? AND completed=1');
      const viewed = position.get(id, replyId);
      if (!row || !viewed) throw Object.assign(new Error('对话中没有这条已归档的回复'), { code: 'not_found' });
      const baseline = JSON.parse(row.value).readReplyId;
      const changed = viewed.seq > (position.get(id, baseline)?.seq ?? 0);
      if (changed) this.db.query("UPDATE conversations SET value=json_set(value,'$.readReplyId',?) WHERE id=?").run(replyId, id);
      return { id, changed, unread: JSON.parse(row.stats).latest?.id !== (changed ? replyId : baseline) };
    }).immediate();
  }
  get(id: string) { return this.history.load(id); }
  work(id: string, key?: string) { return this.history.load(id, 'work', key); }
  metadata(id: string) { return this.history.load(id, 'metadata'); }
  requestStatus(requestId: string, sharedOnly: boolean) {
    if (typeof requestId !== 'string' || !requestId || requestId.length > 128) throw Error('原请求标识无效');
    const rows = this.db.query<{ id: string }, [string]>(
      "SELECT cid AS id FROM operations WHERE key=? AND json_extract(value,'$.kind') IN ('send','message')").all(requestId);
    const matches = rows.filter(row => !sharedOnly || this.observations.admission(row.id));
    if (matches.length !== 1) return { found: false, ambiguous: matches.length > 1 };
    const c = this.work(matches[0]!.id, requestId), op = c.operations.find((value: any) => value.key === requestId);
    const request = c.messages.find((message: any) => message.role === 'user' && message.id === requestId);
    const runId = op.kind === 'send' ? op.output?.runId ?? (c.active?.key === requestId ? c.active.runId : undefined) : op.args?.runId;
    const reply = runId && this.history.message(c.id, runId);
    const active = c.active && (c.active.key === requestId || !!runId && c.active.runId === runId) ? c.active : null;
    const run = active ?? reply?.run;
    return { found: true, conversationId: c.id, requestRecorded: !!request, commandState: op.status,
      execution: runId || active ? { runId: runId ?? null, state: run?.accessBlocked ? 'unknown' : run?.observedStatus ?? run?.status ?? null,
        terminalConfirmed: !!reply && !active, stopConfirmed: run?.stopConfirmed === true } : null,
      replyGenerated: op.kind === 'send' && !!reply && (typeof reply.text === 'string' && !!reply.text.trim() ||
        !!run?.transcript?.some((entry: TranscriptRecord) => entry.kind === 'text' && entry.thinking !== true && typeof entry.text === 'string' && entry.text.trim())) };
  }
  private *conversationRows() {
    const children = this.db.query<{ id: string; waiting: number; running: number }, []>(`SELECT json_extract(value,'$.delegation.parentConversationId') AS id,
      NOT COALESCE(json_extract(value,'$.active.stopRequested'),0) AND EXISTS (
        SELECT 1 FROM json_each(conversations.value,'$.active.interactions') WHERE json_extract(json_each.value,'$.status')='pending') AS waiting,
      json_type(value,'$.active.runId')='text' AND COALESCE(json_extract(value,'$.active.observedStatus'),json_extract(value,'$.active.status'),'') != 'queued'
        AND json_extract(value,'$.active.executionError') IS NULL AS running
      FROM conversations WHERE json_extract(value,'$.active.key')=json_extract(value,'$.delegation.requestKey')
      AND NOT COALESCE(json_extract(value,'$.active.ended'),0)`).all();
    const parentsWaiting = new Set(children.filter(child => child.waiting).map(child => child.id));
    const parentsRunning = new Set(children.filter(child => child.running).map(child => child.id));
    for (const row of this.db.query<{ value: string; stats: string; total: number }, []>("SELECT value,stats,total FROM conversations WHERE json_type(value,'$.delegation') IS NULL").iterate()) {
      const conversation = JSON.parse(row.value) as Conversation & { readReplyId?: string | null; queuePaused: boolean };
      const stats = JSON.parse(row.stats);
      conversation.operations = this.db.query<{ status: string }, [string]>("SELECT status FROM operations WHERE cid=? AND status NOT IN ('succeeded','failed','rejected')").all(conversation.id) as Conversation['operations'];
      const { messages, operations, active, deliveries: _deliveries, context: _context, attachments: _attachments,
        queuePaused, settings: _settings, readReplyId: _readReplyId, ...c } = conversation;
      const lastRun = stats.lastRun;
      const tasks = new Map(Object.entries(stats.tasks ?? {}));
      for (const item of latestSubagents([active]).values()) if (item.execution === 'provider') tasks.set(item.id, item.status);
      const providerTasks = [...tasks.values()].map(status => ({ status }));
      const waiting = parentsWaiting.has(c.id) || active?.interactions?.some(item => item.status === 'pending') === true || providerTasks.some(item => item.status === 'waiting');
      const running = parentsRunning.has(c.id) || !!(active && !active.ended && !active.executionError && !active.error) ||
        operations?.some(pending) === true || providerTasks.some(item => item.status === 'running');
      const latest = active ?? lastRun;
      const failed = latest && (latest.error || (latest.executionError && !confirmedCancellation(latest)));
      const runState = waiting ? 'waiting' as const : running ? 'running' as const : failed ? 'error' as const : undefined;
      const latestCompletedReply = stats.latest;
      const unread = !!latestCompletedReply && latestCompletedReply.id !== _readReplyId;
      const needsCheck = operations?.some(op => ['unknown', 'unconfirmed', 'version-blocked'].includes(op.status));
      const summary = { ...c, ...(_settings?.providerId && { providerId: _settings.providerId }), ...(queuePaused && { queuePaused }), ...(needsCheck && { needsCheck }), messageCount: row.total,
        ...(runState ? { runState } : {}), ...(unread ? { unread } : {}) };
      yield { summary, conversation, contains: (query: string) => this.history.contains(c.id, query), completedAt: latestCompletedReply?.at ?? null };
    }
  }
  list() {
    return Array.from(this.conversationRows(), row => row.summary)
      .sort((a, b) => Number(b.pinned) - Number(a.pinned) || (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));
  }
  search(args: Record<string, unknown>) {
    return searchConversations(args, this.conversationRows());
  }
  projects(): Project[] {
    return this.db.query<{ value: string }, []>('SELECT value FROM projects').all().map(row => JSON.parse(row.value))
      .sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || a.name.localeCompare(b.name));
  }
  project(id: string): Project {
    const row = this.db.query<{ value: string }, [string]>('SELECT value FROM projects WHERE id=?').get(id);
    if (!row) throw Error('项目不存在');
    return JSON.parse(row.value);
  }
  private saveProject(project: Project) {
    this.db.run('INSERT OR REPLACE INTO projects VALUES (?,?)', [project.id, stable(project)]);
    return project;
  }
  private projectConversations(project: Project, attach: boolean, archive = false) {
    const rows = this.db.query<{ value: string }, []>("SELECT value FROM conversations WHERE json_type(value,'$.workspace')='object'").all();
    for (const row of rows) {
      const conversation = this.metadata(JSON.parse(row.value).id);
      const workspace = conversation.workspace as ConversationWorkspace;
      if (attach ? workspace.projectId === null && sameWorkspace(project.binding, workspace) : workspace.projectId === project.id) {
        workspace.projectId = attach ? project.id : null;
        if (archive) conversation.archived = true;
        conversation.revision++;
        this.save(conversation);
      }
    }
  }
  createProject(binding: ProjectBinding, name?: string) {
    return this.db.transaction(() => {
      const existing = this.projects().find(project => !project.archived && sameWorkspace(project.binding, binding));
      const project = existing ?? this.saveProject({ id: randomUUID(), name: name?.trim() || binding.path.split(/[\\/\\\\]/).filter(Boolean).at(-1)?.slice(0, 120) || binding.path,
        binding, createdAt: now(), updatedAt: now() });
      this.projectConversations(project, true);
      return project;
    }).immediate();
  }
  updateProject(id: string, patch: Partial<Pick<Project, 'name' | 'pinned' | 'archived' | 'defaults' | 'allowDelegation'>>) {
    return this.db.transaction(() => {
      const project = this.project(id);
      if (patch.archived === false && this.projects().some(other => other.id !== id && !other.archived && sameWorkspace(project.binding, other.binding))) throw Error('该目录已有项目');
      return this.saveProject({ ...project, ...patch, updatedAt: now() });
    }).immediate();
  }
  removeProject(id: string, archive = false) {
    return this.db.transaction(() => {
      this.projectConversations(this.project(id), false, archive);
      this.db.run('DELETE FROM projects WHERE id=?', [id]);
      return { id };
    }).immediate();
  }
  readyQueues() {
    return this.db.query<{ id: string }, []>(`SELECT id FROM conversations WHERE EXISTS (
      SELECT 1 FROM queues q WHERE q.cid=conversations.id AND json_array_length(q.value,'$.items')>0)
      AND NOT json_extract(value,'$.queuePaused') AND json_extract(value,'$.active') IS NULL
      OR (json_extract(value,'$.active.key') GLOB 'queued:*' AND json_extract(value,'$.active.runId') IS NULL
          AND EXISTS (SELECT 1 FROM operations op WHERE op.cid=conversations.id
            AND op.key=json_extract(conversations.value,'$.active.key') AND op.status='prepared'))`).all();
  }
  activeRuns() {
    return this.db.query<{ id: string; active: string; delegation: string | null }, []>(`SELECT id, json_extract(value,'$.active') AS active,
      CASE WHEN json_extract(value,'$.active.key')=json_extract(value,'$.delegation.requestKey') THEN json_extract(value,'$.delegation') END AS delegation
      FROM conversations WHERE ${activeRunFilter}`)
      .all().map(row => ({ id: row.id, active: JSON.parse(row.active) as NonNullable<Conversation['active']>,
        delegation: row.delegation ? JSON.parse(row.delegation) as Delegation : null }));
  }
  activeConversationForRun(runId: string) {
    return this.db.query<{ value: string }, [string]>("SELECT value FROM conversations WHERE json_extract(value,'$.active.runId')=?")
      .get(runId);
  }
  childPreviews(parentId: string, runIds: string[]): DelegatedConversation[] {
    if (!runIds.length) return [];
    return this.db.query<{value: string; preview: string}, [string, string]>(`SELECT c.value,p.value AS preview
      FROM conversations c JOIN child_previews p ON p.cid=c.id
      WHERE json_extract(c.value,'$.delegation.parentConversationId')=?
      AND json_extract(c.value,'$.delegation.parentRunId') IN (SELECT value FROM json_each(?))
      ORDER BY json_extract(c.value,'$.delegation.deadlineAt'),c.rowid`).all(parentId, JSON.stringify(runIds))
      .map(row => ({ ...JSON.parse(row.value), childPreview: JSON.parse(row.preview) }));
  }
  delegatedChildren(parentId: string, runId?: string): DelegatedConversation[] {
    return this.db.query<{ value: string }, [string, string | null, string | null]>(`SELECT value FROM conversations
      WHERE json_extract(value,'$.delegation.parentConversationId')=? AND (? IS NULL OR json_extract(value,'$.delegation.parentRunId')=?)
      ORDER BY json_extract(value,'$.delegation.deadlineAt'), rowid`).all(parentId, runId ?? null, runId ?? null).map(row => this.get(JSON.parse(row.value).id));
  }
  markChildStops(parentRunId: string) {
    return this.db.query<{ id: string }, [string]>(`UPDATE conversations SET generation=generation+1,value=json_set(value,'$.delegation.stopReason','parent')
      WHERE json_extract(value,'$.delegation.parentRunId')=? AND json_type(value,'$.delegation.stopReason') IS NULL
      AND json_extract(value,'$.active.key')=json_extract(value,'$.delegation.requestKey')
      AND NOT COALESCE(json_extract(value,'$.active.ended'),0) RETURNING id`).all(parentRunId);
  }
  delegatedConversation(id: string | null, runId: string | null) {
    const row = this.db.query<{ value: string }, [string | null, string | null]>(`SELECT value FROM conversations AS c
      WHERE json_type(c.value,'$.delegation')='object' AND (c.id=? OR EXISTS (SELECT 1 FROM operations AS op
        WHERE op.cid=c.id AND op.key=json_extract(c.value,'$.delegation.requestKey') AND json_extract(op.value,'$.output.runId')=?))`).get(id, runId);
    return row ? this.get(JSON.parse(row.value).id) as DelegatedConversation : null;
  }
  created(requestKey: string, emptyTools = false) {
    if (typeof requestKey !== 'string' || !requestKey.trim() || requestKey.length > 128) throw Error('新建会话需要1至128字符的稳定requestKey');
    const prior = this.db.query('SELECT empty_tools, conversation_id FROM create_requests WHERE request_key=?').get(requestKey) as any;
    if (!prior) return null;
    if (!!prior.empty_tools !== emptyTools) throw Error('同一新建requestKey不能更改工具模式');
    // Keep the receipt after deletion: an old retry must never resurrect a conversation.
    try { return this.get(prior.conversation_id); } catch { throw Error('此新建请求对应的会话已删除，请使用新的requestKey'); }
  }
  create(providerId = '', tools: any[] = [], requestKey?: string, emptyTools = false, autoTools = false, origin?: ConversationOrigin, workspace?: ConversationWorkspace, defaults?: Project['defaults']) {
    return this.db.transaction(() => {
      if (requestKey !== undefined) { const prior = this.created(requestKey, emptyTools); if (prior) return prior; }
      validateTools(tools);
      if (workspace?.projectId) {
        const project = this.project(workspace.projectId);
        if (project.archived || !sameWorkspace(project.binding, workspace)) throw Error('项目不可用');
      }
      const c = this.save({ id: randomUUID(), ...(origin ? { origin } : {}), ...(workspace ? { workspace } : {}), title: defaultTitle, pinned: false, archived: false, draft: '', attachments: [], autoTools, settings: { providerId, model: defaults?.model ?? '', thinking: defaults?.thinking ?? '', tools: structuredClone(tools) }, context: null, active: null, messages: [], operations: [], deliveries: [], revision: 0 });
      if (requestKey !== undefined) this.db.query('INSERT INTO create_requests VALUES (?,?,?)').run(requestKey, Number(emptyTools), c.id);
      return c;
    }).immediate();
  }
  draft(id: string, patch: any, revision: number) {
    const c = this.metadata(id);
    if (!Number.isInteger(revision) || c.revision !== revision) throw Error('草稿已在其他窗口更新，请核对后编辑');
    if (typeof patch.draft === 'string') c.draft = patch.draft;
    if (patch.settings) {
      const s = patch.settings;
      if (!['providerId', 'model', 'thinking'].every(k => typeof s[k] === 'string') || !Array.isArray(s.tools)) throw Error('无效的会话设置');
      validateTools(s.tools);
      if (s.confirmationTimeoutSeconds !== undefined && (s.confirmationTimeoutSeconds % 60 !== 0 || s.confirmationTimeoutSeconds < 60 || s.confirmationTimeoutSeconds > 86_400)) throw Error('工具确认等待时间须为 1 至 1440 的整数分钟');
      if (s.confirmTools !== undefined && (!s.confirmTools || typeof s.confirmTools !== 'object' || Array.isArray(s.confirmTools) ||
        Object.values(s.confirmTools).some(fields => fields !== false && (!Array.isArray(fields) || fields.length > 16 || fields.some(field => typeof field !== 'string' || !field.length || field.length > 100))))) throw Error('无效的工具确认设置');
      if (patch.autoTools === false || stable(c.settings.tools) !== stable(s.tools)) c.autoTools = false;
      if (c.queue?.items.length && (stable(c.settings) !== stable(s) || patch.autoTools === false)) {
        c.queue.paused = true;
        c.queue.version++;
      }
      c.settings = s;
    }
    c.revision++;
    return this.save(c);
  }
  edit(id: string, patch: any) {
    const c = this.metadata(id);
    for (const k of ['title', 'pinned', 'archived', 'notifyCompletion']) if (k in patch) {
      if (k === 'title' && (typeof patch[k] !== 'string' || !patch[k].trim() || patch[k].length > 120)) throw Error('名称须为1至120个字符');
      if (k !== 'title' && typeof patch[k] !== 'boolean') throw Error('标记须为布尔值');
      c[k] = patch[k];
      if (k === 'title') c.titleExplicit = true;
    }
    return this.save(c);
  }
  delete(id: string, confirmed: boolean) {
    const c = this.metadata(id);
    if (!confirmed) throw Error('需要确认删除');
    if (c.active || c.operations.some(pending)) throw Object.assign(Error('任务或请求尚未确认，暂不能删除'), { code: 'conflict' });
    const archived = this.db.query<{value: string}, [string]>('SELECT value FROM attachments WHERE cid=?').all(id);
    const files = new Set([...c.attachments, ...archived.map(file => JSON.parse(file.value))].map((a: any) => a.file));
    for (const file of files) { try { unlinkSync(join(this.content, String(file))); } catch (e: any) { if (e.code !== 'ENOENT') throw e; } }
    return this.db.transaction(() => {
      this.db.query('DELETE FROM conversations WHERE id=?').run(id);
      this.observations.deleted(id);
      return { deleted: id };
    }).immediate();
  }
  protected storeImage(args: ChannelImage | UploadImage, id: string = randomUUID()) {
    const types: any = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
    if (!types[args.mime]) throw Error('仅支持 PNG、JPEG、GIF、WebP；PDF 不支持自动解析');
    const bytes = 'bytes' in args ? args.bytes : Buffer.from(args.base64, 'base64');
    if (!bytes.length || bytes.length > 2 * 1024 * 1024) throw Error('单张图片须小于2MiB');
    const magic = (args.mime === 'image/png' && [137, 80, 78, 71, 13, 10, 26, 10].every((byte, index) => bytes[index] === byte)) || (args.mime === 'image/jpeg' && bytes[0] === 255 && bytes[1] === 216) || (args.mime === 'image/gif' && bytes.toString('ascii', 0, 3) === 'GIF') || (args.mime === 'image/webp' && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP');
    if (!magic) throw Error('图片内容与格式不匹配');
    const file = id + '.' + types[args.mime];
    const path = join(this.content, file);
    writeFileSync(path, new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength), { mode: 0o600 });
    return { id, file, ref: 'chat/' + relative(this.contentRoot, path).split(sep).join('/'), name: String(args.name).slice(0, 200), mime: args.mime, size: bytes.length };
  }
  upload(id: string, args: ChannelImage | UploadImage) {
    const c = this.metadata(id);
    if (c.attachments.length >= 10) throw Error('最多10个附件');
    c.attachments.push(this.storeImage(args));
    c.revision++;
    return this.save(c);
  }
  detach(id: string, attachmentId: string) {
    const c = this.metadata(id), a = c.attachments.find((a: any) => a.id === attachmentId);
    if (!a) return c;
    if (c.operations.some((o: any) => o.kind === 'send' && pending(o) && o.snapshot?.attachments?.some((x: any) => x.id === a.id))) throw Error('待确认的发送仍引用此图片，请先核对请求');
    c.attachments = c.attachments.filter((x: any) => x.id !== attachmentId);
    unlinkSync(join(this.content, a.file)); c.revision++;
    return this.save(c);
  }
  imageFile(id: string, attachmentId: string) {
    const c = this.metadata(id);
    const stored = this.db.query<{value: string}, [string, string]>('SELECT value FROM attachments WHERE cid=? AND id=?').get(id, attachmentId);
    const a = c.attachments.find((file: any) => file.id === attachmentId) ?? (stored && JSON.parse(stored.value));
    if (!a) throw Object.assign(new Error('附件不属于此会话'), { code: 'not_found' });
    return { mime: a.mime as string, path: join(this.content, a.file) };
  }
  image(id: string, attachmentId: string) {
    const { mime, path } = this.imageFile(id, attachmentId);
    return { mime, base64: readFileSync(path).toString('base64') };
  }
  newContext(id: string, confirmed: boolean) {
    const c = this.work(id);
    if (!confirmed || c.active || c.operations.some(pending)) throw Error('仍有未确认执行，不能切换上下文');
    if (c.queue?.items.length) { c.queue.paused = true; c.queue.version++; }
    c.context = null; c.contextNotice = '已显式开始新执行上下文，保留 Chat 消息；旧 Provider 上下文不会续接。';
    return this.save(c);
  }
  close() { this.db.close(); }
}
