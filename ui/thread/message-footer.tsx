import { Button, useLocale, useToast } from '@chrona/web-ui';
import { Copy, ChevronDown } from 'lucide-react';
import { useTranslation } from '../../locale';
import type { ProviderUsage } from '../../view-types';
import { menu } from '../workbench-controls';

export function CopyReplyButton({ text, outputs }: { text: string; outputs: string[] }) {
  const t = useTranslation();
  const toast = useToast();
  if (!text.trim()) return null;
  async function copy(value: string) {
    try {
      await navigator.clipboard.writeText(value);
      toast.add({ title: t('已复制'), timeout: 1600 });
    } catch (error) {
      console.error(JSON.stringify({ component: 'chat', event: 'copy_failed', error: String(error) }));
      toast.add({ title: t('复制失败') });
    }
  }
  return <>
    <Button type="button" variant="ghost" size="icon-sm" aria-label={t('复制消息')} title={t('复制消息')} onClick={() => void copy(text)}><Copy aria-hidden="true" /></Button>
    {outputs.length > 0 && menu(t('分段复制'), outputs.map((value, index) => {
      const summary = value.trim().replace(/\s+/g, ' ');
      return [String(index + 1) + ' · ' + summary.slice(0, 36) + (summary.length > 36 ? '…' : ''), () => void copy(value)];
    }), <>{t('分段复制')}<ChevronDown aria-hidden="true" /></>)}
  </>;
}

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
