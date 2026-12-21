import { Button, Popover, ContextMeter, useLocale } from '@chrona/web-ui';
import { useTranslation } from '../../locale';

export function ProviderHud({ context, cost, complete }: {
  context?: { used: number; window: number }; cost?: number; complete: boolean;
}) {
  const t = useTranslation();
  const locale = useLocale();
  if (!context && cost === undefined) return null;
  const number = new Intl.NumberFormat(locale, { notation: 'compact', maximumFractionDigits: 1 });
  const usd = new Intl.NumberFormat(locale, { style: 'currency', currency: 'USD', maximumFractionDigits: 4 });
  return <div className="chat-provider-hud chat-muted">
    {context && context.window > 0 && <Popover.Root>
      <Popover.Trigger render={<Button variant="ghost" size="xs" />} aria-label={t('上下文占用')}>
        <span className="chat-context-label">{t('上下文')}</span><ContextMeter max={context.window} value={context.used} aria-label={t('上下文占用')} />
      </Popover.Trigger>
      <Popover.Portal><Popover.Positioner side="top" sideOffset={6} className="ui-menu-position">
        <Popover.Popup className="ui-select-popup chat-context-details">
          {t('上下文占用')} {number.format(context.used)} / {number.format(context.window)} ({Math.round(100 * context.used / context.window)}%)
          {cost !== undefined && <div>{t(complete ? '会话估算' : '已知费用')} {usd.format(cost)}</div>}
        </Popover.Popup>
      </Popover.Positioner></Popover.Portal>
    </Popover.Root>}
    {!context && cost !== undefined && <span>{t(complete ? '会话估算' : '已知费用')} {usd.format(cost)}</span>}
  </div>;
}
