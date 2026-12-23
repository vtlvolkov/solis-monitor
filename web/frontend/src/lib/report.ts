// The weekly Telegram report (Settings → General): what /api/settings/weekly-report answers, and its texts.
import { locale, t, tx } from './i18n';

export interface ReportPayload {
  enabled: boolean;
  hour: number;
  next_at: string | null;            // the next Monday it goes out; null while off
  telegram: boolean | null;          // set up in the poller? null: the poller did not answer
  web: { can_change: boolean; reason: string | null };
}

/** Details the server may answer with, shown translated. */
export const SERVER_TEXTS = [tx('Telegram is not set up.'), tx('The hour must be from 0 to 23.'), tx('Poller unreachable')];

export const hourLabel = (h: number): string => `${String(h).padStart(2, '0')}:00`;

/** The line above the form: off, why it cannot go out, or when the next one does (in the site's own time). */
export function reportStatus(p: ReportPayload): { tone: 'ok' | 'warn' | 'muted'; text: string } {
  if (p.telegram === false) return { tone: 'warn', text: t('Telegram is not set up, so the report cannot be sent. Set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID first.') };
  if (!p.enabled || !p.next_at) return { tone: 'muted', text: t('Off') };
  const day = new Date(`${p.next_at.slice(0, 10)}T12:00:00`).toLocaleDateString(locale(), { day: 'numeric', month: 'long' });
  return { tone: 'ok', text: t('Next report: Monday, {day}, {time}', { day, time: p.next_at.slice(11, 16) }) };
}
