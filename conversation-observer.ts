import { chrona } from 'chrona';
import { AsyncResource } from 'node:async_hooks';
import type { Store } from './engine/channels';
import type { Conversation } from './view-types';

export function observeConversations(store: Store) {
 const live = new Map<string, { runId: string; reply?: string | null; transcript?: NonNullable<Conversation['active']>['transcript'] }>();
 const pendingPublications = new Map<string, boolean>();
 const publishConversation = AsyncResource.bind(async (id: string, invalidate = false) => {
  const moduleId = chrona.dependencies.web;
  if (!moduleId) return;
  try {
   await chrona.call({ moduleId, tool: 'publish' }, { topic: 'conversation.updated', payload: { id }, ...(invalidate ? { invalidate: ['runs', 'today', 'recent-chat'] } : {}) });
  } catch (error) {
   pendingPublications.set(id, (pendingPublications.get(id) ?? false) || invalidate);
   console.error(JSON.stringify({ component: 'chat', event: 'web_publish_failed', id, error: String(error) }));
  }
 });
 function visibleRun(run: Conversation['active'], reply?: string | null) {
  return JSON.stringify(run && [run.runId, run.transcript, run.events?.length, run.interactions, run.ended, run.observedStatus, run.stopRequested, run.stopConfirmed, run.executionError, run.error, reply]);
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
  let delay = 10_000;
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
     const next = await (row.delegation ? store.reconcileDelegation(row.id) : store.reconcile(row.id, false)) as Conversation;
     const visible = next.active;
     if (visible) delay = Math.min(delay, Math.max(250, Math.min(store.runReadRetryAt(visible.runId), deadline) - Date.now()));
     if (visible?.runId && !visible.ended) live.set(row.id, {runId: visible.runId, reply: visible.liveReply, transcript: visible.transcript});
     else live.delete(row.id);
     const ended = !visible || !run.ended && !!visible.ended;
     if (ended || visibleRun(run && previous && previous.runId === run.runId ? { ...run, transcript: previous.transcript } : run, previous?.reply) !== visibleRun(visible, visible?.liveReply)) await publishConversation(row.id, ended);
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
   scheduleObservation(wakeRequested ? 250 : Math.min(delay, pendingPublications.size ? 1_000 : 10_000));
   wakeRequested = false;
  }
 }
 function wakeObserver() {
  if (disconnected) return;
  if (observing) { wakeRequested = true; return; }
  clearTimeout(observationTimer);
  scheduleObservation(250);
 }
 const observeDetached = AsyncResource.bind(() => void observe());
 scheduleObservation(10_000);
 return { live, publishConversation, wakeObserver, close() { disconnected = true; clearTimeout(observationTimer); } };

}
