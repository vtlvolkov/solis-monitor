import { afterEach, describe, expect, it } from 'vitest';
import { backupRow, footer, healthRows, LIMITS, overall, type BackupHealth, type HealthPayload, type PollerHealth } from './health';
import { setLang } from './i18n';

const GB = 1024 ** 3;
const poller = (patch: Partial<PollerHealth> = {}): PollerHealth => ({
  uptime_s: 3 * 86_400,
  inverter: {
    configured: true, connected: true, last_ok_age_s: 4, error: null, interval_s: 10,
    polls: { hour: { ok: 360, failed: 0 }, day: { ok: 8640, failed: 0 } },
    response_ms: { median: 120, p95: 310, max: 900, samples: 600 },
  },
  database: {
    writes: { failing: false, failed_hour: 0, failed_day: 0, error: null, error_age_s: null },
    size_bytes: 1.5 * GB, disk: { free_bytes: 40 * GB, total_bytes: 64 * GB },
  },
  task: { found: true, status: 'active', last_run_status: 'success', last_run_error: null, last_run_age_s: 70, error: null },
  telegram: { enabled: true, error: null, last_sent_age_s: 7200 },
  mqtt: { state: 'connected', error: null, last_publish_age_s: 3 },
  outages: { configured: true, error: null, warning: null, fetched_age_s: 300 },
  forecast: { configured: true, error: null, fetched_age_s: 1200 },
  ...patch,
});
const backup = (patch: Partial<BackupHealth> = {}): BackupHealth =>
  ({ managed_by: null, set_up: true, count: 5, last_age_s: 9 * 3600, schedule: '03:00', failed: null, copy_failed: null, ...patch });
const payload = (p: PollerHealth | null = poller(), b = backup()): HealthPayload =>
  ({ poller: p, poller_error: p ? null : 'Poller unreachable', backup: b, version: 'v0.14.0' });
const rowOf = (h: HealthPayload, id: string) => {
  const r = healthRows(h).find((x) => x.id === id);
  if (!r) throw new Error(`no row ${id}`);
  return r;
};
const inverter = (patch: Partial<PollerHealth['inverter']>, rest: Partial<PollerHealth> = {}) =>
  rowOf(payload(poller({ ...rest, inverter: { ...poller().inverter, ...patch } })), 'inverter');
const database = (patch: Partial<PollerHealth['database']>, id: string) =>
  rowOf(payload(poller({ database: { ...poller().database, ...patch } })), id);

afterEach(() => setLang('en'));

describe('healthRows', () => {
  it('is all fine on a healthy install, in a fixed order', () => {
    const rows = healthRows(payload());
    expect(rows.map((r) => r.id)).toEqual(['inverter', 'response', 'writes', 'size', 'disk', 'task', 'backup', 'telegram', 'mqtt', 'outages', 'forecast']);
    expect(rows.every((r) => r.level === 'ok')).toBe(true);
    expect(overall(rows)).toEqual({ level: 'ok', text: 'All good' });
    expect(rowOf(payload(), 'inverter')).toMatchObject({ value: '100% answered', note: null });
    expect(rowOf(payload(), 'response')).toMatchObject({ value: '120 ms', note: '95% within 310 ms, slowest 900 ms' });
    expect(rowOf(payload(), 'size').value).toBe('1.50 GB');
    expect(rowOf(payload(), 'disk').value).toBe('40.0 GB of 64.0 GB');
    expect(rowOf(payload(), 'backup')).toMatchObject({ value: 'Last one 9 h ago', note: 'Daily at 03:00' });
  });

  it('shows only the poller and the backups when the poller does not answer', () => {
    const rows = healthRows(payload(null));
    expect(rows.map((r) => r.id)).toEqual(['poller', 'backup']);
    expect(rows[0]).toMatchObject({ level: 'bad', value: 'Not answering', note: 'Poller unreachable' });
    expect(overall(rows)).toEqual({ level: 'bad', text: '1 problem' });
  });

  it('leaves out the parts an older poller does not report, and greys the ones not in use', () => {
    const p = poller({ telegram: null, mqtt: { state: 'off', error: null, last_publish_age_s: null },
                       outages: { configured: false, error: null, warning: null, fetched_age_s: null }, forecast: null });
    const rows = healthRows(payload(p));
    expect(rows.map((r) => r.id)).toEqual(['inverter', 'response', 'writes', 'size', 'disk', 'task', 'backup', 'mqtt', 'outages']);
    expect(rowOf(payload(p), 'mqtt')).toMatchObject({ level: 'off', value: 'Off' });
    expect(rowOf(payload(p), 'outages')).toMatchObject({ level: 'off', value: 'Not set up' });
    expect(overall(rows).level).toBe('ok');                 // "off" is never counted
  });
});

