// The live power-flow card (Overview and TV page): one of five drawings, chosen in Customize (lib/flowStyle.ts).
import type { FlowStyle } from '../lib/flowStyle';
import { kw } from '../lib/format';
import { t, unit } from '../lib/i18n';
import { ClassicFlow } from './flow/ClassicFlow';
import { DialFlow } from './flow/DialFlow';
import { HouseFlow } from './flow/HouseFlow';
import { NodesFlow } from './flow/NodesFlow';
import type { FlowProps } from './flow/parts';
import { RiverFlow } from './flow/RiverFlow';

const DRAWINGS = { classic: ClassicFlow, nodes: NodesFlow, house: HouseFlow, river: RiverFlow, dial: DialFlow } satisfies Record<FlowStyle, unknown>;

export function PowerFlow({ look, ...p }: FlowProps & { look: FlowStyle }) {
  const Drawing = DRAWINGS[look];
  const f = p.fields;
  return (
    <div class={`power-flow flow-${look}`} data-testid="power-flow" data-style={look} role="img"
         aria-label={t('Power flow: grid {grid} {u}, battery {battery} {u}, backup load {backup} {u}', { grid: kw(f.grid_power), battery: kw(f.battery_power_signed), backup: kw(f.backup_load_power), u: unit('kW') })}>
      <Drawing {...p} />
    </div>
  );
}
