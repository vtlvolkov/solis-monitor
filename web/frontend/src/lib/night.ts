// The night-charging cards (Battery savings, Night charge plan): the payload of /api/night-charging and the pure
// rules for what the cards say. The server does the arithmetic (web/backend/app/night.py).
import { locale, t } from './i18n';

export interface NightPeriod { charged_night_kwh: number; shifted_kwh: number; saved: number }

export interface NightPlan {
  charging_now: boolean; night_start: string; night_end: string;
  target_soc: number; capped: boolean; now_soc: number | null; floor_soc: number; max_soc: number;
  schedule_soc: number | null; capacity_kwh: number; day_need_kwh: number; can_give_kwh: number; enough: boolean;
  outage: { date: string; start: string; end: string; need_soc: number } | null;
}

export interface NightCycle {
  date: string; ongoing: boolean; charged_to: number; ran_out_at: string | null; bought_day_kwh: number; bought_day_cost: number;
}

export interface NightPayload {
  configured: boolean;
  tariff: { currency: string; day: number | null; night: number | null; night_start: string | null; night_end: string | null };
  today?: string;
  savings?: {
    today: NightPeriod; month: NightPeriod; total: NightPeriod & { since: string | null };
    days: { date: string; saved: number }[]; efficiency: number;
  };
  plan?: NightPlan | null;
  last?: NightCycle | null;
  plan_missing?: 'capacity' | 'poller' | 'history' | null;
}

/** "2026-10-02" -> "02.10.2026" / "02/10/2026" in the page's language. */
export const shortDate = (iso: string): string =>
  new Date(`${iso}T12:00:00`).toLocaleDateString(locale(), { day: '2-digit', month: '2-digit', year: 'numeric' });

/** "2026-12-21" -> "21.12" (today and tomorrow are words). */
export function dayLabel(iso: string, today: string | undefined): string {
  if (today && iso === today) return t('today');
  if (today) {
    const tomorrow = new Date(`${today}T12:00:00`);
    tomorrow.setDate(tomorrow.getDate() + 1);
    if (iso === tomorrow.toLocaleDateString('sv')) return t('tomorrow');
  }
  return new Date(`${iso}T12:00:00`).toLocaleDateString(locale(), { day: '2-digit', month: '2-digit' });
}

/** The card's headline for the plan. */
export function planHeadline(p: NightPlan): string {
  return p.charging_now ? t('Charge to {soc}% by {time}', { soc: p.target_soc, time: p.night_end }) : t('Charge to {soc}% tonight', { soc: p.target_soc });
}

/** How the last cycle went: the row's label and its value. */
export function cycleRow(c: NightCycle, today: string | undefined, nowSoc: number | null): { label: string; value: string } {
  const label = today && c.date === today ? t('Today') : t('Yesterday');
  const value = c.ran_out_at
    ? t('charged to {soc}%, empty at {time}', { soc: c.charged_to, time: c.ran_out_at })
    : c.ongoing && nowSoc != null
      ? t('charged to {soc}%, {now}% left now', { soc: c.charged_to, now: nowSoc })
      : t('charged to {soc}%, lasted the day', { soc: c.charged_to });
  return { label, value };
}

/** Why there is no plan. */
export function missingText(why: NightPayload['plan_missing']): string {
  if (why === 'capacity') return t('Set the battery capacity in Settings → Battery to get a plan.');
  if (why === 'history') return t('A plan needs a day or two of load history.');
  return t('The poller is not answering, so the battery limits are unknown.');
}
