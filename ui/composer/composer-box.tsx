import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from 'react';
import { Check, ChevronDown, Paperclip, Send, Square, X } from 'lucide-react';
import { Alert, Button, ConversationKit, DropdownMenu, InlineRenderer, Textarea } from '@chrona/web-ui';
import { useTranslation } from '../../locale';
import type { Attachment, Conversation, ProjectBinding, ProviderConfig } from '../../view-types';

const { ComposerBox } = ConversationKit;

type Props = {
  hud: ReactNode; pendingInputs: ReactNode; id: string; conversation?: Conversation; workspace?: ProjectBinding; remoteOffline: boolean;
  offlineReason?: string; probing: boolean; retry(): void;
  composerInput: RefObject<HTMLTextAreaElement | null>; getDraft(): string; editDraft(text: string): void;
  subscribeDraft(onChange: () => void): () => void;
  pending: Record<string, boolean>; startingSend: boolean; sendBlocked: boolean; requiresText: boolean; stopUnknown: boolean; stopping: boolean;
  openCommand(name: 'new' | 'settings' | 'history' | 'tools'): void;
  send(): void; stop(): void; chooseModel(): void; model: string; modelLabel?: string;
  thinking: string; effort?: ProviderConfig['models'][number]['effort']; chooseThinking(value: string): void; conversationActions: ReactNode;
  upload(files: File[]): void; detach(file: Attachment): void; showImage(file: Attachment): void; contentUrl(file: Attachment): string;
};

