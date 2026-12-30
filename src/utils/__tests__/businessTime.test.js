import { describe, expect, it } from 'vitest';
import {
  addBusinessCalendarDays,
  businessDateKeyToStart,
  formatBusinessInstant,
  formatBusinessInstantForDisplay,
  getBusinessInstantDateTimeValue,
  getBusinessInstantStatus,
  getBusinessDateKey,
  startOfBusinessDay
} from '../businessTime';

describe('business time', () => {
  it.each([
    ['America/Merida', '2026-11-18T06:00:00.000Z'],
    ['UTC', '2026-11-18T00:00:00.000Z'],
    ['America/Tijuana', '2026-11-18T08:00:00.000Z']
  ])('starts a business calendar day in %s', (timeZone, expected) => {
    const value = new Date('2026-11-18T15:00:00.000Z');
    expect(startOfBusinessDay(value, timeZone).toISOString()).toBe(expected);
    expect(businessDateKeyToStart('2026-11-18', timeZone).toISOString()).toBe(expected);
  });

  it('uses calendar day boundaries across a daylight saving transition', () => {
    const start = businessDateKeyToStart('2026-03-08', 'America/New_York');
    const nextStart = addBusinessCalendarDays(start, 1, 'America/New_York');
    expect(start.toISOString()).toBe('2026-03-08T05:00:00.000Z');
    expect(nextStart.toISOString()).toBe('2026-03-09T04:00:00.000Z');
    expect(nextStart.getTime() - start.getTime()).toBe(23 * 60 * 60 * 1000);
  });

  it('formats one immutable instant using the configured business timezone', () => {
    const instant = '2026-11-18T09:30:00.000Z';
    const expected = new Intl.DateTimeFormat('es-MX', { timeZone: 'America/Merida' }).format(new Date(instant));
    expect(formatBusinessInstant(instant, 'America/Merida')).toBe(expected);
    expect(formatBusinessInstant(instant, 'not-a-timezone')).toBe(
      new Intl.DateTimeFormat('es-MX').format(new Date(instant))
    );
  });

  it('shows a complete instant in the business timezone without relying on browser-local time', () => {
    const instant = '2026-12-08T21:58:04.000Z';
    expect(formatBusinessInstantForDisplay(instant, 'America/Merida')).toBe('08/12/2026, 15:58:04');
    expect(formatBusinessInstantForDisplay(instant, 'Asia/Tokyo')).toBe('09/12/2026, 06:58:04');
    expect(getBusinessInstantDateTimeValue(instant)).toBe(instant);
    expect(formatBusinessInstantForDisplay(Date.parse(instant), 'America/Merida')).toBe('08/12/2026, 15:58:04');
  });

  it('keeps date-only records as dates and does not invent a clock time', () => {
    expect(formatBusinessInstantForDisplay('2026-12-08', 'America/Merida')).toBe('08/12/2026');
    expect(getBusinessInstantDateTimeValue('2026-12-08')).toBe('2026-12-08');
    expect(formatBusinessInstantForDisplay('2026-02-30', 'America/Merida')).toBeNull();
  });

  it('distinguishes missing, invalid, future and valid timestamps', () => {
    const now = Date.parse('2026-12-08T21:58:04.000Z');
    expect(getBusinessInstantStatus(null, now)).toBe('missing');
    expect(getBusinessInstantStatus('', now)).toBe('missing');
    expect(getBusinessInstantStatus('2026-12-08', now)).toBe('valid');
    expect(getBusinessInstantStatus('not-a-timestamp', now)).toBe('invalid');
    expect(getBusinessInstantStatus('2026-02-30', now)).toBe('invalid');
    expect(getBusinessInstantStatus('2026-02-30T21:58:04.000Z', now)).toBe('invalid');
    expect(formatBusinessInstantForDisplay('2026-02-30T21:58:04.000Z', 'America/Merida')).toBeNull();
    expect(getBusinessInstantStatus('2026-12-08T21:58:05.000Z', now)).toBe('future');
    expect(getBusinessInstantStatus('2026-12-08T21:58:04.000Z', now)).toBe('valid');
  });

  it('groups transaction instants under the business calendar date', () => {
    expect(getBusinessDateKey('2026-11-18T05:30:00.000Z', 'America/Merida')).toBe('2026-11-17');
    expect(getBusinessDateKey('2026-11-18T05:30:00.000Z', 'UTC')).toBe('2026-11-18');
  });
});
