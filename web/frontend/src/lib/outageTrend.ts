// Power outages trend (Events page): hours without grid per local day over the chosen period, from /api/events.
// Outages are cut at local midnights, so one that runs past midnight counts towards both days.
import type { EventItem } from './poll';

export interface TrendDay {
  date: string;                                    // YYYY-MM-DD, local
  known: boolean;                                  // false: before the first reading
  seconds: number;
  avg7: number | null;                             // mean seconds of the 7 days up to this one; null until 7 whole days are known
}
export interface OutageTrend {
  days: TrendDay[];                                // the last one is today, still going
  perDay: number | null;                           // seconds without grid per day, over the known part of the period
  changePct: number | null;                        // against as many days before; null if those are not all known
  clear: number;                                   // days without outages, of the `known` ones
  known: number;
  worst: { date: string; seconds: number } | null;
  lowest: { date: string; soc: number } | null;    // the lowest battery at an outage's end
}

const iso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/** The last `n` local days up to `now`. `outages` should reach back 2n days, for the comparison and the first averages. */
export function outageTrend(outages: EventItem[], now: number, n: number, firstDay: string | null): OutageTrend {
  const ref = new Date(now);
  const midnight = (back: number) => new Date(ref.getFullYear(), ref.getMonth(), ref.getDate() - back);
  const spans = outages.filter((o) => o.start).map((o) => [Date.parse(o.start!), o.end ? Date.parse(o.end) : now]);
  const all: TrendDay[] = [];
  for (let back = 2 * n - 1; back >= 0; back--) {
    const a = midnight(back).getTime(), b = midnight(back - 1).getTime(), date = iso(midnight(back));
    const seconds = spans.reduce((sum, [s, e]) => sum + Math.max(0, Math.min(e, b) - Math.max(s, a)) / 1000, 0);
    all.push({ date, known: !firstDay || date >= firstDay, seconds, avg7: null });
  }
  const total = (days: TrendDay[]) => days.reduce((sum, d) => sum + d.seconds, 0);
  for (let i = 6; i < all.length - 1; i++) {       // today is not over, so it gets no average
    const week = all.slice(i - 6, i + 1);
    if (week.every((d) => d.known)) all[i].avg7 = total(week) / 7;
  }
  const before = all.slice(0, n), days = all.slice(n), known = days.filter((d) => d.known);
  const elapsed = known.length - 1 + (now - midnight(0).getTime()) / 86_400_000;      // today counts for the part that has passed
  const perDay = known.length && elapsed > 0 ? total(known) / elapsed : null;
  const prev = before.every((d) => d.known) ? total(before) / n : null;
  const worst = known.reduce<TrendDay | null>((m, d) => (d.seconds > (m?.seconds ?? 0) ? d : m), null);
  const from = midnight(n - 1).getTime();
  let lowest: OutageTrend['lowest'] = null;
  for (const o of outages) {
    if (!o.end || o.soc_end == null || Date.parse(o.end) < from) continue;
    if (!lowest || o.soc_end < lowest.soc) lowest = { date: iso(new Date(o.end)), soc: o.soc_end };
  }
  return {
    days, perDay, known: known.length, clear: known.filter((d) => !d.seconds).length,
    changePct: perDay != null && prev ? Math.round((perDay / prev - 1) * 100) : null,
    worst: worst && { date: worst.date, seconds: worst.seconds }, lowest,
  };
}
