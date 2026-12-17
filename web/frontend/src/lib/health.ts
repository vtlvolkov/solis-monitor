// Settings → System → System health: what counts as fine, to check, or a problem (pure, unit-tested).
// The servers only send numbers and states (poller/health.py, web/backend/app/routes/health.py); every rule is here.
import { formatSize } from './backup';
import { ago } from './format';
import { t, tp, tx } from './i18n';

/** `off` = not in use, or not known yet: grey, and never counted. */
export type Level = 'ok' | 'warn' | 'bad' | 'off';
export interface HealthRow { id: string; label: string; level: Level; value: string; note: string | null }

interface Count { ok: number; failed: number }
export interface PollerHealth {
  uptime_s: number | null;
  inverter: {
    configured: boolean; connected: boolean; last_ok_age_s: number | null; error: string | null; interval_s: number;
    polls: { hour: Count; day: Count } | null;
    response_ms: { median: number; p95: number; max: number; samples: number } | null;
  };
  database: {
    writes: { failing: boolean; failed_hour: number; failed_day: number; error: string | null; error_age_s: number | null } | null;
    size_bytes: number | null;
    disk: { free_bytes: number; total_bytes: number } | null;
  };
  task: { found: boolean; status: string | null; last_run_status: string | null; last_run_error: string | null; last_run_age_s: number | null; error: string | null } | null;
  telegram: { enabled: boolean; error: string | null; last_sent_age_s: number | null } | null;
  mqtt: { state: string; error: string | null; last_publish_age_s: number | null } | null;
  outages: { configured: boolean; error: string | null; warning: string | null; fetched_age_s: number | null } | null;
  forecast: { configured: boolean; error: string | null; fetched_age_s: number | null } | null;
}
export interface BackupHealth {
  managed_by: string | null; set_up: boolean; count: number; last_age_s: number | null; schedule: string | null;
  failed: string | null; copy_failed: string | null;
}
/** Messages the server sends in English; listed here so each one has a Ukrainian text. */
export const SERVER_TEXTS = [tx('The last backup failed.'), tx('The last copy to the server failed.')];

export interface HealthPayload { poller: PollerHealth | null; poller_error: string | null; backup: BackupHealth; version: string | null }

const GB = 1024 ** 3;
const DAY = 86_400;
/** The limits. A reading every 10 s is 8640 a day: 98 % answered means almost half an hour was missed. */
export const LIMITS = {
  answeredPct: 98, minPolls: 30,
  medianMs: 1000, p95Ms: 2500,                 // the poller gives up on a request after 3 s
  diskBadBytes: 1 * GB, diskWarnBytes: 3 * GB,
  taskLateS: 600,                              // the task runs every minute
  taskStartS: 300,                             // the poller sets it up in its first minutes
  backupOldS: 7 * DAY, backupMissedS: 2 * DAY, // with a daily backup set, two days without one is a miss
  outagesStaleS: 45 * 60, forecastStaleS: 3 * 3600,
} as const;

/** Disk sizes: one decimal is plenty ("41.2 GB"); below a gigabyte as formatSize writes it. */
const diskSize = (bytes: number): string => (bytes >= GB ? t('{n} GB', { n: (bytes / GB).toFixed(1) }) : formatSize(bytes));

const row = (id: string, label: string, level: Level, value: string, note: string | null = null): HealthRow => ({ id, label, level, value, note });

/** 99.94 -> "99.9", never rounded up to 100 while something failed. */
const pct = (ok: number, total: number): string => (ok === total ? '100' : (Math.floor((ok / total) * 1000) / 10).toFixed(1));

function inverterRow(p: PollerHealth): HealthRow {
  const label = t('Inverter readings');
  const i = p.inverter;
  if (!i.configured) return row('inverter', label, 'off', t('No address set'));
  if (!i.connected) {
    const value = i.last_ok_age_s == null ? t('No answer yet') : t('No answer for {ago}', { ago: ago(i.last_ok_age_s) });
    return row('inverter', label, 'bad', value, i.error);
  }
  const day = i.polls?.day;
  const total = day ? day.ok + day.failed : 0;
  if (!day || total === 0) return row('inverter', label, 'ok', t('Connected'));
  const sinceStart = p.uptime_s != null && p.uptime_s < DAY;
  const vars = { failed: day.failed, total, ago: ago(p.uptime_s ?? 0) };
  const note = day.failed === 0 ? null
    : sinceStart ? t('{failed} of {total} readings missed since the poller started {ago} ago', vars)
      : t('{failed} of {total} readings missed in the last 24 hours', vars);
  const low = total >= LIMITS.minPolls && (day.ok / total) * 100 < LIMITS.answeredPct;
  return row('inverter', label, low ? 'warn' : 'ok', t('{pct}% answered', { pct: pct(day.ok, total) }), note);
}

