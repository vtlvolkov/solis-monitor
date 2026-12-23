// "Diagram": the inverter in the middle and five circles, as in the Solis app. The rings are gauges of 6 kW.
import type { ComponentChildren } from 'preact';
import { computeFlows, isActive } from '../../lib/flow';
import { kw } from '../../lib/format';
import { t, unit } from '../../lib/i18n';
import { useTweened } from '../../lib/motion';
import { colors, scene } from '../../lib/tokens';
import { Icon } from '../icons';
import { clampSoc, Label, socText, Water, Wire, type FlowProps } from './parts';

const R = 84, RING = 2 * Math.PI * R, MAX_W = 6000;      // the inverter's rated power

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
      {icon && <g transform={`translate(${x} ${y - 36}) scale(1.02)`} style={{ color: down ? colors.danger : active ? color : colors.inactive }}>{icon}</g>}
      <text x={x} y={y + 30} font-size={38} font-weight={650} text-anchor="middle" fill={active ? colors.text : colors.muted} data-testid={`value-${id}`}>{kw(shown)}</text>
      <Label x={x} y={y + 57} size={23} fill={id === 'battery' ? colors.text : colors.muted}>{unit('kW')}</Label>
      <Label x={x} y={y + R + 31} size={24} fill={down ? colors.danger : colors.text}>{label}</Label>
    </g>
  );
}

export function NodesFlow({ fields: f, outage }: FlowProps) {
  const w = computeFlows(f);
  const level = 611 - 1.54 * clampSoc(f.battery_soc);
  return (
    <svg viewBox="0 0 800 656">
      <defs><clipPath id="fl-nodes-battery"><circle cx={116} cy={534} r={77} /></clipPath></defs>
      <Wire id="pv" d="M200,98H340A24,24 0 0 1 364,122V236" watts={w.pv.active ? w.pv.watts : 0} color={colors.pv} />
      {outage ? (
        <g data-line="grid" data-direction="none">
          <path class="fl-idle" d="M516,98H460A24,24 0 0 0 436,122V236" />
          <path class="fl-cut" d="M600,98H568" /><path class="fl-cut fl-blink" d="M530,86l24,24M554,86l-24,24" />
        </g>
      ) : <Wire id="grid" d="M600,98H460A24,24 0 0 0 436,122V236" watts={w.grid.active ? w.grid.watts : 0} color={colors.grid} reversed={w.grid.reversed} />}
      <Wire id="gridLoad" d="M488,316H600" watts={w.gridLoad.active ? w.gridLoad.watts : 0} color={w.grid.active && !w.grid.reversed ? colors.grid : colors.load} />
      <Wire id="battery" d="M364,396V510A24,24 0 0 1 340,534H200" watts={w.battery.active ? w.battery.watts : 0} color={colors.battery} reversed={w.battery.reversed} />
      <Wire id="backup" d="M436,396V510A24,24 0 0 0 460,534H600" watts={w.backup.active ? w.backup.watts : 0} color={colors.load} />

      <Node id="pv" x={116} y={98} label={t('PV')} watts={f.pv_power} color={colors.pv} icon={<Icon.pv />} />
      <Node id="grid" x={684} y={98} label={outage ? t('No grid') : w.grid.reversed ? t('Grid, export') : t('Grid')} watts={f.grid_power} color={colors.grid} icon={<Icon.grid />} down={outage} />
      <Node id="gridLoad" x={684} y={316} label={t('Grid Load')} watts={f.house_load_power} color={colors.load} icon={<Icon.house />} />
      <Node id="backup" x={684} y={534} label={t('Backup Load')} watts={f.backup_load_power} color={colors.load} icon={<Icon.backup />} />
      <Node id="battery" x={116} y={534} watts={f.battery_power_signed} color={colors.battery}
            label={w.battery.active ? (w.battery.reversed ? t('Discharging') : t('Charging')) : t('Battery')}>
        <g clip-path="url(#fl-nodes-battery)">{f.battery_soc != null && <Water x0={32} x1={200} y={level} bottom={620} moving={w.battery.active} />}</g>
        <text x={116} y={514} font-size={37} font-weight={700} text-anchor="middle" fill={colors.text} stroke={scene.waterText} class="fl-over" data-testid="soc-badge">{socText(f.battery_soc)}</text>
      </Node>
      <circle cx={400} cy={316} r={88} fill={scene.core} stroke={colors.inverter} stroke-width={6} />
      <g transform="translate(400 318) scale(1.18)"><Icon.inverter /></g>
    </svg>
  );
}
