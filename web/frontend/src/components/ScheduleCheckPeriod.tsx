// Schedule vs reality on the Events page: the last 7/30/90 days as a trend, or one day outage by outage.
// The poller compares (poller/schedule_check.py `period`); this only draws.
import { useEffect, useRef, useState } from 'preact/hooks';
import { locale, t } from '../lib/i18n';
import { dayLabel as shortDay, heldPct, plusMin, signedMin, SLOT_TEXT, slotState, type PeriodPayload } from '../lib/scheduleCheck';
import { Card, Skeleton } from './common';

const pos = (m: number) => `${(m / 1440) * 100}%`;
const axisDay = (iso: string) => new Date(`${iso}T12:00:00`).toLocaleDateString(locale(), { day: 'numeric', month: 'short' });

function Stats({ p }: { p: PeriodPayload }) {
  const pct = heldPct({ configured: true, planned: p.planned, held: p.held });
  return (
    <div class="om-stats sc-period-stats" data-testid="schedule-period">
      <div><span class="cost-label">{t('Schedule held')}</span><span class={`cost-value ${pct != null && pct < 70 ? 'warn' : ''}`}>{pct != null ? `${pct}%` : '—'}</span>
        <span class="cost-sub">{t('{held} of {planned} planned outages', { held: p.held ?? 0, planned: p.planned ?? 0 })}{p.missed ? ` · ${t('{n} missed', { n: p.missed })}` : ''}</span></div>
      <div><span class="cost-label">{t('Unplanned')}</span><span class="cost-value">{p.unplanned ?? 0}</span>
        <span class="cost-sub">{t('{h} h without grid outside the schedule', { h: ((p.unplanned_s ?? 0) / 3600).toFixed(1) })}</span></div>
      <div><span class="cost-label">{t('Power goes off')}</span><span class="cost-value">{p.start_delay_min != null ? signedMin(p.start_delay_min) : '—'}</span>
        <span class="cost-sub">{t('usually, against the planned start')}</span></div>
      <div><span class="cost-label">{t('Power comes back')}</span>
        <span class={`cost-value ${p.overrun_min != null && p.overrun_min > 15 ? 'warn' : ''}`}>{p.overrun_min != null ? signedMin(p.overrun_min) : '—'}</span>
        <span class="cost-sub">{t('usually, against the planned end')}</span></div>
    </div>
  );
}

