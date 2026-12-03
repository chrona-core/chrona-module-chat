import { useState } from 'react';
import { Alert, Badge, Button, FilterablePicker, type PickerGroup } from '@chrona/web-ui';
import { Check, Laptop, Server } from 'lucide-react';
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
  return <FilterablePicker groups={groups} value={selected} getKey={item => item.key} getSearchText={item => `${item.host} ${item.label} ${item.model}`}
    isItemDisabled={item => busy || !item.available} searchPlaceholder={t('搜索模型')} autoFocusSearch emptyText={t('没有匹配的模型')}
    onSelect={item => choose({ providerId: item.providerId, model: item.model, thinking: item.thinking })}
    toolbar={<>
      {multiple ? <div className="ui-picker-pills" role="group" aria-label={t('执行节点')}>
        <Button size="sm" variant={filter ? 'outline' : 'primary'} aria-pressed={!filter} onClick={() => setHostFilter('')}>{t('全部')}</Button>
        {hosts.map(({ provider, Icon, label, available }) => <Button key={provider.id} size="sm" variant={filter === provider.id ? 'primary' : 'outline'}
          aria-pressed={filter === provider.id} onClick={() => setHostFilter(provider.id)}><Icon />{label}{!available && ` · ${t('离线')}`}</Button>)}
      </div> : active && <div className="ui-picker-pills"><Badge><active.Icon size={14} />{active.label}</Badge></div>}
      {active?.available && active.warning && <Alert>{active.warning}</Alert>}
    </>}
    renderItem={(item, { selected }) => {
      const id = item.model.slice(item.model.indexOf('/') + 1);
      return { title: item.label, subtitle: id && id !== item.label ? id : undefined,
        badges: <>{item.isDefault && <Badge variant="info">{t('默认')}</Badge>}{item.effort && <Badge>{t('推理')}</Badge>}</>,
        trailing: selected ? <Check size={14} aria-hidden="true" /> : undefined };
    }} />;
}

