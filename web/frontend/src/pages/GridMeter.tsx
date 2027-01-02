import { useEffect, useRef, useState } from 'preact/hooks';
import { MeterBars } from '../charts/MeterBars';
import { Card, ErrorBanner, Header, Skeleton } from '../components/common';
import { comparable, CompareTable, CostTabs, SupplierCard, VerdictBox } from '../components/MeterCards';
import { ApiError, getJson, postJson } from '../lib/api';
import { money } from '../lib/cost';
import { savedSeparator } from '../lib/export';
import { locale, t, tx, unit } from '../lib/i18n';
import type { LiveState } from '../lib/live';
import {
  dateShort, dateText, yearOf, emptyForm, entryProblem, formOf, judge, kwhText, localInput, parseForm, problemText, signed, sumPeriods, totalOffset, whole,
  type MeterCheck, type MeterForm, type MeterPayload, type MeterReading, type MeterRequest,
} from '../lib/meter';
import { usePoll } from '../lib/poll';

const URL = '/api/settings/meter';

export function GridMeter({ live, now }: { live: LiveState; now: number }) {
  const poll = usePoll<MeterPayload>('/api/meter', 300_000);
  const [answer, setAnswer] = useState<{ p: MeterPayload; over: MeterPayload | null } | null>(null);      // what the last change returned, until the next poll
  const p = answer && answer.over === poll.data ? answer.p : poll.data;
  const [form, setForm] = useState<MeterForm>(emptyForm);
  const [check, setCheck] = useState<{ req: MeterRequest; res: MeterCheck } | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const signedIn = useRef(false);
  const formCard = useRef<HTMLDivElement>(null);
  const firstInput = useRef<HTMLInputElement>(null);
  useEffect(() => { if (form.id) { formCard.current?.scrollIntoView({ block: 'nearest' }); firstInput.current?.focus(); } }, [form.id]);

  const csv = `/api/export/meter.csv?sep=${savedSeparator() === 'semicolon' ? '%3B' : ','}`;
  const top = (
    <>
      <Header live={live} now={now} title="Grid meter" />
      <div class="cost-nav">
        <CostTabs on="meter" />
        {p && p.count > 0 && <a class="btn btn-small cost-export" href={csv} download="" title={t('One row per reading, with the comparison')} data-testid="meter-export">{t('Export CSV')}</a>}
      </div>
      {poll.error && <ErrorBanner message={poll.error} stale={!!p} />}
    </>
  );
  if (!p) return <div class="page grid-meter">{top}{!poll.error && <Card title="Grid meter"><Skeleton h={260} /></Card>}</div>;

  const editing = form.id ? p.readings.find((r) => r.id === form.id) ?? null : null;
  const zones = editing ? editing.day != null : p.zones;
  const editable = p.web.can_change && !busy;
  const reset = () => { setForm(emptyForm()); setCheck(null); setDeleting(false); setError(null); };
  const set = (patch: Partial<MeterForm>) => { setForm({ ...form, ...patch }); setCheck(null); setDeleting(false); setError(null); setSaved(null); };

  /** Every change goes through here: the browser asks for the password once, before the first one. */
  const run = async (fn: () => Promise<void>) => {
    setBusy(true); setError(null); setSaved(null);
    try {
      if (!signedIn.current) { await getJson(URL); signedIn.current = true; }
      await fn();
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) signedIn.current = false;
      setError(t(e instanceof ApiError ? (e.status === 401 ? tx('Sign in to save readings.') : e.message) : 'Change failed'));
    } finally {
      setBusy(false);
    }
  };
  const post = async (path: string, body: unknown) => setAnswer({ p: await postJson<MeterPayload>(URL + path, body), over: poll.data });

  const onCheck = (e: Event) => {
    e.preventDefault();
    const r = parseForm(form, zones, localInput(Date.now(), p.tz));
    if (!r.ok) { setCheck(null); return setError(r.error); }
    setDeleting(false);
    run(async () => setCheck({ req: r.value, res: await postJson<MeterCheck>(`${URL}/check`, r.value) }));
  };
  const save = () => check && run(async () => {
    // "Now" is the moment that was checked, not the one Save is pressed at
    await post('', { ...check.req, at: localInput(check.res.reading.at, p.tz) });
    reset(); setPicked(null); setSaved(t('Saved.'));
  });
  const remove = () => editing && run(async () => { await post('/delete', { id: editing.id }); reset(); setPicked(null); setSaved(t('Deleted.')); });
  const edit = (r: MeterReading) => { setForm(formOf(r, p.tz)); setCheck(null); setDeleting(false); setError(null); setSaved(null); };

  const field = (key: 'day' | 'night' | 'total', label: string, hint?: string) => (
    <label><span>{label} <span class="muted">{hint ?? unit('kWh')}</span></span>
      <input type="text" inputMode="decimal" autocomplete="off" value={form[key]} disabled={!editable} ref={key === (zones ? 'day' : 'total') ? firstInput : undefined}
             placeholder={!editing && form.when === 'now' && p.now?.[key] != null ? `≈ ${whole(p.now[key]!)}` : ''} data-testid={`meter-${key}`}
             onInput={(e) => set({ [key]: (e.target as HTMLInputElement).value })} /></label>
  );

  const bars = comparable(p.readings).slice(0, 12).reverse();
  const shown = p.readings.find((r) => r.id === picked) ?? p.readings.find((r) => r.period) ?? null;
  const all = sumPeriods(p.readings.map((r) => r.period));
  const showZones = p.readings.some((r) => r.day != null), showTotal = p.readings.some((r) => r.total != null);

  return (
    <div class="page grid-meter">
      {top}
      {!p.database && <div class="banner banner-bad" role="alert">{t('The database does not answer, so there is nothing to compare with right now. Your readings are safe.')}</div>}
      <div class={`meter-top ${p.count ? '' : 'single'} ${check || deleting ? 'open' : ''}`}>
        <div class="meter-form-card" ref={formCard}>
          <Card title={editing ? tx('Change reading') : tx('New reading')} aside={editing && <button type="button" class="link" onClick={reset}>{t('Cancel')}</button>}>
            {!p.web.can_change && <div class="setting-hint meter-hint">{p.web.reason ? t(p.web.reason) : ''}</div>}
            <form class="tariff-form" onSubmit={onCheck} data-testid="meter-form">
              {zones && field('day', t('Day'))}
              {zones && field('night', t('Night'))}
              {field('total', t('Total'), zones ? t('optional') : undefined)}
              <label>{t('Read at')}
                <select value={form.when} disabled={!editable} data-testid="meter-when"
                        onChange={(e) => set({ when: (e.target as HTMLSelectElement).value as 'now' | 'time', at: form.at || localInput(Date.now(), p.tz) })}>
                  <option value="now">{t('Now')}</option>
                  <option value="time">{t('Another time')}</option>
                </select></label>
              {form.when === 'time' && (
                <label class="tariff-when">{t('Date and time')}
                  <input type="datetime-local" value={form.at} max={localInput(Date.now(), p.tz)} disabled={!editable} data-testid="meter-at"
                         onInput={(e) => set({ at: (e.target as HTMLInputElement).value })} /></label>
              )}
              {!check && !deleting && (
                <div class="update-actions">
                  <button type="submit" class="btn" disabled={!editable} data-testid="meter-check">{busy ? t('Checking…') : t('Check')}</button>
                  {editing && <button type="button" class="btn btn-danger" disabled={!editable} onClick={() => setDeleting(true)} data-testid="meter-delete">{t('Delete')}</button>}
                </div>
              )}
            </form>
            {error && <div class="field-error" role="alert" data-testid="meter-error">{error}</div>}
            {saved && <div class="tariff-saved" role="status" data-testid="meter-saved">{saved}</div>}
            {check && <Review res={check.res} p={p} busy={busy} onSave={save} onBack={() => { setCheck(null); firstInput.current?.focus(); }} />}
            {deleting && editing && (
              <div class="confirm outcome-bad meter-review" role="dialog">
                <div class="confirm-summary">{t('Delete the reading of {date}?', { date: dateText(editing.at, p.tz) })}</div>
                <div class="confirm-actions">
                  <button type="button" class="btn btn-danger" disabled={busy} onClick={remove} data-testid="meter-delete-yes">{t('Delete')}</button>
                  <button type="button" class="btn" disabled={busy} onClick={() => setDeleting(false)}>{t('Cancel')}</button>
                </div>
              </div>
            )}
            {!check && !editing && (
              <div class="setting-hint meter-hint">{p.now ? t('The grey numbers are what the meter should show now: your last reading plus what the inverter has counted since.')
                : p.count ? '' : t('Type in what your electricity meter shows. From the second reading on, this page compares it with what the inverter counted in between.')}</div>
            )}
          </Card>
        </div>
        {p.count > 0 && <SupplierCard p={p} busy={busy} onSent={(sent) => run(() => post('/sent', { id: p.readings[0].id, sent }))} />}
      </div>

      {shown && (
        <Card title="Meter vs inverter" aside={shown.period && <span class="setting-hint">{dateText(shown.period.from, p.tz)} – {dateText(shown.at, p.tz)}</span>}>
          <div class={`meter-split ${bars.length ? '' : 'single'}`}>
            <div><VerdictBox p={shown.period} currency={p.currency} />{shown.period && <CompareTable p={shown.period} />}</div>
            {bars.length > 0 && <div><MeterBars readings={bars} tz={p.tz} selected={bars.length > 1 ? shown.id : null} onSelect={setPicked} /></div>}
          </div>
        </Card>
      )}

      {p.count > 0 && (
        <Card title="Readings">
          <div class="table-scroll">
            <table class="cost-table meter-table" data-testid="meter-table">
              <thead><tr><th>{t('Read on')}</th>{showZones && <><th>{t('Day')}</th><th>{t('Night')}</th></>}{showTotal && <th class={showZones ? 'opt' : ''}>{t('Total')}</th>}
                <th class="opt">{t('Meter')}, {unit('kWh')}</th><th class="opt">{t('Inverter')}, {unit('kWh')}</th><th>{t('Difference')}</th>
                <th class="opt">{t('Cost')}, {p.currency}</th><th class="opt">{t('Supplier')}</th>{p.web.can_change && <th />}</tr></thead>
              <tbody>
                {p.readings.map((r) => <Row key={r.id} r={r} p={p} zones={showZones} total={showTotal} on={bars.length > 1 && shown?.id === r.id}
                                            onPick={() => r.period && setPicked(r.id)} onEdit={() => edit(r)} />)}
              </tbody>
              {all && p.count > 2 && (
                <tfoot><tr><th>{t('Since {date}', { date: dateText(all.from, p.tz) })}</th>{showZones && <><th>{all.day == null ? '' : signed(all.day, 0)}</th><th>{all.night == null ? '' : signed(all.night, 0)}</th></>}
                  {showTotal && <th class={showZones ? 'opt' : ''}>{all.total_kwh == null ? '' : signed(all.total_kwh, 0)}</th>}
                  <th class="opt">{Math.round(all.kwh! * 10) / 10}</th><th class="opt">{all.inverter!.kwh.toFixed(1)}</th><th><Diff period={all} /></th>
                  <th class="opt">{all.cost?.toFixed(2)}</th><th class="opt" />{p.web.can_change && <th />}</tr></tfoot>
              )}
            </table>
          </div>
        </Card>
      )}
    </div>
  );
}

