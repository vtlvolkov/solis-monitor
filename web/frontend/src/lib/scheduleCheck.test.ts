import { describe, expect, it } from 'vitest';
import { checkState, heldPct, signedMin, verdictLine, type CheckPayload } from './scheduleCheck';

const base: CheckPayload = {
  configured: true, group: '3.1', tolerance_min: 30, min_matches: 5, since: '2026-12-14', days_counted: 3,
  planned: 4, held: 3, missed: 1, unplanned: 0, unplanned_s: 0, start_delay_min: 10, overrun_min: 20, matched: 3,
  verdict_extra_min: null, days: [],
};

describe('schedule vs reality', () => {
  it('knows when there is nothing to show yet', () => {
    expect(checkState({ configured: false })).toBe('off');
    expect(checkState({ ...base, planned: 0, unplanned: 0, days: [{ date: '2026-12-20', planned: [{ start: 600, end: 720 }], actual: [] }] })).toBe('waiting');
    expect(checkState({ ...base, planned: 0, unplanned: 1 })).toBe('ready');
    expect(checkState(base)).toBe('ready');
  });
  it('gives the share that held and the usual lateness in words', () => {
    expect(heldPct(base)).toBe(75);
    expect(heldPct({ ...base, planned: 0 })).toBeNull();
    expect(signedMin(12)).toBe('12 min later');
    expect(signedMin(-5)).toBe('5 min earlier');
    expect(signedMin(0)).toBe('on time');
  });
  it('says whether the battery verdict counts the overrun yet', () => {
    expect(verdictLine(base)).toEqual({ tone: 'muted', text: 'Matched outages so far: 3 of 5. After that the battery verdict allows for late returns.' });
    expect(verdictLine({ ...base, matched: 7, verdict_extra_min: 20 })?.text).toBe('The battery verdict for planned outages now counts the usual 20 min overrun.');
    expect(verdictLine({ ...base, matched: 7, overrun_min: -5 })).toBeNull();        // the power comes back early: nothing to add
  });
});
