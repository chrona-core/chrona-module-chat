import { afterEach, expect, spyOn, test } from 'bun:test';
import { readdirSync } from 'node:fs';
import fc from 'fast-check';
import { ModelError } from '../Chrona/packages/app-sdk/helpers';
import { observationChat, runRead } from './test-support/observation-chat';
import type { Catalog, Conversation, ConversationSummary, Project } from './view-types';

type Chat = Awaited<ReturnType<typeof observationChat>>;
type Scope = { enabled: boolean; epoch: string; revision: number; startCursor: string; enabledAt: string | null };
type ObjectRef = { kind: string; id: string; revision?: number };
type Event = {
  id: string; cursor: string; kind: string; scopeRevision: number; object: ObjectRef;
  origin: { rootId: string; runId?: string; parentId?: string }; content?: { text: string }; retracts?: string[];
};
type Feed = { source: { moduleId: string; hash: string; epoch: string }; events: Event[]; nextCursor: string; hasMore: boolean; scopeRevision: number; coverage: { complete: boolean; gap?: string } };
type Inventory = { objects: ObjectRef[]; snapshotToken: string; highWaterCursor: string };
type Read = Conversation & { mindUpdates: unknown[] };
const fixtures: Chat[] = [];
const scope = (chat: Chat, args?: Record<string, unknown>) => chat.json<Scope>('observation-scope', args);
const feed = (chat: Chat, args?: Record<string, unknown>) => chat.json<Feed>('observations', args);
const inventory = (chat: Chat, args?: Record<string, unknown>) => chat.json<Inventory>('observation-inventory', args);
const read = (chat: Chat, id: string, cached = true) => chat.json<Read>('read', { id, cached, observe: true });
const message = (id: string, key: string) => ({ kind: 'message', id: JSON.stringify([id, key]) });
const agentRuns = (chat: Chat) => chat.calls.filter(call => call.target === 'agent.run');
const kernel = { kind: 'kernel' } as const;

async function fixture(moduleId = 'fixture-chat') {
  const chat = await observationChat(moduleId);
  fixtures.push(chat);
  return chat;
}
afterEach(() => { for (const chat of fixtures.splice(0)) chat.close(); });

test('[CHAT-002] catalog discovers paginated Providers and tools and isolates model directory failures', async () => {
  const chat = await fixture();
  const pi = chat.providers[0]!;
  const provider = (id: string, queries: string[], available = true) => ({ ...pi, id, name: id, available, inspections: queries.map(query => ({ query, scope: 'provider', version: 1 })) });
  const first = [provider('pi', ['models']), provider('remote-offline-pi', ['models', 'environment'], false), provider('untyped', [])];
  const second = [provider('invalid', ['models']), provider('repeating', ['models']), provider('unavailable', ['models']), provider('many', ['models'])];
  chat.directoryPages.set('agent.providers', args => args.cursor ? { items: second, nextCursor: null } : { items: first, nextCursor: 'providers-next' });
  chat.directoryPages.set('modules.list', args => args.cursor ? { items: [{ id: 'files-id', name: 'files' }] } : { items: [], nextCursor: 'modules-next' });
  const fileTool = { moduleId: 'files-id', tool: 'read' };
  chat.directoryPages.set('modules.tools', args => {
    expect(args).toMatchObject({ audience: 'user', detail: true });
    return args.cursor ? { items: [{ target: fileTool }, { target: 'files.read' }] } : { items: [{ target: 'settings.get' }], nextCursor: 'tools-next' };
  });
  const model = (id: string, effort = null as null | { options: string[]; default: string }) => ({ id, label: id, effort });
  chat.inspections.set('pi:models', args => args.cursor ? { defaultModel: 'first', nextCursor: null, models: [model('second')] } :
    { defaultModel: 'first', nextCursor: 'second-page', models: [model('first', { options: ['low', 'high'], default: 'low' })] });
  chat.inspections.set('invalid:models', () => ({ defaultModel: 1, models: [] }));
  chat.inspections.set('repeating:models', () => ({ defaultModel: null, nextCursor: 'repeat', models: [model('repeat')] }));
  chat.inspections.set('unavailable:models', () => { throw new Error('Fixture directory unavailable'); });
  let pages = 0;
  chat.inspections.set('many:models', args => {
    expect(args.cursor).toBe(pages === 0 ? undefined : String(pages));
    pages++;
    return { defaultModel: null, nextCursor: String(pages), models: [model(`page-${pages}`)] };
  });
  const catalog = await chat.json<Catalog>('catalog');
  expect(catalog.providers.map(provider => provider.id)).toEqual([...first, ...second].map(provider => provider.id));
  expect(catalog.tools.map(tool => [tool.target, tool.module, tool.name])).toEqual([['settings.get', 'settings', 'get'], [fileTool, 'files', 'read']]);
  expect(catalog.projects).toEqual([]);
  expect(catalog.configs.pi).toEqual({ defaultModel: 'first', warning: '', models: [
    { value: 'first', label: 'first', effort: { options: ['low', 'high'], default: 'low' } }, { value: 'second', label: 'second', effort: null },
  ] });
  expect(catalog.configs['remote-offline-pi']).toMatchObject({ offline: true, environment: { locality: 'remote', hostId: 'offline' }, models: [] });
  expect(catalog.configs.untyped).toEqual({ defaultModel: null, models: [], warning: '' });
  expect(catalog.configs.invalid).toMatchObject({ models: [], warning: '模型目录分页无效' });
  expect(catalog.configs.repeating).toMatchObject({ models: [], warning: '模型目录分页游标重复' });
  expect(catalog.configs.unavailable).toMatchObject({ models: [], warning: 'Fixture directory unavailable' });
  expect(catalog.configs.many?.models).toHaveLength(50);
  expect(catalog.configs.many?.warning).toContain('前 50 页');
  expect(pages).toBe(50);
  const inspected = chat.calls.filter(call => call.target === 'agent.inspect');
  expect(inspected.some(call => ['remote-offline-pi', 'untyped'].includes(String(call.args.providerId)))).toBe(false);
});

test('[CHAT-002] catalog rejects a repeated Provider cursor before requesting another page', async () => {
  const chat = await fixture();
  let requests = 0;
  chat.directoryPages.set('agent.providers', () => {
    if (++requests > 2) throw Error('unexpected extra page');
    return { items: [], nextCursor: 'same-page' };
  });
  await expect(chat.tool('catalog')).rejects.toThrow('Directory cursor did not advance');
  expect(requests).toBe(2);
});

test('[CHAT-003] list sorts pinned and recent summaries and projects waiting, running and failed states', async () => {
  const chat = await fixture();
  const list = () => chat.json<{ items: ConversationSummary[] }>('list');
  expect(await list()).toEqual({ items: [] });
  const pinned = await chat.create('pinned-thread');
  await chat.json('edit', { id: pinned.id, patch: JSON.stringify({ pinned: true, title: 'Pinned thread' }) });
  await chat.json('draft', { id: pinned.id, revision: pinned.revision, patch: JSON.stringify({ draft: 'unsent text' }) });
  const waiting = await chat.send(await chat.create('waiting-thread'), 'waiting-request', 'Please ask before proceeding');
  const waitingRun = waiting.active!.runId!;
  const interaction = chat.holdNext('agent.read');
  const refreshing = read(chat, waiting.id, false);
  expect((await interaction.started).args.runId).toBe(waitingRun);
  interaction.release({ ...runRead(waitingRun), interactions: [{ id: 'decision', status: 'pending' }] });
  await refreshing;
  await Bun.sleep(2);
  const running = await chat.send(await chat.create('running-thread'), 'running-request', 'Currently running');
  await Bun.sleep(2);
  const failed = await chat.send(await chat.create('failed-thread'), 'failed-request', 'Cannot finish');
  const failedRun = failed.active!.runId!;
  chat.runReads.set(failedRun, runRead(failedRun, 'failed'));
  await read(chat, failed.id, false);

  const before = chat.calls.length;
  const { items } = await list();
  expect(items.map(({ id, pinned, messageCount, runState }) => ({ id, pinned, messageCount, runState }))).toEqual([
    { id: pinned.id, pinned: true, messageCount: 0, runState: undefined },
    { id: failed.id, pinned: false, messageCount: 2, runState: 'error' },
    { id: running.id, pinned: false, messageCount: 1, runState: 'running' },
    { id: waiting.id, pinned: false, messageCount: 1, runState: 'waiting' },
  ]);
  expect(items[0]!.title).toBe('Pinned thread');
  for (const item of items) {
    for (const field of ['messages', 'draft', 'attachments', 'active', 'operations', 'context', 'deliveries', 'settings']) {
      expect(item).not.toHaveProperty(field);
    }
  }
  expect(chat.calls).toHaveLength(before);
});

test('[CHAT-004] create requests bind the selected workspace and survive reopening without reviving deletions', async () => {
  let chat = await fixture();
  const create = (requestKey: string, extra = {}) => chat.json<Conversation>('create', { requestKey, providerId: 'pi', emptyTools: true, ...extra });
  const workspace = { path: '/workspace/project/.' };
  const binding = { path: '/workspace/project', hostId: 'local', hostName: 'Fixture', locality: 'local' };
  chat.providers[0]!.inspections = ['directories', 'environment'].map(query => ({ query, scope: 'provider', version: 1 }));
  chat.inspections.set('pi:environment', () => binding);
  chat.inspections.set('pi:directories', args => {
    expect(args).toEqual(workspace);
    return { currentPath: binding.path, entries: [], roots: [] };
  });
  const first = await create('stable-create');
  expect(first.workspace).toBeUndefined();
  expect(await create('stable-create')).toEqual(first);
  for (const key of ['', ' ', 'x'.repeat(129)]) await expect(create(key)).rejects.toThrow('稳定requestKey');
  await expect(create('stable-create', { emptyTools: false })).rejects.toThrow('不能更改工具模式');
  const temporary = await create('temporary', { workspace });
  expect(temporary.workspace).toEqual({ ...binding, projectId: null });
  const project = await chat.json<Project>('project', { action: 'create', conversationId: temporary.id });
  const grouped = await create('in-project', { projectId: project.id });
  expect(grouped.workspace).toEqual({ ...binding, projectId: project.id });
  await expect(create('both', { projectId: project.id, workspace })).rejects.toHaveProperty('code', 'invalid');
  await expect(chat.tool('create', { requestKey: 'delegated', providerId: 'pi', emptyTools: true, workspace }, { kind: 'owner' }, { executionRunId: 'delegated' }))
    .rejects.toHaveProperty('code', 'forbidden');
  expect(await chat.json('delete', { id: first.id, confirmed: true })).toEqual({ deleted: first.id });
  chat.stop();
  chat = await observationChat(chat.self.moduleId, chat.directory);
  fixtures.push(chat);
  expect(await create('in-project', { projectId: project.id })).toEqual(grouped);
  await expect(create('stable-create')).rejects.toThrow('会话已删除');
  expect((await create('new-after-delete')).id).not.toBe(first.id);
});

