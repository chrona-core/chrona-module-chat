import { memo, useLayoutEffect, useRef, useState } from 'react';
import { asyncDataLoaderFeature, hotkeysCoreFeature } from '@headless-tree/core';
import { useTree } from '@headless-tree/react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { useQueryClient } from '@tanstack/react-query';
import { AtSign, ChevronRight, Eye, File, Folder, GitBranch, RefreshCw } from 'lucide-react';
import { Alert, Button, CodeBlock, FilterablePicker, useIdempotentMutation, useModuleHost, useModuleQuery } from '@chrona/web-ui';
import { useTranslation } from '../../locale';
import type { ConversationWorkspace, WorkspaceFiles, WorkspaceReview } from '../../view-types';
import { WorkspacePath, workspaceLabel } from '../workbench-controls';

type Source = { id: string; providerId: string; workspace: ConversationWorkspace };
function request({ id, providerId, workspace }: Source) {
  const { path, locality, hostId } = workspace;
  return { id, providerId, path, locality, hostId };
}
const fresh = { retry: false, staleTime: 0, gcTime: 0, placeholderData: undefined, refetchOnWindowFocus: false };

type ExplorerProps = { source: Source; insert(path: string): void; preview(path: string, name: string): void };

type Entry = { name: string; kind: 'directory' | 'file' | 'error' | 'notice' };
type Position = { expanded: string[]; top: number };

export function WorkspaceExplorer(props: ExplorerProps) {
  const actions = useRef(props);
  useLayoutEffect(() => { actions.current = props; });
  // The workbench keys this view by conversation, provider, host and root.
  const [hidden, setHidden] = useState(false);
  const [ignored, setIgnored] = useState(false);
  return <FileTree key={Number(hidden) + 2 * Number(ignored)} actions={actions}
    hidden={hidden} ignored={ignored} setHidden={setHidden} setIgnored={setIgnored} />;
}

