import { chrona } from 'chrona';
import type { Store } from './engine/channels';
import type { Conversation } from './view-types';

export function observeConversations(store: Store) {
 const live = new Map<string, { runId: string; reply?: string | null }>();
 const pendingPublications = new Map<string, boolean>();
 async function publishConversation(id: string, invalidate = false) {
  const moduleId = chrona.dependencies.web;
  if (!moduleId) return;
  try {
   await chrona.call({ moduleId, tool: 'publish' }, { topic: 'conversation.updated', payload: { id }, ...(invalidate ? { invalidate: ['runs', 'today', 'recent-chat'] } : {}) });
  } catch (error) {
   pendingPublications.set(id, (pendingPublications.get(id) ?? false) || invalidate);
   console.error(JSON.stringify({ component: 'chat', event: 'web_publish_failed', id, error: String(error) }));
  }
 }
 function visibleRun(run: Conversation['active'], reply?: string | null) {
  return JSON.stringify(run && [run.runId, run.transcript, run.events?.length, run.interactions, run.ended, run.observedStatus, run.stopRequested, run.stopConfirmed, run.executionError, run.error, reply]);
 }
 // Observe existing runs independently of the browser and keep partial text in memory.
 let observationTimer: ReturnType<typeof setTimeout>;
 let disconnected = false;
 function scheduleObservation(delay: number) {
  if (disconnected) return;
  observationTimer = setTimeout(() => void observe(), delay);
  observationTimer.unref();
 }
 let observing = false;
 async function observe() {
  observing = true;
  let active = false;
  try {
   await Promise.all([...pendingPublications].map(([id, invalidate]) => {
    pendingPublications.delete(id);
    return publishConversation(id, invalidate);
   }));
   const rows = store.activeRuns();
   active = rows.length > 0;
   await Promise.all(rows.map(async row => {
    try {
     const run = row.active;
     const previous = live.get(row.id);
     const next = await store.reconcile(row.id, false) as Conversation;
     const visible = next.active;
     if (visible?.runId && !visible.ended) live.set(row.id, {runId: visible.runId, reply: visible.liveReply});
     else live.delete(row.id);
     const ended = !visible || !run.ended && !!visible.ended;
     if (ended || visibleRun(run, previous?.reply) !== visibleRun(visible, visible?.liveReply)) await publishConversation(row.id, ended);
    } catch (error) {
     console.error(JSON.stringify({component:'chat',event:'foreground_observation_failed',id:row.id,error:String(error)}));
    }
   }));
  } catch (error) {
   console.error(JSON.stringify({ component: 'chat', event: 'foreground_inventory_failed', error: String(error) }));
  } finally {
   observing = false;
   scheduleObservation(active ? 250 : pendingPublications.size ? 1_000 : 10_000);
  }
 }
 function wakeObserver() {
  if (observing || disconnected) return;
  clearTimeout(observationTimer);
  scheduleObservation(250);
 }
 scheduleObservation(10_000);
 return { live, publishConversation, wakeObserver, close() { disconnected = true; clearTimeout(observationTimer); } };

}
