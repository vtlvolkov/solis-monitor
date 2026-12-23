// "House": the home in cross-section. The sun or the moon stands where the clock says, the battery cabinet fills to
// the state of charge, and in an outage the line to the pylon is cut.
import { computeFlows, isActive } from '../../lib/flow';
import { acLink, sky } from '../../lib/flowScene';
import { t } from '../../lib/i18n';
import { colors, scene } from '../../lib/tokens';
import { Icon } from '../icons';
import { clampSoc, Kw, Label, socText, Water, Wire, type FlowProps } from './parts';

const STARS = Array.from({ length: 46 }, (_, i) => ({ x: (i * 173.3) % 800, y: (i * 67.7) % 300, r: 1 + (i % 3) * 0.5, o: 0.25 + (i % 4) * 0.17 }));
/** A point of the roof slope, u and v from 0 to 1 (the slope is a trapezoid seen from the front). */
const roof = (u: number, v: number) => { const l = 172 - v * 60, r = 538 + v * 60; return `${(l + (r - l) * u).toFixed(1)},${(245 + v * 118).toFixed(1)}`; };
const PANELS = [0, 1].flatMap((row) => Array.from({ length: 6 }, (_, i) => {
  const a = 0.03 + i * 0.158, b = a + 0.148, c = row * 0.5 + 0.02, d = c + 0.45;
  return `${roof(a, c)} ${roof(b, c)} ${roof(b, d)} ${roof(a, d)}`;
}));

function Sky({ day, along, pv }: { day: boolean; along: number; pv: boolean }) {
  const x = 270 + along * 460, y = 190 - 125 * Math.sin(Math.PI * along);
  return (
    <>
      <rect width={800} height={692} fill="url(#fl-sky)" />
      {!day && STARS.map((s, i) => <circle key={i} cx={s.x} cy={s.y} r={s.r} fill={scene.star} opacity={s.o} />)}
      <path d="M0,690V590Q110,530 230,580T470,560T800,590V690Z" fill={day ? scene.dayHill : scene.nightHill} />
      {day ? <><circle class="fl-pulse" cx={x} cy={y} r={92} fill="url(#fl-sun)" /><circle cx={x} cy={y} r={31} fill={colors.pv} /></>
        : <path d={`M${x + 8},${y - 26}a27,27 0 1 0 18,40a22,22 0 0 1 -18,-40Z`} fill={scene.star} />}
      {pv && [255, 335, 415, 495].map((to) => (
        <path key={to} class="fl-run fl-ray" d={`M${x + (to - x) * 0.36},${y + (240 - y) * 0.36}L${to},240`} />
      ))}
    </>
  );
}

