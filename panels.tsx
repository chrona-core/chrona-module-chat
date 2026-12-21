import { useEffect, useState } from 'react';
import { readImagePath } from './file-links';
import { useTranslation } from './locale';
import { ToolImage, type FileLinkClick } from './ui/thread/tool-trace';
import { FieldGroup, Alert, Badge, Button, Card, Checkbox, Collapsible, EmptyState } from '@chrona/web-ui';
import type { Conversation, ObservationScope, TranscriptItem } from './view-types';

export type Api = <T = Conversation>(tool: string, args?: Record<string, unknown>) => Promise<T>;
type Action = (fn: () => Promise<void>) => Promise<void>;
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

type HistoryItem = Exclude<TranscriptItem, { kind: 'user' }>;
export type HistoryPage = { status: 'available'; start?: number; itemPrefix?: string; textCursor?: string; fragment?: string; items: TranscriptItem[]; nextCursor: string | null; gaps: string[] }
  | { status: 'expired' | 'unsupported' };

export function TranscriptHistory({ api, id, runId, providerId, baseDir, onFileLink }: {
  api: Api; id: string; runId: string; providerId?: string; baseDir?: string; onFileLink?: FileLinkClick;
}) {
  const t = useTranslation();
  const [request, setRequest] = useState<{ cursor?: string }>({});
  const [items, setItems] = useState<HistoryItem[]>([]);
  const [gaps, setGaps] = useState(0);
  const [next, setNext] = useState<string | null>(null);
  const [status, setStatus] = useState<HistoryPage['status'] | 'loading' | 'failed'>('loading');
  useEffect(() => {
    let current = true;
    void api<HistoryPage>('transcript-page', {id, runId, ...request}).then(page => {
      if (!current) return;
      setStatus(page.status);
      if (page.status !== 'available') return;
      if (page.nextCursor && page.nextCursor === request.cursor) { setStatus('failed'); return; }
      setItems(previous => {
        const merged = request.cursor ? [...previous] : [];
        const seen = new Set(merged.map(item => item.id));
        for (const item of page.items) {
          if (item.kind === 'user' || item.id && seen.has(item.id)) continue;
          seen.add(item.id);
          merged.push(item);
        }
        return merged;
      });
      setGaps(count => (request.cursor ? count : 0) + page.gaps.length);
      setNext(page.nextCursor);
    }, error => {
      console.error(JSON.stringify({ component: 'chat', event: 'transcript_history_failed', error: String(error) }));
      if (current) setStatus('failed');
    });
    return () => { current = false; };
  }, [api, id, runId, request]);
  function load(cursor?: string) {
    setStatus('loading');
    setRequest(cursor ? { cursor } : {});
  }
  return <div className="chat-stack">
    {!!items.length && <ol className="chat-history" aria-label={t('会话执行记录')}>
      {items.map((item, index) => <li key={item.id ?? index} className="chat-history-item">
        {(item.kind === 'tool' || item.kind === 'result') && item.tool && <strong className="chat-user-text">{item.tool}</strong>}
        {item.kind === 'text' && item.thinking && <strong className="chat-user-text">{t('思考过程')}</strong>}
        <p className="chat-user-text">{item.kind === 'tool' ? item.args : item.text}</p>
        {item.kind === 'tool' && providerId && (() => {
          const path = readImagePath(item.tool, item.args);
          return path && <Collapsible.Root>
            <Collapsible.Trigger render={<Button variant="outline" size="sm" />}>{t('查看图片')}</Collapsible.Trigger>
            <Collapsible.Panel><ToolImage path={path} providerId={providerId} baseDir={baseDir} conversationId={id} runId={runId} onFileLink={onFileLink} /></Collapsible.Panel>
          </Collapsible.Root>;
        })()}
      </li>)}
    </ol>}
    <p role="status" className="chat-muted">
      {status === 'loading' && t('正在读取执行记录…')}
      {status === 'failed' && t('无法读取这页执行记录。')}
      {status === 'expired' && t('记录位置已失效，请从头重新加载。')}
      {status === 'unsupported' && t('这个提供方不支持执行记录分页。')}
      {status === 'available' && !next && (items.length ? t('已加载所有可读取的执行记录。') : t('没有可显示的执行记录。'))}
    </p>
    {gaps > 0 && <p className="chat-muted">{t('有 {0} 处记录无法读取。', gaps)}</p>}
    {status === 'available' && next && <Button variant="outline" onClick={() => load(next)}>{t('加载更多执行记录')}</Button>}
    {status === 'failed' && <Button variant="outline" onClick={() => load(request.cursor)}>{t('重试读取')}</Button>}
    {status === 'expired' && <Button variant="outline" onClick={() => load()}>{t('重新加载执行记录')}</Button>}
  </div>;
}

