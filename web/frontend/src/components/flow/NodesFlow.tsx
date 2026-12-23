// "Diagram": the inverter in the middle and five circles, as in the Solis app. The rings are gauges of 6 kW.
import type { ComponentChildren } from 'preact';
import { computeFlows, isActive } from '../../lib/flow';
import { kw } from '../../lib/format';
import { t, unit } from '../../lib/i18n';
import { useTweened } from '../../lib/motion';
import { colors, scene } from '../../lib/tokens';
import { Icon } from '../icons';
import { clampSoc, Label, socText, Water, Wire, type FlowProps } from './parts';

const R = 78, RING = 2 * Math.PI * R, MAX_W = 6000;      // the inverter's rated power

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
      {icon && <g transform={`translate(${x} ${y - 34}) scale(0.95)`} style={{ color: down ? colors.danger : active ? color : colors.inactive }}>{icon}</g>}
      <text x={x} y={y + 28} font-size={35} font-weight={650} text-anchor="middle" fill={active ? colors.text : colors.muted} data-testid={`value-${id}`}>{kw(shown)}</text>
      <Label x={x} y={y + 53} fill={id === 'battery' ? colors.text : colors.muted}>{unit('kW')}</Label>
      <Label x={x} y={y + R + 31} size={24} fill={down ? colors.danger : colors.text}>{label}</Label>
    </g>
  );
}

export function NodesFlow({ fields: f, outage }: FlowProps) {
  const w = computeFlows(f);
  const level = 571 - 1.42 * clampSoc(f.battery_soc);
  return (
    <svg viewBox="0 8 800 610">
      <defs><clipPath id="fl-nodes-battery"><circle cx={130} cy={500} r={71} /></clipPath></defs>
      <Wire id="pv" d="M208,100H340A24,24 0 0 1 364,124V226" watts={w.pv.active ? w.pv.watts : 0} color={colors.pv} />
      {outage ? (
        <g data-line="grid" data-direction="none">
          <path class="fl-idle" d="M512,100H460A24,24 0 0 0 436,124V226" />
          <path class="fl-cut" d="M592,100H562" /><path class="fl-cut fl-blink" d="M525,88l24,24M549,88l-24,24" />
        </g>
      ) : <Wire id="grid" d="M592,100H460A24,24 0 0 0 436,124V226" watts={w.grid.active ? w.grid.watts : 0} color={colors.grid} reversed={w.grid.reversed} />}
      <Wire id="gridLoad" d="M482,300H592" watts={w.gridLoad.active ? w.gridLoad.watts : 0} color={w.grid.active && !w.grid.reversed ? colors.grid : colors.load} />
      <Wire id="battery" d="M364,374V476A24,24 0 0 1 340,500H208" watts={w.battery.active ? w.battery.watts : 0} color={colors.battery} reversed={w.battery.reversed} />
      <Wire id="backup" d="M436,374V476A24,24 0 0 0 460,500H592" watts={w.backup.active ? w.backup.watts : 0} color={colors.load} />

      <Node id="pv" x={130} y={100} label={t('PV')} watts={f.pv_power} color={colors.pv} icon={<Icon.pv />} />
      <Node id="grid" x={670} y={100} label={outage ? t('No grid') : w.grid.reversed ? t('Grid, export') : t('Grid')} watts={f.grid_power} color={colors.grid} icon={<Icon.grid />} down={outage} />
      <Node id="gridLoad" x={670} y={300} label={t('Grid Load')} watts={f.house_load_power} color={colors.load} icon={<Icon.house />} />
      <Node id="backup" x={670} y={500} label={t('Backup Load')} watts={f.backup_load_power} color={colors.load} icon={<Icon.backup />} />
      <Node id="battery" x={130} y={500} watts={f.battery_power_signed} color={colors.battery}
            label={w.battery.active ? (w.battery.reversed ? t('Discharging') : t('Charging')) : t('Battery')}>
        <g clip-path="url(#fl-nodes-battery)">{f.battery_soc != null && <Water x0={52} x1={208} y={level} bottom={580} moving={w.battery.active} />}</g>
        <text x={130} y={482} font-size={34} font-weight={700} text-anchor="middle" fill={colors.text} stroke={scene.waterText} class="fl-over" data-testid="soc-badge">{socText(f.battery_soc)}</text>
      </Node>
      <circle cx={400} cy={300} r={82} fill={scene.core} stroke={colors.inverter} stroke-width={6} />
      <g transform="translate(400 302) scale(1.1)"><Icon.inverter /></g>
    </svg>
  );
}
