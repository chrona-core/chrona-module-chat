import { Badge, Button } from '@chrona/web-ui';
import { ArrowRight } from 'lucide-react';
import { useTranslation } from '../../locale';
import type { SubagentProjection, SubagentStatus } from '../../view-types';
import { subagentGroupStatus } from './run-transcript';
import { Trace, TraceCollapsible, TraceCollapsibleContent, TraceCollapsibleTrigger, TraceLine } from './trace';

export const statusLabels = {
  queued: '排队中', running: '执行中', waiting: '待审批', completed: '已完成', failed: '失败', cancelled: '已取消',
} as const satisfies Record<SubagentStatus, string>;

export function subagentElapsed(item: SubagentProjection) {
  if (!item.startedAt) return undefined;
  const elapsed = (item.endedAt ? Date.parse(item.endedAt) : Date.now()) - Date.parse(item.startedAt);
  return Number.isFinite(elapsed) && elapsed >= 0 ? Math.floor(elapsed / 1000) : undefined;
}

export function SubagentCard({ items, inspect, openConversation }: {
  items: SubagentProjection[]; inspect?(id: string): void; openConversation?(id: string): void;
}) {
  const t = useTranslation();
  const single = items.length === 1 ? items[0] : undefined;
  const waiting = items.filter(item => item.status === 'waiting').length;
  const running = items.filter(item => item.status === 'running').length;
  const completed = items.filter(item => item.status === 'completed').length;
  const failed = items.filter(item => item.status === 'failed').length;
  const groupState = subagentGroupStatus(items);
  const line = (item: SubagentProjection) => {
    const elapsed = subagentElapsed(item);
    return <TraceLine status={item.status === 'running' ? 'running' : item.status === 'failed' ? 'error' : undefined}>
      <span className="chat-subagent-dot" data-state={item.status} aria-hidden="true" />
      <strong title={item.title}>{item.title}</strong>
      <Badge>{item.runtimeLabel}</Badge>
      <span>{t(statusLabels[item.status])}</span>
      {elapsed !== undefined && <span className="chat-subagent-count">{t('{0} 秒', elapsed)}</span>}
      {item.stepCount !== undefined && <span className="chat-subagent-count">{t('{0} 步', item.stepCount)}</span>}
    </TraceLine>;
  };
  const details = (item: SubagentProjection) => inspect && <Button variant="ghost" size="icon-sm" aria-label={t('查看子代理 {0} 的详情', item.title)} onClick={() => inspect(item.id)}><ArrowRight aria-hidden="true" /></Button>;
  const progress = (item: SubagentProjection) => {
    const approval = item.execution === 'chrona' && item.pendingApproval;
    const text = approval ? t('等待审批 {0}', approval.tool) : item.error || item.summary;
    return text && <p className="chat-subagent-progress" title={text}>{text}</p>;
  };
  return <Trace className="chat-trace chat-subagent-card">
    <TraceCollapsible className="chat-subagent-collapse">
      <TraceCollapsibleTrigger>{single ? line(single) : <TraceLine>
        <span className="chat-subagent-dot" data-state={groupState} aria-hidden="true" />
        <strong>{t('子代理组')}</strong><span>{t('{0}/{1} 已完成', completed, items.length)}</span>
        {waiting > 0 && <span>{t('{0} 待审批', waiting)}</span>}
        {running > 0 && <span>{t('{0} 执行中', running)}</span>}
        {failed > 0 && <span>{t('{0} 失败', failed)}</span>}
      </TraceLine>}</TraceCollapsibleTrigger>
      <TraceCollapsibleContent className="chat-subagent-expanded">
        {single ? (single.prompt && <p>{single.prompt}</p>) || <p>{t('查看子代理详情')}</p> : <Trace>
          {items.map(item => <div key={item.id} className="chat-subagent-row"><div>{line(item)}{progress(item)}</div>{details(item)}</div>)}
        </Trace>}
        {single?.execution === 'chrona' && single.status === 'waiting' && single.conversationId && openConversation && <Button size="xs" variant="outline" onClick={() => openConversation(single.conversationId!)}>{t('去审批')}</Button>}
      </TraceCollapsibleContent>
    </TraceCollapsible>
    {single && <>{details(single)}{progress(single)}</>}
  </Trace>;
}
