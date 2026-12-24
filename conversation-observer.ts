import { chrona } from 'chrona';
import { AsyncResource } from 'node:async_hooks';
import type { Store } from './engine/channels';
import type { Conversation } from './view-types';

export function observeConversations(store: Store) {
 const live = new Map<string, { runId: string; sequence?: number; eventCount?: number; reply?: string | null; transcript?: NonNullable<Conversation['active']>['transcript'] }>();
 const pendingPublications = new Map<string, boolean>();
 const notify = chrona.dependencies.notify;
 if (notify) store.onTaskNotice = AsyncResource.bind((id, key, title) => {
  void chrona.call({ moduleId: notify, tool: 'send' }, {
   key: 'chat:' + id + ':' + key, level: 'now', title, body: '请打开对话查看最新状态。', session: id,
  }).catch(error => console.error(JSON.stringify({ component: 'chat', event: 'task_notice_failed', id, error: String(error) })));
 });
 const publishConversation = AsyncResource.bind(async (id: string, invalidate = false) => {
  const moduleId = chrona.dependencies.web;
  if (!moduleId) return;
  try {
   await chrona.call({ moduleId, tool: 'publish' }, { topic: 'conversation.updated', payload: { id, list: invalidate }, ...(invalidate ? { invalidate: ['runs', 'today', 'recent-chat'] } : {}) });
  } catch (error) {
   pendingPublications.set(id, (pendingPublications.get(id) ?? false) || invalidate);
   console.error(JSON.stringify({ component: 'chat', event: 'web_publish_failed', id, error: String(error) }));
  }
 });
 const publishOutput = AsyncResource.bind(async (payload: { id: string; runId: string; after: number; sequence: number; from: number; text: string }) => {
  const moduleId = chrona.dependencies.web;
  if (moduleId) await chrona.call({ moduleId, tool: 'publish' }, { topic: 'conversation.output', payload });
 });
 function waiting(state: Conversation['active']) {
  return !!state?.interactions?.some(item => item.status === 'pending');
 }
 function visibleRun(run: Conversation['active'], previous?: ReturnType<typeof live.get>) {
  // Stored headers omit transcript and events. Compare against the last observation of this Run.
  const prior = previous?.runId === run?.runId ? previous : undefined;
  return JSON.stringify(run && [run.runId, prior?.transcript ?? run.transcript, prior?.eventCount ?? run.events?.length,
   run.interactions, run.compactions, run.ended, run.observedStatus, run.stopRequested, run.stopConfirmed, run.executionError, run.error,
   (prior?.sequence ?? run.outputSequence) === undefined ? prior?.reply ?? run.liveReply : undefined]);
 }
 // Observe existing runs independently of the browser and keep partial text in memory.
 let observationTimer: ReturnType<typeof setTimeout>;
 let disconnected = false;
 function scheduleObservation(delay: number) {
  if (disconnected) return;
  observationTimer = setTimeout(observeDetached, delay);
  observationTimer.unref();
 }
 let observing = false, wakeRequested = false;
 async function observe() {
  observing = true;
  let delay = Infinity;
  try {
   await Promise.all([...pendingPublications].map(([id, invalidate]) => {
    pendingPublications.delete(id);
    return publishConversation(id, invalidate);
   }));
   await Promise.all(store.activeRuns().map(async row => {
    try {
     const run = row.active;
     const deadline = row.delegation && !row.delegation.stopReason ? Date.parse(row.delegation.deadlineAt) : Infinity;
     const remaining = Math.min(store.runReadRetryAt(run.runId), deadline) - Date.now();
     if (remaining > 0) {
      delay = Math.min(delay, Math.max(250, remaining));
      return;
     }
     const previous = live.get(row.id);
     const next = await (row.delegation ? store.syncDelegation(row.id) : store.syncRun(row.id, false, 8_000)) as Conversation;
     const visible = next.active;
     if (visible) delay = Math.min(delay, Math.max(250, Math.min(store.runReadRetryAt(visible.runId), deadline) - Date.now()));
     const ended = !visible || !run.ended && !!visible.ended;
     const refreshList = ended || waiting(run) !== waiting(visible) || !!next.queue?.paused && run.error !== visible?.error;
     const prior = previous?.runId === visible?.runId ? previous : undefined;
     if (visible?.runId && !visible.ended && visible.outputSequence && visible.outputSequence !== prior?.sequence) {
      const text = visible.liveReply ?? '', before = prior?.reply ?? '';
      let from = 0;
      while (from < before.length && before[from] === text[from]) from++;
      await publishOutput({ id: row.id, runId: visible.runId, after: prior?.sequence ?? 0, sequence: visible.outputSequence,
        from, text: text.slice(from) });
     }
     if (visible?.runId && !visible.ended) live.set(row.id, {runId: visible.runId, reply: visible.liveReply, transcript: visible.transcript, eventCount: visible.events?.length, sequence: visible.outputSequence});
     else live.delete(row.id);
     if (refreshList || visibleRun(run, previous) !== visibleRun(visible)) await publishConversation(row.id, refreshList);
     if (row.delegation && previous?.reply !== visible?.liveReply) await publishConversation(row.delegation.parentConversationId);
    } catch (error) {
     delay = Math.min(delay, 250);
     console.error(JSON.stringify({component:'chat',event:'foreground_observation_failed',id:row.id,error:String(error)}));
    }
   }));
  } catch (error) {
   console.error(JSON.stringify({ component: 'chat', event: 'foreground_inventory_failed', error: String(error) }));
  } finally {
   observing = false;
   if (wakeRequested || Number.isFinite(delay) || pendingPublications.size) scheduleObservation(wakeRequested ? 0 : Math.min(delay, 1_000));
   wakeRequested = false;
  }
 }
 function wakeObserver() {
  if (disconnected) return;
  if (observing) { wakeRequested = true; return; }
  clearTimeout(observationTimer);
  scheduleObservation(0);
 }
 const observeDetached = AsyncResource.bind(() => void observe());
 // Drain persisted text independently of browser connections. A competing edit
 // invalidates the version checked again after provider discovery.
 const drain = AsyncResource.bind(async (id: string) => {
  try {
   await store.advanceQueue(id);
   await publishConversation(id, true);
   wakeObserver();
  } catch (error) {
   console.error(JSON.stringify({ component: 'chat', event: 'queue_dispatch_failed', id, error: String(error) }));
  }
 });
 store.onQueueReady = id => { queueMicrotask(() => { if (!disconnected) void drain(id); }); };
 for (const row of store.readyQueues()) store.onQueueReady(row.id);
 scheduleObservation(0);
 return { live, publishConversation, wakeObserver, close() { disconnected = true; clearTimeout(observationTimer); } };

}
