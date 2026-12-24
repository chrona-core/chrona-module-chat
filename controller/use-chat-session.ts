import { useCallback, useEffect, useRef, useState } from 'react';
import { replaceEqualDeep, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { useIdempotentMutation, useModuleEvent, useModuleHost, useModuleQuery } from '@chrona/web-ui';
import { useTranslation } from '../locale';
import { parseChatFileLink } from '../file-links';
import { sameHost } from '../projects';
import type { Attachment, Catalog, CommandTarget, Conversation, ConversationSummary, Project, ProjectBinding } from '../view-types';
import { materializeWindow } from '../view-types';
import { providerTelemetry } from './provider-telemetry';
import { useChatTabs } from './use-chat-tabs';
import type { useDraftStorage } from './use-draft-storage';

type Api = <T = Conversation>(tool: string, args?: Record<string, unknown>) => Promise<T>;
type Settings = Conversation['settings'];
type ExecutionReceipt = Pick<Conversation, 'id' | 'operations'>;
type Command = { id: string; key: string; kind: string; input: Record<string, unknown> };
type Preview = Conversation['messages'][number] & { conversationId?: string; draftEdit?: number };
const settled = (status?: string) => status === 'succeeded' || status === 'rejected' || status === 'failed';
const emptyArgs = {};
const projectListArgs = { action: 'list' };
function mergeSnapshot(old: unknown, incoming: unknown) {
  const prior = old as Conversation | undefined, next = incoming as Conversation;
  if (prior?.generation !== undefined && next.generation !== undefined && prior.generation > next.generation) return prior;
  if (prior && (prior.revision > next.revision || prior.revision === next.revision && (prior.updatedAt ?? '') > (next.updatedAt ?? ''))) return prior;
  const active = prior?.active;
  if (active?.runId && next.active?.runId === active.runId && !next.active.ended && (active.outputSequence ?? 0) > (next.active.outputSequence ?? 0)) {
    return replaceEqualDeep(prior, { ...next, active: { ...next.active, outputSequence: active.outputSequence, liveReply: active.liveReply } });
  }
  return replaceEqualDeep(prior, next);
}
function trimRetained(next: Map<string, number>) {
  let total = 0;
  for (const bytes of next.values()) total += bytes;
  for (const [key, bytes] of next) {
    if (next.size <= maxRetainedTabs && total <= maxRetainedBytes) break;
    next.delete(key);
    total -= bytes;
  }
}
const makeRead = (id: string) => ({ id, cached: true });

// Budget background snapshots separately from the much smaller pool of mounted threads.
const maxRetainedTabs = 8;
const maxRetainedBytes = 64 * 1024 * 1024;

export function useChatSession({ onSelect, onSendStart, closePanel, chooseModel, drafts, fixedId, modelPickerOpen }: {
  modelPickerOpen: boolean;
  drafts: ReturnType<typeof useDraftStorage>; fixedId?: string;
  onSelect(target: string): void; onSendStart(key: string): void; closePanel(): void; chooseModel(): void;
}) {
  const t = useTranslation();
  const host = useModuleHost();
  const query = useQueryClient();
  const base = ['chrona-module', host.moduleId, host.hash];
  const list = useModuleQuery<{ items: ConversationSummary[] }>('list', emptyArgs, { refetchOnWindowFocus: false, refetchOnReconnect: false });
  const tabs = useChatTabs(list.data?.items, onSelect, fixedId);
  const { current, selection, select } = tabs;
  const id = current.id ?? '';
  const draftId = current.key;
  const newModel = current.options?.model;
  const newWorkspace = current.options?.workspace;
  const setNewModel = (model: typeof newModel) => tabs.configure({ model });
  const setNewWorkspace = (workspace: typeof newWorkspace) => tabs.configure({ workspace });
  const [previews, setPreviews] = useState<Preview[]>([]);
  const [pending, setPending] = useState<Record<string, boolean>>({});
  const [error, setError] = useState('');
  const locks = useRef(new Set<string>());
  const creating = useRef(new Map<string, Promise<Conversation>>());
  const origins = useRef(new Map<string, string>());
  const projectList = useModuleQuery<{ items: Project[] }>('project', projectListArgs);
  const directory = useModuleQuery<Catalog>('catalog', { deferModels: true }, { staleTime: 60_000 });
  const reuseMs = 15_000;
  async function readWindow(target: string) {
    const args = makeRead(target);
    const prior = query.getQueryData<Conversation>([...base, 'read', args]);
    const known = prior?.window?.versions.join(',');
    const page = await host.call<Conversation>('read', known ? { ...args, known, sinceGeneration: prior?.generation } : args);
    return materializeWindow(prior, page) ?? host.call<Conversation>('read', args);
  }
  function preload(target: string) {
    const args = makeRead(target);
    const queryKey = [...base, 'read', args];
    if (target === id || query.getQueryData(queryKey) || host.eventsDisconnected) return;
    void query.prefetchQuery({ queryKey, queryFn: () => host.call<Conversation>('read', args), retry: false });
  }
  const read = useQuery({ queryKey: [...base, 'read', makeRead(id)], queryFn: () => readWindow(id),
    enabled: !!id, structuralSharing: mergeSnapshot,
    staleTime: query.getQueryData<Conversation>([...base, 'read', makeRead(id)])?.active || host.eventsDisconnected ? 0 : reuseMs, placeholderData: undefined, refetchOnWindowFocus: false, refetchOnReconnect: false });
  const previousId = useRef(id);
  const [retained, setRetained] = useState(() => new Map<string, number>());
  useEffect(() => {
    if (fixedId) return;
    const previous = previousId.current;
    previousId.current = id;
    const open = new Set(tabs.open.map(tab => tab.id));
    const next = new Map(retained);
    for (const key of next.keys()) if (key === id || !open.has(key)) next.delete(key);
    if (previous && previous !== id && open.has(previous)) {
      const data = query.getQueryData<Conversation>([...base, 'read', makeRead(previous)]);
      if (data) {
        // Estimate UTF-16 storage on departure and full background reads.
        const bytes = JSON.stringify(data).length * 2;
        if (bytes <= maxRetainedBytes) next.set(previous, bytes);
      }
    }
    trimRetained(next);
    if (previous !== id || next.size !== retained.size) setRetained(next);
  }, [id, tabs.open, fixedId, query, host.moduleId, host.hash]);
  useEffect(() => {
    if (!retained.size) return;
    return query.getQueryCache().subscribe(event => {
      if (event.type !== 'updated' || event.action.type !== 'success') return;
      const [scope, module, hash, tool, args] = event.query.queryKey;
      const target = (args as { id?: string } | undefined)?.id;
      if (scope !== base[0] || module !== host.moduleId || hash !== host.hash || tool !== 'read' || !target || !retained.has(target)) return;
      if (event.action.manual) return;
      const bytes = JSON.stringify(event.action.data).length * 2;
      if (bytes === retained.get(target)) return;
      setRetained(previous => {
        if (!previous.has(target)) return previous;
        const next = new Map(previous).set(target, bytes);
        trimRetained(next);
        return next;
      });
    });
  }, [retained, query, host.moduleId, host.hash]);
  // Open tabs respond to invalidations without polling or marking messages read.
  useQueries({ queries: Array.from(retained.keys(), target => ({
    queryKey: [...base, 'read', makeRead(target)], staleTime: Infinity, refetchOnMount: false,
    refetchOnWindowFocus: false, refetchOnReconnect: false, retry: false, notifyOnChangeProps: [] as const,
    structuralSharing: mergeSnapshot, queryFn: () => readWindow(target),
  })) });
  const disconnected = useRef(host.eventsDisconnected);
  useEffect(() => {
    const resumed = disconnected.current && !host.eventsDisconnected;
    disconnected.current = host.eventsDisconnected;
    if (resumed) void query.invalidateQueries({ queryKey: [...base, 'read'] });
  }, [host.eventsDisconnected, host.moduleId, host.hash, query]);
  const conversation = read.data;
  const active = conversation?.active;
  const { subscribe: subscribeDraft, readDraft, saveDraft, deleteDraft, storedDraft, markSubmitted, wasSubmitted, unsaved, draftEdits, draftVersion } = drafts;
  const submittedDrafts = useRef(new Map<string, { edit?: number }>());
  const draftCommandLock = useRef(new Map<string, number>());
  const editDraft = useCallback((target: string, text: string) => {
    const edit = ++draftVersion.current;
    draftEdits.current.set(target, edit);
    saveDraft(target, text);
    return edit;
  }, [saveDraft]);
  const scopeId = origins.current.get(id) ?? draftId;
  const sendScope = `send:${scopeId}`;
  const uploadScope = `upload:${scopeId}`;
  const uploading = !!pending[uploadScope];
  const workspace = conversation?.workspace ?? (!id ? newWorkspace?.binding : undefined);
  const pendingModels = directory.data?.providers.filter(p => directory.data?.configs[p.id]?.modelsPending && p.capabilities.conversation && !directory.data.configs[p.id]?.offline) ?? [];
  const modelQueries = useQueries({ queries: pendingModels.map(p => {
    const env = directory.data?.configs[p.id]?.environment;
    const path = workspace && env?.projectModels && sameHost(workspace, env) ? workspace.path : undefined;
    const args = { modelsFor: p.id, providerHash: p.hash, ...(path && { path }) };
    return { queryKey: [...base, 'catalog', args, p.revision], staleTime: 60_000, retry: false, refetchOnWindowFocus: (entry: { state: { dataUpdatedAt: number } }) => Date.now() - entry.state.dataUpdatedAt > 300_000,
      queryFn: () => host.call<Pick<Catalog['configs'][string], 'models' | 'defaultModel' | 'warning'>>('catalog', args) };
  }) });
  useEffect(() => {
    if (modelPickerOpen) void query.refetchQueries({ queryKey: ['chrona-module', host.moduleId, host.hash, 'catalog'], type: 'active', predicate: entry => entry.isStaleByTime(60_000) }, { cancelRefetch: false });
  }, [modelPickerOpen, query, host.moduleId, host.hash]);
  const configs = { ...directory.data?.configs };
  pendingModels.forEach((p, index) => {
    const result = modelQueries[index]!;
    configs[p.id] = { ...configs[p.id]!, ...result.data, modelsPending: result.isPending,
      warning: result.error?.message ?? result.data?.warning ?? '' };
  });
  const catalog = { ...directory, data: directory.data && { ...directory.data, configs },
    refetch: () => query.invalidateQueries({ queryKey: [...base, 'catalog'] }) };
  const projects = projectList.data?.items ?? [];
  const eligible = catalog.data?.providers.filter(provider => !workspace || sameHost(workspace, catalog.data?.configs[provider.id]?.environment)) ?? [];
  const available = eligible.filter(provider => provider.available && provider.capabilities.conversation && !catalog.data?.configs[provider.id]?.offline);
  const activeProvider = newModel?.providerId ?? newWorkspace?.providerId ?? (available.length === 1 ? available[0]?.id : undefined);
  const providerId = conversation?.settings.providerId ?? activeProvider ?? '';
  const model = conversation?.settings.model ?? newModel?.model ?? '';
  const providerConfig = catalog.data?.configs[providerId];
  const thinking = conversation?.settings.thinking ?? newModel?.thinking ?? '';
  const fallbackProvider = workspace && eligible.length === 1 ? eligible[0]?.id : undefined;
  const resolveFileLink = useCallback((href: string, runProviderId?: string, runId?: string) => {
    const boundProvider = runProviderId || fallbackProvider;
    const baseDir = workspace?.path ?? (boundProvider ? catalog.data?.configs[boundProvider]?.environment?.defaultCwd : undefined);
    const file = parseChatFileLink(href, baseDir);
    if (!file) return;
    return { ...file, providerId: boundProvider, baseDir, ...(id && runId && { run: { id, runId } }) };
  }, [id, workspace?.path, fallbackProvider, catalog.data?.configs]);
  const remoteOffline = workspace?.locality === 'remote' && (catalog.isError || !!catalog.data && (providerId ? !available.some(provider => provider.id === providerId) : !available.length));
  const modelOption = providerConfig?.models.find(item => item.value === (model || providerConfig.defaultModel));
  const api = useCallback<Api>(async <T,>(tool: string, args?: Record<string, unknown>) => host.call<T>(tool, args), [host]);
  const invalidate = useCallback((target: string) => {
    const prefix = ['chrona-module', host.moduleId, host.hash];
    void query.invalidateQueries({ queryKey: [...prefix, 'list'] });
    return query.invalidateQueries({ queryKey: [...prefix, 'read', makeRead(target)] });
  }, [query, host.moduleId, host.hash]);
  const markRead = useCallback(async (target: string, replyId: string) => {
    if (selection.current !== target || document.visibilityState !== 'visible') return;
    await api('mark-read', { id: target, replyId });
    invalidate(target);
  }, [api, invalidate]);
  useModuleEvent('conversation.output', event => {
    const payload = event.payload as { id: string; runId: string; after: number; sequence: number; from: number; text: string } | undefined;
    if (!payload || payload.id !== id && !retained.has(payload.id)) return;
    const { id: target, runId, sequence, after, from, text } = payload;
    const queryKey = [...base, 'read', makeRead(target)];
    const row = query.getQueryData<Conversation>(queryKey);
    const current = row?.active;
    if (!row || !current || current.ended || current.runId !== runId) return;
    const last = current.outputSequence ?? 0;
    if (last >= sequence) return;
    const prior = current.liveReply ?? '';
    if (last !== after || from < 0 || from > prior.length) {
      void query.invalidateQueries({ queryKey, exact: true });
      return;
    }
    const liveReply = prior.slice(0, from) + text;
    query.setQueryData(queryKey, { ...row, active: { ...current, outputSequence: sequence, liveReply } });
    if (target !== id) setRetained(previous => {
      const bytes = previous.get(target);
      if (bytes === undefined) return previous;
      const next = new Map(previous).set(target, bytes + (liveReply.length - prior.length) * 2);
      trimRetained(next);
      return next;
    });
  });
  useModuleEvent('conversation.updated', event => {
    const payload = event.payload as { id?: string; list?: boolean } | undefined;
    const target = payload?.id;
    if (typeof target !== 'string') return;
    const filter = { queryKey: [...base, 'read', makeRead(target)], exact: true };
    if (target === id || retained.has(target)) void query.invalidateQueries(filter);
    else if (!fixedId) void query.invalidateQueries({ ...filter, refetchType: 'none' });
    if (!fixedId && payload?.list) void query.invalidateQueries({ queryKey: [...base, 'list'] });
  });
  function cache(row: Conversation) {
    query.setQueryData<Conversation>([...base, 'read', makeRead(row.id)], previous => {
      if (previous?.generation !== undefined && row.generation !== undefined && previous.generation > row.generation) return previous;
      if (previous && (previous.revision > row.revision || previous.revision === row.revision && (previous.updatedAt ?? '') > (row.updatedAt ?? ''))) return previous;
      return row;
    });
    invalidate(row.id);
  }
  const execute = useIdempotentMutation<ExecutionReceipt>('execute', {
    requestKeyField: 'key', retry: false,
    isSettled(value, args) { return settled(value.operations.find(op => op.key === args.key)?.status); },
    onSuccess(value) { return invalidate(value.id); },
  });
  const create = useIdempotentMutation<Conversation>('create', { requestKeyField: 'requestKey', retry: false });
  const unresolvedCreation = !id ? create.pendingReceipts.find(receipt => draftId
    ? receipt.requestKey.startsWith(draftId + '/') : !receipt.requestKey.startsWith('draft:'))?.args : undefined;
  async function action(scope: string, fn: () => Promise<void>) {
    if (locks.current.has(scope)) return;
    locks.current.add(scope);
    setPending(prev => ({ ...prev, [scope]: true }));
    setError('');
    try { await fn(); }
    catch (failure) {
      console.error(JSON.stringify({ component: 'chat', event: 'page_action_failed', scope, error: String(failure) }));
      if ((origins.current.get(selection.current) ?? selection.current) === scopeId) {
        setError(failure instanceof Error ? failure.message : String(failure));
      }
    } finally {
      locks.current.delete(scope);
      setPending(prev => {
        const next = { ...prev };
        delete next[scope];
        return next;
      });
    }
  }
  async function ensureConversation() {
    if (conversation) return conversation;
    if (id) throw new Error(t('正在读取对话…'));
    const inflight = creating.current.get(draftId);
    if (inflight) return inflight;
    const original = unresolvedCreation ?? { ...(current.options?.emptyTools && { emptyTools: true }), ...(draftId && { requestKey: draftId + '/' + crypto.randomUUID() }), ...(activeProvider ? { providerId: activeProvider } : {}),
        ...(newModel && { model: newModel.model, thinking: newModel.thinking }),
        ...(newWorkspace?.projectId ? { projectId: newWorkspace.projectId } : newWorkspace ? { workspace: { path: newWorkspace.binding.path } } : {}) };
    const request = create.mutateAsync(original).then(row => {
      origins.current.set(row.id, draftId);
      cache(row);
      return row;
    }).finally(() => { creating.current.delete(draftId); });
    creating.current.set(draftId, request);
    return request;
  }
  async function saveSettings(target: Conversation, settings: Settings, manualTools = false) {
    const saved = await api<Pick<Conversation, 'id' | 'revision' | 'autoTools'>>('draft', {
      id: target.id, revision: target.revision, receiptOnly: true, patch: JSON.stringify({ settings, ...(manualTools ? { autoTools: false } : {}) }),
    });
    query.setQueryData<Conversation>([...base, 'read', makeRead(saved.id)], previous =>
      previous && previous.revision < saved.revision ? { ...previous, ...saved, settings } : previous);
    void invalidate(saved.id);
  }
  function chosenModel(choice: Pick<Settings, 'providerId' | 'model' | 'thinking'>) {
    if (!conversation && !id) { setNewModel(choice); closePanel(); return; }
    if (!conversation) return;
    void action(`settings:${id}`, async () => {
      await saveSettings(conversation, { ...conversation.settings, ...choice });
      if (selection.current === id) closePanel();
    });
  }
  function chooseThinking(value: string) {
    if (value === thinking) return;
    if (!id) { setNewModel({ providerId, model, thinking: value }); return; }
    if (conversation) void action(`settings:${id}`, async () => {
      await saveSettings(conversation, { ...conversation.settings, thinking: value });
    });
  }
  function receiptStatus(row: ExecutionReceipt, key: string) {
    const operation = row.operations.find(item => item.key === key);
    if (operation?.status === 'failed' || operation?.status === 'rejected') {
      submittedDrafts.current.delete(key);
      throw new Error(operation.recoveryNotice ?? operation.error ?? t('失败'));
    }
    return operation?.status;
  }
  const settleDraft = useCallback((command: Command) => {
    if (command.key.startsWith('queued:') || command.kind !== 'send' && command.kind !== 'message') return;
    const submitted = submittedDrafts.current.get(command.key);
    submittedDrafts.current.delete(command.key);
    const current = draftEdits.current.get(command.id);
    if (submitted ? current === submitted.edit : !current && wasSubmitted(command.id, command.key)) editDraft(command.id, '');
  }, [editDraft, wasSubmitted]);
  async function executeCommand(command: Command) {
    const result = await execute.mutateAsync({ ...command, receiptOnly: true });
    if (receiptStatus(result, command.key) === 'succeeded') settleDraft(command);
  }
  const { pendingReceipts, forget } = execute;
  useEffect(() => {
    if (!conversation) return;
    for (const receipt of pendingReceipts) {
      if (receipt.args.id !== conversation.id) continue;
      const op = conversation.operations.find(operation => operation.key === receipt.requestKey);
      if (!settled(op?.status)) continue;
      if (op?.status === 'succeeded') settleDraft(receipt.args as Command);
      else submittedDrafts.current.delete(receipt.requestKey);
      forget(receipt.requestKey);
    }
  }, [conversation, pendingReceipts, forget, settleDraft]);
  function changeQueue(actionName: string, itemId?: string, text?: string) {
    if (!conversation || locks.current.has('queue:' + id)) return;
    if (actionName === 'supplement') {
      if (!active?.runId || sendBlocked || locks.current.has('stop:' + id)) return;
      const input = { runId: active.runId, queueItemId: itemId, version: conversation.queue?.version, text };
      const key = crypto.randomUUID();
      onSendStart(key);
      void action('queue:' + id, () => executeCommand({ id, key, kind: 'message', input }));
      return;
    }
    const add = actionName === 'add';
    const input = { action: actionName, version: conversation.queue?.version ?? 0, itemId,
      ...(add ? { runId: active?.runId, text: getDraft() } : { text }) };
    const edit = draftEdits.current.get(id);
    void action('queue:' + id, async () => {
      await executeCommand({ id, key: crypto.randomUUID(), kind: 'queue', input });
      if (add && edit === draftEdits.current.get(id)) editDraft(id, '');
    });
  }
  function control(kind: string, input: Record<string, unknown>, scope: string) {
    if (!id) return;
    void action(scope, () => executeCommand({ id, key: crypto.randomUUID(), kind, input }));
  }
  const unknown = pendingReceipts.filter(receipt => {
    const status = conversation?.operations.find(op => op.key === receipt.requestKey)?.status;
    return receipt.args.id === id && !previews.some(item => item.id === receipt.requestKey) && status !== 'version-blocked' && !settled(status);
  });
  for (const operation of conversation?.operations ?? []) {
    if (!operation.input || operation.key.startsWith('channel:') || !['prepared', 'unknown', 'unconfirmed'].includes(operation.status)) continue;
    if (unknown.some(receipt => receipt.requestKey === operation.key)) continue;
    const scope = operation.kind === 'send' ? sendScope : operation.kind === 'message' ? `message:${operation.key}` : operation.kind === 'answer' ? `answer:${operation.input.questionId}` : `${operation.kind === 'revoke-tool-allowances' ? 'revoke' : operation.kind}:${id}`;
    if (pending[scope]) continue;
    unknown.push({ requestKey: operation.key, tool: 'execute', args: { id, key: operation.key, kind: operation.kind, input: operation.input } });
  }
  useEffect(() => {
    closePanel();
    setError('');
  }, [draftId]);
  const sendUnknown = unknown.some(receipt => receipt.args.kind === 'send' || receipt.args.kind === 'message');
  function getDraft() {
    const edit = draftEdits.current.get(draftId);
    if (previews.some(preview => preview.conversationId === draftId && preview.draftEdit === edit)) return '';
    const savedDraft = readDraft(draftId, conversation?.draft);
    const hidingReceipt = unknown.some(({ requestKey, args }) => {
      const command = args as Command;
      if (command.kind !== 'send' && command.kind !== 'message') return false;
      const submitted = submittedDrafts.current.get(requestKey);
      if (submitted) return submitted.edit === edit;
      return !edit && wasSubmitted(id, requestKey);
    });
    return hidingReceipt ? '' : savedDraft;
  }
  const activeRunId = active && !active.ended ? active.runId : undefined;
  const startingSend = !activeRunId && !!pending[sendScope];
  const stopUnknown = unknown.some(receipt => receipt.args.kind === 'stop');
  const stopping = !!(active?.stopRequested || pending[`stop:${id}`] || stopUnknown);
  const sendBlocked = !!pending['queue:' + id] || (!activeRunId && !!conversation?.queue?.items.length && !conversation.queue.paused) || stopping || remoteOffline || (workspace?.locality === 'remote' && !catalog.data) || (!id && !!unresolvedCreation) || startingSend || uploading || (!activeRunId && sendUnknown) || !!(id && !conversation) || !!(active && !activeRunId);
  const requiresText = !conversation?.attachments.length || !!active;
  function send(commandTarget?: CommandTarget) {
    const draft = getDraft();
    if (commandTarget && (active || commandTarget.providerId !== providerId || commandTarget.contextId !== conversation?.context?.contextId)) return;
    if (sendBlocked || locks.current.has(`stop:${id}`) || (requiresText && !draft.trim())) return;
    if (id && !providerId && !active) { chooseModel(); return; }
    const key = crypto.randomUUID();
    if (current.preview) tabs.retain(draftId);
    let draftEdit = draftEdits.current.get(draftId);
    const editorVersion = draftEdit ?? 0;
    if (activeRunId && draftCommandLock.current.get(id) === editorVersion) return;
    if (activeRunId) draftCommandLock.current.set(id, editorVersion);
    void action(activeRunId ? `message:${key}` : sendScope, async () => {
      const preview = { id: key, role: 'user', text: draft, runId: activeRunId, attachments: activeRunId ? undefined : conversation?.attachments, conversationId: draftId, draftEdit };
      onSendStart(key);
      setPreviews(prev => [...prev, preview]);
      try {
        if (activeRunId) {
          markSubmitted(id, key);
          submittedDrafts.current.set(key, { edit: draftEdit });
          await executeCommand({ id, key, kind: 'message', input: { text: draft, runId: activeRunId } });
          return;
        }
        const target = await ensureConversation();
        if (!id) {
          const newerEdit = draftEdits.current.get(draftId) !== draftEdit;
          if (newerEdit) {
            editDraft(target.id, storedDraft(draftId) ?? '');
            draftEdit = undefined;
          } else {
            draftEdit = editDraft(target.id, draft);
          }
          deleteDraft(draftId);
          setPreviews(prev => prev.map(item => item.id === key ? { ...item, conversationId: target.id, draftEdit } : item));
          tabs.bind(target.id);
        }
        if (!target.settings.providerId && !target.active) {
          if (selection.current === target.id) chooseModel();
          return;
        }
        const command = { id: target.id, key, kind: 'send', input: { ...(commandTarget && { commandTarget }), snapshot: { draft, revision: target.revision, attachmentIds: target.attachments.map(file => file.id), settings: target.settings } } };
        if (draftEdits.current.get(target.id) === draftEdit) markSubmitted(target.id, key);
        submittedDrafts.current.set(key, { edit: draftEdit });
        await executeCommand(command);
      } finally {
        if (activeRunId && draftCommandLock.current.get(id) === editorVersion) draftCommandLock.current.delete(id);
        setPreviews(prev => prev.filter(item => item.id !== key));
      }
    });
  }
  function checkCreation() {
    void action('create', async () => {
      const row = await ensureConversation();
      if (!storedDraft(row.id)) editDraft(row.id, readDraft(draftId));
      deleteDraft(draftId);
      tabs.bind(row.id);
    });
  }
  function upload(files: File[]) {
    if (!files.length) return;
    if (active) return setError(t('本轮执行中，无法添加图片。请在结束后重试。'));
    if (locks.current.has(sendScope) || locks.current.has(uploadScope)) {
      return setError(t('正在发送或上传，请稍后再添加图片。'));
    }
    if (current.preview) tabs.retain(draftId);
    void action(uploadScope, async () => {
      const oversized = files.find(file => file.size > 2 * 1024 * 1024);
      if (oversized) throw new Error(t('{0} 超过 2 MiB', oversized.name));
      const target = await ensureConversation();
      if (!id) {
        editDraft(target.id, readDraft(draftId));
        deleteDraft(draftId);
        tabs.bind(target.id);
      }
      for (const file of files) {
        // File transfer returns metadata only. Keep the loaded message window until read refreshes it.
        const {attachments, revision} = await host.uploadFile<Pick<Conversation, 'attachments' | 'revision'>>(`chat/${target.id}`, file);
        query.setQueryData<Conversation>([...base, 'read', makeRead(target.id)], previous =>
          previous && previous.revision <= revision ? { ...previous, attachments, revision } : previous);
        invalidate(target.id);
      }
    });
  }
  function detach(file: Attachment) {
    void action(`detach:${file.id}`, async () => cache(await api('detach', { id, attachmentId: file.id })));
  }
  function deleteConversation(target: string) {
    return action('confirmation', async () => {
      if (target === id && active) throw new Error(t('任务或请求尚未确认，暂不能删除'));
      await api('delete', { id: target, confirmed: true });
      deleteDraft(target);
      tabs.close(target, true);
      invalidate(target);
      closePanel();
    });
  }
  function resetContext() {
    return action('confirmation', async () => {
      cache(await api('edit', { id, patch: JSON.stringify({ newContext: true, confirmed: true }) }));
      closePanel();
    });
  }
  function edit(row: ConversationSummary, patch: Partial<ConversationSummary>) {
    return action(`edit:${row.id}`, async () => {
      const key = [...base, 'list', emptyArgs];
      await query.cancelQueries({ queryKey: key });
      const replace = (changes: Partial<ConversationSummary>) => query.setQueryData<{ items: ConversationSummary[] }>(key, previous => previous && ({
        items: previous.items.map(item => item.id === row.id ? { ...item, ...changes } : item),
      }));
      replace(patch);
      try { cache(await api('edit', { id: row.id, patch: JSON.stringify(patch) })); closePanel(); }
      catch (failure) { replace(row); throw failure; }
    });
  }

  const rows = list.data?.items ?? [];
  async function changeProject(args: Record<string, unknown>) {
    const project = await api<Project>('project', args);
    void query.invalidateQueries({ queryKey: [...base, 'list'] });
    void query.invalidateQueries({ queryKey: [...base, 'read'] });
    await query.cancelQueries({ queryKey: [...base, 'project', projectListArgs], exact: true });
    await projectList.refetch();
    return project;
  }
  function selectProject(project: Project) {
    const options = {
      workspace: { projectId: project.id, binding: project.binding, providerId: project.defaults?.providerId },
      model: project.defaults?.providerId ? { providerId: project.defaults.providerId, model: project.defaults.model ?? '', thinking: project.defaults.thinking ?? '' } : undefined,
    };
    if (id) tabs.create(options);
    else { tabs.configure(options); onSelect(''); }
  }
  const contentUrl = (file: Attachment, target = id) => host.fileUrl(`chat/${target}/${file.id}`);
  function editProjectArchive(project: Project) {
    return action('project', async () => { await changeProject({ action: 'update', id: project.id, archived: !project.archived }); });
  }

  function checkReceipt(key: string) {
    const receipt = unknown.find(item => item.requestKey === key);
    if (!receipt) return;
    void action(`receipt:${key}`, () => executeCommand(receipt.args as Command));
  }
  const failed = new Set(conversation?.operations.filter(op => (op.kind === 'send' || op.kind === 'message') &&
    !op.key.startsWith('channel:') && (op.status === 'failed' || op.status === 'rejected')).map(op => op.key));
  const localPreviews = previews.filter(item => item.conversationId === draftId && !failed.has(item.id));
  const visibleConversation = failed.size && conversation ? { ...conversation, messages: conversation.messages.filter(message => !failed.has(message.id)) } : conversation;
  for (const item of unknown) {
    const command = item.args as Command;
    if (localPreviews.some(preview => preview.id === command.key)) continue;
    if (command.kind === 'send' || command.kind === 'message') {
      const snapshot = command.input.snapshot as { draft: string; attachmentIds: string[] } | undefined;
      const runId = command.kind === 'message' && typeof command.input.runId === 'string' ? command.input.runId : undefined;
      localPreviews.push({ id: command.key, role: 'user', text: snapshot?.draft ?? String(command.input.text), runId, attachments: conversation?.attachments.filter(file => snapshot?.attachmentIds.includes(file.id)) });
    }
  }
  return { id, tabs, preload, draftId, draftEdits, uploading, readDraft, list, read, catalog, projectList, conversation: visibleConversation, active, getDraft, subscribeDraft, workspace, projects, eligible, providerId, model,
    providerConfig, remoteOffline, modelLabel: modelOption?.label, effort: modelOption?.effort, thinking, chooseThinking,
    telemetry: conversation?.usageSummary ?? providerTelemetry(conversation), api, action, pending, error: error || (unsaved.has(draftId) ? t('草稿未能保存，刷新页面会丢失本次编辑。') : ''), setError,
    unresolvedCreation, changeQueue, unknown, stopUnknown, stopping, startingSend, sendBlocked, requiresText, send, select, edit, editDraft, deleteConversation, resetContext,
    saveSettings, chosenModel, control, checkReceipt, checkCreation, upload, detach, changeProject, selectProject,
    setNewWorkspace, setNewModel, contentUrl, resolveFileLink, editProjectArchive, rows, localPreviews, markRead };
}
