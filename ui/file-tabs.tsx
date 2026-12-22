import { useEffect, useRef, useState } from 'react';
import { Alert, Button, FileTypeIcon, Popover, InlineRenderer, useLocale, type WorkspaceInput } from '@chrona/web-ui';
import { ChevronDown, ArrowLeft, Columns2, Maximize2, PanelRightClose, PanelRightOpen, Pin, X } from 'lucide-react';

type Resource = Extract<WorkspaceInput, { view: 'file' }>['file'];
type Tab = { key: string; file: Resource; pinned: boolean };
type Group = { tabs: Tab[]; active?: string; split: boolean; collapsed?: boolean; width?: number };
// Keep the Run-bound resource in this document; a drop from another window cannot supply a path.
let dragging: { tab: Tab; scope: string; remove(): void } | undefined;
const empty: Group = { tabs: [], split: true };

export function openResource(group: Group, file: Resource, mode?: 'keep' | 'side'): Group {
  file = { ...file, name: file.name || file.path.split(/[/\\]/).pop() || file.path };
  const key = JSON.stringify([file.providerId, file.baseDir, file.run?.id, file.run?.runId, file.path]);
  const existing = group.tabs.find(tab => tab.key === key);
  const tab = { key, file, pinned: !!mode || !!existing?.pinned };
  const index = existing ? group.tabs.indexOf(existing) : mode ? -1 : group.tabs.findIndex(item => !item.pinned);
  const tabs = group.tabs.slice();
  tabs[index < 0 ? tabs.length : index] = tab;
  return { ...group, collapsed: false, tabs, active: key, split: mode === 'side' || group.split };
}

function restore(scope:string):Group {
  try {
    const saved=JSON.parse(sessionStorage.getItem('chat.files.'+scope)??'null');
    if(!Array.isArray(saved?.files))return empty;
    let group={...empty,split:saved.split!==false};
    for(const file of saved.files) {
      if(typeof file?.path!=='string'||typeof file.providerId!=='string'||typeof file.name!=='string')continue;
      group=openResource(group,file,'keep');
    }
    return {...group,collapsed:saved.collapsed===true,width:Number.isFinite(saved.width)?saved.width:undefined,active:group.tabs.find(tab=>tab.key===saved.active)?.key};
  } catch {return empty;}
}

