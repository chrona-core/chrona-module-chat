import { toolArgsSummary } from '../tool-arguments';
import type { Conversation, Run, SubagentProjection, SubagentStepSummary, TranscriptItem } from '../view-types';

export const MAX_DELEGATION_DEPTH = 1;
export const MAX_CHILDREN_PER_RUN = 6;
export const MAX_ACTIVE_CHILDREN = 4;
export const DELEGATION_REQUEST_PREFIX = 'delegate:';

export type DelegationInput = {
  prompt: string;
  role: string;
  batchId?: string;
  providerId?: string;
  projectId?: string;
  directory?: string;
  nodeId?: string;
  model?: string;
  tools?: string[];
  timeoutSeconds?: number;
  wait?: boolean;
};
export type Delegation = {
  parentConversationId: string;
  parentRunId: string;
  parentCallId: string;
  parentCallKey?: string;
  requestKey: string;
  batchId?: string;
  depth: number;
  role: string;
  providerId: string;
  model?: string;
  deadlineAt: string;
  stopReason?: 'parent' | 'timeout' | 'requested';
};
export type DelegatedConversation = Conversation & { delegation: Delegation;
  childPreview?: Extract<SubagentProjection, { execution: 'chrona' }> };

export function delegationError(code: string, message: string) {
  return Object.assign(new Error(message), { code });
}

export function delegationInput(input: DelegationInput): Omit<DelegationInput, 'wait'> & { timeoutSeconds: number; tools: string[] } {
  if (Object.keys(input).some(key => !['prompt', 'role', 'batchId', 'providerId', 'projectId', 'directory', 'nodeId', 'model', 'tools', 'timeoutSeconds', 'wait'].includes(key))) {
    throw delegationError('invalid', '委派只接受任务和子代理配置');
  }
  const { prompt, role, batchId, providerId, projectId, directory, nodeId, model, tools = [], timeoutSeconds = 300, wait } = input;
  for (const [value, limit] of [[projectId, 128], [directory, 8192], [nodeId, 128]] as const) {
    if (value !== undefined && (typeof value !== 'string' || !value.trim() || value.length > limit || value.includes('\0'))) {
      throw delegationError('invalid', '委派项目、节点或目录无效');
    }
  }
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 200_000 || typeof role !== 'string' || !role.trim() || role.length > 120 ||
    batchId !== undefined && (typeof batchId !== 'string' || !batchId.trim() || batchId.length > 128) ||
    providerId !== undefined && (typeof providerId !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(providerId)) ||
    model !== undefined && (typeof model !== 'string' || !model.trim() || model.length > 500) ||
    !Array.isArray(tools) || tools.length > 200 || tools.some(tool => typeof tool !== 'string' || !/^[\w-]+\.[\w-]+$/.test(tool) || tool.length > 200) ||
    !Number.isInteger(timeoutSeconds) || timeoutSeconds < 300 || timeoutSeconds > 1800 || wait !== undefined && typeof wait !== 'boolean') {
    throw delegationError('invalid', '委派配置无效，执行时限须为 300 至 1800 秒');
  }
  return { prompt, role: role.trim(), batchId, providerId, projectId, directory, nodeId, model, tools: [...new Set(tools)], timeoutSeconds };
}

function clip(value: string, length: number) {
  const text = value.slice(0, length);
  return value.length > length && /[\uD800-\uDBFF]$/u.test(text) && /[\uDC00-\uDFFF]/u.test(value[length]!) ? text.slice(0, -1) : text;
}

function step(item: Extract<TranscriptItem, { kind: SubagentStepSummary['kind'] }>): SubagentStepSummary {
  if (item.kind === 'text') return { kind: 'text', text: clip(item.text, 640) };
  const identity = { ...(item.tool ? { tool: clip(item.tool, 200) } : {}), ...(item.callId ? { callId: clip(item.callId, 128) } : {}) };
  if (item.kind === 'tool') {
    const argsSummary = toolArgsSummary(item.args);
    return { kind: 'tool', ...identity, ...(argsSummary ? { argsSummary: clip(argsSummary, 240) } : {}) };
  }
  return { kind: 'result', ...identity, ...(item.text ? { text: clip(item.text, 640) } : {}), ...(item.error ? { error: true } : {}) };
}

