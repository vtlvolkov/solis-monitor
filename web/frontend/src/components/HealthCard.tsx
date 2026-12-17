import { useCallback, useEffect, useState } from 'preact/hooks';
import { ApiError, getJson } from '../lib/api';
import { footer, healthRows, overall, type HealthPayload, type Level } from '../lib/health';
import { t, tx } from '../lib/i18n';
import { Card, Skeleton } from './common';

const REFRESH_MS = 30_000;
const PILL: Record<Level, string> = { ok: 'pill-ok', warn: 'pill-warn', bad: 'pill-bad', off: 'pill-wait' };
const LEVEL_NAME: Record<Level, string> = { ok: tx('Fine'), warn: tx('To check'), bad: tx('Problem'), off: tx('Not in use') };

/**
 * Everything that runs by itself, in one place: the readings from the inverter, the database and its disk, the
 * 1-minute task, the backups, and Telegram, MQTT, the outage schedule and the forecast where they are set up.
 * Read-only; the rules are in lib/health.ts.
 */
export function HealthCard() {
  const [h, setH] = useState<HealthPayload | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setH(await getJson<HealthPayload>('/api/settings/system-health'));
      setError(null);
    } catch (e) {
      setError(e instanceof ApiError && e.status === 401 ? 'Sign in to open Settings' : e instanceof ApiError ? e.message : 'Could not read settings');
    }
  }, []);
  useEffect(() => {
    load();
    const id = setInterval(load, REFRESH_MS);
    return () => clearInterval(id);
  }, [load]);

  if (!h) {
    return <Card title="System health" class="sys-health">{error ? <div class="setting-hint">{t(error)}</div> : <Skeleton h={220} />}</Card>;
  }

  const rows = healthRows(h);
  const sum = overall(rows);
  const foot = footer(h);
  return (
    <Card title="System health" class="sys-health"
          aside={<span class={`pill ${PILL[sum.level]}`} data-testid="health-overall">{sum.text}</span>}>
      <ul class="sys-health-list" data-testid="health-rows">
        {rows.map((r) => (
          <li key={r.id} class={`sys-${r.level}`} data-testid={`health-${r.id}`}>
            <span class="sys-dot" role="img" aria-label={t(LEVEL_NAME[r.level])} title={t(LEVEL_NAME[r.level])} />
            <span class="sys-label">{r.label}</span>
            <span class="sys-value">{r.value}</span>
            {r.note && <span class="sys-note">{r.note}</span>}
          </li>
        ))}
      </ul>
      {error && <div class="field-error" role="alert" data-testid="health-error">{t('Could not refresh: {error}', { error: t(error) })}</div>}
      {foot && <div class="setting-hint sys-health-foot" data-testid="health-foot">{foot}</div>}
    </Card>
  );
}
