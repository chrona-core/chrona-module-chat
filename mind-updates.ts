export type MindUpdate = { id: string; revision: number; status: string; goal: string; waitReason?: string; nextStep?: string; artifactRefs: string[]; updatedAt: string };
type Source = { epoch: string; scopeRevision: number };
type CallUpdates = (target: { moduleId: string; tool: string }, args: Record<string, unknown>, options: { timeoutMs: number }) => Promise<unknown>;
const mindToolTimeoutMs = 1500;
const mindReadTimeoutMs = 2000;
const mindRetryDelayMs = 5000;

/** Share in-flight reads and back off on failures within the same conversation and consent scope. */
export function createMindUpdatesReader(call: CallUpdates) {
  const reads = new Map<string, Promise<MindUpdate[]>>();
  return async (moduleId: string | undefined, conversationId: string, source: Source) => {
    if (!moduleId) return [];
    const key = JSON.stringify([moduleId, conversationId, source.epoch, source.scopeRevision]);
    const pending = reads.get(key);
    if (pending) return pending;
    const result = fetchMindUpdates(call, moduleId, conversationId, source).then(items => {
      if (items) reads.delete(key);
      else setTimeout(() => reads.delete(key), mindRetryDelayMs).unref();
      return items ?? [];
    });
    reads.set(key, result);
    return result;
  };
}

async function fetchMindUpdates(call: CallUpdates, moduleId: string, conversationId: string, source: Source): Promise<MindUpdate[] | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let phase = 'call';
  try {
    const reply = await Promise.race([call({ moduleId, tool: 'updates' }, { conversationId, ...source }, { timeoutMs: mindToolTimeoutMs }),
      new Promise<never>((_, reject) => { timer = setTimeout(() => { phase = 'timeout'; reject(Error('Mind updates exceeded the Chat read deadline')); }, mindReadTimeoutMs); })]);
    phase = 'envelope';
    if (!reply || typeof reply !== 'object' || !('json' in reply) || typeof reply.json !== 'string' || Buffer.byteLength(reply.json) > 32768) throw Error('Invalid Mind updates envelope');
    phase = 'parse';
    const value = JSON.parse(reply.json);
    phase = 'items';
    if (!Array.isArray(value.items) || value.items.length > 8 || value.items.some((item: MindUpdate) => !item || typeof item.id !== 'string' || !Number.isSafeInteger(item.revision) || item.revision < 0 || typeof item.goal !== 'string' || typeof item.status !== 'string' || (item.waitReason !== undefined && typeof item.waitReason !== 'string') || (item.nextStep !== undefined && typeof item.nextStep !== 'string') || !Array.isArray(item.artifactRefs) || item.artifactRefs.some(ref => typeof ref !== 'string'))) throw Error('Invalid Mind updates');
    return value.items;
  } catch (error) {
    const detail = phase === 'parse' ? 'Invalid Mind updates JSON' : error instanceof Error ? error.message : String(error);
    console.error(JSON.stringify({ component: 'chat', event: 'mind_updates_unavailable', moduleId, conversationId, phase,
      code: (error as { code?: string } | null)?.code, error: detail }));
  } finally { if (timer !== undefined) clearTimeout(timer); }
}
