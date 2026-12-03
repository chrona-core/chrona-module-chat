import { useLocale } from '@chrona/web-ui';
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
    {context && <span>
      <meter max={context.window} value={context.used} aria-label={t('上下文占用')} />{' '}
      {t('上下文占用')} {number.format(context.used)} / {number.format(context.window)} ({Math.round(100 * context.used / context.window)}%)
    </span>}
    {cost !== undefined && <span>{t(complete ? '会话估算' : '已知费用')} {usd.format(cost)}</span>}
  </div>;
}
