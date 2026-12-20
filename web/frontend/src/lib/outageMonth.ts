// Outages this month (Overview card): pure sums over the outages of /api/events. Each outage is cut at local
// midnights, so one that runs past midnight counts towards both days (and both months).
import type { EventItem } from './poll';

export interface OutageMonth {
  count: number;                 // outages that started this month (or were going on when it began)
  seconds: number;               // time without grid inside this month
  longest: { seconds: number; start: string } | null;
  lowest: { soc: number; start: string } | null;   // the lowest battery reached at an outage's end
  perDay: number[];              // seconds without grid per day of the month, index 0 = the 1st
  ongoing: boolean;
  sharePct: number;              // time without grid, % of the month so far (of the whole month for a past one)
}

const dayStart = (y: number, m: number, d: number) => new Date(y, m, d).getTime();

/** Sums for the local month that contains `now` (month offset -1 = the month before). */
export function outageMonth(outages: EventItem[], now: number, offset = 0): OutageMonth {
  const ref = new Date(now);
  const y = ref.getFullYear(), m = ref.getMonth() + offset;
  const from = dayStart(y, m, 1), to = dayStart(y, m + 1, 1);
  const days = Math.round((to - from) / 86_400_000);
  const out: OutageMonth = { count: 0, seconds: 0, longest: null, lowest: null, perDay: Array(days).fill(0), ongoing: false, sharePct: 0 };
  for (const o of outages) {
    if (!o.start) continue;
    const a = Date.parse(o.start), b = o.end ? Date.parse(o.end) : now;
    if (b <= from || a >= to) continue;
    out.count += 1;
    if (o.ongoing) out.ongoing = true;
    const s = Math.max(a, from), e = Math.min(b, to, now);
    out.seconds += Math.max(0, e - s) / 1000;
    for (let d = 0; d < days; d++) {                       // the share of each day
      const ds = dayStart(y, m, d + 1), de = dayStart(y, m, d + 2);
      const lo = Math.max(s, ds), hi = Math.min(e, de);
      if (hi > lo) out.perDay[d] += (hi - lo) / 1000;
    }
    const len = (b - a) / 1000;
    if (!out.longest || len > out.longest.seconds) out.longest = { seconds: len, start: o.start };
    if (o.soc_end != null && (!out.lowest || o.soc_end < out.lowest.soc)) out.lowest = { soc: o.soc_end, start: o.start };
  }
  out.seconds = Math.round(out.seconds);
  const elapsed = (Math.min(now, to) - from) / 1000;
  out.sharePct = elapsed > 0 ? Math.round((out.seconds / elapsed) * 100) : 0;
  return out;
}