test('[CHAT-007] directory browsing keeps the selected node, canonical path and hidden-directory option', async () => {
  const chat = await fixture();
  const pi = chat.providers[0]!;
  const remote = { ...pi, id: 'remote-fixture-pi' };
  chat.providers.push(remote);
  const browse = (providerId: string, values = {}) => chat.json('browse-directories', { providerId, ...values });
  await expect(browse('missing')).rejects.toHaveProperty('code', 'not_found');
  await expect(browse(pi.id)).rejects.toThrow('目录浏览不可用');
  for (const provider of [pi, remote]) {
    provider.inspections = [{ query: 'directories', scope: 'provider', version: 1 }];
    const root = `/fixture/${provider.id}`;
    const base = { currentPath: `${root}/project`, parentPath: root, roots: [{ label: provider.id, path: root }], entries: [], truncated: false };
    chat.inspections.set(`${provider.id}:directories`, args => {
      expect(args.path).toBe(`${root}/project/.`);
      return args.includeHidden ? { ...base, entries: [{ name: '.hidden', path: `${root}/project/.hidden` }] } : base;
    });
    expect(await browse(provider.id, { path: `${root}/project/.`, includeHidden: false })).toEqual(base);
    expect(await browse(provider.id, { path: `${root}/project/.`, includeHidden: true })).toMatchObject({ entries: [{ name: '.hidden' }] });
  }
  remote.available = false;
  await expect(browse(remote.id)).rejects.toThrow('目录浏览不可用');
  chat.inspections.set('pi:directories', () => ({ currentPath: false }));
  await expect(browse(pi.id)).rejects.toThrow('目录响应无效');
  await expect(chat.tool('browse-directories', { providerId: pi.id }, { kind: 'owner' }, { executionRunId: 'delegated' }))
    .rejects.toHaveProperty('code', 'forbidden');
});

test('[CHAT-008] [CHAT-009] project identity is node plus canonical directory, with explicit defaults and removal', async () => {
  const chat = await fixture();
  const pi = chat.providers[0]!;
  pi.inspections = ['directories', 'environment'].map(query => ({ query, scope: 'provider', version: 1 }));
  const remote = { ...pi, id: 'remote-other-pi' };
  chat.providers.push(remote);
  const path = '/workspace/project';
  const local = { path, hostId: 'local', hostName: 'Local', locality: 'local' };
  chat.inspections.set('pi:environment', () => local);
  chat.inspections.set(`${remote.id}:environment`, () => ({ ...local, hostId: 'other', hostName: 'Other', locality: 'remote' }));
  for (const provider of [pi, remote]) chat.inspections.set(`${provider.id}:directories`, () => ({ currentPath: path, entries: [], roots: [] }));
  const project = (action: string, args = {}) => chat.json<Project>('project', { action, ...args });
  const list = () => chat.json<{ items: Project[] }>('project', { action: 'list' });
  const temporary = await chat.json<Conversation>('create', { requestKey: 'ungrouped', providerId: pi.id, workspace: { path } });
  expect(temporary.workspace?.projectId).toBeNull();
  expect(await list()).toEqual({ items: [] });
  const home = await project('create', { conversationId: temporary.id, name: 'Local project' });
  expect(home.binding).toEqual(local);
  expect((await read(chat, temporary.id)).workspace?.projectId).toBe(home.id);
  expect(await project('create', { providerId: pi.id, path, name: 'Should not rename' })).toEqual(home);
  const other = await project('create', { providerId: remote.id, path, name: 'Other project' });
  expect(other).toMatchObject({ binding: { path, locality: 'remote', hostId: 'other' } });
  expect(other.id).not.toBe(home.id);
  const defaults = { providerId: pi.id, model: 'fixture/model', thinking: 'low', tools: ['settings.get'] };
  const update = (values: Record<string, unknown>) => project('update', { id: home.id, ...values });
  for (const values of [{ name: ' ' }, { name: 'a'.repeat(121) }, { defaults: { ...defaults, providerId: remote.id } },
    { defaults: { tools: ['bad'] } }, { defaults: { tools: ['settings.get', 'settings.get'] } }]) {
    await expect(update(values)).rejects.toHaveProperty('code', 'invalid');
  }
  expect(await update({ name: 'Pinned project', pinned: true, defaults })).toMatchObject({ name: 'Pinned project', pinned: true, defaults });
  expect((await list()).items.map(item => item.id)).toEqual([home.id, other.id]);
  expect(await update({ archived: true })).toMatchObject({ archived: true });
  await expect(chat.json('create', { requestKey: 'archived-project', projectId: home.id })).rejects.toThrow('项目不可用');
  expect(await update({ archived: false })).toMatchObject({ archived: false });
  const created = await chat.json<Conversation>('create', { requestKey: 'project-defaults', projectId: home.id, emptyTools: true });
  expect(created.settings).toMatchObject({ providerId: pi.id, model: defaults.model, thinking: defaults.thinking });
  const send = (key: string) => chat.json<Conversation>('execute', { id: created.id, key, kind: 'send', input: '{}' });
  const draft = 'Use the project working directory';
  await chat.json('draft', { id: created.id, revision: created.revision, patch: JSON.stringify({ draft }) });
  pi.available = false;
  expect(await send('offline-project')).toMatchObject({ active: null, draft, operations: [{ status: 'rejected', error: expect.stringContaining('当前不可用') }] });
  pi.available = true;
  chat.inspections.set('pi:environment', () => ({ ...local, locality: 'remote', hostId: 'other' }));
  expect((await send('wrong-node-project')).operations.at(-1)).toMatchObject({ status: 'rejected', error: expect.stringContaining('绑定的执行节点') });
  expect((await read(chat, created.id)).draft).toBe(draft);
  expect(agentRuns(chat)).toEqual([]);
  chat.inspections.set('pi:environment', () => local);
  expect((await send('selected-node-project')).active?.runId).toBeDefined();
  expect(agentRuns(chat)).toHaveLength(1);
  expect(agentRuns(chat)[0]!.args).toMatchObject({ cwd: path, providerId: pi.id, prompt: draft, providerOptions: { model: defaults.model, thinking: defaults.thinking } });
  await expect(project('remove', { id: home.id })).rejects.toHaveProperty('code', 'invalid');
  expect(await project('remove', { id: home.id, confirmed: true })).toEqual({ id: home.id });
  expect(await read(chat, temporary.id)).toMatchObject({ workspace: { ...local, projectId: null }, archived: false });
  const recreated = await project('create', { conversationId: temporary.id });
  expect(recreated.id).not.toBe(home.id);
  expect(await project('remove', { id: recreated.id, confirmed: true, archiveConversations: true })).toEqual({ id: recreated.id });
  expect(await read(chat, temporary.id)).toMatchObject({ workspace: { ...local, projectId: null }, archived: true });
  expect(await list()).toEqual({ items: [other] });
});

test('[CHAT-006] default Provider settings distinguish automatic, offline, removed and non-conversation providers', async () => {
  const chat = await fixture();
  const [pi] = chat.providers;
  const remote = { ...pi!, id: 'remote-review-pi', name: 'Review · Pi', available: false };
  const oneShot = { ...pi!, id: 'single', name: 'Single', capabilities: { conversation: false, images: false } };
  chat.providers.push(remote, oneShot);
  const settings = (provider?: string) => chat.tool('settings', provider === undefined ? {} : { action: 'validate', values: { defaultProvider: provider } });
  const create = (requestKey: string) => chat.json<Conversation>('create', { requestKey, emptyTools: true });
  expect(await settings()).toMatchObject({ version: 1, values: { defaultProvider: '', channelToolMode: 'none', channelTools: '' }, sections: [{ fields: [{ options: [
    { value: pi!.id, description: '当前在线' }, { value: remote.id, description: '当前离线' },
  ] }] }, { id: 'channel-tools' }] });
  expect((await create('only-online')).settings.providerId).toBe(pi!.id);
  for (const invalid of ['Bad ID', 'unknown', oneShot.id]) await expect(settings(invalid)).rejects.toHaveProperty('code', 'invalid');
  await expect(chat.tool('settings', { action: 'reset' })).rejects.toHaveProperty('code', 'invalid');
  await expect(chat.tool('settings', { action: 'write', values: { defaultProvider: remote.id } }, { kind: 'owner' }, { executionRunId: 'delegated' }))
    .rejects.toHaveProperty('code', 'forbidden');
  expect(await settings(remote.id)).toMatchObject({ values: { defaultProvider: remote.id } });
  expect((await create('not-yet-published')).settings.providerId).toBe(pi!.id);
  chat.params.defaultProvider = remote.id;
  expect((await create('offline-configured')).settings.providerId).toBe(remote.id);
  chat.providers.splice(chat.providers.indexOf(remote), 1);
  expect(await settings()).toMatchObject({ values: { defaultProvider: remote.id }, sections: [{ fields: [{ options: [
    { value: pi!.id }, { value: remote.id, description: '未注册' },
  ] }] }, { id: 'channel-tools' }] });
  expect((await create('removed-configured')).settings.providerId).toBe('');
  expect(await settings('')).toMatchObject({ values: { defaultProvider: '' } });
  delete chat.params.defaultProvider;
  expect((await create('auto-restored')).settings.providerId).toBe(pi!.id);
  chat.providers.push({ ...remote, available: true });
  expect((await create('two-online')).settings.providerId).toBe('');
  for (const provider of chat.providers) provider.available = false;
  expect((await create('none-online')).settings.providerId).toBe('');
});

