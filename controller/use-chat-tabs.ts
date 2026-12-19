import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useModuleHost } from '@chrona/web-ui';
import type { Conversation, ConversationSummary, ProjectBinding } from '../view-types';

type DraftOptions = {
  emptyTools?: boolean;
  model?: Pick<Conversation['settings'], 'providerId' | 'model' | 'thinking'>;
  workspace?: { projectId?: string; binding: ProjectBinding; providerId?: string };
};
type Tab = { key: string; id?: string; preview?: boolean; pinned?: boolean; options?: DraftOptions };
type Session = { activeKey?: string; open: Tab[]; closed: Tab[] };
const fresh = (options?: DraftOptions): Tab => ({ key: `draft:${crypto.randomUUID()}`, options });

function readTabs(key: string, persistent = false): Session | undefined {
  try {
    const storage = persistent ? localStorage : sessionStorage;
    const value = JSON.parse(storage.getItem(key) ?? 'null');
    const valid = (tab: Tab) => typeof tab?.key === 'string' && (!tab.id || typeof tab.id === 'string');
    if (Array.isArray(value?.open) && value.open.every(valid) && Array.isArray(value.closed) && value.closed.every(valid)) return value;
  } catch (error) { console.warn('Chat tab restore failed', error); }
}

function restore(key: string): Session {
  return readTabs(key) ?? readTabs(key, true) ?? { open: [], closed: [] };
}

