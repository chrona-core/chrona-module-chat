import { useEffect, useState } from 'react';
import { useTranslation } from './locale';
import { Alert, Badge, Button, Card, Checkbox, Collapsible, EmptyState, FilterablePicker, Input, type PickerGroup } from '@chrona/web-ui';
import { Check, ChevronDown, Laptop, Server } from 'lucide-react';
import { targetKey } from './tool-selection';
import type { Catalog, Conversation, ObservationScope } from './view-types';

export type Api = <T = Conversation>(tool: string, args?: Record<string, unknown>) => Promise<T>;
type Action = (fn: () => Promise<void>) => Promise<void>;
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

type HistoryItem = { id?: string; at: string } & (
  { kind: 'text' | 'result'; text: string; tool?: string } | { kind: 'tool'; tool: string; args: string }
);
type HistoryPage = { status: 'available'; items: HistoryItem[]; nextCursor: string | null; gaps: string[] }
  | { status: 'expired' | 'unsupported' };

export function TranscriptHistory({ api, id, runId }: {api: Api; id: string; runId: string}) {
  const t = useTranslation();
  const [request, setRequest] = useState<{ cursor?: string }>({});
  const [items, setItems] = useState<HistoryItem[]>([]);
  const [gaps, setGaps] = useState(0);
  const [next, setNext] = useState<string | null>(null);
  const [status, setStatus] = useState<HistoryPage['status'] | 'loading' | 'failed'>('loading');
  useEffect(() => {
    let current = true;
    void api<HistoryPage>('transcript-page', {id, runId, ...request}).then(page => {
      if (!current) return;
      setStatus(page.status);
      if (page.status !== 'available') return;
      if (page.nextCursor && page.nextCursor === request.cursor) { setStatus('failed'); return; }
      setItems(previous => {
        const merged = request.cursor ? [...previous] : [];
        const seen = new Set(merged.map(item => item.id));
        for (const item of page.items) {
          if (item.id && seen.has(item.id)) continue;
          seen.add(item.id);
          merged.push(item);
        }
        return merged;
      });
      setGaps(count => (request.cursor ? count : 0) + page.gaps.length);
      setNext(page.nextCursor);
    }, error => {
      console.error(JSON.stringify({ component: 'chat', event: 'transcript_history_failed', error: String(error) }));
      if (current) setStatus('failed');
    });
    return () => { current = false; };
  }, [api, id, runId, request]);
  function load(cursor?: string) {
    setStatus('loading');
    setRequest(cursor ? { cursor } : {});
  }
  return <div className="chat-stack">
    {!!items.length && <ol className="chat-history" aria-label={t('会话执行记录')}>
      {items.map((item, index) => <li key={item.id ?? index} className="chat-history-item">
        {item.tool && <strong className="chat-user-text">{item.tool}</strong>}
        <p className="chat-user-text">{item.kind === 'tool' ? item.args : item.text}</p>
      </li>)}
    </ol>}
    <p role="status" className="chat-muted">
      {status === 'loading' && t('正在读取执行记录…')}
      {status === 'failed' && t('无法读取这页执行记录。')}
      {status === 'expired' && t('记录位置已失效，请从头重新加载。')}
      {status === 'unsupported' && t('这个提供方不支持执行记录分页。')}
      {status === 'available' && !next && (items.length ? t('已加载所有可读取的执行记录。') : t('没有可显示的执行记录。'))}
    </p>
    {gaps > 0 && <p className="chat-muted">{t('有 {0} 处记录无法读取。', gaps)}</p>}
    {status === 'available' && next && <Button variant="outline" onClick={() => load(next)}>{t('加载更多执行记录')}</Button>}
    {status === 'failed' && <Button variant="outline" onClick={() => load(request.cursor)}>{t('重试读取')}</Button>}
    {status === 'expired' && <Button variant="outline" onClick={() => load()}>{t('重新加载执行记录')}</Button>}
  </div>;
}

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

