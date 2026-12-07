import { Button, DropdownMenu } from '@chrona/web-ui';
import { MoreHorizontal } from 'lucide-react';
import type { useTranslation } from '../locale';
import type { ProjectBinding } from '../view-types';

export type Panel = 'model' | 'settings' | 'scope' | 'delivery' | 'history' | 'subagent' | 'rename' | 'delete' | 'context' | 'directories' | 'project-create' | 'project-edit' | 'project-remove' | 'project-save';

export function workspaceLabel(t: ReturnType<typeof useTranslation>, binding: ProjectBinding) {
    return `${binding.locality === 'local' ? t('本机') : binding.hostName} · ${binding.path}`;
  }
export function menu(label: string, actions: [string, () => void, boolean?][]) {
    return <DropdownMenu.Root><DropdownMenu.Trigger render={<Button variant="ghost" size="sm" aria-label={label} />}><MoreHorizontal /></DropdownMenu.Trigger>
      <DropdownMenu.Portal><DropdownMenu.Positioner className="ui-menu-position" sideOffset={6}><DropdownMenu.Popup className="shell-menu">
        {actions.map(([text, run, disabled]) => <DropdownMenu.Item key={text} disabled={disabled} onClick={run}>{text}</DropdownMenu.Item>)}
      </DropdownMenu.Popup></DropdownMenu.Positioner></DropdownMenu.Portal>
    </DropdownMenu.Root>;
  }