export function projectDelegation(c: DelegatedConversation, liveReply?: string | null): Extract<SubagentProjection, { execution: 'chrona' }> {
  if (c.childPreview) return liveReply && c.active?.key === c.delegation.requestKey
    ? { ...c.childPreview, summary: clip(liveReply, 2000) } : c.childPreview;
  const d = c.delegation;
  const operation = c.operations.find(op => op.key === d.requestKey);
  const active = c.active as (Run & { key?: string }) | null;
  const archived = c.messages.find(message => message.role === 'assistant' && message.run &&
    (message.run as Run & { key?: string }).key === d.requestKey);
  const run = (active?.key === d.requestKey ? active : archived?.run) as (Run & { status?: string }) | undefined;
  const pending = run && !run.ended && !run.stopRequested ? run.interactions?.find(item => item.status === 'pending') : undefined;
  const error = run?.executionError || (operation?.status === 'rejected' ? operation.error : undefined);
  const cancelled = run?.stopConfirmed === true || ['stopped', 'cancelled'].includes(run?.observedStatus ?? '') ||
    !!d.stopReason && !run && operation?.status === 'rejected';
  const status = cancelled ? 'cancelled' : pending ? 'waiting' : error ? 'failed' :
    run?.ended && !run.stopRequested || archived ? 'completed' : run?.runId && (run.observedStatus ?? run.status) !== 'queued' ? 'running' : 'queued';
  const transcript = (run?.transcript ?? []).filter((item): item is Parameters<typeof step>[0] =>
    item.kind !== 'user' && !(item.kind === 'text' && item.thinking));
  let summary = active === run ? liveReply || run?.liveReply : undefined;
  for (let index = transcript.length - 1; !summary && index >= 0; index--) {
    const item = transcript[index]!;
    if (item.kind === 'text' && item.text.trim()) summary = item.text;
  }
  const prompt = c.messages.find(message => message.id === d.requestKey);
  const stopMessage = d.stopReason === 'timeout' && (cancelled || !run?.ended) ? '子代理已达到执行时限' : undefined;
  // Sixteen steps with bounded fields fit the contract's byte budget even when JSON escapes every character.
  return {
    version: 1, execution: 'chrona', id: c.id, conversationId: c.id, title: d.role, runtimeLabel: 'Chrona',
    depth: d.depth, providerId: d.providerId, status, stepCount: transcript.length,
    ...(d.batchId ? { batchId: d.batchId } : {}), ...(d.model ? { model: d.model } : {}),
    ...(run?.runId ? { runId: run.runId, ...(prompt?.at ? { startedAt: prompt.at } : {}) } : {}),
    ...(archived?.at ? { endedAt: archived.at } : {}), ...(prompt?.text ? { prompt: clip(prompt.text, 1000) } : {}),
    ...(summary ? { summary: clip(summary, 2000) } : {}), ...(stopMessage || error ? { error: clip((stopMessage || error)!, 500) } : {}),
    ...(transcript.length ? { steps: transcript.slice(-16).map(step) } : {}),
    ...(pending?.source === 'tool-confirmation' ? { pendingApproval: { id: pending.id, tool: clip(pending.question.title || 'tool', 200),
      ...(pending.question.message ? { summary: clip(pending.question.message, 500) } : {}) } } : {}),
  };
}

export function attachDelegations(transcript: TranscriptItem[], children: DelegatedConversation[], liveReply: (id: string) => string | null | undefined, appendUnmatched = true) {
  const items = transcript.map<TranscriptItem>(item => {
    if (item.kind !== 'tool' && item.kind !== 'result' || item.subagent?.execution !== 'chrona') return item;
    const { subagent: _, ...rest } = item;
    return rest;
  });
  for (const child of children) {
    const d = child.delegation;
    const subagent = projectDelegation(child, liveReply(child.id));
    const index = items.findIndex(item => (item.kind === 'tool' || item.kind === 'result') && item.callId &&
      (item.callId === d.parentCallId || item.callId === d.parentCallKey) && ['delegate', 'chat.delegate', 'm_chat_delegate'].includes(item.tool ?? ''));
    const item = items[index];
    if (item?.kind === 'tool' || item?.kind === 'result') items[index] = { ...item, subagent };
    else if (appendUnmatched) items.push({ kind: 'tool', tool: 'chat.delegate', callId: child.id, subagent });
  }
  return items;
}
