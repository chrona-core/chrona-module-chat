import { useEffect, useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import { Columns2, Pin, Plus, Undo2, X } from 'lucide-react';
import { Button } from '@chrona/web-ui';
import { menu } from './workbench-controls';
import { useTranslation } from '../locale';
import type { ChatTabs } from '../controller/use-chat-tabs';
import type { ConversationSummary } from '../view-types';

export function ChatTabBar({ tabs, rows, conversation, subscribe, read, mobile, split, dismiss, preload }: {
  conversation?: { id: string; title: string } | null;
  preload(id: string): void; mobile?: boolean; split?(id: string): void; dismiss?(): void;
  tabs: ChatTabs; rows: ConversationSummary[]; subscribe(fn: () => void): () => void; read(key: string): string;
}) {
  const t = useTranslation();
  const active = useRef<HTMLDivElement>(null);
  const hover = useRef<number | undefined>(undefined);
  const clearHover = () => window.clearTimeout(hover.current);
  useEffect(() => clearHover, []);
  const moving = useRef<string | null>(null);
  const summaries = new Map(rows.map(row => [row.id, row]));
  const { current, lastClosed } = tabs;
  function tabTitle(id: string | undefined, index: number) {
    if (!id) return t('新草稿 {0}', index + 1);
    return (conversation?.id === id && conversation.title) || summaries.get(id)?.title || t('正在读取对话…');
  }
  const drafts = useSyncExternalStore(subscribe, () => tabs.open.map(tab => read(tab.key) ? '1' : '0').join(''));
  useLayoutEffect(() => {
    const tab = active.current;
    if (!tab) return;
    const reveal = () => tab.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    reveal();
    if (mobile) return;
    const observer = new ResizeObserver(reveal);
    const strip = tab.parentElement!;
    observer.observe(strip);
    // Earlier titles can expand after the conversation list loads.
    for (const item of Array.from(strip.children)) {
      observer.observe(item);
      if (item === tab) break;
    }
    return () => observer.disconnect();
  }, [current.key, mobile, tabs.open.length]);
  return <nav className={mobile ? 'chat-mobile-tabs' : 'chat-tabs'} aria-label={t('已打开的对话')}>
    <div className="chat-tab-strip">
      {tabs.open.map((tab, index) => {
        const selected = current.key === tab.key;
        const row = tab.id ? summaries.get(tab.id) : undefined;
        const title = tabTitle(tab.id, index);
        const state = row?.needsCheck || row?.queuePaused ? 'waiting' : row?.runState;
        const status = row?.needsCheck ? t('执行待核对') : row?.queuePaused ? t('队列已暂停') : state === 'running' ? t('执行中') : state === 'waiting' ? t('需要你回复') : state === 'error' ? t('执行未完成') : '';
        return <div className="chat-tab" ref={selected ? active : undefined} data-current={selected} key={tab.key} draggable={!mobile}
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
          <Button type="button" size="xs" variant="ghost" className="chat-tab-select" aria-current={selected ? 'page' : undefined}
            onPointerEnter={event => {
              const target = tab.id;
              if (target && !selected && event.pointerType === 'mouse') hover.current = window.setTimeout(() => preload(target), 150);
            }} onPointerLeave={clearHover}
            title={title} onClick={() => { clearHover(); tabs.activate(tab); dismiss?.(); }} onDoubleClick={() => tabs.retain(tab.key)}>
            {row?.unread && <span className="chat-unread-dot" role="img" aria-label={t('未读回复')} />}
            {state && <span role="img" aria-label={status} title={status} className="chat-run-dot" data-state={state}>
              {state === 'running' && <span className="ui-spinner" />}
            </span>}
            <span className="chat-tab-title" data-preview={!!tab.preview}>{title}</span>
            {drafts[index] === '1' && <span className="chat-draft-dot" aria-label={t('有未发送草稿')} title={t('有未发送草稿')} role="img" />}
          </Button>
          {split && tab.id && !selected && <Button type="button" size="icon-sm" variant="ghost" aria-label={t('在右侧打开 {0}', title)} title={t('在右侧打开 {0}', title)} onClick={() => { tabs.retain(tab.key); split(tab.id!); }}><Columns2 /></Button>}
          {(mobile || tab.pinned) && <Button type="button" size="icon-sm" variant="ghost" aria-label={t('固定标签')} aria-pressed={!!tab.pinned} onClick={() => tabs.togglePin(tab)}><Pin /></Button>}
          {!tab.pinned && <Button type="button" size="icon-sm" variant="ghost" aria-label={t('关闭标签 {0}', title)} title={t('关闭标签 {0}', title)} onClick={() => tabs.close(tab.key)}><X /></Button>}
        </div>;
      })}
    </div>
    <Button type="button" size="xs" variant="ghost" aria-label={t('新建标签')} title={t('新建标签')} onClick={() => { tabs.create(); dismiss?.(); }}><Plus /></Button>
    {!mobile && menu(t('标签操作'), [
      [t(current.pinned ? '取消固定标签' : '固定标签'), () => tabs.togglePin(current)],
      [t('关闭其他标签'), tabs.closeOthers, !tabs.open.some(tab => tab.key !== current.key && !tab.pinned)],
      ...tabs.open.map((tab, index) => [String(index + 1) + ' · ' + tabTitle(tab.id, index),
        () => tabs.activate(tab)] as [string, () => void]),
    ])}
    {lastClosed && <Button type="button" size="xs" variant="ghost" aria-label={t('恢复关闭的标签')} title={t('恢复关闭的标签')} onClick={() => { tabs.activate(lastClosed); dismiss?.(); }}><Undo2 /></Button>}
  </nav>;
}
