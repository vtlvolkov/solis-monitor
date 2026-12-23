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
const roof = (u: number, v: number) => { const l = 172 - v * 60, r = 538 + v * 60; return `${(l + (r - l) * u).toFixed(1)},${(226 + v * 100).toFixed(1)}`; };
const PANELS = [0, 1].flatMap((row) => Array.from({ length: 6 }, (_, i) => {
  const a = 0.03 + i * 0.158, b = a + 0.148, c = row * 0.5 + 0.02, d = c + 0.45;
  return `${roof(a, c)} ${roof(b, c)} ${roof(b, d)} ${roof(a, d)}`;
}));

function Sky({ day, along, pv }: { day: boolean; along: number; pv: boolean }) {
  const x = 270 + along * 460, y = 175 - 115 * Math.sin(Math.PI * along);
  return (
    <>
      <rect y={-10} width={800} height={602} fill="url(#fl-sky)" />
      {!day && STARS.map((s, i) => <circle key={i} cx={s.x} cy={s.y} r={s.r} fill={scene.star} opacity={s.o} />)}
      <path d="M0,592V500Q110,440 230,490T470,470T800,500V592Z" fill={day ? scene.dayHill : scene.nightHill} />
      {day ? <><circle class="fl-pulse" cx={x} cy={y} r={92} fill="url(#fl-sun)" /><circle cx={x} cy={y} r={31} fill={colors.pv} /></>
        : <path d={`M${x + 8},${y - 26}a27,27 0 1 0 18,40a22,22 0 0 1 -18,-40Z`} fill={scene.star} />}
      {pv && [255, 335, 415, 495].map((to) => (
        <path key={to} class="fl-run fl-ray" d={`M${x + (to - x) * 0.36},${y + (222 - y) * 0.36}L${to},222`} />
      ))}
    </>
  );
}