describe('inverter readings', () => {
  it('is a problem only while the inverter does not answer', () => {
    expect(inverter({ connected: false, last_ok_age_s: 400, error: 'cannot connect to 192.168.0.105:502' }))
      .toMatchObject({ level: 'bad', value: 'No answer for 6 min', note: 'cannot connect to 192.168.0.105:502' });
    expect(inverter({ connected: false, last_ok_age_s: null })).toMatchObject({ level: 'bad', value: 'No answer yet' });
    expect(inverter({ configured: false, connected: false })).toMatchObject({ level: 'off', value: 'No address set' });
  });

  it('warns below 98% answered and never rounds a miss up to 100%', () => {
    const polls = (ok: number, failed: number) => ({ hour: { ok: 0, failed: 0 }, day: { ok, failed } });
    expect(inverter({ polls: polls(8639, 1) })).toMatchObject({ level: 'ok', value: '99.9% answered', note: '1 of 8640 readings missed in the last 24 hours' });
    expect(inverter({ polls: polls(8467, 173) })).toMatchObject({ level: 'warn', value: '97.9% answered' });
    expect(inverter({ polls: polls(8468, 172) }).level).toBe('ok');
    expect(inverter({ polls: polls(5, 5) }).level).toBe('ok');                         // too few to judge (just started)
    expect(inverter({ polls: polls(0, 0) })).toMatchObject({ level: 'ok', value: 'Connected' });
    expect(inverter({ polls: null }).value).toBe('Connected');
    expect(inverter({ polls: polls(700, 20) }, { uptime_s: 7200 }).note).toBe('20 of 720 readings missed since the poller started 2 h ago');
  });

  it('warns when the logger answers slowly', () => {
    const slow = (median: number, p95: number) => rowOf(payload(poller({ inverter: { ...poller().inverter, response_ms: { median, p95, max: 2900, samples: 600 } } })), 'response');
    expect(slow(LIMITS.medianMs + 1, 1500)).toMatchObject({ level: 'warn', value: '1001 ms' });
    expect(slow(300, LIMITS.p95Ms + 1).level).toBe('warn');
    expect(slow(LIMITS.medianMs, LIMITS.p95Ms).level).toBe('ok');
    expect(inverter({ response_ms: null }).level).toBe('ok');
    expect(rowOf(payload(poller({ inverter: { ...poller().inverter, response_ms: null } })), 'response')).toMatchObject({ level: 'off', value: '--' });
  });
});

describe('database', () => {
  it('tells failing writes from ones that failed earlier', () => {
    expect(database({ writes: { failing: true, failed_hour: 3, failed_day: 3, error: 'connection refused', error_age_s: 5 } }, 'writes'))
      .toMatchObject({ level: 'bad', value: 'Failing', note: 'connection refused' });
    expect(database({ writes: { failing: false, failed_hour: 0, failed_day: 12, error: 'timeout', error_age_s: 7300 } }, 'writes'))
      .toMatchObject({ level: 'warn', value: '12 failed in 24 h', note: 'Last one 2 h ago: timeout' });
    expect(database({ writes: null }, 'writes').level).toBe('off');
  });

  it('warns under 3 GB free and is a problem under 1 GB', () => {
    const disk = (free: number) => database({ disk: { free_bytes: free, total_bytes: 32 * GB } }, 'disk').level;
    expect([disk(3 * GB), disk(3 * GB - 1), disk(GB), disk(GB - 1)]).toEqual(['ok', 'warn', 'warn', 'bad']);
    expect(database({ disk: null }, 'disk')).toMatchObject({ level: 'off', value: 'Unknown' });
    expect(database({ size_bytes: null }, 'size')).toMatchObject({ level: 'off', value: 'Unknown' });
  });
});

describe('the 1-minute task', () => {
  const task = (patch: Partial<NonNullable<PollerHealth['task']>> | null, uptime = 86_400) =>
    rowOf(payload(poller({ uptime_s: uptime, task: patch === null ? null : { ...poller().task!, ...patch } })), 'task');

  it('is fine while it runs every minute', () => {
    expect(task({})).toMatchObject({ level: 'ok', value: 'Running' });
    expect(task({ last_run_age_s: LIMITS.taskLateS + 1 })).toMatchObject({ level: 'warn', value: 'Last run 10 min ago' });
    expect(task({ last_run_age_s: null })).toMatchObject({ level: 'off', value: 'Has not run yet' });
  });

  it('is a problem when stopped, failed or missing, but not in the poller\'s first minutes', () => {
    expect(task({ status: 'inactive' })).toMatchObject({ level: 'bad', value: 'Stopped' });
    expect(task({ last_run_status: 'failed', last_run_error: 'bucket not found' })).toMatchObject({ level: 'bad', value: 'Last run failed', note: 'bucket not found' });
    expect(task({ found: false })).toMatchObject({ level: 'bad', value: 'Not set up' });
    expect(task({ found: false }, 120)).toMatchObject({ level: 'off', value: 'Starting…' });
    expect(task({ found: false, error: 'connection refused' })).toMatchObject({ level: 'warn', value: 'The database did not answer', note: 'connection refused' });
    expect(task(null)).toMatchObject({ level: 'off', value: 'Checking…' });
  });
});

