import { useState, useSyncExternalStore } from 'react';
import { Badge, Button, Collapsible } from '@chrona/web-ui';
import { ChevronDown, LocateFixed, X } from 'lucide-react';
import { useTranslation } from '../../locale';
import type { SubagentProjection } from '../../view-types';
import { subagentGroupStatus } from './run-transcript';
import { canStopTask, isActiveTask, latestTaskProgress, orderTasks, statusLabels, subscribeTaskClock } from './subagent-tasks';
import { Trace, TraceCollapsible, TraceCollapsibleContent, TraceLine } from '@chrona/web-ui';

export type TaskActions = {
  inspect(item: SubagentProjection): void;
  openConversation(id: string): void;
  stop(runId: string): void;
  stopping(runId: string): boolean;
  locate(item: SubagentProjection): void;
};

const listeners = new Set<() => void>();
let stopClock: (() => void) | undefined;
let tick = 0;
function subscribe(listener: () => void) {
  listeners.add(listener);
  if (!stopClock) stopClock = subscribeTaskClock(() => {
    tick++;
    listeners.forEach(notify => notify());
  });
  return () => {
    listeners.delete(listener);
    if (!listeners.size) { stopClock?.(); stopClock = undefined; }
  };
}
const subscribeStatic = () => () => undefined;
const snapshot = () => tick;

export function TaskElapsed({ item }: { item: SubagentProjection }) {
  const t = useTranslation();
  const ticking = !!item.startedAt && !item.endedAt && (item.status === 'running' || item.status === 'waiting');
  useSyncExternalStore(ticking ? subscribe : subscribeStatic, snapshot);
  if (!item.startedAt) return null;
  const end = item.endedAt ? Date.parse(item.endedAt) : ticking ? Date.now() : NaN;
  const elapsed = (end - Date.parse(item.startedAt)) / 1_000;
  return Number.isFinite(elapsed) && elapsed >= 0 ? <span className="chat-subagent-count">{t('{0} 秒', Math.floor(elapsed))}</span> : null;
}

export function TaskApproval({ item, open }: { item?: SubagentProjection; open(id: string): void }) {
  const t = useTranslation();
  const id = item?.status === 'waiting' && item.execution === 'chrona' ? item.conversationId : undefined;
  return id ? <Button size="xs" variant="outline" className="chat-task-approval" onClick={() => open(id)}>{t('去审批')}</Button> : null;
}

function TaskRow({ item, actions, mode }: { item: SubagentProjection; actions: TaskActions; mode: 'single' | 'group' | 'dock' }) {
  const t = useTranslation();
  const active = isActiveTask(item);
  const runId = canStopTask(item);
  const progress = item.status === 'waiting' && item.execution === 'chrona' && item.pendingApproval
    ? t('等待审批 {0}', item.pendingApproval.tool) : latestTaskProgress(item);
  return <div className="chat-subagent-row" data-mode={mode} data-state={item.status} data-chat-task={mode === 'dock' ? undefined : item.id}>
    <Button variant="ghost" className="chat-task-row-button" aria-label={t('查看子代理 {0} 的详情', item.title)} onClick={() => actions.inspect(item)}>
      <TraceLine className="chat-subagent-line" status={item.status === 'running' ? 'running' : item.status === 'failed' ? 'error' : undefined}>
        <span className="chat-subagent-dot" data-state={item.status} aria-hidden="true" />
        <strong title={item.title}>{item.title}</strong>
        {(active || mode === 'dock') && <Badge>{[item.runtimeLabel, item.model].filter(Boolean).join(' · ')}</Badge>}
        <span>{t(statusLabels[item.status])}</span>
        {item.stepCount !== undefined && <span className="chat-subagent-count">{t('{0} 步', item.stepCount)}</span>}
        <TaskElapsed item={item} />
        {progress && (mode !== 'single' || !active && item.status !== 'failed') && <span className="chat-subagent-progress" title={progress}>{progress}</span>}
      </TraceLine>
      {progress && mode === 'single' && (active || item.status === 'failed') && <span className="chat-subagent-progress chat-task-single-progress" title={progress}>{progress}</span>}
    </Button>
    <div className="chat-actions chat-task-row-actions">
      <TaskApproval item={item} open={actions.openConversation} />
      {runId && item.status !== 'waiting' && <Button size="xs" variant="outline" loading={actions.stopping(runId)} onClick={() => actions.stop(runId)}>{t('停止')}</Button>}
      {mode === 'dock' && <Button size="icon-sm" variant="ghost" aria-label={t('定位到消息')} title={t('定位到消息')} onClick={() => actions.locate(item)}><LocateFixed aria-hidden="true" /></Button>}
    </div>
  </div>;
}

