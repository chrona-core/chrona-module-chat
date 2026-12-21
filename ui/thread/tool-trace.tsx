import { Fragment, memo, useEffect, useState, type ReactNode } from 'react';
import { Button, CodeBlock, InlineRenderer, Markdown, type MarkdownTableInput } from '@chrona/web-ui';
import { Check, CircleAlert, FileText, LoaderCircle, Search, Terminal } from 'lucide-react';
import { readImagePath } from '../../file-links';
import { useTranslation } from '../../locale';
import { parseToolArgs, summarizeToolArgs } from '../../tool-arguments';
import { confirmedCancellation } from '../../view-types';
import type { Run, TranscriptItem, TranscriptUser } from '../../view-types';
import { liveTextTail, runTranscriptBlocks } from './run-transcript';
import { readToolBatch } from './tool-batch';

import { SubagentCard, type TaskActions } from './subagent-card';
import { Trace, TraceTitle, TraceIcon, TraceDescription, TraceCollapsible, TraceCollapsibleContent, TraceCollapsibleTrigger, TraceLine } from '@chrona/web-ui';

function editChanges(args: unknown) {
  if (!args || typeof args !== 'object') return undefined;
  const edits = 'edits' in args && Array.isArray(args.edits) ? args.edits : [args];
  const blocks: string[] = [];
  for (const edit of edits) {
    if (!edit || typeof edit !== 'object' || typeof edit.oldText !== 'string' || typeof edit.newText !== 'string') return undefined;
    if (edit.oldText === edit.newText) continue;
    const before = edit.oldText === '' ? [] : edit.oldText.split('\n').map((line: string) => `- ${line}`);
    const after = edit.newText === '' ? [] : edit.newText.split('\n').map((line: string) => `+ ${line}`);
    blocks.push([...before, ...after].join('\n'));
  }
  return blocks.join('\n\n');
}

export function renderInlineCode(language: string, source: string, fallback: ReactNode) {
  return <InlineRenderer input={{ slot: 'chat.markdown-code', language, source }} fallback={fallback} />;
}

export function renderInlineTable(input: MarkdownTableInput, fallback: ReactNode) {
  return <InlineRenderer input={input} fallback={fallback} />;
}

type Steps = Extract<ReturnType<typeof runTranscriptBlocks>[number], { kind: 'tools' }>['steps'];
type Translate = ReturnType<typeof useTranslation>;
const actions = new Map<string, Parameters<Translate>[0]>([
  ['read', '正在读取'], ['edit', '正在修改'], ['write', '正在写入'], ['bash', '正在执行'],
  ['grep', '正在搜索'], ['find', '正在搜索'], ['web.search_query', '正在搜索'],
  ['m_mail_inbox', '正在读取收件箱'], ['m_files_list', '正在浏览文件'], ['m_remind_create', '正在创建提醒'],
  ['m_chat_delegate', '正在委派任务'], ['m_image_generation_generate', '正在生成图片'],
  ['hindsight_search_knowledge_pages', '正在检索项目记忆'], ['codemode', '正在处理'],
]);
export function toolCount(steps: Steps, t: Translate) {
  return t(steps.some(({ call }) => call?.toolPhase === 'generating' || call?.toolPhase === 'ready') ? '{0} 项进行中' : '{0} 项执行中', steps.length);
}
export function toolLabel(step: Steps[number], t: Translate, live: boolean) {
  const name = step.call?.tool || step.result?.tool || t('工具执行');
  if (!step.result && step.call?.toolPhase === 'generating') return name + ' · ' + t('正在生成参数 · {0} 字符', step.call.argumentChars ?? 0);
  if (!step.result && step.call?.toolPhase === 'ready') return name + ' · ' + t('等待执行');
  const action = actions.get(name);
  const label = live && action ? t(action) : name;
  const args = parseToolArgs(step.call?.args);
  if (!args || typeof args !== 'object') return label;
  // Keep free-form arguments, command tails and private text out of compact previews.
  if (name === 'tool_batch' && 'calls' in args && Array.isArray(args.calls)) return t('{0} 次工具调用', args.calls.length);
  if (name === 'bash' && 'command' in args && typeof args.command === 'string') {
    const command = args.command.split(/\n|&&|;|\|\|/).map(line => line.trim()).find(line => line && !/^(?:set|cd|export|unset)\b/.test(line))?.match(/^[\w.-]+/u)?.[0];
    return command ? label + ' · ' + command : label;
  }
  if (['read', 'edit', 'write', 'find', 'grep'].includes(name)) {
    const path = 'path' in args ? args.path : 'file_path' in args ? args.file_path : undefined;
    const file = typeof path === 'string' && path.split(/[\\/]/).pop();
    if (file) return label + ' · ' + file;
  }
  return action && live && ['正在读取', '正在修改', '正在写入', '正在搜索', '正在执行', '正在处理'].includes(action) ? label + ' · ' + name : label;
}
function Elapsed({ at }: { at: string }) {
  const t = useTranslation();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const seconds = Math.floor((now - Date.parse(at)) / 1000);
  return seconds > 0 ? <small>{t('{0} 秒', seconds)}</small> : null;
}
function interruption({ call, result }: Steps[number], run: Run) {
  if (result) return;
  if (call?.toolPhase === 'interrupted' || run.ended && call?.toolPhase === 'generating') return '参数生成已中断';
  if (run.ended && call?.toolPhase === 'executing' && (run.stopConfirmed || run.executionError || ['cancelled', 'stopped'].includes(run.observedStatus ?? ''))) return '工具执行已中断';
}
function groupKey(run: Run, steps: Steps, index: number) {
  const { call, result } = steps[0]!;
  return JSON.stringify([run.runId ?? run.key, call?.callId ?? result?.callId ?? call?.id ?? result?.id ?? index]);
}

