import { RunReconciler, type TranscriptRecord } from './reconciler';
import { digest, now, pending, stable, type ChannelImage, type ConversationOrigin } from './store';

export class Store extends RunReconciler {
  hookScope(turn: { conversationId: string; messageId: string; channelModuleId?: string; admission?: string }, mindModuleId?: string) {
    // The kernel can request scope as soon as the prepared send is dispatched.
    const operation = this.db.query<{ source: string | null; origin: string | null }, [string, string]>(`
      SELECT json_extract(op.value,'$.args.turnSource') AS source, json_extract(c.value,'$.origin.moduleId') AS origin
      FROM conversations c, json_each(c.value,'$.operations') op
      WHERE c.id=? AND json_extract(op.value,'$.key')=? AND json_extract(op.value,'$.kind')='send' LIMIT 1`
    ).get(turn.conversationId, turn.messageId);
    if (!operation?.source) return {};
    const source = JSON.parse(operation.source);
    if (source.channelModuleId !== turn.channelModuleId || source.admission !== turn.admission) return {};
    const channelModuleId = turn.channelModuleId === operation.origin ? turn.channelModuleId : undefined;
    const contextModuleId = turn.admission && turn.admission === this.observations.admission(turn.conversationId) ? mindModuleId : undefined;
    const channel = channelModuleId ? { channelModuleId } : {};
    if (!contextModuleId) return channel;
    const scope = this.observations.scopeTool();
    return { ...channel, contextModuleId, epoch: scope.epoch, scopeRevision: scope.revision };
  }
  channelQuote(runId: string, moduleId: string, quoteRef: string) {
    return this.db.query<{ conversationId: string; requestId: string }, [string, string, string]>(`
      SELECT c.id AS conversationId, json_extract(op.value,'$.input.requestId') AS requestId
      FROM conversations c, json_each(c.value,'$.operations') op
      WHERE json_extract(c.value,'$.active.runId')=? AND json_extract(c.value,'$.origin.moduleId')=?
        AND NOT COALESCE(json_extract(c.value,'$.active.ended'),0)
        AND json_extract(op.value,'$.kind')='send' AND json_extract(op.value,'$.key')=json_extract(c.value,'$.active.key')
        AND json_extract(op.value,'$.input.quoteRef')=?`).get(runId, moduleId, quoteRef);
  }
  channelConversation(id: string, moduleId: string) {
    const row = this.db.query<{value: string}, [string]>('SELECT value FROM conversations WHERE id=?').get(id);
    const c = row && JSON.parse(row.value);
    return c?.origin?.moduleId === moduleId ? c : null;
  }
  recordChannelNotice(id: string, moduleId: string, externalId: string, text: string, userReply = false, pursuitId?: string) {
    const c = this.channelConversation(id, moduleId);
    if (!c) return null;
    const messageId = `notice:${digest(stable([moduleId, id, externalId, userReply]))}`;
    const prior = c.messages.find((message: any) => message.id === messageId);
    if (prior && (prior.text !== text || prior.pursuitId !== pursuitId)) throw Error('投递回执对应的通知内容已不同');
    const at = prior?.at ?? now();
    if (!prior) {
      c.messages.push({ id: messageId, role: userReply ? 'user' : 'assistant', channelNotice: true, text, at, ...(pursuitId ? { pursuitId } : {}) });
      this.save(c);
    }
    return { id: messageId, at };
  }
  async channelMessage(id: string, origin: ConversationOrigin, requestId: string, text: string, images: ChannelImage[], quote?: string, quoteRef?: string) {
    const c = this.channelConversation(id, origin.moduleId);
    if (!c) return null;
    const key = `channel:${digest(stable([origin.moduleId, id, requestId]))}`;
    const input = { text, quote, ...(quoteRef ? { quoteRef, requestId } : {}), images: images.map(({name, mime, base64}) => ({ name, mime, digest: digest(base64) })) };
    const current = await this.reconcile(id, false);
    const kind = current.operations.find((op: any) => op.key === key)?.kind ??
      (current.active?.runActive && text.trim() && !images.length && !quote && !quoteRef ? 'message' : 'send');
    const result = await this.operate(id, key, kind, input, kind === 'send' ? images : undefined);
    return this.channelResult(result, key);
  }
  async channelStatus(id: string, moduleId: string, requestId: string) {
    const c = this.channelConversation(id, moduleId);
    if (!c) return null;
    const key = `channel:${digest(stable([moduleId, id, requestId]))}`;
    const op = c.operations.find((row: any) => row.key === key);
    if (!op) return { found: false };
    if (pending(op) && op.kind === 'send' && c.active?.key === key && !c.active.runId) await this.recoverChannelSend(c, op);
    return this.channelResult(await this.reconcile(id, false), key);
  }
  private channelResult(c: any, key: string) {
    const op = c.operations.find((row: any) => row.key === key);
    if (!op) return { found: false };
    const runId = op.output?.runId ?? op.args?.runId ?? null;
    const settled = runId && c.messages.find((row: any) => row.role === 'assistant' && row.run?.runId === runId);
    const message = op.kind === 'send' ? settled : null;
    const run = settled?.run ?? (runId && c.active?.runId === runId ? c.active : null);
    const answer = message && (message.text || message.run.transcript?.filter((part: TranscriptRecord) => part.kind === 'text' && part.thinking !== true).map((part: TranscriptRecord) => part.text).join('\n'));
    const error = op.recoveryNotice || (op.status === 'rejected' ? op.error : undefined) || run?.executionError;
    return { found: true, commandState: op.status, execution: runId ? { runId, state: run?.observedStatus ?? run?.status ?? null,
      active: run?.runActive ?? null, terminalConfirmed: !!settled, streamPending: !settled } : null,
      supplemental: op.kind === 'message', replyGenerated: !!answer && !error,
      reply: message ? { id: `reply:${runId}`, text: error ? `${error}${answer ? `\n\n${answer}` : ''}` : answer || '处理已结束，没有新的文字回复。' }
        : op.status === 'rejected' ? { id: `reply:${key.slice(8)}`, text: error || '消息未受理，请重试。' } : null };
  }
}