function groupSummary(items: SubagentProjection[], t: ReturnType<typeof useTranslation>) {
  return ([['waiting', '{0} 待审批'], ['running', '{0} 执行中'], ['queued', '{0} 排队中'], ['failed', '{0} 失败'], ['completed', '{0} 已完成'], ['cancelled', '{0} 已取消']] as const)
    .flatMap(([status, label]) => {
      const count = items.filter(item => item.status === status).length;
      return count ? [t(label, count)] : [];
    }).join(' · ');
}

export function SubagentCard({ items, actions }: { items: SubagentProjection[]; actions: TaskActions }) {
  const t = useTranslation();
  const active = items.some(isActiveTask);
  const [override, setOverride] = useState<{ active: boolean; open: boolean }>();
  const open = override?.active === active ? override.open : active;
  const waiting = items.filter(item => item.status === 'waiting');
  const end = Math.max(...items.map(item => item.endedAt ? Date.parse(item.endedAt) : NaN).filter(Number.isFinite));
  const start = Math.min(...items.map(item => item.startedAt ? Date.parse(item.startedAt) : NaN).filter(Number.isFinite));
  const seconds = Math.floor((end - start) / 1_000);
  if (items.length === 1) return <Trace className="chat-subagent-card"><TaskRow item={items[0]!} actions={actions} mode="single" /></Trace>;
  return <TraceCollapsible className="chat-subagent-card" data-chat-task-group={items.map(item => encodeURIComponent(item.id)).join(' ')} open={open} onOpenChange={next => setOverride({ active, open: next })}>
    <Collapsible.Trigger render={<Button variant="ghost" size="sm" className="chat-task-group-toggle" />}>
      <span className="chat-subagent-dot" data-state={subagentGroupStatus(items)} aria-hidden="true" />
      <span>{t('子代理组')} · {groupSummary(items, t)}{!active && Number.isFinite(seconds) && seconds >= 0 && ` · ${t('{0} 秒', seconds)}`}</span>
      <ChevronDown aria-hidden="true" />
    </Collapsible.Trigger>
    {!open && <div className="chat-task-group-attention">
      {waiting.map(item => <TaskRow key={item.id} item={item} actions={actions} mode="group" />)}
      {items.filter(item => item.status === 'failed' && item.error).map(item => <p key={item.id} className="chat-subagent-progress chat-run-error" title={item.error}>{item.title} · {item.error}</p>)}
    </div>}
    <TraceCollapsibleContent><Trace className="chat-task-group-rows">{items.map(item => <TaskRow key={item.id} item={item} actions={actions} mode="group" />)}</Trace></TraceCollapsibleContent>
  </TraceCollapsible>;
}

export function TaskDock({ active, finished, actions, dismiss }: {
  active: SubagentProjection[]; finished: SubagentProjection[]; actions: TaskActions; dismiss(): void;
}) {
  const t = useTranslation();
  const [expanded, setExpanded] = useState(false);
  if (!active.length && !finished.length) return null;
  const waiting = active.find(item => item.status === 'waiting' && item.execution === 'chrona' && item.conversationId);
  const summary = groupSummary(active.length ? active : finished, t);
  return <Collapsible.Root className="chat-task-dock chat-column" open={expanded && !!active.length} onOpenChange={setExpanded}>
    <Collapsible.Panel className="chat-task-dock-list">
      {orderTasks([...active, ...finished]).map(item => <TaskRow key={item.id} item={item} actions={actions} mode="dock" />)}
    </Collapsible.Panel>
    <div className="chat-task-dock-bar">
      <span className="chat-subagent-dot" data-state={subagentGroupStatus([...active, ...finished])} aria-hidden="true" />
      <strong role="status" title={summary}>{summary}</strong>
      {active.length ? <>
        <div className="chat-task-mini">{active.slice(0, 3).map(item => <Button key={item.id} variant="ghost" size="xs" title={item.title} onClick={() => actions.inspect(item)}>
          <span>{item.title}</span><TaskElapsed item={item} />
        </Button>)}</div>
        <TaskApproval item={waiting} open={actions.openConversation} />
        <Collapsible.Trigger render={<Button variant="ghost" size="icon-sm" aria-label={t(expanded ? '收起后台任务' : '展开后台任务')} />}><ChevronDown aria-hidden="true" /></Collapsible.Trigger>
      </> : <>
        <Button size="xs" variant="outline" onClick={() => actions.inspect(finished[0]!)}>{t('查看结果')}</Button>
        <Button size="icon-sm" variant="ghost" aria-label={t('关闭完成提示')} onClick={() => { setExpanded(false); dismiss(); }}><X aria-hidden="true" /></Button>
      </>}
    </div>
  </Collapsible.Root>;
}
