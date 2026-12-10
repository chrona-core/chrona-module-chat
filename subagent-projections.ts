import type { Run, SubagentProjection } from './view-types';

export function latestSubagents(runs: (Run | null | undefined)[]) {
  const tasks = new Map<string, SubagentProjection>();
  for (const run of runs) {
    for (const item of run?.transcript ?? []) {
      if ((item.kind === 'tool' || item.kind === 'result') && item.subagent) tasks.set(item.subagent.id, item.subagent);
    }
  }
  return tasks;
}
