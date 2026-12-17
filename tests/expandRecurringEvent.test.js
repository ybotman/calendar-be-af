/**
 * Tests for expandRecurringEvent — TZ-aware RRULE expansion
 * RR-01: Correct weekday and wall-clock time across DST (Quinn regression gate)
 * RR-02: Edge cases — trailing semicolon, missing FREQ, null timezone, overrides
 */
'use strict';

const { expandRecurringEvent } = require('../src/utils/expandRecurringEvent');

const WIDE_START = new Date('2027-01-01T00:00:00Z');
const WIDE_END   = new Date('2027-12-31T23:59:59Z');

// Helper: get local weekday name + hour in given tz
function localInfo(date, tz) {
    return date.toLocaleString('en-US', {
        timeZone: tz,
        weekday: 'short',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false
    });
}

function localDate(date, tz) {
    return date.toLocaleString('en-CA', {
        timeZone: tz,
        year: 'numeric', month: '2-digit', day: '2-digit'
    }); // "YYYY-MM-DD"
}

// ── RR-01a: Jan series, no DST ────────────────────────────────────────────────
describe('RR-01a: Jan series BYDAY=TU in America/New_York (EST, no DST)', () => {
    const event = {
        _id: 'rr01a',
        startDate: new Date('2027-01-06T00:00:00Z'), // Jan 5 7PM EST
        recurrenceRule: 'FREQ=WEEKLY;BYDAY=TU;COUNT=4',
        isRepeating: true,
        appId: '1',
        venueTimezone: 'America/New_York'
    };

    let results;
    beforeAll(() => {
        results = expandRecurringEvent(event, WIDE_START, WIDE_END, 'America/New_York');
    });

    test('generates 4 occurrences', () => {
        expect(results).toHaveLength(4);
    });

    test('all occurrences are Tuesdays in Eastern time', () => {
        for (const r of results) {
            const info = localInfo(r.startDate, 'America/New_York');
            expect(info).toMatch(/^Tue/);
        }
    });

    test('all occurrences are at 7PM Eastern (19:00)', () => {
        for (const r of results) {
            const info = localInfo(r.startDate, 'America/New_York');
            expect(info).toContain('19:00');
        }
    });

    test('local dates are Jan 5, 12, 19, 26', () => {
        const expected = ['2027-01-05', '2027-01-12', '2027-01-19', '2027-01-26'];
        const actual   = results.map(r => localDate(r.startDate, 'America/New_York'));
        expect(actual).toEqual(expected);
    });

    test('UTC representations are Jan 6, 13, 20, 27 at 00:00Z (7PM EST = midnight UTC)', () => {
        const expected = [
            '2027-01-06T00:00:00.000Z',
            '2027-01-13T00:00:00.000Z',
            '2027-01-20T00:00:00.000Z',
            '2027-01-27T00:00:00.000Z'
        ];
        const actual = results.map(r => r.startDate.toISOString());
        expect(actual).toEqual(expected);
    });

    test('_instanceKey uses local wall-clock labelled Z (FE format)', () => {
        expect(results[0]._instanceKey).toBe('2027-01-05T19:00:00.000Z');
        expect(results[2]._instanceKey).toBe('2027-01-19T19:00:00.000Z');
    });
});

// ── RR-01a override: cancel Jan 19 with FE-format key ────────────────────────
describe('RR-01a + instanceOverride cancel via FE-format key', () => {
    const event = {
        _id: 'rr01a-cancel',
        startDate: new Date('2027-01-06T00:00:00Z'),
        recurrenceRule: 'FREQ=WEEKLY;BYDAY=TU;COUNT=4',
        isRepeating: true,
        appId: '1',
        instanceOverrides: [{
            instanceKey: '2027-01-19T19:00:00.000Z', // local wall-clock labelled Z
            overrideType: 'cancel'
        }]
    };

    test('Jan 19 is removed (3 occurrences returned)', () => {
        const results = expandRecurringEvent(event, WIDE_START, WIDE_END, 'America/New_York');
        expect(results).toHaveLength(3);
        const dates = results.map(r => localDate(r.startDate, 'America/New_York'));
        expect(dates).not.toContain('2027-01-19');
    });

    test('Jan 19 is included when includeCanceled=true', () => {
        const results = expandRecurringEvent(event, WIDE_START, WIDE_END, 'America/New_York', { includeCanceled: true });
        expect(results).toHaveLength(4);
        const canceled = results.filter(r => r._isCanceled);
        expect(canceled).toHaveLength(1);
        expect(localDate(canceled[0].startDate, 'America/New_York')).toBe('2027-01-19');
    });
});

