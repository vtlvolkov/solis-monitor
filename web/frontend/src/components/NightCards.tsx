// The two night-charging Overview cards, both from /api/night-charging (web/backend/app/night.py does the arithmetic).
// Battery savings: what charging at the night rate and using it in the day zone saved.
// Night charge plan: how far to charge tonight to get through the next day zone. Advice only: it changes nothing.
import { t, unit } from '../lib/i18n';
import { goTo } from '../lib/nav';
import { cycleRow, dayLabel, missingText, planHeadline, shortDate, type NightPayload } from '../lib/night';
import { Card, Skeleton } from './common';

const money = (v: number | null | undefined, cur: string, d = 2) => (v == null ? '--' : `${v.toFixed(d)} ${cur}`);
const link = (label: string, view: string, tab?: string) => (
  <button type="button" class="link" onClick={() => goTo(view, tab ? { tab } : {})}>{t(label)}</button>
);

function NeedsTariff() {
  return (
    <div class="setting-hint" data-testid="night-unconfigured">
      {t('This card needs a two-zone tariff (day and night prices).')} {link('Set up', 'settings', 'general')}
    </div>
  );
}

export function NightSavingsCard({ p, error }: { p: NightPayload | null; error?: string | null }) {
  if (!p) return <Card title="Battery savings">{error ? <div class="setting-hint">{t(error)}</div> : <Skeleton h={160} />}</Card>;
  if (!p.configured || !p.savings) return <Card title="Battery savings"><NeedsTariff /></Card>;
  const { savings: s, tariff: tf } = p;
  const cur = tf.currency;
  const diff = tf.day != null && tf.night != null ? tf.day - tf.night : null;
  const max = Math.max(...s.days.map((d) => d.saved), 0.01);
  return (
    <Card title="Battery savings" class="night-card" aside={link('History', 'cost')}>
      <div class="cost-grid" data-testid="night-savings">
        <div><span class="cost-label">{t('Today')}</span><span class="cost-value good">{money(s.today.saved, cur)}</span>
          <span class="cost-sub">{t('{kwh} kWh moved to the night rate', { kwh: s.today.shifted_kwh.toFixed(1) })}</span></div>
        <div><span class="cost-label">{t('This month')}</span><span class="cost-value good">{money(s.month.saved, cur)}</span>
          <span class="cost-sub">{t('{kwh} kWh moved to the night rate', { kwh: s.month.shifted_kwh.toFixed(1) })}</span></div>
      </div>
      <div class="ns-bars" role="img" aria-label={t('Saved per day, last 14 days')}>
        {s.days.map((d, i) => (
          <span key={d.date} class={i === s.days.length - 1 ? 'today' : ''} style={{ height: `${Math.max(4, (Math.max(0, d.saved) / max) * 100)}%` }}
                title={`${shortDate(d.date)}: ${money(d.saved, cur)}`} />
        ))}
      </div>
      <div class="ns-axis"><span>{t('14 days ago')}</span><span>{t('today')}</span></div>
      <dl class="kv kv-compact">
        <div><dt>{t('Charged at the night rate last night')}</dt><dd>{s.today.charged_night_kwh.toFixed(1)} {unit('kWh')}</dd></div>
        <div><dt>{t('Used from the battery in the day zone')}</dt><dd>{s.today.shifted_kwh.toFixed(1)} {unit('kWh')}</dd></div>
        {diff != null && <div><dt>{t('Day rate minus night rate')}</dt><dd>{money(diff, cur)}/{unit('kWh')}</dd></div>}
        {s.total.since && <div><dt>{t('Since {date}', { date: shortDate(s.total.since) })}</dt><dd class="good">{money(s.total.saved, cur, 0)}</dd></div>}
      </dl>
      <div class="setting-hint">
        {t('Battery energy used in the day zone, up to what was charged at night, at the day price, less what charging it cost at the night price ({loss}% lost in the battery).',
          { loss: Math.round((1 - s.efficiency) * 100) })}
      </div>
    </Card>
  );
}

