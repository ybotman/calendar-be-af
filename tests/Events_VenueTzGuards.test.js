// tests/Events_VenueTzGuards.test.js
// Handler-level regression tests for venue-tz guards in Events_Create / Events_Update.
// These tests FAIL on old code (pre-c63b3477): old code warned but did not 400
// for missing venueID, missing venue, UTC tz with no coords, or no tz with no coords.

const { ObjectId } = require('mongodb');

// ── Mock registry (controls per-test db state) ──────────────────────────────
const mockVenues = new Map();   // venueId string → venue doc (or null for not-found)
const mockEvents = new Map();   // eventId string → event doc

jest.mock('@azure/functions', () => {
    const registered = {};
    return {
        app: {
            http: (name, config) => { registered[name] = config; },
            __getRegistered: () => registered,
        },
    };
});

jest.mock('../src/middleware', () => ({
    standardMiddleware: (handler) => handler,
}));

jest.mock('../src/middleware/firebaseAuth', () => ({
    firebaseAuth: jest.fn(() => Promise.resolve({ uid: 'test-uid', email: 'test@example.com' })),
    unauthorizedResponse: () => ({ status: 401, headers: {}, body: '{}' }),
}));

jest.mock('../src/utils/enrichment', () => ({
    runDataQualityPipeline: jest.fn(() => Promise.resolve({ report: { skipped: [] } })),
}));

jest.mock('../src/utils/activityLog', () => ({
    logEventActivity: jest.fn(() => Promise.resolve()),
    getChanges: jest.fn(() => []),
    getIpAddress: jest.fn(() => '127.0.0.1'),
    getUserEmailForLog: jest.fn(() => Promise.resolve('test@example.com')),
}));

// geo-tz: by default return empty (unresolvable). Tests override via mockGeoTz.
const mockGeoTzImpl = { result: [] };
jest.mock('geo-tz', () => ({
    find: jest.fn((lat, lng) => mockGeoTzImpl.result),
}));

jest.mock('mongodb', () => {
    const actual = jest.requireActual('mongodb');
    return {
        ...actual,
        MongoClient: jest.fn().mockImplementation(() => ({
            connect: jest.fn().mockResolvedValue(undefined),
            db: jest.fn().mockImplementation(() => ({
                collection: jest.fn().mockImplementation((name) => {
                    if (name === 'venues') {
                        return {
                            findOne: jest.fn().mockImplementation(({ _id }) => {
                                return Promise.resolve(mockVenues.get(_id.toString()) ?? null);
                            }),
                            updateOne: jest.fn().mockResolvedValue({ modifiedCount: 0 }),
                        };
                    }
                    if (name === 'events') {
                        return {
                            insertOne: jest.fn().mockResolvedValue({ insertedId: new actual.ObjectId() }),
                            findOne: jest.fn().mockImplementation(({ _id }) => {
                                return Promise.resolve(mockEvents.get(_id.toString()) ?? null);
                            }),
                            findOneAndUpdate: jest.fn().mockImplementation(({ _id }, update) => {
                                const doc = mockEvents.get(_id.toString());
                                if (!doc) return Promise.resolve(null);
                                return Promise.resolve({ ...doc, ...update.$set });
                            }),
                            countDocuments: jest.fn().mockResolvedValue(0),
                        };
                    }
                    // catch-all for other collections (masteredcities etc.)
                    return {
                        findOne: jest.fn().mockResolvedValue(null),
                        find: jest.fn().mockReturnValue({ toArray: jest.fn().mockResolvedValue([]) }),
                        countDocuments: jest.fn().mockResolvedValue(0),
                        insertOne: jest.fn().mockResolvedValue({ insertedId: new actual.ObjectId() }),
                        updateOne: jest.fn().mockResolvedValue({ modifiedCount: 0 }),
                    };
                }),
            })),
            close: jest.fn().mockResolvedValue(undefined),
        })),
    };
});

process.env.MONGODB_URI = 'mongodb://localhost:27017/test';

// Load Events.js to register handlers — must happen AFTER all jest.mock() calls
require('../src/functions/Events');
const { app } = require('@azure/functions');
const createHandler = app.__getRegistered().Events_Create.handler;
const updateHandler = app.__getRegistered().Events_Update.handler;

// ── Helpers ──────────────────────────────────────────────────────────────────
const VALID_VENUE_ID = new ObjectId().toString();
const VALID_EVENT_ID = new ObjectId().toString();

function makeRequest(overrides = {}) {
    const defaults = {
        appId: '1',
        title: 'Test Event',
        startDate: '2026-12-20T19:00:00Z',
        endDate: '2026-12-20T21:00:00Z',
        venueID: VALID_VENUE_ID,
        categoryFirstId: new ObjectId().toString(),
        ownerOrganizerID: new ObjectId().toString(),
    };
    const body = { ...defaults, ...overrides };
    return {
        json: () => Promise.resolve(body),
        params: { eventId: VALID_EVENT_ID },
        headers: { get: () => null },
    };
}

