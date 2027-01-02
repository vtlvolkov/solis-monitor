// The supplier's grid meter: the Overview card, and the cards of the Grid meter page (pages/GridMeter.tsx).
import { useState } from 'preact/hooks';
import { copyText } from '../lib/clipboard';
import { money } from '../lib/cost';
import { t, unit } from '../lib/i18n';
import {
  dateText, dateTimeText, judge, kwhText, signed, sinceSent, supplierText, verdictShort, verdictText, whole,
  type MeterPayload, type MeterReading, type Numbers, type Period,
} from '../lib/meter';
import { goTo } from '../lib/nav';
import { Card, Skeleton } from './common';

/** Cost | Grid meter, on both pages. */
export function CostTabs({ on }: { on: 'cost' | 'meter' }) {
  return (
    <div class="seg" role="group" aria-label={t('Pages')}>
      <button type="button" class={on === 'cost' ? 'on' : ''} aria-pressed={on === 'cost'} onClick={() => goTo('cost')} data-testid="tab-cost">{t('Cost')}</button>
      <button type="button" class={on === 'meter' ? 'on' : ''} aria-pressed={on === 'meter'} onClick={() => goTo('meter')} data-testid="tab-meter">{t('Grid meter')}</button>
    </div>
  );
}

const registers = (r: Numbers): [string, number][] =>
  ([[t('Day'), r.day], [t('Night'), r.night], [t('Total'), r.total]] as [string, number | null][]).filter((x): x is [string, number] => x[1] != null);

export function MeterCard({ p, error }: { p: MeterPayload | null; error: string | null }) {
  const aside = (
    <button type="button" class="link" onClick={() => goTo('meter')} data-testid="meter-open">{p && !p.count ? t('Add reading') : t('Open')}</button>
  );
  if (!p) return <Card title="Grid meter" aside={aside}>{error ? <div class="setting-hint">{t(error)}</div> : <Skeleton h={130} />}</Card>;
  const last = p.readings[0];
  if (!last) return <Card title="Grid meter" aside={aside}><div class="setting-hint">{t('Type in what your electricity meter shows, and see whether it agrees with the inverter.')}</div></Card>;
  const now = p.now ? registers(p.now) : [];
  const shown = now.length ? now : registers(last);
  const date = dateText(last.at, p.tz), j = judge(last.period);
  return (
    <Card title="Grid meter" aside={aside}>
      <div class={`cost-grid meter-grid-${shown.length}`} data-testid="meter-card">
        {shown.map(([name, v]) => (
          <div key={name}><span class="cost-label">{now.length ? t('{name}, now', { name }) : name}</span>
            <span class="cost-value">{now.length ? '≈ ' : ''}{whole(v)}</span>
            <span class="cost-sub">{now.length ? t('{v} on {date}', { v: whole(registers(last).find(([n]) => n === name)?.[1] ?? 0), date }) : date}</span></div>
        ))}
      </div>
      <dl class="kv kv-compact">
        {last.period && <div><dt>{t('Against the inverter')}</dt><dd class={`meter-${j.tone}`}>{verdictShort(last.period)}</dd></div>}
        <div><dt>{t('Reading of {date}', { date })}</dt>
          <dd class={last.sent ? 'meter-ok' : 'meter-warn'}>{last.sent ? t('Sent to the supplier') : t('Not sent to the supplier yet')}</dd></div>
      </dl>
    </Card>
  );
}

