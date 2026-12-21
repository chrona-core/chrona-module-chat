import type { chrona } from 'chrona';
import { digest, stable, type ConversationStore } from './engine/store';
import { bindDirectory, sameWorkspace, sameHost, supports } from './projects';
import type { Conversation, ProjectBinding, ProviderList, WorkspaceReview, WorkspaceFiles } from './view-types';

type Args = { id: string; providerId?: string; path?: string; locality?: string; hostId?: string; action?: string; relative?: string; binding?: string; base?: string; requestKey?: string; confirmed?: boolean };
const commit = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const segment = (value: string) => !!value && !['.', '..', '.git'].includes(value.toLowerCase()) && !/[/\\\p{Cc}\p{Cf}]/u.test(value);

export async function workspaceTool(store: ConversationStore, tool: 'workspace' | 'worktree', input: Args,
  call: typeof chrona.call, getProvider: (id: string, declarationsOnly?: boolean) => Promise<ProviderList['items'][number]>) {
  let request: { key: string; intent: string } | undefined;
  if (tool === 'worktree') {
    if (input.confirmed !== true || !input.base || !commit.test(input.base) || !input.binding || !input.requestKey || !/^[a-zA-Z0-9_-]{1,100}$/.test(input.requestKey))
      throw Error('请重新核对工作区和基线');
    const key = 'worktree:' + digest(input.requestKey);
    const intent = digest(stable([input.id, input.providerId, input.path, input.hostId, input.locality, input.binding, input.base]));
    const previous = store.db.query<{ intent: string }, [string]>('SELECT intent FROM worktree_requests WHERE request_key=?').get(key);
    if (previous && previous.intent !== intent) throw Error('同一请求不能更换工作区或基线');
    const prior = store.created(key, true);
    if (prior) return { id: prior.id };
    request = { key, intent };
  }
  const source = input.id && !input.id.startsWith('draft:') ? store.metadata(input.id) as Conversation : undefined;
  if (source && (!source.workspace || source.origin || source.delegation)) throw Error('仅支持绑定目录的普通对话');
  const providerId = source?.settings.providerId ?? input.providerId;
  const path = source?.workspace?.path ?? input.path;
  if (!providerId || !path) throw Error('请选择提供方和工作目录');
  const list = tool === 'workspace' && input.action === 'list';
  const declaration = await getProvider(providerId, list);
  const direct = list && declaration.inspections?.some(item => item.scope === 'provider' && item.query === 'workspace' && item.version === 2);
  const provider = list && !direct && !declaration.available ? await getProvider(providerId) : declaration;
  if (!provider.capabilities.conversation || !supports(provider, 'workspace') || (!direct && !provider.available)) throw Error('当前节点不支持工作区操作');
  const workspace = source?.workspace;
  let current: ProjectBinding;
  if (direct) {
    const locality = workspace?.locality ?? input.locality;
    const hostId = workspace?.hostId ?? input.hostId;
    if (locality === 'remote' && hostId) current = { path, locality, hostId, hostName: '' };
    else if (locality === 'local' && hostId === 'local') current = { path, locality, hostId, hostName: '' };
    else throw Error('工作目录已变化');
  } else {
    current = await bindDirectory(call, provider, path);
    if (workspace ? !sameWorkspace(workspace, current) : current.path !== path || current.hostId !== input.hostId || current.locality !== input.locality)
      throw Error('工作目录已变化');
  }
  const binding = digest(stable([input.id, current, provider.id, provider.moduleId, provider.hash, provider.revision]));
  function checkSource() {
    if (!source) return;
    const latest = store.metadata(source.id);
    if (latest.settings.providerId !== providerId || stable(latest.workspace) !== stable(workspace)) throw Error('工作区已变化，请重新核对');
  }
  checkSource();
  if (tool === 'workspace') {
    const { action, relative } = input;
    if (action !== 'review' && action !== 'list') throw Error('无效的工作区操作');
    if (relative && (action !== 'list' || relative.length > 4096 || !relative.split('/').every(segment))) throw Error('无效的相对目录');
    const args = { path, action, ...(relative && { relative }), ...(action === 'review' && workspace?.worktree && { base: workspace.worktree.base }) };
    const { data } = await call<{ data: WorkspaceReview & WorkspaceFiles }>('agent.inspect', { providerId, query: 'workspace', version: direct ? 2 : 1, args: direct ? { ...args, locality: current.locality, hostId: current.hostId } : args });
    checkSource();
    if (typeof data?.truncated !== 'boolean') throw Error('工作区响应无效');
    const { head, patch, changes, entries, truncated } = data;
    if (action === 'list') {
      if (!Array.isArray(entries)) throw Error('目录响应无效');
      return { truncated, entries: entries.flatMap(item => typeof item?.name === 'string' && segment(item.name) &&
        (item.kind === 'file' || item.kind === 'directory') ? [{ name: item.name, kind: item.kind, ...(item.ignored === true && { ignored: true }) }] : []) };
    }
    if (!commit.test(head) || typeof patch !== 'string' || typeof changes !== 'string') throw Error('工作区差异响应无效');
    return { head, changes, patch, truncated, binding };
  }
  const { base, requestKey } = input;
  if (!request || !base || input.binding !== binding || !requestKey) throw Error('请重新核对工作区和基线');
  const { key, intent } = request;
  store.db.run('INSERT OR IGNORE INTO worktree_requests (request_key, intent) VALUES (?, ?)', [key, intent]);
  const receipt = store.db.query<{ intent: string }, [string]>('SELECT intent FROM worktree_requests WHERE request_key=?').get(key);
  if (receipt?.intent !== intent) throw Error('同一请求不能更换工作区或基线');
  const tree = await call<{ path: string; base: string }>({ moduleId: provider.moduleId, tool: 'worktree' },
    { providerId, path, base, requestKey }, { key, expectedTarget: { moduleId: provider.moduleId, hash: provider.hash } });
  if (tree?.base !== base || !tree.path || tree.path === path) throw Error('工作树回执无效');
  const target = await bindDirectory(call, provider, tree.path);
  if (!sameHost(current, target) || target.path !== tree.path) throw Error('工作树目录不匹配');
  const created = store.create(providerId, [], key, true, false, undefined, {
    ...target, projectId: null, worktree: { base, source: path, conversationId: source?.id },
  }, source ? { model: source.settings.model, thinking: source.settings.thinking } : undefined);
  return { id: created.id };
}