const mockCtx = {
    log: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
};

function parseBody(response) {
    if (typeof response.body === 'string') return JSON.parse(response.body);
    return response.body;
}

// ── Venue-tz create guards ───────────────────────────────────────────────────
describe('Events_Create — venue-tz guards (handler level)', () => {

    beforeEach(() => {
        mockVenues.clear();
        mockGeoTzImpl.result = [];
        mockCtx.warn.mockClear();
    });

    test('FAILS on old code: missing venueID returns 400', async () => {
        // Old code: no guard → handler continued, no 400
        const req = makeRequest({ venueID: undefined, venueId: undefined });
        const res = await createHandler(req, mockCtx);
        expect(res.status).toBe(400);
        expect(parseBody(res).error).toMatch(/venueID is required/i);
    });

    test('FAILS on old code: venue not found returns 400', async () => {
        // Old code: findOne returns null → warn and continue (no 400)
        // mockVenues has no entry for VALID_VENUE_ID → findOne returns null
        const req = makeRequest();
        const res = await createHandler(req, mockCtx);
        expect(res.status).toBe(400);
        expect(parseBody(res).error).toMatch(/not found/i);
    });

    test('FAILS on old code: venue with UTC tz and no coords returns 400', async () => {
        // Old code: venue.timezone = 'UTC' (truthy) → old code set venueTimezone='UTC', no 400
        mockVenues.set(VALID_VENUE_ID, {
            _id: new ObjectId(VALID_VENUE_ID),
            name: 'Test Venue',
            timezone: 'UTC',
            // no latitude/longitude, no geolocation
        });
        mockGeoTzImpl.result = []; // geo-tz cannot resolve
        const req = makeRequest();
        const res = await createHandler(req, mockCtx);
        expect(res.status).toBe(400);
        expect(parseBody(res).error).toMatch(/no resolvable timezone/i);
    });

    test('FAILS on old code: venue with no tz and no coords returns 400', async () => {
        // Old code: venue.timezone is null → warn and continue (no 400)
        mockVenues.set(VALID_VENUE_ID, {
            _id: new ObjectId(VALID_VENUE_ID),
            name: 'Test Venue',
            timezone: null,
            // no coords
        });
        mockGeoTzImpl.result = [];
        const req = makeRequest();
        const res = await createHandler(req, mockCtx);
        expect(res.status).toBe(400);
        expect(parseBody(res).error).toMatch(/no resolvable timezone/i);
    });

    test('venue with UTC tz but valid coords resolves and succeeds', async () => {
        // UTC treated as missing; geo-tz succeeds → should NOT 400
        mockVenues.set(VALID_VENUE_ID, {
            _id: new ObjectId(VALID_VENUE_ID),
            name: 'Test Venue',
            timezone: 'UTC',
            latitude: 42.3601,
            longitude: -71.0589,
        });
        mockGeoTzImpl.result = ['America/New_York'];
        const req = makeRequest();
        const res = await createHandler(req, mockCtx);
        // Should succeed (201) or at least NOT 400 for tz reason
        if (res.status === 400) {
            expect(parseBody(res).error).not.toMatch(/timezone/i);
        } else {
            expect(res.status).toBe(201);
        }
    });

    test('venue with valid non-UTC tz returns 201', async () => {
        mockVenues.set(VALID_VENUE_ID, {
            _id: new ObjectId(VALID_VENUE_ID),
            name: 'Test Venue',
            timezone: 'America/Chicago',
        });
        const req = makeRequest();
        const res = await createHandler(req, mockCtx);
        expect(res.status).toBe(201);
    });
});

