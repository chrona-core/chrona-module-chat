import { Fragment, useEffect, useState, type ReactNode } from 'react';
import { Button, CodeBlock, InlineRenderer, Markdown, type MarkdownTableInput } from '@chrona/web-ui';
import { Terminal } from 'lucide-react';
import { readImagePath } from '../../file-links';
import { useTranslation } from '../../locale';
import type { Run, SubagentProjection, TranscriptItem, TranscriptUser } from '../../view-types';
import { CopyReplyButton } from './message-footer';
import { runTranscriptBlocks } from './run-transcript';
import { readToolBatch } from './tool-batch';

import { SubagentCard } from './subagent-card';
import { Trace, TraceCollapsible, TraceCollapsibleContent, TraceCollapsibleTrigger, TraceLine } from './trace';

function parseToolArgs(raw?: string): unknown {
  if (!raw) return undefined;
  try { return JSON.parse(raw); }
  catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return /^\s*[\[{]/.test(raw) ? undefined : raw;
  }
}

function summarizeToolArgs(args: unknown) {
  if (typeof args === 'string') return args;
  if (!args || typeof args !== 'object' || Array.isArray(args)) return '';
  const fields = Object.entries(args);
  for (const key of ['command', 'path', 'file_path', 'filePath', 'query', 'url', 'pattern']) {
    const value = fields.find(([name]) => name === key)?.[1];
    if (typeof value === 'string' && value.trim()) return value;
  }
  return fields.flatMap(([key, value]) =>
    typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' ? [`${key}=${value}`] : [],
  ).slice(0, 3).join(' · ');
}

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

function ToolGroup({ total, complete, failed, children }: { total: number; complete: number; failed: number; children: ReactNode }) {
  const t = useTranslation();
  if (total === 1) return <Trace>{children}</Trace>;
  const running = total - complete - failed;
  return <details className="chat-tool-group">
    <summary>
      <strong>{t('{0} 次工具调用', total)}</strong>
      {complete > 0 && <span>{t('{0} 项完成', complete)}</span>}
      {running > 0 && <span>{t('{0} 项执行中', running)}</span>}
      {failed > 0 && <span className="chat-run-error">{t('{0} 项失败', failed)}</span>}
    </summary>
    <Trace>{children}</Trace>
  </details>;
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

export type FileLinkClick = (href: string, providerId?: string) => boolean;
export function ToolImage({ path, providerId, baseDir, onFileLink }: {
  path: string; providerId: string; baseDir?: string; onFileLink?: FileLinkClick;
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
        body: JSON.stringify({ action: 'stat', providerId, path, baseDir }),
      });
      const entry = await response.json();
      if (controller.signal.aborted) return;
      if (response.ok && entry.kind === 'image' && typeof entry.url === 'string' &&
        /^\/api\/web\/file-preview\/[0-9a-f-]{36}$/.test(entry.url)) setImage(entry);
      else setError(entry.code === 'not_found' ? 'missing' : 'unavailable');
    })().catch(() => { if (!controller.signal.aborted) setError('unavailable'); });
    return () => controller.abort();
  }, [path, providerId, baseDir]);
  if (error) return <p role="status" className="chat-muted">{t(error === 'missing' ? '原图已不存在。' : '无法加载图片预览。')}</p>;
  if (!image) return <p role="status" className="chat-muted">{t('正在加载图片…')}</p>;
  const thumbnail = <img className="chat-tool-image" src={image.url} alt={image.name} loading="lazy" fetchPriority="low" onError={() => setError('unavailable')} />;
  if (!onFileLink) return thumbnail;
  const absolute = image.path.replace(/\\/g, '/');
  const href = absolute.split('/').map(encodeURIComponent).join('/').replace(/^([A-Za-z])%3A\//, '$1:/');
  return <Button variant="ghost" className="chat-tool-image-button" aria-label={`${t('查看图片')} ${image.name}`}
    onClick={() => onFileLink(`file://${href.startsWith('/') ? '' : '/'}${href}`, providerId)}>{thumbnail}</Button>;
}

function Reasoning({ text, running }: { text: string; running: boolean }) {
  const t = useTranslation();
  return <Trace><TraceCollapsible>
    <TraceCollapsibleTrigger><TraceLine status={running ? 'running' : undefined}>{t(running ? '正在思考…' : '思考过程')}</TraceLine></TraceCollapsibleTrigger>
    <TraceCollapsibleContent><p className="chat-user-text chat-reasoning">{text}</p></TraceCollapsibleContent>
  </TraceCollapsible></Trace>;
}