const FileTree = memo(function FileTree({ actions, hidden, ignored, setHidden, setIgnored }: {
  actions: { current: ExplorerProps }; hidden: boolean; ignored: boolean;
  setHidden(value: boolean): void; setIgnored(value: boolean): void;
}) {
  const t = useTranslation();
  const host = useModuleHost();
  const client = useQueryClient();
  const { source } = actions.current;
  const label = workspaceLabel(t, source.workspace);
  const scope = ['chrona-module', host.moduleId, host.hash, 'explorer', request(source)];
  const [saved] = useState(() => client.getQueryData<Position>(scope));
  const view = useRef<HTMLDivElement>(null);
  const restore = useRef(saved?.top ?? 0);
  const tree = useTree<Entry>({
    rootItemId: '/', initialState: { expandedItems: saved?.expanded ?? [] },
    features: [asyncDataLoaderFeature, hotkeysCoreFeature],
    getItemName: item => item.getItemData().name,
    isItemFolder: item => item.getItemData().kind === 'directory',
    scrollToItem: item => virtual.scrollToIndex(item.getItemMeta().index, { align: 'auto' }),
    onPrimaryAction: item => {
      const entry = item.getItemData();
      if (entry.kind === 'file') actions.current.preview(item.getId().slice(1), entry.name);
      if (entry.kind === 'error') void item.getParent()?.invalidateChildrenIds();
    },
    dataLoader: {
      getItem: () => ({ name: label, kind: 'directory' }),
      async getChildrenWithData(id) {
        const relative = id.slice(1);
        const prefix = id === '/' ? id : id + '/';
        const args = { ...request(source), action: 'list', relative };
        try {
          const { entries, truncated } = await client.fetchQuery({
            queryKey: [...scope, relative], staleTime: 30_000, gcTime: 300_000, retry: false,
            queryFn: () => host.call<WorkspaceFiles>('workspace', args),
          });
          const rows: { id: string; data: Entry }[] = entries
            .filter(entry => (hidden || !entry.name.startsWith('.')) && (ignored || !entry.ignored))
            .map(data => ({ id: prefix + data.name, data }));
          if (truncated || !rows.length) rows.push({ id: prefix + '/', data: { kind: 'notice', name: truncated ? t('仅显示部分结果') : t('此目录为空') } });
          return rows;
        } catch (error) {
          return [{ id: prefix + '/', data: { kind: 'error' as const, name: String(error) } }];
        }
      },
    },
  });
  const items = tree.getItems();
  const busy = tree.getState().loadingItemChildrens.length > 0;
  const virtual = useVirtualizer({ count: items.length, getScrollElement: () => view.current,
    estimateSize: () => 44, getItemKey: index => items[index].getId(), overscan: 5 });
  useLayoutEffect(() => {
    const element = view.current!;
    return () => { client.setQueryData(scope, { expanded: tree.getState().expandedItems, top: element.scrollTop }); };
  }, [tree, client]);
  useLayoutEffect(() => {
    if (restore.current && items.length && !busy) {
      virtual.scrollToOffset(restore.current);
      restore.current = 0;
    }
  }, [busy, items.length, virtual]);
  function refresh() {
    void client.invalidateQueries({ queryKey: scope, refetchType: 'none' });
    void tree.getRootItem().invalidateChildrenIds(true);
    for (const item of items) if (item.isFolder() && item.isExpanded()) void item.invalidateChildrenIds(true);
  }
  return <div className="chat-explorer">
    <div className="chat-explorer-root">
      <WorkspacePath label={label} />
      <Button variant="ghost" size="icon-sm" aria-pressed={hidden} aria-label={t('显示点文件和目录')} title={t('显示点文件和目录')} onClick={() => setHidden(!hidden)}><Eye /></Button>
      <Button variant="ghost" size="icon-sm" aria-pressed={ignored} aria-label={t('显示 Git 忽略项')} title={t('显示 Git 忽略项')} onClick={() => setIgnored(!ignored)}><GitBranch /></Button>
      <Button variant="ghost" size="icon-sm" disabled={busy} aria-label={t('刷新文件树')} title={t('刷新文件树')} onClick={refresh}><RefreshCw /></Button>
    </div>
    {busy && <div role="status" className="chat-muted">{t('正在读取目录…')}</div>}
    <div className="chat-tree-scroll" ref={view}>
      <div {...tree.getContainerProps(label)} aria-busy={busy} style={{ height: virtual.getTotalSize(), position: 'relative' }}>
        {virtual.getVirtualItems().map(row => {
          const item = items[row.index];
          const { name, kind } = item.getItemData();
          const path = item.getId().slice(1);
          return <div key={item.getId()} className="chat-tree-row" style={{ transform: 'translateY(' + row.start + 'px)', height: row.size, paddingInlineStart: Math.min(item.getItemMeta().level, 8) * 14 }}>
            <Button {...item.getProps()} size="sm" variant="ghost" title={kind === 'error' ? name : path}>
              {kind === 'directory' ? <><ChevronRight className="chat-tree-arrow" /><Folder /></> : kind === 'file' ? <File /> : null}
              <span>{kind === 'error' ? t('重试') + ' · ' + name : name}</span>
            </Button>
            {kind === 'file' && <Button size="icon-sm" variant="ghost" title={t('引用 {0}', path)} aria-label={t('引用 {0}', path)} onClick={() => actions.current.insert(path)}><AtSign /></Button>}
          </div>;
        })}
      </div>
    </div>
  </div>;
});

