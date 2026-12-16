import { expect, test } from 'bun:test';
import type { TranscriptItem } from '../../view-types';
import { indexInputs, runTranscriptBlocks, runUserMessages } from './run-transcript';

test('uses message IDs for adjacent model outputs and places each footer after its body', () => {
  const parts = [
    { kind: 'text', messageId: 'first', text: 'First ', at: 'same' },
    { kind: 'text', messageId: 'first', text: 'body', at: 'same' },
    { kind: 'text', messageId: 'second', text: 'Second', at: 'same' },
  ] satisfies (TranscriptItem & { at: string })[];
  expect(runTranscriptBlocks(parts)).toEqual([
    { kind: 'text', messageId: 'first', text: 'First body', output: { id: 'first', text: 'First body' } },
    { kind: 'text', messageId: 'second', text: 'Second', output: { id: 'second', text: 'Second' } },
  ]);
});

test('pairs call IDs across outputs and copies only the text of each output', () => {
  const call = { kind: 'tool', messageId: 'first', tool: 'read', callId: 'call' } as const;
  const result = { kind: 'result', tool: 'read', callId: 'call', text: 'Tool bytes' } as const;
  const blocks = runTranscriptBlocks([
    { kind: 'text', messageId: 'first', text: 'Before ' },
    call,
    { kind: 'text', messageId: 'first', text: 'after' },
    { kind: 'text', messageId: 'second', text: 'Separate' },
    result,
    { kind: 'tool', messageId: 'third', tool: 'read', callId: 'other' },
  ]);
  expect(blocks[1]).toEqual({ kind: 'tools', messageId: 'first', steps: [{ call, result }] });
  expect(blocks.map(block => block.output)).toEqual([
    undefined, undefined, { id: 'first', text: 'Before after' }, { id: 'second', text: 'Separate' }, { id: 'third', text: '' },
  ]);
});

test('[CHAT-028] separates reasoning and live text around tool calls and copies only completed answer text', () => {
  const call = { kind: 'tool', messageId: 'first', tool: 'read', callId: 'call' } as const;
  const result = { kind: 'result', tool: 'read', callId: 'call', text: 'Tool bytes' } as const;
  const blocks = runTranscriptBlocks([
    { kind: 'text', thinking: true, messageId: 'first', text: 'Plan' },
    { kind: 'text', messageId: 'first', text: 'Checking.' },
    call, { ...call, output: 'Reading' },
    { kind: 'text', thinking: true, messageId: 'second', text: 'Check notes' },
    { kind: 'text', partial: true, messageId: 'second', text: 'Answer' },
    result,
  ]);
  expect(blocks.map(block => block.kind)).toEqual(['thinking', 'text', 'tools', 'thinking', 'text']);
  expect(blocks[2]).toEqual({ kind: 'tools', messageId: 'first', output: { id: 'first', text: 'Checking.' }, steps: [{ call: { ...call, output: 'Reading' }, result }] });
  expect(blocks[4]).toEqual({ kind: 'text', messageId: 'second', text: 'Answer', partial: true });
});

test('[CHAT-023] keeps confirmed additions between model blocks and unmatched inputs pending', () => {
  const user = { kind: 'user', inputDigest: 'hash', inputId: 'confirmed' } as const;
  const transcript: TranscriptItem[] = [
    { kind: 'text', messageId: 'first', text: 'Before' }, user, { kind: 'text', messageId: 'second', text: 'After' },
  ];
  const confirmed = { id: 'confirmed', runId: 'run', role: 'user', text: 'Steer' };
  const pending = { id: 'waiting', runId: 'run', role: 'user', text: 'Wait' };
  expect(runTranscriptBlocks(transcript).map(block => block.kind)).toEqual(['text', 'user', 'text']);
  expect(runTranscriptBlocks(transcript)).toBe(runTranscriptBlocks(transcript));
  expect(runTranscriptBlocks([...transcript])).not.toBe(runTranscriptBlocks(transcript));
  const groups = indexInputs([confirmed, pending, { ...pending, runId: 'other' }]);
  const result = runUserMessages({ runId: 'run', transcript }, groups);
  expect(result.confirmed.get(user)).toEqual(confirmed);
  expect(result.unconfirmed).toEqual([pending]);
});

test('keeps the legacy layout and never assigns output identity to unmarked text', () => {
  const call = { kind: 'tool', tool: 'read' } as const;
  const result = { kind: 'result', tool: 'read', text: 'Tool result' } as const;
  const blocks = runTranscriptBlocks([
    { kind: 'text', text: 'Legacy ' }, { kind: 'text', text: 'text' }, call, result,
    { kind: 'text', text: 'More legacy' }, { kind: 'text', text: 'Known', messageId: 'explicit' },
  ]);
  expect(blocks).toEqual([
    { kind: 'text', text: 'Legacy text' },
    { kind: 'tools', steps: [{ call, result }] },
    { kind: 'text', text: 'More legacy' },
    { kind: 'text', text: 'Known', messageId: 'explicit', output: { id: 'explicit', text: 'Known' } },
  ]);
});
