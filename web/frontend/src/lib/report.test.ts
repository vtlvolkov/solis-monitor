import { describe, expect, it } from 'vitest';
import { hourLabel, reportStatus, type ReportPayload } from './report';

const p: ReportPayload = { enabled: true, hour: 9, next_at: '2026-12-28T09:00:00+02:00', telegram: true, web: { can_change: true, reason: null } };

describe('weekly report', () => {
  it('says when the next one goes out, in the site’s time whatever the browser’s zone', () => {
    expect(reportStatus(p).tone).toBe('ok');
    expect(reportStatus(p).text).toMatch(/28/);
    expect(reportStatus(p).text).toMatch(/09:00$/);
  });
  it('says when it is off or cannot be sent', () => {
    expect(reportStatus({ ...p, enabled: false, next_at: null })).toEqual({ tone: 'muted', text: 'Off' });
    expect(reportStatus({ ...p, telegram: false }).tone).toBe('warn');
    expect(reportStatus({ ...p, telegram: null }).tone).toBe('ok');          // the poller is restarting: not a reason to warn
  });
  it('writes hours as the clock does', () => {
    expect([hourLabel(0), hourLabel(9), hourLabel(23)]).toEqual(['00:00', '09:00', '23:00']);
  });
});