export function Tools({ conversation, catalog, busy, save }: {conversation: Conversation; catalog: Catalog; busy: boolean; save(next: Conversation['settings']): Promise<void>}) {
  const t = useTranslation();
  const [value, setValue] = useState(conversation.settings.tools);
  const [confirmTools, setConfirmTools] = useState(conversation.settings.confirmTools ?? {});
  const [query, setQuery] = useState('');
  const selected = new Set(value.map(targetKey));
  const tools = catalog.tools.filter(t => `${t.module} ${t.name} ${t.label ?? ''} ${t.description}`.toLowerCase().includes(query.trim().toLowerCase()));
  const groups = new Map<string, typeof tools>();
  for (const tool of tools) {
    const group = groups.get(tool.module) ?? [];
    group.push(tool);
    groups.set(tool.module, group);
  }
  const available = catalog.tools.filter(t => t.available !== false);
  return <form className="chat-stack" onSubmit={e => {e.preventDefault(); void save({...conversation.settings, tools:value, confirmTools:Object.fromEntries(Object.entries(confirmTools).filter(([key]) => selected.has(key)))});}} aria-label={t("应用工具设置")}>
    <div className="chat-stack">
      <div>
        <Input label={t("搜索工具")} id="chat-tool-search" placeholder={t("搜索应用或工具")} value={query} onChange={e => setQuery(e.target.value)} />
      </div>
      <div className="chat-actions">
        <span className="chat-muted chat-selected-count">{t('已选 {0}', selected.size)}</span>
        <Button variant="outline" size="sm" type="button" onClick={() => setValue([])}>{t("全部关闭")}</Button>
        <Button variant="outline" size="sm" type="button" onClick={() => setValue(available.map(t => t.target))}>{t("全部启用")}</Button>
      </div>
      <div className="chat-tool-groups">
        {[...groups.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([app, entries]) => {
          const keys = new Set(entries.map(t => targetKey(t.target)));
          const additions = entries.filter(t => t.available !== false && !selected.has(targetKey(t.target)));
          const count = entries.filter(t => selected.has(targetKey(t.target))).length;
          return <Collapsible.Root key={`${app}:${!!query.trim()}`} defaultOpen={!!query.trim()}>
            <Collapsible.Trigger render={<Button type="button" variant="ghost" className="chat-tool-group-trigger" />}><span >{app}</span><span className="chat-muted">{count}/{entries.length}</span><ChevronDown data-icon="inline-end" /></Collapsible.Trigger>
            <Collapsible.Panel className="chat-tool-group-panel">
              <fieldset className="chat-stack">
                <legend className="sr-only">{t('{0} 的工具', app)}</legend>
                <div className="chat-actions">
                  <Button type="button" size="sm" variant="outline" disabled={!additions.length} onClick={() => setValue([...value, ...additions.map(t => t.target)])}>{t("启用本组")}</Button>
                  <Button type="button" size="sm" variant="outline" disabled={!count} onClick={() => setValue(value.filter(t => !keys.has(targetKey(t))))}>{t("关闭本组")}</Button>
                </div>
                <div className="chat-stack">
                  {entries.map(tool => {
                    const key = targetKey(tool.target), checked = selected.has(key);
                    const confirmation = confirmTools[key];
                    const mandatory = tool.policy === "ask";
                    const requiresConfirmation = mandatory || Array.isArray(confirmation);
                    const disabled = !checked && tool.available === false;
                    const fieldId = `chat-tool-${encodeURIComponent(key)}`;
                    const description = tool.reason || tool.description;
                    return <div key={key} className="chat-check" data-disabled={disabled || undefined}>
                      <Checkbox.Root id={fieldId} checked={checked} disabled={disabled} aria-describedby={description ? `${fieldId}-description` : undefined} onCheckedChange={checked => setValue(checked === true ? [...value, tool.target] : value.filter(candidate => targetKey(candidate) !== key))} ><Checkbox.Indicator>✓</Checkbox.Indicator></Checkbox.Root>
                      <div className="chat-field">
                        <label htmlFor={fieldId} className="chat-user-text">{tool.label || tool.name}</label>
                        {description && <p id={`${fieldId}-description`} className="chat-user-text">{description}</p>}
                        {checked && <div className="chat-check">
                          <Checkbox.Root id={`${fieldId}-confirm`} checked={requiresConfirmation} disabled={busy || mandatory} onCheckedChange={enabled => setConfirmTools(previous => {
                            const next = {...previous};
                            if (enabled) next[key] = Object.keys(tool.inputSchema?.properties ?? {}).filter(field => field.length > 0 && field.length <= 100).slice(0, 16);
                            else delete next[key];
                            return next;
                          })}><Checkbox.Indicator>✓</Checkbox.Indicator></Checkbox.Root>
                          <label htmlFor={`${fieldId}-confirm`}>{t('调用前确认')}</label>
                        </div>}
                      </div>
                    </div>;
                  })}
                </div>
              </fieldset>
            </Collapsible.Panel>
          </Collapsible.Root>;
        })}
        {!groups.size && <EmptyState title={t("没有匹配的工具")} />}
      </div>
      <div className="chat-end"><Button type="submit" disabled={busy}>{t("保存工具")}</Button></div>
    </div>
  </form>;
}