function ToolGroup({ steps, run, live, children, groupId, followedByReply }: {
  steps: Steps; run: Run; live: boolean; children: ReactNode; groupId: string; followedByReply: boolean;
}) {
  const t = useTranslation();
  const ended = run.ended;
  const storageKey = 'chrona.chat.tool-group.' + groupId;
  const [manual, setManual] = useState<boolean | undefined>(() => {
    if (!run.runId && !run.key) return;
    try {
      const saved = sessionStorage.getItem(storageKey);
      if (saved !== null) return saved === 'open';
    } catch { /* Storage is optional. */ }
  });
  const open = manual ?? (!ended && !followedByReply);
  function toggle() {
    setManual(!open);
    if (!run.runId && !run.key) return;
    try { sessionStorage.setItem(storageKey, open ? 'closed' : 'open'); }
    catch { /* Keep the in-memory choice. */ }
  }
  const unresolved = steps.filter(step => !step.result);
  const interrupted = unresolved.filter(step => interruption(step, run)).length;
  const pending = ended ? [] : unresolved.filter(step => !interruption(step, run));
  const failed = steps.filter(step => step.result?.error);
  const missing = ended ? unresolved.length - interrupted : 0;
  const complete = steps.length - unresolved.length - failed.length;
  const counts = new Map<Parameters<Translate>[0], number>();
  for (const { call, result } of steps) {
    if (!result || result.error) continue;
    const name = call?.tool ?? result.tool;
    const category = name === 'read' ? '读取 {0} 次' : name === 'bash' ? '命令 {0} 次'
      : name === 'edit' || name === 'write' ? '修改 {0} 次' : name === 'grep' || name === 'find' ? '搜索 {0} 次' : undefined;
    if (category) counts.set(category, (counts.get(category) ?? 0) + 1);
  }
  if (steps.length === 1) return <Trace>{children}</Trace>;
  const uncertain = interrupted || missing;
  const StatusIcon = failed.length || uncertain ? CircleAlert : pending.length ? LoaderCircle : Check;
  return <TraceCollapsible className="chat-tool-group" open={open} onOpenChange={toggle}>
    <TraceCollapsibleTrigger className="chat-tool-summary">
      <span className="chat-tool-heading">
        <StatusIcon size={16} aria-hidden className={failed.length ? 'chat-run-error' : uncertain ? 'chat-muted' : pending.length ? 'chat-running' : 'chat-success'} />
        <strong>{t('{0} 次工具调用', steps.length)}</strong>
      </span>
      {complete > 0 && <span className="chat-success">{t('{0} 项完成', complete)}</span>}
      {pending.length > 0 && <span>{live ? toolCount(pending, t) : t('等待工具结果')}</span>}
      {failed.length > 0 && <span className="chat-run-error chat-failed-count">{t(ended ? '过程中有 {0} 项失败' : '{0} 项失败', failed.length)}</span>}
      {interrupted > 0 && <span>{t('{0} 项中断', interrupted)}</span>}
      {missing > 0 && <span>{t('{0} 项未收到结果', missing)}</span>}
      {!pending.length && counts.size > 0 && <span className="chat-tool-kinds">{[...counts].map(([key, n]) => t(key, n)).join(' · ')}</span>}
      {pending.slice(0, 3).map(({ call }, i) => <span className="chat-tool-preview" key={call?.callId ?? i}>
        {live && <i className="chat-pulse" aria-hidden="true" />}<b>{toolLabel({ call }, t, live)}</b>
        {live && call?.at && <Elapsed at={call.at} />}
      </span>)}
      {pending.length > 2 && <span className="chat-more-narrow">{t('另有 {0} 项', pending.length - 2)}</span>}
      {pending.length > 3 && <span className="chat-more-wide">{t('另有 {0} 项', pending.length - 3)}</span>}
      {failed.map((step, i) => <span className="chat-tool-failure chat-run-error" key={i}>× {toolLabel(step, t, false)}<span>{t('工具调用失败')}</span></span>)}
    </TraceCollapsibleTrigger>
    <TraceCollapsibleContent keepMounted><Trace>{children}</Trace></TraceCollapsibleContent>
  </TraceCollapsible>;
}