test('[CHAT-011] draft revision fences other windows and only the user can change next-turn settings', async () => {
  const chat = await fixture();
  const conversation = await chat.create('draft-revision');
  const settings = { providerId: 'pi', model: 'fixture/model', thinking: 'high', tools: ['settings.get'] };
  const request = (revision: number, patch: Record<string, unknown>) => ({ id: conversation.id, revision, patch: JSON.stringify(patch) });
  const draft = (revision: number, patch: Record<string, unknown>) => chat.json<Conversation>('draft', request(revision, patch));
  const revision = conversation.revision;
  const saved = await draft(revision, { draft: 'Newest draft', settings });
  expect(saved).toMatchObject({ revision: revision + 1, draft: 'Newest draft', settings });
  await expect(draft(revision, { draft: 'Stale writer' })).rejects.toThrow('草稿已在其他窗口更新');
  for (const invalid of [{ ...settings, model: 1 }, { ...settings, tools: ['settings.get', 'settings.get'] }, { ...settings, confirmationTimeoutSeconds: 61 }]) {
    await expect(draft(saved.revision, { draft: 'Should not persist', settings: invalid })).rejects.toThrow();
  }
  await expect(chat.tool('draft', request(saved.revision, { settings: { ...settings, tools: [] } }), { kind: 'owner' }, { executionRunId: 'fixture-delegated-run' }))
    .rejects.toHaveProperty('code', 'forbidden');
  expect(await read(chat, conversation.id)).toMatchObject({ revision: saved.revision, draft: saved.draft, settings });
  expect(agentRuns(chat)).toEqual([]);
  await chat.json('execute', { id: conversation.id, key: 'send-saved-draft', kind: 'send', input: '{}' });
  expect(agentRuns(chat)).toHaveLength(1);
  expect(agentRuns(chat)[0]!.args).toMatchObject({ prompt: saved.draft, providerId: 'pi', providerOptions: { model: settings.model, thinking: settings.thinking }, tools: ['settings.get'] });
});

test('[CHAT-095] page mutations return only their receipt and keep the original request and read window', async () => {
  const chat = await fixture();
  const { id, revision, settings } = await chat.create('page-receipts');
  const draft = { id, revision, receiptOnly: true, patch: JSON.stringify({ draft: 'Original text', settings, autoTools: false }) };
  expect(await chat.json('draft', draft)).toEqual({ id, revision: revision + 1, autoTools: false });
  await expect(chat.json('draft', draft)).rejects.toThrow('草稿已在其他窗口更新');
  const send = { id, key: 'original', kind: 'send', input: {} };
  const receipt = { id, operations: [{ key: send.key, kind: send.kind, status: 'succeeded' }] };
  expect(await chat.json('execute', { ...send, receiptOnly: true })).toEqual(receipt);
  const legacy = await chat.json<Conversation>('execute', send);
  expect(legacy).toMatchObject({ messages: [{ text: 'Original text' }], active: { key: send.key } });
  const refused = await chat.json('execute', { ...send, key: 'busy', receiptOnly: true });
  expect(refused).toEqual({ id, operations: [{ key: 'busy', kind: 'send', status: 'rejected', error: expect.any(String) }] });
  expect(await chat.json('execute', { ...send, receiptOnly: true })).toEqual(receipt);
  expect(agentRuns(chat)).toHaveLength(1);
  expect(await chat.json('draft', { ...draft, revision: legacy.revision })).toEqual({ id, revision: legacy.revision + 1, autoTools: false });
  expect(await read(chat, id)).toMatchObject({ messages: legacy.messages, window: { total: 1 }, draft: 'Original text' });
});

test('[CHAT-014] metadata changes keep history and confirmed reset starts a new provider context', async () => {
  const chat = await fixture();
  const conversation = await chat.create('context-reset');
  const edit = (patch: Record<string, unknown>) => chat.json<Conversation & { contextNotice?: string }>('edit', { id: conversation.id, patch: JSON.stringify(patch) });
  for (const patch of [{ title: ' ' }, { title: 'a'.repeat(121) }, { pinned: 'true' }, { archived: 1 }]) {
    await expect(edit(patch)).rejects.toThrow();
  }
  const metadata = { title: 'Original thread', pinned: true, archived: true };
  expect(await edit(metadata)).toMatchObject(metadata);
  expect(await chat.json('list')).toMatchObject({ items: [{ id: conversation.id, ...metadata }] });
  expect(await edit({ archived: false })).toMatchObject({ archived: false, pinned: true });
  const gate = chat.holdNext('agent.run');
  const sending = chat.send(conversation, 'original-turn', 'Original message');
  await gate.started;
  gate.release(Promise.reject(new ModelError('unknown', 'admission response lost')));
  expect((await sending).operations).toMatchObject([{ status: 'unknown' }]);
  await expect(edit({ newContext: true, confirmed: true })).rejects.toThrow('不能切换上下文');
  const running = await chat.json<Read>('read', { id: conversation.id });
  const runId = running.active!.runId!;
  await expect(edit({ newContext: true, confirmed: true })).rejects.toThrow('不能切换上下文');
  chat.runReads.set(runId, runRead(runId, 'finished', 'Original answer'));
  const settled = await read(chat, conversation.id, false);
  expect(settled.context?.contextId).toBeDefined();
  expect(settled.messages).toMatchObject([{ role: 'user', text: 'Original message' }, { role: 'assistant', id: runId }]);
  expect(JSON.stringify(settled.messages[1]!.run)).toContain('Original answer');
  await expect(edit({ newContext: true })).rejects.toThrow('不能切换上下文');
  expect((await read(chat, conversation.id)).context).toEqual(settled.context);
  const reset = await edit({ newContext: true, confirmed: true });
  expect(reset).toMatchObject({ context: null, contextNotice: expect.stringContaining('旧 Provider 上下文不会续接'), title: metadata.title });
  expect(reset.messages).toEqual(settled.messages);
  const next = await chat.send(reset, 'new-turn', 'Next message');
  expect(agentRuns(chat).at(-1)!.args).not.toHaveProperty('contextId');
  expect(next.context?.contextId).toBeDefined();
  expect(next.context?.contextId).not.toBe(settled.context?.contextId);
});

test('[CHAT-015] confirmed deletion removes images, withdraws observations and fences the original create key', async () => {
  const chat = await fixture();
  const enabled = await scope(chat, { expectedRevision: 0, enabled: true });
  const conversation = await chat.create('deleted-creation');
  const other = await chat.create('other-creation');
  const bytes = { name: 'proof.png', mime: 'image/png', base64: 'iVBORw0KGgo=' };
  const upload = (id: string) => chat.json<Conversation>('upload', { id, ...bytes });
  const attached = await upload(conversation.id);
  const unaffected = await upload(other.id);
  expect(readdirSync(chat.contentDir).sort()).toEqual([`${attached.attachments[0]!.id}.png`, `${unaffected.attachments[0]!.id}.png`].sort());
  const ref = `chat/${conversation.id}/${attached.attachments[0]!.id}`;
  const otherRef = `chat/${other.id}/${unaffected.attachments[0]!.id}`;
  const remove = (confirmed: boolean) => chat.json('delete', { id: conversation.id, confirmed });
  await expect(remove(false)).rejects.toThrow('需要确认删除');
  expect(await chat.tool('attachment-content', { ref })).toEqual({ mime: bytes.mime, base64: bytes.base64 });
  const gate = chat.holdNext('agent.run');
  const send = chat.send(attached, 'to-be-withdrawn', 'Shared content to remove');
  const admission = await gate.started;
  gate.release(Promise.reject(new ModelError('unknown', 'admission reply lost')));
  expect((await send).operations).toMatchObject([{ status: 'unknown' }]);
  await expect(remove(true)).rejects.toThrow('暂不能删除');
  const running = await chat.json<Read>('read', { id: conversation.id });
  await expect(remove(true)).rejects.toThrow('暂不能删除');
  const runId = running.active!.runId!;
  chat.runReads.set(runId, runRead(runId, 'finished', 'Shared result to remove'));
  await read(chat, conversation.id, false);
  expect(agentRuns(chat)).toEqual([admission, admission]);
  const observed = await feed(chat, { sourceEpoch: enabled.epoch });
  expect(observed.events).toContainEqual(expect.objectContaining({ object: expect.objectContaining(message(conversation.id, 'to-be-withdrawn')) }));
  expect(await remove(true)).toEqual({ deleted: conversation.id });
  expect(readdirSync(chat.contentDir)).toEqual([`${unaffected.attachments[0]!.id}.png`]);
  await expect(read(chat, conversation.id)).rejects.toThrow();
  await expect(chat.tool('attachment-content', { ref })).rejects.toThrow();
  expect(await chat.tool('attachment-content', { ref: otherRef })).toEqual({ mime: bytes.mime, base64: bytes.base64 });
  const withdrawals = await feed(chat, { sourceEpoch: enabled.epoch, after: observed.nextCursor });
  expect(withdrawals.events).toContainEqual(expect.objectContaining({ kind: 'retract', object: { kind: 'conversation', id: conversation.id, revision: expect.any(Number) } }));
  expect(JSON.stringify(await feed(chat, { sourceEpoch: enabled.epoch }))).not.toContain('Shared content to remove');
  await expect(chat.create('deleted-creation')).rejects.toThrow('会话已删除');
  expect(await chat.json('list')).toMatchObject({ items: [{ id: other.id }] });
});