function responseRow(p: PollerHealth): HealthRow {
  const label = t('Logger response time');
  const r = p.inverter.response_ms;
  if (!r) return row('response', label, 'off', '--');
  const slow = r.median > LIMITS.medianMs || r.p95 > LIMITS.p95Ms;
  return row('response', label, slow ? 'warn' : 'ok', t('{n} ms', { n: r.median }),
    slow ? t('The logger answers slowly (95% within {p95} ms, slowest {max} ms). A weak Wi-Fi signal at the logger is the usual cause.', { p95: r.p95, max: r.max })
      : t('95% within {p95} ms, slowest {max} ms', { p95: r.p95, max: r.max }));
}

function writesRow(p: PollerHealth): HealthRow {
  const label = t('Database writes');
  const w = p.database.writes;
  if (!w) return row('writes', label, 'off', '--');
  if (w.failing) return row('writes', label, 'bad', t('Failing'), w.error);
  if (w.failed_day > 0) {
    return row('writes', label, 'warn', t('{n} failed in 24 h', { n: w.failed_day }),
      w.error ? t('Last one {ago} ago: {error}', { ago: ago(w.error_age_s ?? 0), error: w.error }) : null);
  }
  return row('writes', label, 'ok', t('Working'));
}

function sizeRow(p: PollerHealth): HealthRow {
  const size = p.database.size_bytes;
  return row('size', t('Database size'), size == null ? 'off' : 'ok', size == null ? t('Unknown') : formatSize(size));
}

function diskRow(p: PollerHealth): HealthRow {
  const label = t('Free disk space');
  const d = p.database.disk;
  if (!d) return row('disk', label, 'off', t('Unknown'));
  const value = t('{free} of {total}', { free: diskSize(d.free_bytes), total: diskSize(d.total_bytes) });
  const level: Level = d.free_bytes < LIMITS.diskBadBytes ? 'bad' : d.free_bytes < LIMITS.diskWarnBytes ? 'warn' : 'ok';
  return row('disk', label, level, value,
    level === 'ok' ? null : t('The database and the backups need room. Free some space, keep fewer backups, or shorten the stored history below.'));
}

function taskRow(p: PollerHealth): HealthRow {
  const label = t('1-minute averages');
  const k = p.task;
  if (!k) return row('task', label, 'off', t('Checking…'));
  if (k.error) return row('task', label, 'warn', t('The database did not answer'), k.error);
  if (!k.found) {
    if (p.uptime_s != null && p.uptime_s < LIMITS.taskStartS) return row('task', label, 'off', t('Starting…'));
    return row('task', label, 'bad', t('Not set up'), t('Charts of a day or longer read the 10-second readings until it exists, which is slower. The poller sets it up again within 6 hours, or when it restarts.'));
  }
  if (k.status !== 'active') return row('task', label, 'bad', t('Stopped'), t('The poller turns the task on again within 6 hours, or when it restarts.'));
  if (k.last_run_status === 'failed') return row('task', label, 'bad', t('Last run failed'), k.last_run_error);
  if (k.last_run_age_s == null) return row('task', label, 'off', t('Has not run yet'));
  if (k.last_run_age_s > LIMITS.taskLateS) return row('task', label, 'warn', t('Last run {ago} ago', { ago: ago(k.last_run_age_s) }), t('It should run every minute.'));
  return row('task', label, 'ok', t('Running'));
}

