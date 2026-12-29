// Power outages over the period chosen on the Events page: hours without grid per day, with a 7-day average.
// Click a bar to open that day.
import { useEffect, useRef, useState } from 'preact/hooks';
import { duration } from '../lib/day';
import { locale, t } from '../lib/i18n';
import { outageTrend, type OutageTrend, type TrendDay } from '../lib/outageTrend';
import type { EventsPayload } from '../lib/poll';
import { Card, Skeleton } from './common';

const short = (d: string) => new Date(`${d}T12:00:00`).toLocaleDateString(locale(), { day: 'numeric', month: 'short' });
const week = (d: string) => new Date(`${d}T12:00:00`).toLocaleDateString(locale(), { weekday: 'short', day: 'numeric' });

function Stats({ m, days }: { m: OutageTrend; days: number }) {
  const c = m.changePct;
  return (
    <div class="om-stats ot-stats" data-testid="outage-trend">
      <div><span class="cost-label">{t('Without grid per day')}</span><span class="cost-value">{m.perDay != null ? duration(Math.round(m.perDay)) : '—'}</span>
        <span class="cost-sub">{c == null ? t('on average') : c === 0 ? t('the same as the {n} days before', { n: days })
          : c > 0 ? t('{pct}% more than the {n} days before', { pct: c, n: days }) : t('{pct}% less than the {n} days before', { pct: -c, n: days })}</span></div>
      <div><span class="cost-label">{t('Worst day')}</span><span class="cost-value">{m.worst ? duration(Math.round(m.worst.seconds)) : '—'}</span>
        <span class="cost-sub">{m.worst ? short(m.worst.date) : ' '}</span></div>
      <div><span class="cost-label">{t('Days without outages')}</span><span class="cost-value">{m.clear}</span>
        <span class="cost-sub">{t('of {n} days', { n: m.known })}</span></div>
      <div><span class="cost-label">{t('Lowest battery')}</span><span class={`cost-value ${m.lowest && m.lowest.soc <= 25 ? 'warn' : ''}`}>{m.lowest ? `${Math.round(m.lowest.soc)}%` : '—'}</span>
        <span class="cost-sub">{m.lowest ? short(m.lowest.date) : ' '}</span></div>
    </div>
  );
}

function Chart({ m, onDay }: { m: OutageTrend; onDay: (d: string) => void }) {
  const box = useRef<HTMLDivElement>(null);
  const [W, setW] = useState(1000);
  useEffect(() => {
    const el = box.current!;
    const ro = new ResizeObserver(() => el.clientWidth && setW(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const n = m.days.length, H = 190, L = 42, R = 8, T = 16, B = 22;
  const bw = (W - L - R) / n, w = Math.min(64, Math.max(2, bw * 0.68));
  const top = Math.max(4, Math.ceil(Math.max(...m.days.map((d) => d.seconds / 3600)) / 4) * 4);
  const y = (h: number) => T + (1 - h / top) * (H - T - B);
  const cx = (i: number) => L + (i + 0.5) * bw;
  const every = Math.max(1, Math.ceil(n / Math.max(1, Math.floor((W - L - R) / 60))));
  const unknown = m.days.filter((d) => !d.known).length;
  const line = n > 7 ? m.days.map((d, i) => (d.avg7 == null ? null : `${cx(i).toFixed(1)},${y(d.avg7 / 3600).toFixed(1)}`)).filter(Boolean).join(' ') : '';
  const label = (d: TrendDay) => `${short(d.date)}: ${d.seconds ? duration(Math.round(d.seconds)) : t('no outages')}`;
  const open = (d: TrendDay) => ({
    role: 'button' as const, tabIndex: 0, 'aria-label': label(d), 'data-testid': `outage-day-${d.date}`, onClick: () => onDay(d.date),
    onKeyDown: (e: KeyboardEvent) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onDay(d.date); } },
  });
  return (
    <div class="ot-chart" ref={box}>
      <svg viewBox={`0 0 ${W} ${H}`} class="ot-bars" role="group" aria-label={t('Hours without grid per day')}>
        {[0, top / 2, top].map((h) => <g key={h}><line x1={L} x2={W - R} y1={y(h)} y2={y(h)} class="rt-grid" /><text x={L - 6} y={y(h) + 3} class="rt-axis end">{t('{n} h', { n: h })}</text></g>)}
        {unknown > 0 && <><rect x={L} y={T} width={unknown * bw} height={H - T - B} class="ot-unknown" />
          {unknown * bw > 110 && <text x={L + (unknown * bw) / 2} y={T + (H - T - B) / 2} class="rt-axis mid">{t('no records yet')}</text>}</>}
        {m.days.map((d, i) => (
          <g key={d.date} class={`ot-col ${d.known ? '' : 'off'}`} {...(d.known ? open(d) : {})}>
            {d.known && <title>{label(d)}</title>}
            <rect x={L + i * bw} y={T} width={bw} height={H - T - B} class="ot-hit" />
            {d.seconds > 0 && <rect x={cx(i) - w / 2} y={Math.min(y(d.seconds / 3600), y(0) - 2)} width={w} height={Math.max(2, y(0) - y(d.seconds / 3600))} rx={Math.min(3, w / 4)} class={`ot-bar ${i === n - 1 ? 'today' : ''}`} />}
            {n <= 7 && d.seconds > 0 && <text x={cx(i)} y={y(d.seconds / 3600) - 5} class="rt-axis mid ot-val">{duration(Math.round(d.seconds))}</text>}
            {i % every === 0 && <text x={cx(i)} y={H - 6} class="rt-axis mid">{n > 7 ? short(d.date) : week(d.date)}</text>}
          </g>
        ))}
        {line && <polyline points={line} class="ot-avg" />}
      </svg>
      <div class="np-legend sc-legend">
        <span><i class="sc-k actual" />{t('hours without grid')}</span>
        {line && <span><i class="sc-k ot-k-avg" />{t('7-day average')}</span>}
        {m.days[n - 1].seconds > 0 && <span><i class="sc-k ot-k-today" />{t('today so far')}</span>}
      </div>
    </div>
  );
}

/** `events` reaches back twice `days` (for the comparison); `firstDay` is the date of the oldest reading. */
export function OutageTrendCard({ events, error, days, firstDay, now, onDay }: {
  events: EventsPayload | null; error?: string | null; days: number; firstDay: string | null; now: number; onDay: (d: string) => void;
}) {
  const title = t('Power outages · last {n} days', { n: days });
  if (!events) return <Card title={title} class="ev-wide">{error ? <div class="setting-hint">{t(error)}</div> : <Skeleton h={300} />}</Card>;
  const m = outageTrend(events.outages, now, days, firstDay);
  return (
    <Card title={title} class="ev-wide">
      <Stats m={m} days={days} />
      <Chart m={m} onDay={onDay} />
    </Card>
  );
}
