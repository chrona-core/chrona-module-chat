import { useCallback, useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useIdempotentMutation, useLocation, useModuleEvent, useModuleHost, useModuleModal, useModuleQuery } from '@chrona/web-ui';
import { useTranslation } from '../locale';
import { parseChatFileLink } from '../file-links';
import { sameHost } from '../projects';
import type { Attachment, Catalog, Conversation, ConversationSummary, Project, ProjectBinding } from '../view-types';
import { providerTelemetry } from './provider-telemetry';
import { useDraftStorage } from './use-draft-storage';

type Api = <T = Conversation>(tool: string, args?: Record<string, unknown>) => Promise<T>;
type Settings = Conversation['settings'];
type Command = { id: string; key: string; kind: string; input: Record<string, unknown> };
type Preview = Conversation['messages'][number] & { conversationId?: string; draftEdit?: number };
const settled = (status?: string) => status === 'succeeded' || status === 'rejected' || status === 'failed';
const emptyArgs = {};
const projectListArgs = { action: 'list' };
const makeRead = (id: string) => ({ id, cached: true });

export function useChatSession({ onSelect, closePanel, chooseModel }: {
  onSelect(target: string): void; closePanel(): void; chooseModel(): void;
}) {
  const t = useTranslation();
  const host = useModuleHost();
  const { openModalSlot } = useModuleModal();
  const query = useQueryClient();
  const base = ['chrona-module', host.moduleId, host.hash];
  const id = new URL(useLocation(), location.origin).searchParams.get('conversation') ?? '';
  const [newModel, setNewModel] = useState<Pick<Settings, 'providerId' | 'model' | 'thinking'>>();
  const [newWorkspace, setNewWorkspace] = useState<{ projectId?: string; binding: ProjectBinding; providerId?: string }>();
  const [previews, setPreviews] = useState<Preview[]>([]);
  const [pending, setPending] = useState<Record<string, boolean>>({});
  const [error, setError] = useState('');
  const locks = useRef(new Set<string>());
  const creating = useRef<Promise<Conversation> | undefined>(undefined);
  const selection = useRef(id);
  const list = useModuleQuery<{ items: ConversationSummary[] }>('list', emptyArgs, { refetchOnWindowFocus: false, refetchOnReconnect: false });
  const projectList = useModuleQuery<{ items: Project[] }>('project', projectListArgs);
  const catalog = useModuleQuery<Catalog>('catalog', emptyArgs, { staleTime: 60_000 });
  const read = useModuleQuery<Conversation>('read', makeRead(id), { enabled: !!id, staleTime: 0, placeholderData: undefined, refetchOnWindowFocus: false, refetchOnReconnect: false });
  type Stream = { id: string; runId: string; sequence: number; text: string };
  const [stream, setStream] = useState<Stream>();
  const streamRef = useRef<Stream | undefined>(undefined);
  const snapshot = read.data;
  const snapshotRun = snapshot?.active;
  const conversation = snapshot && snapshotRun && stream?.id === id && stream.runId === snapshotRun.runId &&
    stream.sequence > (snapshotRun.outputSequence ?? 0)
    ? { ...snapshot, active: { ...snapshotRun, outputSequence: stream.sequence, liveReply: stream.text } } : snapshot;
  const active = conversation?.active;
  const { subscribe: subscribeDraft, readDraft, saveDraft, deleteDraft, storedDraft, markSubmitted, wasSubmitted, unsaved } = useDraftStorage();
  const draftEdits = useRef(new Map<string, number>());
  const draftVersion = useRef(0);
  const submittedDrafts = useRef(new Map<string, { edit?: number }>());
  const draftCommandLock = useRef(new Map<string, number>());
  const editDraft = useCallback((target: string, text: string) => {
    const edit = ++draftVersion.current;
    draftEdits.current.set(target, edit);
    saveDraft(target, text);
    return edit;
  }, [saveDraft]);
  const sendScope = `send:${id}`;
  const workspace = conversation?.workspace ?? (!id ? newWorkspace?.binding : undefined);
  const projects = projectList.data?.items ?? [];
  const eligible = catalog.data?.providers.filter(provider => !workspace || sameHost(workspace, catalog.data?.configs[provider.id]?.environment)) ?? [];
  const available = eligible.filter(provider => provider.available && provider.capabilities.conversation && !catalog.data?.configs[provider.id]?.offline);
  const activeProvider = newModel?.providerId ?? newWorkspace?.providerId ?? (available.length === 1 ? available[0]?.id : undefined);
  const providerId = conversation?.settings.providerId ?? activeProvider ?? '';
  const model = conversation?.settings.model ?? newModel?.model ?? '';
  const providerConfig = catalog.data?.configs[providerId];
  const thinking = conversation?.settings.thinking ?? newModel?.thinking ?? '';
  const fallbackProvider = workspace && eligible.length === 1 ? eligible[0]?.id : undefined;
  const openFileLink = useCallback((href: string, runProviderId?: string, runId?: string) => {
    const boundProvider = runProviderId || fallbackProvider;
    const baseDir = workspace?.path ?? (boundProvider ? catalog.data?.configs[boundProvider]?.environment?.defaultCwd : undefined);
    const file = parseChatFileLink(href, baseDir);
    if (!file || !openModalSlot) return false;
    openModalSlot({ slot: 'chat.file-preview', size: 'xl', title: file.name, fallbackCopyText: file.path,
      props: { ...file, providerId: boundProvider, baseDir, ...(id && runId && { run: { id, runId } }) } });
    return true;
  }, [id, workspace?.path, fallbackProvider, catalog.data?.configs, openModalSlot]);
  const remoteOffline = workspace?.locality === 'remote' && (catalog.isError || !!catalog.data && (providerId ? !available.some(provider => provider.id === providerId) : !available.length));
  const modelOption = providerConfig?.models.find(item => item.value === (model || providerConfig.defaultModel));
  const api = useCallback<Api>(async <T,>(tool: string, args?: Record<string, unknown>) => host.call<T>(tool, args), [host]);
  const invalidate = useCallback((target: string) => {
    const prefix = ['chrona-module', host.moduleId, host.hash];
    void query.invalidateQueries({ queryKey: [...prefix, 'list'] });
    void query.invalidateQueries({ queryKey: [...prefix, 'read', makeRead(target)] });
  }, [query, host.moduleId, host.hash]);
  const markRead = useCallback(async (target: string, replyId: string) => {
    if (selection.current !== target || document.visibilityState !== 'visible') return;
    await api('mark-read', { id: target, replyId });
    invalidate(target);
  }, [api, invalidate]);
  useModuleEvent('conversation.output', event => {
    const payload = event.payload as { id: string; runId: string; after: number; sequence: number; from: number; text: string } | undefined;
    if (!payload || payload.id !== id) return;
    const { runId, sequence, after, from, text } = payload;
    const current = snapshotRun;
    if (!current || current.runId !== runId) return;
    const previous = streamRef.current;
    const cached = previous?.id === id && previous.runId === runId && previous.sequence > (current.outputSequence ?? 0) ? previous : undefined;
    const last = cached?.sequence ?? current.outputSequence ?? 0;
    if (last >= sequence) return;
    const prior = cached?.text ?? current.liveReply ?? '';
    if (last !== after || from < 0 || from > prior.length) { void read.refetch(); return; }
    const next = { id, runId, sequence, text: prior.slice(0, from) + text };
    streamRef.current = next;
    setStream(next);
  });
  useModuleEvent('conversation.updated', event => {
    const payload = event.payload as { id?: string } | undefined;
    const target = payload?.id;
    if (typeof target !== 'string') return;
    const filter = { queryKey: [...base, 'read', makeRead(target)], exact: true };
    if (target === id) void query.invalidateQueries(filter);
    if ((payload as { list?: boolean }).list) void query.invalidateQueries({ queryKey: [...base, 'list'] });
  });
  function cache(row: Conversation) {
    query.setQueryData<Conversation>([...base, 'read', makeRead(row.id)], previous => {
      if (previous && (previous.revision > row.revision || previous.revision === row.revision && (previous.updatedAt ?? '') > (row.updatedAt ?? ''))) return previous;
      return row;
    });
    invalidate(row.id);
  }
  const execute = useIdempotentMutation<Conversation>('execute', {
    requestKeyField: 'key', retry: false,
    isSettled(value, args) { return settled(value.operations.find(op => op.key === args.key)?.status); },
    onSuccess(value) { cache(value); },
  });
  const create = useIdempotentMutation<Conversation>('create', { requestKeyField: 'requestKey', retry: false });
  const unresolvedCreation = create.pendingReceipts[0]?.args;
  function select(target = '') {
    selection.current = target;
    if (!target) { setNewWorkspace(undefined); setNewModel(undefined); }
    const url = new URL(location.href);
    if (target) url.searchParams.set('conversation', target);
    else url.searchParams.delete('conversation');
    url.searchParams.delete('new');
    host.navigate(url.pathname + url.search, target === id || !id && !!target);
    onSelect(target);
    setError('');
  }
  async function action(scope: string, fn: () => Promise<void>) {
    if (locks.current.has(scope)) return;
    locks.current.add(scope);
    setPending(prev => ({ ...prev, [scope]: true }));
    setError('');
    try { await fn(); }
    catch (failure) {
      console.error(JSON.stringify({ component: 'chat', event: 'page_action_failed', scope, error: String(failure) }));
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      locks.current.delete(scope);
      setPending(prev => {
        const next = { ...prev };
        delete next[scope];
        return next;
      });
    }
  }
  async function ensureConversation(selectCreated = true) {
    if (conversation) return conversation;
    if (id) throw new Error(t('正在读取对话…'));
    if (!creating.current) {
      const original = unresolvedCreation ?? { ...(activeProvider ? { providerId: activeProvider } : {}),
        ...(newWorkspace?.projectId ? { projectId: newWorkspace.projectId } : newWorkspace ? { workspace: { path: newWorkspace.binding.path } } : {}) };
      creating.current = create.mutateAsync(original).then(row => {
        cache(row);
        if (selectCreated && !selection.current) select(row.id);
        return row;
      }).finally(() => { creating.current = undefined; });
    }
    return creating.current;
  }
  async function saveSettings(target: Conversation, settings: Settings, manualTools = false) {
    const updated = await api('draft', { id: target.id, revision: target.revision, patch: JSON.stringify({ settings, ...(manualTools ? { autoTools: false } : {}) }) });
    cache(updated);
    return updated;
  }
  function chosenModel(choice: Pick<Settings, 'providerId' | 'model' | 'thinking'>) {
    if (!conversation && !id) { setNewModel(choice); closePanel(); return; }
    if (!conversation) return;
    void action(`settings:${id}`, async () => {
      await saveSettings(conversation, { ...conversation.settings, ...choice });
      closePanel();
    });
  }
  function chooseThinking(value: string) {
    if (value === thinking) return;
    if (!id) { setNewModel({ providerId, model, thinking: value }); return; }
    if (conversation) void action(`settings:${id}`, async () => {
      await saveSettings(conversation, { ...conversation.settings, thinking: value });
    });
  }
  function receiptStatus(row: Conversation, key: string) {
    const operation = row.operations.find(item => item.key === key);
    if (operation?.status === 'failed' || operation?.status === 'rejected') {
      submittedDrafts.current.delete(key);
      throw new Error(operation.recoveryNotice ?? operation.error ?? t('失败'));
    }
    return operation?.status;
  }
  const settleDraft = useCallback((command: Command) => {
    if (command.kind !== 'send' && command.kind !== 'message') return;
    const submitted = submittedDrafts.current.get(command.key);
    submittedDrafts.current.delete(command.key);
    const current = draftEdits.current.get(command.id);
    if (submitted ? current === submitted.edit : !current && wasSubmitted(command.id, command.key)) editDraft(command.id, '');
  }, [editDraft, wasSubmitted]);
  async function executeCommand(command: Command) {
    const result = await execute.mutateAsync(command);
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
  function control(kind: string, input: Record<string, unknown>, scope: string) {
    if (!id) return;
    void action(scope, () => executeCommand({ id, key: crypto.randomUUID(), kind, input }));
  }
  const unknown = pendingReceipts.filter(receipt => receipt.args.id === id && !settled(conversation?.operations.find(op => op.key === receipt.requestKey)?.status));
  for (const operation of conversation?.operations ?? []) {
    if (!operation.input || operation.key.startsWith('channel:') || !['prepared', 'unknown', 'unconfirmed'].includes(operation.status)) continue;
    if (unknown.some(receipt => receipt.requestKey === operation.key)) continue;
    const scope = operation.kind === 'send' ? sendScope : operation.kind === 'message' ? `message:${operation.key}` : operation.kind === 'answer' ? `answer:${operation.input.questionId}` : `${operation.kind === 'revoke-tool-allowances' ? 'revoke' : operation.kind}:${id}`;
    if (pending[scope] || (scope === sendScope && pending['send:'])) continue;
    unknown.push({ requestKey: operation.key, tool: 'execute', args: { id, key: operation.key, kind: operation.kind, input: operation.input } });
  }
  useEffect(() => {
    if (selection.current === id) return;
    selection.current = id;
    closePanel();
    setError('');
  }, [id]);
  const sendUnknown = unknown.some(receipt => receipt.args.kind === 'send' || receipt.args.kind === 'message');
  function getDraft() {
    const edit = draftEdits.current.get(id);
    if (previews.some(preview => preview.conversationId === id && preview.draftEdit === edit)) return '';
    const savedDraft = readDraft(id, conversation?.draft);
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
  const startingSend = !activeRunId && (!!pending[sendScope] || !!pending['send:']);
  const stopUnknown = unknown.some(receipt => receipt.args.kind === 'stop');
  const stopping = !!(active?.stopRequested || pending[`stop:${id}`] || stopUnknown);
  const sendBlocked = stopping || remoteOffline || (workspace?.locality === 'remote' && !catalog.data) || (!id && !!unresolvedCreation) || startingSend || !!pending[`upload:${id}`] || !!pending['upload:'] || (!activeRunId && sendUnknown) || !!(id && !conversation) || !!(active && !activeRunId);
  const requiresText = !conversation?.attachments.length || !!active;
  function send() {
    const draft = getDraft();
    if (sendBlocked || locks.current.has(`stop:${id}`) || (requiresText && !draft.trim())) return;
    if (id && !providerId && !active) { chooseModel(); return; }
    const key = crypto.randomUUID();
    let draftEdit = draftEdits.current.get(id);
    const editorVersion = draftEdit ?? 0;
    if (activeRunId && draftCommandLock.current.get(id) === editorVersion) return;
    if (activeRunId) draftCommandLock.current.set(id, editorVersion);
    void action(activeRunId ? `message:${key}` : sendScope, async () => {
      const preview = { id: key, role: 'user', text: draft, runId: activeRunId, attachments: activeRunId ? undefined : conversation?.attachments, conversationId: id, draftEdit };
      setPreviews(prev => [...prev, preview]);
      try {
        if (activeRunId) {
          markSubmitted(id, key);
          submittedDrafts.current.set(key, { edit: draftEdit });
          await executeCommand({ id, key, kind: 'message', input: { text: draft, runId: activeRunId } });
          return;
        }
        let target = await ensureConversation(false);
        if (!id) {
          const useCreated = !selection.current;
          const newerEdit = draftEdits.current.get(id) !== draftEdit;
          if (useCreated && newerEdit) {
            editDraft(target.id, storedDraft(id) ?? '');
            draftEdit = undefined;
          } else {
            draftEdit = editDraft(target.id, draft);
          }
          if (!newerEdit || useCreated) editDraft(id, '');
          setPreviews(prev => prev.map(item => item.id === key ? { ...item, conversationId: target.id, draftEdit } : item));
          if (useCreated) select(target.id);
        }
        if (!id && newModel) target = await saveSettings(target, { ...target.settings, ...newModel });
        if (!target.settings.providerId && !target.active) {
          if (selection.current === target.id) chooseModel();
          return;
        }
        const command = { id: target.id, key, kind: 'send', input: { snapshot: { draft, revision: target.revision, attachmentIds: target.attachments.map(file => file.id), settings: target.settings } } };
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
    const draft = getDraft();
    void action('create', async () => {
      const row = await ensureConversation();
      if (draft && !storedDraft(row.id)) editDraft(row.id, draft);
      if (storedDraft('') === draft) editDraft('', '');
    });
  }
  function upload(files: File[]) {
    if (!files.length) return;
    if (active) return setError(t('本轮执行中，无法添加图片。请在结束后重试。'));
    if (locks.current.has(sendScope) || locks.current.has('send:') || locks.current.has(`upload:${id}`) || locks.current.has('upload:')) {
      return setError(t('正在发送或上传，请稍后再添加图片。'));
    }
    void action(`upload:${id}`, async () => {
      const oversized = files.find(file => file.size > 2 * 1024 * 1024);
      if (oversized) throw new Error(t('{0} 超过 2 MiB', oversized.name));
      const target = await ensureConversation();
      if (!id && selection.current === target.id) {
        editDraft(target.id, readDraft(''));
        editDraft('', '');
      }
      if (!id && newModel) await saveSettings(target, { ...target.settings, ...newModel });
      for (const file of files) {
        cache(await host.uploadFile<Conversation>(`chat/${target.id}`, file));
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
      if (selection.current === target) select();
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
    select();
    setNewWorkspace({ projectId: project.id, binding: project.binding, providerId: project.defaults?.providerId });
    setNewModel(project.defaults?.providerId ? { providerId: project.defaults.providerId, model: project.defaults.model ?? '', thinking: project.defaults.thinking ?? '' } : undefined);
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
  const localPreviews = previews.filter(item => item.conversationId === id && !failed.has(item.id));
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
  return { id, list, read, catalog, projectList, conversation: visibleConversation, active, getDraft, subscribeDraft, workspace, projects, eligible, providerId, model,
    providerConfig, remoteOffline, modelLabel: modelOption?.label, effort: modelOption?.effort, thinking, chooseThinking,
    telemetry: providerTelemetry(conversation), api, action, pending, error: error || (unsaved.has(id) ? t('草稿未能保存，刷新页面会丢失本次编辑。') : ''), setError,
    unresolvedCreation, unknown, stopUnknown, stopping, startingSend, sendBlocked, requiresText, send, select, edit, editDraft, deleteConversation, resetContext,
    saveSettings, chosenModel, control, checkReceipt, checkCreation, upload, detach, changeProject, selectProject,
    setNewWorkspace, setNewModel, contentUrl, openFileLink, editProjectArchive, rows, localPreviews, markRead };
}
