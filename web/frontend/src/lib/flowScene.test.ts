import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { acLink, caption, dialBars, dialScale, lineWidth, nightArc, outageArcs, river, RUN_PERIOD, runSeconds, sky, sunTimes, type CaptionInput } from './flowScene';
import { DEFAULT_FLOW, FLOW_STYLES, normalizeFlow } from './flowStyle';
import { setLang } from './i18n';

const LAYOUT_PY = join(__dirname, '..', '..', '..', 'backend', 'app', 'layout.py');
const SUNNY = { pv_power: 2170, grid_power: 0, house_load_power: 190, battery_power_signed: 1710, backup_load_power: 280 };
const NIGHT = { pv_power: 0, grid_power: 3420, house_load_power: 210, battery_power_signed: 2950, backup_load_power: 260 };
const DARK = { pv_power: 0, grid_power: 0, house_load_power: 0, battery_power_signed: -740, backup_load_power: 740 };

describe('the styles', () => {
  it.skipIf(!existsSync(LAYOUT_PY))('are exactly the ones the server accepts, in the same order (the first is the default)', () => {
    const line = /FLOW_STYLES = \(([^)]*)\)/.exec(readFileSync(LAYOUT_PY, 'utf8'))![1];
    expect([...line.matchAll(/"([a-z]+)"/g)].map((m) => m[1])).toEqual(FLOW_STYLES.map((s) => s.id));
  });
  it('an unknown one is the default', () => {
    expect(normalizeFlow('house')).toBe('house');
    for (const v of ['spaceship', null, undefined, 3]) expect(normalizeFlow(v)).toBe(DEFAULT_FLOW);
  });
});

describe('lines', () => {
  it('get wider and faster with power, within limits', () => {
    expect(lineWidth(3000)).toBeGreaterThan(lineWidth(300));
    expect(lineWidth(20_000)).toBe(12.5);
    expect(runSeconds(3000)).toBeLessThan(runSeconds(300));
    expect(runSeconds(20)).toBeLessThan(RUN_PERIOD / 20);
  });
  it('keep their speed for a small change', () => expect(runSeconds(2170)).toBe(runSeconds(2180)));
  it('split the meter side from the inverter', () => {
    expect(acLink(NIGHT)).toBe(3210);
    expect(acLink(SUNNY)).toBe(-190);                       // the PV feeds the grid-side loads through the inverter
    expect(acLink({ grid_power: -500, house_load_power: 100 })).toBe(-600);
    expect(acLink({ grid_power: null, house_load_power: -300 })).toBe(0);
  });
});

describe('the sky', () => {
  it('has short winter days and long summer ones', () => {
    const w = sunTimes(new Date(2026, 11, 21)), s = sunTimes(new Date(2026, 5, 21));
    expect(w.set - w.rise).toBeGreaterThan(7.5); expect(w.set - w.rise).toBeLessThan(9);
    expect(s.set - s.rise).toBeGreaterThan(15); expect(s.set - s.rise).toBeLessThan(16.5);
  });
  it('moves from one edge to the other', () => {
    expect(sky(new Date(2026, 11, 21, 12), false)).toMatchObject({ day: true });
    expect(sky(new Date(2026, 11, 21, 12), false).along).toBeCloseTo(0.5, 1);
    for (let h = 0; h < 24; h++) {
      const s = sky(new Date(2026, 11, 21, h), false);
      expect(s.along).toBeGreaterThanOrEqual(0); expect(s.along).toBeLessThanOrEqual(1);
    }
    expect(sky(new Date(2026, 11, 21, 19), false).day).toBe(false);
  });
  it('is day while the panels make power', () => expect(sky(new Date(2026, 11, 21, 18), true)).toEqual({ day: true, along: 1 }));
});

describe('the river', () => {
  it('sends the charge to the right and takes the discharge from the left', () => {
    const r = river(SUNNY, 160);
    expect(r.left.map((s) => s.id)).toEqual(['pv']);
    expect(r.right.map((s) => s.id)).toEqual(['backup', 'gridLoad', 'battery']);
    expect(r.total).toBe(2180);
    expect(river(DARK, 160).left.map((s) => s.id)).toEqual(['battery']);
  });
  it('widths are shares of the power, stacked without gaps', () => {
    const r = river(NIGHT, 160);
    expect(r.left[0].width).toBeCloseTo(160);
    expect(r.right[0].y).toBeCloseTo(r.right[0].width / 2);
    expect(r.right[1].y).toBeCloseTo(r.right[0].width + r.right[1].width / 2);
  });
  it('shows an export as a stream out, and nothing when idle or unknown', () => {
    expect(river({ pv_power: 3000, grid_power: -2500, backup_load_power: 500 }, 160).right.map((s) => s.id)).toEqual(['backup', 'export']);
    expect(river({ pv_power: 5, grid_power: null }, 160)).toEqual({ total: 0, left: [], right: [] });
  });
});