function ToolBatchOutput({ result, raw }: { result: Extract<TranscriptItem, { kind: 'result' }>; raw: string }) {
  const t = useTranslation();
  const batch = readToolBatch(result.text, result.batchDetails, result.error);
  if (!batch) return <CodeBlock code={raw} />;
  return <div className="chat-tool-batch">
    <p>{t('批次成功 {0}/{1}', batch.succeeded, batch.total)}</p>
    <Trace>
      {batch.items.map(item => <div key={item.index}>
        <TraceCollapsible>
          <TraceCollapsibleTrigger>
            <TraceLine status={item.isError ? 'error' : undefined}>
              <strong>{item.index + 1}. {item.toolName}</strong>
              <span className={item.isError ? 'chat-run-error' : undefined}>{t(item.isError ? '失败' : '已完成')}</span>
              {item.truncated && <span>{t('输出已截断')}</span>}
            </TraceLine>
          </TraceCollapsibleTrigger>
          <TraceCollapsibleContent><CodeBlock code={item.resultText || t('无输出')} /></TraceCollapsibleContent>
        </TraceCollapsible>
      </div>)}
    </Trace>
  </div>;
}

export type FileLinkClick = (href: string, providerId?: string, runId?: string) => boolean;
export function ToolImage({ path, alt, providerId, baseDir, conversationId, runId, onFileLink }: {
  path: string; alt?: string; providerId: string; baseDir?: string; conversationId?: string; runId?: string; onFileLink?: FileLinkClick;
}) {
  const t = useTranslation();
  const [image, setImage] = useState<{ path: string; name: string; url: string }>();
  const [error, setError] = useState<'missing' | 'unavailable'>();
  useEffect(() => {
    const controller = new AbortController();
    setImage(undefined);
    setError(undefined);
    void (async () => {
      const response = await fetch('/api/web/file-preview', {
        method: 'POST', signal: controller.signal, headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'stat', providerId, path, baseDir, ...(conversationId && runId && { run: { id: conversationId, runId } }) }),
      });
      const entry = await response.json();
      if (controller.signal.aborted) return;
      if (response.ok && entry.kind === 'image' && typeof entry.url === 'string' &&
        /^\/api\/web\/file-preview\/[0-9a-f-]{36}$/.test(entry.url)) setImage(entry);
      else setError(entry.code === 'not_found' ? 'missing' : 'unavailable');
    })().catch(() => { if (!controller.signal.aborted) setError('unavailable'); });
    return () => controller.abort();
  }, [path, providerId, baseDir, conversationId, runId]);
  if (error) return <span role="status" className="chat-muted">{alt} {t(error === 'missing' ? '原图已不存在。' : '无法加载图片预览。')}</span>;
  if (!image) return <span role="status" className="chat-muted">{t('正在加载图片…')}</span>;
  const thumbnail = <img className="chat-tool-image" src={image.url} alt={alt || image.name} loading="lazy" fetchPriority="low" onError={() => setError('unavailable')} />;
  if (!onFileLink) return thumbnail;
  const absolute = image.path.replace(/\\/g, '/');
  const href = absolute.split('/').map(encodeURIComponent).join('/').replace(/^([A-Za-z])%3A\//, '$1:/');
  return <Button variant="ghost" className="chat-tool-image-button" aria-label={`${t('查看图片')} ${image.name}`}
    onClick={() => onFileLink(`file://${href.startsWith('/') ? '' : '/'}${href}`, providerId, runId)}>{thumbnail}</Button>;
}

