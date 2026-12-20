// MOCKUP: Battery runtime at your usual load (Overview card). The payload shape is what /api/battery-runtime would send.
import { locale, t, unit } from '../lib/i18n';
import { Card, Skeleton } from './common';

export interface RuntimePayload {
  now: number;                              // epoch s
  soc: number; floor: number; capacity_kwh: number; load_now: number;
  points: { t: number; soc: number }[];     // projected SOC every 15 min from now until it reaches the floor or the night rate
  runs_out_at: number | null;               // epoch s, null when it lasts until the night rate
  night_start: number | null;               // epoch s of the next night-rate start (two-zone tariff), else null
  soc_at_night: number | null;
  grid_after: { kwh: number; cost: number; currency: string } | null;   // bought at the day rate between runs_out_at and night_start
  usual_avg_w: number; busiest: { from: string; to: string; w: number } | null;
}

const hm = (s: number) => new Date(s * 1000).toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' });

function Projection({ p }: { p: RuntimePayload }) {
  const W = 560, H = 110, pad = { l: 30, r: 8, t: 8, b: 20 };
  const t0 = p.now, t1 = Math.max(p.night_start ?? 0, p.points[p.points.length - 1]?.t ?? t0 + 3600);
  const x = (s: number) => pad.l + ((s - t0) / (t1 - t0)) * (W - pad.l - pad.r);
  const y = (soc: number) => pad.t + (1 - soc / 100) * (H - pad.t - pad.b);
  const line = p.points.map((q, i) => `${i ? 'L' : 'M'}${x(q.t).toFixed(1)},${y(q.soc).toFixed(1)}`).join('');
  const area = `${line}L${x(p.points[p.points.length - 1].t).toFixed(1)},${y(0)}L${x(t0)},${y(0)}Z`;
  const ticks: number[] = [];
  for (let s = Math.ceil(t0 / 7200) * 7200; s <= t1; s += 7200) ticks.push(s);
  return (
    <svg viewBox={`0 0 ${W} ${H}`} class="rt-chart" role="img" aria-label={t('Expected battery charge until the night rate')}>
      {[p.floor, 50, 100].map((v) => <line key={v} x1={pad.l} x2={W - pad.r} y1={y(v)} y2={y(v)} class={v === p.floor ? 'rt-floor' : 'rt-grid'} />)}
      <text x={pad.l - 4} y={y(p.floor) + 3} class="rt-axis end">{p.floor}%</text>
      <text x={pad.l - 4} y={y(100) + 3} class="rt-axis end">100%</text>
      <path d={area} class="rt-area" />
      <path d={line} class="rt-line" />
      {p.runs_out_at && p.night_start && p.runs_out_at < p.night_start && (
        <rect x={x(p.runs_out_at)} y={y(p.floor)} width={x(p.night_start) - x(p.runs_out_at)} height={y(0) - y(p.floor)} class="rt-gridbuy" />
      )}
      {p.night_start && <line x1={x(p.night_start)} x2={x(p.night_start)} y1={pad.t} y2={y(0)} class="rt-night" />}
      {p.runs_out_at && <circle cx={x(p.runs_out_at)} cy={y(p.floor)} r="4.5" class="rt-out" />}
      <circle cx={x(t0)} cy={y(p.soc)} r="4" class="rt-now" />
      {ticks.map((s) => <text key={s} x={x(s)} y={H - 5} class="rt-axis mid">{hm(s)}</text>)}
    </svg>
  );
}

export function BatteryRuntimeCard({ p }: { p: RuntimePayload | null }) {
  if (!p) return <Card title="Battery runtime"><Skeleton h={180} /></Card>;
  const out = p.runs_out_at != null && (p.night_start == null || p.runs_out_at < p.night_start);
  return (
    <Card title="Battery runtime" class="rt-card">
      <div class="np-head">
        <div class={`np-target ${out ? 'warn' : ''}`}>{out ? hm(p.runs_out_at!) : hm(p.night_start!)}</div>
        <div>
          <div class="now-title">{out ? t('Lasts until about {time}', { time: hm(p.runs_out_at!) }) : t('Lasts until the night rate at {time}', { time: hm(p.night_start!) })}</div>
          <div class="setting-hint">{out
            ? t('at your usual load, from {soc}% now to the {floor}% floor', { soc: p.soc, floor: p.floor })
            : t('at your usual load, about {left}% left then', { left: p.soc_at_night ?? '--' })}</div>
        </div>
      </div>
      <Projection p={p} />
      <div class="np-legend rt-legend">
        <span><i class="rt-k now" />{t('now')} {p.soc}%</span>
        <span><i class="rt-k night" />{t('night rate')}</span>
        {out && <span><i class="rt-k buy" />{t('from the grid at the day rate')}</span>}
      </div>
      <dl class="kv kv-compact">
        {out && p.grid_after && p.night_start && (
          <div><dt>{t('Then from the grid until {time}', { time: hm(p.night_start) })}</dt><dd>{p.grid_after.kwh.toFixed(1)} {unit('kWh')} · {p.grid_after.cost.toFixed(2)} {p.grid_after.currency}</dd></div>
        )}
        <div><dt>{t('Usual load until then')}</dt><dd>{t('{w} W on average', { w: p.usual_avg_w })}</dd></div>
        {p.busiest && <div><dt>{t('Busiest hours')}</dt><dd>{p.busiest.from}–{p.busiest.to} · {t('{w} W', { w: p.busiest.w })}</dd></div>}
      </dl>
    </Card>
  );
}
