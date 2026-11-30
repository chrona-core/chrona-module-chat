import { type ReactNode } from 'react';
import { useTranslation } from './locale';
import { Button, CodeBlock, Collapsible, ConversationKit, DecisionCard, Input, Markdown, Textarea } from '@chrona/web-ui';
import { ChevronDown, Terminal } from 'lucide-react';
import type { Attachment, Conversation, Run } from './view-types';

const { MessageScroller, MessageItem, UserBubble } = ConversationKit;
function Trace({ children }: { children: ReactNode }) { return <ul className="chat-trace">{children}</ul>; }
function TraceLine({ children }: { children: ReactNode }) { return <span className="chat-trace-line"><Terminal />{children}</span>; }
const TraceCollapsible = Collapsible.Root;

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

function RunContent({ run, fallback, openHistory }: {run: Run; fallback?: string; openHistory(runId: string): void}) {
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
    {blocks.map((block, index) => block.kind === 'text' ? <Markdown key={index} content={block.text} /> : <Trace key={index}>
      {block.steps.map(({call, result}, i) => {
        const key = call?.callId ?? result?.callId ?? i;
        const toolName = call?.tool || result?.tool || t('工具执行');
        const summary = summarizeToolArgs(call?.args).replace(/\r\n?|\n/g, ' ↵ ').trim();
        const hasError = result?.error || (!result && run.ended);
        const output = result?.text || (hasError ? t('未收到工具结果') : result ? t('无输出') : undefined);
        const line = <TraceLine><strong>{toolName}</strong>{summary && <code title={summary}>{summary}</code>}{(hasError || !result) && <span className={hasError ? 'chat-run-error' : undefined}>{hasError ? t('失败') : t('执行中')}</span>}</TraceLine>;
        return <li key={key}>{output === undefined ? line : <TraceCollapsible>
          <Collapsible.Trigger className="chat-trace-trigger">{line}<ChevronDown /></Collapsible.Trigger>
          <Collapsible.Panel><CodeBlock code={output} /></Collapsible.Panel>
        </TraceCollapsible>}</li>;
      })}
    </Trace>)}
    {run.liveReply && <Markdown content={run.liveReply} />}
    {!blocks.some(b => b.kind === 'text') && fallback && <Markdown content={fallback} />}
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
export function Thread({ conversation, previews, contentUrl, showImage, answer, answering, openHistory, receipt }: {
  conversation?: Conversation; previews: Message[]; contentUrl(file: Attachment): string; showImage(file: Attachment): void;
  answer(id: string, value: unknown): void; answering(id: string): boolean; openHistory(runId: string): void;
  receipt(id: string): ReactNode;
}) {
  const t = useTranslation();
  const active = conversation?.active;
  const recorded = conversation?.messages ?? [];
  const messages = [...recorded, ...previews.filter(preview => !recorded.some(message => message.id === preview.id))];
  return <MessageScroller label={t('消息记录')} follow><div className="chat-column chat-thread">
    {messages.map(message => {
      const Body = message.role === 'user' ? UserBubble : MessageItem;
      return <Body key={message.id} author={t(message.role === 'user' ? '你' : '助手')}>
        {message.role === 'user' ? <p className="chat-user-text">{message.text}</p> : message.run ? <RunContent run={message.run} fallback={message.text} openHistory={openHistory} /> : <Markdown content={message.text} />}
        {message.run?.interactions?.filter(item => item.source === 'tool-confirmation' && item.status !== 'pending').map(item => <Question key={item.id} item={item} disabled answer={answer.bind(null, item.id)} />)}
        {message.attachments?.map(file => <Button key={file.id} variant="outline" size="sm" className="chat-thumbnail" onClick={() => showImage(file)}><img src={contentUrl(file)} alt="" />{file.name}</Button>)}
        {receipt(message.id)}
      </Body>;
    })}
    {active && <MessageItem author={t('助手')}><RunContent run={active} openHistory={openHistory} />
      {!active.transcript?.length && !active.liveReply && !active.error && <p role="status">{t('正在准备回复…')}</p>}
      {active.interactions?.filter(item => item.status === 'pending' || item.source === 'tool-confirmation').map(item => <Question key={item.id} item={item} disabled={answering(item.id)} answer={value => answer(item.id, value)} />)}
    </MessageItem>}
    {conversation?.mindUpdates?.map((item, index) => <div className="chat-mind-update" key={index} role="status"><strong>{item.goal}</strong><p>{item.nextStep || item.waitReason || item.status}</p></div>)}
  </div></MessageScroller>;
}
