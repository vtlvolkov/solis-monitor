import { describe, expect, it } from 'vitest';
import { outageTrend } from './outageTrend';
import type { EventItem } from './poll';

process.env.TZ = 'Europe/Kyiv';
const o = (start: string | null, end: string | null, socEnd: number | null = null): EventItem => ({
  kind: 'outage', key: 'grid', name: null, severity: null, start: start && new Date(start).toISOString(), end: end && new Date(end).toISOString(),
  ongoing: end == null, duration_s: null, soc_start: 90, soc_end: socEnd, load_start: 300,
});
const NOW = Date.parse('2026-12-20T12:00:00+02:00');
const H = 3600;

describe('power outages trend', () => {
  it('gives each local day of the period its hours, today last', () => {
    const m = outageTrend([o('2026-12-18T10:00:00+02:00', '2026-12-18T14:00:00+02:00')], NOW, 7, null);
    expect(m.days.map((d) => d.date)).toEqual(['2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18', '2026-12-19', '2026-12-20']);
    expect(m.days.map((d) => d.seconds / H)).toEqual([0, 0, 0, 0, 4, 0, 0]);
    expect(m.clear).toBe(6);
    expect(m.worst).toEqual({ date: '2026-12-18', seconds: 4 * H });
  });
  it('cuts an outage at midnight and counts one going on up to now', () => {
    const m = outageTrend([o('2026-12-20T09:00:00+02:00', null), o('2026-12-16T22:00:00+02:00', '2026-12-17T03:00:00+02:00', 31)], NOW, 7, null);
    expect(m.days.map((d) => d.seconds / H)).toEqual([0, 0, 2, 3, 0, 0, 3]);
    expect(m.lowest).toEqual({ date: '2026-12-17', soc: 31 });
  });
  it('averages over the time that has passed and compares with the days before', () => {
    const m = outageTrend([
      o('2026-12-15T00:00:00+02:00', '2026-12-15T13:00:00+02:00', 40),
      o('2026-12-10T00:00:00+02:00', '2026-12-10T07:00:00+02:00', 10),       // the week before: compared, not in the totals
    ], NOW, 7, null);
    expect(m.perDay).toBe(2 * H);                                             // 13 h over 6.5 days
    expect(m.changePct).toBe(100);                                           // 1 h a day before
    expect(m.lowest?.soc).toBe(40);
  });
  it('has a 7-day average for whole days only', () => {
    const m = outageTrend([o('2026-12-12T00:00:00+02:00', '2026-12-12T07:00:00+02:00')], NOW, 7, null);
    expect(m.days.map((d) => d.avg7)).toEqual([H, H, H, H, H, 0, null]);
  });
  it('leaves out the days before the first reading', () => {
    const m = outageTrend([o('2026-12-18T12:00:00+02:00', '2026-12-18T17:00:00+02:00')], NOW, 7, '2026-12-18');
    expect(m.days.filter((d) => !d.known).length).toBe(4);
    expect([m.known, m.clear]).toEqual([3, 2]);
    expect(m.perDay).toBe(2 * H);                                             // 5 h over 2.5 days
    expect(m.changePct).toBeNull();
    expect(m.days.every((d) => d.avg7 == null)).toBe(true);
  });
  it('is not thrown off by the clock change or an outage with no known start', () => {
    const m = outageTrend([o('2026-10-25T00:00:00+03:00', '2026-10-26T00:00:00+02:00'), o(null, '2026-10-24T10:00:00+03:00', 50)],
      Date.parse('2026-10-27T12:00:00+02:00'), 7, null);
    expect(m.days.map((d) => d.seconds / H)).toEqual([0, 0, 0, 0, 25, 0, 0]);
    expect(new Set(m.days.map((d) => d.date)).size).toBe(7);
  });
});