function Diff({ period }: { period: MeterReading['period'] }) {
  const j = judge(period);
  if (j.diff == null) return <span class="muted">{j.kind === 'reset' ? t('new meter') : '—'}</span>;
  return <span class={j.tone === 'warn' || j.tone === 'bad' ? `meter-${j.tone}` : ''}>{j.pct != null ? <><span class="meter-wide">{signed(j.diff)} · </span>{signed(j.pct)}%</> : signed(j.diff)}</span>;
}

function Row({ r, p, zones, total, on, onPick, onEdit }: {
  r: MeterReading; p: MeterPayload; zones: boolean; total: boolean; on: boolean; onPick: () => void; onEdit: () => void;
}) {
  const n = (v: number | null) => <td><strong>{v ?? '—'}</strong></td>;
  return (
    <tr class={on ? 'on' : ''} onClick={onPick} data-testid="meter-row">
      <td>{dateShort(r.at, p.tz)}<span class="meter-wide"> {yearOf(r.at, p.tz)}</span></td>{zones && <>{n(r.day)}{n(r.night)}</>}{total && <td class={zones ? 'opt' : ''}><strong>{r.total ?? '—'}</strong></td>}
      <td class="opt">{r.period?.kwh != null ? Math.round(r.period.kwh * 10) / 10 : ''}</td><td class="opt">{r.period?.inverter?.kwh.toFixed(1)}</td>
      <td>{r.period ? <Diff period={r.period} /> : <span class="muted">{t('first reading')}</span>}</td>
      <td class="opt">{r.period?.cost?.toFixed(2)}</td>
      <td class="opt">{r.sent ? <span class="meter-ok">{t('sent {date}', { date: new Date(`${r.sent}T12:00:00Z`).toLocaleDateString(locale(), { day: 'numeric', month: 'numeric' }) })}</span> : <span class="muted">{t('not sent')}</span>}</td>
      {p.web.can_change && <td><button type="button" class="link" onClick={(e) => { e.stopPropagation(); onEdit(); }} data-testid="meter-edit">{t('Edit')}</button></td>}
    </tr>
  );
}

