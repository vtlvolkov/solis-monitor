// Outages this month (Overview card): pure sums over the outages of /api/events. An outage that runs past midnight
// counts towards both days (and both months), see outageDays.ts.
import { changePct, outageDays, perDay, totalSeconds, type OutageDay } from './outageDays';
import type { EventItem } from './poll';

export interface OutageMonth {
  count: number;                 // outages that started this month (or were going on when it began)
  seconds: number;               // time without grid inside this month
  longest: { seconds: number; start: string } | null;
  lowest: { soc: number; end: string } | null;     // the lowest battery at an outage's end, and when that was
  days: OutageDay[];             // every day of the month, those to come included
  ongoing: boolean;
  sharePct: number;              // time without grid, % of the month so far (of its known part)
  perDay: number | null;         // seconds without grid per day so far
  prevPerDay: number | null;     // the same for the whole month before; null if it is not all known
  changePct: number | null;
}

/** Sums for the local month that contains `now`. `outages` should reach back to the 1st of the month before. */
export function outageMonth(outages: EventItem[], now: number, firstDay: string | null): OutageMonth {
  const ref = new Date(now);
  const first = (m: number) => new Date(ref.getFullYear(), ref.getMonth() + m, 1);
  const length = (m: number) => new Date(ref.getFullYear(), ref.getMonth() + m + 1, 0).getDate();
  const from = first(0).getTime();
  const days = outageDays(outages, first(0), length(0), now, firstDay);
  const before = outageDays(outages, first(-1), length(-1), now, firstDay);
  const mean = perDay(days, now), prev = before.every((d) => d.known) ? perDay(before, now) : null;
  const seconds = Math.round(totalSeconds(days));
  const out: OutageMonth = {
    count: 0, seconds, longest: null, lowest: null, days, ongoing: false,
    sharePct: mean != null ? Math.round((mean / 86_400) * 100) : 0,
    perDay: mean, prevPerDay: prev, changePct: changePct(mean, prev),
  };
  for (const o of outages) {
    if (!o.start) continue;
    const a = Date.parse(o.start), b = o.end ? Date.parse(o.end) : now;
    if (b <= from || a >= now) continue;
    out.count += 1;
    if (o.ongoing) out.ongoing = true;
    const len = (b - a) / 1000;
    if (!out.longest || len > out.longest.seconds) out.longest = { seconds: len, start: o.start };
    if (o.end && o.soc_end != null && (!out.lowest || o.soc_end < out.lowest.soc)) out.lowest = { soc: o.soc_end, end: o.end };
  }
  return out;
}
