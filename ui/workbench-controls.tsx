import { Button, DropdownMenu, Tooltip } from '@chrona/web-ui';
import { MoreHorizontal } from 'lucide-react';
import type { ReactNode } from 'react';
import type { useTranslation } from '../locale';
import type { ProjectBinding } from '../view-types';

export type Panel = 'model' | 'settings' | 'scope' | 'delivery' | 'history' | 'subagent' | 'rename' | 'delete' | 'context' | 'directories' | 'project-create' | 'project-edit' | 'project-remove' | 'project-save';

export function workspaceLabel(t: ReturnType<typeof useTranslation>, binding: ProjectBinding) {
    return `${binding.locality === 'local' ? t('本机') : binding.hostName} · ${binding.path}`;
  }
export function WorkspacePath({ label, container }: { label: string; container: HTMLElement | null }) {
  return <Tooltip.Root>
    <Tooltip.Trigger render={<span className="chat-workspace-path" tabIndex={0} />}>{label}</Tooltip.Trigger>
    <Tooltip.Portal container={container}><Tooltip.Positioner align="end" side="bottom" sideOffset={6} className="ui-menu-position">
      <Tooltip.Popup className="ui-tooltip chat-workspace-tooltip" aria-hidden="true">{label}</Tooltip.Popup>
    </Tooltip.Positioner></Tooltip.Portal>
  </Tooltip.Root>;
}
export function menu(label: string, actions: [string, () => void, boolean?][], icon?: ReactNode) {
    return <DropdownMenu.Root><DropdownMenu.Trigger render={<Button variant="ghost" size="sm" aria-label={label} title={label} />}>
      {icon ?? <MoreHorizontal aria-hidden="true" />}
    </DropdownMenu.Trigger>
      <DropdownMenu.Portal><DropdownMenu.Positioner className="ui-menu-position" side={icon ? 'top' : 'bottom'} sideOffset={6}><DropdownMenu.Popup className="shell-menu">
        {actions.map(([text, run, disabled]) => <DropdownMenu.Item key={text} disabled={disabled} onClick={run}>{text}</DropdownMenu.Item>)}
      </DropdownMenu.Popup></DropdownMenu.Positioner></DropdownMenu.Portal>
    </DropdownMenu.Root>;
  }
