import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { PanelLeftClose, PanelLeftOpen, Pin } from 'lucide-react';
import { Button } from '@chrona/web-ui';
import { useTranslation } from '../locale';
import { needsAttention, type ConversationSummary } from '../view-types';
import { menu } from './workbench-controls';

const pref = 'chrona.chat.sidebarCollapsed';
const widthKey = 'chrona.chat.sidebarWidth';
const clamp = (n: number) => Math.min(400, Math.max(200, n));

export function useConversationRail(surface: RefObject<HTMLDivElement | null>, split: boolean, rightPanel: boolean,
  rows: ConversationSummary[], id: string, openMobile: () => void) {
  const t = useTranslation();
  const [mode, setMode] = useState(() => localStorage.getItem(pref));
  const [manual, setWidth] = useState(() => Number(localStorage.getItem(widthKey)) || undefined);
  const [space, setSpace] = useState(0);
  const width = manual ? clamp(manual) : Math.max(224, Math.min(280, Math.round(space * .18)));
  function resetWidth() {
    setWidth(undefined);
    try { localStorage.removeItem(widthKey); } catch {}
  }
  const [peek, setPeek] = useState<'hover' | 'click'>();
  const timer = useRef<number | undefined>(undefined);
  const trigger = useRef<HTMLButtonElement>(null);
  const drag = useRef<number | undefined>(undefined);
  const swipe = useRef<{ x: number; y: number } | undefined>(undefined);
  useLayoutEffect(() => {
    const root = surface.current!;
    const panel = rightPanel && root.querySelector('.chat-task-inspector, .workspace-panel');
    const measure = () => setSpace(root.clientWidth - (panel ? panel.clientWidth : 0));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(root);
    if (panel) observer.observe(panel);
    return () => observer.disconnect();
  }, [surface, rightPanel]);
  const docked = !split && mode !== 'true' && space >= (mode === 'false' ? width + 560 : 1224);
  const floating = !!peek && !docked;
  // Animate docking changes, never pointer resizing or restored widths.
  const previousMode = useRef(mode);
  useLayoutEffect(() => {
    const root = surface.current!;
    const changed = previousMode.current !== mode;
    previousMode.current = mode;
    if (!changed || split || floating || !space || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const grid = root.querySelector<HTMLElement>('.renderer-workspace');
    if (!grid?.animate || root.clientWidth < 768) return;
    const main = grid.querySelector<HTMLElement>('.workspace-main')!;
    const options = { duration: 240, easing: 'cubic-bezier(.2,.75,.25,1)' };
    const animation = docked ? grid.animate([{ gridTemplateColumns: '0px minmax(0, 1fr)' }, { gridTemplateColumns: width + 'px minmax(0, 1fr)' }], options)
      : main.animate([{ marginInlineStart: width + 'px' }, { marginInlineStart: '0px' }], options);
    return () => animation.cancel();
  }, [mode, docked, floating, split, space, surface, width]);
  function close() { clearTimeout(timer.current); setPeek(undefined); }
  function choose(value: string | null) {
    close(); setMode(value);
    try { if (value === null) localStorage.removeItem(pref); else localStorage.setItem(pref, value); } catch {}
  }
  function resize(value: number) {
    setWidth(clamp(value));
    try { localStorage.setItem(widthKey, String(clamp(value))); } catch {}
  }
  useEffect(() => {
    const root = surface.current!;
    const list = root.querySelector<HTMLElement>('.workspace-sidebar')!;
    const enter = () => clearTimeout(timer.current);
    function leave() {
      enter();
      if (peek === 'hover') timer.current = window.setTimeout(() => {
        if (!list.matches(':hover, :focus-within') && !list.querySelector('[data-popup-open]')) close();
      }, 350);
    }
    function outside(event: Event) {
      const target = event.target as Element;
      if (floating && !list.contains(target) && !trigger.current?.contains(target) && !target.closest('[role=menu], [role=listbox], [role=dialog], [data-base-ui-portal]')) close();
    }
    function key(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || Array.from(document.querySelectorAll('[role=dialog], [role=menu], [role=listbox]')).some(el => el.getClientRects().length && !el.closest('[hidden], [inert], [data-ending-style]'))) return;
      if (floating && event.key === 'Escape') {
        if (list.contains(document.activeElement)) trigger.current?.focus({ preventScroll: true });
        close();
      } else if (event.key.toLowerCase() === 'b' && (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && trigger.current?.offsetWidth) {
        event.preventDefault();
        if (floating) close(); else trigger.current.click();
      }
    }
    list.addEventListener('pointerenter', enter);
    list.addEventListener('pointerleave', leave);
    document.addEventListener('pointerdown', outside);
    document.addEventListener('focusin', outside);
    document.addEventListener('keydown', key);
    return () => {
      enter();
      list.removeEventListener('pointerenter', enter);
      list.removeEventListener('pointerleave', leave);
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('focusin', outside);
      document.removeEventListener('keydown', key);
    };
  }, [surface, floating, peek]);
  useEffect(() => { close(); }, [docked, split, id]);
  const others = rows.filter(row => !row.archived && row.id !== id);
  const counts = [
    ['waiting', others.filter(needsAttention).length, t('待处理')],
    ['error', others.filter(row => row.runState === 'error').length, t('执行异常')],
    ['unread', others.filter(row => row.unread).length, t('未读回复')],
    ['running', others.filter(row => row.runState === 'running' && !row.needsCheck).length, t('执行中')],
  ] as const;
  const statuses = counts.filter(([, count]) => count);
  const state = statuses[0]?.[0];
  const summary = statuses.map(([, count, label]) => label + ' · ' + count).join(' / ');
  const badge = state && !docked && <i aria-label={summary} role="img" data-state={state} className={'chat-rail-dot ' + (state === 'running' ? 'chat-pulse' : 'chat-unread-dot')} />;
  const label = t(docked || floating ? '收起会话列表' : '展开会话列表');
  const button = <Button ref={trigger} className="chat-sidebar-toggle" variant="ghost" size="icon-sm" aria-label={label}
    title={[label + ' (Ctrl/⌘ B)', summary].filter(Boolean).join('\n')} aria-expanded={docked || floating}
    onPointerEnter={event => {
      if (!docked && !peek && event.pointerType === 'mouse' && matchMedia('(hover: hover)').matches) {
        clearTimeout(timer.current); timer.current = window.setTimeout(() => setPeek('hover'), 250);
      }
    }} onPointerLeave={() => { if (!peek) clearTimeout(timer.current); }}
    onClick={event => {
      if (docked) choose('true');
      else if (floating) close();
      else {
        clearTimeout(timer.current); setPeek('click');
        if (!event.detail) requestAnimationFrame(() => surface.current?.querySelector<HTMLButtonElement>('.workspace-sidebar button')?.focus());
      }
    }}>{docked || floating ? <PanelLeftClose size={16} /> : <PanelLeftOpen size={16} />}{badge}</Button>;
  const controls = <div className="chat-rail-controls">
    {floating && !split && space >= width + 560 && <Button size="icon-sm" variant="ghost" title={t('固定会话列表')} aria-label={t('固定会话列表')} onClick={() => choose('false')}><Pin size={15} /></Button>}
    {menu(t('侧边栏显示方式'), [[(mode === null ? '✓ ' : '') + t('自动'), () => choose(null)],
      [(mode === 'false' ? '✓ ' : '') + t('始终展开'), () => choose('false')],
      [(mode === 'true' ? '✓ ' : '') + t('始终收起'), () => choose('true')]])}
    {floating && <Button size="icon-sm" variant="ghost" title={label} aria-label={label} onClick={close}><PanelLeftClose size={16} /></Button>}
  </div>;
  const handle = docked && <div className="chat-rail-resize" role="separator" aria-label={t('会话列表宽度')} aria-orientation="vertical" tabIndex={0}
    aria-valuemin={200} aria-valuemax={400} aria-valuenow={width} onDoubleClick={() => resetWidth()}
    onKeyDown={event => {
      if (event.key === 'Home') resetWidth();
      else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') resize(width + (event.key === 'ArrowLeft' ? -8 : 8));
      else return;
      event.preventDefault();
    }} onPointerDown={event => {
      if (event.button !== 0) return;
      drag.current = event.clientX - width; event.currentTarget.setPointerCapture(event.pointerId);
    }} onPointerMove={event => {
      if (drag.current !== undefined) setWidth(clamp(event.clientX - drag.current));
    }} onPointerUp={event => {
      if (drag.current === undefined) return;
      const next = event.clientX - drag.current;
      drag.current = undefined;
      if (next < 160) { setWidth(Number(localStorage.getItem(widthKey)) || undefined); choose('true'); }
      else resize(next);
    }} onLostPointerCapture={() => { drag.current = undefined; }} />;
  return { button, badge, summary, controls, handle, close, floating, docked, width,
    gesture: {
      onTouchStart(event: React.TouchEvent) {
        const touch = event.touches[0];
        swipe.current = touch && event.touches.length === 1 && touch.clientX < 28 && window.innerWidth < 768 ? { x: touch.clientX, y: touch.clientY } : undefined;
      },
      onTouchEnd(event: React.TouchEvent) {
        const start = swipe.current, end = event.changedTouches[0];
        swipe.current = undefined;
        if (start && end && end.clientX - start.x > 64 && Math.abs(end.clientY - start.y) < 32) openMobile();
      },
    },
  };
}