/** The newest reading, ready to be given to the supplier: tap a number to copy just that one. */
export function SupplierCard({ p, busy, onSent }: { p: MeterPayload; busy: boolean; onSent: (sent: boolean) => void }) {
  const [copied, setCopied] = useState<string | null>(null);
  const [manual, setManual] = useState<string | null>(null);
  const r = p.readings[0], used = sinceSent(p.readings);
  const copy = async (what: string, text: string) => {
    const ok = await copyText(text);
    setCopied(ok ? what : null); setManual(ok ? null : text);
  };
  const usedOf: Record<string, number | null | undefined> = { [t('Day')]: used?.day, [t('Night')]: used?.night, [t('Total')]: used?.kwh };
  const regs = registers(r);
  return (
    <Card title="For the supplier" aside={<span class={`pill ${r.sent ? 'pill-ok' : 'pill-warn'}`} data-testid="meter-sent">{r.sent ? t('Sent {date}', { date: dateText(`${r.sent}T12:00:00Z`, 'UTC') }) : t('Not sent yet')}</span>}>
      <div class={`meter-read n${regs.length}`}>
        {regs.map(([name, v]) => (
          <button type="button" key={name} onClick={() => copy(name, whole(v))} title={t('Copy this number')}>
            <span>{name}</span><b>{whole(v)}</b>
            <span>{copied === name ? t('Copied') : usedOf[name] != null ? t('{v} used', { v: kwhText(usedOf[name]!) }) : ' '}</span>
          </button>
        ))}
      </div>
      <dl class="kv">
        <div><dt>{t('Read on')}</dt><dd>{dateTimeText(r.at, p.tz)}</dd></div>
        {used && <div><dt>{t('Used since {date}', { date: dateText(used.from, p.tz) })}</dt><dd>{kwhText(used.kwh)}{used.cost != null ? ` · ${money(used.cost, p.currency)}` : ''}</dd></div>}
      </dl>
      <div class="meter-acts">
        <button type="button" class="btn btn-primary" onClick={() => copy('all', supplierText(r))} data-testid="meter-copy">{copied === 'all' ? t('Copied') : t('Copy readings')}</button>
        {p.web.can_change && <button type="button" class="btn" disabled={busy} onClick={() => onSent(!r.sent)} data-testid="meter-mark">{r.sent ? t('Mark as not sent') : t('Mark as sent')}</button>}
      </div>
      {manual && <textarea class="meter-manual" readOnly rows={3} value={manual} aria-label={t('Copy readings')} onFocus={(e) => (e.target as HTMLTextAreaElement).select()} />}
    </Card>
  );
}

/** Meter, inverter and the difference, by zone. */
export function CompareTable({ p }: { p: Period }) {
  const inv = p.inverter, j = judge(p);
  if (p.kwh == null || !inv) return null;
  const tone = (on: boolean) => (on && (j.tone === 'warn' || j.tone === 'bad') ? `meter-${j.tone}` : '');
  const row = (name: string, a: number | null, b: number | null, sum = false) => a != null && b != null && (
    <tr class={sum ? 'sum' : ''}><td>{name}</td><td>{Math.round(a * 10) / 10}</td><td>{b.toFixed(1)}</td>
      <td class={tone(!sum || j.kind !== 'zones')}>{signed(a - b)}{sum && j.pct != null ? ` · ${signed(j.pct)}%` : ''}</td></tr>
  );
  return (
    <>
      <table class="meter-cmp" data-testid="meter-compare">
        <thead><tr><th>{unit('kWh')}</th><th>{t('Meter')}</th><th>{t('Inverter')}</th><th>{t('Difference')}</th></tr></thead>
        <tbody>{row(t('Day'), p.day, inv.day)}{row(t('Night'), p.night, inv.night)}{row(t('Total'), p.kwh, inv.kwh, true)}</tbody>
      </table>
      {inv.missing_h >= 1 && (
        <div class="setting-hint">{t('The inverter was not read for {h} h of this period.', { h: Math.round(inv.missing_h) })}
          {inv.unsplit_kwh > 0 ? ` ${t('{v} counted meanwhile are only in the total.', { v: kwhText(inv.unsplit_kwh) })}` : ''}</div>
      )}
    </>
  );
}

export function VerdictBox({ p, currency }: { p: Period | null; currency: string }) {
  const v = verdictText(p, currency), { tone } = judge(p);
  return <div class={`meter-verdict ${tone}`} data-testid="meter-verdict"><i /><div><strong>{v.title}</strong><span>{v.text}</span></div></div>;
}

/** The readings a chart can show: both sides counted. */
export const comparable = (rs: MeterReading[]): MeterReading[] => rs.filter((r) => r.period?.kwh != null && r.period.inverter);
