import { useState, type ReactNode } from 'react';
import { useTranslation } from '../../locale';
import { Button, ConversationKit, DecisionCard, Input, Markdown, Textarea } from '@chrona/web-ui';
import { Check, Copy } from 'lucide-react';
import type { Attachment, Conversation, Run } from '../../view-types';

import { latestUsage } from '../../controller/provider-telemetry';
import { MessageFooter } from './message-footer';
import { renderInlineCode, RunContent, type FileLinkClick } from './tool-trace';

const { MessageScroller, MessageItem, UserBubble } = ConversationKit;
function runPlainText(run?: Run, fallback?: string) {
  if (!run) return fallback ?? '';
  const transcriptText = (run.transcript ?? [])
    .filter((item): item is { kind: 'text'; text: string } => item.kind === 'text')
    .map(item => item.text)
    .join('');
  return (transcriptText + (run.liveReply ?? '')) || fallback || '';
}

function CopyReplyButton({ text }: { text: string }) {
  const t = useTranslation();
  const [copied, setCopied] = useState(false);
  if (!text.trim()) return null;
  return <span className="message-actions" data-copied={copied || undefined}>
    <Button type="button" variant="ghost" size="icon-sm" aria-label={t(copied ? '已复制' : '复制消息')} title={t(copied ? '已复制' : '复制消息')} onClick={() => {
      void navigator.clipboard?.writeText(text).then(() => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1600);
      });
    }}>{copied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}</Button>
  </span>;
}

function Question({ item, disabled, answer }: { item: NonNullable<Run['interactions']>[number]; disabled: boolean; answer(input: unknown): void }) {
  const t = useTranslation();
  const {question} = item;
  const submission = question.method === 'select' && question.options[0] === 'Submit';
  if (item.source === 'tool-confirmation') return <DecisionCard source={t('工具调用确认')} title={question.title} description={question.message} actions={item.status === 'pending' ? <>
    <Button variant="primary" size="sm" disabled={disabled} onClick={() => answer({decision:'submit', value:0})}>{t(submission ? '提交' : '仅允许这次')}</Button>
    {question.options.length > 1 && <Button variant="outline" size="sm" disabled={disabled} onClick={() => answer({decision:'submit', value:1})}>{t('本次对话允许')}</Button>}
    <Button variant="outline" size="sm" disabled={disabled} onClick={() => answer({decision:'cancel'})}>{t(submission ? '取消' : '拒绝')}</Button>
  </> : <span role="status">{item.status === 'answered' ? t(submission ? '已确认提交' : '已允许调用') : item.status === 'expired' ? t('确认已超时') : item.status === 'cancelled' ? t(submission ? '已取消提交' : '已拒绝调用') : t('确认已结束')}</span>} />;
  const options = question.method === 'confirm' ? [t('确认'), t('否')] : question.method === 'select' ? question.options : null;
  return <DecisionCard title={question.title} description={question.message}>
    <form className="chat-stack" onSubmit={event => {
      event.preventDefault();
      const value = String(new FormData(event.currentTarget).get('answer') ?? '');
      answer({ decision: 'submit', value: question.method === 'confirm' ? value === '0' : options ? Number(value) : value });
    }}>
      {options ? <fieldset>{options.map((option, index) => <label className="chat-check" key={index}><input type="radio" name="answer" value={index} required disabled={disabled} />{option}</label>)}</fieldset> :
        question.method === 'editor' ? <Textarea aria-label={t('回答')} name="answer" defaultValue={question.prefill} disabled={disabled} /> : <Input aria-label={t('回答')} name="answer" defaultValue={question.prefill} disabled={disabled} />}
      <div className="chat-actions"><Button type="submit" size="sm" disabled={disabled}>{t('提交回答')}</Button><Button type="button" variant="outline" size="sm" disabled={disabled} onClick={() => answer({decision:'cancel'})}>{t('取消提问')}</Button></div>
    </form>
  </DecisionCard>;
}

type Message = Conversation['messages'][number];
export function Thread({ conversation, previews, contentUrl, showImage, answer, answering, openHistory, receipt, onFileLink }: {
  conversation?: Conversation; previews: Message[]; contentUrl(file: Attachment): string; showImage(file: Attachment): void;
  answer(id: string, value: unknown): void; answering(id: string): boolean; openHistory(runId: string): void;
  receipt(id: string): ReactNode;
  onFileLink?: FileLinkClick;
}) {
  const t = useTranslation();
  const active = conversation?.active;
  const recorded = conversation?.messages ?? [];
  const messages = [...recorded, ...previews.filter(preview => !recorded.some(message => message.id === preview.id))];
  return <MessageScroller label={t('消息记录')} follow><div className="chat-column chat-thread">
    {messages.map(message => {
      const Body = message.role === 'user' ? UserBubble : MessageItem;
      const copyable = message.role !== 'user' ? runPlainText(message.run, message.text) : '';
      return <Body key={message.id} author={t(message.role === 'user' ? '你' : '助手')} time={message.at} actions={copyable ? <CopyReplyButton text={copyable} /> : undefined}>
        {message.role === 'user' ? <p className="chat-user-text">{message.text}</p> : message.run ? <RunContent run={message.run} fallback={message.text} openHistory={openHistory} onFileLink={onFileLink} baseDir={conversation?.workspace?.path} /> : <Markdown content={message.text} renderCode={renderInlineCode} onLinkClick={onFileLink ? href => onFileLink(href) : undefined} />}
        {message.run?.interactions?.filter(item => item.source === 'tool-confirmation' && item.status !== 'pending').map(item => <Question key={item.id} item={item} disabled answer={answer.bind(null, item.id)} />)}
        {message.attachments?.map(file => <Button key={file.id} variant="outline" size="sm" className="chat-thumbnail" onClick={() => showImage(file)}><img src={contentUrl(file)} alt="" />{file.name}</Button>)}
        <MessageFooter usage={latestUsage(message.run)} />
        {receipt(message.id)}
      </Body>;
    })}
    {active && <MessageItem author={t('助手')} actions={<CopyReplyButton text={runPlainText(active)} />}><RunContent run={active} openHistory={openHistory} onFileLink={onFileLink} baseDir={conversation?.workspace?.path} />
      {!active.transcript?.length && !active.liveReply && !active.error && <p role="status">{t('正在准备回复…')}</p>}
      {active.interactions?.filter(item => item.status === 'pending' || item.source === 'tool-confirmation').map(item => <Question key={item.id} item={item} disabled={answering(item.id)} answer={value => answer(item.id, value)} />)}
    </MessageItem>}
    {conversation?.mindUpdates?.map((item, index) => <div className="chat-mind-update" key={index} role="status"><strong>{item.goal}</strong><p>{item.nextStep || item.waitReason || item.status}</p></div>)}
  </div></MessageScroller>;
}