describe('backups', () => {
  it('follows the newest archive and the daily schedule', () => {
    expect(backupRow(backup({ last_age_s: 3 * 86_400 }))).toMatchObject({ level: 'warn', value: 'Last one 3 d ago' });
    expect(backupRow(backup({ last_age_s: 3 * 86_400 })).note).toContain('03:00');
    expect(backupRow(backup({ last_age_s: 3 * 86_400, schedule: null }))).toMatchObject({ level: 'ok', note: 'No daily backup is set (Backup tab).' });
    expect(backupRow(backup({ last_age_s: 8 * 86_400, schedule: null }))).toMatchObject({ level: 'warn', note: 'Set a daily backup on the Backup tab.' });
  });

  it('reports a failed backup or copy, none yet, not set up, and a platform that makes them', () => {
    expect(backupRow(backup({ failed: 'No space left on device' }))).toMatchObject({ level: 'bad', value: 'Last backup failed', note: 'No space left on device' });
    expect(backupRow(backup({ copy_failed: '401 Unauthorized' }))).toMatchObject({ level: 'warn', note: 'It could not be copied to the server: 401 Unauthorized' });
    expect(backupRow(backup({ last_age_s: null, count: 0 }))).toMatchObject({ level: 'warn', value: 'No backup yet' });
    expect(backupRow(backup({ last_age_s: null, count: 0, set_up: false }))).toMatchObject({ level: 'off', value: 'Not set up' });
    expect(backupRow(backup({ managed_by: 'umbrelOS', set_up: false, last_age_s: null }))).toMatchObject({ level: 'off', value: 'Handled by umbrelOS', note: null });
  });
});

describe('the services', () => {
  it('Telegram: not set up, ready, last message, last failure', () => {
    const tg = (g: PollerHealth['telegram']) => rowOf(payload(poller({ telegram: g })), 'telegram');
    expect(tg({ enabled: false, error: null, last_sent_age_s: null })).toMatchObject({ level: 'off', value: 'Not set up' });
    expect(tg({ enabled: true, error: null, last_sent_age_s: null })).toMatchObject({ level: 'ok', value: 'Ready' });
    expect(tg({ enabled: true, error: null, last_sent_age_s: 7200 }).value).toBe('Last message 2 h ago');
    expect(tg({ enabled: true, error: 'HTTP Error 401: Unauthorized', last_sent_age_s: 7200 })).toMatchObject({ level: 'warn', note: 'HTTP Error 401: Unauthorized' });
  });

  it('MQTT follows the connection', () => {
    const mq = (state: string, error: string | null = null) => rowOf(payload(poller({ mqtt: { state, error, last_publish_age_s: null } })), 'mqtt');
    expect(mq('connecting', 'Broker not reachable')).toMatchObject({ level: 'warn', value: 'Connecting…', note: 'Broker not reachable' });
    expect(mq('error', 'Wrong username or password')).toMatchObject({ level: 'bad', value: 'Not connected' });
  });

  it('the outage schedule and the forecast warn on an error, a warning, or old data', () => {
    const out = (o: Partial<NonNullable<PollerHealth['outages']>>) => rowOf(payload(poller({ outages: { ...poller().outages!, ...o } })), 'outages');
    expect(out({})).toMatchObject({ level: 'ok', value: 'Updated 5 min ago' });
    expect(out({ error: 'Yasno answered HTTP 502' })).toMatchObject({ level: 'warn', note: 'Yasno answered HTTP 502' });
    expect(out({ warning: 'The community data may be old.' }).level).toBe('warn');
    expect(out({ fetched_age_s: LIMITS.outagesStaleS + 1 }).level).toBe('warn');
    expect(out({ fetched_age_s: null })).toMatchObject({ level: 'off', value: 'Not fetched yet' });
    const fc = rowOf(payload(poller({ forecast: { configured: true, error: null, fetched_age_s: LIMITS.forecastStaleS + 1 } })), 'forecast');
    expect(fc).toMatchObject({ level: 'warn', value: 'Updated 3 h ago' });
  });
});

describe('overall and footer', () => {
  it('counts the worst level', () => {
    const p = poller({ mqtt: { state: 'error', error: null, last_publish_age_s: null },
                       database: { ...poller().database, disk: { free_bytes: 2 * GB, total_bytes: 32 * GB } } });
    expect(overall(healthRows(payload(p)))).toEqual({ level: 'bad', text: '1 problem' });
    expect(overall(healthRows(payload(poller(), backup({ last_age_s: 9 * 86_400, copy_failed: 'x' }))))).toEqual({ level: 'warn', text: '1 to check' });
    expect(overall(healthRows(payload(null, backup({ failed: 'x' })))).text).toBe('2 problems');
  });

  it('names the version and how long the poller has run', () => {
    expect(footer(payload())).toBe('v0.14.0 · poller running for 3 d');
    expect(footer({ ...payload(null), version: null })).toBe('');
  });

  it('speaks Ukrainian', () => {
    setLang('uk');
    expect(overall(healthRows(payload(null, backup({ failed: 'x' })))).text).toBe('2 проблеми');
    expect(rowOf(payload(), 'task').value).toBe('Працює');
  });
});
