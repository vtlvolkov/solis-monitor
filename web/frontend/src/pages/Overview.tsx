import { useState } from 'preact/hooks';
import { BatteryCard, Card, ErrorBanner, Header, Skeleton, TodayRow } from '../components/common';
import { CostCard, GridCard, ScheduleCard, StatusChips, type CostPayload } from '../components/OverviewCards';
import { OutageCard } from '../components/OutageCard';
import { NightPlanCard, NightSavingsCard } from '../components/NightCards';
import { BatteryRuntimeCard } from '../components/BatteryRuntimeCard';
import type { RuntimePayload } from '../lib/batteryRuntime';
import { OutageMonthCard } from '../components/OutageMonthCard';
import { ScheduleCheckCard } from '../components/ScheduleCheckCard';
import type { NightPayload } from '../lib/night';
import { ForecastCard } from '../components/ForecastCard';
import type { ForecastPayload } from '../lib/forecast';
import { BatteryHealthCard, LoadHeatmapCard, PowerTodayCard, RecentEventsCard, SelfSufficiencyCard } from '../components/MoreCards';
import { AddCardsDialog, EditBar, FlowPicker, LayoutColumns, useLayoutEditor, useSavedLayout } from '../components/OverviewEditor';
import type { OutagePayload } from '../lib/outages';
import type { SettingsPayload } from '../lib/settings';
import { GaugeBars } from '../components/GaugeBars';
import { Runtime, useFullCharge } from '../components/Runtime';
import { PowerFlow } from '../components/PowerFlow';
import type { HistoryPayload } from '../lib/api';
import type { DeviceInfo } from '../lib/devices';
import { DEFAULT_FLOW } from '../lib/flowStyle';
import { ago, clockTime, power } from '../lib/format';
import { t } from '../lib/i18n';
import { addCard, defaultLayout, onPage } from '../lib/layout';
import type { LiveState } from '../lib/live';
import { usePoll, type EventsPayload } from '../lib/poll';
import { formatHours, gridLost, runtimeHours, runtimeLoad } from '../lib/runtime';
import { MeterCard } from '../components/MeterCards';
import type { MeterPayload } from '../lib/meter';
import type { CheckPayload } from '../lib/scheduleCheck';
import type { CalendarPayload } from '../lib/day';

