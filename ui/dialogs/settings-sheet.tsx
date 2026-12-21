import { useState } from 'react';
import { FieldGroup, Alert, Badge, Button, Card, Checkbox, Collapsible, EmptyState, Input, Select } from '@chrona/web-ui';
import { ChevronDown } from 'lucide-react';
import { useTranslation } from '../../locale';
import { defaultConfirmationTimeoutSeconds, targetKey } from '../../tool-selection';
import type { Catalog, Conversation } from '../../view-types';

export function ConversationSettingsForm({ conversation, catalog, effortOptions, busy, save, focusTools }: {
  focusTools?: boolean;
  conversation: Conversation; catalog: Catalog; effortOptions: string[]; busy: boolean;
  save(next: Conversation['settings'], manualTools: boolean): Promise<void>;
}) {
  const t = useTranslation();
  const [thinking, setThinking] = useState(conversation.settings.thinking);
  const [minutes, setMinutes] = useState(String((conversation.settings.confirmationTimeoutSeconds ?? defaultConfirmationTimeoutSeconds) / 60));
  const [value, setValue] = useState(conversation.settings.tools);
  const [confirmTools, setConfirmTools] = useState(conversation.settings.confirmTools ?? {});
  const [query, setQuery] = useState('');
  const initialToolsKey = conversation.settings.tools.map(targetKey).sort().join('\n');
  const selected = new Set(value.map(targetKey));
  const tools = catalog.tools.filter(t => `${t.module} ${t.name} ${t.label ?? ''} ${t.description}`.toLowerCase().includes(query.trim().toLowerCase()));
  const groups = new Map<string, typeof tools>();
  for (const tool of tools) {
    const group = groups.get(tool.module) ?? [];
    group.push(tool);
    groups.set(tool.module, group);
  }
  const available = catalog.tools.filter(t => t.available !== false);
  return <form className="chat-stack" onSubmit={e => {
    e.preventDefault();
    const parsedMinutes = Number(minutes);
    const currentToolsKey = [...selected].sort().join('\n');
    const manualTools = currentToolsKey !== initialToolsKey;
    void save({
      ...conversation.settings,
      thinking,
      confirmationTimeoutSeconds: parsedMinutes * 60,
      tools: value,
      confirmTools: Object.fromEntries(Object.entries(confirmTools).filter(([key]) => selected.has(key))),
    }, manualTools);
  }} aria-label={t("对话设置")}>
    <Select label={t('思考强度')} options={[{ value: '', label: t('提供方默认') }, ...effortOptions.map(option => ({ value: option, label: option }))]} value={thinking} onChange={setThinking} />
    <Input label={t('工具确认等待时间（分钟）')} type="number" name="minutes" min={1} max={1440} required value={minutes} onChange={e => setMinutes(e.target.value)} />
    <div className="chat-stack">
      <div>
        <Input autoFocus={focusTools} label={t("搜索工具")} id="chat-tool-search" placeholder={t("搜索应用或工具")} value={query} onChange={e => setQuery(e.target.value)} />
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
              <FieldGroup.Root className="chat-stack">
                <FieldGroup.Legend className="sr-only">{t('{0} 的工具', app)}</FieldGroup.Legend>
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
                        {description && <p id={`${fieldId}-description`} className="chat-muted chat-user-text">{description}</p>}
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
              </FieldGroup.Root>
            </Collapsible.Panel>
          </Collapsible.Root>;
        })}
        {!groups.size && <EmptyState title={t("没有匹配的工具")} />}
      </div>
      <div className="chat-end"><Button type="submit" variant="primary" loading={busy}>{t("保存设置")}</Button></div>
    </div>
  </form>;
}

