import { describe, expect, it } from 'vitest';
import { outageMonth } from './outageMonth';
import { outageTrend } from './outageTrend';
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
    ], NOW, null);
    expect(m.count).toBe(2);
    expect(m.seconds).toBe((4 * 60 + 230) * 60);
    expect(m.longest?.seconds).toBe(4 * 3600);
    expect(m.lowest?.soc).toBe(23);
    expect(m.days[1].seconds).toBe(4 * 3600);
    expect(m.days.length).toBe(31);
  });
  it('cuts an outage at midnight and at the start of the month', () => {
    const m = outageMonth([o('2026-11-30T22:00:00+02:00', '2026-12-01T02:00:00+02:00')], NOW, null);
    expect(m.count).toBe(1);
    expect(m.seconds).toBe(2 * 3600);                 // only the December part
    expect(m.days[0].seconds).toBe(2 * 3600);
    expect(m.longest?.seconds).toBe(4 * 3600);        // the outage itself was 4 h long
  });
  it('counts an outage going on now up to now', () => {
    const m = outageMonth([o('2026-12-20T13:00:00+02:00', null)], NOW, null);
    expect(m.ongoing).toBe(true);
    expect(m.seconds).toBe(3600);
    expect(m.days[19].seconds).toBe(3600);
  });
  it('gives the share of the month so far', () => {
    const m = outageMonth([o('2026-12-01T00:00:00+02:00', '2026-12-02T00:00:00+02:00')], NOW, null);
    expect(m.sharePct).toBe(Math.round((86400 / ((NOW - Date.parse('2026-12-01T00:00:00+02:00')) / 1000)) * 100));
  });
  it('compares the time per day, not the totals, so half a month is not half as bad', () => {
    const nov = o('2026-11-10T00:00:00+02:00', '2026-11-11T06:00:00+02:00');                 // 30 h over 30 days
    const dec = o('2026-12-02T00:00:00+02:00', '2026-12-03T15:00:00+02:00');                 // 39 h over 19.5 days
    const m = outageMonth([nov, dec], Date.parse('2026-12-20T12:00:00+02:00'), null);
    expect([m.perDay, m.prevPerDay, m.changePct]).toEqual([2 * 3600, 3600, 100]);
    expect(outageMonth([nov, dec], NOW, '2026-11-05').changePct).toBeNull();                 // November is not all known
  });
  it('leaves the days before the first reading out of the averages, and marks the days to come', () => {
    const m = outageMonth([o('2026-12-19T00:00:00+02:00', '2026-12-19T06:00:00+02:00')], Date.parse('2026-12-20T12:00:00+02:00'), '2026-12-18');
    expect(m.perDay).toBe(2.4 * 3600);                // 6 h over 2.5 days
    expect(m.sharePct).toBe(10);
    expect(m.days.filter((d) => d.known).map((d) => d.date)).toEqual(['2026-12-18', '2026-12-19', '2026-12-20']);
    expect(m.days.filter((d) => d.future).length).toBe(11);
  });
  it('dates the lowest battery by the end of the outage, as the Events page does', () => {
    const night = o('2026-12-17T20:00:00+02:00', '2026-12-18T01:00:00+02:00', 23);
    expect(outageMonth([night], NOW, null).lowest).toEqual({ soc: 23, end: night.end });
    expect(outageTrend([night], NOW, 7, null).lowest).toEqual({ soc: 23, date: '2026-12-18' });
  });
  it('gives the same hours per day as the Events page', () => {
    const list = [o('2026-12-14T22:00:00+02:00', '2026-12-15T03:00:00+02:00'), o('2026-12-20T13:00:00+02:00', null)];
    expect(outageMonth(list, NOW, null).days.slice(13, 20)).toEqual(outageTrend(list, NOW, 7, null).days);
  });
});
