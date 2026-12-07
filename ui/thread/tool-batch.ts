const batchTools: ReadonlySet<string> = new Set(['read', 'grep', 'find', 'ls', 'bash']);

type BatchItem = { index: number; toolName: string; isError: boolean; resultText: string; truncated: boolean };
type BatchDetails = { items: BatchItem[]; total: number; succeeded: number; failed: number };

function hasMatchingCounts(batch: BatchDetails, error?: boolean) {
  const failed = batch.items.filter(item => item.isError).length;
  return batch.total === batch.items.length && batch.failed === failed && batch.succeeded === batch.total - failed &&
    (error === undefined || error === (failed > 0));
}

function isBatchItem(value: unknown, index: number): value is BatchItem {
  if (!value || typeof value !== 'object') return false;
  const item = value as Partial<BatchItem>;
  return item.index === index && typeof item.toolName === 'string' && batchTools.has(item.toolName) &&
    typeof item.isError === 'boolean' && typeof item.resultText === 'string' && typeof item.truncated === 'boolean';
}

function structuredBatch(details: unknown, error?: boolean): BatchDetails | undefined {
  if (!details || typeof details !== 'object') return undefined;
  const batch = details as BatchDetails;
  if (Array.isArray(batch.items) && batch.items.length && batch.items.every(isBatchItem) && hasMatchingCounts(batch, error)) return batch;
}

function textBatch(text: string, error?: boolean): BatchDetails | undefined {
  const header = /^batch_succeeded=(0|[1-9]\d*) batch_total=([1-9]\d*)\nBatch: \1\/\2 succeeded\n\n/.exec(text);
  if (!header) return undefined;
  const succeeded = Number(header[1]);
  const total = Number(header[2]);
  const sections = [...text.matchAll(/^## (\d+)\. ([a-z]+)\nStatus: (completed|failed)\n/gm)];
  // A numbered heading in a child body may be indistinguishable from an envelope heading.
  if (sections.length !== total || sections[0].index !== header[0].length ||
    [...text.matchAll(/^## \d+\./gm)].length !== total) return undefined;
  const items: BatchItem[] = [];
  for (const [index, section] of sections.entries()) {
    const next = sections[index + 1];
    if (section[1] !== String(index + 1) || !batchTools.has(section[2]) ||
      (next && text.slice(next.index - 2, next.index) !== '\n\n')) return undefined;
    const resultText = text.slice(section.index + section[0].length, next ? next.index - 2 : text.length);
    if (!resultText) return undefined;
    items.push({ index, toolName: section[2], isError: section[3] === 'failed', resultText,
      truncated: resultText.includes('[...tool_batch item truncated:') });
  }
  const batch = { items, total, succeeded, failed: total - succeeded };
  return hasMatchingCounts(batch, error) ? batch : undefined;
}

export function readToolBatch(text: string | undefined, details: unknown, error?: boolean) {
  return structuredBatch(details, error) ?? (text === undefined ? undefined : textBatch(text, error));
}
