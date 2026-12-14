import { useEffect, useId, useState } from 'react';
import { ArrowUp, Check, ChevronRight, Folder, Laptop, Pencil, Server } from 'lucide-react';
import { Badge, Button, Checkbox, FilterablePicker, Input, Select } from '@chrona/web-ui';
import { useTranslation } from './locale';
import { sameHost, supports } from './projects';
import type { Api } from './panels';
import type { Catalog, DirectoryListing, Project, ProjectBinding } from './view-types';

export function DirectoryPicker({ api, catalog, projectOnly, temporaryOnly, choose }: {
  api: Api; catalog: Catalog; projectOnly?: boolean; temporaryOnly?: boolean;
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
  const [editingPath, setEditingPath] = useState(false);
  const [search, setSearch] = useState('');
  const [retry, setRetry] = useState(0);
  const checkboxId = useId();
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
    setLoading(true);
    setError('');
    void api<DirectoryListing>('browse-directories', { providerId, ...(path ? { path } : {}), includeHidden: hidden }).then(value => {
      if (!cancelled) { setListing(value); setJump(value.currentPath); }
    }).catch(failure => { if (!cancelled) { setListing(undefined); setError(String(failure instanceof Error ? failure.message : failure)); } })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [api, providerId, path, hidden, canBrowse, retry]);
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
  function browse(next: string) {
    if (next !== current || error) {
      setLoading(true);
      if (path === next) setRetry(value => value + 1);
      else setPath(next);
    }
    setSearch('');
    setEditingPath(false);
  }
  const blocked = loading || saving || !canBrowse;
  const entries = listing?.entries ?? [];
  const items = listing?.parentPath && !search.trim() ? [{ name: '..', path: listing.parentPath, isGitRepo: false }, ...entries] : entries;
  return <FilterablePicker groups={[{ id: 'directories', items, notice: listing?.truncated ? t('目录列表已截断，可以输入路径跳转。') : undefined }]}
    getKey={entry => entry.path} getSearchText={entry => entry.name} onSelect={entry => browse(entry.path)}
    isItemDisabled={() => blocked} searchValue={search} onSearchChange={setSearch}
    searchPlaceholder={t('筛选当前目录下的文件夹…')} loading={canBrowse && loading} loadingText={t('正在读取目录…')}
    emptyText={error || t(!canBrowse ? '没有可浏览的执行节点' : search.trim() ? '没有匹配的目录' : '没有子目录')}
    renderItem={entry => ({ icon: entry.name === '..' ? <ArrowUp size={15} /> : <Folder size={15} />,
      title: entry.name === '..' ? t('返回上级目录') : entry.name,
      badges: entry.isGitRepo ? <Badge variant="accent">Git</Badge> : undefined, trailing: <ChevronRight size={14} aria-hidden="true" /> })}
    toolbar={<>
      <div className="ui-picker-pills" role="group" aria-label={t('执行节点')}>
        {[...nodes.values()].map(item => <Button key={item.id} size="sm" variant={item.id === providerId ? 'primary' : 'outline'}
          disabled={!item.available || saving} aria-pressed={item.id === providerId} title={item.reason} onClick={() => {
            if (item.id === providerId) return;
            setLoading(true); setListing(undefined); setJump(''); setPath(undefined); setSearch(''); setEditingPath(false); setProviderId(item.id);
          }}>
          {item.locality === 'local' ? <Laptop /> : <Server />}{item.name}{!item.available && ` · ${t('离线')}`}
        </Button>)}
        {listing?.roots.map(root => <Button key={root.path} variant="outline" size="sm" disabled={blocked} onClick={() => browse(root.path)}>{root.label}</Button>)}
      </div>
      {canBrowse && (editingPath ? <form className="ui-picker-path" onSubmit={event => { event.preventDefault(); if (jump.trim()) browse(jump.trim()); }}>
        <Input autoFocus aria-label={t('目录路径')} value={jump} onChange={event => setJump(event.target.value)} disabled={blocked} required />
        <Button type="submit" size="sm" disabled={blocked || !jump.trim()}>{t('跳转')}</Button>
        <Button variant="ghost" size="sm" onClick={() => setEditingPath(false)}>{t('取消')}</Button>
      </form> : <div className="ui-picker-path">
        <Button variant="ghost" size="icon-sm" aria-label={t('返回上级目录')} disabled={blocked || !listing?.parentPath} onClick={() => { if (listing?.parentPath) browse(listing.parentPath); }}><ArrowUp size={14} /></Button>
        <nav className="ui-picker-breadcrumbs" aria-label={t('目录路径')}><ol>{breadcrumbs.map(crumb => <li key={crumb.path}>
          <Button variant="ghost" size="sm" title={crumb.path} aria-current={crumb.path === current ? 'location' : undefined} disabled={blocked} onClick={() => browse(crumb.path)}>{crumb.label}</Button>
        </li>)}</ol></nav>
        <Button variant="ghost" size="icon-sm" aria-label={t('输入路径跳转')} title={t('输入路径跳转')} disabled={blocked} onClick={() => { setJump(current ?? ''); setEditingPath(true); }}><Pencil size={14} /></Button>
      </div>)}
    </>}
    footer={<>
      {current && <code className="ui-picker-target" title={current}>{current}</code>}
      {error && entries.length > 0 && <p role="alert">{error}</p>}
      {canBrowse && <div className="ui-picker-check"><Checkbox.Root id={`${checkboxId}-hidden`} checked={hidden} disabled={blocked} onCheckedChange={next => { setLoading(true); setHidden(next); }}><Checkbox.Indicator><Check size={14} /></Checkbox.Indicator></Checkbox.Root><label htmlFor={`${checkboxId}-hidden`}>{t('显示隐藏目录')}</label></div>}
      {!projectOnly && !temporaryOnly && <div className="ui-picker-check"><Checkbox.Root id={`${checkboxId}-save`} checked={save} disabled={saving} onCheckedChange={setSave}><Checkbox.Indicator><Check size={14} /></Checkbox.Indicator></Checkbox.Root><label htmlFor={`${checkboxId}-save`}>{t('同时保存为项目')}</label></div>}
      {save && <Input label={t('项目名称')} value={name} placeholder={breadcrumbs.at(-1)?.label} maxLength={120} onChange={event => setName(event.target.value)} />}
      <Button variant="primary" disabled={!listing || blocked} loading={saving} onClick={() => {
        if (!listing || !node) return;
        setSaving(true);
        setError('');
        const binding = { locality: node.locality, hostId: node.hostId, hostName: node.name, path: listing.currentPath } as ProjectBinding;
        void choose(node.id, binding, save, name.trim()).catch(failure => setError(String(failure instanceof Error ? failure.message : failure))).finally(() => setSaving(false));
      }}>{breadcrumbs.at(-1)?.label ? t('选择「{0}」', breadcrumbs.at(-1)!.label) : t('选择此目录')}</Button>
    </>} />;
}

