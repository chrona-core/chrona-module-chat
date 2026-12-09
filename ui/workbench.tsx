import { useEffect, useRef, useState, type ReactNode } from 'react';
import { FolderPlus, Laptop, List, PanelLeftClose, PanelLeftOpen, Server, Settings } from 'lucide-react';
import {
  Alert, AlertDialog, Button, Dialog, InlineRenderer, Input,
  Sheet, SplitWorkspace, WorkspaceHeader, defineChronaPage,
  useLocale,
} from '@chrona/web-ui';
import { ChatLocale, useTranslation } from '../locale';
import { Delivery, Scope, TranscriptHistory } from '../panels';
import { ModelPicker } from './dialogs/model-picker';
import { ChatImagePreview } from './dialogs/image-preview';
import { ConversationSettingsForm } from './dialogs/settings-sheet';
import { Thread } from './thread/message-list';
import { runTranscriptBlocks, runUserMessages } from './thread/run-transcript';
import { SubagentSheet } from './thread/subagent-sheet';
import { Sidebar } from './sidebar';
import { ProviderHud } from './composer/provider-hud';
import { ChatComposer } from './composer/composer-box';
import { menu, WorkspacePath, workspaceLabel, type Panel } from './workbench-controls';
import { DirectoryPicker, ProjectSettings } from '../directory-picker';
import type { Attachment, Conversation, SubagentProjection } from '../view-types';

import { useChatSession } from '../controller/use-chat-session';

const sidebarPrefKey = 'chrona.chat.sidebarCollapsed';