export function useFileTabs(scope: string, desktop: boolean, surface: React.RefObject<HTMLDivElement | null>) {
  const zh = useLocale() === 'zh-CN';
  const [listing, setListing] = useState(false);
  const [groups, setGroups] = useState<Record<string, Group>>({});
  const group = groups[scope] ?? restore(scope);
  const update = (change: (current: Group) => Group) => setGroups(old => ({ ...old, [scope]: change(old[scope] ?? group) }));
  const selected=useRef<HTMLDivElement>(null);
  useEffect(()=>{
    selected.current?.scrollIntoView({block:'nearest',inline:'nearest'});
    if(!groups[scope])return;
    const files=group.tabs.filter(tab=>tab.pinned).map(tab=>tab.file);
    try {
      if(files.length)sessionStorage.setItem('chat.files.'+scope,JSON.stringify({files,split:group.split,active:group.active,collapsed:group.collapsed,width:group.width}));
      else sessionStorage.removeItem('chat.files.'+scope);
    } catch { /* Storage may be disabled. */ }
  },[scope,groups[scope]]);
  const open = (file: Resource, mode?: 'keep' | 'side') => update(current => openResource(current, file, mode));
  const chosen = group.tabs.find(item => item.key === group.active) ?? group.tabs[0];
  const active = group.collapsed ? undefined : chosen;
  const collapse = () => update(current => ({ ...current, collapsed: true }));
  const width = group.width ?? 50;
  const resize = (value: number) => update(current => ({ ...current, width: Math.max(30, Math.min(70, value)) }));
  const full = !!active && (!desktop || !group.split);
  const select = (active?: string) => update(current => ({ ...current, active }));
  const close = (key: string) => {
    const focused = surface.current?.querySelector('.chat-file-pane:focus-within');
    if (focused) requestAnimationFrame(() => {
      const root = surface.current;
      if (!root || document.activeElement !== document.body) return;
      const origin = Array.from(root.querySelectorAll<HTMLElement>('.files-tree-row [title]')).find(node => node.title === active?.file.path);
      (selected.current?.querySelector('button') ?? origin ?? root.querySelector<HTMLElement>('.chat-task-main textarea:not(:disabled), .chat-extension-toggle'))?.focus({preventScroll:true});
    });
    update(current => {
      const tabs = current.tabs.filter(item => item.key !== key);
      const next = tabs[Math.min(current.tabs.findIndex(item => item.key === key), tabs.length - 1)];
      return { ...current, tabs, active: current.active === key ? next?.key : current.active };
    });
  };
  const dropTarget = {
    onDragOver(event: React.DragEvent) { if (dragging && dragging.scope !== scope) event.preventDefault(); },
    onDrop(event: React.DragEvent) {
      if (!dragging || dragging.scope === scope) return;
      event.preventDefault();
      open(dragging.tab.file,'keep');
      dragging.remove();
      dragging = undefined;
    },
  };
  const restoreButton = !active && chosen && <Button className="chat-file-restore" size="sm" variant="ghost" aria-label={zh?'恢复文件面板':'Restore files'} title={chosen.file.name} onClick={() => update(current => ({ ...current, collapsed: false }))}><PanelRightOpen size={16}/>{group.tabs.length}</Button>;
  const bar = active && <div className="chat-file-tabs" role="group" aria-label={zh?'文件标签':'File tabs'}>
    {full && <Button className="chat-file-back" size="sm" variant="ghost" aria-label={zh?'返回对话':'Back to chat'} title={zh?'返回对话':'Back to chat'} onClick={collapse}><ArrowLeft/><span>{zh?'返回对话':'Back to chat'}</span></Button>}
    <div className="chat-file-strip">
    {group.tabs.map(tab => <div key={tab.key} ref={tab===active?selected:null} draggable onDragStart={event => {
      dragging = { tab, scope, remove: () => close(tab.key) };
      event.dataTransfer.setData('application/x-chrona-tab', 'move');
    }} onDragEnd={() => { dragging = undefined; }}
      onDragOver={event => event.preventDefault()} onDrop={event => {
        event.preventDefault();
        if (dragging?.scope !== scope) return;
        event.stopPropagation();
        const key = dragging.tab.key;
        update(current => {
          const tabs = current.tabs.slice();
          const from = tabs.findIndex(item => item.key === key);
          if (from < 0) return current;
          tabs.splice(tabs.indexOf(tab), 0, ...tabs.splice(from, 1));
          return { ...current, tabs };
        });
      }}>
      <Button variant="ghost" size="sm" aria-pressed={tab === active} title={tab.file.path} onClick={() => select(tab.key)}
        onKeyDown={event=>{
          if(event.key==='Delete'){event.preventDefault();close(tab.key);return;}
          if(event.key!=='ArrowLeft' && event.key!=='ArrowRight')return;
          event.preventDefault();
          const delta=event.key==='ArrowLeft'?-1:1;
          select(group.tabs[(group.tabs.indexOf(tab)+delta+group.tabs.length)%group.tabs.length].key);
          requestAnimationFrame(()=>selected.current?.querySelector('button')?.focus());
        }}
        onDoubleClick={() => open(tab.file, 'keep')} onAuxClick={event => { if (event.button === 1) close(tab.key); }}>
        <FileTypeIcon name={tab.file.name ?? tab.file.path}/><span>{tab.pinned ? tab.file.name : <em>{tab.file.name}</em>}</span>
      </Button>
      {!tab.pinned && <Button variant="ghost" size="icon-sm" aria-label={zh?'保留标签':'Keep open'} onClick={() => open(tab.file,'keep')}><Pin/></Button>}
      <Button variant="ghost" size="icon-sm" aria-label={(zh?'关闭 ':'Close ') + tab.file.name} onClick={() => close(tab.key)}><X/></Button>
    </div>)}
    </div>
    {group.tabs.length > 1 && <Popover.Root open={listing} onOpenChange={setListing}>
      <Popover.Trigger render={<Button variant="ghost" size="sm" />} aria-label={zh?'全部文件':'All files'}>{group.tabs.length}<ChevronDown/></Popover.Trigger>
      <Popover.Portal><Popover.Positioner className="ui-menu-position" align="end" sideOffset={4}>
        <Popover.Popup className="ui-select-popup chat-all-files">
          {group.tabs.map(tab => <Button key={tab.key} size="sm" variant="ghost" aria-pressed={tab === active}
            onClick={() => {select(tab.key); setListing(false);}}><FileTypeIcon name={tab.file.name ?? tab.file.path}/>{tab.file.path}</Button>)}
        </Popover.Popup>
      </Popover.Positioner></Popover.Portal>
    </Popover.Root>}
    {desktop && active && <Button size="icon-sm" variant="ghost" aria-label={full ? (zh?'分屏':'Split') : (zh?'全宽':'Full width')}
      onClick={() => update(current => ({ ...current, split: !current.split }))}>{full ? <Columns2/> : <Maximize2/>}</Button>}
    {!full && <Button size="icon-sm" variant="ghost" aria-label={zh?'收起文件面板':'Collapse files'} onClick={collapse}><PanelRightClose/></Button>}
  </div>;
  const pane = active && <section className="chat-file-pane" aria-label={active.file.name} style={full ? undefined : { flexGrow: width / (100 - width) }}>
    {!full && <div className="chat-file-divider" role="separator" aria-orientation="vertical" tabIndex={0} aria-label={zh?'调整文件面板宽度':'Resize files'} aria-valuemin={30} aria-valuemax={70} aria-valuenow={Math.round(width)}
      onPointerDown={event => event.currentTarget.setPointerCapture(event.pointerId)}
      onPointerMove={event => {
        if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
        const pane = event.currentTarget.parentElement!;
        const left = pane.previousElementSibling!.getBoundingClientRect().left;
        const right = pane.getBoundingClientRect().right;
        resize(100 * (right - event.clientX) / (right - left));
      }} onDoubleClick={() => resize(50)} onKeyDown={event => {
        if (!['ArrowLeft','ArrowRight','Home'].includes(event.key)) return;
        event.preventDefault();
        resize(event.key === 'Home' ? 50 : width + (event.key === 'ArrowLeft' ? 5 : -5));
      }}/>}
    {bar}
    <InlineRenderer key={JSON.stringify([scope,active.file])} input={{ slot: 'files.workspace', view: 'file', scope, file: active.file,
      navigateFile: path => {
        const {providerId, baseDir, run} = active.file;
        // The provider returns canonical paths. Reuse tree-relative tabs under the same root.
        if (baseDir && !run && path.startsWith(baseDir + '/')) path = path.slice(baseDir.length + 1);
        open({providerId, baseDir, run, path, name:path.split(/[/\\]/).pop() || path}, 'keep');
      } }}
      fallback={<Alert>{zh?'文件工作区不可用，请检查 Files 和 Web 版本。':'File workspace unavailable. Check Files and Web.'} {active.file.path}</Alert>} />
  </section>;
  return { open, full, restoreButton, pane, dropTarget, activePath: active?.file.path };
}