export function ProjectSettings({ project, catalog, busy, save }: {
  project: Project; catalog: Catalog; busy: boolean;
  save(name: string, defaults: NonNullable<Project['defaults']>, allowDelegation: boolean): void;
}) {
  const t = useTranslation();
  const checkboxId = useId();
  const [providerId, setProvider] = useState(project.defaults?.providerId ?? '');
  const [model, setModel] = useState(project.defaults?.model ?? '');
  const [thinking, setThinking] = useState(project.defaults?.thinking ?? '');
  const [tools, setTools] = useState(project.defaults?.tools ?? []);
  const [inherit, setInherit] = useState(project.defaults?.tools === undefined);
  const [toolSearch, setToolSearch] = useState('');
  const providers = catalog.providers.filter(provider => provider.capabilities.conversation && sameHost(project.binding, catalog.configs[provider.id]?.environment));
  const models = catalog.configs[providerId]?.models ?? [];
  const levels = models.find(item => item.value === model)?.effort?.options ?? [];
  const filteredTools = catalog.tools.filter(tool => tool.available !== false && `${tool.module} ${tool.name} ${tool.label ?? ''}`.toLowerCase().includes(toolSearch.trim().toLowerCase()));
  return <form className="chat-stack" onSubmit={event => {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const name = String(fields.get('name')).trim();
    if (name) save(name, { ...(providerId ? { providerId } : {}), ...(model ? { model } : {}), ...(thinking ? { thinking } : {}), ...(!inherit ? { tools } : {}) }, fields.has('allowDelegation'));
  }}>
    <Input name="name" label={t('项目名称')} maxLength={120} defaultValue={project.name} required />
    <Select label={t('默认提供方')} value={providerId} options={[{ value: '', label: t('提供方默认') }, ...providers.map(item => ({ value: item.id, label: item.name }))]}
      onChange={value => { setProvider(value); setModel(''); setThinking(''); }} />
    <Select label={t('默认模型')} value={model} options={[{ value: '', label: t('提供方默认') }, ...models]} onChange={value => { setModel(value); setThinking(''); }} />
    <Select label={t('思考强度')} value={thinking} options={[{ value: '', label: t('提供方默认') }, ...levels.map(value => ({ value, label: value }))]} onChange={setThinking} />
    <div className="chat-check">
      <Checkbox.Root id={`${checkboxId}-inherit`} checked={inherit} onCheckedChange={setInherit}><Checkbox.Indicator><Check size={14} /></Checkbox.Indicator></Checkbox.Root>
      <label htmlFor={`${checkboxId}-inherit`}>{t('继承默认工具')}</label>
    </div>
    {!inherit && <div className="chat-stack">
      <Input label={t('搜索工具')} placeholder={t('搜索应用或工具')} value={toolSearch} onChange={event => setToolSearch(event.target.value)} />
      <div className="chat-model-options" role="group" aria-label={t('默认工具')}>
        {filteredTools.map(tool => {
          const key = `${tool.module}.${tool.name}`;
          const itemId = `${checkboxId}-${encodeURIComponent(key)}`;
          return <div key={key} className="chat-check">
            <Checkbox.Root id={itemId} checked={tools.includes(key)} onCheckedChange={checked => setTools(previous => checked ? [...previous, key] : previous.filter(item => item !== key))}><Checkbox.Indicator><Check size={14} /></Checkbox.Indicator></Checkbox.Root>
            <label htmlFor={itemId}>{tool.label ? `${tool.module} · ${tool.label}` : key}</label>
          </div>;
        })}
      </div>
    </div>}
    <label className="chat-check">
      <input name="allowDelegation" type="checkbox" defaultChecked={project.allowDelegation === true} />
      {t('允许子代理在此项目目录内运行')}
    </label>
    <Button type="submit" variant="primary" loading={busy}>{t('保存')}</Button>
  </form>;
}