function Workbench() {
  const t = useTranslation();
  const [sidebar, setSidebar] = useState(false);
  const [desktopSidebarOpen, setDesktopSidebarOpen] = useState(() => localStorage.getItem(sidebarPrefKey) !== 'true');
  const [search, setSearch] = useState('');
  const [archived, setArchived] = useState(false);
  const [panel, setPanel] = useState<{ kind: Panel; target?: string }>();
  const [subagentSelection, setSubagentSelection] = useState<{ items: SubagentProjection[]; runId?: string }>();
  const [image, setImage] = useState<{ file: Attachment; id: string }>();
  const [delivery, setDelivery] = useState<Conversation>();
  const composerInput = useRef<HTMLTextAreaElement>(null);
  const surface = useRef<HTMLDivElement>(null);
  const safeFocus = useRef<HTMLButtonElement>(null);
  const toggleDesktopSidebar = (next = !desktopSidebarOpen) => {
    setDesktopSidebarOpen(next);
    try { localStorage.setItem(sidebarPrefKey, String(!next)); } catch {}
  };

  const { id, list, read, catalog, conversation, active, draft, workspace, projects, eligible, providerId, model,
    providerConfig, remoteOffline, modelLabel, effort, thinking, chooseThinking, telemetry, api, action, pending, error, setError,
    unresolvedCreation, unknown, startingSend, sendDisabled, send, select, edit, editDraft, deleteConversation, resetContext,
    saveSettings, chosenModel, control, checkReceipt, checkCreation, upload, detach, changeProject, selectProject,
    setNewWorkspace, setNewModel, contentUrl, openFileLink, editProjectArchive, rows, localPreviews, markRead } = useChatSession({
    onSelect(target) { if (!target) setArchived(false); setSidebar(false); setPanel(undefined); },
    closePanel() { setPanel(undefined); },
    chooseModel() { setPanel({ kind: 'model' }); },
  });
  useEffect(() => {
    if (panel || sidebar || window.matchMedia('(pointer: coarse)').matches) return;
    const frame = requestAnimationFrame(() => composerInput.current?.focus({ preventScroll: true }));
    return () => cancelAnimationFrame(frame);
  }, [id, panel, sidebar]);
  const subagentRun = panel?.kind === 'subagent' && subagentSelection?.runId
    ? (active?.runId === subagentSelection.runId ? active : conversation?.messages.find(message => message.run?.runId === subagentSelection.runId)?.run)
    : undefined;
  const liveGroup = subagentRun && runTranscriptBlocks(subagentRun.transcript ?? [])
    .find(block => block.kind === 'subagents' && block.items.some(item => item.id === panel?.target));
  const subagents = liveGroup?.kind === 'subagents' ? liveGroup.items : subagentSelection?.items ?? [];
  const selectedSubagent = subagents.find(item => item.id === panel?.target);
  const closePanel = () => { setPanel(undefined); setError(''); };
  const targetRow = rows.find(row => row.id === panel?.target);
  const targetProject = projects.find(project => project.id === panel?.target);
  const sidebarContent = <Sidebar id={id} active={active} rows={rows} projects={projects} catalog={catalog.data}
    search={search} setSearch={setSearch} archived={archived} setArchived={setArchived}
    loading={list.isPending} failed={list.isError} retry={() => void list.refetch()} pending={pending}
    select={select} edit={edit} setSidebar={setSidebar} setPanel={setPanel} selectProject={selectProject}
    pinProject={project => void action('project', async () => { await changeProject({ action: 'update', id: project.id, pinned: !project.pinned }); })}
    editProjectArchive={editProjectArchive} />;
  function receiptText(key: string) {
    const original = unknown.find(item => item.requestKey === key);
    if (!original) return null;
    return <div role="status" className="chat-receipt">{t('原请求结果待核对')} <Button variant="outline" size="xs" loading={pending[`receipt:${key}`]} onClick={() => checkReceipt(key)}>{t('核对原请求')}</Button></div>;
  }
  const conversationActions = menu(t('对话操作'), conversation ? [
    [t('对话设置'), () => setPanel({ kind: 'settings' })], [t('执行记录'), () => setPanel({ kind: 'history' })], [t('学习范围'), () => setPanel({ kind: 'scope' })],
    [t('交付回执'), () => { setDelivery(undefined); setPanel({ kind: 'delivery' }); }], [t('清空上下文'), () => setPanel({ kind: 'context' }), !!active],
    ...(conversation.workspace && !conversation.workspace.projectId ? [[t('存为项目'), () => setPanel({ kind: 'project-save' })] as [string, () => void]] : []),
  ] : [[t('选择工作目录'), () => setPanel({ kind: 'directories' }), !!id || !!unresolvedCreation || pending['send:'] || pending['upload:']]], <Settings aria-hidden="true" />);
  const recorded = conversation?.messages ?? [];
  const recordedIds = new Set(recorded.map(message => message.id));
  const messages = [...recorded, ...localPreviews.filter(preview => !recordedIds.has(preview.id))];
  const pendingInputs = active ? runUserMessages(active, messages).unconfirmed : [];
  const composer = <ChatComposer pendingInputs={pendingInputs.map(input => <div key={input.id} className="chat-receipt" role="status">
    <strong>{t(active?.ended ? '未确认插入' : '待插入')}</strong> <span className="chat-user-text">{input.text}</span>{receiptText(input.id)}
  </div>)} hud={<ProviderHud {...telemetry} />} id={id} conversation={conversation} workspace={workspace} remoteOffline={remoteOffline}
    offlineReason={providerConfig?.offlineReason ?? catalog.error?.message} probing={catalog.isFetching} retry={() => void catalog.refetch()}
    composerInput={composerInput} draft={draft} editDraft={text => editDraft(id, text)} pending={pending} startingSend={startingSend}
    sendDisabled={sendDisabled} stopUnknown={unknown.some(receipt => receipt.args.kind === 'stop')} send={send}
    stop={() => control('stop', { runId: active?.runId }, `stop:${id}`)} chooseModel={() => setPanel({ kind: 'model' })}
    model={model} modelLabel={modelLabel} thinking={thinking} effort={effort} chooseThinking={chooseThinking} conversationActions={conversationActions}
    upload={upload} detach={detach}
    showImage={file => setImage({ file, id })} contentUrl={contentUrl} />;
  const hasThread = localPreviews.length > 0 || !!(conversation?.messages.length || active || conversation?.mindUpdates?.length);
  const panels: Record<Panel, Parameters<typeof t>[0]> = { model: '选择模型', settings: '对话设置', scope: '学习范围', delivery: '交付回执', history: '执行记录', subagent: '子代理详情', rename: '重命名', delete: '删除对话？', context: '清空上下文', directories: '选择工作目录', 'project-create': '新建项目', 'project-edit': '项目设置', 'project-remove': '删除项目', 'project-save': '存为项目' };
  let dialog: ReactNode;
  if (panel?.kind === 'model') dialog = <div className="chat-stack">
    {catalog.isPending && <p role="status">{t('正在读取模型目录…')}</p>}
    {catalog.isError && <Alert>{catalog.error.message} <Button onClick={() => void catalog.refetch()}>{t('重试')}</Button></Alert>}
    {catalog.data && <ModelPicker catalog={{ ...catalog.data, providers: eligible }} providerId={providerId} model={model} busy={!!pending[`settings:${id}`]} choose={chosenModel} />}
  </div>;
  if (panel?.kind === 'settings' && conversation) {
    const effort = providerConfig?.models.find(item => item.value === (model || providerConfig.defaultModel))?.effort;
    dialog = <div className="chat-stack">
      <ConversationSettingsForm key={id} conversation={conversation} catalog={catalog.data ?? { tools: [], configs: {}, providers: [] }} effortOptions={effort?.options ?? []} busy={!!pending[`settings:${id}`]} save={(settings, manualTools) => action(`settings:${id}`, async () => { await saveSettings(conversation, settings, manualTools); setPanel(undefined); })} />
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
    {[active, ...conversation.messages.map(message => message.run)].filter(run => run?.runId).map(run => <Button key={run!.runId} variant="outline" onClick={() => setPanel({ kind: 'history', target: run!.runId })}>{run!.observedStatus ?? t('查看执行记录')} · {run!.runId}</Button>)}
    {[...conversation.operations].reverse().map(op => <p key={op.key}>{op.kind} · {op.status}{(op.error ?? op.recoveryNotice) && <> · {op.error ?? op.recoveryNotice}</>}</p>)}
  </div>;
  if (panel?.kind === 'directories' || panel?.kind === 'project-create') dialog = catalog.data ? <div className="chat-stack">
    {panel.kind === 'directories' && <>
      <Button variant="ghost" onClick={() => { setNewWorkspace(undefined); setNewModel(undefined); setPanel(undefined); }}>{t('通用对话（不绑定目录）')}</Button>
      <div className="ui-picker-pills" role="group" aria-label={t('已有项目')}>{projects.filter(project => !project.archived).map(project => <Button key={project.id} variant="outline" title={workspaceLabel(t, project.binding)} onClick={() => selectProject(project)}>{project.name}</Button>)}</div>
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
  if (panel?.kind === 'project-edit' && targetProject) dialog = <ProjectSettings key={targetProject.id} project={targetProject} catalog={catalog.data!} busy={!!pending.project} save={(name, defaults, allowDelegation) => {
    void action('project', async () => { await changeProject({ action: 'update', id: targetProject.id, name, defaults, allowDelegation }); setPanel(undefined); });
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
    <SplitWorkspace sidebar={sidebarContent} sidebarLabel={t('所有对话')} mainLabel={t('对话')} sidebarOpen={desktopSidebarOpen} onSidebarOpenChange={toggleDesktopSidebar} mobileSidebarOpen={false}>
      <div className="chat-main">
        <div className="chat-header">
          <Button className="chat-mobile-toggle" variant="ghost" size="icon-sm" aria-label={t('所有对话')} onClick={() => setSidebar(true)}><List size={16} strokeWidth={1.5} /></Button>
          <Button className="chat-sidebar-toggle" variant="ghost" size="icon-sm" aria-label={t(desktopSidebarOpen ? '收起会话列表' : '展开会话列表')} title={t(desktopSidebarOpen ? '收起会话列表' : '展开会话列表')} aria-expanded={desktopSidebarOpen} onClick={() => toggleDesktopSidebar()}>{desktopSidebarOpen ? <PanelLeftClose size={16} strokeWidth={1.5} /> : <PanelLeftOpen size={16} strokeWidth={1.5} />}</Button>
          <WorkspaceHeader title={conversation?.title || t('新对话')} status={active && !active.ended ? t('执行中') : undefined} statusTone="neutral" />
          {conversation?.workspace && <div className="chat-actions chat-workspace" data-remote={conversation.workspace.locality === 'remote'}>
            {conversation.workspace.locality === 'local' ? <Laptop size={14} /> : <Server size={14} />}
            <WorkspacePath label={workspaceLabel(t, conversation.workspace)} container={surface.current} />
          </div>}
        </div>
        <div className="chat-floating-actions chat-actions">
          <InlineRenderer input={{ slot: 'chat.floating-actions', conversationId: id || undefined }} />
        </div>
        {error && !panel && <Alert>{error}</Alert>}
        {read.isError && <Alert>{read.error.message} <Button variant="ghost" onClick={() => void read.refetch()}>{t('重试')}</Button></Alert>}
        {id && read.isPending && !hasThread && <p role="status" className="chat-column">{t('正在读取对话…')}</p>}
        <div className={displayNew ? 'chat-welcome' : 'chat-conversation'}>
          {displayNew ? <>
            <h2 className="chat-column">{t('有什么想一起做？')}</h2>
            {!id && <div className="chat-actions chat-column chat-welcome-dir"><Button className="chat-workspace" variant="outline" size="sm" aria-label={t('选择工作目录')} onClick={() => setPanel({ kind: 'directories' })} disabled={!!unresolvedCreation || pending['send:'] || pending['upload:']}>
              <FolderPlus /><span title={workspace ? workspaceLabel(t, workspace) : undefined}>{workspace ? workspaceLabel(t, workspace) : t('选择工作目录')}</span></Button></div>}
          </> : <>
            <div className="chat-scroller"><Thread key={id} conversation={conversation} messages={messages} onFileLink={openFileLink} receipt={receiptText} contentUrl={contentUrl} showImage={file => setImage({ file, id })}
              openConversation={select} onInspectSubagent={(items, target, runId) => { setSubagentSelection({ items, runId }); setPanel({ kind: 'subagent', target }); }}
              markRead={!sidebar && !panel && !image && !read.isError && conversation?.id === id ? markRead : undefined}
              openHistory={runId => setPanel({ kind: 'history', target: runId })} answering={questionId => !!pending[`answer:${questionId}`] || unknown.some(receipt => (receipt.args.input as Record<string, unknown>).questionId === questionId)}
              answer={(questionId, answer) => control('answer', { questionId, answer, runId: active?.runId }, `answer:${questionId}`)} /></div>
            {unknown.filter(item => item.args.kind !== 'send' && item.args.kind !== 'message').map(item => <div key={item.requestKey} className="chat-column">{receiptText(item.requestKey)}</div>)}
          </>}
          {composer}
          {displayNew && <>
            {!id && !!unresolvedCreation && <div className="chat-receipt chat-column" role="status">{t('暂时无法确认新对话是否已创建。')} <Button variant="outline" size="xs" loading={pending.create} onClick={checkCreation}>{t('核对原请求')}</Button></div>}
            <div className="chat-actions chat-column chat-prompts">
              <Button size="sm" variant="outline" onClick={() => editDraft(id, t('帮我排查这个问题。先列出可能的原因，再逐一验证：'))}>{t('排查问题')}</Button>
              <Button size="sm" variant="outline" onClick={() => editDraft(id, t('帮我把这个目标拆成可执行的步骤，并标出需要我决定的事项：'))}>{t('拆解任务')}</Button>
            </div>
          </>}
        </div>
      </div>
    </SplitWorkspace>
    {sidebar && <Sheet open container={surface.current} title={t('所有对话')} className="chat-sidebar-sheet" closeLabel={t('关闭会话列表')} onClose={() => setSidebar(false)}>{sidebarContent}</Sheet>}
    {panel?.kind === 'subagent' && selectedSubagent && <Sheet open container={surface.current} closeLabel={t('关闭弹窗')} title={t('子代理详情')} className="chat-subagent-sheet" onClose={closePanel}>
      {error && <Alert>{error}</Alert>}
      <SubagentSheet items={subagents} selected={selectedSubagent} choose={target => setPanel({ kind: 'subagent', target })} open={select}
        stop={runId => void action(`delegate-stop:${runId}`, async () => { await api('delegate-stop', { runId }); await read.refetch(); })}
        stopping={selectedSubagent.execution === 'chrona' && !!pending[`delegate-stop:${selectedSubagent.runId}`]} />
    </Sheet>}
    {panel && panel.kind !== 'subagent' && !confirm && <Dialog open container={surface.current} closeLabel={t('关闭弹窗')} title={t(panels[panel.kind])} onClose={closePanel}>{error && <Alert>{error}</Alert>}{dialog}</Dialog>}
    {panel && confirm && <AlertDialog open container={surface.current} title={t(panels[panel.kind])} message={t(panel.kind === 'delete' ? '删除后无法恢复对话及其附件。' : '保留消息记录，后续消息将使用新上下文。')} initialFocus={safeFocus} onClose={() => { setPanel(undefined); setError(''); }}>
      {error && <Alert>{error}</Alert>}<div className="chat-actions"><Button ref={safeFocus} variant="outline" onClick={() => setPanel(undefined)}>{t('取消')}</Button>
      <Button variant={panel.kind === 'delete' ? 'danger' : undefined} loading={pending.confirmation} disabled={panel.kind === 'delete' && !targetRow} onClick={() => panel.kind === 'delete' ? targetRow && deleteConversation(targetRow.id) : resetContext()}>{t(panel.kind === 'delete' ? '删除对话' : '清空上下文')}</Button></div>
    </AlertDialog>}
    {image && <ChatImagePreview key={`${image.id}:${image.file.id}`} container={surface.current} name={image.file.name}
      src={contentUrl(image.file, image.id)} onClose={() => setImage(undefined)} />}
  </div>;
}

export default defineChronaPage(function ChatPage() {
  const locale = useLocale();
  return <ChatLocale.Provider value={locale === 'zh-CN' ? 'zh-CN' : 'en'}><Workbench /></ChatLocale.Provider>;
});