export function Overview({ live, now }: { live: LiveState; now: number }) {
  const fields = live.data?.fields ?? null;
  const hasPoint = !!live.data?.time;
  const info = usePoll<DeviceInfo>('/api/devices', 60_000).data;
  const events = usePoll<EventsPayload>('/api/events?days=7', 60_000).data;
  const planned = usePoll<OutagePayload>('/api/outage-schedule', 300_000);
  const outagesByDefault = planned.data?.show ?? false;          // before the layout was ever saved: the card's own setting
  const solar = usePoll<ForecastPayload>('/api/forecast', 900_000);
  const forecastByDefault = !!(solar.data?.configured && solar.data.show);   // the same, once the forecast is set up
  const saved = useSavedLayout();
  const editor = useLayoutEditor(saved.layout ?? defaultLayout(outagesByDefault, forecastByDefault), saved.flow, outagesByDefault, saved.reload, forecastByDefault);
  const [adding, setAdding] = useState(false);
  const layout = editor.edit?.layout ?? saved.layout ?? defaultLayout(outagesByDefault, forecastByDefault);
  const shown = onPage(layout);

  // Each card's data is asked for only while the card is on the page.
  const has = (id: string) => shown.has(id);
  const vmin = usePoll<HistoryPayload>(has('grid') ? '/api/history?fields=grid_voltage&range=24h&every=1h&agg=min' : null, 300_000).data;
  const vmax = usePoll<HistoryPayload>(has('grid') ? '/api/history?fields=grid_voltage&range=24h&every=1h&agg=max' : null, 300_000).data;
  const sched = usePoll<SettingsPayload>(has('schedule') || has('gauges') ? '/api/schedule' : null, 120_000);
  const cost = usePoll<CostPayload>(has('cost') || has('flow') ? '/api/cost' : null, 300_000).data;
  const night = usePoll<NightPayload>(has('nightsavings') || has('nightplan') ? '/api/night-charging' : null, 300_000);
  const runtime = usePoll<RuntimePayload>(has('runtime') ? '/api/battery-runtime' : null, 120_000);
  const monthEvents = usePoll<EventsPayload>(has('outagestats') ? '/api/events?days=62' : null, 300_000).data;
  const calendar = usePoll<CalendarPayload>(has('outagestats') ? '/api/events/calendar' : null, 3_600_000);
  const check = usePoll<CheckPayload>(has('schedulecheck') ? '/api/outage-schedule/check' : null, 600_000);
  const meter = usePoll<MeterPayload>(has('meter') ? '/api/meter?limit=1' : null, 300_000);
  const fullIn = useFullCharge(fields, info);
  const load = runtimeLoad(fields);
  const outage = hasPoint && (gridLost(fields) || !!events?.outage_now);
  const since = events?.outage_now?.start;
  const floor = info?.backup.floor_pct;
  const h = runtimeHours(fields?.battery_soc, floor, info?.battery.capacity_kwh, load);

  const render = (id: string) => {
    switch (id) {
      case 'flow': {
        const diagram = <PowerFlow look={editor.edit?.flow ?? saved.flow} fields={fields ?? {}} now={now} outage={outage}
                                   floor={floor} planned={planned.data} cost={cost} solar={solar.data} />;
        return <div class="diagram-wrap">{fields ? diagram : live.error ? <div class="diagram-error">{diagram}</div> : <Skeleton h={420} />}</div>;
      }
      case 'battery':
        return fields ? <BatteryCard fields={fields} fullIn={fullIn} extra={<Runtime live={live} info={info} />} />
          : <Card title="Battery"><Skeleton h={56} /></Card>;
      case 'gauges': return <GaugeBars fields={fields} settings={sched.data} error={sched.error} />;
      case 'grid': return <GridCard f={fields} events={events} vmin={vmin} vmax={vmax} />;
      case 'outages': return <OutageCard o={planned.data} error={planned.error} now={now} />;
      case 'schedule': return <ScheduleCard s={sched.data} error={sched.error} />;
      case 'today': return fields ? <TodayRow fields={fields} /> : <Card title="Today"><Skeleton h={96} /></Card>;
      case 'cost': return <CostCard c={cost} />;
      case 'power': return <PowerTodayCard />;
      case 'selfsufficiency': return <SelfSufficiencyCard fields={fields} />;
      case 'events': return <RecentEventsCard events={events} />;
      case 'health': return <BatteryHealthCard fields={fields} info={info} />;
      case 'heatmap': return <LoadHeatmapCard />;
      case 'forecast': return <ForecastCard p={solar.data} error={solar.error} fields={fields} now={now} />;
      case 'nightsavings': return <NightSavingsCard p={night.data} error={night.error} />;
      case 'nightplan': return <NightPlanCard p={night.data} error={night.error} />;
      case 'runtime': return <BatteryRuntimeCard p={runtime.data} error={runtime.error} />;
      case 'outagestats': return <OutageMonthCard events={calendar.data || calendar.error ? monthEvents : null} firstDay={calendar.data?.first_day ?? null} now={now} />;
      case 'schedulecheck': return <ScheduleCheckCard p={check.data} error={check.error} />;
      case 'meter': return <MeterCard p={meter.data} error={meter.error} />;
      default: return null;
    }
  };

  const customize = (
    <button type="button" class="link" onClick={editor.start} disabled={editor.state.busy || !!editor.edit} data-testid="customize">
      {t('Customize')}
    </button>
  );

  return (
    <div class="page overview">
      <Header live={live} now={now} extra={editor.edit ? undefined : customize} />
      {hasPoint && <StatusChips f={fields} info={info} lost={outage} />}
      {live.error && <ErrorBanner message={live.error} stale={hasPoint} />}
      {outage && (
        <div class="banner banner-bad outage-banner" role="alert" data-testid="outage-banner">
          <strong>{since ? t('Grid outage since {time} ({ago})', { time: clockTime(since), ago: ago((now - Date.parse(since)) / 1000) }) : t('Grid outage')}</strong>
          <span>{t('Running on battery')} · {fields?.battery_soc == null ? '--' : Math.round(fields.battery_soc) + '%'} ·
            {' '}{t('≈ {h} left at {load}', { h: formatHours(h), load: power(load) })}</span>
        </div>
      )}
      {live.data && !hasPoint && !live.error && (
        <div class="banner" role="status" data-testid="empty">{t('No data in InfluxDB yet. Is the poller running?')}</div>
      )}
      {!editor.edit && editor.state.error && (
        <div class="banner" role="alert">
          <strong>{t(editor.state.error)}</strong>
          {editor.state.signIn && <button type="button" class="link" onClick={editor.start}>{t('Sign in')}</button>}
          <button type="button" class="link" onClick={editor.dismiss}>{t('Close')}</button>
        </div>
      )}
      {editor.edit && (
        <EditBar edit={editor.edit} state={editor.state} outages={outagesByDefault} forecast={forecastByDefault} onAdd={() => setAdding(true)}
                 onReset={() => { editor.set(defaultLayout(outagesByDefault, forecastByDefault)); editor.setFlow(DEFAULT_FLOW); }} onCancel={editor.cancel} onSave={editor.save} />
      )}
      {!editor.edit && !shown.size && (
        <div class="banner" role="status">{t('The Overview has no cards. Press Customize to add some.')}</div>
      )}
      <LayoutColumns layout={layout} editing={!!editor.edit} onChange={editor.set} render={render}
                     options={(id) => (id === 'flow' && editor.edit ? <FlowPicker value={editor.edit.flow} onChange={editor.setFlow} /> : null)} />
      {adding && editor.edit && (
        <AddCardsDialog layout={layout} onClose={() => setAdding(false)}
                        onAdd={(id) => { editor.set(addCard(layout, id)); setAdding(false); scrollToCard(id); }} />
      )}
    </div>
  );
}

/** After adding: bring the new card into view and flash it once. */
function scrollToCard(id: string) {
  requestAnimationFrame(() => {
    const el = document.querySelector<HTMLElement>(`[data-card="${id}"]`);
    if (!el) return;
    el.scrollIntoView({ block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
    el.classList.add('flash');
    setTimeout(() => el.classList.remove('flash'), 1600);
  });
}
