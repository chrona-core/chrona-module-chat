import { Badge, Button, CodeBlock, DecisionCard, Markdown, Tabs } from '@chrona/web-ui';
import { useTranslation } from '../../locale';
import type { SubagentProjection } from '../../view-types';
import { statusLabels, subagentElapsed } from './subagent-card';
import { Trace, TraceCollapsible, TraceCollapsibleContent, TraceCollapsibleTrigger, TraceLine } from './trace';

export function SubagentSheet({ items, selected, choose, open, stop, stopping }: {
  items: SubagentProjection[]; selected: SubagentProjection; choose(id: string): void;
  open(id: string): void; stop(id: string): void; stopping: boolean;
}) {
  const t = useTranslation();
  const { status } = selected;
  const elapsed = subagentElapsed(selected);
  const chrona = selected.execution === 'chrona';
  const { conversationId, runId, pendingApproval } = chrona ? selected : {};
  const canStop = chrona && runId && (status === 'queued' || status === 'running' || status === 'waiting');
  return <div className="chat-stack chat-subagent-details">
    {items.length > 1 && <>
      <div className="chat-subagent-tabs"><Tabs items={items.map(item => ({ value: item.id, label: item.title }))} label={t('选择子代理')} value={selected.id} onChange={choose} /></div>
      <select className="chat-subagent-select" aria-label={t('选择子代理')} value={selected.id} onChange={event => choose(event.target.value)}>
        {items.map(item => <option key={item.id} value={item.id}>{item.title}</option>)}
      </select>
    </>}
    <h3>{selected.title}</h3>
    <div className="chat-actions">
      <Badge>{selected.runtimeLabel}</Badge>
      {selected.model && <Badge>{selected.model}</Badge>}
      <Badge variant={status === 'waiting' ? 'warning' : status === 'failed' ? 'danger' : 'neutral'}>{t(statusLabels[status])}</Badge>
      {elapsed !== undefined && <span>{t('{0} 秒', elapsed)}</span>}
      {selected.stepCount !== undefined && <span>{t('{0} 步', selected.stepCount)}</span>}
    </div>
    {(canStop || (chrona && conversationId)) && <div className="chat-actions">
      {canStop && <Button variant="outline" size="sm" loading={stopping} onClick={() => stop(runId)}>{t('停止此子代理')}</Button>}
      {chrona && conversationId && <Button variant="outline" size="sm" onClick={() => open(conversationId)}>{t('作为独立对话打开')}</Button>}
    </div>}
    {chrona && pendingApproval && <DecisionCard title={t('等待审批 {0}', pendingApproval.tool)} description={pendingApproval.summary} actions={conversationId && <Button size="sm" onClick={() => open(conversationId)}>{t('去审批')}</Button>} />}
    {selected.prompt && <section><h4>{t('任务目标')}</h4><p>{selected.prompt}</p></section>}
    {!!selected.steps?.length && <section><h4>{t('执行轨迹')}</h4><Trace>
      {selected.steps.map((step, index) => {
        const line = <TraceLine status={step.error ? 'error' : undefined}>
          <strong>{step.tool || t(step.kind === 'text' ? '文本输出' : step.kind === 'tool' ? '工具执行' : '工具结果')}</strong>
          {step.argsSummary && <code title={step.argsSummary}>{step.argsSummary}</code>}
        </TraceLine>;
        return <div key={index}>{step.text ? <TraceCollapsible>
          <TraceCollapsibleTrigger>{line}</TraceCollapsibleTrigger>
          <TraceCollapsibleContent><CodeBlock code={step.text} /></TraceCollapsibleContent>
        </TraceCollapsible> : line}</div>;
      })}
    </Trace></section>}
    {selected.summary && <section><h4>{t(canStop || status === 'running' || status === 'queued' || status === 'waiting' ? '当前进度' : '结果摘要')}</h4><Markdown content={selected.summary} /></section>}
    {selected.error && <p className="chat-run-error">{selected.error}</p>}
  </div>;
}