export function NightPlanCard({ p, error }: { p: NightPayload | null; error?: string | null }) {
  if (!p) return <Card title="Night charge plan">{error ? <div class="setting-hint">{t(error)}</div> : <Skeleton h={160} />}</Card>;
  if (!p.configured) return <Card title="Night charge plan"><NeedsTariff /></Card>;
  const pl = p.plan;
  if (!pl) return <Card title="Night charge plan"><div class="setting-hint" data-testid="night-plan-missing">{missingText(p.plan_missing ?? null)}</div></Card>;
  const cur = p.tariff.currency;
  const pos = (soc: number) => ({ left: `${Math.max(0, Math.min(100, soc))}%` });
  const differs = pl.schedule_soc != null && pl.schedule_soc < pl.target_soc;
  const last = p.last ? cycleRow(p.last, p.today, pl.now_soc) : null;
  const need = { need: pl.day_need_kwh.toFixed(1), soc: pl.target_soc, give: pl.can_give_kwh.toFixed(1) };
  return (
    <Card title="Night charge plan" class="night-card" aside={link('Schedule', 'settings', 'schedule')}>
      <div class="np-head" data-testid="night-plan">
        <div class="np-target">{pl.target_soc}%</div>
        <div>
          <div class="now-title">{planHeadline(pl)}</div>
          <div class="setting-hint">{t('Night rate {start}–{end}, {price} {cur}/{u}', { start: pl.night_start, end: pl.night_end, price: p.tariff.night ?? '--', cur, u: unit('kWh') })}</div>
        </div>
      </div>
      <div class="np-scale">
        <div class="np-track">
          <span class="np-floor" style={{ width: `${pl.floor_soc}%` }} />
          <span class="np-fill" style={{ left: `${pl.floor_soc}%`, width: `${Math.max(0, pl.target_soc - pl.floor_soc)}%` }} />
          {pl.now_soc != null && <span class="np-now" style={pos(pl.now_soc)} />}
          {pl.schedule_soc != null && <span class="np-mark sched" style={pos(pl.schedule_soc)} />}
          {pl.outage && <span class="np-mark outage" style={pos(pl.outage.need_soc)} />}
        </div>
        <div class="np-labels">
          {pl.now_soc != null && <span style={pos(pl.now_soc)}>{t('now')} {pl.now_soc}%</span>}
          <span style={pos(pl.target_soc)} class="strong">{pl.target_soc}%</span>
        </div>
        <div class="np-legend">
          <span><i class="floor" />{t('floor')} {pl.floor_soc}%</span>
          {pl.schedule_soc != null && <span><i class="sched" />{t('schedule {soc}%', { soc: pl.schedule_soc })}</span>}
          {pl.outage && <span><i class="outage" />{t('outage needs {soc}%', { soc: pl.outage.need_soc })}</span>}
        </div>
      </div>
      <div class={`rate-now ${pl.enough ? 'ok' : 'short'}`} data-testid="night-plan-need">
        <span class="now-dot" />
        <span>{pl.enough
          ? t('The next day zone usually needs {need} kWh; {soc}% gives {give} kWh above the floor.', need)
          : t('The next day zone usually needs {need} kWh; even {soc}% gives only {give} kWh above the floor.', need)}</span>
      </div>
      <dl class="kv kv-compact">
        {pl.schedule_soc != null && (
          <div><dt>{t('Your schedule now charges to')}</dt><dd class={differs ? 'warn' : ''}>{pl.schedule_soc}%</dd></div>
        )}
        {last && <div><dt>{last.label}</dt><dd>{last.value}</dd></div>}
        {p.last && p.last.bought_day_kwh > 0 && (
          <div><dt>{t('Bought at the day rate after that')}</dt><dd>{p.last.bought_day_kwh.toFixed(1)} {unit('kWh')} · {money(p.last.bought_day_cost, cur)}</dd></div>
        )}
        {pl.outage && (
          <div><dt>{t('Planned outage {date} {start}–{end}', { start: pl.outage.start, end: pl.outage.end, date: dayLabel(pl.outage.date, p.today) })}</dt>
            <dd>{t('needs {soc}% at its start', { soc: pl.outage.need_soc })}</dd></div>
        )}
      </dl>
      <div class="setting-hint">{t('A suggestion only: nothing is changed on the inverter. Set the charge target in Settings → Schedule.')}</div>
    </Card>
  );
}
