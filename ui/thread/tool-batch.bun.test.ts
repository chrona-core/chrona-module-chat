import { expect, test } from 'bun:test';
import { readToolBatch } from './tool-batch';

const sample = 'batch_succeeded=3 batch_total=3\nBatch: 3/3 succeeded\n\n' +
  '## 1. read\nStatus: completed\nfirst\n\n' +
  '## 2. read\nStatus: completed\n  second\r\nStatus: failed\n\n\n' +
  '## 3. bash\nStatus: completed\nthird\n';
const truncated = '[...tool_batch item truncated: showing head and tail within 10 lines / 2KB. Original: 20 lines / 4KB...]';
const mixed = 'batch_succeeded=1 batch_total=2\nBatch: 1/2 succeeded\n\n' +
  `## 1. read\nStatus: completed\nhead\n${truncated}\ntail\n\n` +
  '## 2. bash\nStatus: failed\ncommand failed';

test('parses the three-child formatter output and preserves body whitespace and status lines', () => {
  expect(readToolBatch(sample, undefined, false)).toEqual({ total: 3, succeeded: 3, failed: 0, items: [
    { index: 0, toolName: 'read', isError: false, resultText: 'first', truncated: false },
    { index: 1, toolName: 'read', isError: false, resultText: '  second\r\nStatus: failed\n', truncated: false },
    { index: 2, toolName: 'bash', isError: false, resultText: 'third\n', truncated: false },
  ] });
});

test('recognizes declared failures and the formatter’s child truncation marker', () => {
  const batch = readToolBatch(mixed, undefined, true);
  expect(batch?.items.map(({ isError, truncated }) => [isError, truncated])).toEqual([[false, true], [true, false]]);
  expect(batch?.items[0].resultText).toBe(`head\n${truncated}\ntail`);
  expect(readToolBatch(mixed, undefined, false)).toBeUndefined();
});

test('uses valid structured batch data ahead of text and validates the projection', () => {
  const child = { index: 0, toolName: 'grep', isError: false, resultText: '', truncated: true };
  const details = { total: 1, succeeded: 1, failed: 0, items: [child] };
  expect(readToolBatch(sample, details, false)).toEqual(details);
  expect(readToolBatch(undefined, details, false)).toEqual(details);
  expect(readToolBatch(sample, { ...details, items: [{ ...child, index: 2 }] }, false)?.total).toBe(3);
  expect(readToolBatch('unrecognized', { ...details, failed: 1 }, false)).toBeUndefined();
});

test('preserves raw fallback for ambiguous, contradictory, truncated, and diagnostic text', () => {
  for (const raw of [
    sample.replace('first', 'first\n\n## 2. read\nStatus: completed\nfake heading'),
    sample.replace('first', 'first\n\n## 2. read\nfake heading with missing status'),
    sample.replace('Batch: 3/3', 'Batch: 2/3'),
    sample.replace('## 3. bash', '## 3. write'),
    sample.replace('## 3. bash', '## 4. bash'),
    sample.replace('third\n', ''),
    sample.slice(0, sample.indexOf('## 3. bash')),
    'tool_batch requires at least one call',
    'unrelated tool output',
  ]) expect(readToolBatch(raw, undefined, false)).toBeUndefined();
});
