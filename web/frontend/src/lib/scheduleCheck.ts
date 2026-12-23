// Schedule vs reality (Overview card), from /api/outage-schedule/check (poller/schedule_check.py `compare`).
import { locale, t, tx } from './i18n';

export interface CheckSpan { start: number; end: number }   // minutes from local midnight
export interface CheckDay { date: string; planned: CheckSpan[]; actual: CheckSpan[] }
export interface CheckPayload {
  configured: boolean;
  group?: string;
  tolerance_min?: number;
  min_matches?: number;
  since?: string | null;
  days_counted?: number;
  planned?: number; held?: number; missed?: number; unplanned?: number; unplanned_s?: number;
  start_delay_min?: number | null; overrun_min?: number | null; matched?: number;
  verdict_extra_min?: number | null;
  days?: CheckDay[];                                          // the last 7 kept days, newest first
}

export type CheckState = 'off' | 'waiting' | 'ready';

/** off: no schedule source; waiting: no planned outage has ended since the schedule began to be kept; ready. */
export function checkState(p: CheckPayload): CheckState {
  if (!p.configured) return 'off';
  return p.planned || p.unplanned || p.days?.some((d) => d.actual.length) ? 'ready' : 'waiting';
}

export const heldPct = (p: CheckPayload): number | null => (p.planned ? Math.round(((p.held ?? 0) / p.planned) * 100) : null);

/** "12 min later", "5 min earlier", "on time" (within a minute). */
export const signedMin = (m: number): string =>
  m > 0 ? t('{n} min later', { n: m }) : m < 0 ? t('{n} min earlier', { n: -m }) : t('on time');

export const dayLabel = (iso: string): string =>
  new Date(`${iso}T12:00:00`).toLocaleDateString(locale(), { weekday: 'short', day: 'numeric' });

export const sinceLabel = (iso: string): string =>
  new Date(`${iso}T12:00:00`).toLocaleDateString(locale(), { day: 'numeric', month: 'long' });

/** What the last line says about the battery verdict: counted, or how many more finished outages it waits for. */
export function verdictLine(p: CheckPayload): { tone: 'ok' | 'muted'; text: string } | null {
  if (p.verdict_extra_min) return { tone: 'ok', text: t('The battery verdict for planned outages now counts the usual {n} min overrun.', { n: p.verdict_extra_min }) };
  const k = p.min_matches ?? 5, m = p.matched ?? 0;
  if (m < k) return { tone: 'muted', text: t('Matched outages so far: {m} of {k}. After that the battery verdict allows for late returns.', { m, k }) };
  return null;
}

// The Events page: one period (the last 7/30/90 days or one day), from /api/outage-schedule/check?days=|date=.
export interface PeriodDay {
  date: string; planned_min: number; off_min: number;
  held: number; late: number; missed: number; unplanned: number; overrun_min: number | null;
}
export interface PeriodSlot {
  planned: [string, string] | null;             // HH:MM–HH:MM, null for an unplanned outage
  actual: [string, string | null] | null;       // null: missed; end null: still going
  delay_min: number | null; overrun_min: number | null; held: boolean;
}
export interface PeriodPayload {
  configured: boolean; group?: string; tolerance_min?: number;
  first?: string; last?: string; since?: string | null; days_counted?: number; emergency_days?: number;
  planned?: number; held?: number; missed?: number; unplanned?: number; unplanned_s?: number;
  start_delay_min?: number | null; overrun_min?: number | null; matched?: number;
  per_day?: PeriodDay[]; slots?: PeriodSlot[] | null; strip?: CheckDay | null;
}

/** Why a period has nothing to compare, or null when it has: emergency shutdowns, or no schedule kept (yet). */
export function emptyText(p: PeriodPayload): string | null {
  if (p.days_counted) return null;
  if (p.emergency_days) return t('Emergency shutdowns: the schedule does not apply, so there is nothing to compare.');
  if (p.since) return t('No schedule kept for this period. The schedule is kept since {date}.', { date: dayLabel(p.since) });
  return t('The schedule is kept from now on. The comparison appears after the first planned outage ends.');
}

export type SlotState = 'held' | 'late' | 'missed' | 'unplanned';
export const slotState = (s: PeriodSlot): SlotState =>
  !s.planned ? 'unplanned' : !s.actual ? 'missed' : s.held ? 'held' : 'late';
export const SLOT_TEXT: Record<SlotState, string> = { held: tx('held'), late: tx('late'), missed: tx('missed'), unplanned: tx('unplanned') };

/** "+12 min", "−5 min", "0 min" for the day table. */
export const plusMin = (m: number | null): string => (m == null ? '—' : `${m > 0 ? '+' : m < 0 ? '−' : ''}${Math.abs(m)} ${t('min')}`);
