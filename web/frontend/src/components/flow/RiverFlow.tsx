// "River": all the power now passes a gate in the middle; each stream is as wide as its share. The battery is a
// reservoir under it: charging falls in, discharging rises out.
import type { VNode } from 'preact';
import { computeFlows, isActive } from '../../lib/flow';
import { river, RUN_PERIOD, runSeconds, type Stream, type StreamId } from '../../lib/flowScene';
import { t } from '../../lib/i18n';
import { colors, scene } from '../../lib/tokens';
import { clampSoc, Kw, Label, socText, Water, type FlowProps } from './parts';

const H = 180, GX = 400, GY = 108;                             // the gate: height for all the power, position
const TANK = { x: 110, w: 580, top: 577, h: 194 };
const SIDE_Y: Partial<Record<StreamId, number>> = { pv: 146, grid: 356, backup: 116, gridLoad: 246, export: 384 };
const COLOR: Record<StreamId, string> = { pv: colors.pv, grid: colors.grid, battery: colors.battery, backup: colors.load, gridLoad: colors.loadAlt, export: colors.grid };

/** The stream's middle line moved `q` sideways, always drawn the way the energy goes. */
function course(s: Stream, side: 'left' | 'right', water: number): (q: number) => string {
  const y = GY + s.y, cy = SIDE_Y[s.id] ?? 0;
  if (s.id === 'battery' && side === 'left') {
    const r = Math.max(80, s.width / 2 + 22), x = GX - 8 - r;
    return (q) => `M${x + q},${water}V${y + r}A${r - q},${r - q} 0 0 1 ${x + r},${y + q}H${GX}`;
  }
  if (s.id === 'battery') {
    const r = s.width / 2 + 20, x = GX + 24 + r;
    return (q) => `M${GX},${y + q}H${GX + 24}A${r - q},${r - q} 0 0 1 ${x - q},${y + r}V${water}`;
  }
  return side === 'left' ? (q) => `M168,${cy + q}C290,${cy + q} 280,${y + q} ${GX},${y + q}` : (q) => `M${GX},${y + q}C520,${y + q} 510,${cy + q} 632,${cy + q}`;
}

function Ribbon({ s, side, water }: { s: Stream; side: 'left' | 'right'; water: number }) {
  const at = course(s, side, water), id = `fl-river-${side}-${s.id}`;
  const lanes = Math.max(1, Math.round(s.width / 15));
  const [from, to] = side === 'left' ? [COLOR[s.id], colors.inverter] : [colors.inverter, COLOR[s.id]];
  const start = s.id === 'battery' ? GX - 60 - s.width : 168;
  const down = s.id === 'battery' && side === 'right';         // the colour changes along the fall
  return (
    <g data-line={s.id === 'export' ? 'grid' : s.id} data-direction={side === 'left' ? 'in' : 'out'}>
      <linearGradient id={id} gradientUnits="userSpaceOnUse" x1={side === 'left' ? start : GX} x2={down ? GX : side === 'left' ? GX : 632} y1={down ? GY + s.y : 0} y2={down ? water : 0}>
        <stop offset="0" stop-color={from} /><stop offset="1" stop-color={to} />
      </linearGradient>
      <path d={at(0)} fill="none" stroke={`url(#${id})`} stroke-width={s.width} opacity={0.82} />
      {Array.from({ length: lanes }, (_, i) => {
        const dash = i % 2 ? 12 : 5;
        return <path key={i} d={at(((i + 0.5) * s.width) / lanes - s.width / 2)} class="fl-run" stroke-width={Math.min(4, s.width / 2)} stroke-opacity={0.3 + ((i * 37) % 5) * 0.1}
                     stroke-dasharray={`${dash} ${RUN_PERIOD - dash}`}
                     style={{ animationDuration: `${(runSeconds(s.watts) * (1 + ((i * 53) % 7) * 0.06)).toFixed(2)}s`, animationDelay: `${-(i * 0.37).toFixed(2)}s` }} />;
      })}
    </g>
  );
}

/** A stream's name and power at its outer end; dim when nothing flows. */
function Bank({ id, side, label, watts, width, down }: { id: StreamId; side: 'left' | 'right'; label: string; watts: number | null | undefined; width: number; down?: boolean }) {
  const y = SIDE_Y[id]!, on = width > 0, h = Math.max(32, width + 8);
  const x = side === 'left' ? 146 : 654, anchor = side === 'left' ? 'end' : 'start';
  return (
    <g>
      <rect x={side === 'left' ? 160 : 630} y={y - h / 2} width={10} height={h} rx={5} fill={down ? colors.danger : on ? COLOR[id] : colors.inactive} />
      <Label x={x} y={y - 14} anchor={anchor} weight={600} fill={down ? colors.danger : on ? colors.text : colors.muted}>{label}</Label>
      <Kw id={id === 'export' ? 'grid' : id} x={x} y={y + 21} watts={watts} anchor={anchor} fill={on ? colors.text : colors.muted} />
    </g>
  );
}

