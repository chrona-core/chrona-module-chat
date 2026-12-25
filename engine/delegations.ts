import { posix, win32 } from 'node:path';
import { browseDirectories } from '../projects';
import { targetKey } from '../tool-selection';
import type { Call } from './store';
import { toolArgsSummary } from '../tool-arguments';
import type { Conversation, Project, ProviderList, SubagentProjection, SubagentStepSummary, ToolTarget, TranscriptItem } from '../view-types';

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
export type DelegatedConversation = Conversation & { delegation: Delegation };
export type ChildPreview = {
  id: string; delegation: Delegation; activeKey: string | null;
  projection: Extract<SubagentProjection, { execution: 'chrona' }>;
};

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

export function delegationProject(request: DelegationInput, projects: Project[], parentProjectId?: string | null) {
  const authorized = projects.filter(item => item.allowDelegation && !item.archived &&
    (!request.nodeId || item.binding.hostId === request.nodeId));
  const project = request.projectId ? authorized.find(item => item.id === request.projectId) :
    authorized.find(item => item.id === parentProjectId) ?? (request.nodeId && authorized.length === 1 ? authorized[0] : undefined);
  if (!project) throw delegationError('forbidden', '请选择用户允许委派的项目');
  return project;
}

export async function delegationDirectory(call: Call, selected: ProviderList['items'][number], platform: string, root: string, path: string) {
  const paths = platform === 'win32' ? win32 : posix;
  if (!paths.isAbsolute(path)) throw delegationError('invalid', '委派需要绝对目录');
  const listing = await browseDirectories(call, selected, path);
  const delta = paths.relative(root, listing.currentPath);
  if (delta === '..' || delta.startsWith(`..${paths.sep}`) || paths.isAbsolute(delta)) {
    throw delegationError('forbidden', '委派目录必须位于获准项目内');
  }
  return listing;
}

export async function delegationTools(call: Call, selectedTools: ToolTarget[], tools: string[], depth: number, moduleId: string) {
  const requested = new Set(tools.filter(tool => depth < MAX_DELEGATION_DEPTH || tool !== 'chat.delegate' && tool !== `${moduleId}.delegate`));
  const appTools = selectedTools.filter((tool): tool is Exclude<ToolTarget, string> => typeof tool !== 'string' && !tool.moduleId.startsWith('system:'));
  const unresolved = new Set<string>();
  for (const tool of requested) {
    if (selectedTools.some(target => targetKey(target) === tool)) continue;
    const [name, method] = tool.split('.') as [string, string];
    if (/^[a-z][a-z0-9-]{1,40}$/.test(name) && appTools.some(target => target.tool === method)) unresolved.add(name);
  }
  for (const name of unresolved) {
    const { items } = await call('modules.list', { name, limit: 1 });
    const identity = items.find((item: { name: string }) => item.name === name);
    if (identity) for (const target of appTools.filter(tool => tool.moduleId === identity.id)) {
      if (requested.has(`${name}.${target.tool}`)) requested.add(targetKey(target));
    }
  }
  // Only translate selectors present in the submitted settings. The kernel checks the actual bound tools and their policy.
  return selectedTools.filter(target => requested.has(targetKey(target)) &&
    !(depth >= MAX_DELEGATION_DEPTH && (target === 'chat.delegate' || typeof target !== 'string' && target.moduleId === moduleId && target.tool === 'delegate')));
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

export function childStatus(c: ChildPreview, liveReply?: string | null) {
  return liveReply && c.activeKey === c.delegation.requestKey
    ? { ...c.projection, summary: clip(liveReply, 2000) } : c.projection;
}

export function projectDelegation(c: DelegatedConversation): ChildPreview['projection'] {
  const d = c.delegation;
  const operation = c.operations.find(op => op.key === d.requestKey);
  const active = c.active;
  const archived = c.messages.find(message => message.role === 'assistant' && message.run?.key === d.requestKey);
  const run = active?.key === d.requestKey ? active : archived?.run;
  const pending = run && !run.ended && !run.stopRequested ? run.interactions?.find(item => item.status === 'pending') : undefined;
  const error = run?.executionError || (operation?.status === 'rejected' ? operation.error : undefined);
  const cancelled = run?.stopConfirmed === true || ['stopped', 'cancelled'].includes(run?.observedStatus ?? '') ||
    !!d.stopReason && !run && operation?.status === 'rejected';
  const status = cancelled ? 'cancelled' : pending ? 'waiting' : error ? 'failed' :
    run?.ended && !run.stopRequested || archived ? 'completed' : run?.runId && (run.observedStatus ?? run.status) !== 'queued' ? 'running' : 'queued';
  const transcript = (run?.transcript ?? []).filter((item): item is Parameters<typeof step>[0] =>
    item.kind !== 'user' && !(item.kind === 'text' && item.thinking));
  let summary = active === run ? run?.liveReply : undefined;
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

export function attachDelegations(transcript: TranscriptItem[], children: ChildPreview[], liveReply: (id: string) => string | null | undefined, appendUnmatched = true) {
  const items = transcript.map<TranscriptItem>(item => {
    if (item.kind !== 'tool' && item.kind !== 'result' || item.subagent?.execution !== 'chrona') return item;
    const { subagent: _, ...rest } = item;
    return rest;
  });
  for (const child of children) {
    const d = child.delegation;
    const subagent = childStatus(child, liveReply(child.id));
    const index = items.findIndex(item => (item.kind === 'tool' || item.kind === 'result') && item.callId &&
      (item.callId === d.parentCallId || item.callId === d.parentCallKey) && ['delegate', 'chat.delegate', 'm_chat_delegate'].includes(item.tool ?? ''));
    const item = items[index];
    if (item?.kind === 'tool' || item?.kind === 'result') items[index] = { ...item, subagent };
    else if (appendUnmatched) items.push({ kind: 'tool', tool: 'chat.delegate', callId: child.id, subagent });
  }
  return items;
}
