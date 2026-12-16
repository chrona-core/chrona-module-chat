import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from '../../locale';
import { Quote } from 'lucide-react';
import { Button, ConversationKit, DecisionCard, InlineRenderer, Input, Textarea } from '@chrona/web-ui';
import type { Attachment, ChatMessage, Conversation, Run } from '../../view-types';

import { latestUsage } from '../../controller/provider-telemetry';
import { CopyReplyButton, MessageFooter } from './message-footer';
import { ReplyMarkdown, RunContent, toolLabel, type FileLinkClick } from './tool-trace';
import { liveTextTail, runTranscriptBlocks, runUserMessages } from './run-transcript';
import type { TaskActions } from './subagent-card';

const { MessageScroller, MessageItem, UserBubble } = ConversationKit;
export function runPlainText(run?: Run, fallback?: string, blocks = runTranscriptBlocks(run?.transcript ?? [])) {
  if (!run) return fallback ?? '';
  const text = blocks.flatMap(item => item.kind === 'text' ? [item.text] : []);
  const tail = liveTextTail(run, blocks);
  if (tail) text.push(tail);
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

function ReplyStatus({ sending = false, label }: { sending?: boolean; label?: string }) {
  const t = useTranslation();
  return <div className="chat-reply-status" role="status"><span className="chat-pulse" aria-hidden="true" />{label ?? t(sending ? '正在发送…' : '正在准备回复…')}</div>;
}

export function Thread({ paused, sending, quote, positionKey, conversation, messages, contentUrl, showImage, answer, answering, openHistory, receipt, onFileLink, markRead, taskActions }: {
  paused: boolean; sending: boolean; quote(text: string): void; positionKey: string; conversation?: Conversation; messages: ChatMessage[]; contentUrl(file: Attachment): string; showImage(file: Attachment): void;
  answer(id: string, value: unknown): void; answering(id: string): boolean; openHistory(runId: string): void;
  receipt(id: string): ReactNode;
  onFileLink?: FileLinkClick;
  taskActions: TaskActions;
  markRead?(id: string, replyId: string): Promise<void>;
}) {
  const t = useTranslation();
  const thread = useRef<HTMLDivElement>(null);
  const [initialTop] = useState(() => {
    const top = sessionStorage.getItem(positionKey);
    return top !== null && Number.isFinite(Number(top)) ? Number(top) : undefined;
  });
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
  const live = !!active && !paused && !active.ended && !active.stopRequested && !active.error && !active.executionError &&
    !active.interactions?.some(item => item.status === 'pending');
  const activeBlocks = runTranscriptBlocks(active?.transcript ?? []);
  const tools = activeBlocks.flatMap(block => block.kind === 'tools' ? block.steps.filter(step => !step.result) : []);
  const latest = activeBlocks.at(-1);
  const progress = !live ? undefined : tools.length ? toolLabel(tools[0]!, t, true) + (tools.length > 1 ? ' · ' + t('{0} 项执行中', tools.length) : '')
    : latest?.kind === 'thinking' && latest.partial ? t('正在思考…')
    : latest?.kind === 'text' && latest.partial || active && liveTextTail(active, activeBlocks) ? t('正在生成回复…')
    : activeBlocks.some(block => block.kind !== 'user') ? t('正在处理') : t('正在准备回复…');
  const marker = useRef<HTMLDivElement>(null);
  const [away, setAway] = useState(false);
  useEffect(() => {
    const end = marker.current;
    if (!end || !live) { setAway(false); return; }
    const root = end.closest('.renderer-scroll-area');
    const observer = new IntersectionObserver(([entry]) => {
      if (entry?.rootBounds?.height) setAway(entry.boundingClientRect.top >= entry.rootBounds.bottom);
    }, { root });
    observer.observe(end);
    return () => observer.disconnect();
  }, [live, active?.runId]);
  function quoteButton(message: ChatMessage, text: string) {
    return <span data-chat-message={message.id}>{text && <Button type="button" variant="ghost" size="icon-sm" title={t('引用消息')} aria-label={t('引用消息')}
      onMouseDown={event => event.preventDefault()} onClick={event => {
        const selection = window.getSelection();
        const article = event.currentTarget.closest('article');
        const selected = selection && article?.contains(selection.anchorNode) && article.contains(selection.focusNode) ? selection.toString() : '';
        quote(selected.trim() || text);
      }}><Quote size={13} aria-hidden="true" /></Button>}</span>;
  }
  const renderUser = (message: ChatMessage, at = message.at) => <UserBubble key={message.id} author={t('你')} time={at} actions={quoteButton(message, message.text)}>
    {message.text && <p className="chat-user-text">{message.text}</p>}
    {message.attachments?.map(file => <Button key={file.id} variant="outline" size="sm" className="chat-thumbnail" onClick={() => showImage(file)}><img src={contentUrl(file)} alt="" />{file.name}</Button>)}
    {receipt(message.id)}
  </UserBubble>;
  const turns = messages.filter(message => message.role !== 'user' || !message.runId);
  // Keep the same keyed React subtree when the active run becomes history.
  if (active) turns.push({ id: active.runId ?? 'pending', role: 'assistant', text: '', run: active });
  const last = active?.transcript?.at(-1);
  const lastOutput = last?.kind === 'tool' ? last.output : last && last.kind !== 'user' ? last.text : undefined;
  const contentKey = !conversation && !messages.length ? undefined : [messages.at(-1)?.id, active?.runId, active?.outputSequence, active?.liveReply?.length,
    active?.transcript?.length, lastOutput?.length, active?.interactions?.at(-1)?.id, conversation?.mindUpdates?.length].join(':');
  return <><MessageScroller label={t('消息记录')} follow contentKey={contentKey} initialScrollTop={initialTop}
    onLeave={top => {
      if (!id) return;
      try {
        if (top === undefined) sessionStorage.removeItem(positionKey);
        else sessionStorage.setItem(positionKey, String(top));
      } catch (error) { console.warn('Chat scroll persistence failed', error); }
    }}><div ref={thread} className="chat-column chat-thread">
    {turns.map(message => {
      const running = active && message.run === active;
      if (message.role === 'user') return renderUser(message);
      const inputs = message.run && runUserMessages(message.run, messages);
      const blocks = running ? activeBlocks : runTranscriptBlocks(message.run?.transcript ?? []);
      const copyable = runPlainText(message.run, message.text, blocks);
      const outputs = blocks.flatMap(({ output }) => output?.text.trim() && output.text !== copyable ? [output.text] : []);
      const unread = message.role === 'assistant' && message.id === unreadReplyId;
      const plain = !message.run && message.role !== 'user' && <div data-chat-unread-output={unread ? '' : undefined}>
        <ReplyMarkdown content={message.text} onFileLink={onFileLink} complete />
      </div>;
      return <MessageItem key={message.id} author={t('助手')} time={message.at}>
        {message.run ? <RunContent live={!!running && live} blocks={blocks} run={message.run} conversationId={id} fallback={message.text} openHistory={openHistory} onFileLink={onFileLink} baseDir={conversation?.workspace?.path} unread={unread} taskActions={taskActions}
          renderUser={item => {
            const input = inputs?.confirmed.get(item);
            return input && <div className="chat-run-user">{renderUser(input, item.at || input.at)}</div>;
          }} /> : plain}
        {running && progress && !tools.length && <ReplyStatus label={progress} />}
        {message.run?.interactions?.filter(item => item.status === 'pending' ? running : item.source === 'tool-confirmation').map(item => <div key={item.id} id={running && item.status === 'pending' ? 'chat-question-' + item.id : undefined} tabIndex={-1}>
          <Question item={item} disabled={!running || answering(item.id)} answer={answer.bind(null, item.id)} />
        </div>)}
        <div className="chat-reply-actions"><CopyReplyButton text={copyable} outputs={outputs} />{quoteButton(message, copyable)}</div>
        {!running && <>
        {message.attachments?.map(file => <Button key={file.id} variant="outline" size="sm" className="chat-thumbnail" onClick={() => showImage(file)}><img src={contentUrl(file)} alt="" />{file.name}</Button>)}
        {inputs?.unconfirmed.map(input => <div key={input.id} className="chat-receipt"><strong>{t('未确认插入')}</strong> <span className="chat-user-text">{input.text}</span>{receipt(input.id)}</div>)}
        <MessageFooter usage={latestUsage(message.run)} />
        {receipt(message.id)}
        {message.run?.ended && message.run.runId && <div className="chat-turn-footer chat-actions">
          <InlineRenderer input={{ slot: 'chat.turn-footer', conversationId: conversation?.id, runId: message.run.runId }} />
        </div>}
        </>}
      </MessageItem>;
    })}
    {sending && !paused && !active && <ReplyStatus sending />}
    {live && <div ref={marker} className="chat-progress-end" />}
    {conversation?.mindUpdates?.map((item, index) => <div className="chat-mind-update" key={index} role="status"><strong>{item.goal}</strong><p>{item.nextStep || item.waitReason || item.status}</p></div>)}
  </div></MessageScroller>
    {away && progress && <Button variant="ghost" size="sm" className="chat-progress-jump" onClick={() => {
      const view = marker.current?.closest('.renderer-scroll-area');
      if (view) view.scrollTop = view.scrollHeight;
    }}><i className="chat-pulse" aria-hidden="true" /><span>{progress}</span> ↓ {t('跳到最新消息')}</Button>}
  </>;
}
