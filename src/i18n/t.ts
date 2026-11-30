import { messages, type MessageKey } from './messages.en';

/** Look up a catalog string and fill `{param}` placeholders. Unknown keys return the key (visible in tests). */
export function t(key: MessageKey | string, params: Record<string, string | number> = {}): string {
  const s = (messages as Record<string, string>)[key] ?? key;
  return s.replace(/\{(\w+)\}/g, (m, k: string) => (k in params ? String(params[k]) : m));
}

export function ago(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 5) return t('time.justNow');
  if (s < 90) return t('time.secondsAgo', { n: s });
  if (s < 5400) return t('time.minutesAgo', { n: Math.round(s / 60) });
  return t('time.hoursAgo', { n: Math.round(s / 3600) });
}