test('[CHAT-020] [CHAT-055] send preserves the original snapshot and reserves only its own conversation', async () => {
  const chat = await fixture();
  const pi = chat.providers[0]!;
  const first = await chat.create('uncertain-thread');
  const second = await chat.create('independent-thread');
  const execute = (id: string, key: string, input = {}) => chat.json<Conversation>('execute', { id, key, kind: 'send', input: JSON.stringify(input) });
  expect((await execute(first.id, 'empty')).operations.at(-1)).toMatchObject({ status: 'rejected', error: '请输入消息' });
  const uploaded = await chat.json<Conversation>('upload', { id: first.id, mime: 'image/png', name: 'fixture.png', base64: 'iVBORw0KGgo=' });
  pi.available = false;
  expect((await execute(first.id, 'offline')).operations.at(-1)).toMatchObject({ status: 'rejected', error: '请先选择可用的对话提供方' });
  pi.available = true;
  pi.capabilities.conversation = false;
  expect((await execute(first.id, 'not-conversation')).operations.at(-1)).toMatchObject({ status: 'rejected', error: '请先选择可用的对话提供方' });
  pi.capabilities.conversation = true;
  pi.capabilities.images = false;
  expect((await execute(first.id, 'no-images')).operations.at(-1)).toMatchObject({ status: 'rejected', error: '此提供方不支持图片' });
  pi.capabilities.images = true;
  expect(agentRuns(chat)).toEqual([]);
  const input = { snapshot: { draft: 'Original text', revision: uploaded.revision, attachmentIds: [uploaded.attachments[0]!.id],
    settings: { ...uploaded.settings, model: 'original-model', thinking: 'high' } } };
  const lost = chat.holdNext('agent.run');
  const original = execute(first.id, 'original-request', input);
  const accepted = await lost.started;
  expect(accepted.args).toMatchObject({ prompt: input.snapshot.draft, providerId: pi.id,
    attachments: [expect.stringMatching(/^chat\//)], providerOptions: { model: 'original-model', thinking: 'high' } });
  const reserved = await read(chat, first.id);
  expect(reserved.messages).toMatchObject([{ id: 'original-request', text: 'Original text', attachments: [{ id: uploaded.attachments[0]!.id }] }]);
  const newer = await chat.json<Conversation>('draft', { id: first.id, revision: reserved.revision, patch: JSON.stringify({ draft: 'Newer text' }) });
  lost.release(Promise.reject(new ModelError('unknown', 'reply lost')));
  expect((await original).operations.at(-1)).toMatchObject({ status: 'unknown', error: 'reply lost' });
  await expect(execute(first.id, 'original-request', { snapshot: { ...input.snapshot, draft: 'different' } })).rejects.toThrow('同一调用 key');
  expect((await execute(first.id, 'cannot-bypass')).operations.at(-1)).toMatchObject({ status: 'rejected', error: expect.stringContaining('已有未确认请求') });
  expect(agentRuns(chat)).toEqual([accepted]);
  const independent = await chat.send(second, 'independent-request', 'Can still proceed');
  expect(independent.active?.runId).toBeDefined();
  expect((await read(chat, first.id)).operations.find(operation => operation.key === 'original-request')?.status).toBe('unknown');
  const recovered = await execute(first.id, 'original-request', input);
  expect(agentRuns(chat).at(-1)).toEqual(accepted);
  expect(recovered.draft).toBe(newer.draft);
  expect(recovered.messages).toHaveLength(1);
  const runId = recovered.active!.runId!;
  chat.runReads.set(runId, runRead(runId, 'finished', 'Original response'));
  const settled = await read(chat, first.id, false);
  expect(settled.active).toBeNull();
  pi.revision = 'new-version';
  expect((await execute(first.id, 'next-request')).active?.runId).toBeDefined();
  expect(agentRuns(chat)).toHaveLength(4);
  expect(agentRuns(chat).at(-1)!.args).toMatchObject({ prompt: 'Newer text', contextId: recovered.context?.contextId });
});

test('[CHAT-024] controls keep the original Run and context and an unconfirmed stop keeps the Run occupied', async () => {
  const chat = await fixture();
  const conversation = await chat.create('controlled-thread');
  const args = (key: string, kind: string, input: Record<string, unknown>) => ({ id: conversation.id, key, kind, input: JSON.stringify(input) });
  const execute = (key: string, kind: string, input: Record<string, unknown>) => chat.json<Conversation>('execute', args(key, kind, input));
  expect((await execute('not-started', 'stop', {})).operations.at(-1)).toMatchObject({ status: 'rejected', error: '没有可控制的已知任务' });
  const sent = await chat.send(conversation, 'controlled-run', 'Wait for my answer');
  const runId = sent.active!.runId!, contextId = sent.context!.contextId!;
  chat.runReads.set(runId, { ...runRead(runId), interactions: [{ id: 'question', status: 'pending' }] });
  const waiting = await read(chat, conversation.id, false);
  expect(waiting.active?.interactions).toMatchObject([{ id: 'question', status: 'pending' }]);
  const answer = { questionId: 'question', runId, answer: { decision: 'submit', value: 'Proceed' } };
  for (const [kind, input] of [['answer', answer], ['revoke-tool-allowances', { contextId }]] as const) {
    await expect(chat.tool('execute', args('delegated', kind, input), { kind: 'owner' }, { executionRunId: 'delegated-run' })).rejects.toHaveProperty('code', 'forbidden');
  }
  expect((await execute('stale-run', 'answer', { ...answer, runId: 'another-run' })).operations.at(-1)).toMatchObject({ status: 'rejected', error: expect.stringContaining('原任务已变化') });
  expect((await execute('stale-context', 'revoke-tool-allowances', { contextId: 'another-context' })).operations.at(-1)).toMatchObject({ status: 'rejected', error: '会话执行上下文已变化' });
  expect(chat.calls.filter(call => call.target === 'agent.write')).toEqual([]);
  const expectedAnswer = chat.holdNext('agent.write');
  const answering = execute('answer-once', 'answer', answer);
  expect(await expectedAnswer.started).toMatchObject({ args: { runId, input: { kind: 'answer', questionId: answer.questionId, answer: answer.answer } }, options: { key: 'answer-once' } });
  expectedAnswer.release({ accepted: true });
  expect((await answering).operations.at(-1)).toMatchObject({ status: 'succeeded' });
  const expectedRevocation = chat.holdNext('agent.write');
  const revoking = execute('revoke-once', 'revoke-tool-allowances', { contextId });
  expect(await expectedRevocation.started).toMatchObject({ args: { contextId, input: { kind: 'clear-tool-allowances' } }, options: { key: 'revoke-once' } });
  expectedRevocation.release({ accepted: true });
  expect((await revoking).operations.at(-1)).toMatchObject({ status: 'succeeded' });
  const stop = chat.holdNext('agent.stop');
  const stopping = execute('stop-once', 'stop', { runId });
  const command = await stop.started;
  expect(command).toMatchObject({ args: { runId }, options: { key: 'stop-once' } });
  stop.release({ runId, stopConfirmed: false });
  expect(await stopping).toMatchObject({ active: { runId, stopRequested: true, stopConfirmed: false, status: '停止未确认' } });
  expect((await execute('too-early', 'send', {})).operations.at(-1)).toMatchObject({ status: 'rejected' });
  chat.runReads.set(runId, runRead(runId, 'stopped'));
  expect((await read(chat, conversation.id, false)).active?.runId).toBe(runId);
  const confirmation = chat.holdNext('agent.stop');
  const retry = execute('stop-once', 'stop', { runId });
  expect(await confirmation.started).toEqual(command);
  confirmation.release({ runId, stopConfirmed: true });
  expect(await retry).toMatchObject({ active: null, messages: [{ role: 'user' }, { run: { runId, stopConfirmed: true } }] });
});

test('[CHAT-025] cached and observational reads never replay an unknown send, while ordinary reads reconcile it', async () => {
  const chat = await fixture();
  const conversation = await chat.create('read-modes');
  const unreachable = chat.holdNext('agent.run');
  const original = chat.send(conversation, 'read-mode-send', 'original user text');
  const firstAdmission = await unreachable.started;
  unreachable.release(Promise.reject(new ModelError('unknown', 'admission response lost')));
  const uncertain = await original;
  expect(uncertain.active?.runId).toBeUndefined();
  expect(uncertain.operations).toMatchObject([{ key: 'read-mode-send', status: 'unknown', error: 'admission response lost' }]);
  const before = chat.calls.length;
  for (const args of [{ cached: true }, { observe: true }]) {
    const snapshot = await chat.json<Read>('read', { id: conversation.id, ...args });
    expect(snapshot.operations).toEqual(uncertain.operations);
    expect(snapshot.active).toEqual(uncertain.active);
    expect(snapshot.messages).toEqual(uncertain.messages);
  }
  expect(chat.calls).toHaveLength(before);
  const recovered = await chat.json<Read>('read', { id: conversation.id });
  expect(agentRuns(chat)).toEqual([firstAdmission, firstAdmission]);
  const runId = recovered.active!.runId!;
  expect(recovered.operations).toMatchObject([{ key: 'read-mode-send', status: 'succeeded' }]);
  expect(recovered.messages).toMatchObject([{ id: 'read-mode-send', text: 'original user text' }]);

  const unavailable = chat.holdNext('agent.read');
  const observing = read(chat, conversation.id, false);
  expect((await unavailable.started).args.runId).toBe(runId);
  unavailable.release(Promise.reject(new Error('run read unavailable')));
  const diagnostic = await observing;
  expect(diagnostic.active).toMatchObject({ runId, error: 'run read unavailable' });
  const afterFailure = chat.calls.length;
  expect((await read(chat, conversation.id)).active).toEqual(diagnostic.active);
  expect(chat.calls).toHaveLength(afterFailure);
  chat.runReads.set(runId, runRead(runId, 'finished', 'original reply'));
  expect(await read(chat, conversation.id, false)).toMatchObject({ active: null, messages: [{ id: 'read-mode-send' }, { id: runId }] });
  expect(agentRuns(chat)).toHaveLength(2);
});

test('[CHAT-039] activation observes only new submissions and preserves an explicit disabled choice', async () => {
  const chat = await fixture();
  const original = await chat.create('before-activation');
  const historical = await chat.send(original, 'historical', 'private data before activation');
  const runId = historical.active!.runId!;
  expect(await scope(chat)).toMatchObject({ enabled: false, revision: 0 });
  await chat.activate();
  const enabled = await scope(chat);
  expect(enabled).toMatchObject({ enabled: true, revision: 1, enabledAt: expect.any(String) });
  expect(await inventory(chat)).toMatchObject({ objects: [] });
  chat.runReads.set(runId, runRead(runId, 'finished', 'old result after activation'));
  const settled = await read(chat, original.id, false);
  expect(settled.messages).toHaveLength(2);
  expect(await inventory(chat)).toMatchObject({ objects: [] });
  await chat.send(settled, 'fresh', 'submitted after activation');
  const fresh = await feed(chat);
  expect(fresh.events.filter(event => event.kind === 'message')).toMatchObject([{ object: message(original.id, 'fresh') }]);
  expect(JSON.stringify(fresh)).not.toContain('private data before activation');
  await chat.activate();
  expect(await scope(chat)).toEqual(enabled);
  expect(await feed(chat)).toMatchObject({ events: fresh.events, nextCursor: fresh.nextCursor, scopeRevision: fresh.scopeRevision });

  const optedOut = await fixture('explicit-scope');
  const optedIn = await scope(optedOut, { expectedRevision: 0, enabled: true });
  const disabled = await scope(optedOut, { expectedRevision: optedIn.revision, enabled: false });
  await optedOut.activate();
  expect(await scope(optedOut)).toEqual(disabled);
  const privateChat = await optedOut.create('explicitly-disabled');
  await optedOut.send(privateChat, 'disabled-send', 'private data after activation');
  expect(await inventory(optedOut)).toMatchObject({ objects: [] });
});

test('[CHAT-025] the background observer backs off a missing Run while observing another conversation', async () => {
  const chat = await observationChat('observer-backoff', undefined, true);
  fixtures.push(chat);
  const missing = await chat.send(await chat.create('missing'), 'missing', 'first task');
  const healthy = await chat.send(await chat.create('healthy'), 'healthy', 'second task');
  const missingRun = missing.active!.runId!;
  const healthyRun = healthy.active!.runId!;
  const countReads = (runId: string) => chat.calls.filter(call => call.target === 'agent.read' && call.args.runId === runId).length;
  const counts = [countReads(missingRun), countReads(healthyRun)];
  chat.runReads.set(missingRun, new ModelError('not_found', 'Run not found'));
  const deadline = Date.now() + 2000;
  while (countReads(healthyRun) < counts[1]! + 2 && Date.now() < deadline) await Bun.sleep(25);
  expect(countReads(healthyRun)).toBeGreaterThanOrEqual(counts[1]! + 2);
  expect(countReads(missingRun)).toBe(counts[0]! + 1);
  expect((await read(chat, missing.id)).active?.runId).toBe(missingRun);
});

test('[CHAT-025] unchanged background observations do not keep publishing conversation updates', async () => {
  const chat = await observationChat('observer-idle', undefined, true);
  fixtures.push(chat);
  const conversation = await chat.send(await chat.create('idle'), 'send', 'task');
  const runId = conversation.active!.runId!;
  const updates = () => chat.calls.filter(call => call.args.topic === 'conversation.updated').length;
  const first = chat.holdNext('agent.read');
  await first.started;
  const second = chat.holdNext('agent.read');
  first.release(runRead(runId));
  await second.started;
  const count = updates();
  const third = chat.holdNext('agent.read');
  second.release(runRead(runId));
  await third.started;
  try { expect(updates()).toBe(count); }
  finally { third.release(runRead(runId)); }
});

test('[CHAT-025] a lone missing Run resumes observation after backoff without a browser wake-up', async () => {
  const chat = await observationChat('observer-retry', undefined, true);
  fixtures.push(chat);
  const clock = spyOn(Date, 'now').mockReturnValue(Date.now());
  try {
    const conversation = await chat.send(await chat.create('missing'), 'send', 'task');
    const runId = conversation.active!.runId!;
    chat.runReads.set(runId, new ModelError('not_found', 'Run not found'));
    const deadline = performance.now() + 3000;
    while (!chat.store.runReadRetryAt(runId) && performance.now() < deadline) await Bun.sleep(10);
    expect(chat.store.runReadRetryAt(runId)).toBeGreaterThan(Date.now());
    expect((await read(chat, conversation.id)).active?.runId).toBe(runId);
    chat.runReads.set(runId, runRead(runId, 'finished', 'recovered'));
    clock.mockReturnValue(chat.store.runReadRetryAt(runId));
    while (chat.store.activeRuns().length && performance.now() < deadline) await Bun.sleep(10);
    expect((await read(chat, conversation.id)).active).toBeNull();
    expect(agentRuns(chat)).toHaveLength(1);
  } finally { clock.mockRestore(); }
});

test('[CHAT-036] the kernel can resolve a prepared turn before Chat receives the Run ID', async () => {
  const chat = await fixture();
  const conversation = await chat.create('hook-before-receipt');
  const enabled = await scope(chat, { expectedRevision: 0, enabled: true });
  const admission = chat.holdNext('agent.run');
  const sending = chat.send(conversation, 'prepared', 'submitted turn');
  try {
    const { args } = await Promise.race([admission.started, sending.then(() => { throw Error('Expected a pending Run receipt'); })]);
    const turn = args.turnSource as Record<string, unknown>;
    const calls = chat.calls.length;
    expect(await chat.tool('agent-hook-scope', turn, kernel)).toEqual({ contextModuleId: chat.mind.moduleId, epoch: enabled.epoch, scopeRevision: enabled.revision });
    expect(await chat.tool('agent-hook-scope', { ...turn, conversationId: 'absent' }, kernel)).toEqual({});
    await scope(chat, { expectedRevision: enabled.revision, conversationId: conversation.id, private: true });
    expect(await chat.tool('agent-hook-scope', turn, kernel)).toEqual({});
    expect(chat.calls).toHaveLength(calls);
  } finally {
    admission.release({ runId: 'prepared-run', contextId: 'prepared-context', status: 'running' });
    await sending;
  }
});

test('[CHAT-036] consent applies only to fresh submissions; no-op and stale mutations leave the feed unchanged', async () => {
  const chat = await fixture();
  const initial = await scope(chat);
  expect(initial).toMatchObject({ enabled: false, revision: 0, startCursor: '0', enabledAt: null });
  const conversation = await chat.create('consent');
  const historical = await chat.send(conversation, 'historical', 'historical fixture text');
  expect(await inventory(chat)).toMatchObject({ objects: [], highWaterCursor: '0' });
  expect(await chat.tool('agent-hook-scope', agentRuns(chat)[0]!.args.turnSource as Record<string, unknown>, kernel)).toEqual({});

  const enabled = await scope(chat, { expectedRevision: initial.revision, enabled: true });
  expect(enabled).toMatchObject({ enabled: true, revision: 1, epoch: initial.epoch, startCursor: '0', enabledAt: expect.any(String) });
  const changed = await feed(chat);
  expect(changed).toMatchObject({ scopeRevision: 1, events: [{ kind: 'scope-change', scopeRevision: 1 }], nextCursor: '1', hasMore: false });
  const calls = chat.calls.length;
  expect(await scope(chat, { expectedRevision: enabled.revision, enabled: true })).toEqual(enabled);
  await expect(scope(chat, { expectedRevision: initial.revision, enabled: false })).rejects.toHaveProperty('code', 'conflict');
  expect(await scope(chat)).toEqual(enabled);
  expect((await feed(chat)).events).toEqual(changed.events);
  expect(chat.calls).toHaveLength(calls);

  const oldRun = historical.active!.runId!;
  chat.runReads.set(oldRun, runRead(oldRun, 'finished', 'late pre-consent fixture reply'));
  const settled = await read(chat, conversation.id, false);
  expect(settled).toMatchObject({ active: null, messages: [{ id: 'historical' }, { id: oldRun }] });
  expect((await feed(chat, { sourceEpoch: enabled.epoch, after: changed.nextCursor })).events).toEqual([]);
  const fresh = await chat.send(settled, 'fresh', 'fresh fixture text');
  const freshSend = agentRuns(chat)[1]!;
  expect(agentRuns(chat)).toHaveLength(2);
  expect(freshSend.args).toMatchObject({ contextId: historical.context!.contextId, prompt: 'fresh fixture text', turnSource: { conversationId: conversation.id, messageId: 'fresh' } });
  const turn = freshSend.args.turnSource as Record<string, unknown>;
  expect(await chat.tool('agent-hook-scope', turn, kernel)).toEqual({ contextModuleId: chat.mind.moduleId, epoch: enabled.epoch, scopeRevision: enabled.revision });
  for (const caller of [{ kind: 'owner' } as const, chat.mind]) {
    await expect(chat.tool('agent-hook-scope', turn, caller)).rejects.toHaveProperty('code', 'forbidden');
  }
  for (const changed of [{ messageId: 'absent' }, { admission: 'wrong-admission' }, { channelModuleId: 'wrong-channel' }]) {
    expect(await chat.tool('agent-hook-scope', { ...turn, ...changed }, kernel)).toEqual({});
  }
  expect(fresh.operations.at(-1)).toMatchObject({ key: 'fresh', status: 'succeeded' });
  const incremental = await feed(chat, { sourceEpoch: enabled.epoch, after: changed.nextCursor });
  expect(incremental.events.filter(event => event.object.kind === 'message')).toEqual([
    expect.objectContaining({ kind: 'message', object: { ...message(conversation.id, 'fresh'), revision: 1 }, content: expect.objectContaining({ text: 'fresh fixture text' }) }),
  ]);
  expect(incremental.events.filter(event => event.object.kind === 'operation')).toHaveLength(1);
  expect(incremental.events.filter(event => event.object.kind === 'execution')).toHaveLength(2);

  const freshRun = fresh.active!.runId!;
  chat.runReads.set(freshRun, runRead(freshRun, 'timed_out', 'current-scope fixture reply'));
  expect(await read(chat, conversation.id, false)).toMatchObject({ active: null });
  const terminal = await feed(chat, { sourceEpoch: enabled.epoch, after: incremental.nextCursor });
  expect(terminal.events.map(event => event.kind)).toEqual(['result', 'operation', 'operation']);
  expect(terminal.events[1]).toMatchObject({
    object: { kind: 'operation', id: JSON.stringify([conversation.id, `run:${freshRun}`]), revision: 1 },
    origin: { rootId: conversation.id, runId: freshRun }, scopeRevision: enabled.revision,
  });
  expect(JSON.parse(terminal.events[1]!.content!.text)).toEqual({ operation: 'execution', status: 'timed_out', error: true });
});

test('[CHAT-035] channel tools enforce their caller and conversation and reconcile the original send', async () => {
  const chat = await fixture();
  const qq = { kind: 'module', module: 'qq', moduleId: 'fixture-qq', hash: 'fixture-qq-version' } as const;
  const otherQQ = { ...qq, moduleId: 'other-qq' };
  const { id } = await chat.json<{ id: string }>('channel-open', { requestKey: 'channel-send' }, qq);
  const request = { id, requestId: 'first' };
  const image = { name: 'proof.png', mime: 'image/png', base64: 'iVBORw0KGgo=' };
  const call = (method: string, args: Record<string, unknown>, caller = qq) => chat.json(`channel-${method}`, { ...request, ...args }, caller);
  for (const [method, args] of [['send', { text: 'Hello' }], ['record-notice', { text: 'Notification' }], ['status', {}]] as const) {
    await expect(chat.tool(`channel-${method}`, { ...request, ...args }, chat.mind)).rejects.toHaveProperty('code', 'forbidden');
    expect(await call(method, args, otherQQ)).toBeNull();
  }
  for (const invalid of [
    { text: 'x'.repeat(20_001) }, { text: 'text', quote: 'x'.repeat(8_001) },
    { text: '', images: Array.from({ length: 11 }, () => image) }, { text: 'text', requestId: 'x'.repeat(201) },
  ]) await expect(call('send', invalid)).rejects.toThrow('渠道会话请求超出允许范围');
  await expect(call('record-notice', { text: 'x'.repeat(4001) })).rejects.toThrow('渠道会话请求超出允许范围');
  expect(agentRuns(chat)).toHaveLength(0);

  const notice = { requestId: 'notice', text: 'Channel notification' };
  const receipt = await call('record-notice', notice);
  expect(receipt).toMatchObject({ id: expect.any(String), at: expect.any(String) });
  expect(await call('record-notice', notice)).toEqual(receipt);
  const snapshot = { text: '', images: [image] };
  const lost = chat.holdNext('agent.run');
  const sending = call('send', snapshot);
  const submission = await lost.started;
  lost.release(Promise.reject(new Error('Channel run acknowledgment lost')));
  expect(await sending).toEqual({ accepted: true });
  const originalKey = submission.options!.key!;
  const unknown = chat.holdNext('agent.recover');
  const checking = call('status', {});
  expect((await unknown.started).args).toEqual({ requestKey: originalKey });
  unknown.release({ state: 'unknown' });
  expect(await checking).toMatchObject({ found: true, commandState: 'unknown', execution: null, reply: null });
  const matched = chat.holdNext('agent.recover');
  const recovered = call('status', {});
  expect((await matched.started).args).toEqual({ requestKey: originalKey });
  const runId = 'channel-run', contextId = 'channel-context';
  matched.release({ state: 'current', runId, contextId });
  expect(await recovered).toMatchObject({ found: true, commandState: 'succeeded', execution: { runId, terminalConfirmed: false } });
  expect(agentRuns(chat)).toEqual([submission]);
  const conversation = await read(chat, id, true);
  expect(conversation.messages.filter(message => 'channelNotice' in message)).toHaveLength(1);
  const attached = conversation.messages.find(message => message.id === originalKey)?.attachments?.[0];
  expect(attached?.name).toBe(image.name);
  expect(attached!.id).toMatch(/^[0-9a-f]{64}$/);
  expect(submission.args.attachments).toEqual([attached!.ref]);
  const preview = (conversationId: string) => chat.tool('attachment-content', { ref: `chat/${conversationId}/${attached!.id}` });
  expect(await preview(id)).toEqual({ mime: image.mime, base64: image.base64 });
  await expect(preview((await chat.create('another-session')).id)).rejects.toThrow('附件不属于此会话');

  const supplement = chat.holdNext('agent.write');
  const inject = call('send', { requestId: 'supplement', text: 'More information' });
  expect((await supplement.started).args).toEqual({ runId, input: { kind: 'message', text: 'More information' } });
  supplement.release({ accepted: true });
  expect(await inject).toEqual({ accepted: true });
  expect(await call('status', { requestId: 'supplement' })).toMatchObject({ supplemental: true, commandState: 'succeeded' });
  chat.runReads.set(runId, runRead(runId, 'finished', 'Original channel reply'));
  expect(await call('status', {})).toMatchObject({ execution: { runId, state: 'finished', terminalConfirmed: true }, replyGenerated: true,
    reply: { id: `reply:${runId}`, text: 'Original channel reply' } });

  const rejected = chat.holdNext('agent.run');
  const refused = call('send', { requestId: 'refused', text: 'Another message' });
  await rejected.started;
  rejected.release(Promise.reject(new ModelError('forbidden', 'Fixture channel execution refused')));
  expect(await refused).toEqual({ accepted: true });
  expect(await call('status', { requestId: 'refused' })).toMatchObject({ commandState: 'rejected', execution: null, reply: { text: 'Fixture channel execution refused' } });
});

test('[CHAT-036] a submitted channel turn binds its quote to the original QQ module', async () => {
  const chat = await fixture();
  const qq = { kind: 'module', module: 'qq', moduleId: 'fixture-qq', hash: 'fixture-qq-version' } as const;
  const enabled = await scope(chat, { expectedRevision: 0, enabled: true });
  const { id } = await chat.json<{ id: string }>('channel-open', { requestKey: 'opened-from-qq' }, qq);
  expect(await chat.json('channel-send', { id, requestId: 'chat-turn', text: 'Compare the numbers', quote: 'Results are ready' }, qq)).toEqual({ accepted: true });
  const submission = agentRuns(chat)[0]!.args;
  expect(submission.prompt).toBe('Compare the numbers\n\nQuoted message supplied with this input:\nResults are ready');
  const turn = submission.turnSource as Record<string, unknown>;
  expect(await chat.tool('agent-hook-scope', turn, kernel)).toEqual({ channelModuleId: qq.moduleId,
    contextModuleId: chat.mind.moduleId, epoch: enabled.epoch, scopeRevision: enabled.revision });
  await scope(chat, { expectedRevision: enabled.revision, conversationId: id, private: true });
  expect(await chat.tool('agent-hook-scope', turn, kernel)).toEqual({ channelModuleId: qq.moduleId });
});

test('[CHAT-032] [CHAT-037] channel creation is idempotent per QQ identity and only the bound Mind can read permitted routes', async () => {
  const chat = await fixture();
  const qq = { kind: 'module', module: 'qq', moduleId: 'fixture-qq', hash: 'fixture-qq-version' } as const;
  const otherQQ = { ...qq, moduleId: 'another-qq' };
  const open = (key: string, caller = qq) => chat.json<{ id: string }>('channel-open', { requestKey: key }, caller);
  for (const caller of [kernel, chat.mind, { kind: 'owner' } as const]) {
    await expect(chat.tool('channel-open', { requestKey: 'channel' }, caller)).rejects.toHaveProperty('code', 'forbidden');
  }
  for (const key of ['', '   ', 'a'.repeat(129)]) {
    await expect(open(key)).rejects.toHaveProperty('code', 'invalid');
  }
  const requestKey = 'a'.repeat(128);
  const first = await open(requestKey);
  expect(await open(requestKey)).toEqual(first);
  expect(await read(chat, first.id)).toMatchObject({ id: first.id, origin: { name: 'qq', moduleId: qq.moduleId }, settings: { providerId: 'pi', tools: [] } });
  const other = await open(requestKey, otherQQ);
  expect(other.id).not.toBe(first.id);
  expect(await read(chat, other.id)).toMatchObject({ origin: { name: 'qq', moduleId: otherQQ.moduleId } });
  const origin = (id: string, caller = chat.mind) => chat.json('channel-origin', { id }, caller);
  expect(await origin(first.id)).toBeNull();
  const enabled = await scope(chat, { expectedRevision: 0, enabled: true });
  const route = await origin(first.id);
  expect(route).toMatchObject({ name: 'qq', moduleId: qq.moduleId, admission: expect.any(String) });
  expect(await origin(first.id)).toEqual(route);
  expect(await origin((await chat.create('ordinary')).id)).toBeNull();
  for (const caller of [kernel, qq, { ...chat.mind, moduleId: 'unbound-mind' }]) {
    await expect(chat.tool('channel-origin', { id: first.id }, caller)).rejects.toHaveProperty('code', 'forbidden');
  }
  await expect(chat.tool('channel-origin', { id: first.id })).rejects.toHaveProperty('code', 'forbidden');
  const restricted = await scope(chat, { expectedRevision: enabled.revision, conversationId: first.id, private: true });
  await scope(chat, { expectedRevision: restricted.revision, conversationId: other.id, excluded: true });
  expect(await origin(first.id)).toBeNull();
  expect(await origin(other.id)).toBeNull();
  expect(agentRuns(chat)).toEqual([]);
});

test('[CHAT-029] transcript pages require the original Run and expose pagination, expiry and unsupported history', async () => {
  const chat = await fixture();
  const conversation = await chat.create('transcript');
  const sent = await chat.send(conversation, 'transcript-send', 'original input');
  const runId = sent.active!.runId!;
  const query = (cursor?: string) => chat.json('transcript-page', { id: conversation.id, runId, ...(cursor ? { cursor } : {}) });
  const page = { items: Array.from({ length: 50 }, (_, index) => ({ kind: 'text', id: `record-${index}`, text: `Text ${index}` })), nextCursor: 'next-page' };
  const first = chat.holdNext('agent.read');
  const firstRead = query();
  expect((await first.started).args).toEqual({ runId, transcriptPage: { limit: 50 } });
  first.release({ ...runRead(runId), transcriptPage: page });
  expect(await firstRead).toEqual({ status: 'available', ...page });
  const next = chat.holdNext('agent.read');
  const nextRead = query(page.nextCursor);
  expect((await next.started).args).toEqual({ runId, transcriptPage: { limit: 50, cursor: page.nextCursor } });
  next.release({ ...runRead(runId), transcriptPage: { items: [], nextCursor: null } });
  expect(await nextRead).toEqual({ status: 'available', items: [], nextCursor: null });
  for (const [reason, status] of [['cursor_expired', 'expired'], ['unsupported', 'unsupported']]) {
    const held = chat.holdNext('agent.read');
    const pending = query('old-cursor');
    await held.started;
    held.release(Promise.reject(new ModelError('not_found', 'Fixture history unavailable', reason)));
    expect(await pending).toEqual({ status });
  }
  await expect(query()).rejects.toThrow('执行记录分页响应缺失');
  const before = chat.calls.length;
  await expect(chat.tool('transcript-page', { id: conversation.id, runId: 'unrelated-run' })).rejects.toHaveProperty('code', 'not_found');
  expect(chat.calls).toHaveLength(before);
});

test('[CHAT-045] all observation tools enforce page counts, UTF-8 byte budgets and input bounds', async () => {
  const chat = await fixture();
  await chat.activate();
  const conversation = await chat.create('bounded-observations');
  await chat.send(conversation, 'byte-budget', '观测🙂'.repeat(1600));
  const queries = [
    { tool: 'observations', field: 'events', args: {} },
    { tool: 'observation-inventory', field: 'objects', args: {} },
    { tool: 'snapshot', field: 'items', args: { objectRef: { kind: 'conversation', id: conversation.id } } },
  ];
  for (const { tool, field, args } of queries) {
    for (const [limit, maxBytes] of [[0, 32768], [1.5, 32768], [51, 32768], [50, 0], [50, 1200.5], [50, 32769]]) {
      await expect(chat.tool(tool, { ...args, limit, maxBytes })).rejects.toHaveProperty('code', 'invalid');
    }
    await expect(chat.tool(tool, { ...args, limit: 1, maxBytes: 1 })).rejects.toHaveProperty('code', 'byte_budget_too_small');
    for (const [limit, maxBytes] of [[1, 32768], [50, 32768], [50, 1800]]) {
      const { json } = await chat.tool(tool, { ...args, limit, maxBytes }) as { json: string };
      expect(Buffer.byteLength(json)).toBeLessThanOrEqual(maxBytes);
      const page = JSON.parse(json)[field];
      expect(page.length).toBeGreaterThan(0);
      expect(page.length).toBeLessThanOrEqual(limit);
    }
  }
});

for (const mode of ['private', 'excluded', 'disabled'] as const) {
  test(`${mode} retracts published facts and fences a Run reply from the old scope`, async () => {
    const chat = await fixture();
    const conversation = await chat.create('late-run');
    const enabled = await scope(chat, { expectedRevision: 0, enabled: true });
    const sent = await chat.send(conversation, 'withdrawn', 'withdrawn fixture text');
    const { contextId, runId } = sent.active!;
    const turn = agentRuns(chat)[0]!.args.turnSource as Record<string, unknown>;
    const snapshot = await inventory(chat);
    const original = await feed(chat);
    const oldFacts = original.events.filter(event => event.content);
    expect(oldFacts).toHaveLength(4);
    expect(snapshot.objects).toHaveLength(3);
    const gate = chat.holdNext('agent.read');
    const pending = read(chat, conversation.id, false);
    const late = runRead(runId!, 'timed_out', 'late withdrawn fixture reply');
    try {
      const started = await Promise.race([gate.started, pending.then(() => { throw Error('Expected an in-flight Agent read'); })]);
      expect(started.args).toMatchObject({ runId });
      const before = chat.calls.length;
      const withdrawn = await scope(chat, { expectedRevision: enabled.revision, ...(mode === 'disabled' ? { enabled: false } : { conversationId: conversation.id, [mode]: true }) });
      expect(withdrawn.revision).toBe(enabled.revision + 1);
      await expect(inventory(chat, { snapshotToken: snapshot.snapshotToken })).rejects.toHaveProperty('code', 'scope_changed');
      const objectRef = message(conversation.id, 'withdrawn');
      await expect(chat.json('snapshot', { objectRef, snapshotToken: snapshot.snapshotToken })).rejects.toHaveProperty('code', 'scope_changed');
      expect(await chat.json('snapshot', { objectRef, expectedRevision: 1 })).toMatchObject({ retracted: true, currentRevision: null, items: [], coverage: { complete: true } });
      expect(await chat.json('request-status', { requestId: 'withdrawn' }, chat.mind)).toEqual({ found: false, ambiguous: false });
      expect(await read(chat, conversation.id)).toMatchObject({ mindUpdates: [] });
      expect(chat.calls).toHaveLength(before);

      const delta = await feed(chat, { sourceEpoch: enabled.epoch, after: snapshot.highWaterCursor });
      expect(delta).toMatchObject({ scopeRevision: withdrawn.revision, hasMore: false, coverage: { complete: true } });
      expect(delta.events.map(event => event.kind)).toEqual(['retract', 'retract', 'retract', 'scope-change']);
      for (const ref of snapshot.objects) {
        const previous = oldFacts.findLast(event => event.object.kind === ref.kind && event.object.id === ref.id)!;
        expect(delta.events).toContainEqual(expect.objectContaining({ kind: 'retract', object: { ...ref, revision: ref.revision! + 1 }, retracts: [previous.id], scopeRevision: withdrawn.revision }));
      }
      const replay = await feed(chat, { sourceEpoch: enabled.epoch, after: '0' });
      expect(replay.events.slice(0, original.events.length).map(event => event.id)).toEqual(original.events.map(event => event.id));
      expect(replay.events.slice(original.events.length)).toEqual(delta.events);
      expect(replay.events.every(event => event.content === undefined)).toBe(true);

      const reauthorized = await scope(chat, { expectedRevision: withdrawn.revision, ...(mode === 'disabled' ? { enabled: true } : { conversationId: conversation.id, [mode]: false }) });
      expect(reauthorized.revision).toBe(withdrawn.revision + 1);
      expect(await chat.tool('agent-hook-scope', turn, kernel)).toEqual({});
      expect((await feed(chat, { sourceEpoch: enabled.epoch, after: delta.nextCursor })).events).toEqual([
        expect.objectContaining({ kind: 'scope-change', scopeRevision: reauthorized.revision }),
      ]);
    } finally { gate.release(late); await pending; }

    expect(await pending).toMatchObject({ active: null, context: { contextId }, messages: [{ id: 'withdrawn' }, { id: runId }] });
    expect(await chat.json('request-status', { requestId: 'withdrawn' })).toEqual({ found: true, conversationId: conversation.id, requestRecorded: true, commandState: 'succeeded', execution: { runId, state: 'timed_out', terminalConfirmed: true, stopConfirmed: false }, replyGenerated: true });
    const replay = await feed(chat, { sourceEpoch: enabled.epoch, after: '0' });
    expect(replay.events).toHaveLength(original.events.length + 5);
    expect(replay.events.every(event => event.content === undefined)).toBe(true);
    expect(await inventory(chat)).toMatchObject({ objects: [], highWaterCursor: replay.nextCursor });
    const views = await chat.json<Conversation>('execute', { id: conversation.id, key: 'withdrawn', kind: 'send', input: '{}' });
    expect(views.operations).toEqual([expect.objectContaining({ key: 'withdrawn', status: 'succeeded' })]);
    expect(agentRuns(chat)).toHaveLength(1);
    expect(chat.calls.filter(call => call.target === 'agent.read')).toHaveLength(2);
    expect(chat.calls.filter(call => call.target === 'agent.write' || call.target === 'agent.stop')).toEqual([]);
    expect((await feed(chat)).events).toEqual(replay.events);
  });
}

test('[CHAT-046] a late Mind reply only appears on the original Chat at the current scope revision', async () => {
  const chat = await fixture();
  const first = await chat.create('update-first');
  const other = await chat.create('update-other');
  const enabled = await scope(chat, { expectedRevision: 0, enabled: true });
  const callsBeforeRead = chat.calls.length;
  const update = { id: 'fixture-update', revision: 2, status: 'waiting', goal: 'fixture goal', artifactRefs: [], updatedAt: '2026-01-01T00:00:00Z' };
  const output = { json: JSON.stringify({ items: [update] }) };
  const gate = chat.holdNext('fixture-mind.updates');
  const pending = read(chat, first.id);
  let current!: Scope;
  try {
    expect(await Promise.race([gate.started, pending.then(() => { throw Error('Expected an in-flight Mind read'); })])).toMatchObject({ target: chat.mindTarget, args: { conversationId: first.id, epoch: enabled.epoch, scopeRevision: enabled.revision } });
    current = await scope(chat, { expectedRevision: enabled.revision, conversationId: other.id, excluded: true });
    expect(await read(chat, other.id)).toMatchObject({ id: other.id, mindUpdates: [] });
  } finally { gate.release(output); await pending; }
  expect(await pending).toMatchObject({ id: first.id, mindUpdates: [] });
  const fresh = chat.holdNext('fixture-mind.updates');
  const freshRead = read(chat, first.id);
  try {
    expect(await Promise.race([fresh.started, freshRead.then(() => { throw Error('Expected a current Mind read'); })])).toMatchObject({ target: chat.mindTarget, args: { conversationId: first.id, epoch: current.epoch, scopeRevision: current.revision } });
  } finally { fresh.release(output); await freshRead; }
  expect(await freshRead).toMatchObject({ id: first.id, messages: [], operations: [], mindUpdates: [update] });
  expect(chat.calls.slice(callsBeforeRead).map(call => call.target)).toEqual([chat.mindTarget, chat.mindTarget]);
  expect(await inventory(chat)).toMatchObject({ objects: [], highWaterCursor: '2' });
  expect((await feed(chat)).events.map(event => event.kind)).toEqual(['scope-change', 'scope-change']);
});

test('[CHAT-031] parallel Chat sources and contexts keep equal request keys, receipts and cursors isolated', async () => {
  const left = await fixture('fixture-chat-left');
  const right = await fixture('fixture-chat-right');
  const [first, second, remote] = await Promise.all([left.create('shared-create'), left.create('local-other'), right.create('shared-create')]);
  const [leftScope, rightScope] = await Promise.all([scope(left, { expectedRevision: 0, enabled: true }), scope(right, { expectedRevision: 0, enabled: true })]);
  expect(leftScope.epoch).not.toBe(rightScope.epoch);
  const submissions = await Promise.all([left.send(first, 'shared-send', 'first context'), left.send(second, 'local-send', 'second context'), right.send(remote, 'shared-send', 'remote Chat context')]);
  expect(new Set(submissions.map(c => c.context!.contextId)).size).toBe(3);
  expect(new Set(submissions.map(c => c.active!.runId)).size).toBe(3);
  const [leftFeed, rightFeed, leftView, rightView] = await Promise.all([feed(left), feed(right), inventory(left), inventory(right)]);
  expect(leftFeed.source).toEqual({ moduleId: left.self.moduleId, hash: left.self.hash, epoch: leftScope.epoch });
  expect(rightFeed.source).toEqual({ moduleId: right.self.moduleId, hash: right.self.hash, epoch: rightScope.epoch });
  expect(leftFeed.events.filter(event => event.kind === 'message').map(event => event.object)).toEqual(expect.arrayContaining([{ ...message(first.id, 'shared-send'), revision: 1 }, { ...message(second.id, 'local-send'), revision: 1 }]));
  expect(leftFeed.events.filter(event => event.kind === 'message')).toHaveLength(2);
  expect(rightFeed.events.filter(event => event.kind === 'message').map(event => event.object)).toEqual([{ ...message(remote.id, 'shared-send'), revision: 1 }]);
  expect(await feed(right, { sourceEpoch: leftScope.epoch, after: leftView.highWaterCursor })).toMatchObject({ events: [], coverage: { complete: false, gap: 'epoch_changed' } });
  await expect(inventory(right, { snapshotToken: leftView.snapshotToken })).rejects.toHaveProperty('code', 'snapshot_expired');
  expect(await right.json('snapshot', { objectRef: message(first.id, 'shared-send') })).toMatchObject({ items: [], coverage: { complete: false } });
  const leftCalls = left.calls.length;
  const rightCalls = right.calls.length;
  await expect(left.json('transcript-page', { id: first.id, runId: submissions[1]!.active!.runId })).rejects.toHaveProperty('code', 'not_found');
  const leftTurn = agentRuns(left).find(call => call.options?.key === 'shared-send')!.args.turnSource as Record<string, unknown>;
  expect(await left.tool('agent-hook-scope', { ...leftTurn, conversationId: second.id }, kernel)).toEqual({});
  for (const [chat, conversation, expected] of [[left, first, submissions[0]!], [right, remote, submissions[2]!]] as const) {
    expect(await chat.json('request-status', { requestId: 'shared-send' }, chat.mind)).toEqual({ found: true, conversationId: conversation.id, requestRecorded: true, commandState: 'succeeded', execution: { runId: expected.active!.runId, state: 'running', terminalConfirmed: false, stopConfirmed: false }, replyGenerated: false });
  }
  await scope(left, { expectedRevision: leftScope.revision, conversationId: first.id, private: true });
  expect(await left.json('request-status', { requestId: 'shared-send' }, left.mind)).toEqual({ found: false, ambiguous: false });
  expect(await left.json('request-status', { requestId: 'shared-send' })).toMatchObject({ found: true, conversationId: first.id });
  expect(await left.json('request-status', { requestId: 'absent' })).toEqual({ found: false, ambiguous: false });
  for (const caller of [kernel, { ...left.mind, moduleId: 'wrong-mind' }]) {
    await expect(left.tool('request-status', { requestId: 'shared-send' }, caller)).rejects.toHaveProperty('code', 'forbidden');
  }
  expect(await left.json('request-status', { requestId: 'local-send' }, left.mind)).toMatchObject({ found: true, conversationId: second.id, execution: { runId: submissions[1]!.active!.runId } });
  expect((await feed(left)).events.filter(event => event.content && event.origin.rootId === second.id)).toEqual(leftFeed.events.filter(event => event.content && event.origin.rootId === second.id));
  expect(await inventory(right, { snapshotToken: rightView.snapshotToken })).toEqual(rightView);
  expect((await feed(right)).events).toEqual(rightFeed.events);
  expect(agentRuns(left)).toHaveLength(2);
  expect(agentRuns(right)).toHaveLength(1);
  expect(left.calls).toHaveLength(leftCalls);
  expect(right.calls).toHaveLength(rightCalls);
});

test('[CHAT-031] a request ID present in two conversations is ambiguous and does not start work on lookup', async () => {
  const chat = await fixture();
  await scope(chat, { expectedRevision: 0, enabled: true });
  for (const key of ['ambiguity-one', 'ambiguity-two']) {
    const conversation = await chat.create(key);
    await chat.send(conversation, 'same-key', key);
  }
  const calls = chat.calls.length;
  for (const caller of [undefined, chat.mind]) {
    expect(await chat.json('request-status', { requestId: 'same-key' }, caller)).toEqual({ found: false, ambiguous: true });
  }
  expect(chat.calls).toHaveLength(calls);
});

test('generated feed resumes and replays preserve event identity and reject malformed cursors', async () => {
  const chat = await fixture();
  const enabled = await scope(chat, { expectedRevision: 0, enabled: true });
  const conversation = await chat.create('paginated');
  await chat.send(conversation, 'paginate', 'fixture before withdrawal');
  await scope(chat, { expectedRevision: enabled.revision, conversationId: conversation.id, excluded: true });
  const reference = await feed(chat);
  expect(reference.events).toHaveLength(9);
  expect(reference.events.every(event => event.content === undefined)).toBe(true);
  const calls = chat.calls.length;
  const invalidCursor = fc.oneof(
    fc.nat().map(value => `0${value}`), fc.nat().map(value => `-${value}`), fc.nat().map(value => `${value}.0`),
    fc.bigInt({ min: BigInt(Number.MAX_SAFE_INTEGER) + 1n, max: 2n ** 60n }).map(String),
  );
  await fc.assert(fc.asyncProperty(
    fc.integer({ min: 0, max: reference.events.length }), fc.array(fc.integer({ min: 1, max: 50 }), { minLength: 1, maxLength: 5 }), invalidCursor,
    async (start, sizes, invalid) => {
      const expected = reference.events.slice(start);
      const replayed: Event[] = [];
      let cursor = reference.events[start - 1]?.cursor ?? '0';
      await expect(feed(chat, { sourceEpoch: enabled.epoch, after: invalid })).rejects.toHaveProperty('code', 'invalid');
      for (let index = 0; index <= expected.length; index++) {
        const input = { sourceEpoch: enabled.epoch, after: cursor, limit: sizes[index % sizes.length]! };
        const page = await feed(chat, input);
        expect((await feed(chat, input)).events).toEqual(page.events);
        expect(page).toMatchObject({ coverage: reference.coverage, scopeRevision: reference.scopeRevision });
        expect(page.nextCursor).toBe(page.events.at(-1)?.cursor ?? cursor);
        replayed.push(...page.events);
        expect(page.hasMore).toBe(replayed.length < expected.length);
        if (!page.hasMore) break;
        expect(Number(page.nextCursor)).toBeGreaterThan(Number(cursor));
        cursor = page.nextCursor;
      }
      expect(replayed).toEqual(expected);
      expect(new Set(replayed.map(event => event.id)).size).toBe(replayed.length);
    },
  ), { numRuns: 30, examples: [[0, [1], '00'], [reference.events.length, [50], '9007199254740992']] });
  expect(chat.calls).toHaveLength(calls);
  expect((await feed(chat)).events).toEqual(reference.events);
});

test('[CHAT-032] owner channel tool settings control default tools for newly opened QQ conversations', async () => {
  const chat = await fixture();
  const fileTool = { moduleId: 'files-id', tool: 'read' };
  chat.directoryPages.set('modules.list', () => ({ items: [{ id: 'files-id', name: 'files' }], nextCursor: null }));
  chat.directoryPages.set('modules.tools', () => ({ items: [{ target: 'settings.get' }, { target: fileTool }], nextCursor: null }));
  const qq = { kind: 'module', module: 'qq', moduleId: 'fixture-qq', hash: 'fixture-qq-version' } as const;
  const open = (requestKey: string) => chat.json<{ id: string }>('channel-open', { requestKey }, qq);
  const applySettings = async (values: Record<string, unknown>) => {
    const view = await chat.tool('settings', { action: 'validate', values });
    Object.assign(chat.params, values);
    return view;
  };

  // Default mode is none: no delegated tools enabled.
  const noneConv = await open('policy-none');
  expect(await read(chat, noneConv.id)).toMatchObject({ settings: { tools: [] }, autoTools: false });

  // Candidates must already be lists; the text box is only a presentation format.
  await expect(applySettings({ channelToolMode: 'invalid' })).rejects.toHaveProperty('code', 'invalid');
  const tools = Array.from({ length: 200 }, (_, i) => `files.tool${i}`);
  for (const channelTools of ['files.read', null, [['files.read']], ['not-a-tool'], ['files.read, chat.list'], ['files.read', 'files.read'], [...tools, 'files.read']]) {
    await expect(applySettings({ channelTools })).rejects.toHaveProperty('code', 'invalid');
  }
  expect(await chat.tool('settings', { action: 'validate', values: { channelTools: tools } })).toMatchObject({ values: { channelTools: tools.join(', ') } });
  expect(await chat.tool('settings')).toMatchObject({ values: { channelTools: '' } });
  await expect(chat.tool('settings', { action: 'write', values: { channelToolMode: 'all' } }, { kind: 'owner' }, { executionRunId: 'delegated' }))
    .rejects.toHaveProperty('code', 'forbidden');

  // Selected mode enables only matching discovered tools and preserves existing defaultProvider.
  const selectedView = await applySettings({ channelToolMode: 'selected', channelTools: ['files.read', 'missing.tool'] });
  expect(selectedView).toMatchObject({ values: { defaultProvider: '', channelToolMode: 'selected', channelTools: 'files.read, missing.tool' } });
  const selectedConv = await open('policy-selected');
  expect(await read(chat, selectedConv.id)).toMatchObject({
    settings: { tools: [{ moduleId: 'files-id', tool: 'read' }] },
    autoTools: false,
  });

  // Updating only defaultProvider keeps channel tool settings intact.
  expect(await applySettings({ defaultProvider: 'pi' })).toMatchObject({
    values: { defaultProvider: 'pi', channelToolMode: 'selected', channelTools: 'files.read, missing.tool' },
  });

  // All mode enables all discovered available tools and sets autoTools = true.
  expect(await applySettings({ channelToolMode: 'all' })).toMatchObject({
    values: { defaultProvider: 'pi', channelToolMode: 'all', channelTools: 'files.read, missing.tool' },
  });
  const allConv = await open('policy-all');
  const allRead = await read(chat, allConv.id);
  expect(allRead.autoTools).toBe(true);
  expect(allRead.settings.tools).toEqual(['settings.get', { moduleId: 'files-id', tool: 'read' }]);

  // The cleared list applies to new conversations, not retries of the original key.
  expect(await applySettings({ channelToolMode: 'selected', channelTools: [] })).toMatchObject({ values: { channelTools: '' } });
  const clearedConv = await open('policy-cleared');
  expect((await read(chat, clearedConv.id)).settings.tools).toEqual([]);
  expect(await open('policy-selected')).toEqual(selectedConv);
  expect((await read(chat, selectedConv.id)).settings.tools).toEqual([fileTool]);
  expect((await read(chat, noneConv.id)).settings.tools).toEqual([]);
});
