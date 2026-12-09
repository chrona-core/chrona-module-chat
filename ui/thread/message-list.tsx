import { useEffect, useRef, type ComponentProps, type ReactNode } from 'react';
import { useTranslation } from '../../locale';
import { Button, ConversationKit, DecisionCard, InlineRenderer, Input, Markdown, Textarea } from '@chrona/web-ui';
import type { Attachment, ChatMessage, Conversation, Run } from '../../view-types';

import { latestUsage } from '../../controller/provider-telemetry';
import { CopyReplyButton, MessageFooter } from './message-footer';
import { renderInlineCode, renderInlineTable, RunContent, type FileLinkClick } from './tool-trace';
import { runTranscriptBlocks, runUserMessages } from './run-transcript';

const { MessageScroller, MessageItem, UserBubble } = ConversationKit;
function runPlainText(run?: Run, fallback?: string) {
  if (!run) return fallback ?? '';
  const blocks = runTranscriptBlocks(run.transcript ?? []);
  const text = blocks.flatMap(item => item.kind === 'text' ? [item.text] : []);
  if (run.liveReply && !blocks.some(item => item.kind === 'text' && item.partial)) text.push(run.liveReply);
  return text.join('\n\n') || fallback || '';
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

export function Thread({ conversation, messages, contentUrl, showImage, answer, answering, openHistory, receipt, onFileLink, markRead, onInspectSubagent, openConversation }: {
  conversation?: Conversation; messages: ChatMessage[]; contentUrl(file: Attachment): string; showImage(file: Attachment): void;
  answer(id: string, value: unknown): void; answering(id: string): boolean; openHistory(runId: string): void;
  receipt(id: string): ReactNode;
  onFileLink?: FileLinkClick;
  onInspectSubagent?: ComponentProps<typeof RunContent>['onInspectSubagent'];
  openConversation?(id: string): void;
  markRead?(id: string, replyId: string): Promise<void>;
}) {
  const t = useTranslation();
  const thread = useRef<HTMLDivElement>(null);
  const id = conversation?.id;
  const unreadReplyId = conversation?.unread ? conversation.latestCompletedReply?.id : undefined;
  useEffect(() => {
    if (!thread.current || !id || !unreadReplyId || !markRead) return;
    const outputs = thread.current.querySelectorAll('[data-chat-unread-output]');
    let submitted = false;
    let disposed = false;
    const observer = new IntersectionObserver(entries => {
      if (disposed || submitted || document.visibilityState !== 'visible' || !entries.some(entry =>
        entry.isIntersecting && entry.intersectionRect.height > 0 && entry.intersectionRect.width > 0 &&
        entry.target.isConnected && !entry.target.closest('[inert], [aria-hidden="true"]'),
      )) return;
      submitted = true;
      void markRead(id, unreadReplyId).catch(error => {
        submitted = false;
        console.error('Could not acknowledge the viewed Chat reply', error);
      });
    });
    const observeVisible = () => {
      observer.takeRecords();
      observer.disconnect();
      if (document.visibilityState === 'visible') outputs.forEach(output => observer.observe(output));
    };
    document.addEventListener('visibilitychange', observeVisible);
    observeVisible();
    return () => {
      disposed = true;
      document.removeEventListener('visibilitychange', observeVisible);
      observer.disconnect();
    };
  }, [id, unreadReplyId, markRead]);
  const active = conversation?.active;
  const renderUser = (message: ChatMessage, at = message.at) => <UserBubble key={message.id} author={t('你')} time={at}>
    {message.text && <p className="chat-user-text">{message.text}</p>}
    {message.attachments?.map(file => <Button key={file.id} variant="outline" size="sm" className="chat-thumbnail" onClick={() => showImage(file)}><img src={contentUrl(file)} alt="" />{file.name}</Button>)}
    {receipt(message.id)}
  </UserBubble>;
  const activeInputs = active && runUserMessages(active, messages);
  return <MessageScroller label={t('消息记录')} follow><div ref={thread} className="chat-column chat-thread">
    {messages.filter(message => message.role !== 'user' || !message.runId).map(message => {
      if (message.role === 'user') return renderUser(message);
      const inputs = message.run && runUserMessages(message.run, messages);
      const copyable = runPlainText(message.run, message.text);
      const unread = message.role === 'assistant' && message.id === unreadReplyId;
      const plain = !message.run && message.role !== 'user' && <div data-chat-unread-output={unread ? '' : undefined}>
        <Markdown content={message.text} renderCode={renderInlineCode} renderTable={renderInlineTable} onLinkClick={onFileLink ? href => onFileLink(href) : undefined} />
      </div>;
      return <MessageItem key={message.id} author={t('助手')} time={message.at} actions={copyable ? <CopyReplyButton text={copyable} /> : undefined}>
        {message.run ? <RunContent run={message.run} conversationId={id} fallback={message.text} openHistory={openHistory} onFileLink={onFileLink} baseDir={conversation?.workspace?.path} unread={unread} onInspectSubagent={onInspectSubagent} openConversation={openConversation}
          renderUser={item => {
            const input = inputs?.confirmed.get(item);
            return input && <div className="chat-run-user">{renderUser(input, item.at || input.at)}</div>;
          }} /> : plain}
        {message.run?.interactions?.filter(item => item.source === 'tool-confirmation' && item.status !== 'pending').map(item => <Question key={item.id} item={item} disabled answer={answer.bind(null, item.id)} />)}
        {message.attachments?.map(file => <Button key={file.id} variant="outline" size="sm" className="chat-thumbnail" onClick={() => showImage(file)}><img src={contentUrl(file)} alt="" />{file.name}</Button>)}
        {inputs?.unconfirmed.map(input => <div key={input.id} className="chat-receipt"><strong>{t('未确认插入')}</strong> <span className="chat-user-text">{input.text}</span>{receipt(input.id)}</div>)}
        <MessageFooter usage={latestUsage(message.run)} />
        {receipt(message.id)}
        {message.run?.ended && message.run.runId && <div className="chat-turn-footer chat-actions">
          <InlineRenderer input={{ slot: 'chat.turn-footer', conversationId: conversation?.id, runId: message.run.runId }} />
        </div>}
      </MessageItem>;
    })}
    {active && <MessageItem author={t('助手')} actions={<CopyReplyButton text={runPlainText(active)} />}><RunContent run={active} conversationId={conversation?.id} openHistory={openHistory} onFileLink={onFileLink} baseDir={conversation?.workspace?.path} onInspectSubagent={onInspectSubagent} openConversation={openConversation}
      renderUser={item => {
        const input = activeInputs?.confirmed.get(item);
        return input && <div className="chat-run-user">{renderUser(input, item.at || input.at)}</div>;
      }} />
      {!active.transcript?.some(item => item.kind !== 'user' || item.inputId) && !active.liveReply && !active.error && <p role="status">{t('正在准备回复…')}</p>}
      {active.interactions?.filter(item => item.status === 'pending' || item.source === 'tool-confirmation').map(item => <Question key={item.id} item={item} disabled={answering(item.id)} answer={value => answer(item.id, value)} />)}
    </MessageItem>}
    {conversation?.mindUpdates?.map((item, index) => <div className="chat-mind-update" key={index} role="status"><strong>{item.goal}</strong><p>{item.nextStep || item.waitReason || item.status}</p></div>)}
  </div></MessageScroller>;
}
