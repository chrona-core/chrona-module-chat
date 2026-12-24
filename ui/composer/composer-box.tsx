import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from 'react';
import { Check, ChevronDown, Paperclip, ArrowUp, Square, X } from 'lucide-react';
import { Attachment as AttachmentView, AttachmentGroup, AttachmentAction, AttachmentTrigger, InputGroupTextarea, InputGroupButton, Alert, Button, CodeBlock, Dialog, ConversationKit, type ChatAction, DropdownMenu, InlineRenderer, Textarea, useModuleQuery } from '@chrona/web-ui';
import { useTranslation } from '../../locale';
import { sessionSuggestions } from '../../controller/session-suggestions';
import type { Attachment, CommandTarget, Conversation, ProjectBinding, ProviderConfig, ProviderList } from '../../view-types';

const { ComposerBox } = ConversationKit;

type Props = {
  hud: ReactNode; pendingInputs: ReactNode; id: string; conversation?: Conversation; workspace?: ProjectBinding; remoteOffline: boolean;
  offlineReason?: string; probing: boolean; retry(): void;
  positionKey: string; composerInput: RefObject<HTMLTextAreaElement | null>; getDraft(): string; editDraft(text: string): void;
  subscribeDraft(onChange: () => void): () => void;
  uploading: boolean; pending: Record<string, boolean>; startingSend: boolean; sendBlocked: boolean; requiresText: boolean; stopUnknown: boolean; stopping: boolean;
  provider?: ProviderList['items'][number]; appActions: readonly ChatAction[]; openAction(item: ChatAction): void;
  changeQueue(action: string, itemId?: string, text?: string): void;
  openCommand(name: 'new' | 'settings' | 'history' | 'tools'): void;
  browseFiles?: () => void;
  send(commandTarget?: CommandTarget): void; stop(): void; chooseModel(): void; restoreModel(): void; model: string; modelLabel?: string;
  thinking: string; effort?: ProviderConfig['models'][number]['effort']; chooseThinking(value: string): void; conversationActions: ReactNode;
  upload(files: File[]): void; detach(file: Attachment): void; showImage(file: Attachment): void; contentUrl(file: Attachment): string;
};