export function Scope({api, id, run, busy}: {api: Api; id: string; run: Action; busy: boolean}) {
  const t = useTranslation();
  const [value, setValue] = useState<ObservationScope>();
  const [error, setError] = useState('');
  async function load() {setValue(await api<ObservationScope>('observation-scope', {conversationId:id}));}
  useEffect(() => {
    void load().catch(error => {
      console.error(JSON.stringify({ component: 'chat', event: 'observation_scope_failed', error: String(error) }));
      setError(errorText(error));
    });
  }, [id, api]);
  if (!value) return error ? <Alert>{error}<Button disabled={busy} variant="outline" onClick={() => void run(load)}>{t("重试")}</Button></Alert> : <p role="status">{t("正在读取学习范围…")}</p>;
  return <form aria-label={t("Mind 学习范围设置")} onSubmit={e => {
    e.preventDefault(); const data = new FormData(e.currentTarget);
    void run(async () => setValue(await api<ObservationScope>('observation-scope', {conversationId:id, expectedRevision:value.revision, enabled:data.has('enabled'), excluded:data.has('excluded'), private:data.has('private')})));
  }} key={value.revision}>
    <fieldset>
      <legend className="sr-only">{t("学习权限")}</legend>
      <div className="chat-stack">
        <div className="chat-check"><Checkbox.Root id="chat-scope-enabled" name="enabled" defaultChecked={value.enabled}><Checkbox.Indicator>✓</Checkbox.Indicator></Checkbox.Root><label htmlFor="chat-scope-enabled">{t("允许 Mind 观察对话")}</label></div>
        <div className="chat-check"><Checkbox.Root id="chat-scope-excluded" name="excluded" defaultChecked={value.conversation?.excluded}><Checkbox.Indicator>✓</Checkbox.Indicator></Checkbox.Root><label htmlFor="chat-scope-excluded">{t("从学习范围排除此对话")}</label></div>
        <div className="chat-check"><Checkbox.Root id="chat-scope-private" name="private" defaultChecked={value.conversation?.private}><Checkbox.Indicator>✓</Checkbox.Indicator></Checkbox.Root><label htmlFor="chat-scope-private">{t("将此对话设为私密")}</label></div>
      </div>
      <div className="chat-end"><Button type="submit" disabled={busy}>{t("保存范围")}</Button></div>
    </fieldset>
  </form>;
}

export function Delivery({conversation, busy, refresh}: {conversation: Conversation; busy: boolean; refresh(): Promise<void>}) {
  const t = useTranslation();
  return <div className="chat-stack">
    {!conversation.deliveries.length && <EmptyState title={t("尚无交付回执")} />}
    {conversation.deliveries.map(item => <Card key={item.receiptId} title={item.state} description={item.error}>
      {item.members?.map(member => <p key={member.moduleId}>{member.name ?? member.moduleId} · {member.activation}</p>)}
      {item.approvalId && <a href={`/today?approval=${encodeURIComponent(item.approvalId)}`}>{t("打开审批")}</a>}
      <Collapsible.Root><Collapsible.Trigger render={<Button variant="ghost" size="sm" />}>{t("查看回执编号")}</Collapsible.Trigger><Collapsible.Panel><code className="chat-user-text">{item.receiptId}</code></Collapsible.Panel></Collapsible.Root>
    </Card>)}
    <div className="chat-end"><Button variant="outline" disabled={busy} onClick={() => void refresh()}>{t("核对交付回执")}</Button></div>
  </div>;
}
