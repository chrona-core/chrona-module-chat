import { useLocale } from '@chrona/web-ui';
import { useTranslation } from '../../locale';
import type { ProviderUsage } from '../../view-types';

export function MessageFooter({ usage }: { usage?: ProviderUsage }) {
  const t = useTranslation();
  const locale = useLocale();
  if (usage?.scope !== 'run') return null;
  const number = new Intl.NumberFormat(locale);
  const usd = new Intl.NumberFormat(locale, { style: 'currency', currency: 'USD', maximumFractionDigits: 4 });
  return <div className="chat-provider-hud chat-muted">
    <span>{t('{0} Token', number.format(usage.total))}</span>
    <span>{t('缓存读取 {0}', number.format(usage.cacheRead))}</span>
    <span>{t('缓存写入 {0}', number.format(usage.cacheWrite))}</span>
    <span>{t('本轮估算')} {usd.format(usage.cost)}</span>
  </div>;
}
