// "Diagram": the inverter in the middle and five circles, as in the Solis app. The rings are gauges of 6 kW.
import type { ComponentChildren } from 'preact';
import { computeFlows, isActive } from '../../lib/flow';
import { kw } from '../../lib/format';
import { t, unit } from '../../lib/i18n';
import { useTweened } from '../../lib/motion';
import { colors, scene } from '../../lib/tokens';
import { Icon } from '../icons';
import { clampSoc, Label, socText, Water, Wire, type FlowProps } from './parts';

const R = 88, RING = 2 * Math.PI * R, MAX_W = 6000;      // the inverter's rated power

function Node({ id, x, y, label, watts, color, icon, down, children }: {
  id: string; x: number; y: number; label: string; watts: number | null | undefined; color: string; icon?: ComponentChildren; down?: boolean; children?: ComponentChildren;
}) {
  const abs = watts == null ? null : Math.abs(watts);
  const shown = useTweened(abs);
  const active = isActive(watts), share = Math.min(1, (abs ?? 0) / MAX_W);
  return (
    <g data-node={id} data-target-kw={kw(abs)}>
      {active && <circle class="fl-glow" cx={x} cy={y} r={R + 10} fill={color} opacity={0.1 + share * 0.3} />}
      <circle cx={x} cy={y} r={R} class="fl-ring" stroke={down ? colors.dangerBg : colors.border} />
      {children}
      {active && <circle cx={x} cy={y} r={R} class="fl-share" stroke={color} stroke-dasharray={`${Math.max(8, share * RING)} ${RING}`} transform={`rotate(-90 ${x} ${y})`} />}
      {icon && <g transform={`translate(${x} ${y - 38}) scale(1.06)`} style={{ color: down ? colors.danger : active ? color : colors.inactive }}>{icon}</g>}
      <text x={x} y={y + 32} font-size={39} font-weight={650} text-anchor="middle" fill={active ? colors.text : colors.muted} data-testid={`value-${id}`}>{kw(shown)}</text>
      <Label x={x} y={y + 60} size={24} fill={id === 'battery' ? colors.text : colors.muted}>{unit('kW')}</Label>
      <Label x={x} y={y + R + 33} size={26} fill={down ? colors.danger : colors.text}>{label}</Label>
    </g>
  );
}

export function NodesFlow({ fields: f, outage }: FlowProps) {
  const w = computeFlows(f);
  const level = 683 - 1.62 * clampSoc(f.battery_soc);
  return (
    <svg viewBox="0 0 800 734">
      <defs><clipPath id="fl-nodes-battery"><circle cx={112} cy={602} r={81} /></clipPath></defs>
      <Wire id="pv" d="M200,102H340A24,24 0 0 1 364,126V272" watts={w.pv.active ? w.pv.watts : 0} color={colors.pv} />
      {outage ? (
        <g data-line="grid" data-direction="none">
          <path class="fl-idle" d="M516,102H460A24,24 0 0 0 436,126V272" />
          <path class="fl-cut" d="M600,102H568" /><path class="fl-cut fl-blink" d="M530,90l24,24M554,90l-24,24" />
        </g>
      ) : <Wire id="grid" d="M600,102H460A24,24 0 0 0 436,126V272" watts={w.grid.active ? w.grid.watts : 0} color={colors.grid} reversed={w.grid.reversed} />}
      <Wire id="gridLoad" d="M488,352H600" watts={w.gridLoad.active ? w.gridLoad.watts : 0} color={w.grid.active && !w.grid.reversed ? colors.grid : colors.load} />
      <Wire id="battery" d="M364,432V578A24,24 0 0 1 340,602H200" watts={w.battery.active ? w.battery.watts : 0} color={colors.battery} reversed={w.battery.reversed} />
      <Wire id="backup" d="M436,432V578A24,24 0 0 0 460,602H600" watts={w.backup.active ? w.backup.watts : 0} color={colors.load} />

      <Node id="pv" x={112} y={102} label={t('PV')} watts={f.pv_power} color={colors.pv} icon={<Icon.pv />} />
      <Node id="grid" x={688} y={102} label={outage ? t('No grid') : w.grid.reversed ? t('Grid, export') : t('Grid')} watts={f.grid_power} color={colors.grid} icon={<Icon.grid />} down={outage} />
      <Node id="gridLoad" x={688} y={352} label={t('Grid Load')} watts={f.house_load_power} color={colors.load} icon={<Icon.house />} />
      <Node id="backup" x={688} y={602} label={t('Backup Load')} watts={f.backup_load_power} color={colors.load} icon={<Icon.backup />} />
      <Node id="battery" x={112} y={602} watts={f.battery_power_signed} color={colors.battery}
            label={w.battery.active ? (w.battery.reversed ? t('Discharging') : t('Charging')) : t('Battery')}>
        <g clip-path="url(#fl-nodes-battery)">{f.battery_soc != null && <Water x0={24} x1={200} y={level} bottom={692} moving={w.battery.active} />}</g>
        <text x={112} y={582} font-size={39} font-weight={700} text-anchor="middle" fill={colors.text} stroke={scene.waterText} class="fl-over" data-testid="soc-badge">{socText(f.battery_soc)}</text>
      </Node>
      <circle cx={400} cy={352} r={88} fill={scene.core} stroke={colors.inverter} stroke-width={6} />
      <g transform="translate(400 354) scale(1.18)"><Icon.inverter /></g>
    </svg>
  );
}
