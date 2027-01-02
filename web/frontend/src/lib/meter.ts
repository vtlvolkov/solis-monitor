// The supplier's grid meter: types of /api/meter and the pure rules of the page (unit-tested). The server sends
// numbers only; what counts as "agree" and which entry looks like a typo is decided here.
import { locale, t, tx, unit } from './i18n';
import type { Parsed } from './tariff';

export type Register = 'day' | 'night' | 'total';
export type Numbers = Record<Register, number | null>;

export interface InverterUse {
  day: number | null; night: number | null;      // null: a one-price tariff was in force, nothing to split by
  kwh: number;
  unsplit_kwh: number;                            // imported while the poller was off over midnight: in no zone
  missing_h: number;
  cost: number | null;
}
export interface Period {
  from: string; reset: boolean;
  day: number | null; night: number | null; kwh: number | null; total_kwh: number | null;
  rounding_kwh: number; cost: number | null;
  inverter: InverterUse | null;
}
export interface MeterReading extends Numbers { id: string; at: string; sent: string | null; period: Period | null }
export interface MeterPayload {
  tz: string; currency: string;
  zones: boolean;                                 // the tariff in force has a night price: ask for day and night
  count: number;
  readings: MeterReading[];                       // newest first
  now: Numbers | null;                            // what the meter should show at this moment
  database: boolean;
  web: { can_change: boolean; reason: string | null };
}
export interface MeterCheck {
  reading: Numbers & { at: string };
  previous: (Numbers & { at: string }) | null;
  period: Period | null;
  expected: Numbers | null;
}

/** Answers of the server (web/backend/app/meter.py) the page shows as they are; listed so they get translated. */
export const SERVER_TEXTS = [
  tx('There is already a reading at this time'), tx('This reading no longer exists'), tx('Could not save the reading on the server.'),
];

// ---------------------------------------------------------------- formatting
const num = (v: number) => (Number.isInteger(v) ? String(v) : v.toFixed(1));
export const kwhText = (v: number): string => `${num(Math.round(v * 10) / 10)} ${unit('kWh')}`;
export const signed = (v: number, digits = 1): string => {
  const s = Math.abs(v).toFixed(digits);
  return Number(s) === 0 ? s : `${v > 0 ? '+' : '−'}${s}`;
};
/** What is read off the meter and given to the supplier: whole kWh, never rounded up. */
export const whole = (v: number): string => String(Math.floor(v + 1e-6));

export const dateText = (iso: string, tz: string): string =>
  new Date(iso).toLocaleDateString(locale(), { timeZone: tz, day: 'numeric', month: 'long' });
