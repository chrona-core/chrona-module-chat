import type { Conversation, SubagentProjection, SubagentStepSummary } from '../../view-types';
import { latestSubagents } from '../../subagent-projections';
import { toolArgsSummary } from '../../tool-arguments';

export const statusLabels = {
  queued: '排队中', running: '执行中', waiting: '待审批', completed: '已完成', failed: '失败', cancelled: '已取消',
} as const;

export function isActiveTask({ status }: SubagentProjection) {
  return status === 'queued' || status === 'running' || status === 'waiting';
}

export function canStopTask(item: SubagentProjection) {
  return item.execution === 'chrona' && item.runId && isActiveTask(item) ? item.runId : undefined;
}

export function conversationTasks(conversation?: Conversation) {
  const runs = [...(conversation?.messages.map(message => message.run) ?? []), conversation?.active];
  return [...latestSubagents(runs).values()];
}

const dockOrder = ['waiting', 'running', 'queued', 'failed', 'completed', 'cancelled'];
export function orderTasks(tasks: SubagentProjection[]) {
  return [...tasks].sort((a, b) => dockOrder.indexOf(a.status) - dockOrder.indexOf(b.status));
}

export function latestTaskProgress(task: SubagentProjection) {
  const step = task.steps?.at(-1);
  if (task.error) return task.error;
  if (!isActiveTask(task)) return task.summary;
  return (step?.kind === 'tool' ? [step.tool, toolArgsSummary(step.argsSummary)].filter(Boolean).join(' ') : step?.kind === 'text' ? step.text : undefined) || task.summary;
}

type Step = { text: SubagentStepSummary } | { call?: SubagentStepSummary; result?: SubagentStepSummary };
export function taskTrace(steps: SubagentStepSummary[]) {
  const rows: Step[] = [];
  const calls = new Map<string, Exclude<Step, { text: SubagentStepSummary }>>();
  for (const step of steps) {
    if (step.kind === 'text') {
      rows.push({ text: step });
      continue;
    }
    let row = step.callId ? calls.get(step.callId) : undefined;
    if (!row) {
      row = {};
      rows.push(row);
      if (step.callId) calls.set(step.callId, row);
    }
    if (step.kind === 'tool') row.call = step;
    else row.result = step;
  }
  return rows;
}

export function subscribeTaskClock(onTick: () => void, clock = globalThis) {
  const timer = clock.setInterval(onTick, 1_000);
  return () => clock.clearInterval(timer);
}
