import { createHash } from 'node:crypto';
import { needsAttention, type Conversation, type ConversationSummary } from '../view-types';

type Message = Conversation['messages'][number];
type StoredConversation = Conversation & { readReplyId?: string | null };
type SearchRow = { contains?: (query: string) => boolean; summary: ConversationSummary; conversation: StoredConversation; completedAt: string | null };

export function assistantText(message: Message): string[] {
  const blocks: string[] = [];
  let previous: (NonNullable<NonNullable<Message['run']>['transcript']>)[number] | undefined;
  for (const part of message.run?.transcript ?? []) {
    if (part.kind === 'text' && !part.partial && !part.thinking) {
      if (previous?.kind === 'text' && !previous.partial && !previous.thinking && (part.messageId || '') === (previous.messageId || '')) {
        blocks[blocks.length - 1] += part.text;
      } else blocks.push(part.text);
    }
    previous = part;
  }
  return blocks.length ? blocks : [message.text];
}

export function hasCompletedReply(message: Message) {
  return message.role === 'assistant' && !message.channelNotice && assistantText(message).some(text => text?.trim());
}

export function latestCompletedReply(conversation: Pick<Conversation, 'messages'>) {
  for (let index = conversation.messages.length - 1; index >= 0; index--) {
    const message = conversation.messages[index]!;
    if (hasCompletedReply(message)) return message;
  }
  return undefined;
}

export function replyReadState(conversation: StoredConversation) {
  const latest = latestCompletedReply(conversation);
  return {
    latestCompletedReply: latest ? { id: latest.id, at: latest.at ?? null } : null,
    unread: !!latest && conversation.readReplyId !== undefined && conversation.readReplyId !== latest.id,
  };
}

const statuses = ['running', 'waiting', 'error', 'idle'] as const;
const sortFields = ['updatedAt', 'lastCompletedReplyAt'] as const;
const directions = ['asc', 'desc'] as const;
const fields = new Set(['query', 'statuses', 'attention', 'unread', 'archived', 'projectId', 'providerId', 'updatedFrom', 'updatedTo',
  'completedFrom', 'completedTo', 'sortBy', 'direction', 'limit', 'cursor']);

function invalid(field: string): never {
  throw Object.assign(new Error(`无效的会话查询参数：${field}`), { code: 'invalid' });
}

function text(args: Record<string, unknown>, field: string, max: number) {
  if (!(field in args)) return;
  const value = args[field];
  if (typeof value !== 'string' || !value.trim() || value.length > max) invalid(field);
  return value;
}

function flag(args: Record<string, unknown>, field: string) {
  if (!(field in args)) return;
  const value = args[field];
  if (typeof value !== 'boolean') invalid(field);
  return value;
}

function option<T extends string>(args: Record<string, unknown>, field: string, options: readonly T[], fallback: T): T {
  if (!(field in args)) return fallback;
  const value = args[field] as T;
  if (!options.includes(value)) invalid(field);
  return value;
}

function timestamp(args: Record<string, unknown>, field: string) {
  const value = text(args, field, 29);
  if (value === undefined) return;
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,3}))?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(value);
  if (!match) invalid(field);
  const local = `${match[1]}.${(match[2] ?? '').padEnd(3, '0')}Z`;
  const wallTime = Date.parse(local);
  if (!Number.isFinite(wallTime) || new Date(wallTime).toISOString() !== local) invalid(field);
  return Date.parse(value);
}

type Position = [time: number | null, id: string];
function comparePosition(a: Position, b: Position, direction: 'asc' | 'desc') {
  if (a[0] !== b[0]) {
    if (a[0] === null) return 1;
    if (b[0] === null) return -1;
    return direction === 'asc' ? a[0] - b[0] : b[0] - a[0];
  }
  return a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0;
}