export function useChatTabs(rows: ConversationSummary[] | undefined, onSelect: (id: string) => void, fixedId?: string) {
  const host = useModuleHost();
  const storageKey = `chrona.chat.tabs.${host.moduleId}`;
  const [session, setSession] = useState(() => restore(storageKey));
  const params = new URL(useLocation(), location.origin).searchParams;
  const requested = fixedId ?? params.get('conversation');
  const draft = params.get('draft');
  const newChat = params.get('new') === '1' && !requested && draft === null;
  const resume = !requested && draft === null && !newChat;
  const lastKey = useRef(session.activeKey);
  const previous = session.open.find(tab => tab.key === lastKey.current)
    ?? session.open.find(tab => tab.id) ?? session.open[0];
  const blank = useMemo(() => newChat ? fresh() : undefined, [newChat]);
  const current: Tab = requested ? session.open.find(tab => tab.id === requested) ?? { id: requested, key: requested }
    : resume && previous ? previous
    : draft !== null ? session.open.find(tab => !tab.id && tab.key === draft) ?? previous ?? { key: '' }
    : blank && session.open.length ? blank : { key: '' };
  const id = current.id ?? '';
  const open = session.open.includes(current) ? session.open : [...session.open, current];
  const selection = useRef(current.key);
  const activeKey = current.key;
  useEffect(() => {
    selection.current = activeKey;
    lastKey.current = activeKey;
    if (newChat || (resume && activeKey)) navigate(current, true);
    setSession(prev => {
      if (prev.open.some(tab => tab.key === activeKey)) return prev;
      return { open: [...prev.open, current], closed: prev.closed.filter(tab => tab.key !== activeKey && (!id || tab.id !== id)) };
    });
  }, [activeKey, id, newChat, resume]);
  useLayoutEffect(() => {
    if (fixedId || !session.open.some(tab => tab.key === activeKey)) return;
    try { sessionStorage.setItem(storageKey, JSON.stringify({ ...session, activeKey })); }
    catch (error) { console.warn('Chat tab session save failed', error); }
    // Only navigation survives a closed window. Draft contents and settings stay session-local.
    try {
      const open = session.open.map(({ key, id, pinned, preview }) => ({ key, id, pinned, preview }));
      localStorage.setItem(storageKey, JSON.stringify({ open, activeKey, closed: [] }));
    } catch (error) { console.warn('Chat tab persistence failed', error); }
  }, [session, storageKey, activeKey, fixedId]);
  useEffect(() => {
    if (!rows) return;
    const visible = new Set(rows.map(row => row.id));
    setSession(prev => {
      const keep = (tab: Tab) => !tab.id || tab.id === id || visible.has(tab.id);
      if (prev.open.every(keep) && prev.closed.every(keep)) return prev;
      return { open: prev.open.filter(keep), closed: prev.closed.filter(keep) };
    });
  }, [rows]);
  function navigate(tab: Tab, replace = false) {
    selection.current = tab.key;
    const url = new URL(location.href);
    for (const key of ['new', 'conversation', 'draft', 'question', 'noticeRun']) url.searchParams.delete(key);
    if (tab.id) url.searchParams.set('conversation', tab.id);
    else url.searchParams.set('draft', tab.key);
    host.navigate(url.pathname + url.search, replace);
    onSelect(tab.id ?? '');
  }
  function activate(tab: Tab) {
    if (tab.key === current.key) return;
    setSession(prev => prev.open.some(item => item.key === tab.key) ? prev : ({
      open: [...prev.open, tab],
      closed: prev.closed.filter(item => item.key !== tab.key),
    }));
    navigate(tab);
  }
  function select(target = '', preview = false) {
    if (!target) {
      activate(open.find(tab => !tab.id) ?? fresh());
      return;
    }
    const existing = open.find(tab => tab.id === target);
    if (existing) {
      if (!preview) retain(existing.key);
      navigate(existing);
      return;
    }
    const tab = { id: target, key: target, preview };
    setSession(prev => ({
      open: [...prev.open.filter(item => {
        if (!preview || !item.preview || item.pinned) return true;
        const state = rows?.find(row => row.id === item.id)?.runState;
        return state === 'running' || state === 'waiting';
      }), tab],
      closed: prev.closed.filter(item => item.id !== target),
    }));
    navigate(tab);
  }
  function update(key: string, patch: Partial<Tab>) {
    setSession(prev => ({ ...prev, open: prev.open.map(tab => tab.key === key ? { ...tab, ...patch } : tab) }));
  }
  function retain(key: string) { update(key, { preview: false }); }
  function configure(options: DraftOptions) {
    setSession(prev => ({ ...prev, open: prev.open.map(tab => tab.key === activeKey ? { ...tab, options: { ...tab.options, ...options } } : tab) }));
  }
  function bind(conversationId: string) {
    const next = { key: conversationId, id: conversationId };
    setSession(prev => {
      const bindTab = (tab: Tab) => tab.key === activeKey ? { ...next, pinned: tab.pinned } : tab;
      if (!prev.open.some(tab => tab.key === activeKey)) {
        const alreadyOpen = prev.open.some(tab => tab.id === conversationId);
        return { ...prev, closed: prev.closed.map(bindTab).filter(tab => !alreadyOpen || tab.id !== conversationId) };
      }
      return { open: prev.open.filter(tab => tab.id !== conversationId).map(bindTab), closed: prev.closed.filter(tab => tab.id !== conversationId) };
    });
    if (selection.current === activeKey) navigate(next, true);
  }
  function move(key: string, before: string) {
    if (key === before) return;
    setSession(prev => {
      const item = prev.open.find(tab => tab.key === key);
      const index = prev.open.findIndex(tab => tab.key === before);
      if (!item || index < 0) return prev;
      const next = prev.open.filter(tab => tab !== item);
      next.splice(index, 0, { ...item, preview: false });
      return { ...prev, open: next };
    });
  }
  function closeOthers() {
    const keep = (tab: Tab) => tab.pinned || tab.key === activeKey;
    setSession(prev => ({ open: prev.open.filter(keep),
      closed: [...prev.open.filter(tab => !keep(tab)), ...prev.closed].filter((tab, index) => !tab.id || index < 10) }));
  }
  function close(key: string, deleted = false) {
    const index = open.findIndex(tab => tab.key === key);
    const item = open[index];
    if (!item) {
      if (deleted) setSession(prev => ({ ...prev, closed: prev.closed.filter(tab => tab.key !== key) }));
      return;
    }
    const remaining = open.filter(tab => tab !== item);
    if (!remaining.length) remaining.push(fresh());
    setSession(prev => ({ open: remaining, closed: deleted ? prev.closed : [item, ...prev.closed].filter((tab, i) => !tab.id || i < 10) }));
    if (key === activeKey) navigate(remaining[Math.min(index, remaining.length - 1)]!, true);
  }
  return { open, current, selection, activate, select, retain, bind, configure, close, move, closeOthers, storageKey,
    create: (options?: DraftOptions) => { const tab = fresh(options); activate(tab); return tab.key; },
    togglePin: (tab: Tab) => update(tab.key, { pinned: !tab.pinned, preview: false }),
    lastClosed: session.closed[0],
  };
}
export type ChatTabs = ReturnType<typeof useChatTabs>;