/** Hours planned (outline) and hours without grid (filled) per day, and below it the minutes the power came back late. */
function Trend({ p }: { p: PeriodPayload }) {
  const days = p.per_day ?? [];
  // The viewBox follows the card's width, so labels keep their size on a phone.
  const box = useRef<HTMLDivElement>(null);
  const [W, setW] = useState(1000);
  useEffect(() => {
    const el = box.current!;
    const ro = new ResizeObserver(() => el.clientWidth && setW(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const H = 150, L = 34, R = 8, T = 8, B = 22, H2 = 80;
  const n = Math.max(days.length, 1);
  const bw = (W - L - R) / n;
  const maxH = Math.max(4, ...days.map((d) => Math.max(d.planned_min, d.off_min) / 60));
  const top = Math.ceil(maxH / 4) * 4;
  const y = (h: number) => T + (1 - h / top) * (H - T - B);
  const over = days.map((d) => d.overrun_min).filter((m): m is number => m != null);
  const hi = Math.max(30, ...over), lo = Math.min(0, ...over);
  const y2 = (m: number) => 8 + ((hi - m) / (hi - lo)) * (H2 - 16);
  // at most one date label per ~60 px
  const every = Math.max(1, Math.ceil(n / Math.max(1, Math.floor((W - L - R) / 60))));
  const pts = days.map((d, i) => (d.overrun_min == null ? null : `${(L + (i + 0.5) * bw).toFixed(1)},${y2(d.overrun_min).toFixed(1)}`));
  return (
    <div class="sc-trend" ref={box}>
      <svg viewBox={`0 0 ${W} ${H}`} class="sc-bars" role="img" aria-label={t('Planned hours and hours without grid per day')}>
        {[0, top / 2, top].map((h) => <g key={h}><line x1={L} x2={W - R} y1={y(h)} y2={y(h)} class="rt-grid" /><text x={L - 4} y={y(h) + 3} class="rt-axis end">{h}</text></g>)}
        {days.map((d, i) => {
          const x = L + i * bw, w = Math.max(1.5, bw * 0.7), gap = (bw - w) / 2;
          return (
            <g key={d.date}>
              <rect x={x + gap} y={y(d.planned_min / 60)} width={w} height={y(0) - y(d.planned_min / 60)} class="sc-bar-planned" />
              <rect x={x + gap + w * 0.2} y={y(d.off_min / 60)} width={w * 0.6} height={y(0) - y(d.off_min / 60)} class="sc-bar-actual" />
              {(d.missed > 0 || d.unplanned > 0) && <circle cx={x + bw / 2} cy={T + 2} r={Math.min(3.5, bw / 3)} class={d.unplanned ? 'sc-dot-bad' : 'sc-dot-warn'} />}
              {i % every === 0 && <text x={x + bw / 2} y={H - 6} class="rt-axis mid">{n > 7 ? axisDay(d.date) : shortDay(d.date)}</text>}
            </g>
          );
        })}
      </svg>
      <div class="sc-trend-label">{t('Power came back, minutes after the planned end')}</div>
      <svg viewBox={`0 0 ${W} ${H2}`} class="sc-late" role="img" aria-label={t('Power came back, minutes after the planned end')}>
        <line x1={L} x2={W - R} y1={y2(0)} y2={y2(0)} class="rt-floor" />
        <text x={L - 4} y={y2(hi) + 3} class="rt-axis end">+{hi}</text>
        {y2(lo) - y2(0) > 12 && <text x={L - 4} y={y2(lo) + 3} class="rt-axis end">{lo}</text>}
        <text x={L - 4} y={y2(0) + 3} class="rt-axis end">0</text>
        <polyline points={pts.filter(Boolean).join(' ')} class="sc-late-line" />
        {days.map((d, i) => d.overrun_min == null ? null
          : <circle key={d.date} cx={L + (i + 0.5) * bw} cy={y2(d.overrun_min)} r={n > 45 ? 2 : 3} class={d.overrun_min > 15 ? 'sc-dot-warn' : 'sc-dot-ok'} />)}
      </svg>
      <div class="np-legend sc-legend">
        <span><i class="sc-k planned" />{t('planned')}</span>
        <span><i class="sc-k actual" />{t('no grid')}</span>
        <span><i class="sc-k dot-warn" />{t('a planned outage did not come')}</span>
        <span><i class="sc-k dot-bad" />{t('an unplanned outage')}</span>
      </div>
    </div>
  );
}

function Day({ p }: { p: PeriodPayload }) {
  const s = p.strip;
  return (
    <>
      {s && (
        <div class="sc-days sc-day-big">
          <div class="sc-axis">{[0, 3, 6, 9, 12, 15, 18, 21, 24].map((h) => <span key={h} style={{ left: pos(h * 60) }}>{String(h).padStart(2, '0')}</span>)}</div>
          <div class="sc-row">
            <div class="sc-track">
              {[6, 12, 18].map((h) => <i key={h} class="sc-tick" style={{ left: pos(h * 60) }} />)}
              {s.planned.map((x) => <span key={`p${x.start}`} class="sc-planned" style={{ left: pos(x.start), width: pos(x.end - x.start) }} />)}
              {s.actual.map((x) => <span key={`a${x.start}`} class="sc-actual" style={{ left: pos(x.start), width: pos(x.end - x.start) }} />)}
            </div>
          </div>
        </div>
      )}
      {p.slots && p.slots.length > 0 ? (
        <table class="sc-table" data-testid="schedule-day">
          <thead><tr><th>{t('Planned')}</th><th>{t('Without grid')}</th><th>{t('Went off')}</th><th>{t('Came back')}</th><th /></tr></thead>
          <tbody>
            {p.slots.map((x, i) => {
              const st = slotState(x);
              return (
                <tr key={i}>
                  <td>{x.planned ? `${x.planned[0]}–${x.planned[1]}` : '—'}</td>
                  <td>{x.actual ? `${x.actual[0]}–${x.actual[1] ?? t('now')}` : '—'}</td>
                  <td>{plusMin(x.delay_min)}</td>
                  <td class={x.overrun_min != null && x.overrun_min > 15 ? 'warn' : ''}>{plusMin(x.overrun_min)}</td>
                  <td><span class={`sc-chip ${st}`}>{t(SLOT_TEXT[st])}</span></td>
                </tr>
              );
            })}
          </tbody>
        </table>
      ) : <div class="setting-hint">{s?.planned.length ? t('No planned outage on this day has ended yet.') : t('No planned outages on this day.')}</div>}
    </>
  );
}

export function ScheduleCheckPeriod({ p, error, days, day }: { p: PeriodPayload | null; error?: string | null; days: number; day: string | null }) {
  const title = day ? t('Schedule vs reality') : t('Schedule vs reality · last {n} days', { n: days });
  if (!p) return <Card title={title} class="ev-wide">{error ? <div class="setting-hint">{t(error)}</div> : <Skeleton h={180} />}</Card>;
  if (!p.configured) return null;
  const empty = !p.days_counted;
  return (
    <Card title={title} class="ev-wide sc-card" aside={<span class="muted outage-group">{t('Group {g}', { g: p.group ?? '--' })}</span>}>
      {empty ? (
        <div class="setting-hint">
          {p.since ? t('No schedule kept for this period. The schedule is kept since {date}.', { date: shortDay(p.since) }) : t('The schedule is kept from now on. The comparison appears after the first planned outage ends.')}
        </div>
      ) : (
        <>
          {!day && <Stats p={p} />}
          {day ? <Day p={p} /> : <Trend p={p} />}
          <div class="setting-hint">{t('Held means the power went off within {tol} minutes of the planned start. Each planned outage is taken from the last schedule published before it was due to start.', { tol: p.tolerance_min ?? 30 })}</div>
        </>
      )}
    </Card>
  );
}
