import { expect, test } from 'bun:test';
import type { SubagentProjection, SubagentStatus } from '../../view-types';
import { runTranscriptBlocks, subagentGroupStatus } from './run-transcript';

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