const Dry = ({ d }: { d: string }): VNode => <path class="fl-dry" d={d} />;

export function RiverFlow({ fields: f, outage, floor }: FlowProps) {
  const r = river(f, H), w = computeFlows(f);
  const width = (side: 'left' | 'right', id: StreamId) => r[side].find((s) => s.id === id)?.width ?? 0;
  const bottom = TANK.top + TANK.h, room = TANK.h - 6;
  const level = bottom - (room * clampSoc(f.battery_soc)) / 100, line = bottom - (room * clampSoc(floor)) / 100;
  const exporting = w.grid.reversed, water = level + 16;
  return (
    <svg viewBox="-20 16 840 771">
      <defs><clipPath id="fl-tank"><path d={`M${TANK.x + 3},${TANK.top - 12}V${bottom - 22}a19,19 0 0 0 19,19H${TANK.x + TANK.w - 22}a19,19 0 0 0 19,-19V${TANK.top - 12}Z`} /></clipPath></defs>
      {!width('left', 'pv') && <Dry d={`M168,146C290,146 280,146 ${GX - 10},146`} />}
      {!exporting && !width('left', 'grid') && <Dry d={`M168,356C290,356 280,268 ${GX - 10},268`} />}
      {!width('right', 'gridLoad') && <Dry d={`M${GX + 10},246H632`} />}
      {!width('right', 'backup') && <Dry d={`M${GX + 10},150C520,150 510,116 632,116`} />}
      {r.left.map((s) => <Ribbon key={s.id} s={s} side="left" water={water} />)}
      {r.right.map((s) => <Ribbon key={s.id} s={s} side="right" water={water} />)}
      <rect x={GX - 9} y={GY - 10} width={18} height={H + 20} rx={9} fill={colors.inverter} />
      <Label x={GX} y={GY - 56} size={20}>{t('Power now')}</Label>
      <Kw id="total" x={GX} y={GY - 24} watts={r.total} size={30} />

      <Bank id="pv" side="left" label={t('PV')} watts={f.pv_power} width={width('left', 'pv')} />
      {!exporting && <Bank id="grid" side="left" label={outage ? t('No grid') : t('Grid')} watts={f.grid_power} width={width('left', 'grid')} down={outage} />}
      <Bank id="backup" side="right" label={t('Backup Load')} watts={f.backup_load_power} width={width('right', 'backup')} />
      <Bank id="gridLoad" side="right" label={t('Grid Load')} watts={f.house_load_power} width={width('right', 'gridLoad')} />
      {exporting && <Bank id="export" side="right" label={t('Export')} watts={f.grid_power} width={width('right', 'export')} />}

      <g clip-path="url(#fl-tank)">{f.battery_soc != null && <Water x0={TANK.x} x1={TANK.x + TANK.w} y={level} bottom={bottom} moving={w.battery.active} />}</g>
      <path d={`M${TANK.x},${TANK.top - 4}V${bottom - 22}a22,22 0 0 0 22,22H${TANK.x + TANK.w - 22}a22,22 0 0 0 22,-22V${TANK.top - 4}`} fill="none" stroke={colors.batteryAlt} stroke-width={4} stroke-linecap="round" />
      {floor != null && <><path class="fl-floor" d={`M${TANK.x + 6},${line}H${TANK.x + TANK.w - 6}`} />
        <text x={TANK.x + TANK.w - 14} y={line - 7} font-size={18} text-anchor="end" fill={colors.text} stroke={scene.waterText} class="fl-over">{t('reserve {n}%', { n: Math.round(floor) })}</text></>}
      <g stroke={scene.waterText} class="fl-over">
        <text x={TANK.x + 26} y={TANK.top + 124} font-size={70} font-weight={700} fill={colors.text} data-testid="soc-badge">{socText(f.battery_soc)}</text>
        {isActive(f.battery_power_signed)
          ? <><Kw id="battery" x={TANK.x + 218} y={TANK.top + 95} watts={f.battery_power_signed} size={34} anchor="start" unitFill={colors.text} sign={w.battery.reversed ? '−' : '+'} />
              <Label x={TANK.x + 218} y={TANK.top + 125} size={23} anchor="start" fill={colors.text}>{w.battery.reversed ? t('Discharging') : t('Charging')}</Label></>
          : <Label x={TANK.x + 218} y={TANK.top + 118} size={24} anchor="start" fill={colors.text}>{t('Battery')}</Label>}
      </g>
    </svg>
  );
}