function cursorPosition(cursor: string, signature: string): Position {
  if (!/^[A-Za-z0-9_-]+$/.test(cursor)) invalid('cursor');
  let decoded: unknown;
  try { decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')); }
  catch { invalid('cursor'); }
  if (!Array.isArray(decoded) || decoded.length !== 3 || decoded[0] !== signature ||
    !(decoded[1] === null || Number.isSafeInteger(decoded[1]) && Math.abs(decoded[1]) <= 8.64e15) ||
    typeof decoded[2] !== 'string' || !decoded[2] || decoded[2].length > 128) invalid('cursor');
  return [decoded[1], decoded[2]];
}

function parseTimestamp(value?: string | null) {
  const milliseconds = value ? Date.parse(value) : NaN;
  return Number.isFinite(milliseconds) ? milliseconds : null;
}

function inRange(value: number | null, from?: number, to?: number) {
  if (from === undefined && to === undefined) return true;
  return value !== null && (from === undefined || value >= from) && (to === undefined || value <= to);
}

function matchesQuery({ conversation, summary, contains }: SearchRow, query: string) {
  const matches = (value?: string) => value?.toLowerCase().includes(query);
  return matches(summary.title) || (contains ? contains(query) : conversation.messages.some(message =>
    message.role === 'user' ? matches(message.text) : message.role === 'assistant' && assistantText(message).some(matches)));
}

export function searchConversations(args: Record<string, unknown>, rows: Iterable<SearchRow>) {
  for (const field of Object.keys(args)) if (!fields.has(field)) invalid(field);
  const query = text(args, 'query', 300)?.trim().toLowerCase();
  const selected = args.statuses;
  if ('statuses' in args && (!Array.isArray(selected) || !selected.length || selected.length > statuses.length ||
    selected.some(status => !statuses.includes(status)) || new Set(selected).size !== selected.length)) invalid('statuses');
  const runStates = selected ? statuses.filter(status => (selected as string[]).includes(status)) : undefined;
  const attention = flag(args, 'attention');
  const unread = flag(args, 'unread');
  const archived = flag(args, 'archived');
  const projectId = text(args, 'projectId', 128);
  const providerId = text(args, 'providerId', 128);
  const updatedFrom = timestamp(args, 'updatedFrom');
  const updatedTo = timestamp(args, 'updatedTo');
  const completedFrom = timestamp(args, 'completedFrom');
  const completedTo = timestamp(args, 'completedTo');
  if (updatedFrom !== undefined && updatedTo !== undefined && updatedFrom > updatedTo) invalid('updatedFrom / updatedTo');
  if (completedFrom !== undefined && completedTo !== undefined && completedFrom > completedTo) invalid('completedFrom / completedTo');
  const sortBy = option(args, 'sortBy', sortFields, 'updatedAt');
  const direction = option(args, 'direction', directions, 'desc');
  const limit = 'limit' in args ? args.limit : 25;
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 100) invalid('limit');
  const signature = createHash('sha256').update(JSON.stringify([query, runStates, unread, archived, projectId, providerId,
    updatedFrom, updatedTo, completedFrom, completedTo, sortBy, direction, ...(attention === undefined ? [] : [attention])])).digest('base64url');
  const cursor = text(args, 'cursor', 400);
  const after = cursor ? cursorPosition(cursor, signature) : undefined;
  const matches: { item: ConversationSummary & { lastCompletedReplyAt: string | null }; position: Position }[] = [];
  for (const row of rows) {
    const { conversation, summary, completedAt } = row;
    if (attention !== undefined && needsAttention(summary) !== attention) continue;
    if (runStates && !runStates.includes(summary.runState ?? 'idle') || unread !== undefined && !!summary.unread !== unread ||
      archived !== undefined && !!summary.archived !== archived || projectId !== undefined && conversation.workspace?.projectId !== projectId ||
      providerId !== undefined && conversation.settings?.providerId !== providerId) continue;
    const updated = parseTimestamp(summary.updatedAt);
    const completed = parseTimestamp(completedAt);
    if (!inRange(updated, updatedFrom, updatedTo) || !inRange(completed, completedFrom, completedTo)) continue;
    const position: Position = [sortBy === 'updatedAt' ? updated : completed, summary.id];
    if (after && comparePosition(position, after, direction) <= 0 || query && !matchesQuery(row, query)) continue;
    matches.push({ item: { ...summary, unread: !!summary.unread, lastCompletedReplyAt: completedAt }, position });
  }
  matches.sort((a, b) => comparePosition(a.position, b.position, direction));
  const page = matches.slice(0, limit);
  return { items: page.map(row => row.item), nextCursor: matches.length > limit
    ? Buffer.from(JSON.stringify([signature, ...page.at(-1)!.position])).toString('base64url') : null };
}