export function Scope({api, id, run, busy}: {api: Api; id: string; run: Action; busy: boolean}) {
  const t = useTranslation();
  const [value, setValue] = useState<ObservationScope>();
  const [error, setError] = useState('');
  async function load() {setValue(await api<ObservationScope>('observation-scope', {conversationId:id}));}
  useEffect(() => {
    void load().catch(error => {
      console.error(JSON.stringify({ component: 'chat', event: 'observation_scope_failed', error: String(error) }));
      setError(errorText(error));
    });
  }, [id, api]);
  if (!value) return error ? <Alert>{error}<Button disabled={busy} variant="outline" onClick={() => void run(load)}>{t("重试")}</Button></Alert> : <p role="status">{t("正在读取学习范围…")}</p>;
  return <form aria-label={t("Mind 学习范围设置")} onSubmit={e => {
    e.preventDefault(); const data = new FormData(e.currentTarget);
    void run(async () => setValue(await api<ObservationScope>('observation-scope', {conversationId:id, expectedRevision:value.revision, enabled:data.has('enabled'), excluded:data.has('excluded'), private:data.has('private')})));
  }} key={value.revision}>
    <FieldGroup.Root>
      <FieldGroup.Legend className="sr-only">{t("学习权限")}</FieldGroup.Legend>
      <div className="chat-stack">
        <div className="chat-check"><Checkbox.Root id="chat-scope-enabled" name="enabled" defaultChecked={value.enabled}><Checkbox.Indicator>✓</Checkbox.Indicator></Checkbox.Root><label htmlFor="chat-scope-enabled">{t("允许 Mind 观察对话")}</label></div>
        <div className="chat-check"><Checkbox.Root id="chat-scope-excluded" name="excluded" defaultChecked={value.conversation?.excluded}><Checkbox.Indicator>✓</Checkbox.Indicator></Checkbox.Root><label htmlFor="chat-scope-excluded">{t("从学习范围排除此对话")}</label></div>
        <div className="chat-check"><Checkbox.Root id="chat-scope-private" name="private" defaultChecked={value.conversation?.private}><Checkbox.Indicator>✓</Checkbox.Indicator></Checkbox.Root><label htmlFor="chat-scope-private">{t("将此对话设为私密")}</label></div>
      </div>
      <div className="chat-end"><Button type="submit" disabled={busy}>{t("保存范围")}</Button></div>
    </FieldGroup.Root>
  </form>;
}

export function Delivery({conversation, busy, refresh}: {conversation: Conversation; busy: boolean; refresh(): Promise<void>}) {
  const t = useTranslation();
  return <div className="chat-stack">
    {!conversation.deliveries.length && <EmptyState title={t("尚无交付回执")} />}
    {conversation.deliveries.map(item => <Card key={item.receiptId} title={item.state} description={item.error}>
      {item.members?.map(member => <p key={member.moduleId}>{member.name ?? member.moduleId} · {member.activation}</p>)}
      {item.approvalId && <a href={`/today?approval=${encodeURIComponent(item.approvalId)}`}>{t("打开审批")}</a>}
      <Collapsible.Root><Collapsible.Trigger render={<Button variant="ghost" size="sm" />}>{t("查看回执编号")}</Collapsible.Trigger><Collapsible.Panel><code className="chat-user-text">{item.receiptId}</code></Collapsible.Panel></Collapsible.Root>
    </Card>)}
    <div className="chat-end"><Button variant="outline" disabled={busy} onClick={() => void refresh()}>{t("核对交付回执")}</Button></div>
  </div>;
}