export function backupRow(b: BackupHealth): HealthRow {
  const label = t('Backups');
  if (b.managed_by) return row('backup', label, 'off', t('Handled by {name}', { name: b.managed_by }));
  if (b.failed) return row('backup', label, 'bad', t('Last backup failed'), t(b.failed));
  if (b.last_age_s == null) {
    return b.set_up ? row('backup', label, 'warn', t('No backup yet'), t('Make one on the Backup tab, and set a daily backup there.'))
      : row('backup', label, 'off', t('Not set up'), t('On the server run: solis-monitor dashboard-updates on'));
  }
  const value = t('Last one {ago} ago', { ago: ago(b.last_age_s) });
  if (b.schedule && b.last_age_s > LIMITS.backupMissedS) {
    return row('backup', label, 'warn', value, t('A daily backup is set for {time}, but none was made. On the server, see: solis-monitor logs', { time: b.schedule }));
  }
  if (b.copy_failed) return row('backup', label, 'warn', value, t('It could not be copied to the server: {message}', { message: t(b.copy_failed) }));
  if (b.last_age_s > LIMITS.backupOldS) return row('backup', label, 'warn', value, t('Set a daily backup on the Backup tab.'));
  return row('backup', label, 'ok', value, b.schedule ? t('Daily at {time}', { time: b.schedule }) : t('No daily backup is set (Backup tab).'));
}

function telegramRow(p: PollerHealth): HealthRow | null {
  const g = p.telegram;
  if (!g) return null;
  const label = t('Telegram alerts');
  if (!g.enabled) return row('telegram', label, 'off', t('Not set up'));
  if (g.error) return row('telegram', label, 'warn', t('Last message was not sent'), g.error);
  return row('telegram', label, 'ok', g.last_sent_age_s == null ? t('Ready') : t('Last message {ago} ago', { ago: ago(g.last_sent_age_s) }));
}

function mqttRow(p: PollerHealth): HealthRow | null {
  const m = p.mqtt;
  if (!m) return null;
  const label = 'MQTT';
  if (m.state === 'off') return row('mqtt', label, 'off', t('Off'));
  if (m.state === 'connected') return row('mqtt', label, 'ok', t('Connected'));
  if (m.state === 'error') return row('mqtt', label, 'bad', t('Not connected'), m.error ? t(m.error) : null);
  return row('mqtt', label, 'warn', t('Connecting…'), m.error ? t(m.error) : null);
}

function fetchedRow(id: string, label: string, s: { configured: boolean; error: string | null; warning?: string | null; fetched_age_s: number | null }, staleS: number): HealthRow {
  if (!s.configured) return row(id, label, 'off', t('Not set up'));
  const value = s.fetched_age_s == null ? t('Not fetched yet') : t('Updated {ago} ago', { ago: ago(s.fetched_age_s) });
  if (s.error) return row(id, label, 'warn', value, t(s.error));
  if (s.warning) return row(id, label, 'warn', value, t(s.warning));
  if (s.fetched_age_s == null) return row(id, label, 'off', value);
  return row(id, label, s.fetched_age_s > staleS ? 'warn' : 'ok', value);
}

/** The card's rows, top to bottom. Without the poller only its own row and the backups are known. */
export function healthRows(h: HealthPayload): HealthRow[] {
  const p = h.poller;
  if (!p) {
    return [row('poller', t('Poller'), 'bad', t('Not answering'), h.poller_error ? t(h.poller_error) : null), backupRow(h.backup)];
  }
  const rows: (HealthRow | null)[] = [
    inverterRow(p), responseRow(p), writesRow(p), sizeRow(p), diskRow(p), taskRow(p), backupRow(h.backup),
    telegramRow(p), mqttRow(p),
    p.outages ? fetchedRow('outages', t('Planned outages'), p.outages, LIMITS.outagesStaleS) : null,
    p.forecast ? fetchedRow('forecast', t('Solar forecast'), p.forecast, LIMITS.forecastStaleS) : null,
  ];
  return rows.filter((r): r is HealthRow => r !== null);
}

/** The one-line verdict in the card's corner: the worst level, and how many rows have it. */
export function overall(rows: HealthRow[]): { level: Level; text: string } {
  const bad = rows.filter((r) => r.level === 'bad').length;
  const warn = rows.filter((r) => r.level === 'warn').length;
  if (bad) return { level: 'bad', text: `${bad} ${tp(bad, 'problem|problems')}` };
  if (warn) return { level: 'warn', text: t('{n} to check', { n: warn }) };
  return { level: 'ok', text: t('All good') };
}

/** "v0.13.0 · poller running for 3 d" under the rows. */
export function footer(h: HealthPayload): string {
  const parts = [h.version, h.poller?.uptime_s != null ? t('poller running for {ago}', { ago: ago(h.poller.uptime_s) }) : null];
  return parts.filter(Boolean).join(' · ');
}
