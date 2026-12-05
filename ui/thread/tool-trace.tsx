import { useEffect, useState, type ComponentProps, type ReactNode } from 'react';
import { Button, CodeBlock, Collapsible, InlineRenderer, Markdown } from '@chrona/web-ui';
import { ChevronRight, Terminal } from 'lucide-react';
import { readImagePath } from '../../file-links';
import { useTranslation } from '../../locale';
import type { Run } from '../../view-types';

// shadcn Base UI Trace, with the shared Web Collapsible primitives and Chat styles.
function Trace(props: ComponentProps<'div'>) {
  return <div data-slot="trace" className="chat-trace" {...props} />;
}
function TraceLine({ status, ...props }: ComponentProps<'span'> & { status?: 'running' | 'error' }) {
  return <span data-slot="trace-line" data-status={status} className="chat-trace-line" {...props} />;
}
function TraceCollapsible(props: ComponentProps<typeof Collapsible.Root>) {
  return <Collapsible.Root data-slot="trace-collapsible" {...props} />;
}
function TraceCollapsibleTrigger({ children, ...props }: ComponentProps<typeof Collapsible.Trigger>) {
  return <Collapsible.Trigger data-slot="trace-collapsible-trigger" className="chat-trace-trigger" {...props}>
    {children}<ChevronRight aria-hidden="true" />
  </Collapsible.Trigger>;
}
function TraceCollapsibleContent(props: ComponentProps<typeof Collapsible.Panel>) {
  return <Collapsible.Panel data-slot="trace-collapsible-content" {...props} />;
}

function summarizeToolArgs(raw?: string) {
  if (!raw) return '';
  let args: unknown;
  try { args = JSON.parse(raw); }
  catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return /^[\s]*[\[{]/.test(raw) ? '' : raw;
  }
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

export function renderInlineCode(language: string, source: string, fallback: ReactNode) {
  return <InlineRenderer input={{ slot: 'chat.markdown-code', language, source }} fallback={fallback} />;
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

export function RunContent({ run, fallback, openHistory, onFileLink, baseDir }: {run: Run; fallback?: string; openHistory(runId: string): void; onFileLink?: FileLinkClick; baseDir?: string}) {
  const t = useTranslation();
  const transcript = run.transcript ?? [];
  type ToolPart = Exclude<(typeof transcript)[number], {kind: 'text'}>;
  type ToolStep = { call?: ToolPart; result?: ToolPart };
  const blocks: ({kind: 'text'; text: string} | {kind: 'tools'; steps: ToolStep[]})[] = [];
  const calls = new Map<string, ToolStep>();
  const callsByTool = new Map<string, ToolStep[]>();
  for (const part of transcript) {
    const last = blocks.at(-1);
    if (part.kind === 'text') {
      if (last?.kind === 'text') last.text += part.text;
      else blocks.push({kind: 'text', text: part.text});
      continue;
    }
    const steps = last?.kind === 'tools' ? last.steps : [];
    if (part.kind === 'result') {
      const exact = part.callId ? calls.get(part.callId) : undefined;
      const existing = exact ?? (part.tool ? callsByTool.get(part.tool)?.find(step =>
        !step.result && (!part.callId || !step.call?.callId),
      ) : undefined);
      if (existing) { existing.result = part; continue; }
    }
    const step: ToolStep = part.kind === 'tool' ? {call: part} : {result: part};
    if (part.kind === 'tool') {
      if (part.callId) calls.set(part.callId, step);
      if (part.tool) {
        const queue = callsByTool.get(part.tool) ?? [];
        queue.push(step);
        callsByTool.set(part.tool, queue);
      }
    }
    if (last?.kind !== 'tools') blocks.push({kind: 'tools', steps});
    steps.push(step);
  }
  return <>
    {blocks.map((block, index) => block.kind === 'text' ? <Markdown key={index} content={block.text} renderCode={run.ended ? renderInlineCode : undefined} onLinkClick={onFileLink ? href => onFileLink(href, run.providerId) : undefined} /> : <Trace key={index}>
      {block.steps.map(({call, result}, i) => {
        const key = call?.callId ?? result?.callId ?? i;
        const toolName = call?.tool || result?.tool || t('工具执行');
        const summary = summarizeToolArgs(call?.args).replace(/\r\n?|\n/g, ' ↵ ').trim();
        const hasError = result?.error || (!result && run.ended);
        const imagePath = run.providerId && (result || run.ended) && !result?.error ? readImagePath(call?.tool, call?.args) : undefined;
        const output = result?.text || (imagePath ? undefined : hasError ? t('未收到工具结果') : result ? t('无输出') : undefined);
        const line = <TraceLine status={hasError ? 'error' : !result ? 'running' : undefined}><Terminal aria-hidden="true" /><strong>{toolName}</strong>{summary && <code title={summary}>{summary}</code>}{(hasError || !result) && <span className={hasError ? 'chat-run-error' : undefined}>{hasError ? t('失败') : t('执行中')}</span>}</TraceLine>;
        return <div key={key}>{output === undefined && !imagePath ? line : <TraceCollapsible>
          <TraceCollapsibleTrigger>{line}</TraceCollapsibleTrigger>
          <TraceCollapsibleContent>
            {output !== undefined && (result?.tool && typeof result.text === 'string'
              ? <InlineRenderer input={{ slot: 'chat.tool-result', tool: result.tool, callId: result.callId ?? call?.callId,
                text: result.text, error: result.error === true }} fallback={<CodeBlock code={output} />} />
              : <CodeBlock code={output} />)}
            {imagePath && run.providerId && <ToolImage path={imagePath} providerId={run.providerId} baseDir={baseDir} onFileLink={onFileLink} />}
          </TraceCollapsibleContent>
        </TraceCollapsible>}</div>;
      })}
    </Trace>)}
    {run.liveReply && <Markdown content={run.liveReply} onLinkClick={onFileLink ? href => onFileLink(href, run.providerId) : undefined} />}
    {!blocks.some(b => b.kind === 'text') && fallback && <Markdown content={fallback} renderCode={run.ended ? renderInlineCode : undefined} onLinkClick={onFileLink ? href => onFileLink(href, run.providerId) : undefined} />}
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

