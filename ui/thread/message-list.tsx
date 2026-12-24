import { useVirtualizer, observeElementOffset } from '@tanstack/react-virtual';
import { useCallback, useImperativeHandle, useLayoutEffect, useMemo, useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from '../../locale';
import { ChevronDown, ChevronRight, Quote } from 'lucide-react';
import { useModuleHost, Button, Disclosure, AttachmentTrigger, Questionnaire, ConversationKit, DecisionCard, InlineRenderer, Input, Textarea } from '@chrona/web-ui';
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

function Compression({ item }: { item: NonNullable<Run['compactions']>[number] }) {
  const t = useTranslation();
  const label = { running: t('正在压缩上下文…'), retrying: t('正在重试压缩'), completed: t('上下文已压缩'),
    cancelled: t('压缩已取消'), failed: t('压缩失败'), interrupted: t('压缩结果未确认') }[item.state];
  const reason = item.reason === 'manual' ? t('手动压缩') : item.reason === 'overflow' ? t('上下文溢出') : item.reason === 'threshold' ? t('自动压缩') : '';
  const before = item.tokensBefore, after = item.estimatedTokensAfter;
  return <div className="chat-compression" data-state={item.state}>
    <Disclosure title={<span role="status">{label}{item.state === 'retrying' && item.attempt ? ' · ' + item.attempt : ''}
      {before != null && <span> · {before.toLocaleString()}{after != null && ' → ≈' + after.toLocaleString()} tokens</span>}
      {item.willRetry && ' · ' + t('自动重试原请求')}</span>}>
      <div className="chat-stack"><span>{[reason, item.durationMs != null && (item.durationMs / 1000).toFixed(1) + ' s',
        before && after != null && after < before && t('预计释放 {0}%', String(Math.round((1 - after / before) * 100)))].filter(Boolean).join(' · ')}</span>
      {(item.inputTokens != null || item.outputTokens != null) && <span>{t('摘要用量')} · ↑ {item.inputTokens ?? '—'} ↓ {item.outputTokens ?? '—'}</span>}
      {item.summary && <div className="chat-user-text">{item.summary}{item.truncated && '…'}</div>}</div>
    </Disclosure>
    {item.error && <span className="chat-run-error">{item.error}</span>}
  </div>;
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
  const runId = message.run?.runId;
  const archive = useQuery({
    queryKey: ['chrona-module', host.moduleId, host.hash, 'archive', id, message.seq, runId, version],
    staleTime: Infinity, gcTime: 60_000, retry: false,
    queryFn: async ({ signal }) => {
      if (!runId) {
        const chunks: string[] = [];
        let offset = 0;
        for (;;) {
          signal.throwIfAborted();
          const part = await host.call<{ text: string; next: number | null }>('read', { id, cached: true, detailSeq: message.seq, offset });
          chunks.push(part.text);
          if (part.next === null) return { text: chunks.join(''), gaps: 0 };
          if (!(part.next > offset)) throw Error('Invalid body offset');
          offset = part.next;
        }
      }
      const seen = new Set<string>();
      async function read(cursor?: string) {
        signal.throwIfAborted();
        if (cursor && seen.has(cursor)) throw Error('Repeated archive cursor');
        if (cursor) seen.add(cursor);
        const page = await host.call<HistoryPage>('transcript-page', { id, runId, archive: true, cursor });
        if (page.status !== 'available') throw Error('Archive unavailable');
        return page;
      }
      async function decode(next: string | null) {
        const decoder = new TextDecoder('utf-8', { fatal: true });
        let json = '';
        while (next) {
          const part = await read(next);
          if (!part.fragment) throw Error('Missing archive fragment');
          json += decoder.decode(Uint8Array.from(atob(part.fragment), c => c.charCodeAt(0)), { stream: true });
          next = part.nextCursor;
        }
        return JSON.parse(json + decoder.decode());
      }
      let textCursor: string | undefined;
      const transcript: TranscriptItem[] = [];
      let cursor: string | undefined, gaps = 0;
      do {
        const page = await read(cursor);
        textCursor ??= page.textCursor;
        const items = [...page.items];
        for (const gap of page.gaps) {
          const pos = /^oversized:(\d+)$/.exec(gap);
          if (!pos || !page.itemPrefix || page.start === undefined) { gaps++; continue; }
          items.splice(Number(pos[1]) - page.start, 0, await decode(page.itemPrefix + pos[1] + ':0'));
        }
        transcript.push(...items);
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
      const text: string = textCursor ? await decode(textCursor) : message.text;
      return { transcript, gaps, text };
    },
  });
  if (!archive.data) return render(message, archive.isError ? <div role="alert">
    {t('无法读取这页执行记录。')} <Button size="sm" variant="outline" onClick={() => void archive.refetch()}>{t('重试读取')}</Button>
  </div> : <div role="status" className="chat-muted">{t('正在读取执行记录…')}</div>);
  const { transcript, gaps, text } = archive.data;
  if (!transcript) return render({ ...message, text: archive.data.text });
  // Keep a separately stored final reply when only intermediate output was archived.
  const last = transcript.findLast(item => item.kind === 'text' && !item.thinking);
  const keepPreview = (gaps || text !== message.text) && text && last?.kind === 'text' && !last.text.startsWith(text)
    && runPlainText({ transcript }) !== text;
  const items = keepPreview ? [...transcript, { kind: 'text' as const, text, messageId: message.id }] : transcript;
  return render({ ...message, text, run: { ...message.run, transcript: items } },
    gaps ? <div role="status" className="chat-muted">{t('有 {0} 处记录无法读取。', gaps)}</div> : null);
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
  const through = conversation?.context?.compactedThrough ?? 0;
  const foldKey = JSON.stringify([id, conversation?.context?.contextId, through]);
  const [expanded, setExpanded] = useState('');
  const [collapsed, setCollapsed] = useState(new Set<string>());
  const turns = useMemo(() => messages.filter(message => message.role !== 'user' || !message.runId), [messages]);
  const folded = useMemo(() => {
    const ids = new Set<string>();
    for (const message of turns) {
      const run = message.run;
      if (!run || !message.seq || message.seq > through || run.contextId !== conversation?.context?.contextId ||
          run.executionError || run.stopConfirmed || run.error || run.compactions?.length) continue;
      ids.add(message.id);
      if (run.key) ids.add(run.key);
    }
    return ids;
  }, [turns, through, conversation?.context?.contextId]);
  const history = useMemo(() => expanded === foldKey || !folded.size ? turns : turns.filter(message => !folded.has(message.id)),
    [expanded, foldKey, folded, turns]);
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
    const article = () => thread.current?.querySelector('[data-chat-message="' + CSS.escape(messageId) + '"]')?.closest('article');
    const owner = message?.runId ?? messageId;
    if (folded.has(owner) && expanded !== foldKey || collapsed.has(owner)) {
      if (folded.has(owner)) setExpanded(foldKey);
      setCollapsed(current => { const next = new Set(current); next.delete(owner); return next; });
      requestAnimationFrame(() => {
        const target = turns.findIndex(row => row.id === owner);
        if (target >= 0 && list.options.enabled) list.scrollToIndex(target, { align: 'center' });
        requestAnimationFrame(() => article()?.scrollIntoView({ block: 'center' }));
      });
      return;
    }
    const index = history.findIndex(entry => entry.id === messageId || (message?.runId && entry.run?.runId === message.runId));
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
  const renderUser = (message: ChatMessage, at = message.at) => {
    const bubble = (item: ChatMessage, notice?: ReactNode) => <UserBubble key={message.id} author={t('你')} time={at} actions={quoteButton(item, item.text)}>
      {item.text && <p className="chat-user-text">{item.text}</p>}
      {notice}
      {message.attachments?.map(file => <AttachmentTrigger key={file.id} className="chat-thumbnail" onClick={() => events.current.showImage(file)}><img src={contentUrl(file)} alt="" />{file.name}</AttachmentTrigger>)}
      {receipt(message.id)}
    </UserBubble>;
    return archived(message, bubble);
  };
  function archived(message: ChatMessage, render: (item: ChatMessage, notice?: ReactNode) => ReactNode) {
    if (!message.abbreviated || !id || !message.seq) return render(message);
    const version = (older ?? conversation)?.window?.versions[message.seq - first];
    return <ArchivedTurn key={message.id} id={id} message={message} version={version} render={render} />;
  }
  function renderTurn(message: ChatMessage) {
    if (message.role === 'user') return renderUser(message);
    if (collapsed.has(message.id) && (!active || message.run !== active)) return renderAssistant(message);
    return archived(message, renderAssistant);
  }
  function renderAssistant(message: ChatMessage, notice?: ReactNode) {
    const running = active && message.run === active;
    const inputs = message.run && runUserMessages(message.run, inputIndex);
    const blocks = running ? activeBlocks : message.run?.transcript ? runTranscriptBlocks(message.run.transcript) : [];
    if (message.run?.compactions?.length && !blocks.length && !message.text && !message.run.liveReply && !message.run.gaps?.length &&
        !message.run.interactions?.length && !message.run.executionError && !message.run.error && !notice && !inputs?.unconfirmed.length) {
      return <div className="chat-stack" key={message.id} data-chat-message={message.id}>
        {message.run.compactions.map(item => <Compression item={item} key={item.id} />)}
      </div>;
    }
    const copyable = runPlainText(message.run, message.text, blocks);
    const outputs = blocks.flatMap(({ output }) => output?.text.trim() && output.text !== copyable ? [output.text] : []);
    const unread = message.role === 'assistant' && message.id === unreadReplyId;
    const plain = !message.run && message.role !== 'user' && <div data-chat-unread-output={unread ? '' : undefined}>
      <ReplyMarkdown content={message.text} onFileLink={followLink} complete />
    </div>;
    const hidden = !running && collapsed.has(message.id);
    const canFold = !running && !message.run?.executionError && !message.run?.error && (!!copyable || !!blocks.length || !!message.abbreviated);
    return <MessageItem key={message.id} author={t('助手')} time={message.at} actions={canFold && <Button variant="ghost" size="xs"
      aria-expanded={!hidden} onClick={() => setCollapsed(current => {
        const next = new Set(current);
        if (hidden) next.delete(message.id); else next.add(message.id);
        return next;
      })}>{hidden ? <ChevronRight /> : <ChevronDown />}{t(hidden ? '展开回复' : '收起回复')}</Button>}>
      {message.run?.compactions?.map(item => <Compression key={item.id} item={item} />)}
      {hidden ? <span className="chat-folded-reply chat-muted" data-chat-message={message.id}>{copyable.slice(0, 96)}</span> : <>
      {message.run ? <RunContent live={!!running && live} blocks={blocks} run={message.run} conversationId={id} fallback={message.text} openHistory={target => events.current.openHistory(target)} onFileLink={followLink} baseDir={conversation?.workspace?.path} unread={unread} taskActions={{ ...taskActions,
        inspect: item => events.current.taskActions.inspect(item), openConversation: target => events.current.taskActions.openConversation(target),
        stop: target => events.current.taskActions.stop(target), locate: item => events.current.taskActions.locate(item),
      }}
        renderUser={item => {
          const input = inputs?.confirmed.get(item);
          return input && <div className="chat-run-user">{renderUser(input, item.at || input.at)}</div>;
        }} /> : plain}
      {notice}
      {running && progress && !message.run?.compactions?.some(item => item.state === 'running' || item.state === 'retrying') && <ReplyStatus key={tools.length ? 'tool' : latest?.kind ?? 'waiting'} label={progress} />}
      {message.run?.interactions?.filter(item => item.status === 'pending' ? running : item.source === 'tool-confirmation').map(item => <div key={item.id} id={running && item.status === 'pending' ? 'chat-question-' + item.id : undefined} tabIndex={-1}>
        <Question item={item} disabled={!running || answering(item.id)} answer={answer.bind(null, item.id)} />
      </div>)}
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
      </>}
    </MessageItem>;
  }
  const visible = useMemo(() => {
    if (!virtualized) return history.map(renderTurn);
    return [<div key="virtual-history" style={{ position: 'relative', height: list.getTotalSize() }}>{rows.map(row => <div className="chat-virtual-turn" key={row.key} data-index={row.index} ref={list.measureElement}
      style={{ transform: 'translateY(' + row.start + 'px)' }}>{renderTurn(history[row.index])}</div>)}</div>, renderTurn(history[count])];
  }, [history, collapsed, virtualized, virtualized ? rows : null, pending, receipts, unreadReplyId, followLink, conversation?.workspace?.path, t]);
  // Only animate newly appended turns, not initial history or recycled virtual rows.
  const newest = messages.at(-1);
  const previous = useRef({ id, older, last: newest?.id, run: active?.runId });
  useLayoutEffect(() => {
    const before = previous.current;
    previous.current = { id, older, last: newest?.id, run: active?.runId };
    if (older || before.older || before.id !== id || !thread.current || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const sent = newest?.role === 'user' && newest.id !== before.last && (before.last || sending || active);
    const started = active?.runId && active.runId !== before.run;
    if (!sent && !started) return;
    const turns = thread.current.querySelectorAll<HTMLElement>('article[data-slot=message]');
    const enter = (element?: HTMLElement) => element?.animate?.([{ opacity: .45, translate: '0 5px' }, { opacity: 1, translate: '0 0' }], { duration: 200, easing: 'ease-out' });
    if (sent) enter(Array.from(turns).findLast(row => row.classList.contains('message-user')));
    if (started) enter(turns[turns.length - 1]);
  }, [id, older, newest?.id, active?.runId, sending]);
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
    {!!folded.size && <Button className="chat-fold-history" variant="ghost" size="sm" aria-expanded={expanded === foldKey}
      onClick={() => setExpanded(expanded === foldKey ? '' : foldKey)}>
      {expanded === foldKey ? <ChevronDown /> : <ChevronRight />}
      {t(expanded === foldKey ? '收起已压缩的消息' : '展开已压缩的消息')}</Button>}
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