// ── RR-01b: Mar series, EST → EDT DST transition ──────────────────────────────
describe('RR-01b: Mar series BYDAY=TU across DST spring-forward (Mar 14 2027)', () => {
    const event = {
        _id: 'rr01b',
        startDate: new Date('2027-03-10T00:00:00Z'), // Mar 9 7PM EST
        recurrenceRule: 'FREQ=WEEKLY;BYDAY=TU;COUNT=4',
        isRepeating: true,
        appId: '1'
    };

    let results;
    beforeAll(() => {
        results = expandRecurringEvent(event, WIDE_START, WIDE_END, 'America/New_York');
    });

    test('generates 4 occurrences', () => {
        expect(results).toHaveLength(4);
    });

    test('all occurrences are Tuesdays in Eastern time', () => {
        for (const r of results) {
            expect(localInfo(r.startDate, 'America/New_York')).toMatch(/^Tue/);
        }
    });

    test('all occurrences are at 7PM Eastern (wall-clock preserved across DST)', () => {
        for (const r of results) {
            expect(localInfo(r.startDate, 'America/New_York')).toContain('19:00');
        }
    });

    test('local dates are Mar 9, 16, 23, 30', () => {
        const expected = ['2027-03-09', '2027-03-16', '2027-03-23', '2027-03-30'];
        expect(results.map(r => localDate(r.startDate, 'America/New_York'))).toEqual(expected);
    });

    test('Mar 9 is at T00:00Z (EST) and Mar 16 onward are at T23:00Z the day before (EDT)', () => {
        // EST: UTC-5 → 7PM + 5h = midnight next day = T00:00Z
        expect(results[0].startDate.toISOString()).toBe('2027-03-10T00:00:00.000Z');
        // EDT: UTC-4 → 7PM + 4h = 23:00Z same day
        expect(results[1].startDate.toISOString()).toBe('2027-03-16T23:00:00.000Z');
        expect(results[2].startDate.toISOString()).toBe('2027-03-23T23:00:00.000Z');
        expect(results[3].startDate.toISOString()).toBe('2027-03-30T23:00:00.000Z');
    });
});

// ── RR-02a: Trailing semicolon ────────────────────────────────────────────────
describe('RR-02a: trailing semicolon in recurrenceRule', () => {
    const event = {
        _id: 'rr02a',
        startDate: new Date('2027-01-06T00:00:00Z'),
        recurrenceRule: 'FREQ=WEEKLY;BYDAY=TU;COUNT=4;', // trailing ;
        isRepeating: true,
        appId: '1'
    };

    test('strips trailing semicolon and expands normally (4 occurrences)', () => {
        const results = expandRecurringEvent(event, WIDE_START, WIDE_END, 'America/New_York');
        expect(results).toHaveLength(4);
        expect(results[0]._isExpandedOccurrence).toBe(true);
    });
});

// ── RR-02b: Missing FREQ ──────────────────────────────────────────────────────
describe('RR-02b: recurrenceRule missing FREQ', () => {
    const event = {
        _id: 'rr02b',
        startDate: new Date('2027-01-06T00:00:00Z'),
        recurrenceRule: 'BYDAY=TU;COUNT=4', // no FREQ
        isRepeating: true,
        appId: '1'
    };

    test('does not throw; returns original event or expanded (tolerant parse)', () => {
        expect(() => {
            expandRecurringEvent(event, WIDE_START, WIDE_END, 'America/New_York');
        }).not.toThrow();
    });
});