function Reasoning({ text, running }: { text: string; running: boolean }) {
  const t = useTranslation();
  return <Trace><TraceCollapsible>
    <TraceCollapsibleTrigger><TraceLine status={running ? 'running' : undefined}>{t(running ? '正在思考…' : '思考过程')}</TraceLine></TraceCollapsibleTrigger>
    <TraceCollapsibleContent><p className="chat-user-text chat-reasoning">{text}</p></TraceCollapsibleContent>
  </TraceCollapsible></Trace>;
}

export const ReplyMarkdown = memo(function ReplyMarkdown({ content, onFileLink, providerId, runId, complete, conversationId, baseDir }: {
  conversationId?: string; baseDir?: string;
  content: string; onFileLink?: FileLinkClick; providerId?: string; runId?: string; complete?: boolean;
}) {
  return <Markdown content={content} renderImage={providerId && complete ? (path, alt) =>
    <ToolImage key={path} path={path} alt={alt} providerId={providerId} runId={runId} baseDir={baseDir} conversationId={conversationId} onFileLink={onFileLink} /> : undefined} renderCode={complete ? renderInlineCode : undefined} renderTable={renderInlineTable}
    onLinkClick={onFileLink ? href => onFileLink(href, providerId, runId) : undefined} />;
});

export function RunContent({ blocks, live = false, run, conversationId, fallback, openHistory, onFileLink, baseDir, unread, taskActions, renderUser }: {
  blocks: ReturnType<typeof runTranscriptBlocks>; live?: boolean; run: Run; conversationId?: string; fallback?: string; openHistory(runId: string): void; onFileLink?: FileLinkClick; baseDir?: string; unread?: boolean;
  taskActions: TaskActions;
  renderUser?(item: TranscriptUser): ReactNode;
}) {
  const t = useTranslation();
  const tail = liveTextTail(run, blocks);
  const lastReply = tail.trim() ? blocks.length : blocks.findLastIndex(block => block.kind === 'text' && !!block.text.trim());
  const renderText = (content: string) => <div className={live ? 'chat-live-prose' : undefined} data-chat-unread-output={unread && content.trim() ? '' : undefined}>
    <ReplyMarkdown content={content} conversationId={conversationId} baseDir={baseDir} onFileLink={onFileLink} providerId={run.providerId} runId={run.runId} complete={!!run.ended} />
  </div>;
  return <>
    {blocks.map((block, index) => <Fragment key={block.kind === 'tools' ? groupKey(run, block.steps, index) : index}>
      {block.kind === 'text' ? renderText(block.text) : block.kind === 'thinking' ? <Reasoning text={block.text} running={live && !!block.partial} />
        : block.kind === 'user' ? renderUser?.(block.item) : block.kind === 'subagents' ? <SubagentCard items={block.items} actions={taskActions} /> : <ToolGroup
          steps={block.steps} run={run} live={live} groupId={groupKey(run, block.steps, index)} followedByReply={index < lastReply}>
        {block.steps.map(({call, result}, i) => {
          const key = call?.callId ?? result?.callId ?? i;
          const toolName = call?.tool || result?.tool || t('工具执行');
          const parsed = parseToolArgs(call?.args);
          const args = summarizeToolArgs(parsed).slice(0, 1024);
          const summary = args.replace(/\s+/g, ' ').trim();
          const missing = !result && run.ended;
          const phase = result ? undefined : call?.toolPhase;
          const stopped = interruption({ call, result }, run);
          const status = stopped ? t(stopped)
            : missing ? t('未收到工具结果') : phase === 'generating' ? t('正在生成参数 · {0} 字符', call?.argumentChars ?? 0)
            : phase === 'ready' ? t('等待执行') : undefined;
          const hasError = result?.error;
          const imagePath = run.providerId && (result || run.ended) && !result?.error ? readImagePath(call?.tool, call?.args) : undefined;
          const output = result ? result.text || (imagePath ? undefined : t('无输出')) : call?.output || (missing || stopped ? status : undefined);
          const Icon = toolName === 'read' ? FileText : ['grep', 'find'].includes(toolName) ? Search : Terminal;
          const phaseName = hasError ? 'error' : result ? 'done' : stopped || missing ? 'interrupted' : phase ?? (live ? 'executing' : 'ready');
          const line = <TraceLine data-phase={phaseName} status={hasError ? 'error' : !result && !stopped && live ? 'running' : undefined}>
            <TraceIcon>{phaseName === 'executing' ? <LoaderCircle aria-hidden /> : <Icon aria-hidden />}</TraceIcon><TraceTitle>{toolName}</TraceTitle>{summary && <code title={args}>{summary}</code>}
            <TraceDescription key={phaseName} className={hasError ? 'chat-run-error' : result ? 'chat-tool-status chat-success' : 'chat-tool-status'}>{result && !hasError && <Check aria-hidden />}{status ?? t(hasError ? run.ended ? '工具调用失败' : '失败' : result ? '已完成' : live ? '执行中' : '等待工具结果')}{!result && live && call?.at && <Elapsed at={call.at} />}</TraceDescription>
          </TraceLine>;
          let details: ReactNode;
          if (output !== undefined) {
            const tool = result?.tool || call?.tool;
            const fallback = result && tool === 'tool_batch' ? <ToolBatchOutput result={result} raw={output} /> : <CodeBlock code={output} />;
            const changes = tool === 'edit' && result && !result.error ? editChanges(parsed) : undefined;
            details = tool && typeof result?.text === 'string'
              ? <InlineRenderer input={{ slot: 'chat.tool-result', tool, callId: result.callId ?? call?.callId,
                text: result.text, error: result.error === true }} fallback={fallback} />
              : fallback;
            if (changes) details = <>{details}<CodeBlock code={changes} /></>;
          }
          return <div key={key} className={live ? 'chat-live-tool' : undefined}><TraceCollapsible>
            <TraceCollapsibleTrigger>{line}</TraceCollapsibleTrigger>
            <TraceCollapsibleContent>
              {details ?? (!imagePath && <p className="chat-muted">{status ?? t('等待工具输出…')}</p>)}
              {imagePath && run.providerId && <ToolImage path={imagePath} providerId={run.providerId} baseDir={baseDir} conversationId={conversationId} runId={run.runId} onFileLink={onFileLink} />}
            </TraceCollapsibleContent>
          </TraceCollapsible></div>;
        })}
      </ToolGroup>}
      {block.output && run.runId && <div className="chat-model-output-footer chat-actions">
        <InlineRenderer input={{ slot: 'chat.model-output-footer', conversationId, runId: run.runId,
          outputId: block.output.id, text: block.output.text }} />
      </div>}
    </Fragment>)}
    {tail && renderText(tail)}
    {!blocks.some(b => b.kind === 'text') && fallback && renderText(fallback)}
    {run.executionError && !confirmedCancellation(run) && <p className="chat-run-error">{run.executionError === '执行已中断' ? t('执行已中断') :
      run.executionError === '执行未完成' ? t('执行未完成') : run.executionError}</p>}
    {run.executionError && run.runId && !run.stopConfirmed && <div className="chat-actions chat-receipt" role="status">
      {t('任务可能已产生部分更改，继续前请先核对。')}
      {!run.gaps?.some(gap => gap.reason === 'transcript_tail_truncated') && <Button size="xs" variant="outline" onClick={() => openHistory(run.runId!)}>{t('查看执行记录')}</Button>}
    </div>}
    {run.error && <p className="chat-run-error">{run.error}</p>}
    {run.gaps?.map((gap, index) => gap.reason === 'transcript_tail_truncated' && run.runId
      ? <div key={index} className="chat-stack"><p className="chat-muted">{t('本轮只同步了最近一段执行记录。')}</p>
          <Button variant="outline" size="sm" onClick={() => openHistory(run.runId!)}>{t('查看执行记录')}</Button></div>
      : <p key={index} className="chat-run-error">{gap.message}</p>)}
    {run.stopConfirmed && <p className="chat-run-confirmed">{t('已停止')}</p>}
  </>;
}

