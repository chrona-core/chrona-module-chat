import { useEffect, useRef, useState } from 'react';
import { Alert, Badge, Button, Collapsible, Input, type PickerGroup } from '@chrona/web-ui';
import { Check, ChevronDown, Laptop, Search, Server, X } from 'lucide-react';
import { useTranslation } from '../../locale';
import type { Catalog, Conversation } from '../../view-types';

type ModelChoice = Pick<Conversation['settings'], 'providerId' | 'model' | 'thinking'>;
type ModelOption = ModelChoice & { label: string; key: string; available: boolean; isDefault: boolean; effort: boolean; host: string };
const vendorNames = new Map(Object.entries({ anthropic: 'Anthropic', openai: 'OpenAI', 'openai-codex': 'OpenAI Codex',
  google: 'Google', deepseek: 'DeepSeek', xai: 'xAI', zhipu: 'Zhipu / GLM', minimax: 'MiniMax', moonshot: 'Moonshot / Kimi', qwen: 'Qwen' }));

export function ModelPicker({ catalog, providerId, model, busy, choose }: {
  catalog: Catalog; providerId: string; model: string; busy: boolean; choose(choice: ModelChoice): void;
}) {
  const t = useTranslation();
  const [hostFilter, setHostFilter] = useState('');
  const [search, setSearch] = useState('');
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const searchInput = useRef<HTMLInputElement>(null);
  const selectedButton = useRef<HTMLButtonElement>(null);
  const hosts = catalog.providers.filter(provider => provider.capabilities.conversation).map(provider => {
    const config = catalog.configs[provider.id];
    const environment = config?.environment;
    const local = environment?.locality === 'local';
    return { provider, config, Icon: local ? Laptop : Server,
      label: local ? `${t('本机')} · ${environment.driverLabel}` : provider.name,
      available: provider.available && !config?.offline, warning: config?.offlineReason ?? config?.warning };
  });
  const multiple = hosts.length > 1;
  const filter = hosts.some(host => host.provider.id === hostFilter) ? hostFilter : '';
  const groups: PickerGroup<ModelOption>[] = [];
  for (const host of hosts) {
    const { provider, config, available, label, warning } = host;
    if (filter && filter !== provider.id) continue;
    if (!available) {
      groups.push({ id: provider.id, label, badge: <Badge variant="warning">{t('离线')}</Badge>, notice: warning || t('执行节点或驱动当前不可用'), items: [] });
      continue;
    }
    if (config?.modelsPending) {
      groups.push({ id: provider.id, label, notice: t('正在读取模型目录…'), items: [] });
      continue;
    }
    const vendors = new Map<string, ModelOption[]>();
    const models = config?.models.length ? config.models : [{ value: '', label: t('提供方默认'), effort: null }];
    for (const item of models) {
      const vendor = item.value.includes('/') ? item.value.split('/')[0] : '';
      const items = vendors.get(vendor) ?? [];
      items.push({ providerId: provider.id, model: item.value, thinking: item.effort?.default ?? '', available,
        label: item.label, key: `${provider.id}/${item.value}`, host: label, effort: !!item.effort, isDefault: item.value === (config?.defaultModel ?? '') });
      vendors.set(vendor, items);
    }
    for (const [vendor, items] of vendors) {
      const vendorLabel = vendor ? vendorNames.get(vendor) ?? vendor.split('-').map(word => word.charAt(0).toUpperCase() + word.slice(1)).join(' ') : t('默认');
      groups.push({ id: `${provider.id}/${vendor}`, label: multiple && !filter ? `${label} / ${vendorLabel}` : vendorLabel, badge: <Badge>{items.length}</Badge>, items });
    }
  }
  const selected = groups.flatMap(group => group.items).find(item => item.providerId === providerId && item.model === (model || catalog.configs[providerId]?.defaultModel || ''));
  const active = hosts.find(host => host.provider.id === filter) ?? (hosts.length === 1 ? hosts[0] : undefined);
  const term = search.trim().toLocaleLowerCase();
  const visibleGroups = groups.map(group => ({ ...group, items: !term ? group.items : group.items.filter(item =>
    `${item.host} ${item.label} ${item.model}`.toLocaleLowerCase().includes(term)) })).filter(group => group.items.length || group.notice != null);
  useEffect(() => { selectedButton.current?.scrollIntoView({ block: 'nearest' }); }, [selected?.key]);
  return <div className="ui-picker chat-model-picker">
    <div className="ui-picker-toolbar">
      {multiple ? <div className="ui-picker-pills" role="group" aria-label={t('执行节点')}>
        <Button size="sm" variant={filter ? 'outline' : 'primary'} aria-pressed={!filter} onClick={() => setHostFilter('')}>{t('全部')}</Button>
        {hosts.map(({ provider, Icon, label, available }) => <Button key={provider.id} size="sm" variant={filter === provider.id ? 'primary' : 'outline'}
          aria-pressed={filter === provider.id} onClick={() => setHostFilter(provider.id)}><Icon />{label}{!available && ` · ${t('离线')}`}</Button>)}
      </div> : active && <div className="ui-picker-pills"><Badge><active.Icon size={14} />{active.label}</Badge></div>}
      {active?.available && active.warning && <Alert>{active.warning}</Alert>}
    </div>
    <div className="ui-picker-box" onKeyDown={event => {
      if (event.altKey || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing ||
          (event.key !== 'ArrowDown' && event.key !== 'ArrowUp')) return;
      const target = event.target;
      if (!(target instanceof HTMLElement) || target !== searchInput.current && !target.classList.contains('ui-picker-item')) return;
      const options = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('.ui-picker-item:not(:disabled)'));
      const index = target === searchInput.current ? -1 : options.indexOf(target as HTMLButtonElement);
      const next = event.key === 'ArrowDown' ? options[index + 1] : options[index < 0 ? options.length - 1 : index - 1];
      if (next || event.key === 'ArrowUp' && index === 0) {
        event.preventDefault();
        (next ?? searchInput.current)?.focus();
      }
    }}>
      <div className="ui-picker-search">
        <Search size={15} aria-hidden="true" />
        <Input ref={searchInput} autoFocus aria-label={t('搜索模型')} placeholder={t('搜索模型')} value={search}
          onChange={event => { setSearch(event.target.value); if (event.target.value.trim()) setCollapsed(new Set()); }} />
        {search && <Button variant="ghost" size="icon-sm" className="ui-picker-clear" aria-label={t('清空筛选')} onClick={() => {
          setSearch('');
          searchInput.current?.focus();
        }}><X size={14} aria-hidden="true" /></Button>}
      </div>
      <div className="ui-picker-viewport ui-picker-list">
        {!visibleGroups.length && <div className="ui-picker-notice" role="status">{t('没有匹配的模型')}</div>}
        {visibleGroups.map(group => group.notice != null ? <div key={group.id}>
          <div className="ui-picker-group-label">{group.label}{group.badge}</div>
          <div className="ui-picker-notice">{group.notice}</div>
        </div> : <Collapsible.Root key={group.id} open={!collapsed.has(group.id)} onOpenChange={open => setCollapsed(previous => {
          const next = new Set(previous);
          if (open) next.delete(group.id);
          else next.add(group.id);
          return next;
        })}>
          <div className="ui-picker-group-label">
            <Collapsible.Trigger render={<Button size="xs" variant="ghost" className="chat-model-group-toggle" />}>
              <ChevronDown aria-hidden="true" />{group.label}
            </Collapsible.Trigger>
            {group.badge}
          </div>
          <Collapsible.Panel>{group.items.map(item => {
            const chosen = item.key === selected?.key;
            const id = item.model.slice(item.model.indexOf('/') + 1);
            return <Button type="button" variant="ghost" className="ui-picker-item" key={item.key} disabled={busy || !item.available}
              ref={chosen ? selectedButton : undefined} aria-pressed={chosen} data-selected={chosen || undefined}
              onClick={() => choose({ providerId: item.providerId, model: item.model, thinking: item.thinking })}>
              <span className="ui-picker-item-copy"><span>{item.label}</span>{id && id !== item.label && <small>{id}</small>}</span>
              <span className="ui-picker-item-meta">{item.isDefault && <Badge variant="info">{t('默认')}</Badge>}{item.effort && <Badge>{t('推理')}</Badge>}
                {chosen && <Check size={14} aria-hidden="true" />}</span>
            </Button>;
          })}</Collapsible.Panel>
        </Collapsible.Root>)}
      </div>
    </div>
  </div>;
}

