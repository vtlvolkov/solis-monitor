// Hours without grid per local day, shared by the Overview card (this month) and the Events page (the last N days).
// Outages are cut at local midnights, so one that runs past midnight counts towards both days.
import type { EventItem } from './poll';

export interface OutageDay {
  date: string;                                    // YYYY-MM-DD, local
  known: boolean;                                  // false: before the first reading, or still to come
  future: boolean;
  today: boolean;
  seconds: number;
}

export const isoDay = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/** `n` local days from the one `from` falls on. */
export function outageDays(outages: EventItem[], from: Date, n: number, now: number, firstDay: string | null): OutageDay[] {
  const midnight = (i: number) => new Date(from.getFullYear(), from.getMonth(), from.getDate() + i);
  const spans = outages.filter((o) => o.start).map((o) => [Date.parse(o.start!), Math.min(now, o.end ? Date.parse(o.end) : now)]);
  return Array.from({ length: n }, (_, i) => {
    const a = midnight(i).getTime(), b = midnight(i + 1).getTime(), date = isoDay(midnight(i)), future = a > now;
    return {
      date, future, today: !future && b > now, known: !future && (!firstDay || date >= firstDay),
      seconds: spans.reduce((sum, [s, e]) => sum + Math.max(0, Math.min(e, b) - Math.max(s, a)) / 1000, 0),
    };
  });
}

export const totalSeconds = (days: OutageDay[]): number => days.reduce((sum, d) => sum + d.seconds, 0);

/** Seconds without grid per day over the days known; today counts for the part that has passed. */
export function perDay(days: OutageDay[], now: number): number | null {
  const known = days.filter((d) => d.known);
  const elapsed = known.reduce((sum, d) => {
    if (!d.today) return sum + 1;
    const t = new Date(now);
    return sum + (now - new Date(t.getFullYear(), t.getMonth(), t.getDate()).getTime()) / 86_400_000;
  }, 0);
  return elapsed > 0 ? totalSeconds(known) / elapsed : null;
}

/** By how many percent `now` differs from `before`; null without a whole period before to compare with. */
export const changePct = (now: number | null, before: number | null): number | null => (now != null && before ? Math.round((now / before - 1) * 100) : null);
