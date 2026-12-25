import type { Fields, HistoryPayload } from '../lib/api';
import type { DeviceInfo } from '../lib/devices';
import { power } from '../lib/format';
import { t } from '../lib/i18n';
import type { LiveState } from '../lib/live';
import { usePoll } from '../lib/poll';
import { batteryDraw, chargeRate, formatHours, fullChargeHours, RECENT_BATTERY_URL, runtimeHours, runtimeLoad } from '../lib/runtime';

/** Hours until the battery reaches its max charge SOC, at the recent charging power; null unless it is charging. */
export function useFullCharge(f: Fields | null | undefined, info: DeviceInfo | null): number | null {
  const charging = (f?.battery_power_signed ?? 0) >= 20;
  const hist = usePoll<HistoryPayload>(charging ? RECENT_BATTERY_URL : null, 60_000).data;
  if (!charging || !hist) return null;
  const rate = chargeRate(hist.t, hist.series.battery_power_signed ?? [], Date.now() / 1000);
  return fullChargeHours(f?.battery_soc, info?.battery.max_charge_soc, info?.battery.capacity_kwh, rate);
}

/** "Backup runtime ≈ 6 h at 0.5 kW": shown inside the Battery card (Overview and TV page). Follows every live reading. */
export function Runtime({ live, info }: { live: LiveState; info: DeviceInfo | null }) {
  const f = live.data?.fields ?? {};
  const cap = info?.battery.capacity_kwh ?? null;
  const floor = info?.backup.floor_pct ?? null;
  const w = runtimeLoad(f);
  const h = runtimeHours(f.battery_soc, floor, cap, w);
  if (cap == null || floor == null) return null;
  return (
    <div class="runtime" data-testid="runtime">
      <span class="runtime-label">{t('Backup runtime')}</span>
      <span class="runtime-value">≈ {formatHours(h)}</span>
      <span class="runtime-note">
        {t('at {load}, down to {floor}% · {cap} kWh battery', { load: `${power(w)}${batteryDraw(f) != null ? ` ${t('from the battery')}` : ''}`, floor, cap })}
      </span>
    </div>
  );
}
