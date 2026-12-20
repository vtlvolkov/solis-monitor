import { describe, expect, it } from 'vitest';
import { outageMonth } from './outageMonth';
import type { EventItem } from './poll';

process.env.TZ = 'Europe/Kyiv';
const at = (s: string) => new Date(s).toISOString();
const o = (start: string, end: string | null, socEnd: number | null = null): EventItem => ({
  kind: 'outage', key: 'grid', name: null, severity: null, start: at(start), end: end ? at(end) : null, ongoing: end == null,
  duration_s: null, soc_start: 90, soc_end: socEnd, load_start: 300,
});
const NOW = Date.parse('2026-12-20T14:00:00+02:00');

describe('outages this month', () => {
  it('counts, sums and finds the longest and the lowest battery', () => {
    const m = outageMonth([
      o('2026-12-02T10:00:00+02:00', '2026-12-02T14:00:00+02:00', 61),
      o('2026-12-17T20:00:00+02:00', '2026-12-17T23:50:00+02:00', 23),
      o('2026-11-20T10:00:00+02:00', '2026-11-20T11:00:00+02:00', 10),        // last month: not here
    ], NOW);
    expect(m.count).toBe(2);
    expect(m.seconds).toBe((4 * 60 + 230) * 60);
    expect(m.longest?.seconds).toBe(4 * 3600);
    expect(m.lowest?.soc).toBe(23);
    expect(m.perDay[1]).toBe(4 * 3600);
    expect(m.perDay.length).toBe(31);
  });
  it('cuts an outage at midnight and at the start of the month', () => {
    const m = outageMonth([o('2026-11-30T22:00:00+02:00', '2026-12-01T02:00:00+02:00')], NOW);
    expect(m.count).toBe(1);
    expect(m.seconds).toBe(2 * 3600);                 // only the December part
    expect(m.perDay[0]).toBe(2 * 3600);
    expect(m.longest?.seconds).toBe(4 * 3600);        // the outage itself was 4 h long
    const prev = outageMonth([o('2026-11-30T22:00:00+02:00', '2026-12-01T02:00:00+02:00')], NOW, -1);
    expect(prev.seconds).toBe(2 * 3600);
    expect(prev.perDay.length).toBe(30);
  });
  it('counts an outage going on now up to now', () => {
    const m = outageMonth([o('2026-12-20T13:00:00+02:00', null)], NOW);
    expect(m.ongoing).toBe(true);
    expect(m.seconds).toBe(3600);
    expect(m.perDay[19]).toBe(3600);
  });
  it('gives the share of the month so far', () => {
    const m = outageMonth([o('2026-12-01T00:00:00+02:00', '2026-12-02T00:00:00+02:00')], NOW);
    expect(m.sharePct).toBe(Math.round((86400 / ((NOW - Date.parse('2026-12-01T00:00:00+02:00')) / 1000)) * 100));
  });
});
