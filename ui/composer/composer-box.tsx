import { useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from 'react';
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
  pending: Record<string, boolean>; startingSend: boolean; sendBlocked: boolean; requiresText: boolean; stopUnknown: boolean;
  send(): void; stop(): void; chooseModel(): void; model: string; modelLabel?: string;
  thinking: string; effort?: ProviderConfig['models'][number]['effort']; chooseThinking(value: string): void; conversationActions: ReactNode;
  upload(files: File[]): void; detach(file: Attachment): void; showImage(file: Attachment): void; contentUrl(file: Attachment): string;
};

export function ChatComposer({ hud, pendingInputs, id, conversation, workspace, remoteOffline, offlineReason, probing, retry,
  composerInput, getDraft, subscribeDraft, editDraft, pending, startingSend, sendBlocked, requiresText, stopUnknown, send, stop, chooseModel,
  model, modelLabel, thinking, effort, chooseThinking, conversationActions, upload, detach, showImage, contentUrl }: Props) {
  const t = useTranslation();
  const draft = useSyncExternalStore(subscribeDraft, getDraft);
  const sendDisabled = sendBlocked || (requiresText && !draft.trim());
  const uploadInput = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const active = conversation?.active;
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
    <ComposerBox hint={t('Enter 发送 · Shift+Enter 换行')} disabled={sendDisabled} onSubmit={send} actions={<>
      <div className="chat-composer-footer chat-actions">
        <InlineRenderer input={{ slot: 'chat.composer-footer', conversationId: id || undefined }} />
      </div>
      <input type="file" ref={uploadInput} accept="image/png,image/jpeg,image/gif,image/webp" hidden multiple onChange={event => { upload(Array.from(event.target.files ?? [])); event.target.value = ''; }} />
      <Button size="sm" variant="ghost" aria-label={t('附件')} disabled={!!active || pending[`upload:${id}`] || pending['upload:']} onClick={() => uploadInput.current?.click()}><Paperclip /></Button>
      <Button size="sm" variant="ghost" className="chat-model-button" onClick={chooseModel}><span title={modelLabel ?? model}>{modelLabel ?? (model || t('选择模型'))}</span></Button>
      <DropdownMenu.Root>
        <DropdownMenu.Trigger render={<Button size="sm" variant="ghost" className="chat-thinking-button" />}
          aria-label={effortLabel} title={effortLabel} disabled={!!pending[`settings:${id}`] || (!effort?.options.length && !thinking)}>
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
      {active?.runId && !active.ended && <Button size="sm" variant="danger" aria-label={t('停止运行')} loading={pending[`stop:${id}`]} disabled={active.stopRequested || stopUnknown} onClick={stop}><Square /></Button>}
      <Button size="sm" variant="primary" aria-label={t('发送')} disabled={sendDisabled} loading={startingSend} onClick={send}><Send /></Button>
    </>}><Textarea ref={composerInput} rows={1} aria-label={t('写下问题或拖入图片')} placeholder={t('写下问题或拖入图片')} value={draft} onChange={event => editDraft(event.target.value)} onPaste={event => {
      const files = Array.from(event.clipboardData.files).filter(file => file.type.startsWith('image/'));
      if (files.length) { event.preventDefault(); upload(files); }
    }} /></ComposerBox>
    {hud}
  </div>;
}
