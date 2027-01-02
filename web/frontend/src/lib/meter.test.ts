import { afterEach, describe, expect, it } from 'vitest';
import { setLang } from './i18n';
import {
  barLabels, emptyForm, entryProblem, formOf, judge, localInput, parseForm, pctOf, signed, sinceSent, sumPeriods, supplierText, totalOffset, verdictShort,
  verdictText, whole, zoneShift, type InverterUse, type MeterCheck, type MeterReading, type Numbers, type Period,
} from './meter';

const TZ = 'Europe/Kyiv';
const inv = (day: number | null, night: number | null, x: Partial<InverterUse> = {}): InverterUse =>
  ({ day, night, kwh: (day ?? 0) + (night ?? 0), unsplit_kwh: 0, missing_h: 0, cost: null, ...x });
const per = (day: number | null, night: number | null, inverter: InverterUse | null, x: Partial<Period> = {}): Period =>
  ({ from: '2026-12-01T07:00:00+00:00', reset: false, day, night, kwh: (day ?? 0) + (night ?? 0), total_kwh: null, rounding_kwh: 2, cost: null, inverter, ...x });
const reading = (id: string, at: string, n: Partial<MeterReading> = {}): MeterReading => ({ id, at, day: null, night: null, total: null, sent: null, period: null, ...n });

afterEach(() => setLang('en'));

describe('the verdict', () => {
  it('agrees within the rounding of whole numbers or 3 %', () => {
    expect(judge(per(31, 109, inv(30.4, 108.2)))).toMatchObject({ kind: 'agree', tone: 'ok' });
    expect(judge(per(210, 210, inv(205, 205))).kind).toBe('agree');                 // +2.4 %, far above 2 kWh
    expect(verdictText(per(31, 109, inv(30.4, 108.2)), 'UAH').text).toBe('The meter counted 1.4 kWh more than the inverter. Whole-number readings alone can differ by up to 2 kWh.');
  });

  it('says when the meter counts more or less, and how much that costs', () => {
    const p = per(44, 121, inv(30.4, 108.2, { cost: 365.04 }), { cost: 451.44 });
    expect(judge(p)).toMatchObject({ kind: 'more', tone: 'bad' });
    expect(verdictText(p, 'UAH').title).toBe('The meter counts 19% more');
    expect(verdictText(p, 'UAH').text).toContain('That is 26.4 kWh, about 86 UAH.');
    expect(judge(per(30, 103, inv(30.4, 108.2)))).toMatchObject({ kind: 'less', tone: 'warn' });      // 4 %: odd, not alarming
  });

  it('sees energy in the wrong zone when the totals agree', () => {
    const p = per(58, 82, inv(30.4, 108.2));
    expect(judge(p)).toMatchObject({ kind: 'zones', tone: 'warn' });
    expect(zoneShift(p)).toBeCloseTo(26.2);
    expect(verdictText(p, 'UAH').text).toContain('26.2 kWh moved from night to day');
    expect(zoneShift(per(20, 120, inv(30.4, 108.2)))).toBeCloseTo(-10.4);
    expect(zoneShift(per(31, 109, inv(30.4, 108.2)))).toBe(0);
    expect(zoneShift(per(null, null, inv(30, 100)))).toBeNull();
  });

  it('does not blame the zones for energy the inverter could not put in one', () => {
    expect(judge(per(40, 100, inv(30, 100, { kwh: 139, unsplit_kwh: 9 }))).kind).toBe('agree');
  });

  it('has no opinion without data, after a new meter, or after a few kWh', () => {
    expect(judge(null).kind).toBe('none');
    expect(judge(per(31, 109, null)).kind).toBe('none');
    expect(judge(per(null, null, inv(1, 1), { reset: true, kwh: null })).kind).toBe('reset');
    expect(judge(per(3, 5, inv(2.6, 4.1)))).toMatchObject({ kind: 'short', tone: 'muted' });
    expect(pctOf(1, 0.2)).toBeNull();
    expect(judge(per(5, 0, inv(0, 0)))).toMatchObject({ kind: 'more', tone: 'warn', pct: null });
    expect(verdictText(per(5, 0, inv(0, 0)), 'UAH').title).toBe('The meter counts more');
  });

  it('has a short form for the card', () => {
    expect(verdictShort(per(31, 109, inv(30.4, 108.2)))).toBe('Agrees, +1.0%');
    expect(verdictShort(per(44, 121, inv(30.4, 108.2)))).toBe('+19.0%');
  });
});

