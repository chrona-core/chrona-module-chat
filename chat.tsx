import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Archive, ChevronRight, FolderGit2, FolderPlus, Laptop, Server, List, MoreHorizontal, Paperclip, Plus, Send, Settings2, Square, X } from 'lucide-react';
import {
  Alert, AlertDialog, Badge, Button, ConversationKit, Dialog, DropdownMenu, EmptyState, Input, Select,
  Sheet, SplitWorkspace, Textarea, WorkspaceHeader, defineChronaPage, useIdempotentMutation,
  useLocale, useLocation, useModuleEvent, useModuleHost, useModuleQuery,
} from '@chrona/web-ui';
import { ChatLocale, useTranslation } from './locale';
import { Delivery, ModelPicker, Scope, Tools, TranscriptHistory, type Api } from './panels';
import { Thread } from './thread';
import { DirectoryPicker, ProjectSettings } from './directory-picker';
import { sameHost } from './projects';
import { defaultConfirmationTimeoutSeconds } from './tool-selection';
import type { Attachment, Catalog, Conversation, ConversationSummary, Project, ProjectBinding } from './view-types';

type Settings = Conversation['settings'];
type Command = { id: string; key: string; kind: string; input: Record<string, unknown> };
type Preview = Conversation['messages'][number] & { conversationId?: string };
type Panel = 'model' | 'settings' | 'scope' | 'delivery' | 'history' | 'rename' | 'delete' | 'context' | 'directories' | 'project-create' | 'project-edit' | 'project-remove' | 'project-save';
const { ComposerBox } = ConversationKit;
const settled = (status?: string) => status === 'succeeded' || status === 'rejected' || status === 'failed';
const draftKey = (id: string) => `chrona.chat.draft.${id}`;
const emptyArgs = {};
const legacyCreateKey = 'chrona.chat.create-pending';
function readLegacyCreate() {
  const raw = sessionStorage.getItem(legacyCreateKey);
  if (!raw) return;
  try {
    const value = JSON.parse(raw) as { key?: unknown; emptyTools?: unknown; firstMessage?: unknown };
    if (typeof value?.key === 'string' && value.key && typeof value.emptyTools === 'boolean') {
      return { args: { requestKey: value.key, emptyTools: value.emptyTools }, firstMessage: typeof value.firstMessage === 'string' ? value.firstMessage : undefined };
    }
  } catch (error) {
    console.error(JSON.stringify({ component: 'chat', event: 'legacy_create_receipt_invalid', error: String(error) }));
  }
}

