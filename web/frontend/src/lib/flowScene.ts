// What the power-flow drawings (components/flow/) need beyond the directions in flow.ts: line widths and speeds, the
// sun's place in the sky, the river's streams and the day dial's bars. Pure, unit-tested.
import type { HistoryPayload } from './api';
import { computeFlows, isActive, type FlowInput } from './flow';
import { outageSlots, type ScheduleDay } from './outages';

// ---------------------------------------------------------------- lines
export const RUN_PERIOD = 62;           // viewBox units between two light marks on a line

/** Seconds per period. The speed moves in steps (×1.4), so a reading a few watts off does not make the marks jump. */
export function runSeconds(watts: number): number {
  const wanted = Math.min(330, Math.max(26, Math.abs(watts) * 0.095));
  return RUN_PERIOD / 2 ** (Math.round(Math.log2(wanted) * 2) / 2);
}

export const lineWidth = (watts: number): number => 3.5 + Math.min(9, Math.abs(watts) * 0.0026);

/** Power between the meter side and the inverter: + into the inverter, − out of it. The grid-side loads sit before it. */
export function acLink(f: FlowInput): number {
  const load = isActive(f.house_load_power) ? Math.max(0, f.house_load_power as number) : 0;
  return (isActive(f.grid_power) ? (f.grid_power as number) : 0) - load;
}

// ---------------------------------------------------------------- the sky
/** Sunrise and sunset in local hours, good to about half an hour: a mid-latitude day (48°) for the date, with noon
 *  an hour later in summer time. The location is behind the Settings login, and a drawing needs no more than this. */
export function sunTimes(d: Date): { rise: number; set: number } {
  const y = d.getFullYear();
  const jan = -new Date(y, 0, 1).getTimezoneOffset(), jul = -new Date(y, 6, 1).getTimezoneOffset(), here = -d.getTimezoneOffset();
  const south = jan > jul;              // summer time in January
  const day = (Date.UTC(y, d.getMonth(), d.getDate()) - Date.UTC(y, 0, 1)) / 86_400_000;
  const decl = -23.44 * Math.cos((2 * Math.PI * (day + 10)) / 365) * (south ? -1 : 1) * (Math.PI / 180);
  const half = (Math.acos(-Math.tan((48 * Math.PI) / 180) * Math.tan(decl)) * 12) / Math.PI;
  const noon = 12 + (here > Math.min(jan, jul) ? 1 : 0);
  return { rise: noon - half, set: noon + half };
}

export const hourOf = (d: Date): number => d.getHours() + d.getMinutes() / 60;

/** Day or night, and how far the sun (or the moon) has come on its way across, 0–1. Panels that make power mean day. */
export function sky(d: Date, pvActive: boolean): { day: boolean; along: number } {
  const { rise, set } = sunTimes(d), h = hourOf(d);
  if (pvActive || (h >= rise && h < set)) return { day: true, along: Math.min(1, Math.max(0, (h - rise) / (set - rise))) };
  return { day: false, along: ((h - set + 24) % 24) / (24 - (set - rise)) };
}

// ---------------------------------------------------------------- the river
export type StreamId = 'pv' | 'grid' | 'battery' | 'backup' | 'gridLoad' | 'export';
export interface Stream { id: StreamId; watts: number; width: number; y: number }     // y: the middle, from the top of the gate
export interface River { total: number; left: Stream[]; right: Stream[] }

/** Streams on both sides of the gate, `height` units for all the power now; the thinnest stays visible. */
export function river(f: FlowInput, height: number): River {
  const w = computeFlows(f);
  const get = (on: boolean, watts: number) => (on ? watts : 0);
  const left: [StreamId, number][] = [
    ['pv', get(w.pv.active, w.pv.watts)], ['grid', get(w.grid.active && !w.grid.reversed, w.grid.watts)],
    ['battery', get(w.battery.active && w.battery.reversed, w.battery.watts)]];
  const right: [StreamId, number][] = [
    ['backup', get(w.backup.active, w.backup.watts)], ['gridLoad', get(w.gridLoad.active, w.gridLoad.watts)],
    ['export', get(w.grid.active && w.grid.reversed, w.grid.watts)], ['battery', get(w.battery.active && !w.battery.reversed, w.battery.watts)]];
  const sum = (side: [StreamId, number][]) => side.reduce((a, [, v]) => a + v, 0);
  const total = Math.max(sum(left), sum(right));                     // the two sides differ by losses and noise
  const place = (side: [StreamId, number][]): Stream[] => {
    let y = 0;
    return side.filter(([, v]) => v > 0).map(([id, watts]) => {
      const width = Math.max(5, (watts / total) * height);
      y += width;
      return { id, watts, width, y: y - width / 2 };
    });
  };
  return { total, left: place(left), right: place(right) };
}

// ---------------------------------------------------------------- the day dial
export const SLOTS = 48;                // half hours

export interface DialBar { pv: number | null; load: number | null; ahead: boolean }

/** One bar per local half hour: what was measured so far, then the solar forecast and the usual load. */
export function dialBars(h: HistoryPayload | null, hours: [number, number][], usualLoad: (number | null)[] | null | undefined, now: Date): DialBar[] {
  const at = Math.floor(hourOf(now) * 2);
  const bars: DialBar[] = Array.from({ length: SLOTS }, (_, i) => ({ pv: null, load: i > at ? usualLoad?.[i >> 1] ?? null : null, ahead: i > at }));
  const same = (d: Date) => d.toDateString() === now.toDateString();
  (h?.t ?? []).forEach((ts, i) => {
    const d = new Date((ts - 900) * 1000);                           // a window's time is its end: its middle is in the slot
    const bar = bars[Math.floor(hourOf(d) * 2)];
    if (!same(d) || bar.ahead) return;
    bar.pv = h!.series.pv_power?.[i] ?? null;
    bar.load = h!.series.total_load_power?.[i] ?? null;
  });
  for (const [ts, w] of hours) {
    const d = new Date(ts * 1000);
    if (!same(d)) continue;
    for (const i of [d.getHours() * 2, d.getHours() * 2 + 1]) if (bars[i].ahead) bars[i].pv = w;
  }
  return bars;
}

/** Units per watt so that the highest bars just fit, the same for both so that they can be compared. */
export function dialScale(bars: DialBar[], pvRoom: number, loadRoom: number): number {
  const top = (k: 'pv' | 'load') => Math.max(1, ...bars.map((b) => b[k] ?? 0));
  return Math.min(pvRoom / top('pv'), loadRoom / top('load'), pvRoom / 1000);
}

const minutes = (hhmm: string | null | undefined): number | null => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm ?? '');
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
};

export interface Arc { from: number; to: number; possible?: boolean }              // hours; `to` may pass 24

export function nightArc(start: string | null | undefined, end: string | null | undefined): Arc | null {
  const a = minutes(start), b = minutes(end);
  return a == null || b == null || a === b ? null : { from: a / 60, to: (b > a ? b : b + 1440) / 60 };
}

/** Today's planned outages; none while the schedule is not published or does not apply. */
export function outageArcs(days: ScheduleDay[] | undefined, today: string): Arc[] {
  const day = days?.find((d) => d.date.slice(0, 10) === today);
  if (!day || day.status !== 'ScheduleApplies') return [];
  return outageSlots(day).map((s) => ({ from: s.start / 60, to: s.end / 60, possible: s.type === 'Possible' }));
}