describe('a slip of the finger', () => {
  const prev: Numbers = { day: 8475, night: 5331, total: 13806 }, exp: Numbers = { day: 8505.4, night: 5439.2, total: 13944.6 };
  const check = (r: Numbers, x: Partial<Period> = {}): MeterCheck => ({
    reading: { ...r, at: '' }, previous: { ...prev, at: '' }, expected: exp,
    period: per(r.day! - prev.day!, r.night! - prev.night!, inv(30.4, 108.2), { total_kwh: r.total == null ? null : r.total - prev.total!, ...x }),
  });
  it('lets good numbers pass', () => {
    expect(entryProblem(check({ day: 8506, night: 5440, total: 13946 }))).toBeNull();
    expect(entryProblem(check({ day: 8506, night: 5440, total: null }))).toBeNull();
    expect(entryProblem({ reading: { ...prev, at: '' }, previous: null, period: null, expected: null })).toBeNull();
  });
  it('finds a number too high, too low, below the last one, or in the other field', () => {
    expect(entryProblem(check({ day: 8560, night: 5440, total: null }))).toMatchObject({ kind: 'high', register: 'day', expected: 8505.4 });
    expect(entryProblem(check({ day: 8506, night: 5404, total: null }))).toMatchObject({ kind: 'low', register: 'night' });
    expect(entryProblem(check({ day: 8406, night: 5440, total: null }))).toMatchObject({ kind: 'lower', register: 'day', before: 8475 });
    expect(entryProblem(check({ day: 5440, night: 8506, total: null }))).toEqual({ kind: 'swapped' });
  });
  it('checks the total against day plus night, also without the inverter', () => {
    expect(entryProblem({ ...check({ day: 8506, night: 5440, total: 13964 }), expected: null })).toEqual({ kind: 'sum', total: 158, zones: 140 });
    expect(entryProblem({ ...check({ day: 8506, night: 5440, total: 13947 }), expected: null })).toBeNull();       // three rounded numbers
    expect(totalOffset({ day: 10, night: 5, total: 15 })).toBeNull();
    expect(totalOffset({ day: 10, night: 5, total: 115 })).toBe(15);
  });
});

describe('the form', () => {
  const NOW = '2027-01-02T13:10';
  it('asks for day and night, with the total optional', () => {
    expect(parseForm({ ...emptyForm(), day: '8506', night: ' 5 440 ' }, true, NOW)).toEqual({ ok: true, value: { at: null, day: 8506, night: 5440, total: null } });
    expect(parseForm({ ...emptyForm(), day: '8506', total: '9' }, true, NOW).ok).toBe(false);
    expect(parseForm({ ...emptyForm(), day: '8506', night: '54o0' }, true, NOW).ok).toBe(false);
  });
  it('asks a one-zone meter for the total only', () => {
    expect(parseForm({ ...emptyForm(), day: 'left over', total: '120,5' }, false, NOW)).toMatchObject({ ok: true, value: { day: null, night: null, total: 120.5 } });
    expect(parseForm(emptyForm(), false, NOW).ok).toBe(false);
  });
  it('takes an earlier time but not a later one, and keeps the id of an edit', () => {
    const f = formOf(reading('a', '2027-01-01T07:20:00+00:00', { day: 1, night: 2 }), TZ);
    expect(f).toMatchObject({ id: 'a', day: '1', total: '', when: 'time', at: '2027-01-01T09:20' });
    expect(parseForm(f, true, NOW)).toMatchObject({ ok: true, value: { id: 'a', at: '2027-01-01T09:20' } });
    expect(parseForm({ ...f, at: '2027-01-02T13:11' }, true, NOW).ok).toBe(false);
    expect(parseForm({ ...f, at: '' }, true, NOW).ok).toBe(false);
  });
  it('writes midnight as 00', () => expect(localInput('2026-12-31T22:00:00Z', TZ)).toBe('2027-01-01T00:00'));
});

describe('several periods', () => {
  const rs = [
    reading('c', '2027-01-01T07:00:00+00:00', { day: 8506, night: 5440, total: 13946.9, period: per(31, 109, inv(30.4, 108.2), { from: '2026-12-01T07:00:00+00:00', cost: 300 }) }),
    reading('b', '2026-12-01T07:00:00+00:00', { period: per(28, 95, inv(27.5, 94.1), { from: '2026-11-01T07:00:00+00:00', cost: 200 }) }),
    reading('a', '2026-11-01T07:00:00+00:00', { sent: '2026-11-01' }),
  ];
  it('adds them up, with the rounding counted once', () => {
    const s = sumPeriods(rs.map((r) => r.period))!;
    expect([s.kwh, s.day, s.rounding_kwh, s.cost, s.from]).toEqual([263, 59, 2, 500, '2026-11-01T07:00:00+00:00']);
    expect(s.inverter!.kwh).toBeCloseTo(260.2);
    expect(sumPeriods([null])).toBeNull();
  });
  it('counts what was used since the reading the supplier has', () => {
    expect(sinceSent(rs)).toMatchObject({ from: '2026-11-01T07:00:00+00:00', kwh: 263, cost: 500 });
    expect(sinceSent([rs[0], { ...rs[1], sent: '2026-12-01' }, rs[2]])).toMatchObject({ kwh: 140, day: 31 });
    expect(sinceSent(rs.map((r) => ({ ...r, sent: null })))).toMatchObject({ kwh: 140 });          // never sent: since the one before
    expect(sinceSent([rs[2]])).toBeNull();
  });
  it('labels the bars with months, or with dates when those would be wrong', () => {
    expect(barLabels([rs[1], rs[0]], TZ)).toEqual(['Nov', 'Dec']);
    const weekly = { ...rs[0], at: '2026-12-08T07:00:00+00:00' };
    expect(barLabels([weekly], TZ)[0]).toMatch(/8/);
  });
  it('gives the supplier whole numbers, rounded down', () => {
    expect(supplierText(rs[0])).toBe('Day: 8506\nNight: 5440\nTotal: 13946');
    expect(whole(8507.999)).toBe('8507');
    expect([signed(1.44), signed(-2), signed(0.01)]).toEqual(['+1.4', '−2.0', '0.0']);
  });
});
