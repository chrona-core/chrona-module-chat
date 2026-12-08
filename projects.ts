import type { DirectoryListing, ProjectBinding, ProviderEnvironment, ProviderList } from './view-types';

type Call = (target: 'agent.inspect', args: Record<string, unknown>) => Promise<any>;
type Provider = ProviderList['items'][number];
export function supports(provider: Provider, query: string) {
  return provider.inspections?.some(item => item.scope === 'provider' && item.version === 1 && item.query === query) ?? false;
}
export function sameHost(a: Pick<ProjectBinding, 'locality' | 'hostId'>, b?: Pick<ProjectBinding, 'locality' | 'hostId'>) {
  return a.locality === b?.locality && a.hostId === b.hostId;
}
export function sameWorkspace(a: ProjectBinding, b?: ProjectBinding) {
  return sameHost(a, b) && a.path === b?.path;
}
export async function inspectEnvironment(call: Call, provider: Provider): Promise<ProviderEnvironment> {
  if (!provider.available || !supports(provider, 'environment')) throw Error('所选提供方的执行环境不可用');
  const { data } = await call('agent.inspect', { providerId: provider.id, query: 'environment', version: 1 });
  if (!data || !['local', 'remote'].includes(data.locality) || typeof data.hostId !== 'string' || !data.hostId ||
    (data.locality === 'local' && data.hostId !== 'local') || typeof data.hostName !== 'string') throw Error('提供方环境响应无效');
  return data as ProviderEnvironment;
}
export function offlineEnvironment(provider: Provider): ProviderEnvironment | undefined {
  if (!supports(provider, 'environment')) return undefined;
  const remote = /^remote-(.+)-pi$/.exec(provider.id);
  if (!remote && provider.id !== 'pi') return undefined;
  return { locality: remote ? 'remote' : 'local', hostId: remote ? remote[1].replaceAll('-', '_') : 'local',
    hostName: remote ? provider.name.replace(/ · Pi$/, '') : provider.name, driver: 'pi', driverLabel: 'Pi', platform: '',
    defaultCwd: '', homeDir: null, directoryPolicy: { mode: 'unrestricted', allowedRoots: [] } };
}
export async function browseDirectories(call: Call, provider: Provider, path?: string, includeHidden?: boolean): Promise<DirectoryListing> {
  if (!provider.available || !supports(provider, 'directories')) throw Error('所选提供方的目录浏览不可用');
  const { data } = await call('agent.inspect', { providerId: provider.id, query: 'directories', version: 1,
    args: { ...(path !== undefined ? { path } : {}), ...(includeHidden !== undefined ? { includeHidden } : {}) } });
  if (!data || typeof data.currentPath !== 'string' || !Array.isArray(data.entries) || !Array.isArray(data.roots)) throw Error('目录响应无效');
  return data;
}
export async function bindDirectory(call: Call, provider: Provider, path: string): Promise<ProjectBinding> {
  if (typeof path !== 'string' || !path || path.length > 8192) throw Error('请选择有效目录');
  if (!provider.capabilities.conversation) throw Error('所选提供方不支持对话');
  const [environment, listing] = await Promise.all([inspectEnvironment(call, provider), browseDirectories(call, provider, path)]);
  const { locality, hostId, hostName } = environment;
  const pathBinding = { hostName, path: listing.currentPath };
  return locality === 'local' ? { ...pathBinding, locality, hostId: 'local' } : { ...pathBinding, locality, hostId };
}
