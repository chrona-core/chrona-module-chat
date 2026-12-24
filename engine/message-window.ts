import { createHash } from 'node:crypto';
import { providerTelemetry } from '../controller/provider-telemetry';
import type { ChatMessage, Conversation, Run } from '../view-types';

export type WindowRequest = { sinceGeneration?: number; beforeSeq?: number; afterSeq?: number; limit?: number; known?: string; detailSeq?: number; offset?: number };
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
function reject(message: string): never { throw Object.assign(new Error(message), { code: 'invalid' }); }

// Count UTF-16 offsets, but never split a surrogate pair across adjacent pages.
export function detail(c: Conversation, seq: number, offset = 0) {
  const message = c.messages[seq - 1];
  if (!message || !Number.isSafeInteger(offset) || offset < 0) reject('消息位置无效');
  return sliceBody(messageBody(message), offset);
}

export function messageBody(message: ChatMessage) {
  const parts = [message.text];
  for (const item of message.run?.transcript ?? []) {
    if (item.kind === 'tool') parts.push(item.tool ?? '', item.output ?? '');
    else if (item.kind !== 'user') parts.push(item.text ?? '');
  }
  return parts.filter(Boolean).join('\n');
}

export function sliceBody(body: string, offset: number) {
  if (offset > body.length) reject('正文位置无效');
  let end = Math.min(body.length, offset + 32768);
  if (end < body.length && /[\uD800-\uDBFF]/.test(body[end - 1])) end--;
  return { text: body.slice(offset, end), next: end < body.length ? end : null };
}

export function projectRun(run: Run): Run {
  const { status, providerId, hash, revision, contextId, key, runId, ended, stopRequested, stopConfirmed, observedStatus,
    executionError, error, gaps, transcript, interactions, liveReply, outputSequence, settings } = run;
  return { status, providerId, hash, revision, contextId, key, runId, compactions: run.compactions, ended, stopRequested, stopConfirmed, observedStatus,
    executionError, error, gaps, transcript, interactions, liveReply, outputSequence,
    settings: settings && { model: settings.model, thinking: settings.thinking },
    events: run.events?.filter(event => event.kind === 'usage').slice(-2) };
}

export function activePreview(run: Run) {
  const active = projectRun(run);
  if (active && bytes(active) > 512 * 1024) {
    active.transcript = active.transcript?.slice(-32).map(item => {
      if (item.kind === 'tool') return { ...item, args: item.args?.slice(0, 1024), output: item.output?.slice(-2048) };
      if (item.kind === 'result') return { ...item, text: item.text?.slice(-2048), batchDetails: undefined };
      return item.kind === 'text' ? { ...item, text: item.text.slice(-4096) } : item;
    });
    if ((active.liveReply?.length ?? 0) > 65536) { active.liveReply = active.liveReply!.slice(-65536); active.outputSequence = undefined; }
  }
  return active;
}

export function projectMessage(message: ChatMessage, seq: number): ChatMessage {
  const run = message.run && projectRun(message.run);
  const row = { ...message, seq, run };
  if (bytes(row) <= 96 * 1024) return row;
  const reply = run?.transcript?.findLast(item => item.kind === 'text' && !item.thinking);
  const text = message.text || (reply?.kind === 'text' ? reply.text : '') || run?.liveReply || '';
  return { ...row, text: text.slice(0, 4096), abbreviated: true,
    run: run && { ...run, transcript: undefined, liveReply: undefined, gaps: undefined } };
}

export function bounds(args: WindowRequest, total: number) {
  const { beforeSeq, afterSeq, limit = 50 } = args;
  if (beforeSeq !== undefined && afterSeq !== undefined || !Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
    beforeSeq !== undefined && (!Number.isSafeInteger(beforeSeq) || beforeSeq < 1 || beforeSeq > total + 1) ||
    afterSeq !== undefined && (!Number.isSafeInteger(afterSeq) || afterSeq < 0 || afterSeq > total)) reject('消息分页位置无效');
  const forward = afterSeq !== undefined;
  if ((args.known?.length ?? 0) > 8192) reject('消息版本列表过长');
  return { forward, limit, start: afterSeq !== undefined ? afterSeq + 1 : (beforeSeq ?? total + 1) - 1 };
}

export type StoredPage = { total: number; versions: string[] };
export function windowView(c: Conversation, args: WindowRequest = {}, decorate: (run: Run) => Run = run => run, page?: StoredPage): Conversation {
  const total = page?.total ?? c.messages.length;
  const { forward, limit, start } = bounds(args, total);
  const known = new Set(c.reset ? [] : args.known?.split(','));
  let seq = start;
  let first = forward ? seq : seq + 1;
  const messages: ChatMessage[] = [], versions: string[] = [];
  let size = 0;
  while (seq >= 1 && seq <= total && versions.length < limit) {
    const index = page ? versions.length : seq - 1;
    const message = c.messages[index];
    if (!message) break;
    const run = message.run && decorate(message.run);
    const row = page && run === message.run ? message : projectMessage({ ...message, run }, seq);
    const json = JSON.stringify(row);
    size += Buffer.byteLength(json);
    if (size > 1024 * 1024 && versions.length) break;
    const version = page && run === message.run ? page.versions[index] : `${seq}:${createHash('sha256').update(json).digest('base64url')}`;
    if (!known.has(version)) messages.push(row);
    versions.push(version);
    if (!forward) first = seq;
    seq += forward ? 1 : -1;
  }
  if (!forward) { messages.reverse(); versions.reverse(); }
  const active = c.active && activePreview(decorate(c.active));
  const operations = c.operations.map(({ key, kind, status, stage, notAccepted, error, recoveryNotice, input }) => ({ key, kind, status, stage, notAccepted, error, recoveryNotice,
    input: ['prepared', 'unknown', 'unconfirmed'].includes(status) ? input : undefined }));
  return { ...c, usageSummary: c.usageSummary ?? providerTelemetry(c), messages, window: { first, total, versions }, active, operations,
    context: c.context && { providerId: c.context.providerId, contextId: c.context.contextId, compactedThrough: c.context.compactedThrough } };
}

export function boundedJson(value: unknown) {
  const json = JSON.stringify(value);
  // SDK wraps this JSON string again. Reserve space for both envelopes.
  if (json && (json.length > 24 * 1024 * 1024 || bytes(json) > 24 * 1024 * 1024)) reject('响应过大，请缩小读取范围');
  return json;
}
