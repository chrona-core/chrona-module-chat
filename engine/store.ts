import { Database } from 'bun:sqlite';
import { mkdirSync, writeFileSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { defaultConfirmationTimeoutSeconds, validateTools } from '../tool-selection';
import { Observations } from '../observations';
import { sameWorkspace } from '../projects';
import type { Conversation, ConversationWorkspace, Project, ProjectBinding } from '../view-types';
export type Call = (target: any, args?: any, options?: any) => Promise<any>;
export const now = () => new Date().toISOString();
export const stable = (x: any): string => JSON.stringify(x);
export const pending = (op: any) => !['succeeded', 'rejected', 'failed'].includes(op.status);
const defaultTitle = '新会话';
export type ConversationOrigin = { moduleId: string; name: string };
export type ChannelImage = { name: string; mime: string; base64: string };
export const digest = (value: string) => createHash('sha256').update(value).digest('hex');
function conversationTitle(conversation: { title: string; titleExplicit?: boolean; messages: { role: string; text?: string }[] }) {
  if (conversation.title !== defaultTitle || conversation.titleExplicit) return conversation.title;
  const firstText = conversation.messages.find(message => message.role === 'user' && message.text?.trim())?.text;
  if (!firstText) return defaultTitle;
  const characters = Array.from(firstText.trim().replace(/\s+/gu, ' '));
  return characters.length > 60 ? `${characters.slice(0, 59).join('').trimEnd()}…` : characters.join('');
}
type TranscriptRecord = { id?: string; [field: string]: unknown };
export class ConversationStore {
  db: Database;
  version = '';
  moduleId = '';
  observations: Observations;
  constructor(public data: string, public content: string, public call: Call) {
    mkdirSync(data, { recursive: true }); mkdirSync(content, { recursive: true });
    this.db = new Database(join(data, 'chat.sqlite'));
    this.db.run('PRAGMA journal_mode=WAL');
    this.db.run('CREATE TABLE IF NOT EXISTS conversations (id TEXT PRIMARY KEY, value TEXT NOT NULL)');
    this.db.run('CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, value TEXT NOT NULL)');
    this.db.run('CREATE TABLE IF NOT EXISTS create_requests (request_key TEXT PRIMARY KEY, empty_tools INTEGER NOT NULL, conversation_id TEXT NOT NULL)');
    this.observations = new Observations(this.db, () => ({ moduleId: this.moduleId, hash: this.version }));
  }
  save(c: any) {
    return this.db.transaction(() => {
      const row = this.db.query('SELECT value FROM conversations WHERE id=?').get(c.id) as any;
      const before = row ? JSON.parse(row.value) : null;
      c.title = conversationTitle(c);
      c.updatedAt = now();
      this.db.query('INSERT OR REPLACE INTO conversations VALUES (?,?)').run(c.id, stable(c));
      this.observations.saved(before, c);
      return c;
    }).immediate();
  }
  get(id: string) {
    const row = this.db.query('SELECT value FROM conversations WHERE id=?').get(id) as any;
    if (!row) throw Object.assign(new Error('会话不存在'), { code: 'not_found' });
    const c = JSON.parse(row.value);
    c.title = conversationTitle(c);
    return c;
  }
  requestStatus(requestId: string, sharedOnly: boolean) {
    if (typeof requestId !== 'string' || !requestId || requestId.length > 128) throw Error('原请求标识无效');
    const rows = this.db.query<{ id: string; value: string }, [string]>(`SELECT c.id,c.value FROM conversations AS c WHERE EXISTS (
      SELECT 1 FROM json_each(c.value,'$.operations') AS op
      WHERE json_extract(op.value,'$.key')=? AND json_extract(op.value,'$.kind') IN ('send','message'))`).all(requestId);
    const matches = rows.filter(row => !sharedOnly || this.observations.admission(row.id));
    if (matches.length !== 1) return { found: false, ambiguous: matches.length > 1 };
    const c = JSON.parse(matches[0]!.value), op = c.operations.find((value: any) => value.key === requestId);
    const request = c.messages.find((message: any) => message.role === 'user' && message.id === requestId);
    const runId = op.kind === 'send' ? op.output?.runId ?? (c.active?.key === requestId ? c.active.runId : undefined) : op.args?.runId;
    const reply = runId && c.messages.find((message: any) => message.role === 'assistant' && message.run?.runId === runId);
    const active = c.active && (c.active.key === requestId || !!runId && c.active.runId === runId) ? c.active : null;
    const run = active ?? reply?.run;
    return { found: true, conversationId: c.id, requestRecorded: !!request, commandState: op.status,
      execution: runId || active ? { runId: runId ?? null, state: run?.accessBlocked ? 'unknown' : run?.observedStatus ?? run?.status ?? null,
        terminalConfirmed: !!reply && !active, stopConfirmed: run?.stopConfirmed === true } : null,
      replyGenerated: op.kind === 'send' && !!reply && (typeof reply.text === 'string' && !!reply.text.trim() ||
        !!run?.transcript?.some((entry: TranscriptRecord) => entry.kind === 'text' && typeof entry.text === 'string' && entry.text.trim())) };
  }
  list() {
    return (this.db.query('SELECT value FROM conversations').all() as any[]).map(r => JSON.parse(r.value))
      .map(({ messages, operations, active, deliveries: _deliveries, context: _context, attachments: _attachments, draft: _draft, settings: _settings, ...c }) => {
        const lastRun = messages.at(-1)?.run;
        const waiting = active?.interactions?.some((item: any) => item.status === 'pending') === true;
        const running = !!(active && !active.ended && !active.executionError && !active.error) || operations?.some(pending) === true;
        const failed = !!(active?.executionError || active?.error || (!active && (lastRun?.executionError || lastRun?.error)));
        const runState = waiting ? 'waiting' as const : running ? 'running' as const : failed ? 'error' as const : undefined;
        return { ...c, title: conversationTitle({ ...c, messages }), messageCount: messages.length, ...(runState ? { runState } : {}) };
      })
      .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt.localeCompare(a.updatedAt));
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
      const conversation = JSON.parse(row.value);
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
  updateProject(id: string, patch: Partial<Pick<Project, 'name' | 'pinned' | 'archived' | 'defaults'>>) {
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
  activeRuns() {
    return this.db.query<{ id: string; value: string }, []>(
      "SELECT id, json_extract(value,'$.active') AS value FROM conversations WHERE json_type(value,'$.active.runId')='text'",
    ).all().map(row => ({ id: row.id, active: JSON.parse(row.value) as NonNullable<Conversation['active']> }));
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
    const c = this.get(id);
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
      c.settings = s;
    }
    c.revision++;
    return this.save(c);
  }
  edit(id: string, patch: any) {
    const c = this.get(id);
    for (const k of ['title', 'pinned', 'archived']) if (k in patch) {
      if (k === 'title' && (typeof patch[k] !== 'string' || !patch[k].trim() || patch[k].length > 120)) throw Error('名称须为1至120个字符');
      if (k !== 'title' && typeof patch[k] !== 'boolean') throw Error('标记须为布尔值');
      c[k] = patch[k];
      if (k === 'title') c.titleExplicit = true;
    }
    return this.save(c);
  }
  delete(id: string, confirmed: boolean) {
    const c = this.get(id);
    if (!confirmed) throw Error('需要确认删除');
    if (c.active || c.operations.some(pending)) throw Error('任务或请求尚未确认，暂不能删除');
    const files = new Set([...c.attachments, ...c.messages.flatMap((m: any) => m.attachments ?? [])].map((a: any) => a.file));
    for (const file of files) { try { unlinkSync(join(this.content, String(file))); } catch (e: any) { if (e.code !== 'ENOENT') throw e; } }
    return this.db.transaction(() => {
      this.db.query('DELETE FROM conversations WHERE id=?').run(id);
      this.observations.deleted(id);
      return { deleted: id };
    }).immediate();
  }
  protected storeImage(args: ChannelImage, id: string = randomUUID()) {
    const types: any = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
    if (!types[args.mime]) throw Error('仅支持 PNG、JPEG、GIF、WebP；PDF 不支持自动解析');
    const bytes = Buffer.from(args.base64, 'base64');
    if (!bytes.length || bytes.length > 2 * 1024 * 1024) throw Error('单张图片须小于2MiB');
    const magic = (args.mime === 'image/png' && bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) || (args.mime === 'image/jpeg' && bytes[0] === 255 && bytes[1] === 216) || (args.mime === 'image/gif' && bytes.toString('ascii', 0, 3) === 'GIF') || (args.mime === 'image/webp' && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP');
    if (!magic) throw Error('图片内容与格式不匹配');
    const file = id + '.' + types[args.mime];
    writeFileSync(join(this.content, file), bytes, { mode: 0o600 });
    return { id, file, ref: 'chat/' + file, name: String(args.name).slice(0, 200), mime: args.mime, size: bytes.length };
  }
  upload(id: string, args: ChannelImage) {
    const c = this.get(id);
    if (c.attachments.length >= 10) throw Error('最多10个附件');
    c.attachments.push(this.storeImage(args));
    c.revision++;
    return this.save(c);
  }
  detach(id: string, attachmentId: string) {
    const c = this.get(id), a = c.attachments.find((a: any) => a.id === attachmentId);
    if (!a) return c;
    if (c.operations.some((o: any) => o.kind === 'send' && pending(o) && o.snapshot?.attachments?.some((x: any) => x.id === a.id))) throw Error('待确认的发送仍引用此图片，请先核对请求');
    c.attachments = c.attachments.filter((x: any) => x.id !== attachmentId);
    unlinkSync(join(this.content, a.file)); c.revision++;
    return this.save(c);
  }
  image(id: string, attachmentId: string) {
    const c = this.get(id), a = [...c.attachments, ...c.messages.flatMap((m: any) => m.attachments ?? [])].find((a: any) => a.id === attachmentId);
    if (!a) throw Object.assign(new Error('附件不属于此会话'), { code: 'not_found' });
    return { mime: a.mime, base64: readFileSync(join(this.content, a.file)).toString('base64') };
  }
  newContext(id: string, confirmed: boolean) {
    const c = this.get(id);
    if (!confirmed || c.active || c.operations.some(pending)) throw Error('仍有未确认执行，不能切换上下文');
    c.context = null; c.contextNotice = '已显式开始新执行上下文，保留 Chat 消息；旧 Provider 上下文不会续接。';
    return this.save(c);
  }
  close() { this.db.close(); }
}