export function HouseFlow({ fields: f, now, outage, floor }: FlowProps) {
  const w = computeFlows(f), link = acLink(f);
  const { day, along } = sky(new Date(now), w.pv.active);
  const backup = isActive(f.backup_load_power), load = w.gridLoad.active;
  const level = 664 - 1.94 * clampSoc(f.battery_soc);
  return (
    <svg viewBox="0 0 800 734">
      <defs>
        <linearGradient id="fl-sky" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stop-color={day ? scene.daySky : scene.nightSky} /><stop offset="1" stop-color={day ? scene.dayHorizon : scene.nightHorizon} />
        </linearGradient>
        <radialGradient id="fl-sun"><stop offset="0" stop-color={colors.pv} stop-opacity={0.55} /><stop offset="1" stop-color={colors.pv} stop-opacity={0} /></radialGradient>
        <radialGradient id="fl-lamp" cx="0.5" cy="0" r="1">
          <stop offset="0" stop-color={scene.lamp} stop-opacity={0.6 * Math.min(1, 0.25 + (f.backup_load_power ?? 0) / 1000)} /><stop offset="1" stop-color={scene.lamp} stop-opacity={0} />
        </radialGradient>
        <clipPath id="fl-house-battery"><rect x={148} y={470} width={104} height={194} rx={9} /></clipPath>
      </defs>
      {/* the scene is laid out on 800 × 692 and drawn 6 % larger, growing from the right */}
      <g transform="translate(-48 0) scale(1.06)">
        <Sky day={day} along={along} pv={w.pv.active} />

        <path d="M84,380L160,232H550L626,380Z" fill={scene.roof} />
        {PANELS.map((p) => <polygon key={p} points={p} fill={w.pv.active ? scene.panel : scene.panelIdle} stroke={w.pv.active ? scene.panelEdge : scene.panelIdleEdge} stroke-width={2} />)}
        <rect x={112} y={378} width={486} height={314} fill={scene.wall} />
        <g fill={scene.room}>
          <rect x={120} y={386} width={162} height={300} /><rect x={290} y={386} width={118} height={300} />
          <rect x={416} y={386} width={174} height={142} /><rect x={416} y={544} width={174} height={142} />
        </g>
        {backup && <rect x={416} y={386} width={174} height={142} fill="url(#fl-lamp)" />}
        <path d="M503,386v14" stroke={colors.muted} stroke-width={3} /><path d="M487,415a16,16 0 0 1 32,0Z" fill={backup ? scene.lamp : scene.outline} />
        <rect x={428} y={600} width={48} height={54} rx={5} fill={scene.object} stroke={load ? colors.load : scene.outline} stroke-width={2.5} />
        <circle class={load ? 'fl-spin' : ''} cx={452} cy={629} r={15} fill={scene.core} stroke={load ? colors.loadAlt : scene.outline} stroke-width={4} stroke-dasharray="58 30" />

        <Wire id="pv" d="M349,366V446" watts={w.pv.active ? w.pv.watts : 0} color={colors.pv} />
        <Wire id="backup" d="M384,478H432Q444,478 444,466V421Q444,409 456,409H484" watts={w.backup.active ? w.backup.watts : 0} color={colors.load} />
        <Wire id="battery" d="M326,558V598Q326,610 314,610H266" watts={w.battery.active ? w.battery.watts : 0} color={colors.battery} reversed={w.battery.reversed} />
        {/* the line to the street: pylon, then the branch to the grid-side loads, then the inverter */}
        {outage ? (
          <g data-line="grid" data-direction="none">
            <path class="fl-idle" d="M626,522Q608,532 590,536H540" /><path class="fl-cut" d="M704,467Q684,490 662,506" /><path class="fl-cut fl-blink" d="M650,508l-9,10h9l-9,12" />
          </g>
        ) : <Wire id="grid" d="M704,470Q650,524 590,536H540" watts={w.grid.active ? w.grid.watts : 0} color={colors.grid} reversed={w.grid.reversed} />}
        <Wire id="link" d="M540,536H376Q364,536 364,546" watts={link} color={link < 0 ? (w.grid.reversed ? colors.grid : colors.load) : colors.grid} reversed={link < 0} />
        <Wire id="gridLoad" d="M540,536V558Q540,570 528,570H464Q452,570 452,582V598" watts={load ? w.gridLoad.watts : 0} color={colors.load} />

        <rect x={142} y={464} width={116} height={206} rx={13} fill={scene.core} stroke={colors.battery} stroke-width={4} /><rect x={180} y={454} width={40} height={10} rx={3} fill={colors.battery} />
        <g clip-path="url(#fl-house-battery)">{f.battery_soc != null && <Water x0={148} x1={252} y={level} bottom={670} moving={w.battery.active} />}</g>
        {floor != null && <path class="fl-floor" d={`M148,${664 - 1.94 * clampSoc(floor)}H252`} />}
        <text x={200} y={580} font-size={40} font-weight={700} text-anchor="middle" fill={colors.text} stroke={scene.waterText} class="fl-over" data-testid="soc-badge">{socText(f.battery_soc)}</text>
        <Kw id="battery" x={201} y={416} watts={f.battery_power_signed} size={32} />
        <Label x={201} y={442} size={21} fill={colors.batteryAlt}>{w.battery.active ? (w.battery.reversed ? t('Discharging') : t('Charging')) : t('Battery')}</Label>

        <rect x={314} y={446} width={70} height={112} rx={8} fill={scene.core} stroke={colors.inverter} stroke-width={4} />
        <g transform="translate(349 503) scale(0.7)"><Icon.inverter /></g>

        <Kw id="backup" x={518} y={466} watts={f.backup_load_power} size={32} />
        <Label x={518} y={497} fill={scene.skyText}>{t('Backup Load')}</Label>
        <Kw id="gridLoad" x={536} y={638} watts={f.house_load_power} size={30} />
        <Label x={503} y={677} fill={scene.skyText}>{t('Grid Load')}</Label>

        <g transform="translate(704 583) scale(4.3)" fill="none" stroke={outage ? scene.pylonDown : scene.pylon} stroke-width={1.1} stroke-linecap="round" stroke-linejoin="round">
          <path d="M0,-26L-12,24M0,-26L12,24M-18,-14H18M-14,-2H14M-18,-14v4M18,-14v4M-10,14L6,-2M10,14L-6,-2M-12,24L10,14M12,24L-10,14M-6,-14L6,-2M6,-14L-6,-2" />
        </g>
        {outage ? (
          <><rect x={616} y={336} width={176} height={40} rx={20} fill={colors.dangerBg} /><Label x={704} y={364} fill={colors.danger} weight={700}>{t('No grid')}</Label></>
        ) : (
          <><Label x={704} y={352} fill={scene.skyText}>{w.grid.reversed ? t('Grid, export') : t('Grid')}</Label><Kw id="grid" x={704} y={388} watts={f.grid_power} unitFill={scene.skyText} /></>
        )}
        <path d="M0,689H800" stroke={day ? scene.dayGrass : scene.nightGrass} stroke-width={6} />
      </g>
      <Label x={36} y={58} size={26} anchor="start" fill={scene.skyText}>{t('PV')}</Label>
      <Kw id="pv" x={36} y={104} watts={f.pv_power} size={44} anchor="start" unitFill={scene.skyText} />
    </svg>
  );
}
