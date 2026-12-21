import { Badge, Button, CodeBlock, DecisionCard, Disclosure, Markdown, Select, Tabs } from '@chrona/web-ui';
import { Terminal } from 'lucide-react';
import { useTranslation } from '../../locale';
import { toolArgsSummary } from '../../tool-arguments';
import type { SubagentProjection } from '../../view-types';
import { TaskElapsed, type TaskActions } from './subagent-card';
import { canStopTask, isActiveTask, latestTaskProgress, statusLabels, taskTrace } from './subagent-tasks';
import { Trace, TraceCollapsible, TraceCollapsibleContent, TraceCollapsibleTrigger, TraceLine } from '@chrona/web-ui';

const statusMarks = { queued: '◷', running: '●', waiting: '▲', completed: '✓', failed: '!', cancelled: '–' } as const;

export function SubagentDetails({ items, selected, choose, actions, desktop }: {
  items: SubagentProjection[]; selected: SubagentProjection; choose(id: string): void; actions: TaskActions; desktop: boolean;
}) {
  const t = useTranslation();
  const { status } = selected;
  const { conversationId, pendingApproval } = selected.execution === 'chrona' ? selected : {};
  const runId = canStopTask(selected);
  const options = items.map(item => ({ value: item.id, label: `${statusMarks[item.status]} ${item.title} · ${t(statusLabels[item.status])}` }));
  const summary = selected.summary || latestTaskProgress(selected);
  return <div className="chat-stack chat-subagent-details">
    {items.length > 1 && (desktop
      ? <Tabs items={options} label={t('选择子代理')} value={selected.id} onChange={choose} />
      : <Select options={options} label={t('选择子代理')} hideLabel value={selected.id} onChange={choose} />)}
    <h3>{selected.title}</h3>
    <div className="chat-actions">
      <Badge>{selected.runtimeLabel}</Badge>
      {selected.model && <Badge>{selected.model}</Badge>}
      <Badge variant={status === 'waiting' ? 'warning' : status === 'failed' ? 'danger' : status === 'completed' ? 'success' : 'neutral'}>{t(statusLabels[status])}</Badge>
      <TaskElapsed item={selected} />
      {selected.stepCount !== undefined && <span>{t('{0} 步', selected.stepCount)}</span>}
    </div>
    <div className="chat-actions">
      {runId && <Button variant="outline" size="sm" loading={actions.stopping(runId)} onClick={() => actions.stop(runId)}>{t('停止此子代理')}</Button>}
      {conversationId && <Button variant="outline" size="sm" onClick={() => actions.openConversation(conversationId)}>{t('作为独立对话打开')}</Button>}
      <Button variant="outline" size="sm" onClick={() => actions.locate(selected)}>{t('定位到消息')}</Button>
    </div>
    {pendingApproval && <DecisionCard title={t('等待审批 {0}', pendingApproval.tool)} description={pendingApproval.summary}
      actions={conversationId && <Button size="sm" onClick={() => actions.openConversation(conversationId)}>{t('去审批')}</Button>} />}
    {selected.error && <p className="chat-run-error">{selected.error}</p>}
    {summary && summary !== selected.error && <section><h4>{t(isActiveTask(selected) ? '当前进度' : '结果摘要')}</h4><Markdown content={summary} /></section>}
    {!!selected.steps?.length && <section><h4>{t('执行轨迹')}</h4><Trace>
      {taskTrace(selected.steps).map((step, index) => {
        if ('text' in step) return <div className="chat-task-trace-text" key={index}><Markdown content={step.text.text ?? ''} /></div>;
        const { call, result } = step;
        const status = result?.error || call?.error ? 'failed' : result ? 'completed' : isActiveTask(selected) ? 'running' : undefined;
        const args = toolArgsSummary(call?.argsSummary);
        const line = <TraceLine status={status === 'failed' ? 'error' : status === 'running' ? 'running' : undefined}>
          <Terminal aria-hidden="true" /><strong>{call?.tool || result?.tool || t('工具执行')}</strong>
          {args && <code title={args}>{args}</code>}
          <span className={status === 'failed' ? 'chat-run-error' : 'chat-tool-status'}>{t(status ? statusLabels[status] : '未收到工具结果')}</span>
        </TraceLine>;
        const key = call?.callId ?? result?.callId ?? index;
        return result ? <TraceCollapsible key={key}>
          <TraceCollapsibleTrigger>{line}</TraceCollapsibleTrigger>
          <TraceCollapsibleContent><CodeBlock code={result.text || t('无输出')} /></TraceCollapsibleContent>
        </TraceCollapsible> : <div key={key}>{line}</div>;
      })}
    </Trace></section>}
    {selected.prompt && <Disclosure key={selected.id} title={t('任务目标')}><p className="chat-user-text">{selected.prompt}</p></Disclosure>}
  </div>;
}
