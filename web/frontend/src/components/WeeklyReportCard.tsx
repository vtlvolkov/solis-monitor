import { useCallback, useEffect, useState } from 'preact/hooks';
import { ApiError, getJson, postJson } from '../lib/api';
import { t } from '../lib/i18n';
import { hourLabel, reportStatus, type ReportPayload } from '../lib/report';
import { Card, Skeleton } from './common';

const URL = '/api/settings/weekly-report';
const words = (e: unknown, other: string) => t(e instanceof ApiError ? e.message : other);

/** The weekly Telegram report: on or off, the hour, last week's message as a preview, and sending it now. */
export function WeeklyReportCard() {
  const [p, setP] = useState<ReportPayload | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [enabled, setEnabled] = useState(false);
  const [hour, setHour] = useState(9);
  const [preview, setPreview] = useState<string | null>(null);
  const [busy, setBusy] = useState<'save' | 'preview' | 'send' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  const fill = (d: ReportPayload) => { setP(d); setEnabled(d.enabled); setHour(d.hour); };
  const load = useCallback(async () => {
    try {
      fill(await getJson<ReportPayload>(URL)); setLoadError(null);
    } catch (e) {
      setLoadError(e instanceof ApiError && e.status === 401 ? 'Sign in to open Settings' : e instanceof ApiError ? e.message : 'Could not read settings');
    }
  }, []);
  useEffect(() => { load(); }, [load]);

  if (!p) return <Card title="Weekly report">{loadError ? <div class="setting-hint">{t(loadError)}</div> : <Skeleton h={140} />}</Card>;

  const run = async (what: 'save' | 'preview' | 'send', fn: () => Promise<void>) => {
    setBusy(what); setError(null); setDone(null);
    try { await fn(); } catch (e) { setError(words(e, 'Change failed')); } finally { setBusy(null); }
  };
  const save = (e: Event) => {
    e.preventDefault();
    run('save', async () => { fill(await postJson<ReportPayload>(URL, { enabled, hour })); setDone(t('Saved.')); });
  };
  const changed = enabled !== p.enabled || hour !== p.hour;
  const editable = p.web.can_change && !busy;
  const st = reportStatus(p);

  return (
    <Card title="Weekly report">
      <div class={`rate-now ${st.tone}`} data-testid="report-status"><span class="now-dot" /><span>{st.text}</span></div>
      <div class="setting-hint">
        {t('A Telegram message every Monday about the week before: outages, how the outage schedule held, solar, consumption, grid energy, cost and night charging, compared with the week before that. The message is in English.')}
      </div>
      {!p.web.can_change && <div class="setting-hint">{p.web.reason ? t(p.web.reason) : ''}</div>}
      <form class="tariff-form" onSubmit={save} data-testid="report-form">
        <label class="check retention-all">
          <input type="checkbox" checked={enabled} disabled={!editable} data-testid="report-enabled"
                 onChange={(e) => { setEnabled((e.target as HTMLInputElement).checked); setDone(null); }} />
          <span>{t('Send it every Monday')}</span>
        </label>
        <label><span>{t('At')}</span>
          <select value={String(hour)} disabled={!editable || !enabled} data-testid="report-hour"
                  onChange={(e) => { setHour(Number((e.target as HTMLSelectElement).value)); setDone(null); }}>
            {Array.from({ length: 24 }, (_, h) => <option key={h} value={String(h)}>{hourLabel(h)}</option>)}
          </select></label>
        <div class="update-actions">
          <button type="submit" class="btn btn-primary" disabled={!editable || !changed} data-testid="report-save">{busy === 'save' ? t('Saving…') : t('Save')}</button>
          <button type="button" class="btn" disabled={!!busy} data-testid="report-preview"
                  onClick={() => run('preview', async () => setPreview((await getJson<{ text: string }>(`${URL}/preview`)).text))}>
            {t('Preview last week')}
          </button>
          <button type="button" class="btn" disabled={!editable || p.telegram === false} data-testid="report-send"
                  onClick={() => run('send', async () => { await postJson(`${URL}/send`, {}); setDone(t('Sent to Telegram.')); })}>
            {busy === 'send' ? t('Sending…') : t('Send now')}
          </button>
        </div>
      </form>
      {error && <div class="field-error" role="alert" data-testid="report-error">{error}</div>}
      {done && <div class="tariff-saved" role="status" data-testid="report-done">{done}</div>}
      {preview && <pre class="report-preview" data-testid="report-text">{preview}</pre>}
    </Card>
  );
}
