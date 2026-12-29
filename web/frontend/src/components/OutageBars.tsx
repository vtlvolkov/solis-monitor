// Hours without grid per day as bars, for the Overview (this month) and the Events page (the last N days). Click a bar to open that day.
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { duration } from '../lib/day';
import { locale, t } from '../lib/i18n';
import type { OutageDay } from '../lib/outageDays';

const short = (d: string) => new Date(`${d}T12:00:00`).toLocaleDateString(locale(), { day: 'numeric', month: 'short' });
const week = (d: string) => new Date(`${d}T12:00:00`).toLocaleDateString(locale(), { weekday: 'short', day: 'numeric' });

/**
 * One bar per day. Up to 7 days carry their value and weekday; `avg` adds the 7-day average line;
 * `month` numbers the days 1–31 and makes the chart lower, for a card in one column.
 */
export function OutageBars({ days, avg, month = false, onDay }: { days: OutageDay[]; avg?: (number | null)[]; month?: boolean; onDay: (d: string) => void }) {
  const box = useRef<HTMLDivElement>(null);
  const [W, setW] = useState(1000);
  useLayoutEffect(() => {                          // measured before the first paint, so the card does not jump
    const el = box.current!;
    if (el.clientWidth) setW(el.clientWidth);
    const ro = new ResizeObserver(() => el.clientWidth && setW(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const n = days.length, H = month ? 130 : 190, L = 42, R = 8, T = month ? 8 : 16, B = 22;
  const bw = (W - L - R) / n, w = Math.min(64, Math.max(2, bw * 0.68));
  const top = Math.max(4, Math.ceil(Math.max(...days.map((d) => d.seconds / 3600)) / 4) * 4);
  const y = (h: number) => T + (1 - h / top) * (H - T - B);
  const cx = (i: number) => L + (i + 0.5) * bw;
  const every = Math.max(1, Math.ceil(n / Math.max(1, Math.floor((W - L - R) / (month ? 24 : 60)))));
  const unknown = days.filter((d) => !d.known && !d.future).length;
  const line = (avg ?? []).map((s, i) => (s == null ? null : `${cx(i).toFixed(1)},${y(s / 3600).toFixed(1)}`)).filter(Boolean).join(' ');
  const label = (d: OutageDay) => `${short(d.date)}: ${d.seconds ? duration(Math.round(d.seconds)) : t('no outages')}`;
  const open = (d: OutageDay) => ({
    role: 'button' as const, tabIndex: 0, 'aria-label': label(d), 'data-testid': `outage-day-${d.date}`, onClick: () => onDay(d.date),
    onKeyDown: (e: KeyboardEvent) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onDay(d.date); } },
  });
  return (
    <div class="ot-chart" ref={box}>
      <svg viewBox={`0 0 ${W} ${H}`} class="ot-bars" role="group" aria-label={t('Hours without grid per day')}>
        {[0, top / 2, top].map((h) => <g key={h}><line x1={L} x2={W - R} y1={y(h)} y2={y(h)} class="rt-grid" /><text x={L - 6} y={y(h) + 3} class="rt-axis end">{t('{n} h', { n: h })}</text></g>)}
        {unknown > 0 && <><rect x={L} y={T} width={unknown * bw} height={H - T - B} class="ot-unknown" />
          {unknown * bw > 110 && <text x={L + (unknown * bw) / 2} y={T + (H - T - B) / 2 - 8} class="rt-axis mid">{t('no records yet')}</text>}</>}
        {days.map((d, i) => (
          <g key={d.date} class={`ot-col ${d.known ? '' : 'off'}`} {...(d.known ? open(d) : {})}>
            {d.known && <title>{label(d)}</title>}
            <rect x={L + i * bw} y={T} width={bw} height={H - T - B} class="ot-hit" />
            {d.seconds > 0 && <rect x={cx(i) - w / 2} y={Math.min(y(d.seconds / 3600), y(0) - 2)} width={w} height={Math.max(2, y(0) - y(d.seconds / 3600))} rx={Math.min(3, w / 4)} class={`ot-bar ${d.today ? 'today' : ''}`} />}
            {n <= 7 && d.seconds > 0 && <text x={cx(i)} y={y(d.seconds / 3600) - 5} class="rt-axis mid ot-val">{duration(Math.round(d.seconds))}</text>}
            {i % every === 0 && <text x={cx(i)} y={H - 6} class="rt-axis mid">{month ? i + 1 : n > 7 ? short(d.date) : week(d.date)}</text>}
          </g>
        ))}
        {line && <polyline points={line} class="ot-avg" />}
      </svg>
      <div class="np-legend sc-legend">
        <span><i class="sc-k actual" />{t('hours without grid')}</span>
        {line && <span><i class="sc-k ot-k-avg" />{t('7-day average')}</span>}
        {days.some((d) => d.today && d.seconds > 0) && <span><i class="sc-k ot-k-today" />{t('today so far')}</span>}
      </div>
    </div>
  );
}
