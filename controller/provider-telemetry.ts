import type { Conversation, Run } from '../view-types';

export function latestUsage(run?: Run | null) {
  const events = run?.events ?? [];
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i].kind === 'usage') return events[i].payload?.value;
  }
}

export function providerTelemetry(conversation?: Conversation) {
  const runs = new Map<string, Run>();
  for (const message of conversation?.messages ?? []) {
    if (message.run?.runId && !runs.has(message.run.runId)) runs.set(message.run.runId, message.run);
  }
  const active = conversation?.active;
  if (active?.runId) runs.set(active.runId, active);

  let context: { used: number; window: number } | undefined;
  let cost: number | undefined;
  let complete = !active || !!active.runId;
  const currentContext = conversation?.context?.contextId;
  for (const run of runs.values()) {
    const usage = latestUsage(run);
    if (usage?.scope === 'run') cost = (cost ?? 0) + usage.cost;
    else complete = false;
    if (currentContext && currentContext === run.contextId) {
      const compacted = run.compactions?.findLast(item => item.state === 'completed');
      if (compacted) context = undefined;
      const events = run.events ?? [];
      for (let i = events.length - 1; i >= 0; i--) {
        const event = events[i];
        if (compacted && (event.sequence ?? 0) <= (compacted.sequence ?? 0)) break;
        const snapshot = event.kind === 'usage' ? event.payload?.value : undefined;
        if (snapshot?.contextTokens != null && snapshot.contextWindow != null && snapshot.contextWindow > 0) {
          context = { used: snapshot.contextTokens, window: snapshot.contextWindow };
          break;
        }
      }
    }
  }
  return { context, cost, complete };
}
