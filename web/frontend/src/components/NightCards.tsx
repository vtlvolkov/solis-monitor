// PROTOTYPE (mockup for review, not wired to a real endpoint yet): the two night-charging Overview cards.
// Battery savings: what charging at the night rate and using it in the day zone saved.
// Night charge plan: how far to charge tonight to get through tomorrow's day zone.
import { t, unit } from '../lib/i18n';
import { goTo } from '../lib/nav';
import { Card, Skeleton } from './common';

export interface NightPeriod { charged_night_kwh: number; shifted_kwh: number; saved: number }
export interface NightPayload {
  configured: boolean;
  currency: string;
  tariff: { day: number; night: number; night_start: string; night_end: string };
  savings: { today: NightPeriod; month: NightPeriod; total: { saved: number; since: string }; days: { date: string; saved: number }[] };
  plan: {
    target_soc: number; now_soc: number; floor_soc: number; max_soc: number; schedule_soc: number | null;
    day_need_kwh: number; can_give_kwh: number; capacity_kwh: number;
    yesterday: { charged_to: number; ran_out_at: string | null; bought_day_kwh: number; bought_day_cost: number };
    outage: { date: string; start: string; end: string; need_soc: number } | null;
  };
}

const money = (v: number, cur: string, d = 2) => `${v.toFixed(d)} ${cur}`;
const link = (label: string, view: string) => <button type="button" class="link" onClick={() => goTo(view)}>{t(label)}</button>;

export function NightSavingsCard({ p }: { p: NightPayload | null }) {
  if (!p) return <Card title="Battery savings"><Skeleton h={160} /></Card>;
  const { savings: s, tariff: tf, currency: cur } = p;
  const diff = tf.day - tf.night;
  const max = Math.max(...s.days.map((d) => d.saved), 0.01);
  return (
    <Card title="Battery savings" class="night-card" aside={link('History', 'cost')}>
      <div class="cost-grid">
        <div><span class="cost-label">{t('Today')}</span><span class="cost-value good">{money(s.today.saved, cur)}</span>
          <span class="cost-sub">{t('{kwh} kWh moved to the night rate', { kwh: s.today.shifted_kwh.toFixed(1) })}</span></div>
        <div><span class="cost-label">{t('This month')}</span><span class="cost-value good">{money(s.month.saved, cur)}</span>
          <span class="cost-sub">{t('{kwh} kWh moved to the night rate', { kwh: s.month.shifted_kwh.toFixed(1) })}</span></div>
      </div>
      <div class="ns-bars" aria-label={t('Saved per day, last 14 days')}>
        {s.days.map((d, i) => (
          <span key={d.date} class={i === s.days.length - 1 ? 'today' : ''} style={{ height: `${Math.max(4, (d.saved / max) * 100)}%` }}
                title={`${d.date}: ${money(d.saved, cur)}`} />
        ))}
      </div>
      <div class="ns-axis"><span>{t('14 days ago')}</span><span>{t('today')}</span></div>
      <dl class="kv kv-compact">
        <div><dt>{t('Charged at the night rate today')}</dt><dd>{s.today.charged_night_kwh.toFixed(1)} {unit('kWh')}</dd></div>
        <div><dt>{t('Used from the battery in the day zone')}</dt><dd>{s.today.shifted_kwh.toFixed(1)} {unit('kWh')}</dd></div>
        <div><dt>{t('Day rate minus night rate')}</dt><dd>{money(diff, cur)}/{unit('kWh')}</dd></div>
        <div><dt>{t('Since {date}', { date: s.total.since })}</dt><dd class="good">{money(s.total.saved, cur, 0)}</dd></div>
      </dl>
    </Card>
  );
}

export function NightPlanCard({ p }: { p: NightPayload | null }) {
  if (!p) return <Card title="Night charge plan"><Skeleton h={160} /></Card>;
  const { plan: pl, tariff: tf, currency: cur } = p;
  const enough = pl.can_give_kwh >= pl.day_need_kwh;
  const pos = (soc: number) => ({ left: `${soc}%` });
  const differs = pl.schedule_soc != null && pl.schedule_soc !== pl.target_soc;
  return (
    <Card title="Night charge plan" class="night-card" aside={link('Schedule', 'settings')}>
      <div class="np-head">
        <div class="np-target">{pl.target_soc}%</div>
        <div>
          <div class="now-title">{t('Charge to {soc}% tonight', { soc: pl.target_soc })}</div>
          <div class="setting-hint">{t('Night rate {start}–{end}, {price} {cur}/{u}', { start: tf.night_start, end: tf.night_end, price: tf.night, cur, u: unit('kWh') })}</div>
        </div>
      </div>
      <div class="np-scale">
        <div class="np-track">
          <span class="np-floor" style={{ width: `${pl.floor_soc}%` }} />
          <span class="np-fill" style={{ left: `${pl.floor_soc}%`, width: `${pl.target_soc - pl.floor_soc}%` }} />
          <span class="np-now" style={pos(pl.now_soc)} />
          {pl.schedule_soc != null && <span class="np-mark sched" style={pos(pl.schedule_soc)} />}
          {pl.outage && <span class="np-mark outage" style={pos(pl.outage.need_soc)} />}
        </div>
        <div class="np-labels">
          <span style={pos(pl.now_soc)}>{t('now')} {pl.now_soc}%</span>
          <span style={pos(pl.target_soc)} class="strong">{pl.target_soc}%</span>
        </div>
        <div class="np-legend">
          <span><i class="floor" />{t('floor')} {pl.floor_soc}%</span>
          {pl.schedule_soc != null && <span><i class="sched" />{t('schedule {soc}%', { soc: pl.schedule_soc })}</span>}
          {pl.outage && <span><i class="outage" />{t('outage needs {soc}%', { soc: pl.outage.need_soc })}</span>}
        </div>
      </div>
      <div class={`rate-now ${enough ? 'ok' : 'short'}`}>
        <span class="now-dot" />
        <span>{t('Tomorrow’s day zone usually needs {need} kWh; {soc}% gives {give} kWh above the floor.', {
          need: pl.day_need_kwh.toFixed(1), soc: pl.target_soc, give: pl.can_give_kwh.toFixed(1) })}</span>
      </div>
      <dl class="kv kv-compact">
        {pl.schedule_soc != null && (
          <div><dt>{t('Your schedule now charges to')}</dt><dd class={differs ? 'warn' : ''}>{pl.schedule_soc}%</dd></div>
        )}
        <div><dt>{t('Yesterday')}</dt><dd>{pl.yesterday.ran_out_at
          ? t('charged to {soc}%, empty at {time}', { soc: pl.yesterday.charged_to, time: pl.yesterday.ran_out_at })
          : t('charged to {soc}%, lasted the day', { soc: pl.yesterday.charged_to })}</dd></div>
        {pl.yesterday.bought_day_kwh > 0 && (
          <div><dt>{t('Bought at the day rate after that')}</dt><dd>{pl.yesterday.bought_day_kwh.toFixed(1)} {unit('kWh')} · {money(pl.yesterday.bought_day_cost, cur)}</dd></div>
        )}
        {pl.outage && (
          <div><dt>{t('Planned outage {date} {start}–{end}', pl.outage)}</dt><dd>{t('needs {soc}% at its start', { soc: pl.outage.need_soc })}</dd></div>
        )}
      </dl>
      <div class="setting-hint">{t('A suggestion only: nothing is changed on the inverter. Set the charge target in Settings → Schedule.')}</div>
    </Card>
  );
}