export function RunContent({ run, conversationId, fallback, openHistory, onFileLink, baseDir, unread, onInspectSubagent, openConversation, renderUser }: {
  run: Run; conversationId?: string; fallback?: string; openHistory(runId: string): void; onFileLink?: FileLinkClick; baseDir?: string; unread?: boolean;
  onInspectSubagent?(items: SubagentProjection[], selectedId: string, runId?: string): void;
  openConversation?(id: string): void;
  renderUser?(item: TranscriptUser): ReactNode;
}) {
  const t = useTranslation();
  const blocks = runTranscriptBlocks(run.transcript ?? []);
  const hasLiveText = blocks.some(block => block.kind === 'text' && block.partial);
  const markdown = {
    renderTable: renderInlineTable,
    onLinkClick: onFileLink ? (href: string) => onFileLink(href, run.providerId) : undefined,
  };
  const renderCode = run.ended ? renderInlineCode : undefined;
  const renderText = (content: string) => <div data-chat-unread-output={unread && content.trim() ? '' : undefined}>
    <Markdown content={content} renderCode={renderCode} {...markdown} />
  </div>;
  return <>
    {blocks.map((block, index) => <Fragment key={index}>
      {block.kind === 'text' ? renderText(block.text) : block.kind === 'thinking' ? <Reasoning text={block.text} running={!!block.partial} />
        : block.kind === 'user' ? renderUser?.(block.item) : block.kind === 'subagents' ? <SubagentCard items={block.items}
        inspect={onInspectSubagent && (id => onInspectSubagent(block.items, id, run.runId))} openConversation={openConversation} /> : <ToolGroup total={block.steps.length}
        complete={block.steps.filter(step => step.result && !step.result.error).length}
        failed={block.steps.filter(step => step.result?.error || (!step.result && run.ended)).length}>
        {block.steps.map(({call, result}, i) => {
          const key = call?.callId ?? result?.callId ?? i;
          const toolName = call?.tool || result?.tool || t('工具执行');
          const parsed = parseToolArgs(call?.args);
          const args = summarizeToolArgs(parsed);
          const summary = args.replace(/\s+/g, ' ').trim();
          const hasError = result?.error || (!result && run.ended);
          const imagePath = run.providerId && (result || run.ended) && !result?.error ? readImagePath(call?.tool, call?.args) : undefined;
          const output = result ? result.text || (imagePath ? undefined : t('无输出')) : call?.output || (hasError ? t('未收到工具结果') : undefined);
          const line = <TraceLine status={hasError ? 'error' : !result ? 'running' : undefined}>
            <Terminal aria-hidden="true" /><strong>{toolName}</strong>{summary && <code title={args}>{summary}</code>}
            <span className={hasError ? 'chat-run-error' : 'chat-tool-status'}>{t(hasError ? '失败' : result ? '已完成' : '执行中')}</span>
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
          return <div key={key}><TraceCollapsible>
            <TraceCollapsibleTrigger>{line}</TraceCollapsibleTrigger>
            <TraceCollapsibleContent>
              {details ?? (!imagePath && <p className="chat-muted">{t('等待工具输出…')}</p>)}
              {imagePath && run.providerId && <ToolImage path={imagePath} providerId={run.providerId} baseDir={baseDir} onFileLink={onFileLink} />}
            </TraceCollapsibleContent>
          </TraceCollapsible></div>;
        })}
      </ToolGroup>}
      {block.output && run.runId && <div className="chat-model-output-footer chat-actions">
        <CopyReplyButton key={block.output.id} text={block.output.text} label="复制本次输出" />
        <InlineRenderer input={{ slot: 'chat.model-output-footer', conversationId, runId: run.runId,
          outputId: block.output.id, text: block.output.text }} />
      </div>}
    </Fragment>)}
    {run.liveReply && !hasLiveText && renderText(run.liveReply)}
    {!blocks.some(b => b.kind === 'text') && fallback && renderText(fallback)}
    {run.executionError && <p className="chat-run-error">{run.executionError === '执行已中断' ? t('执行已中断') :
      run.executionError === '执行未完成' ? t('执行未完成') : run.executionError}</p>}
    {run.error && <p className="chat-run-error">{run.error}</p>}
    {run.gaps?.map((gap, index) => gap.reason === 'transcript_tail_truncated' && run.runId
      ? <div key={index} className="chat-stack"><p className="chat-muted">{t('本轮只同步了最近一段执行记录。')}</p>
          <Button variant="outline" size="sm" onClick={() => openHistory(run.runId!)}>{t('查看执行记录')}</Button></div>
      : <p key={index} className="chat-run-error">{gap.message}</p>)}
    {run.stopConfirmed && <p className="chat-run-confirmed">{t('已停止')}</p>}
  </>;
}

