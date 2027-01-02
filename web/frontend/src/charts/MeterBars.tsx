import { niceMax } from '../lib/cost';
import { t, unit } from '../lib/i18n';
import { barLabels, judge, signed, type MeterReading } from '../lib/meter';

const W = 560, H = 216, L = 44, T = 20, B = 26;

/** Two bars per period, what the meter counted next to what the inverter did. Click (or Enter) selects the period. */
export function MeterBars({ readings, tz, selected, onSelect }: {
  readings: MeterReading[]; tz: string; selected: string | null; onSelect: (id: string) => void;      // oldest first, each with both counts
}) {
  const labels = barLabels(readings, tz);
  const max = niceMax(Math.max(1, ...readings.map((r) => Math.max(r.period!.kwh!, r.period!.inverter!.kwh))));
  const y = (v: number) => T + (H - T - B) * (1 - v / max);
  const slot = (W - L) / Math.max(3, readings.length);
  const bw = Math.min(42, slot * 0.34);
  const every = readings.length > 6 && labels.some((l) => l.length > 5) ? 2 : 1;        // dates need more room than months
  return (
    <>
      <div class="cost-legend"><span><i class="swatch meter-bar" />{t('Grid meter')}</span><span><i class="swatch meter-inv" />{t('Inverter')}</span><span class="meter-unit">{unit('kWh')}</span></div>
      <svg viewBox={`0 0 ${W} ${H}`} class="meter-bars" role="img" aria-label={t('Grid meter and inverter, kWh per period')} data-testid="meter-bars">
        {[0, 0.25, 0.5, 0.75, 1].map((k) => (
          <g key={k}>
            <line x1={L} x2={W} y1={y(k * max)} y2={y(k * max)} class="grid-line" />
            <text x={L - 8} y={y(k * max) + 4} class="axis-text" text-anchor="end">{Math.round(k * max * 10) / 10}</text>
          </g>
        ))}
        {readings.map((r, i) => {
          const m = r.period!.kwh!, v = r.period!.inverter!.kwh, mid = L + (i + 0.5) * slot, j = judge(r.period);
          return (
            <g key={r.id} class={`cost-col ${selected === r.id ? 'on' : ''}`} role="button" tabIndex={0} aria-pressed={selected === r.id} aria-label={labels[i]}
               onClick={() => onSelect(r.id)} onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelect(r.id); } }}>
              <rect x={L + i * slot} y={0} width={slot} height={H} class="cost-hit" />
              <rect x={mid - bw - 1.5} y={y(m)} width={bw} height={y(0) - y(m)} rx={2} class="meter-bar" />
              <rect x={mid + 1.5} y={y(v)} width={bw} height={y(0) - y(v)} rx={2} class="meter-inv" />
              {j.pct != null && readings.length <= 7 && (
                <text x={mid} y={y(Math.max(m, v)) - 6} text-anchor="middle" class={`axis-text meter-pct ${j.kind === 'more' || j.kind === 'less' ? j.tone : ''}`}>{signed(j.pct)}%</text>
              )}
              {(readings.length - 1 - i) % every === 0 && <text x={mid} y={H - 8} text-anchor="middle" class="axis-text">{labels[i]}</text>}
            </g>
          );
        })}
      </svg>
    </>
  );
}
