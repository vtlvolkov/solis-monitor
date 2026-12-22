// Schedule vs reality (Overview card): each day's planned outages, as last published before each was due to start, against the
// outages the inverter recorded. The poller keeps the schedule history and compares (poller/schedule_check.py).
import { t } from '../lib/i18n';
import { goTo } from '../lib/nav';
import { checkState, dayLabel, heldPct, signedMin, sinceLabel, verdictLine, type CheckPayload } from '../lib/scheduleCheck';
import { Card, Skeleton } from './common';

const pos = (m: number) => `${(m / 1440) * 100}%`;

export function ScheduleCheckCard({ p, error }: { p: CheckPayload | null; error?: string | null }) {
  if (!p) return <Card title="Schedule vs reality">{error ? <div class="setting-hint">{t(error)}</div> : <Skeleton h={220} />}</Card>;
  const state = checkState(p);
  if (state === 'off') {
    return (
      <Card title="Schedule vs reality">
        <div class="setting-hint">{t('Set up the planned outage schedule to compare it with when the power really went off.')}</div>
        <button type="button" class="link" onClick={() => goTo('settings', { tab: 'general' })}>{t('Set up')} →</button>
      </Card>
    );
  }
  if (state === 'waiting') {
    return (
      <Card title="Schedule vs reality">
        <div class="setting-hint" data-testid="schedule-check-waiting">
          {t('The schedule is kept from now on. The comparison appears after the first planned outage ends.')}
        </div>
      </Card>
    );
  }
  const pct = heldPct(p);
  const v = verdictLine(p);
  const tol = p.tolerance_min ?? 30;
  return (
    <Card title="Schedule vs reality" class="sc-card" aside={<button type="button" class="link" onClick={() => goTo('events')}>{t('Events')}</button>}>
      <div class="om-stats" data-testid="schedule-check">
        <div><span class="cost-label">{t('Schedule held')}</span><span class={`cost-value ${pct != null && pct < 70 ? 'warn' : ''}`}>{pct != null ? `${pct}%` : '—'}</span>
          <span class="cost-sub">{t('{held} of {planned} planned outages', { held: p.held ?? 0, planned: p.planned ?? 0 })}</span></div>
        <div><span class="cost-label">{t('Unplanned')}</span><span class="cost-value">{p.unplanned ?? 0}</span>
          <span class="cost-sub">{t('{h} h without grid outside the schedule', { h: ((p.unplanned_s ?? 0) / 3600).toFixed(1) })}</span></div>
        <div><span class="cost-label">{t('Power goes off')}</span><span class="cost-value">{p.start_delay_min != null ? signedMin(p.start_delay_min) : '—'}</span>
          <span class="cost-sub">{t('usually, against the planned start')}</span></div>
        <div><span class="cost-label">{t('Power comes back')}</span>
          <span class={`cost-value ${p.overrun_min != null && p.overrun_min > 15 ? 'warn' : ''}`}>{p.overrun_min != null ? signedMin(p.overrun_min) : '—'}</span>
          <span class="cost-sub">{t('usually, against the planned end')}</span></div>
      </div>
      {!!p.days?.length && (
        <div class="sc-days">
          <div class="sc-axis">{[0, 6, 12, 18, 24].map((h) => <span key={h} style={{ left: pos(h * 60) }}>{String(h).padStart(2, '0')}</span>)}</div>
          {p.days.map((d) => (
            <div key={d.date} class="sc-row">
              <span class="sc-date">{dayLabel(d.date)}</span>
              <div class="sc-track">
                {[6, 12, 18].map((h) => <i key={h} class="sc-tick" style={{ left: pos(h * 60) }} />)}
                {d.planned.map((s) => <span key={`p${s.start}`} class="sc-planned" style={{ left: pos(s.start), width: pos(s.end - s.start) }} />)}
                {d.actual.map((s) => <span key={`a${s.start}`} class="sc-actual" style={{ left: pos(s.start), width: pos(s.end - s.start) }} />)}
              </div>
            </div>
          ))}
        </div>
      )}
      <div class="np-legend sc-legend">
        <span><i class="sc-k planned" />{t('planned')}</span>
        <span><i class="sc-k actual" />{t('no grid')}</span>
      </div>
      {v && (
        <div class={`rate-now ${v.tone} sc-note`} data-testid="schedule-check-verdict"><span class="now-dot" /><span>{v.text}</span></div>
      )}
      <div class="setting-hint">
        {t('Since {date}: {n} days compared. Held means the power went off within {tol} minutes of the planned start.',
          { date: p.since ? sinceLabel(p.since) : '—', n: p.days_counted ?? 0, tol })}
      </div>
    </Card>
  );
}
