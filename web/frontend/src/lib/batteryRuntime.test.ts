import { describe, expect, it } from 'vitest';
import { headline, hm, type RuntimePayload } from './batteryRuntime';
import { setLang } from './i18n';

process.env.TZ = 'Europe/Kyiv';
const s = (iso: string) => Date.parse(iso) / 1000;
const base: RuntimePayload = {
  available: true, missing: null, currency: 'UAH', now: s('2026-12-20T14:00:00+02:00'), start: s('2026-12-20T14:00:00+02:00'),
  after_charge: false, soc: 48, start_soc: 48, floor: 20, capacity_kwh: 10.24, points: [], runs_out_at: s('2026-12-20T20:55:00+02:00'),
  night_start: s('2026-12-20T23:00:00+02:00'), horizon_end: s('2026-12-20T23:00:00+02:00'), soc_at_end: null,
  grid_after: { kwh: 1, cost: 4.32 }, usual_avg_w: 390, busiest: null,
};

describe('battery runtime headline', () => {
  setLang('en');
  it('says until when it lasts', () => {
    const h = headline(base);
    expect(h.tone).toBe('warn');
    expect(h.title).toBe(`Lasts until about ${hm(base.runs_out_at!)}`);
    expect(h.hint).toBe('at your usual load, from 48% now to the 20% floor');
  });
  it('says what is left at the night rate', () => {
    const h = headline({ ...base, runs_out_at: null, soc_at_end: 41 });
    expect(h.tone).toBe('ok');
    expect(h.title).toBe(`Lasts until the night rate at ${hm(base.night_start!)}`);
    expect(h.hint).toBe('at your usual load, about 41% left then');
  });
  it('starts after the night charge while charging', () => {
    const h = headline({ ...base, after_charge: true, start: s('2026-12-21T07:00:00+02:00'), start_soc: 70 });
    expect(h.hint).toBe(`at your usual load, from 70% after the night charge (${hm(s('2026-12-21T07:00:00+02:00'))})`);
  });
  it('without a night rate and at the floor', () => {
    expect(headline({ ...base, night_start: null, runs_out_at: null, soc_at_end: 60 }).title).toBe('Lasts more than a day');
    expect(headline({ ...base, runs_out_at: base.now, soc: 20 }).title).toBe('The battery is at its floor');
  });
});
