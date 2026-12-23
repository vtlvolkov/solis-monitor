// The live power-flow card (Overview and TV page): one of five drawings, chosen in Customize (lib/flowStyle.ts), and
// under all but the original one a sentence that says what is going on.
import { computeFlows } from '../lib/flow';
import { caption } from '../lib/flowScene';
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
  const known = Object.values(computeFlows(f)).some((x) => x.active) || f.battery_soc != null;
  const c = caption({ fields: f, outage: p.outage, now: p.now, fullIn: p.fullIn ?? null, hoursLeft: p.hoursLeft ?? null,
                      next: p.planned?.next, rate: p.cost?.now, currency: p.cost?.tariff.currency });
  const facts = c.facts.join(' · ');
  return (
    <figure class={`power-flow flow-${look}`} data-testid="power-flow" data-style={look}>
      <div role="img" aria-label={t('Power flow: grid {grid} {u}, battery {battery} {u}, backup load {backup} {u}', { grid: kw(f.grid_power), battery: kw(f.battery_power_signed), backup: kw(f.backup_load_power), u: unit('kW') })}>
        <Drawing {...p} />
      </div>
      {look !== 'classic' && (
        <figcaption>
          <strong>{known ? c.title : t('Waiting for readings.')}</strong>
          <span>{known && facts ? facts[0].toUpperCase() + facts.slice(1) : ' '}</span>
        </figcaption>
      )}
    </figure>
  );
}
