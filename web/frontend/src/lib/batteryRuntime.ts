// Battery runtime at your usual load (Overview card): the payload of /api/battery-runtime and what the card says.
import { locale, t } from './i18n';

export interface RuntimePayload {
  available: boolean;
  missing: 'capacity' | 'poller' | 'history' | null;
  currency?: string;
  now: number;                              // epoch s
  start: number;                            // now, or the end of the night zone when it is charging now
  after_charge: boolean;
  soc: number; start_soc: number; floor: number; capacity_kwh: number;
  points: { t: number; soc: number }[];     // projected SOC every 15 min, from start
  runs_out_at: number | null;               // epoch s (to 5 min), null when it lasts until horizon_end
  night_start: number | null;               // the next night zone's start (two-zone tariff), else null
  horizon_end: number;                      // night_start, or 24 h ahead
  soc_at_end: number | null;
  grid_after: { kwh: number; cost: number } | null;   // bought at the day rate between runs_out_at and night_start
  usual_avg_w: number | null;
  busiest: { from: string; to: string; w: number } | null;
}

export const hm = (s: number): string => new Date(s * 1000).toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' });

/** The big time, the title and the line under it. */
export function headline(p: RuntimePayload): { big: string; title: string; hint: string; tone: 'ok' | 'warn' } {
  const from = p.after_charge
    ? t('at your usual load, from {soc}% after the night charge ({time})', { soc: p.start_soc, time: hm(p.start) })
    : t('at your usual load, from {soc}% now to the {floor}% floor', { soc: p.soc, floor: p.floor });
  if (p.runs_out_at != null && (p.night_start == null || p.runs_out_at < p.night_start)) {
    if (p.runs_out_at <= p.now) return { big: `${p.soc}%`, title: t('The battery is at its floor'), hint: t('The house runs from the grid until it charges again.'), tone: 'warn' };
    return { big: hm(p.runs_out_at), title: t('Lasts until about {time}', { time: hm(p.runs_out_at) }), hint: from, tone: 'warn' };
  }
  if (p.night_start != null) {
    return { big: hm(p.night_start), title: t('Lasts until the night rate at {time}', { time: hm(p.night_start) }),
             hint: t('at your usual load, about {left}% left then', { left: p.soc_at_end ?? '--' }), tone: 'ok' };
  }
  return { big: '24 h+', title: t('Lasts more than a day'), hint: t('at your usual load, about {left}% left in 24 hours', { left: p.soc_at_end ?? '--' }), tone: 'ok' };
}