function Chat() {
  const t = useTranslation();
  const host = useModuleHost();
  const query = useQueryClient();
  const base = ['chrona-module', host.moduleId, host.hash];
  const id = new URL(useLocation(), location.origin).searchParams.get('conversation') ?? '';
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [legacyCreate, setLegacyCreate] = useState(readLegacyCreate);
  useEffect(() => { sessionStorage.removeItem('chrona.chat.lastConversation'); }, []);
  const [newModel, setNewModel] = useState<Pick<Settings, 'providerId' | 'model' | 'thinking'>>();
  const [newWorkspace, setNewWorkspace] = useState<{ projectId?: string; binding: ProjectBinding; providerId?: string }>();
  const [sidebar, setSidebar] = useState(false);
  const [search, setSearch] = useState('');
  const [archived, setArchived] = useState(false);
  const [panel, setPanel] = useState<{ kind: Panel; target?: string }>();
  const [image, setImage] = useState<{ file: Attachment; id: string }>();
  const [previews, setPreviews] = useState<Preview[]>([]);
  const [pending, setPending] = useState<Record<string, boolean>>({});
  const [error, setError] = useState('');
  const [delivery, setDelivery] = useState<Conversation>();
  const locks = useRef(new Set<string>());
  const creating = useRef<Promise<Conversation> | undefined>(undefined);
  const uploadInput = useRef<HTMLInputElement>(null);
  const surface = useRef<HTMLDivElement>(null);
  const safeFocus = useRef<HTMLButtonElement>(null);
  const selection = useRef(id);

  const makeRead = (target: string) => ({ id: target, cached: true });
  const list = useModuleQuery<{ items: ConversationSummary[] }>('list', emptyArgs, { refetchOnWindowFocus: false, refetchOnReconnect: false });
  const catalog = useModuleQuery<Catalog>('catalog', emptyArgs, { staleTime: 60_000 });
  const read = useModuleQuery<Conversation>('read', makeRead(id), { enabled: !!id, placeholderData: undefined, refetchOnWindowFocus: false, refetchOnReconnect: false });
  const conversation = read.data;
  const active = conversation?.active;
  const draft = drafts[id] ?? sessionStorage.getItem(draftKey(id)) ?? conversation?.draft ?? '';
  const sendScope = `send:${id}`;
  const workspace = conversation?.workspace ?? (!id ? newWorkspace?.binding : undefined);
  const projects = catalog.data?.projects ?? [];
  const eligible = catalog.data?.providers.filter(provider => !workspace || sameHost(workspace, catalog.data?.configs[provider.id]?.environment)) ?? [];
  const available = eligible.filter(provider => provider.available && provider.capabilities.conversation && !catalog.data?.configs[provider.id]?.offline);
  const activeProvider = newModel?.providerId ?? newWorkspace?.providerId ?? (available.length === 1 ? available[0]?.id : undefined);
  const providerId = conversation?.settings.providerId ?? activeProvider ?? '';
  const model = conversation?.settings.model ?? newModel?.model ?? '';
  const providerConfig = catalog.data?.configs[providerId];
  const remoteOffline = workspace?.locality === 'remote' && (catalog.isError || !!catalog.data && (providerId ? !available.some(provider => provider.id === providerId) : !available.length));
  const modelLabel = providerConfig?.models.find(item => item.value === (model || providerConfig.defaultModel))?.label;
  const api = useCallback<Api>(async <T,>(tool: string, args?: Record<string, unknown>) => host.call<T>(tool, args), [host]);
  const invalidate = (target: string) => {
    void query.invalidateQueries({ queryKey: [...base, 'list'] });
    void query.invalidateQueries({ queryKey: [...base, 'read', makeRead(target)] });
  };
  useModuleEvent('conversation.updated', event => {
    const payload = event.payload as { id?: string } | undefined;
    const target = payload?.id;
    if (typeof target !== 'string') return;
    const filter = { queryKey: [...base, 'read', makeRead(target)], exact: true };
    void query.cancelQueries(filter).then(() => invalidate(target));
  });
  function cache(row: Conversation) {
    query.setQueryData<Conversation>([...base, 'read', makeRead(row.id)], previous => {
      if (previous && (previous.revision > row.revision || previous.revision === row.revision && (previous.updatedAt ?? '') > (row.updatedAt ?? ''))) return previous;
      return row;
    });
    invalidate(row.id);
  }
  const execute = useIdempotentMutation<Conversation>('execute', {
    requestKeyField: 'key', retry: false,
    isSettled(value, args) { return settled(value.operations.find(op => op.key === args.key)?.status); },
    onSuccess(value) { cache(value); },
  });
  const create = useIdempotentMutation<Conversation>('create', { requestKeyField: 'requestKey', retry: false });
  const unresolvedCreation = legacyCreate?.args ?? create.pendingReceipts[0]?.args;
  const editDraft = useCallback((target: string, text: string) => {
    if (text || target) sessionStorage.setItem(draftKey(target), text);
    else sessionStorage.removeItem(draftKey(target));
    setDrafts(previous => ({ ...previous, [target]: text }));
  }, []);
  function select(target = '') {
    selection.current = target;
    if (!target) { setArchived(false); setNewWorkspace(undefined); setNewModel(undefined); }
    const url = new URL(location.href);
    if (target) url.searchParams.set('conversation', target);
    else url.searchParams.delete('conversation');
    url.searchParams.delete('new');
    host.navigate(url.pathname + url.search, target === id || !id && !!target);
    setSidebar(false);
    setPanel(undefined);
    setError('');
  }
  async function action(scope: string, fn: () => Promise<void>) {
    if (locks.current.has(scope)) return;
    locks.current.add(scope);
    setPending(prev => ({ ...prev, [scope]: true }));
    setError('');
    try { await fn(); }
    catch (failure) {
      console.error(JSON.stringify({ component: 'chat', event: 'page_action_failed', scope, error: String(failure) }));
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      locks.current.delete(scope);
      setPending(prev => ({ ...prev, [scope]: false }));
    }
  }
  async function ensureConversation() {
    if (conversation) return conversation;
    if (id) throw new Error(t('正在读取对话…'));
    if (!creating.current) {
      const original = unresolvedCreation ?? { ...(activeProvider ? { providerId: activeProvider } : {}),
        ...(newWorkspace?.projectId ? { projectId: newWorkspace.projectId } : newWorkspace ? { workspace: { path: newWorkspace.binding.path } } : {}) };
      creating.current = create.mutateAsync(original).then(row => {
        cache(row);
        if (legacyCreate) {
          if (legacyCreate.firstMessage && !sessionStorage.getItem(draftKey(row.id))) editDraft(row.id, legacyCreate.firstMessage);
          sessionStorage.removeItem(legacyCreateKey);
          setLegacyCreate(undefined);
        }
        if (!selection.current) select(row.id);
        return row;
      }).finally(() => { creating.current = undefined; });
    }
    return creating.current;
  }
  async function saveSettings(target: Conversation, settings: Settings, manualTools = false) {
    const updated = await api('draft', { id: target.id, revision: target.revision, patch: JSON.stringify({ settings, ...(manualTools ? { autoTools: false } : {}) }) });
    cache(updated);
    return updated;
  }
  function chosenModel(choice: Pick<Settings, 'providerId' | 'model' | 'thinking'>) {
    if (!conversation && !id) { setNewModel(choice); setPanel(undefined); return; }
    if (!conversation) return;
    void action(`settings:${id}`, async () => {
      await saveSettings(conversation, { ...conversation.settings, ...choice });
      setPanel(undefined);
    });
  }
  function receiptStatus(row: Conversation, key: string) {
    const operation = row.operations.find(item => item.key === key);
    if (operation?.status === 'failed' || operation?.status === 'rejected') throw new Error(operation.recoveryNotice ?? operation.error ?? t('失败'));
    return operation?.status;
  }
  const settleDraft = useCallback((command: Command) => {
    if (command.kind !== 'send' && command.kind !== 'message') return;
    const text = command.kind === 'send' ? (command.input.snapshot as { draft: string }).draft : command.input.text;
    if (sessionStorage.getItem(draftKey(command.id)) === text) editDraft(command.id, '');
  }, [editDraft]);
  async function executeCommand(command: Command) {
    const result = await execute.mutateAsync(command);
    if (receiptStatus(result, command.key) === 'succeeded') settleDraft(command);
  }
  const { pendingReceipts, forget } = execute;
  useEffect(() => {
    if (!conversation) return;
    for (const receipt of pendingReceipts) {
      if (receipt.args.id !== conversation.id) continue;
      const op = conversation.operations.find(operation => operation.key === receipt.requestKey);
      if (!settled(op?.status)) continue;
      if (op?.status === 'succeeded') settleDraft(receipt.args as Command);
      forget(receipt.requestKey);
    }
  }, [conversation, pendingReceipts, forget, settleDraft]);
  function control(kind: string, input: Record<string, unknown>, scope: string) {
    if (!id) return;
    void action(scope, () => executeCommand({ id, key: crypto.randomUUID(), kind, input }));
  }
  const unknown = pendingReceipts.filter(receipt => receipt.args.id === id && !settled(conversation?.operations.find(op => op.key === receipt.requestKey)?.status));
  for (const operation of conversation?.operations ?? []) {
    if (!operation.input || operation.key.startsWith('channel:') || !['prepared', 'unknown', 'unconfirmed'].includes(operation.status)) continue;
    if (unknown.some(receipt => receipt.requestKey === operation.key)) continue;
    const scope = operation.kind === 'send' || operation.kind === 'message' ? sendScope : operation.kind === 'answer' ? `answer:${operation.input.questionId}` : `${operation.kind === 'revoke-tool-allowances' ? 'revoke' : operation.kind}:${id}`;
    if (pending[scope] || (scope === sendScope && pending['send:'])) continue;
    unknown.push({ requestKey: operation.key, tool: 'execute', args: { id, key: operation.key, kind: operation.kind, input: operation.input } });
  }
  useEffect(() => {
    if (selection.current === id) return;
    selection.current = id;
    setPanel(undefined);
    setError('');
  }, [id]);
  const sendUnknown = unknown.some(receipt => receipt.args.kind === 'send' || receipt.args.kind === 'message');
  const sendDisabled = remoteOffline || (workspace?.locality === 'remote' && !catalog.data) || (!id && !!unresolvedCreation) || !!pending[sendScope] || !!pending['send:'] || !!pending[`upload:${id}`] || !!pending['upload:'] || sendUnknown || !!(id && !conversation) || (!draft.trim() && (!conversation?.attachments.length || !!active)) || !!(active && (!active.runId || active.ended));
  function send() {
    if (sendDisabled) return;
    if (id && !providerId && !active) { setPanel({ kind: 'model' }); return; }
    void action(sendScope, async () => {
      const key = crypto.randomUUID();
      setPreviews(prev => [...prev, { id: key, role: 'user', text: draft, attachments: conversation?.attachments, conversationId: id }]);
      try {
        let target = await ensureConversation();
        setPreviews(prev => prev.map(item => item.id === key ? { ...item, conversationId: target.id } : item));
        if (!id) {
          editDraft(target.id, draft);
          if (sessionStorage.getItem(draftKey('')) === draft) editDraft('', '');
          if (newModel) target = await saveSettings(target, { ...target.settings, ...newModel });
        }
        if (!target.settings.providerId && !target.active) {
          if (selection.current === target.id) setPanel({ kind: 'model' });
          return;
        }
        const command = target.active ? { id: target.id, key, kind: 'message', input: { text: draft, runId: target.active.runId } } : {
          id: target.id, key, kind: 'send', input: { snapshot: { draft, revision: target.revision, attachmentIds: target.attachments.map(file => file.id), settings: target.settings } },
        };
        await executeCommand(command);
      } finally { setPreviews(prev => prev.filter(item => item.id !== key)); }
    });
  }
  function checkCreation() {
    void action('create', async () => {
      const row = await ensureConversation();
      if (draft && !sessionStorage.getItem(draftKey(row.id))) editDraft(row.id, draft);
      if (sessionStorage.getItem(draftKey('')) === draft) editDraft('', '');
    });
  }
  function upload(files: File[]) {
    if (!files.length || active || locks.current.has(sendScope) || locks.current.has('send:') || pending[`upload:${id}`] || pending['upload:']) return;
    void action(`upload:${id}`, async () => {
      const oversized = files.find(file => file.size > 2 * 1024 * 1024);
      if (oversized) throw new Error(t('{0} 超过 2 MiB', oversized.name));
      const target = await ensureConversation();
      if (!id && draft) {
        editDraft(target.id, draft);
        if (sessionStorage.getItem(draftKey('')) === draft) editDraft('', '');
      }
      if (!id && newModel) await saveSettings(target, { ...target.settings, ...newModel });
      for (const file of files) {
        const base64 = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '');
          reader.onerror = () => reject(reader.error);
          reader.readAsDataURL(file);
        });
        cache(await api('upload', { id: target.id, name: file.name, mime: file.type, base64 }));
      }
    });
  }
  function edit(row: ConversationSummary, patch: Partial<ConversationSummary>) {
    return action(`edit:${row.id}`, async () => {
      const key = [...base, 'list', emptyArgs];
      await query.cancelQueries({ queryKey: key });
      const replace = (changes: Partial<ConversationSummary>) => query.setQueryData<{ items: ConversationSummary[] }>(key, previous => previous && ({
        items: previous.items.map(item => item.id === row.id ? { ...item, ...changes } : item),
      }));
      replace(patch);
      try { cache(await api('edit', { id: row.id, patch: JSON.stringify(patch) })); setPanel(undefined); }
      catch (failure) { replace(row); throw failure; }
    });
  }

  const rows = list.data?.items ?? [];
  const filtered = rows.filter(row => row.archived === archived && `${row.title} ${row.origin?.name ?? ''}`.toLowerCase().includes(search.trim().toLowerCase()));
  const targetRow = rows.find(row => row.id === panel?.target);
  const targetProject = projects.find(project => project.id === panel?.target);
  async function changeProject(args: Record<string, unknown>) {
    const project = await api<Project>('project', args);
    await catalog.refetch();
    void query.invalidateQueries({ queryKey: [...base, 'list'] });
    void query.invalidateQueries({ queryKey: [...base, 'read'] });
    return project;
  }
  function selectProject(project: Project) {
    select();
    setNewWorkspace({ projectId: project.id, binding: project.binding, providerId: project.defaults?.providerId });
    setNewModel(project.defaults?.providerId ? { providerId: project.defaults.providerId, model: project.defaults.model ?? '', thinking: project.defaults.thinking ?? '' } : undefined);
  }
  function workspaceLabel(binding: ProjectBinding) {
    return `${binding.locality === 'local' ? t('本机') : binding.hostName} · ${binding.path}`;
  }
  const contentUrl = (file: Attachment, target = id) => host.contentUrl(`chat/${target}/${file.id}`);
  function menu(label: string, actions: [string, () => void, boolean?][]) {
    return <DropdownMenu.Root><DropdownMenu.Trigger render={<Button variant="ghost" size="sm" aria-label={label} />}><MoreHorizontal /></DropdownMenu.Trigger>
      <DropdownMenu.Portal><DropdownMenu.Positioner className="ui-menu-position" sideOffset={6}><DropdownMenu.Popup className="shell-menu">
        {actions.map(([text, run, disabled]) => <DropdownMenu.Item key={text} disabled={disabled} onClick={run}>{text}</DropdownMenu.Item>)}
      </DropdownMenu.Popup></DropdownMenu.Positioner></DropdownMenu.Portal>
    </DropdownMenu.Root>;
  }
  function renderRow(row: ConversationSummary) {
    return <li key={row.id} data-selected={row.id === id}>
      <Button variant="ghost" title={row.title} aria-current={row.id === id ? 'page' : undefined} onClick={() => select(row.id)}><span>{row.title}</span>
        {row.origin && <small>{row.origin.name}</small>}{row.workspace && !row.workspace.projectId && <small title={workspaceLabel(row.workspace)}><span>{workspaceLabel(row.workspace)}</span></small>}</Button>
      {menu(`${row.title} · ${t('更多操作')}`, [
        [t(row.pinned ? '取消置顶' : '置顶'), () => void edit(row, { pinned: !row.pinned }), pending[`edit:${row.id}`]],
        [t(row.archived ? '取消归档' : '归档'), () => void edit(row, { archived: !row.archived }), pending[`edit:${row.id}`]],
        [t('重命名'), () => { setSidebar(false); setPanel({ kind: 'rename', target: row.id }); }],
        [t('删除对话'), () => { setSidebar(false); setPanel({ kind: 'delete', target: row.id }); }],
      ])}
    </li>;
  }
  function sidebarContent() {
    return <div className="chat-sidebar">
      <div className="chat-sidebar-top"><div className="chat-actions"><Button variant="primary" onClick={() => select()}><Plus />{t('新对话')}</Button>
      <Button variant="outline" aria-label={t('新建项目')} title={t('新建项目')} onClick={() => { setSidebar(false); setPanel({ kind: 'project-create' }); }}><FolderPlus /></Button></div>
      <Input aria-label={t('搜索对话')} placeholder={t('搜索对话')} value={search} onChange={event => setSearch(event.target.value)} />
      {archived && <div className="chat-actions" role="status">{t('正在查看已归档')}<Button variant="ghost" size="xs" onClick={() => setArchived(false)}>{t('返回所有对话')}</Button></div>}
      </div>
      <div className="chat-sidebar-scroll">
      {list.isPending && <p role="status">{t('正在读取对话…')}</p>}
      {list.isError && <Alert>{t('读取对话失败')} <Button variant="ghost" onClick={() => void list.refetch()}>{t('重试')}</Button></Alert>}
      {list.isSuccess && !filtered.length && <EmptyState title={t('没有匹配的对话')} />}
      {projects.some(project => !!project.archived === archived) && <div className="chat-group"><h2 className="chat-group-header">{t('项目')}</h2>
        {projects.filter(project => !!project.archived === archived).map(project => {
          const offline = project.binding.locality === 'remote' && !catalog.data?.providers.some(provider => provider.available && !catalog.data?.configs[provider.id]?.offline && sameHost(project.binding, catalog.data?.configs[provider.id]?.environment));
          return <div className="chat-project" key={project.id}>
            <details open={filtered.some(row => row.id === id && row.workspace?.projectId === project.id) || undefined}>
              <summary title={workspaceLabel(project.binding)}><ChevronRight size={14} aria-hidden="true" />
                {project.binding.locality === 'local' ? <FolderGit2 size={14} aria-hidden="true" /> : <Server size={14} aria-hidden="true" />}
                <span>{project.name}</span>{offline && <Badge variant="warning">{t('离线')}</Badge>}
              </summary>
              <ul>{filtered.filter(row => row.workspace?.projectId === project.id).map(renderRow)}</ul>
            </details>
            <div className="chat-project-actions" onClick={event => event.stopPropagation()}>
              {!project.archived && <Button variant="ghost" size="icon-sm" aria-label={t('在此项目新建对话')} title={t('在此项目新建对话')} onClick={() => selectProject(project)}><Plus size={14} /></Button>}
            {menu(`${project.name} · ${t('更多操作')}`, [
              [t('项目设置'), () => { setSidebar(false); setPanel({ kind: 'project-edit', target: project.id }); }],
              [t(project.pinned ? '取消置顶' : '置顶'), () => void action('project', async () => { await changeProject({ action: 'update', id: project.id, pinned: !project.pinned }); })],
              [t(project.archived ? '取消归档' : '归档'), () => void action('project', async () => { await changeProject({ action: 'update', id: project.id, archived: !project.archived }); })],
              [t('删除项目'), () => { setSidebar(false); setPanel({ kind: 'project-remove', target: project.id }); }],
            ])}
            </div>
          </div>;
        })}
      </div>}
      {([true, false] as const).map(pinned => {
        const group = filtered.filter(row => row.pinned === pinned && !projects.some(project => project.id === row.workspace?.projectId && !!project.archived === archived));
        return group.length ? <div key={String(pinned)} className="chat-group"><h2 className="chat-group-header">{t(pinned ? '已置顶' : '最近')}</h2><ul>
          {group.map(renderRow)}
        </ul></div> : null;
      })}
      </div>
      <div className="chat-sidebar-footer"><Button variant="ghost" size="sm" aria-pressed={archived} onClick={() => setArchived(value => !value)}><Archive size={14} />{t('已归档')}</Button></div>
    </div>;
  }

  function checkReceipt(key: string) {
    const receipt = unknown.find(item => item.requestKey === key);
    if (!receipt) return;
    void action(`receipt:${key}`, () => executeCommand(receipt.args as Command));
  }
  function receiptText(key: string) {
    const original = unknown.find(item => item.requestKey === key);
    if (!original) return null;
    return <div role="status" className="chat-receipt">{t('原请求结果待核对')} <Button variant="outline" size="xs" loading={pending[`receipt:${key}`]} onClick={() => checkReceipt(key)}>{t('核对原请求')}</Button></div>;
  }
  const localPreviews: Preview[] = [...previews.filter(item => item.conversationId === id)];
  for (const item of unknown) {
    const command = item.args as Command;
    if (localPreviews.some(preview => preview.id === command.key)) continue;
    if (command.kind === 'send' || command.kind === 'message') {
      const snapshot = command.input.snapshot as { draft: string; attachmentIds: string[] } | undefined;
      localPreviews.push({ id: command.key, role: 'user', text: snapshot?.draft ?? String(command.input.text), attachments: conversation?.attachments.filter(file => snapshot?.attachmentIds.includes(file.id)) });
    }
  }
  const composer = <div className="chat-column chat-composer" onDragOver={event => { if (event.dataTransfer.types.includes('Files')) event.preventDefault(); }} onDrop={event => { event.preventDefault(); upload(Array.from(event.dataTransfer.files)); }}>
    {!!conversation?.attachments.length && <div className="chat-actions chat-draft-files">{conversation.attachments.map(file => <span key={file.id} className="chat-actions">
      <Button className="chat-thumbnail" size="sm" variant="outline" onClick={() => setImage({ file, id })}><img src={contentUrl(file)} alt="" />{file.name}</Button>
      <Button variant="ghost" size="xs" aria-label={`${t('移除附件')} · ${file.name}`} disabled={!!active || pending[`detach:${file.id}`]} onClick={() => void action(`detach:${file.id}`, async () => cache(await api('detach', { id, attachmentId: file.id })))}><X /></Button>
    </span>)}</div>}
    {remoteOffline && workspace && <Alert>{t('远端节点 {0} 当前离线，无法发送新消息。', workspace.hostName)} {providerConfig?.offlineReason ?? catalog.error?.message}
      <Button variant="ghost" size="sm" loading={catalog.isFetching} onClick={() => void catalog.refetch()}>{t('重试探测')}</Button></Alert>}
    <ComposerBox disabled={sendDisabled} onSubmit={send} actions={<>
      <input type="file" ref={uploadInput} accept="image/png,image/jpeg,image/gif,image/webp" hidden multiple onChange={event => { upload(Array.from(event.target.files ?? [])); event.target.value = ''; }} />
      <Button size="sm" variant="ghost" aria-label={t('附件')} disabled={!!active || pending[`upload:${id}`] || pending['upload:']} onClick={() => uploadInput.current?.click()}><Paperclip /></Button>
      <Button size="sm" variant="outline" className="chat-model-button" onClick={() => { setPanel({ kind: 'model' }); }}>{modelLabel ?? (model || t('选择模型'))}</Button>
      {conversation && <Button size="sm" variant="ghost" aria-label={t('对话设置')} onClick={() => setPanel({ kind: 'settings' })}><Settings2 /></Button>}
      {active?.runId && !active.ended && <Button size="sm" variant="danger" aria-label={t('停止运行')} loading={pending[`stop:${id}`]} disabled={active.stopRequested || unknown.some(receipt => receipt.args.kind === 'stop')} onClick={() => control('stop', { runId: active.runId }, `stop:${id}`)}><Square /></Button>}
      <Button size="sm" variant="primary" aria-label={t('发送')} disabled={sendDisabled} loading={pending[sendScope] || pending['send:']} onClick={send}><Send /></Button>
    </>}><Textarea aria-label={t('写下问题或拖入图片')} placeholder={t('写下问题或拖入图片')} value={draft} onChange={event => editDraft(id, event.target.value)} onPaste={event => {
      const files = Array.from(event.clipboardData.files).filter(file => file.type.startsWith('image/'));
      if (files.length) { event.preventDefault(); upload(files); }
    }} /></ComposerBox>
  </div>;
  const hasThread = localPreviews.length > 0 || !!(conversation?.messages.length || active || conversation?.mindUpdates?.length);
  const panels: Record<Panel, Parameters<typeof t>[0]> = { model: '选择模型', settings: '对话设置', scope: '学习范围', delivery: '交付回执', history: '执行记录', rename: '重命名', delete: '删除对话？', context: '清空上下文', directories: '选择工作目录', 'project-create': '新建项目', 'project-edit': '项目设置', 'project-remove': '删除项目', 'project-save': '存为项目' };
  let dialog: ReactNode;
  if (panel?.kind === 'model') dialog = <div className="chat-stack">
    {catalog.isPending && <p role="status">{t('正在读取模型目录…')}</p>}
    {catalog.isError && <Alert>{catalog.error.message} <Button onClick={() => void catalog.refetch()}>{t('重试')}</Button></Alert>}
    {catalog.data && <ModelPicker catalog={{ ...catalog.data, providers: eligible }} providerId={providerId} model={model} busy={!!pending[`settings:${id}`]} choose={chosenModel} />}
  </div>;
  if (panel?.kind === 'settings' && conversation) {
    const effort = providerConfig?.models.find(item => item.value === (model || providerConfig.defaultModel))?.effort;
    dialog = <div className="chat-stack">
      <Select label={t('思考强度')} options={[{ value: '', label: t('提供方默认') }, ...(effort?.options ?? []).map(value => ({ value, label: value }))]} value={conversation.settings.thinking} onChange={thinking => void action(`settings:${id}`, async () => { await saveSettings(conversation, { ...conversation.settings, thinking }); })} />
      <form className="chat-actions" onSubmit={event => {
        event.preventDefault();
        const minutes = Number(new FormData(event.currentTarget).get('minutes'));
        void action(`settings:${id}`, async () => { await saveSettings(conversation, { ...conversation.settings, confirmationTimeoutSeconds: minutes * 60 }); });
      }}><Input label={t('工具确认等待时间（分钟）')} type="number" name="minutes" min={1} max={1440} required defaultValue={(conversation.settings.confirmationTimeoutSeconds ?? defaultConfirmationTimeoutSeconds) / 60} /><Button type="submit" variant="outline" disabled={pending[`settings:${id}`]}>{t('保存等待时间')}</Button></form>
      <Tools key={id} conversation={conversation} catalog={catalog.data ?? { tools: [], configs: {}, providers: [] }} busy={!!pending[`settings:${id}`]} save={settings => action(`settings:${id}`, async () => { await saveSettings(conversation, settings, true); })} />
      {conversation.context?.contextId && <Button variant="outline" disabled={pending[`revoke:${id}`] || unknown.some(receipt => receipt.args.kind === 'revoke-tool-allowances')} onClick={() => control('revoke-tool-allowances', { contextId: conversation.context?.contextId }, `revoke:${id}`)}>{t('撤销本次对话的工具允许')}</Button>}
    </div>;
  }
  if (panel?.kind === 'rename' && targetRow) dialog = <form className="chat-stack" onSubmit={event => { event.preventDefault(); void edit(targetRow, { title: String(new FormData(event.currentTarget).get('title')).trim() }); }}>
    <Input label={t('重命名')} name="title" defaultValue={targetRow.title} maxLength={120} required /><Button type="submit" loading={pending[`edit:${targetRow.id}`]}>{t('保存')}</Button>
  </form>;
  if (panel?.kind === 'scope' && id) dialog = <Scope api={api} id={id} busy={!!pending[`scope:${id}`]} run={fn => action(`scope:${id}`, fn)} />;
  if (panel?.kind === 'delivery' && conversation) dialog = <Delivery conversation={delivery?.id === id ? delivery : conversation} busy={!!pending[`delivery:${id}`]} refresh={() => action(`delivery:${id}`, async () => setDelivery(await api('delivery', { id })))} />;
  if (panel?.kind === 'history' && conversation) dialog = panel.target ? <TranscriptHistory key={panel.target} api={api} id={id} runId={panel.target} /> : <div className="chat-stack">
    {[active, ...conversation.messages.map(message => message.run)].filter(run => run?.runId).map(run => <Button key={run!.runId} variant="outline" onClick={() => setPanel({ kind: 'history', target: run!.runId })}>{run!.observedStatus ?? t('查看执行记录')} · {run!.runId}</Button>)}
    {[...conversation.operations].reverse().map(op => <p key={op.key}>{op.kind} · {op.status}{(op.error ?? op.recoveryNotice) && <> · {op.error ?? op.recoveryNotice}</>}</p>)}
  </div>;
  if (panel?.kind === 'directories' || panel?.kind === 'project-create') dialog = catalog.data ? <div className="chat-stack">
    {panel.kind === 'directories' && <>
      <Button variant="ghost" onClick={() => { setNewWorkspace(undefined); setNewModel(undefined); setPanel(undefined); }}>{t('通用对话（不绑定目录）')}</Button>
      <div className="ui-picker-pills" role="group" aria-label={t('已有项目')}>{projects.filter(project => !project.archived).map(project => <Button key={project.id} variant="outline" title={workspaceLabel(project.binding)} onClick={() => selectProject(project)}>{project.name}</Button>)}</div>
    </>}
    <DirectoryPicker api={api} catalog={catalog.data} projectOnly={panel.kind === 'project-create'} choose={async (providerId, binding, save, name) => {
      if (save) { selectProject(await changeProject({ action: 'create', providerId, path: binding.path, ...(name ? { name } : {}) })); return; }
      setNewWorkspace({ binding, providerId });
      setNewModel(undefined);
      setPanel(undefined);
    }} />
  </div> : catalog.isError ? <Alert>{catalog.error.message} <Button onClick={() => void catalog.refetch()}>{t('重试')}</Button></Alert> : <p role="status">{t('正在读取目录…')}</p>;
  if (panel?.kind === 'project-save' && conversation?.workspace) dialog = <form className="chat-stack" onSubmit={event => {
    event.preventDefault();
    const name = String(new FormData(event.currentTarget).get('name')).trim();
    void action('project', async () => {
      await changeProject({ action: 'create', conversationId: conversation.id, ...(name ? { name } : {}) }); setPanel(undefined);
    });
  }}><Input name="name" maxLength={120} label={t('项目名称')} /><Button type="submit" loading={pending.project}>{t('保存')}</Button></form>;
  if (panel?.kind === 'project-edit' && targetProject) dialog = <ProjectSettings key={targetProject.id} project={targetProject} catalog={catalog.data!} busy={!!pending.project} save={(name, defaults) => {
    void action('project', async () => { await changeProject({ action: 'update', id: targetProject.id, name, defaults }); setPanel(undefined); });
  }} />;
  if (panel?.kind === 'project-remove' && targetProject) dialog = <form className="chat-stack" onSubmit={event => {
    event.preventDefault();
    const archiveConversations = new FormData(event.currentTarget).has('archive');
    void action('project', async () => { await changeProject({ action: 'remove', id: targetProject.id, confirmed: true, archiveConversations }); setPanel(undefined); });
  }}><p>{t('删除项目分组会保留对话和目录。')}</p>
    <label><input type="checkbox" name="archive" /> {t('同时归档该项目下的对话')}</label>
    <div className="chat-actions"><Button type="button" variant="outline" onClick={() => setPanel(undefined)}>{t('取消')}</Button><Button type="submit" variant="danger" loading={pending.project}>{t('删除项目')}</Button></div>
  </form>;
  const confirm = panel?.kind === 'delete' || panel?.kind === 'context';
  const displayNew = !hasThread && !read.isError && (!id || !!conversation);
  return <div ref={surface} className="chat-layout">
    <SplitWorkspace sidebar={sidebarContent()} sidebarLabel={t('所有对话')} mainLabel={t('对话')} mobileSidebarOpen={false}>
      <div className="chat-main">
        <div className="chat-header">
          <Button className="chat-mobile-toggle" variant="ghost" aria-label={t('所有对话')} onClick={() => setSidebar(true)}><List /></Button>
          <WorkspaceHeader title={conversation?.title || t('新对话')} status={active && !active.ended ? t('执行中') : undefined} statusTone="neutral" />
          {conversation?.workspace && <div className="chat-actions chat-workspace" data-remote={conversation.workspace.locality === 'remote'}>
            {conversation.workspace.locality === 'local' ? <Laptop size={14} /> : <Server size={14} />}
            <span title={workspaceLabel(conversation.workspace)}>{workspaceLabel(conversation.workspace)}</span>
            {!conversation.workspace.projectId && <Button size="xs" variant="ghost" onClick={() => setPanel({ kind: 'project-save' })}><FolderPlus />{t('存为项目')}</Button>}
          </div>}
          {conversation && menu(t('更多操作'), [
            [t('执行记录'), () => setPanel({ kind: 'history' })], [t('学习范围'), () => setPanel({ kind: 'scope' })],
            [t('交付回执'), () => { setDelivery(undefined); setPanel({ kind: 'delivery' }); }], [t('清空上下文'), () => setPanel({ kind: 'context' }), !!active],
          ])}
        </div>
        {error && !panel && <Alert>{error}</Alert>}
        {read.isError && <Alert>{read.error.message} <Button variant="ghost" onClick={() => void read.refetch()}>{t('重试')}</Button></Alert>}
        {id && read.isPending && !hasThread && <p role="status" className="chat-column">{t('正在读取对话…')}</p>}
        {displayNew ? <div className="chat-welcome">
          <h2>{t('有什么想一起做？')}</h2>
          {!id && <div className="chat-actions chat-column"><Button className="chat-workspace" variant="outline" size="sm" aria-label={t('选择工作目录')} onClick={() => setPanel({ kind: 'directories' })} disabled={!!unresolvedCreation || pending['send:'] || pending['upload:']}>
            <FolderPlus /><span>{workspace ? workspaceLabel(workspace) : t('选择工作目录')}</span></Button></div>}
          {composer}
          {!id && !!unresolvedCreation && <div className="chat-receipt" role="status">{t('暂时无法确认新对话是否已创建。')} <Button variant="outline" size="xs" loading={pending.create} onClick={checkCreation}>{t('核对原请求')}</Button></div>}
          <div className="chat-actions chat-prompts">
            <Button size="sm" variant="outline" onClick={() => editDraft(id, t('帮我排查这个问题。先列出可能的原因，再逐一验证：'))}>{t('排查问题')}</Button>
            <Button size="sm" variant="outline" onClick={() => editDraft(id, t('帮我把这个目标拆成可执行的步骤，并标出需要我决定的事项：'))}>{t('拆解任务')}</Button>
          </div>
        </div> : <>
          <div className="chat-scroller"><Thread key={id} conversation={conversation} previews={localPreviews} receipt={receiptText} contentUrl={contentUrl} showImage={file => setImage({ file, id })}
            openHistory={runId => setPanel({ kind: 'history', target: runId })} answering={questionId => !!pending[`answer:${questionId}`] || unknown.some(receipt => (receipt.args.input as Command['input']).questionId === questionId)}
            answer={(questionId, answer) => control('answer', { questionId, answer, runId: active?.runId }, `answer:${questionId}`)} /></div>
          {unknown.filter(item => item.args.kind !== 'send' && item.args.kind !== 'message').map(item => <div key={item.requestKey} className="chat-column">{receiptText(item.requestKey)}</div>)}
          {composer}
        </>}
      </div>
    </SplitWorkspace>
    {sidebar && <Sheet open container={surface.current} title={t('所有对话')} className="chat-sidebar-sheet" closeLabel={t('关闭会话列表')} onClose={() => setSidebar(false)}>{sidebarContent()}</Sheet>}
    {panel && !confirm && <Dialog open container={surface.current} closeLabel={t('关闭弹窗')} title={t(panels[panel.kind])} onClose={() => { setPanel(undefined); setError(''); }}>{error && <Alert>{error}</Alert>}{dialog}</Dialog>}
    {panel && confirm && <AlertDialog open container={surface.current} title={t(panels[panel.kind])} message={t(panel.kind === 'delete' ? '删除后无法恢复对话及其附件。' : '保留消息记录，后续消息将使用新上下文。')} initialFocus={safeFocus} onClose={() => { setPanel(undefined); setError(''); }}>
      {error && <Alert>{error}</Alert>}<div className="chat-actions"><Button ref={safeFocus} variant="outline" onClick={() => setPanel(undefined)}>{t('取消')}</Button>
      <Button variant={panel.kind === 'delete' ? 'danger' : undefined} loading={pending.confirmation} onClick={() => void action('confirmation', async () => {
        if (panel.kind === 'delete') {
          if (!targetRow) throw new Error(t('没有匹配的对话'));
          await api('delete', { id: targetRow.id, confirmed: true });
          sessionStorage.removeItem(draftKey(targetRow.id));
          setDrafts(previous => {
            const next = { ...previous };
            delete next[targetRow.id];
            return next;
          });
          if (id === targetRow.id) select();
          invalidate(targetRow.id);
        } else cache(await api('edit', { id, patch: JSON.stringify({ newContext: true, confirmed: true }) }));
        setPanel(undefined);
      })}>{t(panel.kind === 'delete' ? '删除对话' : '清空上下文')}</Button></div>
    </AlertDialog>}
    {image && <Dialog open container={surface.current} closeLabel={t('关闭弹窗')} title={image.file.name} onClose={() => setImage(undefined)}><img className="chat-preview-image" src={contentUrl(image.file, image.id)} alt={image.file.name} /></Dialog>}
  </div>;
}

export default defineChronaPage(function ChatPage() {
  const locale = useLocale();
  return <ChatLocale.Provider value={locale === 'zh-CN' ? 'zh-CN' : 'en'}><Chat /></ChatLocale.Provider>;
});
