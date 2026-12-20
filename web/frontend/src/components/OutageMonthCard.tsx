// Outages this month (Overview card): from /api/events, summed in lib/outageMonth.ts.
import { duration } from '../lib/day';
import { locale, t, tp } from '../lib/i18n';
import { goTo } from '../lib/nav';
import { outageMonth } from '../lib/outageMonth';
import type { EventsPayload } from '../lib/poll';
import { Card, Skeleton } from './common';

const dayOf = (iso: string) => new Date(iso).toLocaleDateString(locale(), { day: 'numeric', month: 'short' });

export function OutageMonthCard({ events, now }: { events: EventsPayload | null; now: number }) {
  if (!events) return <Card title="Outages this month"><Skeleton h={180} /></Card>;
  const m = outageMonth(events.outages, now);
  const prev = outageMonth(events.outages, now, -1);
  const today = new Date(now).getDate() - 1;
  const max = Math.max(3600, ...m.perDay);
  const monthName = new Date(now).toLocaleDateString(locale(), { month: 'long' });
  return (
    <Card title="Outages this month" class="om-card" aside={<button type="button" class="link" onClick={() => goTo('events')}>{t('Events')}</button>}>
      <div class="om-stats" data-testid="outage-month">
        <div><span class="cost-label">{t('Outages')}</span><span class="cost-value">{m.count}</span>
          <span class="cost-sub">{m.ongoing ? t('one is going on now') : monthName}</span></div>
        <div><span class="cost-label">{t('Without grid')}</span><span class="cost-value">{duration(m.seconds)}</span>
          <span class="cost-sub">{t('{pct}% of the month so far', { pct: Math.round((m.seconds / ((now - new Date(new Date(now).getFullYear(), new Date(now).getMonth(), 1).getTime()) / 1000)) * 100) })}</span></div>
        <div><span class="cost-label">{t('Longest')}</span><span class="cost-value">{m.longest ? duration(Math.round(m.longest.seconds)) : '—'}</span>
          <span class="cost-sub">{m.longest ? dayOf(m.longest.start) : ' '}</span></div>
        <div><span class="cost-label">{t('Lowest battery')}</span><span class={`cost-value ${m.lowest && m.lowest.soc <= 25 ? 'warn' : ''}`}>{m.lowest ? `${Math.round(m.lowest.soc)}%` : '—'}</span>
          <span class="cost-sub">{m.lowest ? dayOf(m.lowest.start) : ' '}</span></div>
      </div>
      <div class="om-days" role="img" aria-label={t('Hours without grid per day')}>
        {m.perDay.map((s, i) => (
          <span key={i} class={i > today ? 'future' : i === today ? 'today' : ''} title={`${i + 1}: ${duration(Math.round(s))}`}>
            <b style={{ height: `${s ? Math.max(6, (s / max) * 100) : 0}%` }} />
          </span>
        ))}
      </div>
      <div class="ns-axis"><span>1</span><span>{m.perDay.length}</span></div>
      <div class="setting-hint om-prev">
        {t('Last month: {n} {outages}, {dur} without grid', { n: prev.count, outages: tp(prev.count, 'outage|outages'), dur: duration(prev.seconds) })}
      </div>
    </Card>
  );
}