export function WorkspaceBrowser({ id, providerId, workspace, insert }: Source & { insert(path: string): void }) {
  const t = useTranslation();
  const [relative, setRelative] = useState('');
  const query = useModuleQuery<WorkspaceFiles>('workspace', { ...request({ id, providerId, workspace }), action: 'list', relative }, fresh);
  return <div className="chat-stack">
    <WorkspacePath label={workspaceLabel(t, workspace)} />
    {relative && <Button variant="outline" onClick={() => setRelative(relative.split('/').slice(0, -1).join('/'))}>{t('返回上级目录')} · {relative}</Button>}
    {query.isError && <Alert>{query.error.message} <Button onClick={() => void query.refetch()}>{t('重试')}</Button></Alert>}
    <FilterablePicker key={relative} groups={[{ id: 'workspace', items: query.data?.entries ?? [], notice: query.data?.truncated ? t('仅显示部分结果') : undefined }]}
      getKey={item => item.name} getSearchText={item => item.name} loading={query.isFetching} loadingText={t('正在读取目录…')}
      searchPlaceholder={t('筛选当前目录')} emptyText={t('没有匹配的文件')} isItemDisabled={() => query.isError || query.isFetching}
      renderItem={item => ({ icon: item.kind === 'directory' ? <Folder size={16} /> : <File size={16} />, title: item.name })}
      onSelect={item => {
        const path = relative ? relative + '/' + item.name : item.name;
        if (item.kind === 'directory') setRelative(path);
        else insert(path);
      }} />
    <div>{t('仅插入相对路径，不上传文件内容。')}</div>
  </div>;
}

export function WorkspaceReviewPanel({ id, providerId, workspace, open }: Source & { open(id: string): void }) {
  const t = useTranslation();
  const source = request({ id, providerId, workspace });
  const query = useModuleQuery<WorkspaceReview>('workspace', { ...source, action: 'review' }, fresh);
  const mutation = useIdempotentMutation<{ id: string }>('worktree', { requestKeyField: 'requestKey', retry: false });
  const pending = mutation.pendingReceipts.find(item => Object.entries(source).every(([key, value]) => item.args[key] === value));
  const [confirmation, setConfirmation] = useState<{ base: string; binding: string; requestKey: string }>();
  const data = query.data;
  const ready = data && !query.isError && !query.isFetching;
  return <div className="chat-stack chat-review">
    <WorkspacePath label={workspaceLabel(t, workspace)} />
    {workspace.worktree && <div>{t('来源目录')} · {workspace.worktree.source}</div>}
    <div>{t('显示当前目录变更，可能包含其他任务的修改。')}</div>
    <Button variant="outline" loading={query.isFetching} disabled={mutation.isPending} onClick={() => { setConfirmation(undefined); void query.refetch(); }}>{t('刷新差异')}</Button>
    {query.isError && <Alert>{query.error.message}</Alert>}
    {ready && <>
      <div>{t('比较基线')} · <code>{workspace.worktree?.base ?? data.head}</code></div>
      <div>HEAD · <code>{data.head}</code></div>
      {data.truncated && <Alert>{t('仅显示部分结果')}</Alert>}
      {data.changes && <CodeBlock code={data.changes} />}
      {data.patch && <CodeBlock code={data.patch} />}
      {!data.truncated && !data.patch && !data.changes && <div>{t('没有检测到变更')}</div>}
    </>}
    {mutation.isError && <Alert>{mutation.error.message}</Alert>}
    {mutation.data ? <Button onClick={() => open(mutation.data!.id)}>{t('打开独立会话')}</Button>
      : pending ? <Button loading={mutation.isPending} onClick={() => mutation.reconcile(pending)}>{t('核对原请求')}</Button>
      : ready && (confirmation ? <>
        <Alert>{t('从已提交的 HEAD 创建独立工作树和空白会话。未提交修改不会复制，关闭会话不会删除目录。')}</Alert>
        <div>{t('初始关闭 Chrona 应用工具，提供方自有工具不受此设置限制。')}</div>
        <div className="chat-actions">
          <Button variant="outline" disabled={mutation.isPending} onClick={() => setConfirmation(undefined)}>{t('取消')}</Button>
          <Button disabled={confirmation.base !== data.head || confirmation.binding !== data.binding} loading={mutation.isPending}
            onClick={() => mutation.mutate({ ...source, confirmed: true, ...confirmation })}>{t('确认创建工作树')}</Button>
        </div>
      </> : <Button onClick={() => setConfirmation({ base: data.head, binding: data.binding, requestKey: crypto.randomUUID() })}>{t('新建独立工作树')}</Button>)}
  </div>;
}
