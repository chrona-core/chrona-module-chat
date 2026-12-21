import { useVirtualizer, observeElementOffset } from '@tanstack/react-virtual';
import { useCallback, useImperativeHandle, useLayoutEffect, useMemo, useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from '../../locale';
import { Quote } from 'lucide-react';
import { useModuleHost, Button, AttachmentTrigger, Questionnaire, ConversationKit, DecisionCard, InlineRenderer, Input, Textarea } from '@chrona/web-ui';
import { useQuery } from '@tanstack/react-query';
import type { HistoryPage } from '../../panels';
import type { Attachment, ChatMessage, Conversation, Run, TranscriptItem } from '../../view-types';

import { latestUsage } from '../../controller/provider-telemetry';
import { CopyReplyButton, MessageFooter } from './message-footer';
import { ReplyMarkdown, RunContent, toolCount, toolLabel, type FileLinkClick } from './tool-trace';
import { indexInputs, liveTextTail, runTranscriptBlocks, runUserMessages } from './run-transcript';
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
    <Questionnaire.Root className="chat-stack" onSubmit={event => {
      event.preventDefault();
      const value = String(new FormData(event.currentTarget).get('answer') ?? '');
      answer({ decision: 'submit', value: question.method === 'confirm' ? value === '0' : options ? Number(value) : value });
    }}>
      {options ? <Questionnaire.Item name="answer" required disabled={disabled} aria-label={question.title || t('回答')}>
        <Questionnaire.Choices>{options.map((option, index) => <Questionnaire.Choice className="chat-check" key={index} value={String(index)}>
          <Questionnaire.ChoiceInput className="ui-radio" /><Questionnaire.ChoiceLabel>{option}</Questionnaire.ChoiceLabel>
        </Questionnaire.Choice>)}</Questionnaire.Choices>
      </Questionnaire.Item> :
        question.method === 'editor' ? <Textarea aria-label={t('回答')} name="answer" defaultValue={question.prefill} disabled={disabled} /> : <Input aria-label={t('回答')} name="answer" defaultValue={question.prefill} disabled={disabled} />}
      <div className="chat-actions"><Button type="submit" size="sm" disabled={disabled}>{t('提交回答')}</Button><Button type="button" variant="outline" size="sm" disabled={disabled} onClick={() => answer({decision:'cancel'})}>{t('取消提问')}</Button></div>
    </Questionnaire.Root>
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

function ArchivedTurn({ id, message, version, render }: {
  id: string; message: ChatMessage; version?: string; render(message: ChatMessage, notice?: ReactNode): ReactNode;
}) {
  const host = useModuleHost(), t = useTranslation();
  const runId = message.run!.runId!;
  const archive = useQuery({
    queryKey: ['chrona-module', host.moduleId, host.hash, 'archive', id, runId, version],
    staleTime: Infinity, gcTime: 60_000, retry: false,
    queryFn: async ({ signal }) => {
      const transcript: TranscriptItem[] = [];
      let cursor: string | undefined, gaps = 0;
      do {
        signal.throwIfAborted();
        const page: HistoryPage = await host.call<HistoryPage>('transcript-page', { id, runId, archive: true, cursor });
        if (page.status !== 'available' || page.nextCursor && page.nextCursor === cursor) throw Error('Archive unavailable');
        transcript.push(...page.items);
        gaps += page.gaps.length;
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
      return { transcript, gaps };
    },
  });
  if (!archive.data) return render(message, archive.isError ? <div role="alert">
    {t('无法读取这页执行记录。')} <Button size="sm" variant="outline" onClick={() => void archive.refetch()}>{t('重试读取')}</Button>
  </div> : <div role="status" className="chat-muted">{t('正在读取执行记录…')}</div>);
  const { transcript, gaps } = archive.data;
  // An oversized final text can be absent even when earlier progress was restored.
  const last = transcript.findLast(item => item.kind === 'text' && !item.thinking);
  const keepPreview = gaps && message.text && last?.kind === 'text' && !last.text.startsWith(message.text);
  const items = keepPreview ? [...transcript, { kind: 'text' as const, text: message.text, messageId: message.id }] : transcript;
  return render({ ...message, run: { ...message.run, transcript: items } },
    gaps ? <div role="status" className="chat-muted">{t('有 {0} 处记录无法读取。', gaps)}</div> : null);
}

function MessageDetail({ id, seq }: { id: string; seq: number }) {
  const t = useTranslation(), host = useModuleHost();
  const [page, setPage] = useState<{ text: string; next: number | null; offsets: number[] }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function load(offsets: number[]) {
    setBusy(true);
    setError('');
    try {
      const result = await host.call<{ text: string; next: number | null }>('read', { id, cached: true, detailSeq: seq, offset: offsets.at(-1) });
      setPage({ ...result, offsets });
    } catch (cause) { setError(String(cause)); } finally { setBusy(false); }
  }
  return <div>
    {error && <p role="alert">{error}</p>}
    {page && <pre className="chat-user-text">{page.text}</pre>}
    <Button size="sm" variant="outline" disabled={busy} onClick={() => page ? setPage(undefined) : void load([0])}>
      {page ? t('收起正文') : t('分段查看完整内容')}
    </Button>
    {page && page.offsets.length > 1 && <Button size="sm" variant="ghost" disabled={busy} onClick={() => void load(page.offsets.slice(0, -1))}>{t('上一段')}</Button>}
    {page && page.next !== null && <Button size="sm" variant="ghost" disabled={busy} onClick={() => void load([...page.offsets, page.next!])}>{t('下一段')}</Button>}
  </div>;
}

export function Thread({ followKey, jump, focusComposer, inputIndex: tailInputs, pending, receipts, paused, sending, quote, positionKey, conversation, messages: tail, contentUrl, showImage, answer, answering, openHistory, receipt, onFileLink, markRead, taskActions }: {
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
  const host = useModuleHost();
  const [reading, setReading] = useState<Conversation>();
  const [loading, setLoading] = useState(false);
  const [pageError, setPageError] = useState('');
  const request = useRef(0);
  const older = reading && reading.id === id ? reading : undefined;
  const messages = older?.messages ?? tail;
  const inputIndex = useMemo(() => older ? indexInputs(messages) : tailInputs, [older, messages, tailInputs]);
  const active = older ? null : conversation?.active;
  const first = (older ?? conversation)?.window?.first ?? 1;
  const lastSeq = older?.messages.at(-1)?.seq ?? 0;
  function latestPage() {
    request.current++;
    setPageError(''); setLoading(false); setReading(undefined);
  }
  useLayoutEffect(() => { latestPage(); }, [id, followKey]);
  async function move(direction: 'before' | 'after') {
    const ticket = ++request.current;
    setLoading(true); setPageError('');
    try {
      const page = await host.call<Conversation>('read', { id, cached: true,
        ...(direction === 'before' ? { beforeSeq: first } : { afterSeq: lastSeq }) });
      if (ticket !== request.current) return;
      if (page.messages.length) setReading(page);
      else latestPage();
    } catch (cause) { if (ticket === request.current) setPageError(String(cause)); }
    finally { if (ticket === request.current) setLoading(false); }
  }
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
    {message.abbreviated && id && message.seq && <MessageDetail id={id} seq={message.seq} />}
    {message.attachments?.map(file => <AttachmentTrigger key={file.id} className="chat-thumbnail" onClick={() => events.current.showImage(file)}><img src={contentUrl(file)} alt="" />{file.name}</AttachmentTrigger>)}
    {receipt(message.id)}
  </UserBubble>;
  function renderTurn(message: ChatMessage) {
    if (message.role === 'user') return renderUser(message);
    if (message.abbreviated && id && message.seq && message.run?.runId) {
      const version = (older ?? conversation)?.window?.versions[message.seq - first];
      return <ArchivedTurn key={message.id} id={id} message={message} version={version} render={renderAssistant} />;
    }
    return renderAssistant(message);
  }
  function renderAssistant(message: ChatMessage, notice?: ReactNode) {
    const running = active && message.run === active;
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
      {notice}
      {running && progress && <ReplyStatus label={progress} />}
      {message.run?.interactions?.filter(item => item.status === 'pending' ? running : item.source === 'tool-confirmation').map(item => <div key={item.id} id={running && item.status === 'pending' ? 'chat-question-' + item.id : undefined} tabIndex={-1}>
        <Question item={item} disabled={!running || answering(item.id)} answer={answer.bind(null, item.id)} />
      </div>)}
      {message.abbreviated && id && message.seq && <MessageDetail id={id} seq={message.seq} />}
      <div className="chat-reply-actions"><CopyReplyButton text={copyable} outputs={outputs} />{quoteButton(message, copyable)}</div>
      {!running && <>
      {message.attachments?.map(file => <AttachmentTrigger key={file.id} className="chat-thumbnail" onClick={() => events.current.showImage(file)}><img src={contentUrl(file)} alt="" />{file.name}</AttachmentTrigger>)}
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
  return <><MessageScroller key={older ? 'history:' + first : 'tail'} followKey={followKey} label={t('消息记录')} follow followThreshold={followThreshold} onJumpToLatest={focusComposer} contentKey={contentKey} initialScrollTop={older ? undefined : initialTop}
    onLeave={top => {
      if (!id || older) return;
      try {
        if (top === undefined) sessionStorage.removeItem(positionKey);
        else sessionStorage.setItem(positionKey, String(top));
      } catch (error) { console.warn('Chat scroll persistence failed', error); }
    }}><div ref={thread} className="chat-column chat-thread">
    {first > 1 && <Button size="sm" variant="outline" disabled={loading} onClick={() => void move('before')}>{t('更早的消息')}</Button>}
    {active ? [...visible, renderTurn({ id: active.runId ?? 'pending', role: 'assistant', text: '', run: active })] : visible}
    {older && lastSeq < (conversation?.window?.total ?? 0) && <Button size="sm" variant="outline" disabled={loading} onClick={() => void move('after')}>{t('更新的消息')}</Button>}
    {!older && sending && !active && <MessageItem author={t('助手')}>
      {paused ? <div className="chat-reply-status" role="status">{t('正在发送…')}</div> : <ReplyStatus sending />}
    </MessageItem>}
    {live && <div ref={marker} className="chat-progress-end" />}
    {!older && conversation?.mindUpdates?.map((item, index) => <div className="chat-mind-update" key={index} role="status"><strong>{item.goal}</strong><p>{item.nextStep || item.waitReason || item.status}</p></div>)}
  </div></MessageScroller>
    {pageError && <p role="alert">{pageError}</p>}
    {older && <Button variant="outline" size="sm" onClick={latestPage}>{t('跳到最新消息')}</Button>}
    {away && progress && <Button variant="ghost" size="sm" className="chat-progress-jump" onClick={() => {
      const view = marker.current?.closest('.renderer-scroll-area');
      if (view) view.scrollTop = view.scrollHeight;
      focusComposer();
    }}><i className="chat-pulse" aria-hidden="true" /><span>{progress}</span> ↓ {t('跳到最新消息')}</Button>}
  </>;
}
