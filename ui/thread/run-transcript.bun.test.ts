import { expect, test } from 'bun:test';
import type { TranscriptItem } from '../../view-types';
import { runTranscriptBlocks } from './run-transcript';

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
