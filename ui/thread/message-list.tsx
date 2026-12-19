import { useVirtualizer, observeElementOffset } from '@tanstack/react-virtual';
import { useCallback, useImperativeHandle, useLayoutEffect, useMemo, useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from '../../locale';
import { Quote } from 'lucide-react';
import { Button, ConversationKit, DecisionCard, InlineRenderer, Input, Textarea } from '@chrona/web-ui';
import type { Attachment, ChatMessage, Conversation, Run } from '../../view-types';

import { latestUsage } from '../../controller/provider-telemetry';
import { CopyReplyButton, MessageFooter } from './message-footer';
import { ReplyMarkdown, RunContent, toolCount, toolLabel, type FileLinkClick } from './tool-trace';
import { type indexInputs, liveTextTail, runTranscriptBlocks, runUserMessages } from './run-transcript';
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

function needsWindow(history: ChatMessage[]) {
  if (history.length >= 100) return true;
  // A single response can carry more work than dozens of plain turns.
  let weight = history.length;
  for (const message of history) {
    weight += (message.run?.transcript?.length ?? 0) / 2 + (message.text?.length ?? 0) / 1024;
    if (weight >= 100) return true;
  }
  return false;
}

export const followThreshold = 24;

export function Thread({ followKey, jump, focusComposer, inputIndex, pending, receipts, paused, sending, quote, positionKey, conversation, messages, contentUrl, showImage, answer, answering, openHistory, receipt, onFileLink, markRead, taskActions }: {
  focusComposer(): void;
  followKey?: string; jump: React.Ref<((messageId: string) => void)>; inputIndex: ReturnType<typeof indexInputs>;
  pending: Record<string, boolean>; receipts: string;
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
  const active = conversation?.active;
  const history = useMemo(() => messages.filter(message => message.role !== 'user' || !message.runId), [messages]);
  // Keep the latest turn keyed alongside the live reply so completion preserves open tools.
  const virtualized = useMemo(() => needsWindow(history), [history]);
  const count = virtualized ? history.length - 1 : 0;
  const events = useRef({ quote, showImage, openHistory, taskActions, onFileLink });
  useLayoutEffect(() => { events.current = { quote, showImage, openHistory, taskActions, onFileLink }; });
  const followLink = useCallback<FileLinkClick>((...args) => events.current.onFileLink?.(...args) ?? false, []);
  const keyAt = useCallback((index: number) => history[index].id, [history]);
  const list = useVirtualizer<HTMLDivElement, HTMLDivElement, string>({
    enabled: virtualized, count, getItemKey: keyAt, overscan: 5, gap: 16,
    getScrollElement: () => thread.current?.closest<HTMLDivElement>('.renderer-scroll-area') ?? null,
    estimateSize: i => history[i].role === 'user' ? 78 : 140,
    initialRect: { width: 0, height: 800 }, initialOffset: initialTop ?? 0,
    // The shared scroller owns restoration and following. Keep its initial write on mount.
    scrollToFn: (offset, options, instance) => {
      const view = instance.scrollElement;
      // A measurement correction is relative to the previous virtual offset. While pinned,
      // the shared ResizeObserver already follows the new total height.
      if (view && (options.behavior || options.adjustments && !view.hasAttribute('data-following'))) {
        view.scrollTop = offset + (options.adjustments ?? 0);
      }
    },
    observeElementOffset: (instance, notify) => {
      // React Activity can reconnect at the same offset without firing a scroll event.
      notify(instance.scrollElement?.scrollTop ?? 0, false);
      return observeElementOffset(instance, notify);
    },
  });
  const rows = virtualized ? list.getVirtualItems() : [];
  useImperativeHandle(jump, () => messageId => {
    const message = messages.find(entry => entry.id === messageId);
    const index = history.findIndex(entry => entry.id === messageId || (message?.runId && entry.run?.runId === message.runId));
    const article = () => thread.current?.querySelector('[data-chat-message="' + CSS.escape(messageId) + '"]')?.closest('article');
    const target = article();
    if (target) target.scrollIntoView({ block: 'center' });
    else if (virtualized && index >= 0) {
      const view = list.scrollElement;
      const offset = list.getOffsetForIndex(index, 'center');
      if (view && offset) view.scrollTop = offset[0];
      requestAnimationFrame(() => article()?.scrollIntoView({ block: 'center' }));
    }
  });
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
  }, [id, unreadReplyId, markRead, rows[0]?.index, rows.at(-1)?.index]);
  const live = !!active && !paused && !active.ended && !active.stopRequested && !active.error && !active.executionError &&
    !active.interactions?.some(item => item.status === 'pending');
  const activeBlocks = active?.transcript ? runTranscriptBlocks(active.transcript) : [];
  const tools = activeBlocks.flatMap(block => block.kind === 'tools' ? block.steps.filter(step => !step.result) : []);
  const latest = activeBlocks.at(-1);
  const progress = !live ? undefined : !active.runId ? t('正在发送…') : tools.length ? toolLabel(tools[0]!, t, true) + (tools.length > 1 ? ' · ' + toolCount(tools, t) : '')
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
        events.current.quote(selected.trim() || text);
      }}><Quote size={13} aria-hidden="true" /></Button>}</span>;
  }
  const renderUser = (message: ChatMessage, at = message.at) => <UserBubble key={message.id} author={t('你')} time={at} actions={quoteButton(message, message.text)}>
    {message.text && <p className="chat-user-text">{message.text}</p>}
    {message.attachments?.map(file => <Button key={file.id} variant="outline" size="sm" className="chat-thumbnail" onClick={() => events.current.showImage(file)}><img src={contentUrl(file)} alt="" />{file.name}</Button>)}
    {receipt(message.id)}
  </UserBubble>;
  function renderTurn(message: ChatMessage) {
    const running = active && message.run === active;
    if (message.role === 'user') return renderUser(message);
    const inputs = message.run && runUserMessages(message.run, inputIndex);
    const blocks = running ? activeBlocks : message.run?.transcript ? runTranscriptBlocks(message.run.transcript) : [];
    const copyable = runPlainText(message.run, message.text, blocks);
    const outputs = blocks.flatMap(({ output }) => output?.text.trim() && output.text !== copyable ? [output.text] : []);
    const unread = message.role === 'assistant' && message.id === unreadReplyId;
    const plain = !message.run && message.role !== 'user' && <div data-chat-unread-output={unread ? '' : undefined}>
      <ReplyMarkdown content={message.text} onFileLink={followLink} complete />
    </div>;
    return <MessageItem key={message.id} author={t('助手')} time={message.at}>
      {message.run ? <RunContent live={!!running && live} blocks={blocks} run={message.run} conversationId={id} fallback={message.text} openHistory={target => events.current.openHistory(target)} onFileLink={followLink} baseDir={conversation?.workspace?.path} unread={unread} taskActions={{ ...taskActions,
        inspect: item => events.current.taskActions.inspect(item), openConversation: target => events.current.taskActions.openConversation(target),
        stop: target => events.current.taskActions.stop(target), locate: item => events.current.taskActions.locate(item),
      }}
        renderUser={item => {
          const input = inputs?.confirmed.get(item);
          return input && <div className="chat-run-user">{renderUser(input, item.at || input.at)}</div>;
        }} /> : plain}
      {running && progress && <ReplyStatus label={progress} />}
      {message.run?.interactions?.filter(item => item.status === 'pending' ? running : item.source === 'tool-confirmation').map(item => <div key={item.id} id={running && item.status === 'pending' ? 'chat-question-' + item.id : undefined} tabIndex={-1}>
        <Question item={item} disabled={!running || answering(item.id)} answer={answer.bind(null, item.id)} />
      </div>)}
      <div className="chat-reply-actions"><CopyReplyButton text={copyable} outputs={outputs} />{quoteButton(message, copyable)}</div>
      {!running && <>
      {message.attachments?.map(file => <Button key={file.id} variant="outline" size="sm" className="chat-thumbnail" onClick={() => events.current.showImage(file)}><img src={contentUrl(file)} alt="" />{file.name}</Button>)}
      {inputs?.unconfirmed.map(input => <div key={input.id} className="chat-receipt"><strong>{t('未确认插入')}</strong> <span className="chat-user-text">{input.text}</span>{receipt(input.id)}</div>)}
      <MessageFooter usage={latestUsage(message.run)} />
      {receipt(message.id)}
      {message.run?.ended && message.run.runId && <div className="chat-turn-footer chat-actions">
        <InlineRenderer input={{ slot: 'chat.turn-footer', conversationId: conversation?.id, runId: message.run.runId }} />
      </div>}
      </>}
    </MessageItem>;
  }
  const visible = useMemo(() => {
    if (!virtualized) return history.map(renderTurn);
    return [<div key="virtual-history" style={{ position: 'relative', height: list.getTotalSize() }}>{rows.map(row => <div className="chat-virtual-turn" key={row.key} data-index={row.index} ref={list.measureElement}
      style={{ transform: 'translateY(' + row.start + 'px)' }}>{renderTurn(history[row.index])}</div>)}</div>, renderTurn(history[count])];
  }, [history, virtualized, virtualized ? rows : null, pending, receipts, unreadReplyId, followLink, conversation?.workspace?.path, t]);
  const last = active?.transcript?.at(-1);
  const lastOutput = last?.kind === 'tool' ? last.output : last && last.kind !== 'user' ? last.text : undefined;
  const contentKey = !conversation && !messages.length ? undefined : [messages.at(-1)?.id, active?.runId, active?.outputSequence, active?.liveReply?.length,
    active?.transcript?.length, lastOutput?.length, last?.kind === 'tool' && last.argumentChars, active?.interactions?.at(-1)?.id, conversation?.mindUpdates?.length].join(':');
  return <><MessageScroller followKey={followKey} label={t('消息记录')} follow followThreshold={followThreshold} onJumpToLatest={focusComposer} contentKey={contentKey} initialScrollTop={initialTop}
    onLeave={top => {
      if (!id) return;
      try {
        if (top === undefined) sessionStorage.removeItem(positionKey);
        else sessionStorage.setItem(positionKey, String(top));
      } catch (error) { console.warn('Chat scroll persistence failed', error); }
    }}><div ref={thread} className="chat-column chat-thread">
    {active ? [...visible, renderTurn({ id: active.runId ?? 'pending', role: 'assistant', text: '', run: active })] : visible}
    {sending && !active && <MessageItem author={t('助手')}>
      {paused ? <div className="chat-reply-status" role="status">{t('正在发送…')}</div> : <ReplyStatus sending />}
    </MessageItem>}
    {live && <div ref={marker} className="chat-progress-end" />}
    {conversation?.mindUpdates?.map((item, index) => <div className="chat-mind-update" key={index} role="status"><strong>{item.goal}</strong><p>{item.nextStep || item.waitReason || item.status}</p></div>)}
  </div></MessageScroller>
    {away && progress && <Button variant="ghost" size="sm" className="chat-progress-jump" onClick={() => {
      const view = marker.current?.closest('.renderer-scroll-area');
      if (view) view.scrollTop = view.scrollHeight;
      focusComposer();
    }}><i className="chat-pulse" aria-hidden="true" /><span>{progress}</span> ↓ {t('跳到最新消息')}</Button>}
  </>;
}
