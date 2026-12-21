import { useState } from 'react';
import { File, Folder } from 'lucide-react';
import { Alert, Button, CodeBlock, FilterablePicker, useIdempotentMutation, useModuleQuery } from '@chrona/web-ui';
import { useTranslation } from '../../locale';
import type { ConversationWorkspace, WorkspaceFiles, WorkspaceReview } from '../../view-types';
import { WorkspacePath, workspaceLabel } from '../workbench-controls';

type Source = { id: string; providerId: string; workspace: ConversationWorkspace };
function request({ id, providerId, workspace }: Source) {
  const { path, locality, hostId } = workspace;
  return { id, providerId, path, locality, hostId };
}
const fresh = { retry: false, staleTime: 0, gcTime: 0, placeholderData: undefined, refetchOnWindowFocus: false };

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