/** The comparison before saving, or what looks like a typo. */
function Review({ res, p, busy, onSave, onBack }: { res: MeterCheck; p: MeterPayload; busy: boolean; onSave: () => void; onBack: () => void }) {
  const problem = entryProblem(res);
  if (problem) {
    const x = problemText(problem);
    return (
      <div class="confirm outcome-warn meter-review" role="dialog" data-testid="meter-problem">
        <div class="confirm-title">{x.ask}</div><div class="confirm-summary">{x.title}</div><div class="setting-hint">{x.text}</div>
        <div class="confirm-actions">
          <button type="button" class="btn btn-primary" disabled={busy} onClick={onBack}>{t('Correct it')}</button>
          <button type="button" class="btn" disabled={busy} onClick={onSave} data-testid="meter-save-anyway">{t('Save anyway')}</button>
        </div>
      </div>
    );
  }
  const per = res.period, offset = per ? null : totalOffset(res.reading);
  return (
    <div class="confirm outcome-ok meter-review" role="dialog" data-testid="meter-review">
      {per && res.previous ? (
        <>
          <div class="confirm-title">{t('Since {date}', { date: dateText(res.previous.at, p.tz) })}</div>
          <div class="confirm-summary">{per.kwh == null ? t('Nothing to compare') : `${kwhText(per.kwh)}${per.cost != null ? ` · ${money(per.cost, p.currency)}` : ''}`}</div>
          <CompareTable p={per} />
        </>
      ) : <><div class="confirm-title">{t('The first reading')}</div><div class="setting-hint">{t('The next one will be compared with it.')}</div></>}
      {offset != null && <div class="setting-hint">{t('Day and night make {v} together, not the total. That is normal if the meter once counted at one price; otherwise check the numbers.', { v: whole(offset) })}</div>}
      <div class="confirm-actions">
        <button type="button" class="btn btn-primary" disabled={busy} onClick={onSave} data-testid="meter-save">{busy ? t('Saving…') : t('Save')}</button>
        <button type="button" class="btn" disabled={busy} onClick={onBack}>{t('Back')}</button>
      </div>
    </div>
  );
}