export function ChatComposer({ hud, pendingInputs, id, conversation, workspace, remoteOffline, offlineReason, probing, retry,
  composerInput, getDraft, subscribeDraft, editDraft, pending, startingSend, sendBlocked, requiresText, stopUnknown, stopping, openCommand, send, stop, chooseModel,
  model, modelLabel, thinking, effort, chooseThinking, conversationActions, upload, detach, showImage, contentUrl }: Props) {
  const t = useTranslation();
  const draft = useSyncExternalStore(subscribeDraft, getDraft);
  const [menu, setMenu] = useState<{ id: string; draft: string; highlight: number }>();
  const highlight = menu?.id === id && menu.draft === draft ? menu.highlight : 0;
  const [statusVisible, setStatusVisible] = useState(false);
  const thinkingButton = useRef<HTMLButtonElement>(null);
  const highlighted = useRef<HTMLButtonElement>(null);
  const canThink = !pending[`settings:${id}`] && (!!effort?.options.length || !!thinking);
  const commands = [
    { name: 'help', label: t('命令列表'), action: () => editDraft('/') },
    { name: 'new', label: t('新对话'), action: () => openCommand('new') },
    { name: 'model', label: t('选择模型'), action: chooseModel },
    { name: 'thinking', label: t('思考强度'), disabled: !canThink, action: () => thinkingButton.current?.click() },
    { name: 'tools', label: t('应用工具设置'), disabled: !conversation, action: () => openCommand('tools') },
    { name: 'status', label: t('运行状态'), action: () => setStatusVisible(true) },
    { name: 'history', label: t('执行记录'), disabled: !conversation, action: () => openCommand('history') },
    { name: 'settings', label: t('对话设置'), disabled: !conversation, action: () => openCommand('settings') },
  ];
  const term = draft.slice(1).toLowerCase();
  const matches = highlight >= 0 && /^\/[\p{L}\d_-]*$/u.test(draft)
    ? commands.filter(item => item.name.startsWith(term) || item.label.toLowerCase().includes(term)) : [];
  const selected = matches[highlight] ?? matches[0];
  useEffect(() => setStatusVisible(false), [id]);
  useEffect(() => { highlighted.current?.scrollIntoView({ block: 'nearest' }); }, [selected?.name]);
  function runCommand(item: typeof selected) {
    if (item.disabled) return;
    setMenu(undefined);
    if (item.name !== 'help') editDraft('');
    item.action();
  }
  const submit = () => selected ? runCommand(selected) : send();
  const sendDisabled = selected ? !!selected.disabled : sendBlocked || (requiresText && !draft.trim());
  const uploadInput = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const active = conversation?.active;
  const supplement = !!active?.runId && !active.ended;
  const questions = active?.interactions?.filter(item => item.status === 'pending') ?? [];
  const current = active?.settings;
  const configChanged = current && ((current.model ?? '') !== model || (current.thinking ?? '') !== thinking);
  const configLabel = (name?: string, effort?: string) => [name, effort].filter(Boolean).join(' · ') || t('提供方默认');
  const attachments = conversation?.attachments;
  const effortLabel = t('思考 · {0}', thinking || effort?.default || t('提供方默认'));
  return <div className="chat-column chat-composer" data-dragging={dragging || undefined}
    onDragEnter={event => { if (event.dataTransfer.types.includes('Files')) { event.preventDefault(); setDragging(true); } }}
    onDragOver={event => { if (event.dataTransfer.types.includes('Files')) { event.preventDefault(); setDragging(true); } }}
    onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false); }}
    onDrop={event => { event.preventDefault(); setDragging(false); upload(Array.from(event.dataTransfer.files)); }}>
    <div className="chat-pending-inputs">{pendingInputs}</div>
    {!!attachments?.length && <div className="chat-actions chat-draft-files">{attachments.map(file => <span key={file.id} className="chat-actions">
      <Button className="chat-thumbnail" size="sm" variant="outline" onClick={() => showImage(file)}><img src={contentUrl(file)} alt="" />{file.name}</Button>
      <Button variant="ghost" size="xs" aria-label={`${t('移除附件')} · ${file.name}`} disabled={!!active || pending[`detach:${file.id}`]} onClick={() => detach(file)}><X /></Button>
    </span>)}</div>}
    {remoteOffline && workspace && <Alert>{t('远端节点 {0} 当前离线，无法发送新消息。', workspace.hostName)} {offlineReason}
      <Button variant="ghost" size="sm" loading={probing} onClick={retry}>{t('重试探测')}</Button></Alert>}
    {supplement && !stopping && questions.length > 0 && <Button size="sm" variant="outline" type="button" onClick={() => {
      const card = document.getElementById('chat-question-' + questions[0].id);
      if (!card) return;
      card.scrollIntoView({ block: 'center' });
      (card.querySelector<HTMLElement>('input:enabled, textarea:enabled') ?? card).focus({ preventScroll: true });
    }}>{t(questions.every(item => item.source === 'tool-confirmation') ? '查看审批（{0}）' : '前往回答（{0}）', questions.length)}</Button>}
    {configChanged && <div className="chat-receipt" role="status">{t('本轮 {0} · 下轮 {1}', configLabel(current.model, current.thinking), configLabel(model, thinking))}</div>}
    {statusVisible && <div className="chat-receipt" role="status">
      {t('运行状态')} · {stopping ? t('正在停止') : questions.length ? t('需要你回复')
        : active?.error || active?.executionError ? t('执行未完成') : supplement ? t('执行中') : t('空闲')}
      {workspace && <span> · {workspace.hostName}</span>}
      {active?.providerId && <span> · {active.providerId}</span>}
      <Button type="button" variant="ghost" size="xs" aria-label={t('收起状态')} onClick={() => setStatusVisible(false)}><X /></Button>
    </div>}
    {!!selected && <div role="group" aria-label={t('命令列表')} className="chat-command-list">
      {matches.map(item => <Button key={item.name} type="button" variant="ghost" size="sm"
        ref={item === selected ? highlighted : undefined} data-highlighted={item === selected || undefined}
        disabled={item.disabled} onClick={() => runCommand(item)}>
        <code>/{item.name}</code> {item.label}
        {item.disabled && <small>{t(item.name === 'thinking' ? '当前不可用' : '请先打开对话')}</small>}
      </Button>)}
    </div>}
    {stopping && <div role="status" className="chat-receipt">{t(stopUnknown && !pending[`stop:${id}`] ? '暂时无法确认执行是否停止。' : '正在停止')}</div>}
    <ComposerBox hint={selected ? t('↑↓ 选择 · Tab 补全 · Esc 关闭') : stopping ? t('正在停止') : t(supplement ? 'Enter 补充 · Shift+Enter 换行' : 'Enter 发送 · Shift+Enter 换行')} disabled={sendDisabled} onSubmit={submit} actions={<>
      <div className="chat-composer-footer chat-actions">
        <InlineRenderer input={{ slot: 'chat.composer-footer', conversationId: id || undefined }} />
      </div>
      <input type="file" ref={uploadInput} accept="image/png,image/jpeg,image/gif,image/webp" hidden multiple onChange={event => { upload(Array.from(event.target.files ?? [])); event.target.value = ''; }} />
      <Button size="sm" variant="ghost" aria-label={t('附件')} disabled={!!active || pending[`upload:${id}`] || pending['upload:']} onClick={() => uploadInput.current?.click()}><Paperclip /></Button>
      <Button size="sm" variant="ghost" className="chat-model-button" onClick={chooseModel}><span title={modelLabel ?? model}>{modelLabel ?? (model || t('选择模型'))}</span></Button>
      <DropdownMenu.Root>
        <DropdownMenu.Trigger render={<Button size="sm" variant="ghost" className="chat-thinking-button" />}
          aria-label={effortLabel} title={effortLabel} ref={thinkingButton} disabled={!canThink}>
          <span>{effortLabel}</span><span className="chat-effort-short">{thinking || effort?.default || t('提供方默认')}</span><ChevronDown aria-hidden="true" />
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal><DropdownMenu.Positioner className="ui-menu-position" side="top" sideOffset={6}>
          <DropdownMenu.Popup className="shell-menu">
            {['', ...(effort?.options ?? [])].map(option => <DropdownMenu.Item key={option} onClick={() => chooseThinking(option)}>
              {option || t('提供方默认')}{option === thinking && <Check size={14} />}
            </DropdownMenu.Item>)}
          </DropdownMenu.Popup>
        </DropdownMenu.Positioner></DropdownMenu.Portal>
      </DropdownMenu.Root>
      {conversationActions}
      {active?.runId && !active.ended && <Button size="sm" variant="danger" aria-label={t('停止运行')} loading={pending[`stop:${id}`]} disabled={stopping} onClick={stop}><Square /></Button>}
      <Button size="sm" variant="primary" aria-label={selected ? '/' + selected.name : t(supplement ? '补充指令' : '发送')} disabled={sendDisabled} loading={startingSend} onClick={submit}><Send /></Button>
    </>}><Textarea ref={composerInput} rows={1} aria-label={t('写下问题或拖入图片')} placeholder={t(supplement ? '给正在运行的 Agent 补充指令…' : '写下问题，输入 / 使用命令…')} value={draft}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing || event.shiftKey) return;
        if (event.key === 'Enter' && (selected?.disabled || stopping && !selected)) event.preventDefault();
        if (!selected) return;
        if (event.key === 'Escape') setMenu({ id, draft, highlight: -1 });
        else if (event.key === 'Tab') editDraft('/' + selected.name);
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
    {hud}
  </div>;
}
