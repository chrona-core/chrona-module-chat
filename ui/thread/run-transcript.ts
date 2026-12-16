import type { ChatMessage, Run, SubagentProjection, SubagentStatus, TranscriptItem, TranscriptUser } from '../../view-types';

type ToolCall = Extract<TranscriptItem, { kind: 'tool' }>;
type ToolResult = Extract<TranscriptItem, { kind: 'result' }>;
type ToolStep = { call?: ToolCall; result?: ToolResult };
type ModelOutput = { id: string; text: string };
type Group = { kind: 'subagents'; batchId?: string; items: SubagentProjection[] };
type TextBlock<Kind extends 'text' | 'thinking'> = { kind: Kind; text: string; partial?: boolean };
type Timeline = TextBlock<'text'> | TextBlock<'thinking'> | { kind: 'tools'; steps: ToolStep[] } | { kind: 'user'; item: TranscriptUser };
type Block = (Timeline | Group) & {
  messageId?: string;
  output?: ModelOutput;
};

const statusPriority = ['waiting', 'failed', 'running', 'queued', 'cancelled', 'completed'] as const;
export function subagentGroupStatus(items: SubagentProjection[]): SubagentStatus | undefined {
  return statusPriority.find(status => items.some(item => item.status === status));
}

export function indexInputs(messages: ChatMessage[]) {
  const groups = new Map<string, ChatMessage[]>();
  for (const message of messages) {
    if (message.role !== 'user' || !message.runId) continue;
    const group = groups.get(message.runId);
    if (group) group.push(message); else groups.set(message.runId, [message]);
  }
  return groups;
}

export function runUserMessages(run: Run, groups: ReturnType<typeof indexInputs>) {
  const supplements = run.runId ? groups.get(run.runId) ?? [] : [];
  const byId = new Map(supplements.map(message => [message.id, message]));
  const confirmed = new Map<TranscriptUser, ChatMessage>();
  const matched = new Set<string>();
  for (const item of run.transcript ?? []) {
    if (item.kind !== 'user' || !item.inputId || matched.has(item.inputId)) continue;
    const message = byId.get(item.inputId);
    if (!message) continue;
    confirmed.set(item, message);
    matched.add(message.id);
  }
  return { confirmed, unconfirmed: supplements.filter(message => !matched.has(message.id)) };
}

// Query snapshots are immutable. A new transcript (including a corrected result) gets its own entry.
const parsed = new WeakMap<TranscriptItem[], Block[]>();
export function runTranscriptBlocks(transcript: TranscriptItem[]) {
  const cached = parsed.get(transcript);
  if (cached) return cached;
  const timeline: (Timeline & { messageId?: string })[] = [];
  const calls = new Map<string, ToolStep>();
  const callsByTool = new Map<string, ToolStep[]>();
  for (const part of transcript) {
    const last = timeline.at(-1);
    if (part.kind === 'user') { timeline.push({ kind: 'user', item: part }); continue; }
    const messageId = part.kind === 'result' ? undefined : part.messageId || undefined;
    if (part.kind === 'text') {
      const kind = part.thinking ? 'thinking' : 'text';
      if (last?.kind === kind && last.messageId === messageId && (messageId || !!last.partial === !!part.partial)) {
        last.text += part.text;
        if (part.partial) last.partial = true;
      } else timeline.push({ kind, text: part.text, messageId, ...(part.partial ? { partial: true } : {}) });
      continue;
    }
    const exact = part.callId ? calls.get(part.callId) : undefined;
    if (part.kind === 'tool' && exact) { exact.call = part; continue; }
    if (part.kind === 'result') {
      const existing = exact ?? (part.tool ? callsByTool.get(part.tool)?.find(step =>
        !step.result && (!part.callId || !step.call?.callId),
      ) : undefined);
      if (existing) { existing.result = part; continue; }
    }
    const step: ToolStep = part.kind === 'tool' ? { call: part } : { result: part };
    if (part.callId) calls.set(part.callId, step);
    if (part.kind === 'tool') {
      if (part.tool) {
        const queue = callsByTool.get(part.tool) ?? [];
        queue.push(step);
        callsByTool.set(part.tool, queue);
      }
    }
    if (last?.kind === 'tools' && last.messageId === messageId) last.steps.push(step);
    else timeline.push({ kind: 'tools', steps: [step], messageId });
  }

  const batches = new Set(transcript.flatMap(part => (part.kind === 'tool' || part.kind === 'result') && part.subagent?.batchId ? [part.subagent.batchId] : []));
  const blocks: Block[] = [];
  const projections = new Map<string, { group: Group; index: number }>();
  for (const block of timeline) {
    if (block.kind !== 'tools') { blocks.push(block); continue; }
    const { messageId } = block;
    for (const step of block.steps) {
      const last = blocks.at(-1);
      const item = step.result?.subagent ?? step.call?.subagent;
      if (!item) {
        if (step.call?.callId && batches.has(step.call.callId)) continue;
        if (last?.kind === 'tools' && last.messageId === messageId) last.steps.push(step);
        else blocks.push({ kind: 'tools', steps: [step], messageId });
        continue;
      }
      const key = JSON.stringify([item.batchId, item.id]);
      const previous = projections.get(key);
      if (previous) { previous.group.items[previous.index] = item; continue; }
      const group = last?.kind === 'subagents' && last.batchId === item.batchId &&
        (item.batchId || last.messageId === messageId) ? last : undefined;
      if (group) {
        projections.set(key, { group, index: group.items.length });
        group.items.push(item);
      } else {
        const next = { kind: 'subagents' as const, batchId: item.batchId, items: [item], messageId };
        projections.set(key, { group: next, index: 0 });
        blocks.push(next);
      }
    }
  }

  const outputs = new Map<string, { text: string; footer: Block; partial: boolean }>();
  for (const block of blocks) {
    if (!block.messageId) continue;
    const previous = outputs.get(block.messageId);
    const partial = (block.kind === 'text' || block.kind === 'thinking') && block.partial === true;
    outputs.set(block.messageId, {
      text: (previous?.text ?? '') + (block.kind === 'text' ? block.text : ''),
      footer: block,
      partial: partial || previous?.partial === true,
    });
  }
  for (const [id, { text, footer, partial }] of outputs) if (!partial) footer.output = { id, text };
  const grouped: Block[] = [];
  for (const block of blocks) {
    const previous = grouped.at(-1);
    if (block.kind === 'tools' && previous?.kind === 'tools' && !previous.output?.text && !block.output?.text) {
      previous.steps.push(...block.steps);
    } else grouped.push(block);
  }
  if (transcript.length) parsed.set(transcript, grouped);
  return grouped;
}

// Incremental output includes earlier paragraphs already placed before tool calls.
export function liveTextTail(run: Run, blocks: Block[]) {
  const reply = run.liveReply ?? '';
  if (!reply || blocks.some(block => block.kind === 'text' && block.partial)) return '';
  const body = blocks.flatMap(block => block.kind === 'text' ? [block.text] : []).join('\n\n');
  if (!body || run.outputSequence === undefined) return reply;
  if (body.startsWith(reply)) return '';
  return reply.startsWith(body) ? reply.slice(body.length).replace(/^\n\n/, '') : reply;
}
