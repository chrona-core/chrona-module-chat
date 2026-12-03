import { test, expect } from 'bun:test';
import { runStateChecks } from './state-checks';
import { submittedReceipts } from './delivery';
test('Agent contract and confirmed recovery regressions', async () => { expect(await runStateChecks()).toBe(16); });

test('delivery uses an exact Run receipt when display output is omitted', () => {
  const submitter = { moduleId: 'author-id', hash: 'a'.repeat(64) };
  const receipt = { receiptId: 'delivery', requestKey: 'submission', submitter, member: { moduleId: 'app-id', hash: 'b'.repeat(64) } };
  const value = { runId: 'run', ...submitter, target: { moduleId: submitter.moduleId, tool: 'submit' }, status: 'succeeded',
    outputState: 'omitted', output: null, receipt };
  const conversation = (result: typeof value) => ({ messages: [], active: { runId: 'run',
    events: [{ kind: 'tool-result', payload: { type: 'tool-result', value: result } }] } });
  expect(submittedReceipts(conversation(value))).toMatchObject([{ receiptId: 'delivery' }]);
  expect(submittedReceipts(conversation({ ...value, runId: 'other-run' }))).toEqual([]);
  expect(submittedReceipts(conversation({ ...value, hash: 'c'.repeat(64) }))).toEqual([]);
});