describe('the day dial', () => {
  const now = new Date(2026, 11, 21, 13, 10);
  const end = (h: number, m: number) => new Date(2026, 11, 21, h, m).getTime() / 1000;
  it('takes the readings so far, then the forecast and the usual load', () => {
    const hist = { every: '30m', agg: 'mean', t: [end(0, 30), end(12, 30), end(13, 10)], series: { pv_power: [0, 2100, 2170], total_load_power: [300, 450, null] } };
    const bars = dialBars(hist, [[end(12, 0), 1900], [end(14, 0), 1500], [end(14, 0) + 86400, 9]], Array(24).fill(400), now);
    expect(bars).toHaveLength(48);
    expect(bars[0]).toEqual({ pv: 0, load: 300, ahead: false });
    expect(bars[24]).toEqual({ pv: 2100, load: 450, ahead: false });          // 12:00–12:30, not the forecast
    expect(bars[28]).toEqual({ pv: 1500, load: 400, ahead: true });
    expect(bars[29].pv).toBe(1500);
    expect(bars[40].pv).toBeNull();
  });
  it('is empty without data, and scales both bars alike', () => {
    const bars = dialBars(null, [], null, now);
    expect(bars.every((b) => b.pv == null && b.load == null)).toBe(true);
    expect(dialScale(bars, 60, 50)).toBeCloseTo(0.06);                          // 1 kW fills it at most
    expect(dialScale([{ pv: 6000, load: 1000, ahead: false }], 60, 50)).toBeCloseTo(0.01);
  });
  it('draws the night rate across midnight and today’s outages only', () => {
    expect(nightArc('23:00', '07:00')).toEqual({ from: 23, to: 31 });
    expect(nightArc('01:00', '05:30')).toEqual({ from: 1, to: 5.5 });
    expect(nightArc(null, '07:00')).toBeNull();
    const day = (date: string, status: 'ScheduleApplies' | 'EmergencyShutdowns') => ({ date, status, slots: [{ start: 120, end: 360, type: 'Definite' as const }] });
    expect(outageArcs([day('2026-12-21', 'ScheduleApplies'), day('2026-12-22', 'ScheduleApplies')], '2026-12-21')).toEqual([{ from: 2, to: 6, possible: false }]);
    expect(outageArcs([day('2026-12-21', 'EmergencyShutdowns')], '2026-12-21')).toEqual([]);
    expect(outageArcs(undefined, '2026-12-21')).toEqual([]);
  });
});

describe('the sentence', () => {
  afterEach(() => setLang('en'));
  const NOW = Date.parse('2026-12-21T11:10:00Z');
  const say = (o: Partial<CaptionInput>) => caption({ fields: SUNNY, outage: false, now: NOW, fullIn: null, hoursLeft: null, next: null, rate: null, currency: 'UAH', ...o });
  const next = (inH: number, ongoing = false) => ({ start: new Date(NOW + inH * 3.6e6).toISOString(), end: new Date(NOW + (inH + 4) * 3.6e6).toISOString(), duration_s: 14400, in_s: inH * 3600, ongoing });

  it('a sunny day', () => {
    const c = say({ fullIn: 0.67, next: next(1) });
    expect(c.title).toBe('The sun covers the whole house and charges the battery.');
    expect(c.facts[0]).toBe('full in ≈ 40 min');
    expect(c.facts[1]).toMatch(/^outage planned at /);
  });
  it('night charging says the rate', () => {
    const c = say({ fields: NIGHT, rate: { zone: 'night', price: 2.16, until: '07:00' } });
    expect(c.title).toBe('Charging the battery from the grid at the night rate.');
    expect(c.facts).toEqual(['2.16 UAH/kWh until 07:00']);
    expect(say({ fields: NIGHT }).title).toBe('Charging the battery from the grid.');
  });
  it('an outage says how long the battery lasts and when the power is due', () => {
    const c = say({ fields: DARK, outage: true, hoursLeft: 5.8, next: next(-1, true) });
    expect(c.title).toBe('No grid. The battery carries the backup load.');
    expect(c.facts).toHaveLength(2);
    expect(say({ fields: { ...DARK, pv_power: 900 }, outage: true }).title).toBe('No grid. The sun and the battery carry the house.');
  });
  it('an outage far ahead is not mentioned', () => expect(say({ next: next(20) }).facts).toEqual([]));
  it('has a sentence for every combination', () => {
    for (const pv of [0, 1000]) for (const g of [-900, 0, 900]) for (const b of [-900, 0, 900]) {
      expect(say({ fields: { pv_power: pv, grid_power: g, battery_power_signed: b } }).title).toMatch(/\.$/);
    }
    expect(say({ fields: {} }).title).toBe('Almost no power is flowing.');
  });
});