export function ChatComposer({ hud, pendingInputs, id, conversation, workspace, remoteOffline, offlineReason, probing, retry,
  browseFiles, positionKey, composerInput, getDraft, subscribeDraft, editDraft, pending, uploading, startingSend, sendBlocked, requiresText, stopUnknown, stopping, changeQueue, provider, appActions, openAction, openCommand, send, stop, chooseModel, restoreModel,
  model, modelLabel, thinking, effort, chooseThinking, conversationActions, upload, detach, showImage, contentUrl }: Props) {
  const t = useTranslation();
  const draft = useSyncExternalStore(subscribeDraft, getDraft);
  const previousHeight = useRef(0);
  useLayoutEffect(() => {
    const input = composerInput.current!;
    const height = input.offsetHeight;
    const before = previousHeight.current;
    previousHeight.current = height;
    if (!before || !height || before === height || !input.animate || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    // Reserve the final height immediately so the viewport stays pinned during growth.
    const frame = input.closest<HTMLElement>('.renderer-composer');
    const animation = frame?.animate([{ translate: '0 ' + Math.min(14, Math.max(-14, height - before)) + 'px' }, { translate: '0 0' }], { duration: 140, easing: 'ease-out' });
    return () => animation?.cancel();
  }, [draft, composerInput]);
  // Capture before React detaches this keyed composer and its scrollTop becomes zero.
  useLayoutEffect(() => {
    const input = composerInput.current!;
    const cursor = sessionStorage.getItem(positionKey);
    if (cursor !== null) {
      const [start, end = start, direction, top] = cursor.split(':');
      input.setSelectionRange(Number(start), Number(end), direction === 'backward' ? 'backward' : 'forward');
      input.scrollTop = Number(top) || 0;
    }
    const save = () => {
      try {
        sessionStorage.setItem(positionKey, [input.selectionStart, input.selectionEnd, input.selectionDirection, input.scrollTop].join(':'));
      } catch (error) { console.warn('Chat draft position persistence failed', error); }
    };
    window.addEventListener('pagehide', save);
    return () => { window.removeEventListener('pagehide', save); save(); };
  }, [composerInput, positionKey]);
  const [menu, setMenu] = useState<{ id: string; draft: string; highlight: number }>();
  const highlight = menu?.id === id && menu.draft === draft ? menu.highlight : 0;
  const [statusVisible, setStatusVisible] = useState(false);
  const thinkingButton = useRef<HTMLButtonElement>(null);
  const highlighted = useRef<HTMLButtonElement>(null);
  const canThink = !pending[`settings:${id}`] && (!!effort?.options.length || !!thinking);
  const active = conversation?.active;
  const live = !!(active?.runId && !active.ended && !stopping && !remoteOffline && provider?.available &&
    active.providerId === provider.id && active.hash === provider.hash && active.revision === provider.revision &&
    provider.inspections?.some(entry => entry.query === 'commands' && entry.version === 1 && entry.scope === 'run'));
  const idle = !active && !remoteOffline && !!provider?.available && conversation?.context?.providerId === provider.id &&
    provider.inspections?.some(entry => entry.query === 'commands' && entry.version === 2 && entry.scope === 'provider');
  const discover = (live || !!idle) && /^[/$][^\s/]*$/u.test(draft) && highlight >= 0;
  type Native = { name: string; source: 'prompt' | 'skill' | 'extension' | 'builtin'; description?: string };
  const directory = useModuleQuery<{ runId?: string; contextId?: string; commands: Native[] }>('run-commands', { id, runId: active?.runId },
    { enabled: discover, retry: false, placeholderData: undefined, staleTime: 15000, gcTime: 0 });
  const native = discover && directory.data && (live ? directory.data.runId === active?.runId : directory.data.contextId === conversation?.context?.contextId) ? directory.data.commands : undefined;
  const [preview, setPreview] = useState<{ runId: string; name: string; draft: string }>();
  const canPreview = live && provider?.inspections?.some(entry => entry.query === 'template' && entry.scope === 'run' && entry.version === 1);
  const template = useModuleQuery<{ runId: string; name: string; text: string }>('run-template', { id, runId: preview?.runId, name: preview?.name },
    { enabled: !!preview && !!canPreview && active?.runId === preview.runId, placeholderData: undefined, retry: false, gcTime: 0, refetchOnWindowFocus: false });
  const commands: { name: string; label: string; source?: ChatAction; native?: Native; disabled?: boolean; action(): void }[] = [
    { name: 'help', label: t('命令列表'), action: () => editDraft('/') },
    { name: 'new', label: t('新对话'), action: () => openCommand('new') },
    { name: 'model', label: t('选择模型'), action: chooseModel },
    { name: 'thinking', label: t('思考强度'), disabled: !canThink, action: () => thinkingButton.current?.click() },
    { name: 'tools', label: t('应用工具设置'), disabled: !conversation, action: () => openCommand('tools') },
    { name: 'status', label: t('运行状态'), action: () => setStatusVisible(true) },
    { name: 'history', label: t('执行记录'), disabled: !conversation, action: () => openCommand('history') },
    { name: 'settings', label: t('对话设置'), disabled: !conversation, action: () => openCommand('settings') },
  ];
  for (const source of appActions) {
    if (source.command) commands.push({ name: source.command, source, label: source.title, action: () => openAction(source) });
  }
  for (const item of native ?? []) {
    commands.push({ name: item.name, native: item,
      label: item.description || t(item.source === 'prompt' ? '提供方模板' : item.source === 'skill' ? '提供方技能' : '提供方命令'), action: () => editDraft('/' + item.name + ' ') });
  }
  const skill = /^\$([\w.-]*)$/.exec(draft);
  const file = /(?:^|\s)@([^\s@]*)$/.exec(draft);
  const prefix = skill ? '$' : file ? '@' : '/';
  const term = (skill?.[1] ?? file?.[1] ?? draft.slice(1)).toLowerCase();
  const suggestions = useMemo(() => prefix !== '/' && !remoteOffline ? sessionSuggestions(conversation, provider) : undefined,
    [prefix, conversation, provider, remoteOffline]);
  const matches: typeof commands = highlight < 0 ? [] : suggestions
    ? (skill ? native?.filter(item => item.source === 'skill' && item.name.startsWith('skill:')).map(item => item.name.slice(6)) ?? suggestions.skills : suggestions.paths).filter(name => name.toLowerCase().includes(term)).map(name => ({
      name, label: t(skill ? native ? '提供方技能' : '上次上报的技能' : '最近引用'),
      action: () => editDraft(skill ? '/skill:' + name + ' ' : draft.slice(0, draft.lastIndexOf('@')) + JSON.stringify(name) + ' '),
    })) : /^\/[^\s/]*$/u.test(draft)
      ? commands.filter(item => item.name.startsWith(term) || item.label.toLowerCase().includes(term)) : [];
  if (file && browseFiles && highlight >= 0) matches.push({ name: '…', label: t('引用工作区文件'), action: browseFiles });
  const selected = matches[highlight] ?? matches[0];
  const ambiguous = (selected?.source || selected?.native) && menu?.draft !== draft && matches.some(item => item !== selected && item.name === selected.name);
  useEffect(() => setStatusVisible(false), [id]);
  useEffect(() => { highlighted.current?.scrollIntoView({ block: 'nearest' }); }, [selected?.name, selected?.source?.key]);
  function runCommand(item: typeof selected) {
    if (item.disabled) return;
    setMenu(undefined);
    if (!suggestions && !item.source && !item.native && item.name !== 'help') editDraft('');
    item.action();
  }
  const waitForIdle = !!active && !selected && /^\/[^\s/]+(?:\s|$)/u.test(draft);
  const [confirmation, setConfirmation] = useState<string>();
  const target = provider && { providerId: provider.id, hash: provider.hash, revision: provider.revision, contextId: conversation?.context?.contextId };
  const commandTarget = JSON.stringify([draft, target, conversation?.revision, model, thinking, workspace?.path]);
  function submit() {
    if (selected) return runCommand(selected);
    if (waitForIdle || sendBlocked) return;
    if (/^\/[^\s/]+(?:\s|$)/u.test(draft) && provider?.inspections?.some(item => item.query === 'commands' &&
        (item.scope === 'run' && item.version === 1 || item.scope === 'provider' && item.version === 2))) {
      setConfirmation(commandTarget);
      return;
    }
    send();
  }
  const sendDisabled = selected ? !!selected.disabled || !!ambiguous : waitForIdle || sendBlocked || (requiresText && !draft.trim());
  const uploadInput = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const queue = conversation?.queue;
  const queueBusy = !!pending['queue:' + id];
  const [editing, setEditing] = useState<{ id: string; text: string; version: number }>();
  const supplement = !!active?.runId && !active.ended;
  const questions = active?.interactions?.filter(item => item.status === 'pending') ?? [];
  const current = active?.settings;
  const configChanged = current && active?.providerId && ((current.model ?? '') !== model || (current.thinking ?? '') !== thinking);
  const configLabel = (name?: string, effort?: string) => [name, effort].filter(Boolean).join(' · ') || t('提供方默认');
  const attachments = conversation?.attachments;
  const effortLabel = t('思考 · {0}', thinking || effort?.default || t('提供方默认'));
  return <div className="chat-column chat-composer" data-dragging={dragging || undefined}
    onDragEnter={event => { if (event.dataTransfer.types.includes('Files')) { event.preventDefault(); setDragging(true); } }}
    onDragOver={event => { if (event.dataTransfer.types.includes('Files')) { event.preventDefault(); setDragging(true); } }}
    onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false); }}
    onDrop={event => { event.preventDefault(); setDragging(false); upload(Array.from(event.dataTransfer.files)); }}>
    {!!queue?.items.length && <div className="chat-queue chat-pending-inputs">
      <div className="chat-actions"><strong>{t('{0} 排队中', queue.items.length)}</strong>
        <Button type="button" size="xs" variant="outline" disabled={queueBusy || stopping} onClick={() => changeQueue(queue.paused ? 'resume' : 'pause')}>{t(queue.paused ? '继续队列' : '暂停队列')}</Button>
        {queue.paused && <span role="status">{t('队列已暂停')} {queue.error}</span>}
      </div>
      {queue.items.map((item, index) => <div key={item.id} className="chat-actions">
        {editing?.id === item.id && editing.version === queue.version ? <>
          <Textarea label={t('编辑排队消息')} value={editing.text} onChange={e => setEditing({ ...editing, text: e.target.value })} />
          <Button type="button" size="xs" disabled={queueBusy || !editing.text.trim()} onClick={() => changeQueue('edit', item.id, editing.text)}>{t('保存')}</Button>
          <Button type="button" size="xs" variant="ghost" onClick={() => setEditing(undefined)}>{t('取消')}</Button>
        </> : <>
          <span className="chat-queue-text" title={item.text}>{index + 1}. {item.text}</span>
          {supplement && <Button type="button" variant="outline" size="xs" disabled={sendBlocked} onClick={() => changeQueue('supplement', item.id, item.text)}>{t('立即补充')}</Button>}
          {index > 0 && <Button type="button" variant="ghost" size="xs" disabled={queueBusy} onClick={() => changeQueue('up', item.id)}>{t('上移')}</Button>}
          <Button type="button" variant="ghost" size="xs" disabled={queueBusy} aria-label={t('编辑排队消息')} onClick={() => setEditing({ id: item.id, text: item.text, version: queue.version })}>{t('编辑')}</Button>
          <Button type="button" variant="ghost" size="xs" disabled={queueBusy} aria-label={t('移出队列')} onClick={() => changeQueue('remove', item.id)}>{t('移出')}</Button>
        </>}
      </div>)}
    </div>}
    {supplement && !stopping && !conversation?.origin && !conversation?.delegation && draft.trim() && !selected && !waitForIdle && <div className="chat-queue-add">
      <Button type="button" variant="outline" size="xs" disabled={sendBlocked || !!attachments?.length} onClick={() => changeQueue('add')}>{t('排到下一轮')}</Button>
    </div>}
    <div className="chat-pending-inputs">{pendingInputs}</div>
    {remoteOffline && workspace && <Alert>{t('远端节点 {0} 当前离线，无法发送新消息。', workspace.hostName)} {offlineReason}
      <Button variant="ghost" size="sm" loading={probing} onClick={retry}>{t('重试探测')}</Button></Alert>}
    {supplement && !stopping && questions.length > 0 && <Button size="sm" variant="outline" type="button" onClick={() => {
      const card = document.getElementById('chat-question-' + questions[0].id);
      if (!card) return;
      card.scrollIntoView({ block: 'center' });
      (card.querySelector<HTMLElement>('input:enabled, textarea:enabled') ?? card).focus({ preventScroll: true });
    }}>{t(questions.every(item => item.source === 'tool-confirmation') ? '查看审批（{0}）' : '前往回答（{0}）', questions.length)}</Button>}
    {configChanged && <div className="chat-receipt" role="status">{t('本轮 {0} · 下轮 {1}', configLabel(current.model, current.thinking), configLabel(model, thinking))} <Button type="button" size="xs" variant="ghost" disabled={!!pending['settings:' + id]} onClick={restoreModel}>{t('撤销下轮模型和思考设置')}</Button></div>}
    {statusVisible && <div className="chat-receipt" role="status">
      {t('运行状态')} · {stopping ? t('正在停止') : questions.length ? t('需要你回复')
        : active?.error || active?.executionError ? t('执行未完成') : supplement ? t('执行中') : t('空闲')}
      {workspace && <span> · {workspace.hostName}</span>}
      {active?.providerId && <span> · {active.providerId}</span>}
      <Button type="button" variant="ghost" size="xs" aria-label={t('收起状态')} onClick={() => setStatusVisible(false)}><X /></Button>
    </div>}
    {confirmation && <Dialog open title={t('确认提供方命令')} closeLabel={t('关闭弹窗')} onClose={() => setConfirmation(undefined)}>
      <div className="chat-stack">
        <strong>{provider?.name} · {workspace?.path || t('使用提供方默认目录')}</strong>
        <CodeBlock code={draft} />
        <div>{t('提供方将解析这段输入，可能执行扩展、展开模板或向模型发送消息。')}</div>
        <div className="chat-actions">
          <Button variant="outline" onClick={() => setConfirmation(undefined)}>{t('取消')}</Button>
          <Button disabled={!!active || sendBlocked || commandTarget !== confirmation} onClick={() => { setConfirmation(undefined); if (target) send(target); }}>{t('确认发送命令')}</Button>
        </div>
      </div>
    </Dialog>}
    {preview && <Dialog open title={t('预览模板')} closeLabel={t('关闭弹窗')} onClose={() => setPreview(undefined)}>
      <div className="chat-stack">
        <strong>/{preview.name}</strong>
        {!canPreview || active?.runId !== preview.runId || draft !== preview.draft ? <Alert>{t('原任务已变化，请重新确认')}</Alert>
          : template.isError ? <Alert>{template.error.message}</Alert>
          : template.data?.name === preview.name && template.data.runId === preview.runId ? <>
            <div>{t('当前文件正文，参数占位符尚未替换。插入后可编辑。')}</div>
            <CodeBlock code={template.data.text} />
            <Button onClick={() => { editDraft(template.data!.text); setPreview(undefined); }}>{t('插入模板正文')}</Button>
          </> : <div role="status">{t('正在读取模板…')}</div>}
      </div>
    </Dialog>}
    {waitForIdle && <div className="chat-receipt" role="status">{t('已插入命令，请等本轮结束后再发送。')}</div>}
    {discover && directory.isError && <div className="chat-receipt" role="status">{t('命令目录暂不可用')} <Button type="button" size="xs" variant="ghost" onClick={() => void directory.refetch()}>{t('重试')}</Button></div>}
    {ambiguous && <div className="chat-receipt" role="status">{t('有多个同名命令，请选择来源。')}</div>}
    {!!selected && <div role="group" aria-label={t('命令列表')} className="chat-command-list">
      {matches.map(item => <div className="chat-command-row" key={item.source?.key ?? (item.native ? 'provider:' + item.name : item.name)}><Button type="button" variant="ghost" size="sm"
        ref={item === selected ? highlighted : undefined} data-highlighted={item === selected || undefined}
        disabled={item.disabled} onClick={() => runCommand(item)}>
        <code>{prefix}{item.name}</code> {item.label}{item.native && <small>{provider?.name} · {item.native.source}</small>}{item.source && <small>{item.source.module}</small>}
        {item.disabled && <small>{t(skill || item.name === 'thinking' ? '当前不可用' : '请先打开对话')}</small>}
      </Button>
      {canPreview && item.native?.source === 'prompt' && <Button size="xs" variant="outline" onClick={() => setPreview({ runId: active!.runId!, name: item.name, draft })}>{t('预览模板')}</Button>}
      </div>)}
    </div>}
    {stopping && <div role="status" className="chat-receipt">{t(stopUnknown && !pending[`stop:${id}`] ? '暂时无法确认执行是否停止。' : '正在停止')}</div>}
    <ComposerBox attachments={!!attachments?.length && <AttachmentGroup className="chat-actions chat-draft-files">{attachments.map(file => <AttachmentView key={file.id} className="chat-actions">
      <AttachmentTrigger className="chat-thumbnail" onClick={() => showImage(file)}><img src={contentUrl(file)} alt="" />{file.name}</AttachmentTrigger>
      <AttachmentAction aria-label={`${t('移除附件')} · ${file.name}`} disabled={!!active || pending[`detach:${file.id}`]} onClick={() => detach(file)}><X /></AttachmentAction>
    </AttachmentView>)}</AttachmentGroup>}
      disabled={sendDisabled} onSubmit={submit} actions={<>
      <div className="chat-composer-footer chat-actions">
        <InlineRenderer input={{ slot: 'chat.composer-footer', conversationId: id || undefined }} />
      </div>
      <input type="file" ref={uploadInput} accept="image/png,image/jpeg,image/gif,image/webp" hidden multiple onChange={event => { upload(Array.from(event.target.files ?? [])); event.target.value = ''; }} />
      <InputGroupButton aria-label={t('附件')} disabled={!!active || uploading} onClick={() => uploadInput.current?.click()}><Paperclip /><span className="chat-attachment-label">{t('附件')}</span></InputGroupButton>
      <Button size="sm" variant="ghost" className="chat-model-button" onClick={chooseModel}><span title={modelLabel ?? model}>{modelLabel ?? (model || t('选择模型'))}</span><ChevronDown aria-hidden /></Button>
      <DropdownMenu.Root>
        <DropdownMenu.Trigger render={<Button size="sm" variant="ghost" className="chat-thinking-button" />}
          aria-label={effortLabel} title={effortLabel} ref={thinkingButton} disabled={!canThink}>
          <span>{effortLabel}</span><span className="chat-effort-short">{thinking || effort?.default || t('提供方默认')}</span><ChevronDown aria-hidden="true" />
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal><DropdownMenu.Positioner className="ui-menu-position" side="top" sideOffset={6}>
          <DropdownMenu.Popup className="shell-menu">
            <DropdownMenu.RadioGroup value={thinking || ''} onValueChange={chooseThinking}>
              {['', ...(effort?.options ?? [])].map(option => <DropdownMenu.RadioItem key={option} value={option}>
                {option || t('提供方默认')}<DropdownMenu.RadioItemIndicator><Check size={14} /></DropdownMenu.RadioItemIndicator>
              </DropdownMenu.RadioItem>)}
            </DropdownMenu.RadioGroup>
          </DropdownMenu.Popup>
        </DropdownMenu.Positioner></DropdownMenu.Portal>
      </DropdownMenu.Root>
      {conversationActions}
      {hud}
      <span className="composer-hint">{selected ? t('↑↓ 选择 · Tab 补全 · Esc 关闭') : stopping ? t('正在停止') : t(supplement ? 'Enter 补充 · Shift+Enter 换行' : 'Enter 发送 · Shift+Enter 换行')}</span>
      {active?.runId && !active.ended && <Button size="sm" variant="danger" aria-label={t('停止运行')} loading={pending[`stop:${id}`]} disabled={stopping} onClick={stop}><Square /><span className="chat-submit-text">{t('停止')}</span></Button>}
      <Button size="sm" variant="primary" aria-label={selected ? prefix + selected.name : t(supplement ? '补充指令' : '发送')} disabled={sendDisabled} loading={startingSend} onClick={submit}><span className="chat-submit-text">{t(supplement ? '补充指令' : '发送')}</span><ArrowUp aria-hidden /></Button>
    </>}><InputGroupTextarea ref={composerInput} rows={1} aria-label={t('写下问题或拖入图片')} placeholder={t(supplement ? '给正在运行的 Agent 补充指令…' : '写下问题，输入 / 使用命令…')} value={draft}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing || event.shiftKey) return;
        if (event.key === 'Enter' && (waitForIdle || ambiguous || selected?.disabled || stopping && !selected)) event.preventDefault();
        if (!selected) return;
        if (event.key === 'Escape') setMenu({ id, draft, highlight: -1 });
        else if (event.key === 'Tab') {
          if (ambiguous) event.preventDefault();
          else if (suggestions || selected.native) runCommand(selected);
          else editDraft('/' + selected.name);
        }
        else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          setMenu({ id, draft, highlight: (highlight + (event.key === 'ArrowDown' ? 1 : -1) + matches.length) % matches.length });
        } else return;
        event.preventDefault();
        event.stopPropagation();
      }} onChange={event => { setMenu(undefined); editDraft(event.target.value); }} onPaste={event => {
        const files = Array.from(event.clipboardData.files).filter(file => file.type.startsWith('image/'));
        if (files.length) {
          if (!event.clipboardData.getData('text/plain')) event.preventDefault();
          upload(files);
        }
    }} /></ComposerBox>
  </div>;
}
