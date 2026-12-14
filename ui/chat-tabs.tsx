import { useEffect, useRef, useSyncExternalStore } from 'react';
import { Columns2, Pin, Plus, Undo2, X } from 'lucide-react';
import { Button } from '@chrona/web-ui';
import { menu } from './workbench-controls';
import { useTranslation } from '../locale';
import type { ChatTabs } from '../controller/use-chat-tabs';
import type { ConversationSummary } from '../view-types';

export function ChatTabBar({ tabs, rows, subscribe, read, mobile, split, dismiss }: {
  mobile?: boolean; split?(id: string): void; dismiss?(): void;
  tabs: ChatTabs; rows: ConversationSummary[]; subscribe(fn: () => void): () => void; read(key: string): string;
}) {
  const t = useTranslation();
  const active = useRef<HTMLButtonElement>(null);
  const moving = useRef<string | null>(null);
  const summaries = new Map(rows.map(row => [row.id, row]));
  const { current, lastClosed } = tabs;
  const drafts = useSyncExternalStore(subscribe, () => tabs.open.map(tab => read(tab.key) ? '1' : '0').join(''));
  useEffect(() => { active.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' }); }, [current.key]);
  return <nav className={mobile ? 'chat-mobile-tabs' : 'chat-tabs'} aria-label={t('已打开的对话')}>
    <div className="chat-tab-strip">
      {tabs.open.map((tab, index) => {
        const selected = current.key === tab.key;
        const row = tab.id ? summaries.get(tab.id) : undefined;
        const title = row?.title || (tab.id ? t('正在读取对话…') : t('新草稿 {0}', index + 1));
        const state = row?.runState;
        const status = state === 'running' ? t('执行中') : state === 'waiting' ? t('需要你回复') : state === 'error' ? t('执行未完成') : '';
        return <div className="chat-tab" data-current={selected} key={tab.key} draggable={!mobile}
          onDragStart={event => {
            moving.current = tab.key;
            event.dataTransfer.effectAllowed = 'move';
            event.dataTransfer.setData('application/x-chrona-tab', tab.key);
          }} onDragEnd={() => { moving.current = null; }}
          onDragOver={event => { if (moving.current !== null) event.preventDefault(); }}
          onDrop={event => {
            if (moving.current === null) return;
            event.preventDefault();
            tabs.move(moving.current, tab.key);
            moving.current = null;
          }} onAuxClick={event => {
          if (event.button === 1 && !tab.pinned) tabs.close(tab.key);
        }}>
          <Button type="button" size="xs" variant="ghost" ref={selected ? active : undefined} aria-current={selected ? 'page' : undefined}
            title={title} onClick={() => { tabs.activate(tab); dismiss?.(); }} onDoubleClick={() => tabs.retain(tab.key)}>
            {row?.unread && <span className="chat-unread-dot" role="img" aria-label={t('未读回复')} />}
            {state && <span role="img" aria-label={status} title={status} className="chat-run-dot" data-state={state}>
              {state === 'running' && <span className="ui-spinner" />}
            </span>}
            <span className="chat-tab-title" data-preview={!!tab.preview}>{title}</span>
            {drafts[index] === '1' && <span aria-label={t('有未发送草稿')} role="img">✎</span>}
          </Button>
          {split && tab.id && !selected && <Button type="button" size="xs" variant="ghost" aria-label={t('在右侧打开 {0}', title)} title={t('在右侧打开 {0}', title)} onClick={() => { tabs.retain(tab.key); split(tab.id!); }}><Columns2 /></Button>}
          {(selected || tab.pinned) && <Button type="button" size="xs" variant="ghost" aria-label={t('固定标签')} aria-pressed={!!tab.pinned} onClick={() => tabs.togglePin(tab)}><Pin /></Button>}
          {!tab.pinned && <Button type="button" size="xs" variant="ghost" aria-label={t('关闭标签 {0}', title)} onClick={() => tabs.close(tab.key)}><X /></Button>}
        </div>;
      })}
    </div>
    <Button type="button" size="xs" variant="ghost" aria-label={t('新建标签')} title={t('新建标签')} onClick={() => { tabs.create(); dismiss?.(); }}><Plus /></Button>
    {!mobile && tabs.open.length > 1 && menu(t('标签操作'), [
      [t('关闭其他标签'), tabs.closeOthers, !tabs.open.some(tab => tab.key !== current.key && !tab.pinned)],
      ...tabs.open.map((tab, index) => [String(index + 1) + ' · ' + (tab.id ? summaries.get(tab.id)?.title || t('正在读取对话…') : t('新草稿 {0}', index + 1)),
        () => tabs.activate(tab)] as [string, () => void]),
    ])}
    {lastClosed && <Button type="button" size="xs" variant="ghost" aria-label={t('恢复关闭的标签')} title={t('恢复关闭的标签')} onClick={() => { tabs.activate(lastClosed); dismiss?.(); }}><Undo2 /></Button>}
  </nav>;
}
