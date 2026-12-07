import { useState } from 'react';
import { Button, useLocale } from '@chrona/web-ui';
import { Check, Copy } from 'lucide-react';
import { useTranslation } from '../../locale';
import type { ProviderUsage } from '../../view-types';

export function CopyReplyButton({ text, label = '复制消息' }: { text: string; label?: '复制消息' | '复制本次输出' }) {
  const t = useTranslation();
  const [copied, setCopied] = useState(false);
  if (!text.trim()) return null;
  const title = t(copied ? '已复制' : label);
  return <span className="message-actions" data-copied={copied || undefined}>
    <Button type="button" variant="ghost" size="icon-sm" aria-label={title} title={title} onClick={() => {
      void navigator.clipboard?.writeText(text).then(() => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1600);
      });
    }}>{copied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}</Button>
  </span>;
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
