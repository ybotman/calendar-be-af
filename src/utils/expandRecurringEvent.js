// src/utils/expandRecurringEvent.js
// SEO intent: counts ALL future events, no upper bound (unbounded horizon)
// Shared utility: Expand a recurring event into individual occurrences within a date range.
// Applies instance overrides (modify/cancel) from event.instanceOverrides array.
// TIEMPO-362: Added instance override support

// TIMEZONE CONTRACT
//   venueTimezone    Required IANA zone (e.g. 'America/New_York'). No silent default.
//                    If absent, the original single event is returned and a warning is logged.
//   Wall-clock time  Preserved across DST transitions using Luxon.
//   BYDAY weekday    Evaluated in venueTimezone, not UTC.
//   _instanceKey     Local wall-clock time formatted as "YYYY-MM-DDTHH:mm:ss.SSSZ"
//                    (the trailing 'Z' is a label, not a UTC offset; matches FE override key format).
//   startDate        Real UTC instant for each occurrence.
//
// RRULE LIBRARY NOTE (rrule v2.8.1)
//   rrule ignores TZID in DTSTART strings. We work around this by passing the local
//   wall-clock datetime as a bare UTC DTSTART (no TZID), so rrule generates dates in
//   the correct weekday sequence. Each returned date's UTC components are then read as
//   the local date, and Luxon converts (localDate + wallClock, venueTimezone) → real UTC.

'use strict';

const { RRule } = require('rrule');
const { DateTime } = require('luxon');

/**
 * Expand a recurring event into individual occurrences within a date range.
 *
 * @param {Object}  event          - Event document (must have .startDate, .recurrenceRule, .venueTimezone)
 * @param {Date}    queryStart     - Start of the query range (UTC Date)
 * @param {Date}    queryEnd       - End of the query range (UTC Date)
 * @param {string}  venueTimezone  - IANA timezone string (required; pass event.venueTimezone)
 * @param {Object}  [options]      - Optional settings
 * @param {boolean} [options.includeCanceled=false] - Include canceled occurrences (_isCanceled=true)
 * @param {Object}  [options.logger=console]        - Logger with a .log() method
 * @returns {Array} Expanded occurrence array, or the original single-event array on failure
 */
function expandRecurringEvent(event, queryStart, queryEnd, venueTimezone, options = {}) {
    // Support legacy signature: (event, queryStart, queryEnd, venueTimezone, logger)
    let logger = console;
    let includeCanceled = false;

    if (options && typeof options === 'object' && !options.log) {
        logger = options.logger || console;
        includeCanceled = options.includeCanceled || false;
    } else if (options && typeof options.log === 'function') {
        logger = options;
    }

    if (!event.recurrenceRule) return [event];

    // No silent timezone default — expansion requires a known venue zone
    if (!venueTimezone) {
        logger.log(`expandRecurringEvent: event ${event._id} has no venueTimezone; returning original event`);
        return [event];
    }

    // Strip trailing semicolons (rrule v2.8.1 throws on empty trailing property)
    const cleanRule = event.recurrenceRule.replace(/;+$/, '').trim();
    if (!cleanRule) return [event];

    try {
        const eventStart = new Date(event.startDate);

        // Determine wall-clock time (hour:minute) from the anchor date in venue timezone
        const anchorDT = DateTime.fromJSDate(eventStart, { zone: venueTimezone });
        if (!anchorDT.isValid) {
            logger.log(`expandRecurringEvent: invalid venueTimezone '${venueTimezone}' for event ${event._id}`);
            return [event];
        }
        const wallHour   = anchorDT.hour;
        const wallMinute = anchorDT.minute;

        // Build DTSTART as local wall-clock labelled UTC (no TZID).
        // rrule treats it as UTC but we interpret the output as local dates — see RRULE LIBRARY NOTE.
        const dtStartStr = anchorDT.toFormat("yyyyMMdd'T'HHmmss") + 'Z';
        const rruleStr   = `DTSTART:${dtStartStr}\nRRULE:${cleanRule}`;

        const rule = RRule.fromString(rruleStr);

        // Pad query window ±2 days to cover timezone boundary shifts, then apply the
        // real UTC filter after converting each occurrence back to actual UTC.
        const PAD_MS    = 2 * 24 * 60 * 60 * 1000;
        const paddedStart = new Date(queryStart.getTime() - PAD_MS);
        const paddedEnd   = new Date(queryEnd.getTime()   + PAD_MS);

        const occurrences = rule.between(paddedStart, paddedEnd, true);
        if (occurrences.length === 0) return [];

        // Override map keyed by instanceKey (local wall-clock labelled Z — FE format)
        const overridesMap = new Map();
        if (event.instanceOverrides && Array.isArray(event.instanceOverrides)) {
            for (const override of event.instanceOverrides) {
                if (override.instanceKey) {
                    overridesMap.set(override.instanceKey, override);
                }
            }
        }

        // Excluded-dates set (YYYY-MM-DD in venue tz)
        const excludedDatesSet = new Set();
        if (event.excludedDates && Array.isArray(event.excludedDates)) {
            for (const exDate of event.excludedDates) {
                const dateStr = typeof exDate === 'string' ? exDate : new Date(exDate).toISOString();
                excludedDatesSet.add(dateStr.split('T')[0]);
            }
        }

        const expandedEvents = [];

        for (const occDate of occurrences) {
            // occDate from rrule: UTC fields hold the LOCAL date components (see RRULE LIBRARY NOTE)
            const localYear  = occDate.getUTCFullYear();
            const localMonth = occDate.getUTCMonth() + 1;
            const localDay   = occDate.getUTCDate();

            // Reconstruct (local date + wall-clock time) → real UTC
            const localDT = DateTime.fromObject(
                { year: localYear, month: localMonth, day: localDay,
                  hour: wallHour, minute: wallMinute, second: 0, millisecond: 0 },
                { zone: venueTimezone }
            );
            if (!localDT.isValid) continue;

            const utcDate = localDT.toUTC().toJSDate();

            // Apply real UTC query range filter (after timezone conversion)
            if (utcDate < queryStart || utcDate > queryEnd) continue;

            // instanceKey = local wall-clock labelled Z (FE format)
            const instanceKey = localDT.toFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'");

            // Excluded dates compared by local date string
            if (excludedDatesSet.has(localDT.toFormat('yyyy-MM-dd'))) continue;

            let expandedEvent = {
                ...event,
                _originalStartDate: event.startDate,
                startDate: utcDate,
                _isExpandedOccurrence: true,
                _instanceKey: instanceKey
            };

            // Apply instance override (TIEMPO-362)
            const override = overridesMap.get(instanceKey);
            if (override) {
                expandedEvent._hasOverride = true;
                expandedEvent._overrideType = override.overrideType;

                if (override.overrideType === 'cancel') {
                    expandedEvent._isCanceled = true;
                    expandedEvent.isCanceled  = true;
                    if (!includeCanceled) continue;
                } else if (override.overrideType === 'modify' && override.patch) {
                    expandedEvent = { ...expandedEvent, ...override.patch };
                    expandedEvent._hasOverride  = true;
                    expandedEvent._overrideType = 'modify';
                }
                // 'restore': no changes (occurrence returns to normal series behavior)
            }

            expandedEvents.push(expandedEvent);
        }

        return expandedEvents;
    } catch (err) {
        logger.log(`expandRecurringEvent: RRULE parse error for event ${event._id}: ${err.message}`);
        return [event];
    }
}

module.exports = { expandRecurringEvent };
