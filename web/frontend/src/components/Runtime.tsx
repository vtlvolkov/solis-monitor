import type { Fields, HistoryPayload } from '../lib/api';
import type { DeviceInfo } from '../lib/devices';
import { power } from '../lib/format';
import { t } from '../lib/i18n';
import type { LiveState } from '../lib/live';
import { usePoll } from '../lib/poll';
import { batteryDraw, chargeRate, formatHours, fullChargeHours, gridLost, recentDraw, recentLoad, recentUrl, runtimeHours, runtimeLoad } from '../lib/runtime';

export interface RuntimeLoad { w: number | null; avg: boolean; battery: boolean }

/** The load for the runtime estimate: the average of the last 15 minutes, refreshed every minute, or the live value until
 * it is known. In a power cut it is what the battery supplies (`battery`), otherwise the house load. */
export function useRuntimeLoad(f: Fields | null | undefined): RuntimeLoad {
  const lost = gridLost(f);
  const field = lost ? 'battery_power_signed' : 'total_load_power';
  const hist = usePoll<HistoryPayload>(recentUrl(field), 60_000).data;
  const w = hist ? (lost ? recentDraw : recentLoad)(hist.t, hist.series[field] ?? [], Date.now() / 1000) : null;
  return w != null ? { w, avg: true, battery: lost } : { w: runtimeLoad(f), avg: false, battery: batteryDraw(f) != null };
}

/** Hours until the battery reaches its max charge SOC, at the recent charging power; null unless it is charging. */
export function useFullCharge(f: Fields | null | undefined, info: DeviceInfo | null): number | null {
  const charging = (f?.battery_power_signed ?? 0) >= 20;
  const hist = usePoll<HistoryPayload>(charging ? recentUrl('battery_power_signed') : null, 60_000).data;
  if (!charging || !hist) return null;
  const rate = chargeRate(hist.t, hist.series.battery_power_signed ?? [], Date.now() / 1000);
  return fullChargeHours(f?.battery_soc, info?.battery.max_charge_soc, info?.battery.capacity_kwh, rate);
}

/** "Backup runtime ≈ 6 h at 0.5 kW": shown inside the Battery card (Overview and TV page). */
export function Runtime({ live, info, load }: { live: LiveState; info: DeviceInfo | null; load: RuntimeLoad }) {
  const f = live.data?.fields ?? {};
  const cap = info?.battery.capacity_kwh ?? null;
  const floor = info?.backup.floor_pct ?? null;
  const h = runtimeHours(f.battery_soc, floor, cap, load.w);
  if (cap == null || floor == null) return null;
  return (
    <div class="runtime" data-testid="runtime">
      <span class="runtime-label">{t('Backup runtime')}</span>
      <span class="runtime-value">≈ {formatHours(h)}</span>
      <span class="runtime-note">
        {t('at {load}{avg}, down to {floor}% · {cap} kWh battery', { load: `${power(load.w)}${load.battery ? ` ${t('from the battery')}` : ''}`, avg: load.avg ? ` ${t('(15 min average)')}` : '', floor, cap })}
      </span>
    </div>
  );
}
