import { describe, expect, it } from 'vitest';
import { setLang } from './i18n';
import { cycleRow, dayLabel, missingText, planHeadline, type NightCycle, type NightPlan } from './night';

const plan: NightPlan = {
  charging_now: false, night_start: '23:00', night_end: '07:00', target_soc: 90, capped: false, now_soc: 34, floor_soc: 20,
  max_soc: 100, schedule_soc: 70, capacity_kwh: 10.24, day_need_kwh: 6.4, can_give_kwh: 7.2, enough: true, outage: null,
};
const cycle: NightCycle = { date: '2026-12-20', ongoing: true, charged_to: 70, ran_out_at: null, bought_day_kwh: 0, bought_day_cost: 0 };

describe('night charging', () => {
  setLang('en');
  it('says tonight, or by when while it charges', () => {
    expect(planHeadline(plan)).toBe('Charge to 90% tonight');
    expect(planHeadline({ ...plan, charging_now: true })).toBe('Charge to 90% by 07:00');
  });
  it('describes the last cycle', () => {
    expect(cycleRow(cycle, '2026-12-20', 45)).toEqual({ label: 'Today', value: 'charged to 70%, 45% left now' });
    expect(cycleRow({ ...cycle, ran_out_at: '18:10' }, '2026-12-20', 20).value).toBe('charged to 70%, empty at 18:10');
    expect(cycleRow({ ...cycle, ongoing: false }, '2026-12-21', 50)).toEqual({ label: 'Yesterday', value: 'charged to 70%, lasted the day' });
  });
  it('names today and tomorrow', () => {
    expect(dayLabel('2026-12-20', '2026-12-20')).toBe('today');
    expect(dayLabel('2026-12-21', '2026-12-20')).toBe('tomorrow');
    expect(dayLabel('2026-12-31', '2026-12-20')).toMatch(/31/);
  });
  it('says why there is no plan', () => {
    expect(missingText('capacity')).toContain('battery capacity');
    expect(missingText('history')).toContain('load history');
    expect(missingText('poller')).toContain('poller');
  });
});
