// Battery runtime at your usual load (Overview card), from /api/battery-runtime (web/backend/app/night.py `runtime`).
import { headline, hm, type RuntimePayload } from '../lib/batteryRuntime';
import { t, unit } from '../lib/i18n';
import { missingText } from '../lib/night';
import { Card, Skeleton } from './common';

function Projection({ p }: { p: RuntimePayload }) {
  const W = 560, H = 110, pad = { l: 34, r: 8, t: 8, b: 20 };
  const t0 = p.now, t1 = Math.max(p.horizon_end, p.points[p.points.length - 1]?.t ?? t0 + 3600, t0 + 3600);
  const x = (s: number) => pad.l + ((s - t0) / (t1 - t0)) * (W - pad.l - pad.r);
  const y = (soc: number) => pad.t + (1 - soc / 100) * (H - pad.t - pad.b);
  const line = p.points.map((q, i) => `${i ? 'L' : 'M'}${x(q.t).toFixed(1)},${y(q.soc).toFixed(1)}`).join('');
  const last = p.points[p.points.length - 1];
  const area = `${line}L${x(last.t).toFixed(1)},${y(0)}L${x(p.points[0].t).toFixed(1)},${y(0)}Z`;
  const span = t1 - t0, every = span > 14 * 3600 ? 4 * 3600 : 2 * 3600;
  const ticks: number[] = [];
  for (let s = Math.ceil(t0 / every) * every; s <= t1; s += every) ticks.push(s);
  const out = p.runs_out_at != null && (p.night_start == null || p.runs_out_at < p.night_start);
  return (
    <svg viewBox={`0 0 ${W} ${H}`} class="rt-chart" role="img" aria-label={t('Expected battery charge')}>
      {[p.floor, 50, 100].map((v) => <line key={v} x1={pad.l} x2={W - pad.r} y1={y(v)} y2={y(v)} class={v === p.floor ? 'rt-floor' : 'rt-grid'} />)}
      <text x={pad.l - 4} y={y(p.floor) + 3} class="rt-axis end">{p.floor}%</text>
      <text x={pad.l - 4} y={y(100) + 3} class="rt-axis end">100%</text>
      {p.after_charge && <rect x={x(t0)} y={pad.t} width={Math.max(0, x(p.start) - x(t0))} height={y(0) - pad.t} class="rt-charging" />}
      <path d={area} class="rt-area" />
      <path d={line} class="rt-line" />
      {out && p.night_start != null && (
        <rect x={x(p.runs_out_at!)} y={y(p.floor)} width={Math.max(0, x(p.night_start) - x(p.runs_out_at!))} height={y(0) - y(p.floor)} class="rt-gridbuy" />
      )}
      {p.night_start != null && <line x1={x(p.night_start)} x2={x(p.night_start)} y1={pad.t} y2={y(0)} class="rt-night" />}
      {out && <circle cx={x(p.runs_out_at!)} cy={y(p.floor)} r="4.5" class="rt-out" />}
      <circle cx={x(p.start)} cy={y(p.start_soc)} r="4" class="rt-now" />
      {ticks.map((s) => <text key={s} x={x(s)} y={H - 5} class="rt-axis mid">{hm(s)}</text>)}
    </svg>
  );
}

export function BatteryRuntimeCard({ p, error }: { p: RuntimePayload | null; error?: string | null }) {
  if (!p) return <Card title="Battery runtime">{error ? <div class="setting-hint">{t(error)}</div> : <Skeleton h={180} />}</Card>;
  if (!p.available) return <Card title="Battery runtime"><div class="setting-hint" data-testid="runtime-missing">{missingText(p.missing)}</div></Card>;
  const h = headline(p);
  const out = h.tone === 'warn';
  return (
    <Card title="Battery runtime" class="rt-card">
      <div class="np-head" data-testid="runtime">
        <div class={`np-target ${out ? 'warn' : ''}`}>{h.big}</div>
        <div>
          <div class="now-title">{h.title}</div>
          <div class="setting-hint">{h.hint}</div>
        </div>
      </div>
      <Projection p={p} />
      <div class="np-legend rt-legend">
        <span><i class="rt-k now" />{p.after_charge ? t('after the charge {soc}%', { soc: p.start_soc }) : `${t('now')} ${p.soc}%`}</span>
        {p.night_start != null && <span><i class="rt-k night" />{t('night rate')}</span>}
        {out && p.grid_after && <span><i class="rt-k buy" />{t('from the grid at the day rate')}</span>}
      </div>
      <dl class="kv kv-compact">
        {out && p.grid_after && p.night_start != null && (
          <div><dt>{t('Then from the grid until {time}', { time: hm(p.night_start) })}</dt><dd>{p.grid_after.kwh.toFixed(1)} {unit('kWh')} · {p.grid_after.cost.toFixed(2)} {p.currency}</dd></div>
        )}
        {p.usual_avg_w != null && <div><dt>{t('Usual load until then')}</dt><dd>{t('{w} W on average', { w: p.usual_avg_w })}</dd></div>}
        {p.busiest && <div><dt>{t('Busiest hours')}</dt><dd>{p.busiest.from}–{p.busiest.to} · {t('{w} W', { w: p.busiest.w })}</dd></div>}
      </dl>
    </Card>
  );
}
