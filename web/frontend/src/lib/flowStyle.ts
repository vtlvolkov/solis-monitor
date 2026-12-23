// How the power-flow card is drawn: chosen in Customize, kept on the server with the layout
// (web/backend/app/layout.py has the same list, checked by flowScene.test.ts). The first one is the default.
import { tx } from './i18n';

export type FlowStyle = 'classic' | 'nodes' | 'house' | 'river' | 'dial';

export const FLOW_STYLES: { id: FlowStyle; title: string; desc: string }[] = [
  { id: 'classic', title: tx('Classic'), desc: tx('The original diagram, with arrows and moving dots.') },
  { id: 'nodes', title: tx('Diagram'), desc: tx('Lines thicken with power; each ring shows the share of 6 kW.') },
  { id: 'house', title: tx('House'), desc: tx('Your home in cross-section, with the sun, the battery and the power line.') },
  { id: 'river', title: tx('River'), desc: tx('Streams as wide as their share of the power, and the battery as a reservoir.') },
  { id: 'dial', title: tx('Day dial'), desc: tx('Today around the clock: PV, load, planned outages and the night rate.') },
];
export const DEFAULT_FLOW: FlowStyle = FLOW_STYLES[0].id;

export const normalizeFlow = (raw: unknown): FlowStyle => FLOW_STYLES.find((s) => s.id === raw)?.id ?? DEFAULT_FLOW;