// ── RR-02c: Null/undefined venueTimezone ─────────────────────────────────────
describe('RR-02c: null venueTimezone — no silent default', () => {
    const event = {
        _id: 'rr02c',
        startDate: new Date('2027-01-06T01:00:00Z'), // Jan 5 7PM CST
        recurrenceRule: 'FREQ=WEEKLY;BYDAY=TU;COUNT=2',
        isRepeating: true,
        appId: '1'
    };

    test('returns original single event when venueTimezone is null', () => {
        const results = expandRecurringEvent(event, WIDE_START, WIDE_END, null);
        expect(results).toHaveLength(1);
        expect(results[0]).toBe(event);
    });

    test('returns original single event when venueTimezone is undefined', () => {
        const results = expandRecurringEvent(event, WIDE_START, WIDE_END, undefined);
        expect(results).toHaveLength(1);
        expect(results[0]).toBe(event);
    });
});

// ── RR-02d: Chicago venue — late-night event (day-boundary check) ─────────────
describe('RR-02d: Chicago venue, late-night event (11:30 PM CST = early Wed UTC)', () => {
    // 2027-01-13T05:30Z = Jan 12, 2027 11:30 PM CST (Tuesday night, Chicago)
    const event = {
        _id: 'rr02d-chicago',
        startDate: new Date('2027-01-13T05:30:00Z'),
        recurrenceRule: 'FREQ=WEEKLY;BYDAY=TU;COUNT=3',
        isRepeating: true,
        appId: '1'
    };

    let results;
    beforeAll(() => {
        results = expandRecurringEvent(event, WIDE_START, WIDE_END, 'America/Chicago');
    });

    test('generates 3 occurrences', () => {
        expect(results).toHaveLength(3);
    });

    test('all occurrences are Tuesdays in Chicago time', () => {
        for (const r of results) {
            expect(localInfo(r.startDate, 'America/Chicago')).toMatch(/^Tue/);
        }
    });

    test('wall-clock time preserved at 23:30 Chicago', () => {
        for (const r of results) {
            expect(localInfo(r.startDate, 'America/Chicago')).toContain('23:30');
        }
    });

    test('local dates are Jan 12, 19, 26 (Tuesdays Chicago)', () => {
        const expected = ['2027-01-12', '2027-01-19', '2027-01-26'];
        expect(results.map(r => localDate(r.startDate, 'America/Chicago'))).toEqual(expected);
    });
});

// ── RR-02e: LA venue — late-night event (11:30 PM PST) ───────────────────────
describe('RR-02e: LA venue, late-night event (11:30 PM PST = early Wed UTC)', () => {
    // 2027-01-13T07:30Z = Jan 12, 2027 11:30 PM PST (Tuesday night, LA)
    const event = {
        _id: 'rr02e-la',
        startDate: new Date('2027-01-13T07:30:00Z'),
        recurrenceRule: 'FREQ=WEEKLY;BYDAY=TU;COUNT=3',
        isRepeating: true,
        appId: '1'
    };

    let results;
    beforeAll(() => {
        results = expandRecurringEvent(event, WIDE_START, WIDE_END, 'America/Los_Angeles');
    });

    test('generates 3 occurrences', () => {
        expect(results).toHaveLength(3);
    });

    test('all occurrences are Tuesdays in LA time', () => {
        for (const r of results) {
            expect(localInfo(r.startDate, 'America/Los_Angeles')).toMatch(/^Tue/);
        }
    });

    test('wall-clock time preserved at 23:30 LA', () => {
        for (const r of results) {
            expect(localInfo(r.startDate, 'America/Los_Angeles')).toContain('23:30');
        }
    });

    test('local dates are Jan 12, 19, 26 (Tuesdays LA)', () => {
        const expected = ['2027-01-12', '2027-01-19', '2027-01-26'];
        expect(results.map(r => localDate(r.startDate, 'America/Los_Angeles'))).toEqual(expected);
    });
});
