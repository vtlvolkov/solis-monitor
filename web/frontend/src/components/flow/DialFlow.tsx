// "Day dial": today as a 24-hour clock, noon on top. PV outside the circle, load inside, what is still to come dimmed;
// on the rim the night rate and the planned outages; the battery and the power now in the middle and the corners.
import type { ComponentChildren } from 'preact';
import { useMemo } from 'preact/hooks';
import type { HistoryPayload } from '../../lib/api';
import { computeFlows, isActive } from '../../lib/flow';
import { dialBars, dialScale, hourOf, nightArc, outageArcs, SLOTS, type Arc } from '../../lib/flowScene';
import { locale, t } from '../../lib/i18n';
import { usePoll } from '../../lib/poll';
import { colors, scene } from '../../lib/tokens';
import { Icon } from '../icons';
import { clampSoc, Kw, Label, socText, Water, type FlowProps } from './parts';

const CX = 400, CY = 367, RIM = 318, BASE = 217, CORE = 138;
const angle = (h: number) => (h / 24) * 2 * Math.PI + Math.PI / 2;            // midnight at the bottom, clockwise
const at = (h: number, r: number): [number, number] => [CX + r * Math.cos(angle(h)), CY + r * Math.sin(angle(h))];
const xy = (h: number, r: number) => at(h, r).map((v) => v.toFixed(1)).join();

const RimArc = ({ a, color, kind }: { a: Arc; color: string; kind: string }) => {
  const to = Math.min(a.to, a.from + 23.999);
  return <path d={`M${xy(a.from, RIM)}A${RIM},${RIM} 0 ${to - a.from > 12 ? 1 : 0} 1 ${xy(to, RIM)}`} fill="none" stroke={color} stroke-width={16} opacity={a.possible ? 0.45 : 1} data-arc={kind} />;
};

function Corner({ id, right, y, icon, label, watts, color, down }: { id: string; right?: boolean; y: number; icon: ComponentChildren; label: string; watts: number | null | undefined; color: string; down?: boolean }) {
  const on = isActive(watts), x = right ? 786 : 14, anchor = right ? 'end' : 'start';
  return (
    <g>
      <g transform={`translate(${right ? x - 30 : x + 30} ${y}) scale(1.1)`} style={{ color: down ? colors.danger : on ? color : colors.inactive }}>{icon}</g>
      <Label x={x} y={y + 57} anchor={anchor} fill={down ? colors.danger : colors.muted}>{label}</Label>
      <Kw id={id} x={x} y={y + 93} watts={watts} size={34} anchor={anchor} fill={on ? colors.text : colors.muted} />
    </g>
  );
}

export function DialFlow({ fields: f, now, outage, planned, cost, solar }: FlowProps) {
  const date = new Date(now), today = date.toLocaleDateString('sv');
  const hist = usePoll<HistoryPayload>(`/api/day/history?date=${today}&fields=pv_power,total_load_power&every=30m&agg=mean`, 120_000).data;
  const sun = usePoll<{ hours: [number, number][] }>(solar?.configured ? '/api/forecast/hours' : null, 900_000).data;
  const slot = Math.floor(hourOf(date) * 2);
  const bars = useMemo(() => dialBars(hist, sun?.hours ?? [], solar?.load_by_hour, new Date(now)), [hist, sun, solar, slot, today]);
  const scale = dialScale(bars, 80, 64);
  const night = nightArc(cost?.tariff.night_start, cost?.tariff.night_end), outages = outageArcs(planned?.days, today);
  const w = computeFlows(f), h = hourOf(date), [hx, hy] = at(h, RIM);
  const level = CY + CORE - (2 * CORE * clampSoc(f.battery_soc)) / 100;
  const bar = (i: number, r: number, watts: number | null, color: string, width: number, ahead: boolean) => (watts != null && Math.abs(watts * scale) >= 1
    ? <path d={`M${xy((i + 0.5) * (24 / SLOTS), r)}L${xy((i + 0.5) * (24 / SLOTS), r + watts * scale * (r > BASE ? 1 : -1))}`} stroke={color} stroke-width={width} opacity={ahead ? 0.28 : 1} /> : null);
  return (
    <svg viewBox="0 0 800 734">
      <defs><clipPath id="fl-core"><circle cx={CX} cy={CY} r={CORE - 6} /></clipPath></defs>
      <circle cx={CX} cy={CY} r={RIM} fill="none" stroke={colors.surface2} stroke-width={16} />
      {night && <RimArc a={night} color={colors.gridAlt} kind="night" />}
      {outages.map((a) => <RimArc key={a.from} a={a} color={colors.danger} kind="outage" />)}
      <circle cx={CX} cy={CY} r={BASE} fill="none" stroke={colors.border} stroke-width={2} />
      {bars.map((b, i) => <g key={i}>{bar(i, BASE + 4, b.pv, colors.pv, 17, b.ahead)}{bar(i, BASE - 4, b.load, colors.load, 12, b.ahead)}</g>)}
      {[0, 6, 12, 18].map((n) => { const [x, y] = at(n, 347); return <Label key={n} x={x} y={y + 7} size={20} weight={600}>{String(n).padStart(2, '0')}</Label>; })}
      <path d={`M${xy(h, 168)}L${hx.toFixed(1)},${hy.toFixed(1)}`} stroke={colors.text} stroke-width={4} stroke-linecap="round" />
      <circle class="fl-pulse" cx={hx} cy={hy} r={11} fill={colors.text} />

      <circle cx={CX} cy={CY} r={CORE} fill={scene.core} stroke={colors.battery} stroke-width={4} />
      <g clip-path="url(#fl-core)">{f.battery_soc != null && <Water x0={CX - CORE} x1={CX + CORE} y={level} bottom={CY + CORE} moving={w.battery.active} />}</g>
      <g stroke={scene.waterText} class="fl-over">
        <Label x={CX} y={CY - 46} size={24} fill={colors.text} weight={600}>{date.toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' })}</Label>
        <text x={CX} y={CY + 21} font-size={66} font-weight={700} text-anchor="middle" fill={colors.text} data-testid="soc-badge">{socText(f.battery_soc)}</text>
        <Kw id="battery" x={CX} y={CY + 61} watts={f.battery_power_signed} size={31} unitFill={colors.text} sign={w.battery.active ? (w.battery.reversed ? '−' : '+') : ''} />
        <Label x={CX} y={CY + 91} size={21} fill={colors.text}>{w.battery.active ? (w.battery.reversed ? t('Discharging') : t('Charging')) : t('Battery')}</Label>
      </g>

      <Corner id="pv" y={38} icon={<Icon.pv />} label={t('PV')} watts={f.pv_power} color={colors.pv} />
      <Corner id="grid" right y={38} icon={<Icon.grid />} label={outage ? t('No grid') : w.grid.reversed ? t('Grid, export') : t('Grid')} watts={f.grid_power} color={colors.grid} down={outage} />
      <Corner id="backup" y={627} icon={<Icon.backup />} label={t('Backup Load')} watts={f.backup_load_power} color={colors.load} />
      <Corner id="gridLoad" right y={627} icon={<Icon.house />} label={t('Grid Load')} watts={f.house_load_power} color={colors.load} />
    </svg>
  );
}
