import { expect, jest, test } from 'bun:test';
import type { Conversation, SubagentProjection, SubagentStatus, SubagentStepSummary } from '../../view-types';
import { runTranscriptBlocks, subagentGroupStatus } from './run-transcript';
import { conversationTasks, isActiveTask, orderTasks, subscribeTaskClock, taskTrace } from './subagent-tasks';

const child = (id: string, status: SubagentStatus, batchId?: string): SubagentProjection => ({
  version: 1, id, title: id, status, execution: 'provider', runtimeLabel: 'Pi', depth: 1, ...(batchId && { batchId }),
});

test('[CHAT-059] a result updates the folded card at its original invocation', () => {
  const running = child('audit', 'running');
  const finished = { ...running, status: 'completed' as const, summary: 'Reviewed' };
  expect(runTranscriptBlocks([
    { kind: 'tool', tool: 'subagent', callId: 'audit-call', subagent: running },
    { kind: 'text', text: 'Still here' },
    { kind: 'result', tool: 'subagent', callId: 'audit-call', subagent: finished },
  ])).toMatchObject([{ kind: 'subagents', items: [finished] }, { kind: 'text', text: 'Still here' }]);
});

test('[CHAT-059] an async completion replaces its launch card without moving it', () => {
  const running = { ...child('background-run', 'running'), prompt: 'Inspect fixture' };
  const finished = { ...running, status: 'completed' as const, summary: 'Reviewed' };
  expect(runTranscriptBlocks([
    { kind: 'tool', tool: 'subagent', callId: 'launch-call' },
    { kind: 'result', tool: 'subagent', callId: 'launch-call', subagent: running },
    { kind: 'text', text: 'Parent reply' },
    { kind: 'result', tool: 'subagent', callId: 'background-run', subagent: finished },
  ])).toEqual([{ kind: 'subagents', items: [finished], batchId: undefined, messageId: undefined },
    { kind: 'text', text: 'Parent reply', messageId: undefined }]);
});

test('[CHAT-059] adjacent child invocations share their batch and ordinary tools keep their place', () => {
  const first = child('a', 'completed', 'batch');
  const second = child('b', 'running', 'batch');
  const third = child('c', 'queued', 'batch');
  const unrelated = { kind: 'tool', tool: 'read' } as const;
  expect(runTranscriptBlocks([
    { kind: 'tool', callId: 'a', subagent: first },
    { kind: 'tool', callId: 'b', subagent: second },
    unrelated,
    { kind: 'tool', callId: 'c', subagent: third },
  ])).toMatchObject([
    { kind: 'subagents', batchId: 'batch', items: [first, second] },
    { kind: 'tools', steps: [{ call: unrelated }] },
    { kind: 'subagents', batchId: 'batch', items: [third] },
  ]);
});

test('[CHAT-059] waiting takes priority over failure, running, and completion', () => {
  const jobs = [child('a', 'completed'), child('b', 'running'), child('c', 'failed'), child('d', 'waiting')];
  expect([4, 3, 2, 1].map(count => subagentGroupStatus(jobs.slice(0, count)))).toEqual(['waiting', 'failed', 'running', 'completed']);
  expect(subagentGroupStatus([child('a', 'cancelled'), child('b', 'completed')])).toBe('cancelled');
});

test('[CHAT-067] consecutive unbatched children group within one assistant message', () => {
  const first = child('a', 'running');
  const second = child('b', 'waiting');
  const third = child('c', 'queued');
  expect(runTranscriptBlocks([
    { kind: 'tool', messageId: 'one', subagent: first },
    { kind: 'tool', messageId: 'one', subagent: second },
    { kind: 'tool', messageId: 'two', subagent: third },
    { kind: 'text', messageId: 'two', text: 'Work continues' },
    { kind: 'tool', messageId: 'two', subagent: child('d', 'completed') },
  ]).map(block => block.kind === 'subagents' ? block.items.map(item => item.id) : block.kind)).toEqual([
    ['a', 'b'], ['c'], 'text', ['d'],
  ]);
});

test('[CHAT-066] dock keeps running children across turns and uses the latest projection per task', () => {
  const transcript = (...tasks: SubagentProjection[]) => tasks.map(subagent => ({ kind: 'tool' as const, subagent }));
  const tasks = conversationTasks({
    messages: [{ run: { transcript: transcript(child('old', 'running'), child('updated', 'queued')) } },
      { run: { transcript: transcript(child('finished', 'completed')) } }],
    active: { transcript: transcript(child('updated', 'waiting'), child('queued', 'queued')) },
  } as Conversation);
  expect(orderTasks(tasks.filter(isActiveTask)).map(item => [item.id, item.status])).toEqual([
    ['updated', 'waiting'], ['old', 'running'], ['queued', 'queued'],
  ]);
});

test('[CHAT-068] results join their call in place and text and identifier-free steps survive', () => {
  const call: SubagentStepSummary = { kind: 'tool', callId: 'a', tool: 'read' };
  const text: SubagentStepSummary = { kind: 'text', text: '**Progress**' };
  const result: SubagentStepSummary = { kind: 'result', callId: 'a', text: 'Done' };
  const unpaired: SubagentStepSummary = { kind: 'result', tool: 'read', error: true };
  expect(taskTrace([call, text, result, unpaired])).toEqual([{ call, result }, { text }, { result: unpaired }]);
});

test('[CHAT-066] the task clock ticks once per second and stops after cleanup', () => {
  jest.useFakeTimers();
  const tick = jest.fn();
  const stop = subscribeTaskClock(tick);
  try {
    jest.advanceTimersByTime(2_500);
    expect(tick).toHaveBeenCalledTimes(2);
    stop();
    jest.advanceTimersByTime(2_000);
    expect(tick).toHaveBeenCalledTimes(2);
  } finally {
    stop();
    jest.useRealTimers();
  }
});
