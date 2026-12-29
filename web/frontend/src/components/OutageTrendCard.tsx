// Power outages over the period chosen on the Events page: hours without grid per day, with a 7-day average.
// Click a bar to open that day.
import { duration } from '../lib/day';
import { locale, t } from '../lib/i18n';
import { outageTrend, type OutageTrend } from '../lib/outageTrend';
import type { EventsPayload } from '../lib/poll';
import { Card, Skeleton } from './common';
import { OutageBars } from './OutageBars';

const short = (d: string) => new Date(`${d}T12:00:00`).toLocaleDateString(locale(), { day: 'numeric', month: 'short' });

function Stats({ m, days }: { m: OutageTrend; days: number }) {
  const c = m.changePct;
  return (
    <div class="om-stats ot-stats" data-testid="outage-trend">
      <div><span class="cost-label">{t('Without grid per day')}</span><span class="cost-value">{m.perDay != null ? duration(Math.round(m.perDay)) : '—'}</span>
        <span class="cost-sub">{c == null ? t('on average') : c === 0 ? t('the same as the {n} days before', { n: days })
          : c > 0 ? t('{pct}% more than the {n} days before', { pct: c, n: days }) : t('{pct}% less than the {n} days before', { pct: -c, n: days })}</span></div>
      <div><span class="cost-label">{t('Worst day')}</span><span class="cost-value">{m.worst ? duration(Math.round(m.worst.seconds)) : '—'}</span>
        <span class="cost-sub">{m.worst ? short(m.worst.date) : ' '}</span></div>
      <div><span class="cost-label">{t('Days without outages')}</span><span class="cost-value">{m.clear}</span>
        <span class="cost-sub">{t('of {n} days', { n: m.known })}</span></div>
      <div><span class="cost-label">{t('Lowest battery')}</span><span class={`cost-value ${m.lowest && m.lowest.soc <= 25 ? 'warn' : ''}`}>{m.lowest ? `${Math.round(m.lowest.soc)}%` : '—'}</span>
        <span class="cost-sub">{m.lowest ? short(m.lowest.date) : ' '}</span></div>
    </div>
  );
}

/** `events` reaches back twice `days` (for the comparison); `firstDay` is the date of the oldest reading. */
export function OutageTrendCard({ events, error, days, firstDay, now, onDay }: {
  events: EventsPayload | null; error?: string | null; days: number; firstDay: string | null; now: number; onDay: (d: string) => void;
}) {
  const title = t('Power outages · last {n} days', { n: days });
  if (!events) return <Card title={title} class="ev-wide">{error ? <div class="setting-hint">{t(error)}</div> : <Skeleton h={300} />}</Card>;
  const m = outageTrend(events.outages, now, days, firstDay);
  return (
    <Card title={title} class="ev-wide">
      <Stats m={m} days={days} />
      <OutageBars days={m.days} avg={days > 7 ? m.avg7 : undefined} onDay={onDay} />
    </Card>
  );
}
