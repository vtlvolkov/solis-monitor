// Power outages trend (Events page): hours without grid per local day over the chosen period, from /api/events.
import { changePct, isoDay, outageDays, perDay, totalSeconds, type OutageDay } from './outageDays';
import type { EventItem } from './poll';

export interface OutageTrend {
  days: OutageDay[];                               // the last one is today, still going
  avg7: (number | null)[];                         // per day: mean seconds of the 7 days up to it; null until 7 whole days are known
  perDay: number | null;                           // seconds without grid per day, over the known part of the period
  changePct: number | null;                        // against as many days before; null if those are not all known
  clear: number;                                   // days without outages, of the `known` ones
  known: number;
  worst: { date: string; seconds: number } | null;
  lowest: { date: string; soc: number } | null;    // the lowest battery at an outage's end
}

/** The last `n` local days up to `now`. `outages` should reach back 2n days, for the comparison and the first averages. */
export function outageTrend(outages: EventItem[], now: number, n: number, firstDay: string | null): OutageTrend {
  const ref = new Date(now);
  const midnight = (back: number) => new Date(ref.getFullYear(), ref.getMonth(), ref.getDate() - back);
  const all = outageDays(outages, midnight(2 * n - 1), 2 * n, now, firstDay);
  const avg7 = all.map((d, i) => {                 // today is not over, so it gets no average
    const week = i < 6 || d.today ? [] : all.slice(i - 6, i + 1);
    return week.length && week.every((x) => x.known) ? totalSeconds(week) / 7 : null;
  });
  const before = all.slice(0, n), days = all.slice(n), known = days.filter((d) => d.known);
  const mean = perDay(days, now);
  const worst = known.reduce<OutageDay | null>((m, d) => (d.seconds > (m?.seconds ?? 0) ? d : m), null);
  const from = midnight(n - 1).getTime();
  let lowest: OutageTrend['lowest'] = null;
  for (const o of outages) {
    if (!o.end || o.soc_end == null || Date.parse(o.end) < from) continue;
    if (!lowest || o.soc_end < lowest.soc) lowest = { date: isoDay(new Date(o.end)), soc: o.soc_end };
  }
  return {
    days, avg7: avg7.slice(n), perDay: mean, known: known.length, clear: known.filter((d) => !d.seconds).length,
    changePct: changePct(mean, before.every((d) => d.known) ? perDay(before, now) : null),
    worst: worst && { date: worst.date, seconds: worst.seconds }, lowest,
  };
}