export function HouseFlow({ fields: f, now, outage, floor }: FlowProps) {
  const w = computeFlows(f), link = acLink(f);
  const { day, along } = sky(new Date(now), w.pv.active);
  const backup = isActive(f.backup_load_power), load = w.gridLoad.active;
  const level = 566 - 1.42 * clampSoc(f.battery_soc);
  return (
    <svg viewBox="0 0 800 637">
      <defs>
        <linearGradient id="fl-sky" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stop-color={day ? scene.daySky : scene.nightSky} /><stop offset="1" stop-color={day ? scene.dayHorizon : scene.nightHorizon} />
        </linearGradient>
        <radialGradient id="fl-sun"><stop offset="0" stop-color={colors.pv} stop-opacity={0.55} /><stop offset="1" stop-color={colors.pv} stop-opacity={0} /></radialGradient>
        <radialGradient id="fl-lamp" cx="0.5" cy="0" r="1">
          <stop offset="0" stop-color={scene.lamp} stop-opacity={0.6 * Math.min(1, 0.25 + (f.backup_load_power ?? 0) / 1000)} /><stop offset="1" stop-color={scene.lamp} stop-opacity={0} />
        </radialGradient>
        <clipPath id="fl-house-battery"><rect x={152} y={424} width={96} height={142} rx={9} /></clipPath>
      </defs>
      {/* the scene is laid out on 800 × 594 and drawn 6 % larger, growing from the bottom right */}
      <g transform="translate(-48 7.4) scale(1.06)">
        <Sky day={day} along={along} pv={w.pv.active} />

        <path d="M84,342L160,214H550L626,342Z" fill={scene.roof} />
        {PANELS.map((p) => <polygon key={p} points={p} fill={w.pv.active ? scene.panel : scene.panelIdle} stroke={w.pv.active ? scene.panelEdge : scene.panelIdleEdge} stroke-width={2} />)}
        <rect x={112} y={340} width={486} height={254} fill={scene.wall} />
        <g fill={scene.room}>
          <rect x={120} y={348} width={162} height={240} /><rect x={290} y={348} width={118} height={240} />
          <rect x={416} y={348} width={174} height={112} /><rect x={416} y={476} width={174} height={112} />
        </g>
        {backup && <rect x={416} y={348} width={174} height={112} fill="url(#fl-lamp)" />}
        <path d="M503,348v10" stroke={colors.muted} stroke-width={3} /><path d="M489,370a14,14 0 0 1 28,0Z" fill={backup ? scene.lamp : scene.outline} />
        <rect x={428} y={512} width={44} height={48} rx={5} fill={scene.object} stroke={load ? colors.load : scene.outline} stroke-width={2.5} />
        <circle class={load ? 'fl-spin' : ''} cx={450} cy={538} r={14} fill={scene.core} stroke={load ? colors.loadAlt : scene.outline} stroke-width={4} stroke-dasharray="58 30" />

        <Wire id="pv" d="M349,328V398" watts={w.pv.active ? w.pv.watts : 0} color={colors.pv} />
        <Wire id="backup" d="M383,418H432Q444,418 444,406V376Q444,364 456,364H486" watts={w.backup.active ? w.backup.watts : 0} color={colors.load} />
        <Wire id="battery" d="M326,492V518Q326,530 314,530H262" watts={w.battery.active ? w.battery.watts : 0} color={colors.battery} reversed={w.battery.reversed} />
        {/* the line to the street: pylon, then the branch to the grid-side loads, then the inverter */}
        {outage ? (
          <g data-line="grid" data-direction="none">
            <path class="fl-idle" d="M626,454Q608,464 590,468H540" /><path class="fl-cut" d="M704,388Q684,412 662,430" /><path class="fl-cut fl-blink" d="M650,432l-9,10h9l-9,12" />
          </g>
        ) : <Wire id="grid" d="M704,391Q650,452 590,468H540" watts={w.grid.active ? w.grid.watts : 0} color={colors.grid} reversed={w.grid.reversed} />}
        <Wire id="link" d="M540,468H376Q364,468 364,478" watts={link} color={link < 0 ? (w.grid.reversed ? colors.grid : colors.load) : colors.grid} reversed={link < 0} />
        <Wire id="gridLoad" d="M540,468V480Q540,492 528,492H462Q450,492 450,504V510" watts={load ? w.gridLoad.watts : 0} color={colors.load} />

        <rect x={146} y={418} width={108} height={154} rx={13} fill={scene.core} stroke={colors.battery} stroke-width={4} /><rect x={180} y={408} width={40} height={10} rx={3} fill={colors.battery} />
        <g clip-path="url(#fl-house-battery)">{f.battery_soc != null && <Water x0={152} x1={248} y={level} bottom={570} moving={w.battery.active} />}</g>
        {floor != null && <path class="fl-floor" d={`M152,${566 - 1.42 * clampSoc(floor)}H248`} />}
        <text x={200} y={506} font-size={36} font-weight={700} text-anchor="middle" fill={colors.text} stroke={scene.waterText} class="fl-over" data-testid="soc-badge">{socText(f.battery_soc)}</text>
        <Kw id="battery" x={201} y={377} watts={f.battery_power_signed} size={30} />
        <Label x={201} y={400} size={20} fill={colors.batteryAlt}>{w.battery.active ? (w.battery.reversed ? t('Discharging') : t('Charging')) : t('Battery')}</Label>

        <rect x={316} y={398} width={66} height={94} rx={8} fill={scene.core} stroke={colors.inverter} stroke-width={4} />
        <g transform="translate(349 447) scale(0.62)"><Icon.inverter /></g>

        <Kw id="backup" x={518} y={416} watts={f.backup_load_power} size={30} />
        <Label x={518} y={443} fill={scene.skyText}>{t('Backup Load')}</Label>
        <Kw id="gridLoad" x={532} y={540} watts={f.house_load_power} size={30} />
        <Label x={503} y={580} fill={scene.skyText}>{t('Grid Load')}</Label>

        <g transform="translate(704 492) scale(3.9)" fill="none" stroke={outage ? scene.pylonDown : scene.pylon} stroke-width={1.1} stroke-linecap="round" stroke-linejoin="round">
          <path d="M0,-26L-12,24M0,-26L12,24M-18,-14H18M-14,-2H14M-18,-14v4M18,-14v4M-10,14L6,-2M10,14L-6,-2M-12,24L10,14M12,24L-10,14M-6,-14L6,-2M6,-14L-6,-2" />
        </g>
        {outage ? (
          <><rect x={616} y={292} width={176} height={40} rx={20} fill={colors.dangerBg} /><Label x={704} y={320} fill={colors.danger} weight={700}>{t('No grid')}</Label></>
        ) : (
          <><Label x={704} y={302} fill={scene.skyText}>{w.grid.reversed ? t('Grid, export') : t('Grid')}</Label><Kw id="grid" x={704} y={336} watts={f.grid_power} unitFill={scene.skyText} /></>
        )}
        <path d="M0,591H800" stroke={day ? scene.dayGrass : scene.nightGrass} stroke-width={6} />
      </g>
      <Label x={36} y={56} size={25} anchor="start" fill={scene.skyText}>{t('PV')}</Label>
      <Kw id="pv" x={36} y={100} watts={f.pv_power} size={42} anchor="start" unitFill={scene.skyText} />
    </svg>
  );
}
