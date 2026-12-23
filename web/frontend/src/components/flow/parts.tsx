// The pieces the power-flow drawings share: a line with energy running along it, a power value, water, text.
import type { ComponentChildren } from 'preact';
import type { CostPayload } from '../OverviewCards';
import type { Fields } from '../../lib/api';
import { isActive } from '../../lib/flow';
import { lineWidth, RUN_PERIOD, runSeconds } from '../../lib/flowScene';
import type { ForecastPayload } from '../../lib/forecast';
import { kw } from '../../lib/format';
import { unit } from '../../lib/i18n';
import { useTweened } from '../../lib/motion';
import type { OutagePayload } from '../../lib/outages';
import { colors, scene } from '../../lib/tokens';

/** What a drawing is made from. Everything but the readings may be missing: the drawing then leaves it out. */
export interface FlowProps {
  fields: Fields;
  now: number;                                  // epoch ms
  outage: boolean;
  floor?: number | null;                        // SOC where the battery stops feeding the backup output
  fullIn?: number | null;
  hoursLeft?: number | null;
  planned?: OutagePayload | null;
  cost?: CostPayload | null;
  solar?: ForecastPayload | null;
}

/** A line: thicker and faster with more power, marks moving the way the energy goes (against the path if `reversed`). */
export function Wire({ id, d, watts, color, reversed = false }: { id: string; d: string; watts: number | null | undefined; color: string; reversed?: boolean }) {
  if (!isActive(watts)) {
    return <path d={d} class="fl-idle" data-line={id} data-direction="none" />;
  }
  const w = lineWidth(watts!);
  const run = { animationDuration: `${runSeconds(watts!).toFixed(2)}s`, animationDirection: reversed ? 'reverse' : 'normal' };
  return (
    <g class="fl-wire" data-line={id} data-direction={reversed ? 'reverse' : 'forward'}>
      <path d={d} stroke={color} stroke-width={w + 12} stroke-opacity={0.18} />
      <path d={d} stroke={color} stroke-width={w} />
      <path d={d} class="fl-run" stroke-width={w * 0.62} stroke-opacity={0.35} stroke-dasharray={`20 ${RUN_PERIOD - 20}`} style={run} />
      <path d={d} class="fl-run fl-head" stroke-width={w * 0.72} stroke-dasharray={`0.1 ${RUN_PERIOD - 0.1}`} style={run} />
    </g>
  );
}

type Anchor = 'start' | 'middle' | 'end';

/** "2.17 kW", counting up or down to a new value. Without a sign: the drawing says which way it goes. */
export function Kw({ id, x, y, watts, size = 32, anchor = 'middle', fill = colors.text, unitFill = colors.muted, sign = '', children }: {
  id: string; x: number; y: number; watts: number | null | undefined; size?: number; anchor?: Anchor; fill?: string; unitFill?: string; sign?: string; children?: ComponentChildren;
}) {
  const abs = watts == null ? null : Math.abs(watts);
  const shown = useTweened(abs);
  return (
    <text x={x} y={y} font-size={size} font-weight={650} text-anchor={anchor} fill={fill} data-target-kw={kw(abs)} data-testid={`value-${id}`}>
      {sign}{kw(shown)}<tspan dx={6} font-size={size * 0.64} font-weight={500} fill={unitFill}>{unit('kW')}{children}</tspan>
    </text>
  );
}

export function Label({ x, y, size = 22, anchor = 'middle', fill = colors.muted, weight = 500, children }: {
  x: number; y: number; size?: number; anchor?: Anchor; fill?: string; weight?: number; children: ComponentChildren;
}) {
  return <text x={x} y={y} font-size={size} text-anchor={anchor} fill={fill} font-weight={weight}>{children}</text>;
}

const surface = (x0: number, x1: number, y: number, bottom: number, amp: number) => {
  const n = Math.ceil((x1 - x0) / 80) + 2;      // one wave wider on each side, so it can drift by a wave
  return `M${x0 - 80},${y}${` q20,${-amp} 40,0 t40,0`.repeat(n)} V${bottom} H${x0 - 80} Z`;
};

/** The battery's charge as water up to `y`; the waves are higher while energy moves. Clip it to the vessel. */
export function Water({ x0, x1, y, bottom, moving }: { x0: number; x1: number; y: number; bottom: number; moving: boolean }) {
  const amp = moving ? 9 : 3;
  return (
    <>
      <path class="fl-drift" d={surface(x0, x1, y, bottom, amp)} fill={colors.battery} opacity={0.4} />
      <path class="fl-drift fl-back" d={surface(x0, x1, y + 5, bottom, amp - 2)} fill={scene.water} opacity={0.95} />
    </>
  );
}

export const clampSoc = (soc: number | null | undefined): number => Math.min(100, Math.max(0, soc ?? 0));
export const socText = (soc: number | null | undefined): string => (soc == null ? '--' : `${Math.round(soc)}%`);
