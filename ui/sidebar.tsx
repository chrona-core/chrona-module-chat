import { useLayoutEffect, useMemo, useEffect, useRef, useState } from 'react';
import { useInfiniteQuery } from '@tanstack/react-query';
import { Archive, ChevronDown, ChevronRight, FolderGit2, FolderPlus, MessageSquare, Plus, Search, Server, X } from 'lucide-react';
import { Alert, Badge, Button, EmptyState, Input, Select, useModuleHost } from '@chrona/web-ui';
import { useTranslation } from '../locale';
import { sameHost } from '../projects';
import { needsAttention, type Catalog, type Conversation, type ConversationRunState, type ConversationSummary, type Project } from '../view-types';
import { menu, workspaceLabel, type Panel } from './workbench-controls';

type Props = {
  controls?: React.ReactNode; summary?: string;
  id: string; active?: Conversation['active']; rows: ConversationSummary[]; projects: Project[]; catalog?: Catalog;
  projectsLoading: boolean; projectsFailed: boolean; retryProjects(): void;
  search: string; setSearch(value: string): void; filter: string; setFilter(value: string): void; archived: boolean; setArchived(value: boolean): void;
  loading: boolean; failed: boolean; retry(): void; pending: Record<string, boolean>;
  extraActions(id: string): [string, () => void][];
  desktop: boolean; select(id?: string, preview?: boolean): void; edit(row: ConversationSummary, patch: Partial<ConversationSummary>): void;
  setSidebar(open: boolean): void; setPanel(panel: { kind: Panel; target?: string }): void;
  selectProject(project: Project): void; pinProject(project: Project): void; editProjectArchive(project: Project): void;
};

const conversationPageSize = 20;

// Keep closed Base UI menus stable when only the selected conversation changes.
function RowMenu({ label, actions }: { label: string; actions: Parameters<typeof menu>[1] }) {
  const latest = useRef(actions);
  useLayoutEffect(() => { latest.current = actions; });
  const signature = JSON.stringify(actions.map(([text, , disabled]) => [text, disabled]));
  return useMemo(() => menu(label, actions.map(([text, , disabled], index) =>
    [text, () => latest.current[index]?.[1](), disabled])), [label, signature]);
}