export const dateTimeText = (iso: string, tz: string): string =>
  new Date(iso).toLocaleString(locale(), { timeZone: tz, day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' });
export const dateShort = (iso: string, tz: string): string =>
  new Date(iso).toLocaleDateString(locale(), { timeZone: tz, day: 'numeric', month: 'short' });
export const yearOf = (iso: string, tz: string): string => localInput(iso, tz).slice(0, 4);

/** An instant as the site's local YYYY-MM-DDTHH:MM, for the time input. */
export function localInput(iso: string | number, tz: string): string {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(iso)).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
}

// ---------------------------------------------------------------- the form
export interface MeterForm { id: string | null; day: string; night: string; total: string; when: 'now' | 'time'; at: string }
export interface MeterRequest { id?: string; at: string | null; day: number | null; night: number | null; total: number | null }

export const emptyForm = (): MeterForm => ({ id: null, day: '', night: '', total: '', when: 'now', at: '' });
export const formOf = (r: MeterReading, tz: string): MeterForm => ({
  id: r.id, day: r.day == null ? '' : String(r.day), night: r.night == null ? '' : String(r.night),
  total: r.total == null ? '' : String(r.total), when: 'time', at: localInput(r.at, tz),
});

const NUMBER = /^\d{1,8}([.,]\d{1,3})?$/;

/** `zones`: the form shows day and night (then the total is optional), otherwise only the total. */
export function parseForm(f: MeterForm, zones: boolean, nowLocal: string): Parsed<MeterRequest> {
  const read = (s: string): number | null => {
    const v = s.replace(/\s/g, '');
    return v === '' ? null : NUMBER.test(v) ? Number(v.replace(',', '.')) : NaN;
  };
  const day = zones ? read(f.day) : null, night = zones ? read(f.night) : null, total = read(f.total);
  if (zones && (day == null || night == null)) return { ok: false, error: t('Enter both the day and the night number') };
  if (!zones && total == null) return { ok: false, error: t('Enter the numbers from the meter') };
  if ([day, night, total].some((v) => Number.isNaN(v))) return { ok: false, error: t('Only digits, as the meter shows them') };
  if (f.when === 'time' && !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(f.at)) return { ok: false, error: t('Pick when the meter was read') };
  if (f.when === 'time' && f.at > nowLocal) return { ok: false, error: t('The time of the reading is in the future') };
  return { ok: true, value: { ...(f.id ? { id: f.id } : {}), at: f.when === 'now' ? null : f.at, day, night, total } };
}

export const LIMITS = {
  agreePct: 3,           // two honest meters (class 1, and the inverter's clamp) can be this far apart
  badPct: 10,
  shortKwh: 20,          // less than this between two readings proves nothing
  zoneKwh: 3, zonePct: 5,
  typoKwh: 5, typoPct: 15,
  sumKwh: 2,             // day + night against the total: three whole numbers
};

export type Problem =
  | { kind: 'swapped' }
  | { kind: 'lower'; register: Register; value: number; before: number }
  | { kind: 'high' | 'low'; register: Register; value: number; by: number; expected: number }
  | { kind: 'sum'; total: number; zones: number };

/** What looks like a slip of the finger in a new reading; null = nothing odd. Saving stays possible. */
export function entryProblem(c: MeterCheck): Problem | null {
  const { reading: r, previous: p, period, expected: e } = c;
  if (!p || !period) return null;
  const tol = (k: Register) => Math.max(LIMITS.typoKwh, ((e![k] ?? 0) - (p[k] ?? 0)) * LIMITS.typoPct / 100);
  const near = (v: number | null, k: Register) => v != null && e?.[k] != null && Math.abs(v - e[k]!) <= tol(k);
  if (near(r.night, 'day') && near(r.day, 'night') && !(near(r.day, 'day') && near(r.night, 'night'))) return { kind: 'swapped' };
  const keys = (['day', 'night', 'total'] as const).filter((k) => r[k] != null && p[k] != null);
  for (const k of keys) if (r[k]! < p[k]!) return { kind: 'lower', register: k, value: r[k]!, before: p[k]! };
  for (const k of keys) {
    if (e?.[k] == null || near(r[k], k)) continue;
    const by = r[k]! - e[k]!;
    return { kind: by > 0 ? 'high' : 'low', register: k, value: r[k]!, by: Math.abs(by), expected: e[k]! };
  }
  if (period.total_kwh != null && period.day != null && period.night != null
      && Math.abs(period.total_kwh - period.day - period.night) > LIMITS.sumKwh)
    return { kind: 'sum', total: period.total_kwh, zones: period.day + period.night };
  return null;
}

/** The first reading with a total that is not day + night: normal after a change of tariff, but worth a look. */
export const totalOffset = (r: Numbers): number | null =>
  r.day != null && r.night != null && r.total != null && Math.abs(r.total - r.day - r.night) > LIMITS.sumKwh ? r.day + r.night : null;

const ASK: Record<Register, () => string> = {
  day: () => t('Check the day number'), night: () => t('Check the night number'), total: () => t('Check the total'),
};
export function problemText(p: Problem): { ask: string; title: string; text: string } {
  switch (p.kind) {
    case 'swapped': return { ask: t('Check the numbers'), title: t('Day and night look swapped'), text: t('Each number fits the other field. Look at the meter again, or save them if they are right.') };
    case 'lower': return { ask: ASK[p.register](), title: t('{v} is lower than the reading before', { v: num(p.value) }),
      text: t('It was {v} then. Save it only if the meter was replaced: the count then starts again from here.', { v: num(p.before) }) };
    case 'high': case 'low': return { ask: ASK[p.register](),
      title: p.kind === 'high' ? t('{v} is {d} more than expected', { v: num(p.value), d: kwhText(p.by) }) : t('{v} is {d} less than expected', { v: num(p.value), d: kwhText(p.by) }),
      text: t('From what the inverter counted since the reading before, the meter should show about {v}. Look at the meter again, or save the number if it is right.', { v: whole(p.expected) }) };
    case 'sum': return { ask: t('Check the total'), title: t('The total does not add up'),
      text: t('The total grew by {a}, day and night together by {b}. Look at the meter again, or save the numbers if they are right.', { a: kwhText(p.total), b: kwhText(p.zones) }) };
  }
}

// ---------------------------------------------------------------- the verdict
export type Verdict = 'none' | 'reset' | 'short' | 'agree' | 'zones' | 'more' | 'less';
export interface Judged { kind: Verdict; tone: 'ok' | 'warn' | 'bad' | 'muted'; diff: number | null; pct: number | null }

/** Percent of the inverter's count; null when that is too small to divide by. */
export const pctOf = (diff: number, kwh: number): number | null => (kwh >= 1 ? (diff / kwh) * 100 : null);

/** How the meter and the inverter compare over one period (or the sum of several). */
export function judge(p: Period | null): Judged {
  const none = (kind: Verdict): Judged => ({ kind, tone: 'muted', diff: null, pct: null });
  if (!p) return none('none');
  if (p.reset) return none('reset');
  if (p.kwh == null || !p.inverter) return none('none');
  const inv = p.inverter, diff = p.kwh - inv.kwh, pct = pctOf(diff, inv.kwh);
  // whole lifetime-counter kWh fill the nights the poller missed, which adds their rounding
  const slack = p.rounding_kwh + (inv.unsplit_kwh > 0 ? 1 : 0);
  if (Math.abs(diff) > Math.max(slack, inv.kwh * LIMITS.agreePct / 100)) {
    const far = Math.abs(diff) > inv.kwh * LIMITS.badPct / 100 && inv.kwh >= LIMITS.shortKwh;
    return { kind: diff > 0 ? 'more' : 'less', tone: far ? 'bad' : 'warn', diff, pct };
  }
  const shift = zoneShift(p);
  if (shift != null && Math.abs(shift) > Math.max(LIMITS.zoneKwh + inv.unsplit_kwh, inv.kwh * LIMITS.zonePct / 100)) return { kind: 'zones', tone: 'warn', diff, pct };
  return inv.kwh < LIMITS.shortKwh ? { kind: 'short', tone: 'muted', diff, pct } : { kind: 'agree', tone: 'ok', diff, pct };
}

/** kWh the meter put in the day zone that the inverter saw at night (negative: the other way); null = not in both. */
export function zoneShift(p: Period): number | null {
  const i = p.inverter;
  if (!i || p.day == null || p.night == null || i.day == null || i.night == null) return null;
  const day = p.day - i.day, night = p.night - i.night;
  return day > 0 === night > 0 ? 0 : Math.sign(day) * Math.min(Math.abs(day), Math.abs(night));
}

export function verdictText(p: Period | null, currency: string): { title: string; text: string } {
  const j = judge(p);
  switch (j.kind) {
    case 'none': return { title: t('Nothing to compare'), text: t('The inverter has no readings for this period.') };
    case 'reset': return { title: t('New meter'), text: t('The numbers are lower than the reading before, so this period is not compared.') };
    case 'short': return { title: t('Too early to tell'), text: t('Only {v} between the two readings. A month apart gives a clear answer.', { v: kwhText(p!.inverter!.kwh) }) };
    case 'agree': {
      const d = Math.abs(j.diff!);
      const first = d < 0.05 ? t('Both counted the same.') : j.diff! > 0 ? t('The meter counted {v} more than the inverter.', { v: kwhText(d) }) : t('The meter counted {v} less than the inverter.', { v: kwhText(d) });
      return { title: t('Meter and inverter agree'), text: d <= p!.rounding_kwh && p!.rounding_kwh >= 1 ? `${first} ${t('Whole-number readings alone can differ by up to {v}.', { v: kwhText(p!.rounding_kwh) })}` : first };
    }
    case 'zones': {
      const s = zoneShift(p!)!, v = kwhText(Math.abs(s));
      return { title: t('Day and night do not match'), text: `${s > 0 ? t('The totals agree, but about {v} moved from night to day.', { v }) : t('The totals agree, but about {v} moved from day to night.', { v })} ${t('The meter’s clock may be wrong, or the night hours in Settings.')}` };
    }
    case 'more': case 'less': {
      const inv = p!.inverter!, money = p!.cost != null && inv.cost != null ? Math.abs(p!.cost - inv.cost) : null;
      const size = money != null && money >= 1 ? t('That is {v}, about {m}.', { v: kwhText(Math.abs(j.diff!)), m: `${Math.round(money)} ${currency}` }) : t('That is {v}.', { v: kwhText(Math.abs(j.diff!)) });
      const pct = j.pct == null ? null : Math.max(1, Math.round(Math.abs(j.pct)));
      return j.kind === 'more'
        ? { title: pct == null ? t('The meter counts more') : t('The meter counts {pct}% more', { pct }), text: `${size} ${t('Check both readings first. Something may be connected before the inverter, or one of the two measures wrong.')}` }
        : { title: pct == null ? t('The meter counts less') : t('The meter counts {pct}% less', { pct }), text: `${size} ${t('Check both readings first. Otherwise one of the two measures wrong.')}` };
    }
  }
}

/** One short line for the Overview card. */
export function verdictShort(p: Period | null): string {
  const j = judge(p), pct = j.pct == null ? '' : `${signed(j.pct)}%`;
  switch (j.kind) {
    case 'none': return t('Nothing to compare');
    case 'reset': return t('New meter');
    case 'short': return t('Too early to tell');
    case 'agree': return pct ? `${t('Agrees')}, ${pct}` : t('Agrees');
    case 'zones': return t('Day and night do not match');
    case 'more': case 'less': return pct || `${signed(j.diff!)} ${unit('kWh')}`;
  }
}

// ---------------------------------------------------------------- several periods
/** Periods added up, newest first or last; null when none has both sides. Rounding counts once: the readings in
 *  between cancel out. */
export function sumPeriods(periods: (Period | null)[]): Period | null {
  const ps = periods.filter((p): p is Period => !!p && p.kwh != null && !!p.inverter);
  if (!ps.length) return null;
  const add = (f: (p: Period) => number | null): number | null => ps.reduce<number | null>((a, p) => { const v = f(p); return a == null || v == null ? null : a + v; }, 0);
  return {
    from: ps.map((p) => p.from).sort()[0], reset: false,
    day: add((p) => p.day), night: add((p) => p.night), kwh: add((p) => p.kwh), total_kwh: add((p) => p.total_kwh),
    rounding_kwh: Math.max(...ps.map((p) => p.rounding_kwh)), cost: add((p) => p.cost),
    inverter: {
      day: add((p) => p.inverter!.day), night: add((p) => p.inverter!.night), kwh: add((p) => p.inverter!.kwh)!,
      unsplit_kwh: add((p) => p.inverter!.unsplit_kwh)!, missing_h: add((p) => p.inverter!.missing_h)!, cost: add((p) => p.inverter!.cost),
    },
  };
}

/** What was used since the reading the supplier had last (or, before any was sent, since the one before). */
export function sinceSent(readings: MeterReading[]): { from: string; day: number | null; night: number | null; kwh: number; cost: number | null } | null {
  if (readings.length < 2) return null;
  const sent = readings.findIndex((r, i) => i > 0 && r.sent);
  const ps = readings.slice(0, sent > 0 ? sent : 1).map((r) => r.period);
  if (ps.some((p) => !p || p.kwh == null)) return null;
  const add = (f: (p: Period) => number | null) => ps.reduce<number | null>((a, p) => { const v = f(p!); return a == null || v == null ? null : a + v; }, 0);
  return { from: ps[ps.length - 1]!.from, day: add((p) => p.day), night: add((p) => p.night), kwh: add((p) => p.kwh)!, cost: add((p) => p.cost) };
}

/** The text Copy puts on the clipboard. */
export function supplierText(r: Numbers): string {
  const rows: [string, number | null][] = [[t('Day'), r.day], [t('Night'), r.night], [t('Total'), r.total]];
  return rows.filter(([, v]) => v != null).map(([k, v]) => `${k}: ${whole(v!)}`).join('\n');
}

/** A bar's label: the month a long period mostly lies in, otherwise (or when two would read the same) its last day. */
export function barLabels(readings: MeterReading[], tz: string): string[] {
  const end = (r: MeterReading) => new Date(r.at).toLocaleDateString(locale(), { timeZone: tz, day: 'numeric', month: 'short' });
  const month = (r: MeterReading) => {
    const a = Date.parse(r.period!.from), b = Date.parse(r.at);
    return b - a < 20 * 86400_000 || b - a > 45 * 86400_000 ? null : new Date((a + b) / 2).toLocaleDateString(locale(), { timeZone: tz, month: 'short' });
  };
  const months = readings.map(month);
  return months.some((m, i) => m == null || months.indexOf(m) !== i) ? readings.map(end) : (months as string[]);
}