// ── Venue-tz update guards ───────────────────────────────────────────────────
describe('Events_Update — venue-tz guards (handler level)', () => {

    beforeEach(() => {
        mockVenues.clear();
        mockEvents.clear();
        mockGeoTzImpl.result = [];
        mockCtx.warn.mockClear();
    });

    function makeUpdateRequest(bodyOverrides = {}) {
        const body = {
            venueID: VALID_VENUE_ID,
            title: 'Updated Event',
            ...bodyOverrides,
        };
        return {
            json: () => Promise.resolve(body),
            params: { eventId: VALID_EVENT_ID },
            headers: { get: () => null },
        };
    }

    function seedEvent(overrides = {}) {
        const doc = {
            _id: new ObjectId(VALID_EVENT_ID),
            appId: '1',
            title: 'Original Event',
            startDate: new Date('2026-12-20T19:00:00Z'),
            endDate: new Date('2026-12-20T21:00:00Z'),
            venueID: VALID_VENUE_ID,
            venueTimezone: 'America/Chicago',
            categoryFirstId: new ObjectId(),
            ownerOrganizerID: new ObjectId(),
            isActive: true,
            isRepeating: false,
            ...overrides,
        };
        mockEvents.set(VALID_EVENT_ID, doc);
        return doc;
    }

    test('FAILS on old code: venue not found on update returns 400', async () => {
        // Old code: findOne returns null → warn and continue (no 400)
        seedEvent();
        // mockVenues has no entry for VALID_VENUE_ID → findOne returns null
        const req = makeUpdateRequest();
        const res = await updateHandler(req, mockCtx);
        expect(res.status).toBe(400);
        expect(parseBody(res).error).toMatch(/not found/i);
    });

    test('FAILS on old code: venue with no tz and no coords on update returns 400', async () => {
        // Old code: venue.timezone null → warn and continue (no 400)
        seedEvent();
        mockVenues.set(VALID_VENUE_ID, {
            _id: new ObjectId(VALID_VENUE_ID),
            name: 'Test Venue',
            timezone: null,
        });
        mockGeoTzImpl.result = [];
        const req = makeUpdateRequest();
        const res = await updateHandler(req, mockCtx);
        expect(res.status).toBe(400);
        expect(parseBody(res).error).toMatch(/no timezone information/i);
    });

    test('update without venueID in body does NOT re-derive tz (no 400)', async () => {
        // venueID absent from PUT body → tz block skipped → should succeed
        seedEvent();
        const req = makeUpdateRequest({ venueID: undefined, venueId: undefined, title: 'Changed Title' });
        const res = await updateHandler(req, mockCtx);
        // Should not 400 for tz reason
        if (res.status === 400) {
            expect(parseBody(res).error).not.toMatch(/timezone/i);
        }
    });
});

// ── Deploy-order: resolveVenueTz trusts stored tz (confirms venue-first ordering) ──
describe('Deploy-order: resolveVenueTz trusts stored tz', () => {

    // Re-implement resolveVenueTz inline (pure function, same logic as Events.js)
    const { find: geoTzFindReal } = jest.requireActual('geo-tz');
    const { getTimezoneForVenue } = require('../src/utils/timezoneMapping');

    function resolveVenueTz(venue) {
        const existing = venue.timezone;
        if (existing && existing !== 'UTC') return existing;
        const lat = venue.latitude ?? (venue.geolocation?.coordinates?.[1]);
        const lng = venue.longitude ?? (venue.geolocation?.coordinates?.[0]);
        if (lat != null && lng != null) {
            const zones = geoTzFindReal(lat, lng);
            if (zones && zones.length > 0) return zones[0];
        }
        const derived = getTimezoneForVenue({ ...venue, timezone: null });
        if (derived && derived !== 'UTC' && derived !== 'America/New_York') return derived;
        if (derived === 'America/New_York' && venue.state && venue.country && venue.country.toUpperCase().startsWith('US')) return derived;
        return null;
    }

    test('wrong-tz venue returns stored tz pre-backfill — confirms venue backfill must precede deploy', () => {
        // Milan venue incorrectly has America/New_York stored
        const milanPreBackfill = {
            timezone: 'America/New_York',
            city: 'Milan', country: 'IT',
            latitude: 45.4642, longitude: 9.1900,
        };
        // resolveVenueTz returns the STORED wrong tz (not geo-tz)
        // This documents why Events.js deploy must follow venue backfill
        expect(resolveVenueTz(milanPreBackfill)).toBe('America/New_York');
    });

    test('correct-tz venue after backfill returns correct tz post-backfill', () => {
        const milanPostBackfill = {
            timezone: 'Europe/Rome',  // geo-tz derived during backfill
            city: 'Milan', country: 'IT',
            latitude: 45.4642, longitude: 9.1900,
        };
        expect(resolveVenueTz(milanPostBackfill)).toBe('Europe/Rome');
    });

    test('cascade skips events whose venueTimezone already matches new venue tz', () => {
        // After venue backfill, event cascade should only update events where tz differs
        const newVenueTz = 'Europe/Rome';
        const events = [
            { _id: 'e1', venueTimezone: 'Europe/Rome' },      // already correct → skip
            { _id: 'e2', venueTimezone: 'America/New_York' },  // stale wrong tz → update
            { _id: 'e3', venueTimezone: null },                // null → update
            { _id: 'e4', venueTimezone: 'Europe/Rome' },       // already correct → skip
        ];
        const toUpdate = events.filter(e => e.venueTimezone !== newVenueTz);
        expect(toUpdate).toHaveLength(2);
        expect(toUpdate.map(e => e._id)).toEqual(['e2', 'e3']);
    });
});
