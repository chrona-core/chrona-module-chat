import { Activity, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { FolderPlus, Laptop, List, PanelRight, Server, Settings, X } from 'lucide-react';
import {
  Alert, AlertDialog, Badge, CheckControl, Disclosure, Button, Dialog, FilterablePicker, InlineRenderer, Input,
  Sheet, SplitWorkspace, WorkspaceHeader, defineChronaPage,
  useLocale, useLocation, useModuleQuery, useModuleHost, Textarea, type ChatAction,
} from '@chrona/web-ui';
import { ChatLocale, useTranslation } from '../locale';
import { Delivery, Scope, TranscriptHistory } from '../panels';
import { useFileTabs } from './file-tabs';
import { WorkspaceBrowser, WorkspaceReviewPanel } from './dialogs/workspace';
import { ModelPicker } from './dialogs/model-picker';
import { ChatImagePreview } from './dialogs/image-preview';
import { ConversationSettingsForm } from './dialogs/settings-sheet';
import { Thread, runPlainText, followThreshold } from './thread/message-list';
import { indexInputs, runUserMessages, subagentGroupStatus } from './thread/run-transcript';
import { TaskApproval, TaskDock, type TaskActions } from './thread/subagent-card';
import { SubagentDetails } from './thread/subagent-sheet';
import { conversationTasks, isActiveTask, orderTasks } from './thread/subagent-tasks';
import { ChatTabBar } from './chat-tabs';
import { Sidebar } from './sidebar';
import { ProviderHud } from './composer/provider-hud';
import { ChatComposer } from './composer/composer-box';
import { menu, WorkspacePath, workspaceLabel, type Panel } from './workbench-controls';
import { DirectoryPicker, ProjectSettings } from '../directory-picker';
import type { Attachment, Conversation, ProjectBinding, SubagentProjection } from '../view-types';

import { parseChatFileLink } from '../file-links';
import { sameWorkspace, supports } from '../projects';
import { useDraftStorage } from '../controller/use-draft-storage';
import type { ChatTabs } from '../controller/use-chat-tabs';
import { useChatSession } from '../controller/use-chat-session';
import { useConversationRail } from './conversation-rail';

const inspectorQuery = '(min-width: 1024px)';
const isDesktop = () => window.matchMedia(inspectorQuery).matches;
function subscribeDesktop(notify: () => void) {
  const media = window.matchMedia(inspectorQuery);
  media.addEventListener('change', notify);
  return () => media.removeEventListener('change', notify);
}

function DraftEditor({ read, subscribe, edit, close }: {
  read(): string; subscribe(notify: () => void): () => void; edit(value: string): void; close(): void;
}) {
  const t = useTranslation();
  const draft = useSyncExternalStore(subscribe, read);
  return <div className="chat-stack">
    <Textarea autoFocus label={t('消息')} rows={16} className="chat-expanded-editor" value={draft} onChange={event => edit(event.target.value)} />
    <Button type="button" onClick={close}>{t('收起编辑器')}</Button>
  </div>;
}

// Activity detaches effects and observers while retaining measured rows and local disclosure state.
function RecentThreads({ current, tabs, limit, children }: { current: string; tabs: ChatTabs; limit: number; children: ReactNode }) {
  const recent = useRef(new Map<string, ReactNode>());
  const views = new Map(recent.current);
  for (const key of views.keys()) if (!tabs.open.some(tab => tab.key === key)) views.delete(key);
  views.delete(current);
  if (children) views.set(current, children);
  while (views.size > limit) views.delete(views.keys().next().value!);
  useLayoutEffect(() => { recent.current = views; });
  return Array.from(views, ([key, node]) => <Activity key={key} mode={key === current ? 'visible' : 'hidden'}>
    <div className={key === current ? 'chat-scroller' : undefined} inert={key !== current}>{node}</div>
  </Activity>);
}

function Workbench({ drafts, side }: { drafts: ReturnType<typeof useDraftStorage>; side?: { id: string; tabs: ChatTabs; close(): void } }) {
  const [right, setRight] = useState<string>();
  const [switching, setSwitching] = useState(false);
  const [handoff, setHandoff] = useState<{ id: string; run: string; text: string; picking?: boolean; binding?: ProjectBinding; target?: Pick<Conversation['settings'], 'model' | 'providerId' | 'thinking'> }>();
  const t = useTranslation();
  const [sidebar, setSidebar] = useState(false);

  const [search, setSearch] = useState('');
  const [searchTarget, setSearchTarget] = useState<{ id: string; term: string }>();
  const [filter, setFilter] = useState('all');
  const [archived, setArchived] = useState(false);
  const [panel, setPanel] = useState<{ kind: Panel; target?: string }>();
  const modelPickerOpen = panel?.kind === 'model';
  const [subagentSelection, setSubagentSelection] = useState<{ conversationId: string; taskId: string }>();
  const [finished, setFinished] = useState<{ id: string; tasks: string[] }>();
  const previousTasks = useRef<{ id: string; tasks: SubagentProjection[] } | undefined>(undefined);
  const inspectorOpener = useRef<HTMLElement | null>(null);
  const desktop = useSyncExternalStore(subscribeDesktop, isDesktop);
  const [image, setImage] = useState<{ file: Attachment; id: string }>();
  const [delivery, setDelivery] = useState<Conversation>();
  const composerInput = useRef<HTMLTextAreaElement>(null);
  const surface = useRef<HTMLDivElement>(null);
  const [followRequest, setFollowRequest] = useState<{ id: string; key: string }>();
  const safeFocus = useRef<HTMLButtonElement>(null);
  function focusComposer() {
    if (window.matchMedia('(pointer: coarse)').matches) return;
    composerInput.current?.focus({ preventScroll: true });
  }


  const { id, tabs, preload, draftId, draftEdits, uploading, readDraft, list, read, catalog, projectList, conversation, active, getDraft, subscribeDraft, workspace, projects, eligible, providerId, model,
    providerConfig, remoteOffline, modelLabel, effort, thinking, chooseThinking, telemetry, api, action, pending, error, setError,
    unresolvedCreation, changeQueue, unknown, stopUnknown, stopping, startingSend, sendBlocked, requiresText, send, select: selectHere, edit, editDraft, deleteConversation, resetContext,
    saveSettings, chosenModel, control, checkReceipt, checkCreation, upload, detach, changeProject, selectProject,
    setNewWorkspace, setNewModel, contentUrl, resolveFileLink, editProjectArchive, rows, localPreviews, markRead } = useChatSession({ drafts, fixedId: side?.id,
    onSelect(target) { if (!target) setArchived(false); setSidebar(false); setPanel(undefined); setSubagentSelection(undefined); },
    onSendStart(key) {
      setFollowRequest({ id: draftId, key });
      focusComposer();
    },
    closePanel() { setPanel(undefined); },
    modelPickerOpen, chooseModel() { setPanel({ kind: 'model' }); },
  });
  const select = side?.tabs.select ?? selectHere;
  const secondary = desktop && right !== id && tabs.open.some(tab => tab.id === right) ? right : undefined;
  useEffect(() => { if (!secondary && right) setRight(undefined); }, [secondary, right]);
  useEffect(() => { setHandoff(undefined); }, [id]);
  const jump = useRef<((messageId: string) => void) | null>(null);
  const workspaceProvider = eligible.find(item => item.id === providerId);
  const fileScope = JSON.stringify([tabs.storageKey,draftId,providerId,workspace?.locality,workspace?.hostId,workspace?.path,workspaceProvider?.moduleId,workspaceProvider?.hash,workspaceProvider?.revision]);
  const files = useFileTabs(fileScope, desktop && !side && !secondary, surface);
  function openFileLink(href: string, provider?: string, run?: string) {
    const file = resolveFileLink(href, provider, run);
    if (!file) return false;
    setPanel(undefined);
    files.open(file);
    return true;
  }
  const positionKey = tabs.storageKey + '.position.' + draftId;
  useLayoutEffect(() => {
    const save = () => {
      const view = surface.current?.querySelector('.chat-scroller .renderer-scroll-area');
      try {
        if (view && view.clientHeight) {
          if (view.scrollHeight - view.clientHeight - view.scrollTop < followThreshold) sessionStorage.removeItem(positionKey + '.scroll');
          else sessionStorage.setItem(positionKey + '.scroll', String(view.scrollTop));
        }
      } catch (error) { console.warn('Chat position persistence failed', error); }
    };
    window.addEventListener('pagehide', save);
    return () => window.removeEventListener('pagehide', save);
  }, [positionKey]);
  useEffect(() => {
    if (side || switching || handoff || panel || sidebar || new URLSearchParams(location.search).has('question') || window.matchMedia('(pointer: coarse)').matches) return;
    const frame = requestAnimationFrame(() => composerInput.current?.focus({ preventScroll: true }));
    return () => cancelAnimationFrame(frame);
  }, [draftId, panel, sidebar, switching, handoff]);
  const tasks = useMemo(() => conversationTasks(conversation), [conversation]);
  const route = useLocation();
  const questionId = side ? null : new URL(route, location.origin).searchParams.get('question');
  const targetQuestion = active?.interactions?.find(item => item.id === questionId && item.status === 'pending');
  useEffect(() => {
    if (!targetQuestion) return;
    const frame = requestAnimationFrame(() => {
      const card = document.getElementById('chat-question-' + targetQuestion.id);
      card?.scrollIntoView({ block: 'center' });
      card?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [targetQuestion?.id]);
  const activeTasks = orderTasks(tasks.filter(isActiveTask));
  const waitingCount = activeTasks.filter(item => item.status === 'waiting').length;
  const waitingTask = activeTasks.find(item => item.status === 'waiting' && item.execution === 'chrona' && item.conversationId);
  const finishedTasks = finished?.id === id ? tasks.filter(item => !isActiveTask(item) && finished.tasks.includes(item.id)) : [];
  const selectedSubagent = subagentSelection?.conversationId === id ? tasks.find(item => item.id === subagentSelection.taskId) : undefined;
  const parentId = conversation?.delegation?.parentConversationId;
  const parent = useModuleQuery<Conversation>('read', { id: parentId, cached: true }, { enabled: !!parentId, retry: false });
  useEffect(() => {
    if (!conversation) return;
    const before = previousTasks.current;
    previousTasks.current = { id, tasks };
    if (before?.id !== id) return;
    const previousActive = new Set(before.tasks.filter(isActiveTask).map(item => item.id));
    const ended = tasks.filter(item => !isActiveTask(item) && previousActive.has(item.id)).map(item => item.id);
    if (ended.length) setFinished(current => ({ id, tasks: [...new Set([...(current?.id === id ? current.tasks : []), ...ended])] }));
  }, [conversation, id, tasks]);
  function closeInspector(restoreFocus = true) {
    setSubagentSelection(undefined);
    if (restoreFocus) requestAnimationFrame(() => {
      const opener = inspectorOpener.current;
      (opener?.isConnected ? opener : composerInput.current)?.focus({ preventScroll: true });
    });
  }
  const taskActions: TaskActions = {
    inspect(item) {
      inspectorOpener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setSubagentSelection({ conversationId: id, taskId: item.id });
    },
    openConversation: select,
    stop: runId => void action(`delegate-stop:${runId}`, async () => { await api('delegate-stop', { runId }); await read.refetch(); }),
    stopping: runId => !!pending[`delegate-stop:${runId}`],
    locate(item) {
      if (!desktop && selectedSubagent) closeInspector(false);
      const owner = conversation?.messages.findLast(message => message.run?.transcript?.some(step =>
        (step.kind === 'tool' || step.kind === 'result') && step.subagent?.id === item.id));
      if (owner) jump.current?.(owner.id);
      requestAnimationFrame(() => {
        const selector = `[data-chat-task="${CSS.escape(item.id)}"]`;
        const row = surface.current?.querySelector<HTMLElement>(`.chat-scroller ${selector}`);
        const group = `[data-chat-task-group~="${CSS.escape(encodeURIComponent(item.id))}"]`;
        const target = row ?? surface.current?.querySelector<HTMLElement>(`.chat-scroller ${group}`);
        if (!target) return;
        target.querySelector('button')?.focus({ preventScroll: true });
        const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        target.scrollIntoView({ behavior: reducedMotion ? 'instant' : 'smooth', block: 'center', inline: 'nearest' });
        target.animate([{ outline: '2px solid var(--accent)' }, { outline: '2px solid transparent' }], {
          duration: 1_200, easing: reducedMotion ? 'steps(1, end)' : 'ease-out',
        });
      });
    },
  };
  const inspector = selectedSubagent && <>
    {error && <Alert>{error}</Alert>}
    <SubagentDetails items={tasks} selected={selectedSubagent} desktop={desktop} actions={taskActions}
      choose={taskId => setSubagentSelection({ conversationId: id, taskId })} />
  </>;
  const closePanel = () => { setPanel(undefined); setError(''); };
  const targetRow = rows.find(row => row.id === panel?.target);
  const targetProject = projects.find(project => project.id === panel?.target);
  const host = useModuleHost();
  const { chatActions: actions = [], renderSidebar } = host;
  const disconnected = 'eventsDisconnected' in host && host.eventsDisconnected === true;
  const [extensions, setExtensions] = useState(false);
  const extensionToggle = useRef<HTMLButtonElement>(null);
  const drawer = !desktop || !!side || !!secondary;
  const [hideDrawer, setHideDrawer] = useState(false);
  const showExtensions = extensions && !(drawer && hideDrawer);
  useLayoutEffect(() => {
    if (!drawer) setHideDrawer(false);
    else if (files.activePath && extensions) setHideDrawer(true);
  }, [drawer, files.activePath]);
  useEffect(() => { if (!renderSidebar || selectedSubagent) setExtensions(false); }, [renderSidebar, selectedSubagent]);
  function closeExtensions() {
    setExtensions(false);
    extensionToggle.current?.focus({ preventScroll: true });
  }
  const [proposal, setProposal] = useState<{
    source: ChatAction; text: string; target: string; edit?: number; original: string; start: number; end: number;
  }>();
  const [checking, setChecking] = useState(false);
  const inserted = useRef<{ target: string; offset: number } | null>(null);
  useLayoutEffect(() => {
    if (proposal || !inserted.current) return;
    const { target, offset } = inserted.current;
    inserted.current = null;
    if (target === draftId) {
      composerInput.current?.focus();
      composerInput.current?.setSelectionRange(offset, offset);
    }
  }, [proposal, draftId]);
  const [stale, setStale] = useState(false);
  function launch(source: ChatAction, target: string, command = false) {
    const input = composerInput.current;
    const original = target === draftId ? getDraft() : '';
    const start = command ? 0 : input?.selectionStart ?? original.length;
    const end = command ? original.length : input?.selectionEnd ?? start;
    const edit = draftEdits.current.get(target);
    setSidebar(false);
    source.open(command ? id || undefined : target, text => {
      setStale(target !== draftId);
      setProposal({ source, text, target, edit, original, start, end });
    });
  }
  const extraActions = (target: string): [string, () => void][] => actions.filter(item => item.conversationAction)
    .map(item => [item.title + ' · ' + item.module, () => launch(item, target)]);
  async function insertProposal() {
    if (!proposal || checking) return;
    const { source, text, target, edit, original, start, end } = proposal;
    setChecking(true);
    try {
      if (!(await source.isCurrent()) || tabs.selection.current !== target || draftEdits.current.get(target) !== edit || composerInput.current?.value !== original) {
        setStale(true);
        return;
      }
      if (tabs.current.preview) tabs.retain(target);
      editDraft(target, original.slice(0, start) + text + original.slice(end));
      inserted.current = { target, offset: start + text.length };
      setProposal(undefined);
    } catch (error) {
      console.error('Chat action verification failed', error);
      setStale(true);
    } finally { setChecking(false); }
  }
  const rail = useConversationRail(surface, !!side || !!secondary, !drawer && !!(extensions || inspector), rows, id, () => setSidebar(true));
  const sidebarContent = <Sidebar controls={rail.controls} summary={rail.summary} extraActions={extraActions} id={id} active={active} rows={rows} projects={projects} catalog={catalog.data}
    search={search} setSearch={setSearch} filter={filter} setFilter={setFilter} archived={archived} setArchived={setArchived}
    loading={list.isPending} failed={list.isError} retry={() => void list.refetch()} pending={pending}
    projectsLoading={projectList.isPending} projectsFailed={projectList.isError} retryProjects={() => void projectList.refetch()}
    select={(target, preview) => {
      rail.close();
      setSearchTarget(target && search.trim() ? { id: target, term: search.trim().toLowerCase() } : undefined);
      select(target, preview);
    }} desktop={desktop} edit={edit} setSidebar={setSidebar} setPanel={setPanel} selectProject={selectProject}
    pinProject={project => void action('project', async () => { await changeProject({ action: 'update', id: project.id, pinned: !project.pinned }); })}
    editProjectArchive={editProjectArchive} />;
  function receiptText(key: string) {
    const original = unknown.find(item => item.requestKey === key);
    if (!original) return null;
    return <div role="status" className="chat-receipt">{t('原请求结果待核对')} <span>{t('核对可能按原请求继续执行。')}</span> <Button variant="outline" size="xs" loading={pending[`receipt:${key}`]} onClick={() => checkReceipt(key)}>{t('核对原请求')}</Button></div>;
  }
  function changeDraft(text: string) {
    if (tabs.current.preview) tabs.retain(draftId);
    editDraft(draftId, text);
  }
  const editorAction: [string, () => void] = [t('展开编辑'), () => setPanel({ kind: 'editor' })];
  const latest = conversation?.messages.findLast(message => message.role === 'assistant' && message.run?.runId);
  const reviewFiles = useMemo(() => {
    if (!handoff || latest?.run?.runId !== handoff.run) return [];
    const files = new Map<string, string>();
    const root = workspace?.path ?? providerConfig?.environment?.defaultCwd;
    for (const match of runPlainText(latest.run, latest.text).matchAll(/\]\(([^()\n]{1,4096})\)/g)) {
      const file = parseChatFileLink(match[1], root);
      if (file) files.set(file.path, match[1]);
      if (files.size >= 25) break;
    }
    return [...files];
  }, [handoff?.run, latest, workspace, providerConfig]);
  const canInspect = workspace && workspaceProvider && !conversation?.origin && !conversation?.delegation && supports(workspaceProvider, 'workspace');
  const inspectSource = canInspect && workspace ? { id: draftId, providerId, workspace: conversation?.workspace ?? { ...workspace, projectId: null } } : undefined;
  const inspectionActions: [string, () => void][] = inspectSource ? [
    [t('引用工作区文件'), () => setPanel({ kind: 'files' })],
    [t('审查工作区变更'), () => setPanel({ kind: 'review' })],
  ] : [];
  const conversationActions = menu(t('对话操作'), conversation ? [
    editorAction, [t('搜索消息'), () => setPanel({ kind: 'find' })],
    [t('审查并转交'), () => { if (latest?.run?.runId) setHandoff({ id, run: latest.run.runId, text: runPlainText(latest.run, latest.text) }); }, !latest || !!active],
    ...inspectionActions,
    ...(!conversation.origin && !conversation.delegation && catalog.data?.notifications ? [[
      t(conversation.notifyCompletion ? '关闭本对话完成提醒' : '开启本对话完成提醒'),
      () => edit(conversation, { notifyCompletion: !conversation.notifyCompletion }),
    ] as [string, () => void]] : []),
    ...extraActions(id),
    [t('对话设置'), () => setPanel({ kind: 'settings' })], [t('执行记录'), () => setPanel({ kind: 'history' })], [t('学习范围'), () => setPanel({ kind: 'scope' })],
    [t('交付回执'), () => { setDelivery(undefined); setPanel({ kind: 'delivery' }); }], [t('清空上下文'), () => setPanel({ kind: 'context' }), !!active],
    ...(conversation.workspace && !conversation.workspace.projectId ? [[t('存为项目'), () => setPanel({ kind: 'project-save' })] as [string, () => void]] : []),
  ] : [editorAction, ...inspectionActions, [t('选择工作目录'), () => setPanel({ kind: 'directories' }), !!id || !!unresolvedCreation || startingSend || uploading]], <Settings aria-hidden="true" />);
  useLayoutEffect(() => {
    if (!searchTarget || searchTarget.id !== id || conversation?.id !== id) return;
    setSearchTarget(undefined);
    const match = conversation.messages.findLast(message =>
      runPlainText(message.run, message.text).toLowerCase().includes(searchTarget.term));
    if (!match) return;
    jump.current?.(match.id);
  }, [searchTarget, id, conversation]);
  const recorded = conversation?.messages ?? [];
  const messages = useMemo(() => {
    if (!localPreviews.length) return recorded;
    const ids = new Set(recorded.map(message => message.id));
    return [...recorded, ...localPreviews.filter(preview => !ids.has(preview.id))];
  }, [recorded, localPreviews]);
  const inputIndex = useMemo(() => indexInputs(messages), [messages]);
  const pendingInputs = active ? runUserMessages(active, inputIndex).unconfirmed : [];
  const composer = <ChatComposer browseFiles={inspectSource ? () => setPanel({ kind: 'files' }) : undefined} changeQueue={changeQueue} provider={eligible.find(item => item.id === providerId)} appActions={actions} openAction={item => launch(item, draftId, true)} key={draftId} uploading={uploading} openCommand={name => {
    if (name === 'new') (side?.tabs ?? tabs).select();
    else setPanel({ kind: name === 'tools' ? 'settings' : name, target: name === 'tools' ? 'tools' : undefined });
  }} pendingInputs={pendingInputs.map(input => <div key={input.id} className="chat-receipt" role="status">
    <strong>{t(active?.ended ? '未确认插入' : '待插入')}</strong> <span className="chat-user-text">{input.text}</span>{receiptText(input.id)}
  </div>)} hud={<ProviderHud {...telemetry} />} id={id} conversation={conversation} workspace={workspace} remoteOffline={remoteOffline}
    offlineReason={providerConfig?.offlineReason ?? catalog.error?.message} probing={catalog.isFetching} retry={() => void catalog.refetch()}
    positionKey={positionKey} composerInput={composerInput} getDraft={getDraft} subscribeDraft={subscribeDraft} editDraft={changeDraft} pending={pending} startingSend={startingSend}
    sendBlocked={sendBlocked} requiresText={requiresText} stopUnknown={stopUnknown} stopping={stopping} send={send}
    stop={() => control('stop', { runId: active?.runId }, `stop:${id}`)} chooseModel={() => setPanel({ kind: 'model' })}
    restoreModel={() => { if (active?.settings && active.providerId) chosenModel({ providerId: active.providerId, model: active.settings.model ?? '', thinking: active.settings.thinking ?? '' }); }}
    model={model} modelLabel={modelLabel} thinking={thinking} effort={effort} chooseThinking={chooseThinking} conversationActions={conversationActions}
    upload={upload} detach={detach}
    showImage={file => setImage({ file, id })} contentUrl={contentUrl} />;
  const hasThread = localPreviews.length > 0 || !!(conversation?.messages.length || active || conversation?.mindUpdates?.length);
  const panels: Record<Panel, Parameters<typeof t>[0]> = { files: '引用工作区文件', review: '审查工作区变更', find: '搜索消息', editor: '展开编辑', model: '选择模型', settings: '对话设置', scope: '学习范围', delivery: '交付回执', history: '执行记录', rename: '重命名', delete: '删除对话？', context: '清空上下文', directories: '选择工作目录', 'project-create': '新建项目', 'project-edit': '项目设置', 'project-remove': '删除项目', 'project-save': '存为项目' };
  let dialog: ReactNode;
  function insertWorkspacePath(path: string) {
    if (tabs.selection.current !== draftId) return;
    const text = getDraft();
    const start = composerInput.current?.selectionStart ?? text.length;
    const end = composerInput.current?.selectionEnd ?? start;
    const prefix = text.slice(0, start).replace(/(^|\s)@[^\s@]*$/, '$1');
    const next = prefix + (prefix && !/\s$/.test(prefix) ? ' ' : '') + JSON.stringify(path) + ' ';
    changeDraft(next + text.slice(end));
    if (panel?.kind === 'files') closePanel();
    if (drawer && showExtensions) closeExtensions();
    requestAnimationFrame(() => { if (tabs.selection.current === draftId) composerInput.current?.setSelectionRange(next.length, next.length); });
  }
  if (inspectSource && panel?.kind === 'files') dialog = <WorkspaceBrowser key={draftId} {...inspectSource} insert={insertWorkspacePath} />;
  const explorer = id && read.isPending ? <div role="status">{t('正在读取对话…')}</div>
    : read.isError ? <Alert>{read.error.message}</Alert>
    : !workspace ? <div className="chat-stack">
      <span>{t(id ? '当前对话未绑定工作目录。请在新对话中选择目录。' : '先选择工作目录，再浏览文件。')}</span>
      {!side && <Button variant="outline" size="sm" disabled={!!unresolvedCreation || startingSend || uploading} onClick={() => {
        closeExtensions();
        if (id) tabs.create(); else setPanel({ kind: 'directories' });
      }}>{t(id ? '新建对话' : '选择工作目录')}</Button>}
    </div>
    : catalog.isPending ? <div role="status">{t('正在读取目录…')}</div>
    : catalog.isError ? <Alert>{catalog.error.message}</Alert>
    : !inspectSource || !workspaceProvider?.available || remoteOffline ? <Alert>{t('此对话或节点不支持浏览工作区。')}</Alert>
    : <InlineRenderer input={{ slot: 'files.workspace', view: 'tree', root: workspace.path,
        scope: fileScope, activePath: files.activePath,
        label: workspaceLabel(t, workspace), insert: insertWorkspacePath,
        review: () => { if (drawer) closeExtensions(); setPanel({kind:'review'}); },
        list: relative => host.call('workspace', { id: inspectSource.id, providerId: inspectSource.providerId,
          path: workspace.path, locality: workspace.locality, hostId: workspace.hostId, action: 'list', relative }),
        preview: (path, name, mode) => {
          if (drawer) closeExtensions();
          files.open({ path, name, baseDir: workspace.path, providerId }, mode);
        },
      }} fallback={<Alert>{t('文件预览不可用')}</Alert>} />;
  if (inspectSource && panel?.kind === 'review') dialog = <WorkspaceReviewPanel key={draftId} {...inspectSource} open={target => {
    closePanel(); select(target);
  }} />;
  if (panel?.kind === 'editor') dialog = <DraftEditor read={getDraft} subscribe={subscribeDraft} edit={changeDraft} close={closePanel} />;
  if (panel?.kind === 'find') {
    const items = recorded.flatMap(message => {
      const text = runPlainText(message.run, message.text);
      return text.trim() ? [{ id: message.id, text, role: message.role }] : [];
    }).reverse();
    dialog = <FilterablePicker groups={[{ id: 'messages', items }]} autoFocusSearch
      searchPlaceholder={t('搜索本对话的消息')} emptyText={t('没有匹配的消息')}
      getKey={item => item.id} getSearchText={item => item.text}
      renderItem={item => ({ title: item.text.slice(0, 120), subtitle: t(item.role === 'user' ? '你' : '助手') })}
      onSelect={item => {
        closePanel();
        requestAnimationFrame(() => jump.current?.(item.id));
      }} />;
  }
  if (panel?.kind === 'model') dialog = <div className="chat-stack">
    {catalog.isPending && <p role="status">{t('正在读取模型目录…')}</p>}
    {catalog.isError && <Alert>{catalog.error.message} <Button onClick={() => void catalog.refetch()}>{t('重试')}</Button></Alert>}
    {eligible.some(provider => catalog.data?.configs[provider.id]?.warning) && <Alert>
      {eligible.map(provider => catalog.data?.configs[provider.id]?.warning && <div key={provider.id}>{provider.name} · {catalog.data.configs[provider.id]?.warning}</div>)}
      <Button onClick={() => void catalog.refetch()}>{t('重试')}</Button>
    </Alert>}
    {catalog.data && <ModelPicker catalog={{ ...catalog.data, providers: eligible }} providerId={providerId} model={model} busy={!!pending[`settings:${id}`]} choose={chosenModel} />}
  </div>;
  if (panel?.kind === 'settings' && conversation) {
    const effort = providerConfig?.models.find(item => item.value === (model || providerConfig.defaultModel))?.effort;
    dialog = <div className="chat-stack">
      <ConversationSettingsForm key={id} focusTools={panel.target === 'tools'} conversation={conversation} catalog={catalog.data ?? { tools: [], configs: {}, providers: [] }} effortOptions={effort?.options ?? []} busy={!!pending[`settings:${id}`]} save={(settings, manualTools) => action(`settings:${id}`, async () => { await saveSettings(conversation, settings, manualTools); setPanel(undefined); })} />
      {conversation.context?.contextId && <Button variant="outline" disabled={pending[`revoke:${id}`] || unknown.some(receipt => receipt.args.kind === 'revoke-tool-allowances')} onClick={() => control('revoke-tool-allowances', { contextId: conversation.context?.contextId }, `revoke:${id}`)}>{t('撤销本次对话的工具允许')}</Button>}
    </div>;
  }
  if (panel?.kind === 'rename' && targetRow) dialog = <form className="chat-stack" onSubmit={event => { event.preventDefault(); void edit(targetRow, { title: String(new FormData(event.currentTarget).get('title')).trim() }); }}>
    <Input label={t('重命名')} name="title" defaultValue={targetRow.title} maxLength={120} required /><Button type="submit" loading={pending[`edit:${targetRow.id}`]}>{t('保存')}</Button>
  </form>;
  if (panel?.kind === 'scope' && id) dialog = <Scope api={api} id={id} busy={!!pending[`scope:${id}`]} run={fn => action(`scope:${id}`, fn)} />;
  if (panel?.kind === 'delivery' && conversation) dialog = <Delivery conversation={delivery?.id === id ? delivery : conversation} busy={!!pending[`delivery:${id}`]} refresh={() => action(`delivery:${id}`, async () => setDelivery(await api('delivery', { id })))} />;
  if (panel?.kind === 'history' && conversation) dialog = panel.target ? <TranscriptHistory key={panel.target} api={api} id={id} runId={panel.target} baseDir={workspace?.path} onFileLink={openFileLink}
    providerId={(active?.runId === panel.target ? active : conversation.messages.find(message => message.run?.runId === panel.target)?.run)?.providerId} /> : <div className="chat-stack">
    {active?.runId && <Button variant="outline" onClick={() => setPanel({ kind: 'history', target: active.runId })}>{t(stopping ? '正在停止' : '查看执行记录')} · {active.providerId}</Button>}
    {!active && !conversation.messages.some(message => message.run?.runId) && <span>{t('没有可显示的执行记录。')}</span>}
    {[...conversation.messages].reverse().map(({ run, at }) => run?.runId && <Button key={run.runId} variant="outline" className="chat-history-row" onClick={() => setPanel({ kind: 'history', target: run.runId })}>
      {at && <time dateTime={at}>{new Date(at).toLocaleString()}</time>}
      {run.providerId} · {run.stopConfirmed ? t('已停止') : run.executionError || run.error ? t('执行未完成') : run.observedStatus === 'finished' ? t('已完成') : run.observedStatus ?? t('查看执行记录')}
      {' · '}{t('{0} 次工具调用', run.transcript?.filter(item => item.kind === 'tool').length ?? 0)}
    </Button>)}
    {!!conversation.operations.length && <Disclosure title={t('执行详情')}>
      {[...conversation.operations].reverse().map(op => <p key={op.key}>{op.kind} · {op.status}{(op.error ?? op.recoveryNotice) && <> · {op.error ?? op.recoveryNotice}</>}</p>)}
    </Disclosure>}
  </div>;
  const directoryStatus = catalog.isError
    ? <Alert>{catalog.error.message} <Button onClick={() => void catalog.refetch()}>{t('重试')}</Button></Alert>
    : <p role="status">{t('正在读取目录…')}</p>;
  if (panel?.kind === 'directories' || panel?.kind === 'project-create') dialog = <div className="chat-stack">
    {panel.kind === 'directories' && <>
      <Button variant="ghost" onClick={() => { setNewWorkspace(undefined); setNewModel(undefined); setPanel(undefined); }}>{t('通用对话（不绑定目录）')}</Button>
      <div className="ui-picker-pills" role="group" aria-label={t('已有项目')}>{projects.filter(project => !project.archived).map(project => <Button key={project.id} variant="outline" title={workspaceLabel(t, project.binding)} onClick={() => selectProject(project)}>{project.name}</Button>)}</div>
    </>}
    {catalog.data ? <DirectoryPicker api={api} catalog={catalog.data} projectOnly={panel.kind === 'project-create'} choose={async (providerId, binding, save, name) => {
      if (save) { selectProject(await changeProject({ action: 'create', providerId, path: binding.path, ...(name ? { name } : {}) })); return; }
      setNewWorkspace({ binding, providerId });
      setNewModel(undefined);
      setPanel(undefined);
    }} /> : directoryStatus}
  </div>;
  if (panel?.kind === 'project-save' && conversation?.workspace) dialog = <form className="chat-stack" onSubmit={event => {
    event.preventDefault();
    const name = String(new FormData(event.currentTarget).get('name')).trim();
    void action('project', async () => {
      await changeProject({ action: 'create', conversationId: conversation.id, ...(name ? { name } : {}) }); setPanel(undefined);
    });
  }}><Input name="name" maxLength={120} label={t('项目名称')} /><Button type="submit" loading={pending.project}>{t('保存')}</Button></form>;
  if (panel?.kind === 'project-edit' && targetProject) dialog = catalog.data ? <ProjectSettings key={targetProject.id} project={targetProject} catalog={catalog.data} busy={!!pending.project} save={(name, defaults, allowDelegation) => {
    void action('project', async () => { await changeProject({ action: 'update', id: targetProject.id, name, defaults, allowDelegation }); setPanel(undefined); });
  }} /> : directoryStatus;
  if (panel?.kind === 'project-remove' && targetProject) dialog = <form className="chat-stack" onSubmit={event => {
    event.preventDefault();
    const archiveConversations = new FormData(event.currentTarget).has('archive');
    void action('project', async () => { await changeProject({ action: 'remove', id: targetProject.id, confirmed: true, archiveConversations }); setPanel(undefined); });
  }}><p>{t('删除项目分组会保留对话和目录。')}</p>
    <CheckControl className="chat-check" name="archive">{t('同时归档该项目下的对话')}</CheckControl>
    <div className="chat-actions"><Button type="button" variant="outline" onClick={() => setPanel(undefined)}>{t('取消')}</Button><Button type="submit" variant="danger" loading={pending.project}>{t('删除项目')}</Button></div>
  </form>;
  const confirm = panel?.kind === 'delete' || panel?.kind === 'context';
  const displayNew = !hasThread && !read.isError && (!id || !!conversation);
  const other = workspace && rows.find(row => row.id !== id && (row.runState === 'running' || row.runState === 'waiting') &&
    sameWorkspace(workspace, row.workspace ?? undefined));
  const recipient = catalog.data?.providers.find(provider => provider.id === handoff?.target?.providerId);
  const tabProps = { tabs, preload, rows, projects, conversation, subscribe: subscribeDraft, read: readDraft };
  return <div className={secondary ? 'chat-panes' : 'chat-single'}><div ref={surface} {...files.dropTarget} className="chat-layout" data-side={!!side} data-peek={rail.floating}
    style={{ '--chat-rail-width': rail.width + 'px' } as React.CSSProperties} {...rail.gesture}>
    {rail.handle}
    {switching && <Sheet open title={t('已打开的对话')} closeLabel={t('关闭弹窗')} onClose={() => setSwitching(false)}>
      <ChatTabBar {...tabProps} mobile dismiss={() => setSwitching(false)} />
    </Sheet>}
    <SplitWorkspace toolbar="hidden" sidebar={sidebarContent} sidebarLabel={t('所有对话')} mainLabel={t('对话')} sidebarOpen={rail.docked || rail.floating} mobileSidebarOpen={false}>
      <div className="chat-main">
        <div className="chat-header">
          <div className="chat-actions">
          {!desktop && <><Button className="chat-mobile-toggle" variant="ghost" size="icon-sm" aria-label={t('所有对话')} onClick={() => setSidebar(true)}><List size={16} strokeWidth={1.5} />{rail.badge}</Button>
          <Button size="icon-sm" variant="outline" aria-label={t('切换标签（{0}）', tabs.open.length)} onClick={() => setSwitching(true)}>{tabs.open.length}</Button></>}
          {!side && rail.button}
          {side ? <Button size="icon-sm" variant="ghost" aria-label={t('关闭分屏')} onClick={side.close}><X /></Button> : secondary ? <Button size="sm" variant="ghost" onClick={() => setRight(undefined)}>{t('关闭分屏')}</Button> : null}
          </div>
          <WorkspaceHeader title={desktop && !side && !secondary ? projects.find(project => project.id === conversation?.workspace?.projectId)?.name || t('对话') : conversation?.title || t('新对话')} status={!disconnected && active && !active.ended ? t('执行中') : undefined} statusTone="neutral" />
          {!!activeTasks.length && <div className="chat-task-header" data-waiting={waitingCount > 0}>
            <Button size="xs" variant="outline" className="chat-task-header-pill" onClick={() => taskActions.inspect(activeTasks[0]!)}>
              <span className="chat-subagent-dot" data-state={subagentGroupStatus(activeTasks)} aria-hidden="true" />
              {t(waitingCount ? '{0} 待审批' : '{0} 个后台任务', waitingCount || activeTasks.length)}
            </Button>
            <TaskApproval item={waitingTask} open={select} />
          </div>}
          {conversation?.workspace && <div className="chat-actions chat-workspace" data-remote={conversation.workspace.locality === 'remote'}>
            {conversation.workspace.locality === 'local' ? <Laptop size={14} /> : <Server size={14} />}
            <WorkspacePath label={workspaceLabel(t, conversation.workspace)} onBrowse={inspectSource ? () => setPanel({ kind: 'files' }) : undefined} />
          </div>}
          {files.restoreButton}
          {renderSidebar && !inspector && <Button className="chat-extension-toggle" ref={extensionToggle} size="icon-sm" variant="ghost" aria-expanded={showExtensions}
            aria-label={t('扩展面板')} title={t('扩展面板')} onClick={() => { setHideDrawer(false); setExtensions(!showExtensions); }}><PanelRight size={16} /></Button>}
        </div>
        {desktop && !side && <ChatTabBar {...tabProps} split={setRight} />}
        {conversation?.workspace?.worktree && <div className="chat-actions chat-column"><Button size="xs" variant="outline" disabled={!canInspect} onClick={() => setPanel({ kind: 'review' })}>{t('独立工作树')} · {conversation.workspace.worktree.base.slice(0, 10)}</Button></div>}
        {tabs.current.options?.emptyTools && !id && <div className="chat-receipt" role="status">{t('初始关闭 Chrona 应用工具，提供方自有工具不受此设置限制。')}</div>}
        <div className="chat-task-workspace">
          <div className="chat-task-main" hidden={files.full}>
            {parentId && <div className="chat-parent-banner">
              <Badge variant="accent">{t('子代理对话')}</Badge>
              {parent.isError ? <Alert>{t('父对话已删除或无法访问。')}</Alert> : <Button size="xs" variant="outline"
                disabled={!parent.data} onClick={() => select(parentId)}>{t('返回父对话')}</Button>}
            </div>}
            <div className="chat-floating-actions chat-actions">
              <InlineRenderer input={{ slot: 'chat.floating-actions', conversationId: id || undefined }} />
            </div>
            {questionId && conversation && !targetQuestion && !read.isFetching && !read.isError && <div role="status" className="chat-column chat-receipt">{t('此请求已处理、已过期或不在当前对话中。')}</div>}
            {conversation?.operations.some(op => op.status === 'version-blocked') && <div role="status" className="chat-column chat-receipt">
              {t('此请求绑定旧版本，无法重放。可以保留原任务并新建独立对话。')}
              <Button size="xs" variant="outline" onClick={() => select()}>{t('新对话')}</Button>
            </div>}
            {error && !panel && !selectedSubagent && <Alert>{error}</Alert>}
            {disconnected && active && !active.ended && <div className="chat-column chat-receipt chat-disconnected" role="status">
              {t(stopping ? '连接中断，停止请求待核对' : active.interactions?.some(item => item.status === 'pending') ? '连接中断，最后确认时等待回复' : '连接中断，最后确认时正在执行')}
            </div>}
            {read.isError && <Alert>{read.error.message} <Button variant="ghost" onClick={() => void read.refetch()}>{t('重试')}</Button></Alert>}
            {id && read.isPending && !hasThread && <p role="status" className="chat-column">{t('正在读取对话…')}</p>}
            <div className={displayNew ? 'chat-welcome' : 'chat-conversation'}>
              {displayNew && <h2 className="chat-column">{t('有什么想一起做？')}</h2>}
              <RecentThreads current={draftId} tabs={tabs} limit={desktop ? 5 : 2}>
                {hasThread && <Thread followKey={followRequest?.id === draftId ? followRequest.key : undefined} jump={jump} focusComposer={focusComposer} inputIndex={inputIndex} pending={pending} receipts={unknown.map(item => item.requestKey).join()} paused={disconnected || stopping || remoteOffline || read.isError} sending={startingSend} quote={text => {
                  const before = getDraft();
                  changeDraft((before ? before + '\n\n' : '') + text.replace(/^/gm, '> ') + '\n\n');
                  composerInput.current?.focus();
                }} positionKey={positionKey + '.scroll'} conversation={conversation} messages={messages} onFileLink={openFileLink} receipt={receiptText} contentUrl={contentUrl} showImage={file => setImage({ file, id })}
                  taskActions={taskActions}
                  markRead={!files.full && !sidebar && !rail.floating && !panel && !image && !(showExtensions && drawer) && (!selectedSubagent || desktop) && !read.isError && conversation?.id === id ? markRead : undefined}
                  openHistory={runId => setPanel({ kind: 'history', target: runId })} answering={questionId => !!pending[`answer:${questionId}`] || unknown.some(receipt => (receipt.args.input as Record<string, unknown>).questionId === questionId)}
                  answer={(questionId, answer) => control('answer', { questionId, answer, runId: active?.runId }, `answer:${questionId}`)} />}
              </RecentThreads>
              {!displayNew && unknown.filter(item => item.args.kind !== 'send' && item.args.kind !== 'message').map(item => <div key={item.requestKey} className="chat-column">{receiptText(item.requestKey)}</div>)}
              <TaskDock key={'tasks:' + id} active={activeTasks} finished={finishedTasks} actions={taskActions} dismiss={() => setFinished(undefined)} />
              {other && <div className="chat-receipt chat-column chat-shared-folder" role="status">{t('与「{0}」共用工作目录，修改可能互相影响。', other.title)}</div>}
              {composer}
                {displayNew && !id && <div className="chat-actions chat-column chat-welcome-dir"><Button className="chat-workspace" variant="ghost" size="sm" aria-label={t('选择工作目录')} onClick={() => setPanel({ kind: 'directories' })} disabled={!!unresolvedCreation || startingSend || uploading}>
                  <FolderPlus /><span title={workspace ? workspaceLabel(t, workspace) : undefined}>{workspace ? workspaceLabel(t, workspace) : t('选择工作目录')}</span></Button></div>}
                {displayNew && !id && !!unresolvedCreation && <div className="chat-receipt chat-column" role="status">{t('暂时无法确认新对话是否已创建。')} <Button variant="outline" size="xs" loading={pending.create} onClick={checkCreation}>{t('核对原请求')}</Button></div>}
            </div>
          </div>
          {files.pane}
          {showExtensions && !inspector && renderSidebar?.({ drawer, onClose: closeExtensions,
            workspaceFiles: { title: t('工作区文件'), content: explorer },
            conversationId: id || undefined, contextId: id && conversation?.id === id ? conversation.context?.contextId : undefined })}
          {desktop && inspector && <aside className="chat-task-inspector" aria-label={t('子代理详情')} onKeyDown={event => {
            if (event.key === 'Escape' && !event.defaultPrevented) { event.stopPropagation(); closeInspector(); }
          }}>
            <header className="chat-task-inspector-header"><h2>{t('子代理详情')}</h2>
              <Button autoFocus size="icon-sm" variant="ghost" aria-label={t('关闭子代理详情')} onClick={() => closeInspector()}><X aria-hidden="true" /></Button>
            </header>
            {inspector}
          </aside>}
        </div>
      </div>
    </SplitWorkspace>
    {sidebar && <Sheet open title={t('所有对话')} className="chat-sidebar-sheet" closeLabel={t('关闭会话列表')} onClose={() => setSidebar(false)}>{sidebarContent}</Sheet>}
    {!desktop && inspector && <Sheet open closeLabel={t('关闭子代理详情')} title={t('子代理详情')} className="chat-subagent-sheet" onClose={() => closeInspector()}>{inspector}</Sheet>}
    {handoff && handoff.id === id && <Dialog open title={t('审查并转交')} closeLabel={t('关闭弹窗')} onClose={() => setHandoff(undefined)}>
      <div className="chat-stack">
        <strong>{conversation?.title} · {latest?.run?.providerId}</strong>
        {workspace && <WorkspacePath label={workspaceLabel(t, workspace)} />}
        <div>{t('来源执行')} · {handoff.run} · {latest?.run?.stopConfirmed ? t('已停止') : latest?.run?.executionError || latest?.run?.error ? t('执行未完成') : latest?.run?.observedStatus === 'finished' ? t('已完成') : t('查看执行记录')}</div>
        {!!reviewFiles.length && <div className="chat-stack">
          <strong>{t('回复引用的文件（未核实变更归属）')}</strong>
          {reviewFiles.map(([path, href]) => <Button key={path} variant="outline" size="sm" title={path} onClick={() => openFileLink(href, latest?.run?.providerId, handoff.run)}><span className="chat-tab-title">{path}</span></Button>)}
        </div>}
        <div>{t('仅转交下方文字。新会话使用自己的目录和工具权限，不传递附件。')}</div>
        <div>{t('初始关闭 Chrona 应用工具，提供方自有工具不受此设置限制。')}</div>
        <Textarea label={t('转交摘要')} rows={6} value={handoff.text} onChange={event => setHandoff({ ...handoff, text: event.target.value })} />
        {active || latest?.run?.runId !== handoff.run ? <Alert>{t('原任务已变化，请重新确认')}</Alert> : <>
          {handoff.picking && recipient && catalog.data ? <DirectoryPicker temporaryOnly api={api} catalog={{ ...catalog.data, providers: [recipient] }} choose={async (_, binding) => {
            setHandoff({ ...handoff, picking: false, binding });
          }} /> : handoff.target ? <div className="chat-actions">
            <strong>{handoff.target.providerId} · {handoff.target.model || t('提供方默认')}</strong>
            <div>{handoff.binding ? workspaceLabel(t, handoff.binding) : t('使用提供方默认目录')}</div>
            {handoff.binding && workspace && sameWorkspace(workspace, handoff.binding) && <Alert>{t('与原会话共用工作目录')}</Alert>}
            {recipient && supports(recipient, 'directories') && <Button variant="outline" onClick={() => setHandoff({ ...handoff, picking: true })}>{t('选择工作目录')}</Button>}
            <Button variant="outline" onClick={() => setHandoff({ ...handoff, target: undefined, binding: undefined })}>{t('选择模型')}</Button>
            <Button disabled={!handoff.text.trim() || !recipient?.available || !!catalog.data?.configs[recipient.id]?.offline} onClick={() => {
              const key = (side?.tabs ?? tabs).create({ model: handoff.target, emptyTools: true,
                ...(handoff.binding && { workspace: { binding: handoff.binding, providerId: handoff.target?.providerId } }) });
              editDraft(key, handoff.text);
              setHandoff(undefined);
            }}>{t('创建转交草稿')}</Button>
          </div> : catalog.data ? <ModelPicker catalog={catalog.data} providerId="" model="" busy={false}
            choose={({ providerId, model, thinking }) => setHandoff({ ...handoff, target: { providerId, model, thinking } })} /> : <Button onClick={() => void catalog.refetch()}>{t('重试')}</Button>}
        </>}
      </div>
    </Dialog>}
    {proposal && <Dialog open title={proposal.source.title + ' · ' + proposal.source.module} closeLabel={t('关闭弹窗')} onClose={() => { if (!checking) setProposal(undefined); }}>
      <div className="chat-stack">
        <Textarea label={t('应用提供的文本')} readOnly rows={6} value={proposal.text} />
        {stale || proposal.target !== draftId || !actions.some(item => item.key === proposal.source.key)
          ? <Alert>{t('请复制需要的内容。无法确认原应用或目标草稿。')}</Alert>
          : <Button type="button" loading={checking} onClick={() => void insertProposal()}>{t('插入草稿')}</Button>}
        <Button type="button" variant="outline" disabled={checking} onClick={() => setProposal(undefined)}>{t('取消')}</Button>
      </div>
    </Dialog>}
    {panel && !confirm && <Dialog open closeLabel={t('关闭弹窗')} title={t(panels[panel.kind])} onClose={closePanel}>{error && <Alert>{error}</Alert>}{dialog}</Dialog>}
    {panel && confirm && <AlertDialog open title={t(panels[panel.kind])} message={t(panel.kind === 'delete' ? '删除后无法恢复对话及其附件。' : '保留消息记录，后续消息将使用新上下文。')} initialFocus={safeFocus} onClose={() => { setPanel(undefined); setError(''); }}>
      {error && <Alert>{error}</Alert>}<div className="chat-actions"><Button ref={safeFocus} variant="outline" onClick={() => setPanel(undefined)}>{t('取消')}</Button>
      <Button variant={panel.kind === 'delete' ? 'danger' : undefined} loading={pending.confirmation} disabled={panel.kind === 'delete' && !targetRow} onClick={() => panel.kind === 'delete' ? targetRow && deleteConversation(targetRow.id) : resetContext()}>{t(panel.kind === 'delete' ? '删除对话' : '清空上下文')}</Button></div>
    </AlertDialog>}
    {image && <ChatImagePreview key={`${image.id}:${image.file.id}`} name={image.file.name}
      src={contentUrl(image.file, image.id)} onClose={() => setImage(undefined)} />}
  </div>
    {secondary && <Workbench key={secondary} drafts={drafts} side={{ id: secondary, tabs, close: () => setRight(undefined) }} />}
  </div>;
}

function NotificationTarget({ runId, questionId }: { runId: string; questionId: string | null }) {
  const t = useTranslation();
  const host = useModuleHost();
  const lookup = useModuleQuery<{ id?: string; questionId?: string }>('locate-question',
    { runId, ...(questionId && { questionId }) }, { staleTime: 0, placeholderData: undefined });
  useEffect(() => {
    if (lookup.isFetching || lookup.isError || !lookup.data?.id || !lookup.data.questionId) return;
    host.navigate('/chat?' + new URLSearchParams({ conversation: lookup.data.id, question: lookup.data.questionId }), true);
  }, [host, lookup.data, lookup.isFetching, lookup.isError]);
  if (lookup.isError) return <Alert>{lookup.error.message} <Button onClick={() => void lookup.refetch()}>{t('重试')}</Button></Alert>;
  if (lookup.isFetching || lookup.isPending || lookup.data?.id) return <div role="status">{t('正在核对通知…')}</div>;
  return <Alert>{t('此请求已处理、已过期或不在当前对话中。')} <Button onClick={() => host.navigate('/chat', true)}>{t('所有对话')}</Button></Alert>;
}

export default defineChronaPage(function ChatPage() {
  const locale = useLocale();
  const drafts = useDraftStorage();
  const params = new URL(useLocation(), location.origin).searchParams;
  const runId = params.get('noticeRun');
  return <ChatLocale.Provider value={locale === 'zh-CN' ? 'zh-CN' : 'en'}>
    {runId ? <NotificationTarget runId={runId} questionId={params.get('question')} /> : <Workbench drafts={drafts} />}
  </ChatLocale.Provider>;
});
