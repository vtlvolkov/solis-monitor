// The one set of colour tokens. main.tsx publishes them as CSS variables (--c-<name>)
// so the SVG diagram, CSS and uPlot charts all read the same values.
export const colors = {
  grid: '#5fd3ee',
  gridAlt: '#2f8fae',
  battery: '#25c28a',
  batteryAlt: '#9be8c6',
  load: '#b863e0',
  loadAlt: '#d8a6f0',
  pv: '#f4c430',
  inverter: '#e5a823',
  inactive: '#4b4e55',
  bg: '#141517',
  surface: '#1d1e21',
  surface2: '#26282c',
  border: '#33363b',
  text: '#f2f3f5',
  muted: '#9a9da5',
  ok: '#6fcf46',
  okBg: '#20361d',
  warn: '#f39c32',
  danger: '#ef5350',
  dangerBg: '#3d1c1c',
} as const;

/** The illustration behind the House drawing of the power flows: sky, building, ground. */
export const scene = {
  daySky: '#1d5272', dayHorizon: '#3c7f94', dayHill: '#2c6470', dayGrass: '#3f7b56',
  nightSky: '#0b1020', nightHorizon: '#1b2540', nightHill: '#141c31', nightGrass: '#2a4a3c',
  star: '#dfe6ff', skyText: '#dfe6ea',
  roof: '#3a3330', wall: '#24262b', room: '#2b2e34', object: '#3a3d44', outline: '#555861', core: '#17181b',
  panel: '#2d6fa8', panelEdge: '#8cc7ee', panelIdle: '#1f2c42', panelIdleEdge: '#3b4a63',
  lamp: '#ffd98a', pylon: '#aebfcc', pylonDown: '#8a4a4a',
  water: '#1b8f67', waterText: '#0d3a2a',
} as const;

export type ColorToken = keyof typeof colors;

export function applyColorTokens(root: HTMLElement = document.documentElement) {
  for (const [name, value] of Object.entries(colors)) {
    root.style.setProperty(`--c-${name.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase())}`, value);
  }
}
