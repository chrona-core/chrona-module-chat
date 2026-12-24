import { expect, test } from 'bun:test';
import { latestUsage, providerTelemetry } from './controller/provider-telemetry';
import type { Conversation, ProviderUsage, Run } from './view-types';

function usage(scope: ProviderUsage['scope'], cost: number) {
  return { kind: 'usage', payload: { value: { scope, cost, input: 40, output: 2,
    cacheRead: 0, cacheWrite: 0, total: 42, contextTokens: 42, contextWindow: 200 } } };
}

function conversation(runs: Run[], active: Run | null = null): Conversation {
  return {
    id: 'chat', title: 'Chat', pinned: false, archived: false, draft: '', revision: 0,
    messages: runs.map((run, index) => ({ id: String(index), role: 'assistant', text: '', run })),
    context: { providerId: 'pi', contextId: 'current' },
    active, attachments: [], operations: [], deliveries: [],
    settings: { providerId: 'pi', model: '', thinking: '', tools: [] },
  };
}

test('latest usage is counted once per Run and session totals do not inflate cost', () => {
  const first = { runId: 'one', contextId: 'previous', events: [usage('run', 0.1), usage('run', 0.2)] };
  const next = { runId: 'two', contextId: 'current', events: [usage('session', 1)] };
  expect(latestUsage(first)?.cost).toBe(0.2);
  expect(providerTelemetry(conversation([first, first, next]))).toEqual({
    cost: 0.2, complete: false, context: { used: 42, window: 200 },
  });
  expect(providerTelemetry(conversation([first])).context).toBeUndefined();
});

test('[CHAT-094] successful compaction invalidates prior context measurements without losing cost', () => {
  const run: Run = { runId: 'two', contextId: 'current', compactions: [{ id: '1', state: 'completed', sequence: 3 }],
    events: [{ ...usage('run', 0.3), sequence: 2 }] };
  expect(providerTelemetry(conversation([run]))).toEqual({ context: undefined, cost: 0.3, complete: true });
  run.events!.push({ ...usage('run', 0.4), sequence: 4 });
  expect(providerTelemetry(conversation([run])).context).toEqual({ used: 42, window: 200 });
});

test('Context uses the latest available snapshot independently of cost', () => {
  const first = usage('run', 0.1);
  const latest = usage('run', 0.2);
  Object.assign(latest.payload.value, { contextTokens: null, contextWindow: null });
  const run = { runId: 'one', contextId: 'current', events: [first, latest] };
  expect(providerTelemetry(conversation([run]))).toEqual({ context: { used: 42, window: 200 }, cost: 0.2, complete: true });
  expect(providerTelemetry(conversation([{ ...run, contextId: 'previous' }])).context).toBeUndefined();
});

test('zero cost remains visible and missing active usage makes coverage partial', () => {
  const first = { runId: 'one', contextId: 'current', events: [usage('run', 0)] };
  expect(providerTelemetry(conversation([first]))).toMatchObject({ cost: 0, complete: true });
  expect(providerTelemetry(conversation([first], {}))).toMatchObject({ cost: 0, complete: false });
  expect(providerTelemetry(conversation([{ runId: 'old' }]))).toEqual({ cost: undefined, complete: false, context: undefined });
});
