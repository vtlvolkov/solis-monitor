// Outages this month (Overview card): from /api/events?days=62, summed in lib/outageMonth.ts.
import { duration } from '../lib/day';
import { locale, t } from '../lib/i18n';
import { goTo } from '../lib/nav';
import { outageMonth, type OutageMonth } from '../lib/outageMonth';
import type { EventsPayload } from '../lib/poll';
import { Card, Skeleton } from './common';
import { OutageBars } from './OutageBars';

const dayOf = (iso: string) => new Date(iso).toLocaleDateString(locale(), { day: 'numeric', month: 'short' });

function perDayLine(m: OutageMonth): string {
  if (m.perDay == null) return '';
  const p = { dur: duration(Math.round(m.perDay)), prev: duration(Math.round(m.prevPerDay ?? 0)), pct: Math.abs(m.changePct ?? 0) };
  if (m.changePct == null) return t('{dur} without grid per day on average', p);
  if (m.changePct === 0) return t('{dur} without grid per day, the same as last month', p);
  return m.changePct > 0 ? t('{dur} without grid per day, {pct}% more than last month ({prev})', p) : t('{dur} without grid per day, {pct}% less than last month ({prev})', p);
}

/** `events` reaches back to the 1st of last month; `firstDay` is the date of the oldest reading. */
export function OutageMonthCard({ events, firstDay, now }: { events: EventsPayload | null; firstDay: string | null; now: number }) {
  if (!events) return <Card title="Outages this month"><Skeleton h={340} /></Card>;
  const m = outageMonth(events.outages, now, firstDay);
  const monthName = new Date(now).toLocaleDateString(locale(), { month: 'long' });
  return (
    <Card title="Outages this month" class="om-card" aside={<button type="button" class="link" onClick={() => goTo('events')}>{t('Events')}</button>}>
      <div class="om-stats" data-testid="outage-month">
        <div><span class="cost-label">{t('Outages')}</span><span class="cost-value">{m.count}</span>
          <span class="cost-sub">{m.ongoing ? t('one is going on now') : monthName}</span></div>
        <div><span class="cost-label">{t('Without grid')}</span><span class="cost-value">{duration(m.seconds)}</span>
          <span class="cost-sub">{t('{pct}% of the month so far', { pct: m.sharePct })}</span></div>
        <div><span class="cost-label">{t('Longest')}</span><span class="cost-value">{m.longest ? duration(Math.round(m.longest.seconds)) : '—'}</span>
          <span class="cost-sub">{m.longest ? dayOf(m.longest.start) : ' '}</span></div>
        <div><span class="cost-label">{t('Lowest battery')}</span><span class={`cost-value ${m.lowest && m.lowest.soc <= 25 ? 'warn' : ''}`}>{m.lowest ? `${Math.round(m.lowest.soc)}%` : '—'}</span>
          <span class="cost-sub">{m.lowest ? dayOf(m.lowest.end) : ' '}</span></div>
      </div>
      <OutageBars days={m.days} month onDay={(day) => goTo('events', { day })} />
      <div class="setting-hint om-prev" data-testid="outage-month-per-day">{perDayLine(m)}</div>
    </Card>
  );
}