function channelDisplayName(name: string) {
  return name.toLowerCase() === 'qq' ? 'QQ' : name.toLowerCase() === 'mcp' ? 'MCP' : name.charAt(0).toUpperCase() + name.slice(1);
}
function groupRunState(rows: ConversationSummary[]): 'waiting' | 'running' | undefined {
  if (rows.some(row => row.runState === 'waiting')) return 'waiting';
  if (rows.some(row => row.runState === 'running')) return 'running';
  return undefined;
}
export function Sidebar({ controls, summary, id, desktop, extraActions, active, rows, projects, catalog, search, setSearch, filter, setFilter, archived, setArchived,
  loading, failed, retry, projectsLoading, projectsFailed, retryProjects, pending, select, edit, setSidebar, setPanel, selectProject, pinProject, editProjectArchive }: Props) {
  const t = useTranslation();
  const searchInput = useRef<HTMLInputElement>(null);
  const [visibleCounts, setVisibleCounts] = useState<Record<string, number>>({});
  const query = search.trim().toLowerCase();
  const host = useModuleHost();
  const [term, setTerm] = useState(query);
  useEffect(() => {
    const timer = setTimeout(() => setTerm(query), 180);
    return () => clearTimeout(timer);
  }, [query]);
  const searching = !!query || filter !== 'all';
  const args = { archived, limit: conversationPageSize, ...(term && { query: term }),
    ...(filter === 'attention' ? { attention: true } : filter === 'unread' ? { unread: true } : filter !== 'all' && { statuses: [filter] }) };
  const results = useInfiniteQuery({
    queryKey: ['chrona-module', host.moduleId, host.hash, 'list', 'search', args],
    enabled: searching && term === query,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) => host.call<{ items: ConversationSummary[]; nextCursor: string | null }>(
      'list', pageParam ? { ...args, cursor: pageParam } : args),
    getNextPageParam: page => page.nextCursor,
  });
  const attention = rows.filter(row => !row.archived && needsAttention(row)).length;
  const filtered = rows.filter(row => row.archived === archived);
  const matches = new Map<string, ConversationSummary>();
  for (const page of results.data?.pages ?? []) for (const row of page.items) matches.set(row.id, row);
  // Origin labels are available in the summary but not indexed by message search.
  if (query) for (const row of filtered) {
    if (row.origin?.name.toLowerCase().includes(query) &&
      (filter === 'all' || (filter === 'attention' ? needsAttention(row) : filter === 'unread' ? row.unread : row.runState === filter))) matches.set(row.id, row);
  }
  function renderRunDot(state?: ConversationRunState, className?: string, reason?: string) {
    if (!state) return null;
    const label = reason || (state === 'waiting' ? t('需要你回复') : state === 'running' ? t('执行中') : t('执行未完成'));
    return <span className={className ? `chat-run-dot ${className}` : 'chat-run-dot'} data-state={state} role="img" aria-label={label} title={label}>
      {state === 'running' && <span className="ui-spinner" aria-hidden="true" />}
    </span>;
  }
  function renderUnreadDot() {
    const label = t('未读回复');
    return <span className="chat-unread-dot" role="img" aria-label={label} title={label} />;
  }
  function renderRow(row: ConversationSummary, hideOrigin = false) {
    const liveState = row.runState === 'waiting' || row.id === id && active?.interactions?.some(item => item.status === 'pending')
      ? 'waiting' : row.id === id && active && !active.ended && !active.error && !active.executionError ? 'running' : row.runState;
    const reasons = [liveState === 'waiting' && t('需要你回复'), row.needsCheck && t('执行待核对'), row.queuePaused && t('队列已暂停')].filter(Boolean).join(' · ');
    const origin = !hideOrigin && row.origin ? channelDisplayName(row.origin.name) : '';
    const workspace = row.workspace && !row.workspace.projectId ? workspaceLabel(t, row.workspace) : '';
    return <li key={row.id} data-selected={row.id === id} data-run-state={liveState}>
      <Button size="sm" variant="ghost" title={row.title} aria-current={row.id === id ? 'page' : undefined} onClick={event => select(row.id, desktop && !event.ctrlKey && !event.metaKey && event.detail < 2)}
        onAuxClick={event => { if (desktop && event.button === 1) select(row.id); }}>
        {row.unread && renderUnreadDot()}
        {renderRunDot(reasons ? 'waiting' : liveState, undefined, reasons)}
        <span className="chat-row-copy">
          <span className="chat-row-title">{row.title}</span>
          {reasons ? <small className="chat-row-meta" title={reasons}>{reasons}</small> : (origin || workspace) && <span className="chat-row-details">
            {origin && <small className="chat-row-meta" title={origin}>{origin}</small>}
            {workspace && <small className="chat-row-meta" title={workspace}>{workspace}</small>}
          </span>}
        </span>
      </Button>
      <RowMenu label={`${row.title} · ${t('更多操作')}`} actions={[
        ...(desktop ? [[t('在新标签打开'), () => select(row.id)] as [string, () => void]] : []),
        [t(row.pinned ? '取消置顶' : '置顶'), () => void edit(row, { pinned: !row.pinned }), pending[`edit:${row.id}`]],
        [t(row.archived ? '取消归档' : '归档'), () => void edit(row, { archived: !row.archived }), pending[`edit:${row.id}`]],
        [t('重命名'), () => { setSidebar(false); setPanel({ kind: 'rename', target: row.id }); }],
        ...extraActions(row.id),
        [t('删除对话'), () => { setSidebar(false); setPanel({ kind: 'delete', target: row.id }); }],
      ]} />
    </li>;
  }

  function renderPagedRows(group: string, groupRows: ConversationSummary[], hideOrigin = false) {
    const key = `${archived}:${group}`;
    const limit = visibleCounts[key] ?? conversationPageSize;
    const visibleRows = groupRows.filter((row, index) => index < limit || row.id === id);
    return <>
      <ul>{visibleRows.map(row => renderRow(row, hideOrigin))}</ul>
      {visibleRows.length < groupRows.length && <Button className="chat-show-more" variant="ghost" size="sm"
        onClick={() => setVisibleCounts(counts => ({ ...counts, [key]: (counts[key] ?? conversationPageSize) + conversationPageSize }))}>
        <ChevronDown data-icon="inline-start" aria-hidden="true" />{t('显示更多对话')}
      </Button>}
    </>;
  }

    const activeProjects = projects.filter(project => !!project.archived === archived);
    const activeProjectIds = new Set(activeProjects.map(project => project.id));
    const pinnedRows = filtered.filter(row => row.pinned);
    const unpinnedOutsideProjects = filtered.filter(row => !row.pinned && (!row.workspace?.projectId || !activeProjectIds.has(row.workspace.projectId)));
    const channelMap = new Map<string, ConversationSummary[]>();
    for (const row of unpinnedOutsideProjects) {
      if (!row.origin) continue;
      const key = row.origin.name;
      const list = channelMap.get(key) ?? [];
      list.push(row);
      channelMap.set(key, list);
    }
    const recentRows = unpinnedOutsideProjects.filter(row => !row.origin);
    return <div className="chat-sidebar">
      <div className="chat-sidebar-top"><div className="chat-actions"><Button variant="primary" onClick={() => select()}><Plus />{t('新对话')}</Button>
      <Button variant="outline" size="icon-sm" aria-label={t('新建项目')} title={t('新建项目')} onClick={() => { setSidebar(false); setPanel({ kind: 'project-create' }); }}><FolderPlus /></Button>{controls}</div>
      {attention > 0 && <Button variant="outline" size="sm" aria-pressed={filter === 'attention' && !archived} onClick={() => {
        setFilter(filter === 'attention' && !archived ? 'all' : 'attention'); setArchived(false); setSearch('');
      }}>{t('待处理对话（{0}）', attention)}</Button>}
      {summary && <div className="chat-rail-summary">{summary}</div>}
      <div className="chat-search-box">
        <span className="chat-search-icon" aria-hidden="true"><Search size={14} /></span>
        <Input ref={searchInput} aria-label={t('搜索对话')} placeholder={t('搜索对话')} maxLength={300} value={search} onChange={event => setSearch(event.target.value)} />
        {search && <Button type="button" variant="ghost" size="icon-sm" className="chat-search-clear" aria-label={t('关闭搜索')} onClick={() => { setSearch(''); searchInput.current?.focus(); }}><X size={14} aria-hidden="true" /></Button>}
      </div>
      <Select hideLabel label={t('筛选对话')} value={filter} onChange={setFilter} options={[
        { value: 'all', label: t('所有对话') }, { value: 'attention', label: t('待处理') }, { value: 'waiting', label: t('需要你回复') },
        { value: 'running', label: t('执行中') }, { value: 'unread', label: t('未读回复') },
        { value: 'error', label: t('执行未完成') },
      ]} />
      {archived && <div className="chat-actions" role="status">{t('正在查看已归档')}<Button variant="ghost" size="xs" onClick={() => setArchived(false)}>{t('返回所有对话')}</Button></div>}
      </div>
      <div className="chat-sidebar-scroll">
      {searching ? (query !== term || results.isPending ? <p role="status">{t('正在读取对话…')}</p> : <>
        {results.isError && <Alert>{t('读取对话失败')} <Button variant="ghost" onClick={() => void (results.isFetchNextPageError ? results.fetchNextPage() : results.refetch())}>{t('重试')}</Button></Alert>}
        {!results.isError && !matches.size && <EmptyState title={t('没有匹配的对话')} />}
        <div className="chat-group" data-group="results"><ul>{Array.from(matches.values(), row => renderRow(row))}</ul></div>
        {results.hasNextPage && !results.isFetchNextPageError && <Button className="chat-show-more" variant="ghost" size="sm"
          loading={results.isFetchingNextPage} disabled={results.isFetching} onClick={() => void results.fetchNextPage()}>{t('显示更多对话')}</Button>}
      </>) : <>
      {loading && <p role="status">{t('正在读取对话…')}</p>}
      {failed && <Alert>{t('读取对话失败')} <Button variant="ghost" onClick={() => void retry()}>{t('重试')}</Button></Alert>}
      {projectsLoading && <p role="status">{t('正在读取项目…')}</p>}
      {projectsFailed && <Alert>{t('读取项目失败')} <Button variant="ghost" onClick={retryProjects}>{t('重试')}</Button></Alert>}
      {!loading && !failed && !projectsLoading && !projectsFailed && !filtered.length && !activeProjects.length && <EmptyState title={t('没有匹配的对话')} />}
      {pinnedRows.length > 0 && <div className="chat-group" data-group="pinned"><h2 className="chat-group-header">{t('已置顶')}</h2><ul>
        {pinnedRows.map(row => renderRow(row))}
      </ul></div>}
      {activeProjects.length > 0 && <div className="chat-group" data-group="projects"><h2 className="chat-group-header">{t('项目')}</h2>
        {activeProjects.map(project => {
          const projectRows = filtered.filter(row => !row.pinned && row.workspace?.projectId === project.id);
          const offline = project.binding.locality === 'remote' && catalog && !catalog.providers.some(provider => provider.available && !catalog.configs[provider.id]?.offline && sameHost(project.binding, catalog.configs[provider.id]?.environment));
          const aggState = groupRunState(projectRows);
          return <div className="chat-project" key={project.id}>
            <details open={projectRows.some(row => row.id === id) || undefined}>
              <summary title={workspaceLabel(t, project.binding)}><ChevronRight size={14} aria-hidden="true" />
                {project.binding.locality === 'local' ? <FolderGit2 size={14} aria-hidden="true" /> : <Server size={14} aria-hidden="true" />}
                <span>{project.name}</span>
                {projectRows.some(row => row.unread) && renderUnreadDot()}
                {renderRunDot(aggState, 'chat-group-state')}
                {offline && <Badge variant="warning">{t('离线')}</Badge>}
              </summary>
              {renderPagedRows(`project:${project.id}`, projectRows)}
            </details>
            <div className="chat-project-actions" onClick={event => event.stopPropagation()}>
              {!project.archived && <Button variant="ghost" size="icon-sm" aria-label={t('在此项目新建对话')} title={t('在此项目新建对话')} onClick={() => selectProject(project)}><Plus size={14} /></Button>}
            {menu(`${project.name} · ${t('更多操作')}`, [
              [t('项目设置'), () => { setSidebar(false); setPanel({ kind: 'project-edit', target: project.id }); }],
              [t(project.pinned ? '取消置顶' : '置顶'), () => pinProject(project)],
              [t(project.archived ? '取消归档' : '归档'), () => void editProjectArchive(project)],
              [t('删除项目'), () => { setSidebar(false); setPanel({ kind: 'project-remove', target: project.id }); }],
            ])}
            </div>
          </div>;
        })}
      </div>}
      {channelMap.size > 0 && <div className="chat-group" data-group="channels"><h2 className="chat-group-header">{t('渠道')}</h2>
        {[...channelMap.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([channel, channelRows]) => {
          const aggState = groupRunState(channelRows);
          return <div className="chat-project chat-channel" key={channel}>
            <details open={channelRows.some(row => row.id === id) || undefined}>
              <summary><ChevronRight size={14} aria-hidden="true" />
                <MessageSquare size={14} aria-hidden="true" />
                <span>{channelDisplayName(channel)}</span>
                {channelRows.some(row => row.unread) && renderUnreadDot()}
                {renderRunDot(aggState, 'chat-group-state')}
                <Badge>{channelRows.length}</Badge>
              </summary>
              {renderPagedRows(`channel:${channel}`, channelRows, true)}
            </details>
          </div>;
        })}
      </div>}
      {recentRows.length > 0 && <div className="chat-group" data-group="recent"><h2 className="chat-group-header">{t('最近')}</h2>
        {renderPagedRows('recent', recentRows)}
      </div>}
      </>}
      </div>
      <div className="chat-sidebar-footer"><Button variant="ghost" size="sm" aria-pressed={archived} onClick={() => setArchived(!archived)}><Archive size={14} />{t('已归档')}</Button></div>
    </div>;
}
