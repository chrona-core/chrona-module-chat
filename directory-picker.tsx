import { useEffect, useState } from 'react';
import { Folder, Laptop, Server } from 'lucide-react';
import { Alert, Button, Input, Select } from '@chrona/web-ui';
import { useTranslation } from './locale';
import { sameHost, supports } from './projects';
import type { Api } from './panels';
import type { Catalog, DirectoryListing, Project, ProjectBinding } from './view-types';

export function DirectoryPicker({ api, catalog, projectOnly, choose }: {
  api: Api; catalog: Catalog; projectOnly?: boolean;
  choose(providerId: string, binding: ProjectBinding, save: boolean, name: string): Promise<void>;
}) {
  const t = useTranslation();
  const nodes = new Map<string, { id: string; available: boolean; name: string; locality: ProjectBinding['locality']; hostId: string; reason?: string }>();
  for (const provider of catalog.providers) {
    const config = catalog.configs[provider.id];
    const env = config?.environment;
    if (!env || !supports(provider, 'directories')) continue;
    const available = provider.available && !config.offline;
    const key = `${env.locality}:${env.hostId}`;
    if (!nodes.has(key) || (!nodes.get(key)?.available && available)) nodes.set(key, {
      id: provider.id, name: env.locality === 'local' ? t('本机') : env.hostName, locality: env.locality, hostId: env.hostId, available, reason: config.offlineReason,
    });
  }
  const [providerId, setProviderId] = useState(() => [...nodes.values()].find(node => node.available)?.id ?? '');
  const [path, setPath] = useState<string>();
  const [jump, setJump] = useState('');
  const [hidden, setHidden] = useState(false);
  const [listing, setListing] = useState<DirectoryListing>();
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [save, setSave] = useState(!!projectOnly);
  const [name, setName] = useState('');
  const node = [...nodes.values()].find(item => item.id === providerId);
  const canBrowse = !!node?.available;
  useEffect(() => {
    if (!canBrowse) return;
    let cancelled = false;
    setListing(undefined);
    setLoading(true);
    setError('');
    void api<DirectoryListing>('browse-directories', { providerId, ...(path ? { path } : {}), includeHidden: hidden }).then(value => {
      if (!cancelled) { setListing(value); setJump(value.currentPath); }
    }).catch(failure => { if (!cancelled) setError(String(failure instanceof Error ? failure.message : failure)); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [api, providerId, path, hidden, canBrowse]);
  const current = listing?.currentPath;
  const directorySeparator = current?.startsWith('/') ? '/' : '\\';
  const breadcrumbs: { path: string; label: string }[] = [];
  if (current) {
    const root = catalog.configs[providerId]?.environment?.directoryPolicy.allowedRoots
      .filter(path => current === path || current.startsWith(path.endsWith(directorySeparator) ? path : path + directorySeparator))
      .sort((a, b) => b.length - a.length)[0]
      ?? (directorySeparator === '/' ? '/' : current.match(/^(?:[A-Z]:\\|\\\\[^\\]+\\[^\\]+\\?)/i)?.[0] ?? current);
    let path = root;
    breadcrumbs.push({ path, label: root });
    for (const label of current.slice(root.length).split(directorySeparator).filter(Boolean)) {
      path += (path.endsWith(directorySeparator) ? '' : directorySeparator) + label;
      breadcrumbs.push({ path, label });
    }
  }
  return <div className="chat-stack">
    <div className="chat-actions" aria-label={t('执行节点')}>{[...nodes.values()].map(item => <Button key={item.id} type="button" size="sm" variant={item.id === providerId ? 'primary' : 'outline'}
      disabled={!item.available || saving} aria-pressed={item.id === providerId} title={item.reason} onClick={() => { if (item.id !== providerId) { setListing(undefined); setJump(''); setPath(undefined); setProviderId(item.id); } }}>
      {item.locality === 'local' ? <Laptop /> : <Server />}{item.name}{!item.available && ` · ${t('离线')}`}
    </Button>)}</div>
    {!canBrowse && <Alert>{t('没有可浏览的执行节点')}</Alert>}
    {canBrowse && <form className="chat-actions" onSubmit={event => { event.preventDefault(); if (jump.trim() !== path) setPath(jump.trim()); }}>
      <Input aria-label={t('目录路径')} value={jump} onChange={event => setJump(event.target.value)} disabled={loading || saving} required />
      <Button type="submit" variant="outline" disabled={loading || saving}>{t('跳转')}</Button>
    </form>}
    {listing && <><nav className="chat-actions" aria-label={t('目录路径')}>
      {breadcrumbs.map(crumb => <Button key={crumb.path} variant="ghost" size="sm" className="chat-workspace" title={crumb.path}
        aria-current={crumb.path === current ? 'location' : undefined} disabled={saving || crumb.path === current} onClick={() => setPath(crumb.path)}><span>{crumb.label}</span></Button>)}
    </nav><div className="chat-actions">
      {listing.roots.map(root => <Button key={root.path} variant="outline" size="sm" onClick={() => setPath(root.path)}>{root.label}</Button>)}
    </div><div className="chat-model-options chat-stack" role="group" aria-label={t('子目录')}>
      {listing.entries.map(entry => <Button key={entry.name} variant="ghost" size="sm" title={entry.path} onClick={() => setPath(entry.path)}><Folder /><span>{entry.name}</span>{entry.isGitRepo && <small>Git</small>}</Button>)}
      {!listing.entries.length && <small>{t('没有子目录')}</small>}
      {listing.truncated && <small>{t('目录列表已截断，可以输入路径跳转。')}</small>}
    </div></>}
    {loading && <p role="status">{t('正在读取目录…')}</p>}
    {error && <Alert>{error}</Alert>}
    {canBrowse && <label><input type="checkbox" checked={hidden} onChange={event => setHidden(event.target.checked)} /> {t('显示隐藏目录')}</label>}
    {!projectOnly && <label><input type="checkbox" checked={save} onChange={event => setSave(event.target.checked)} /> {t('同时保存为项目')}</label>}
    {save && <Input label={t('项目名称')} value={name} maxLength={120} onChange={event => setName(event.target.value)} />}
    <Button variant="primary" disabled={!listing || !canBrowse || loading || saving} loading={saving} onClick={() => {
      if (!listing || !node) return;
      setSaving(true);
      setError('');
      const binding = { locality: node.locality, hostId: node.hostId, hostName: node.name, path: listing.currentPath } as ProjectBinding;
      void choose(node.id, binding, save, name.trim()).catch(failure => setError(String(failure instanceof Error ? failure.message : failure))).finally(() => setSaving(false));
    }}>{t('选择此目录')}</Button>
  </div>;
}

export function ProjectSettings({ project, catalog, busy, save }: {
  project: Project; catalog: Catalog; busy: boolean;
  save(name: string, defaults: NonNullable<Project['defaults']>): void;
}) {
  const t = useTranslation();
  const [providerId, setProvider] = useState(project.defaults?.providerId ?? '');
  const [model, setModel] = useState(project.defaults?.model ?? '');
  const [thinking, setThinking] = useState(project.defaults?.thinking ?? '');
  const [tools, setTools] = useState(project.defaults?.tools ?? []);
  const [inherit, setInherit] = useState(project.defaults?.tools === undefined);
  const providers = catalog.providers.filter(provider => provider.capabilities.conversation && sameHost(project.binding, catalog.configs[provider.id]?.environment));
  const models = catalog.configs[providerId]?.models ?? [];
  const levels = models.find(item => item.value === model)?.effort?.options ?? [];
  return <form className="chat-stack" onSubmit={event => {
    event.preventDefault();
    const name = String(new FormData(event.currentTarget).get('name')).trim();
    if (name) save(name, { ...(providerId ? { providerId } : {}), ...(model ? { model } : {}), ...(thinking ? { thinking } : {}), ...(!inherit ? { tools } : {}) });
  }}>
    <Input name="name" label={t('项目名称')} maxLength={120} defaultValue={project.name} required />
    <Select label={t('默认提供方')} value={providerId} options={[{ value: '', label: t('提供方默认') }, ...providers.map(item => ({ value: item.id, label: item.name }))]}
      onChange={value => { setProvider(value); setModel(''); setThinking(''); }} />
    <Select label={t('默认模型')} value={model} options={[{ value: '', label: t('提供方默认') }, ...models]} onChange={value => { setModel(value); setThinking(''); }} />
    <Select label={t('思考强度')} value={thinking} options={[{ value: '', label: t('提供方默认') }, ...levels.map(value => ({ value, label: value }))]} onChange={setThinking} />
    <label><input type="checkbox" checked={inherit} onChange={event => setInherit(event.target.checked)} /> {t('继承默认工具')}</label>
    {!inherit && <div className="chat-model-options" role="group" aria-label={t('默认工具')}>
      {catalog.tools.filter(tool => tool.available !== false).map(tool => {
        const key = `${tool.module}.${tool.name}`;
        return <label key={key}><input type="checkbox" checked={tools.includes(key)} onChange={event => setTools(previous => event.target.checked ? [...previous, key] : previous.filter(item => item !== key))} /> {tool.label ?? key}</label>;
      })}
    </div>}
    <Button type="submit" loading={busy}>{t('保存')}</Button>
  </form>;
}
