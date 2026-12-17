/**
 * Tests for recurrence consistency guards (normalize + enforce)
 * Quinn-authorized 2026-12-17: rule+missing-isRepeating → normalize; rule+explicit-false → 400
 * These tests FAIL on old code (warn-only), PASS on new code (commit ddde9320).
 * Handler-level unit tests — no live server needed.
 */
'use strict';

const { ObjectId } = require('mongodb');

// ── Mock registry ─────────────────────────────────────────────────────────────
const mockVenues = new Map();
const mockEvents = new Map();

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

// DQ pipeline passes event through unchanged
jest.mock('../src/utils/enrichment', () => ({
    runDataQualityPipeline: jest.fn((event) => Promise.resolve({ event, report: { skipped: [], actions: [] } })),
}));

jest.mock('../src/utils/activityLog', () => ({
    logEventActivity: jest.fn(() => Promise.resolve()),
    getChanges: jest.fn(() => []),
    getIpAddress: jest.fn(() => '127.0.0.1'),
    getUserEmailForLog: jest.fn(() => Promise.resolve('test@example.com')),
}));

jest.mock('geo-tz', () => ({
    find: jest.fn(() => ['America/New_York']),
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
                            findOne: jest.fn().mockImplementation(({ _id }) =>
                                Promise.resolve(mockVenues.get(_id.toString()) ?? null)
                            ),
                            updateOne: jest.fn().mockResolvedValue({ modifiedCount: 0 }),
                        };
                    }
                    if (name === 'events') {
                        return {
                            insertOne: jest.fn().mockResolvedValue({ insertedId: new actual.ObjectId() }),
                            findOne: jest.fn().mockImplementation((query) => {
                                if (query._id) return Promise.resolve(mockEvents.get(query._id.toString()) ?? null);
                                return Promise.resolve(null);
                            }),
                            findOneAndUpdate: jest.fn().mockImplementation(({ _id }, update) => {
                                const doc = mockEvents.get(_id.toString());
                                if (!doc) return Promise.resolve(null);
                                return Promise.resolve({ ...doc, ...(update.$set || {}) });
                            }),
                            countDocuments: jest.fn().mockResolvedValue(0),
                        };
                    }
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

// Load Events.js AFTER all jest.mock() calls
require('../src/functions/Events');
const { app } = require('@azure/functions');
const createHandler = app.__getRegistered().Events_Create.handler;
const updateHandler = app.__getRegistered().Events_Update.handler;

// ── Fixtures ──────────────────────────────────────────────────────────────────
const VALID_VENUE_ID = new ObjectId().toString();
const VALID_EVENT_ID = new ObjectId().toString();
const WEEKLY_RULE = 'FREQ=WEEKLY;BYDAY=SA;UNTIL=20280107T235959';

const VALID_VENUE = {
    _id: new ObjectId(VALID_VENUE_ID),
    name: 'Test Venue',
    timezone: 'America/New_York',
    latitude: 42.36,
    longitude: -71.06,
};

function makeCreateReq(overrides = {}) {
    const body = {
        appId: '1',
        title: 'Test Recurrence Event',
        startDate: '2027-01-07T19:00:00Z',
        endDate: '2027-01-07T22:00:00Z',
        venueID: VALID_VENUE_ID,
        categoryFirstId: new ObjectId().toString(),
        ownerOrganizerID: new ObjectId().toString(),
        ...overrides,
    };
    return {
        json: () => Promise.resolve(body),
        params: {},
        headers: { get: () => null },
    };
}

function makeUpdateReq(patchBody = {}) {
    return {
        json: () => Promise.resolve(patchBody),
        params: { eventId: VALID_EVENT_ID },
        headers: { get: () => null },
    };
}

const mockCtx = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };

function parseBody(res) {
    if (res.jsonBody) return res.jsonBody;
    if (typeof res.body === 'string') return JSON.parse(res.body);
    return res.body ?? {};
}

// ── CREATE guards ─────────────────────────────────────────────────────────────
describe('Events_Create — recurrence guards', () => {
    beforeEach(() => {
        mockVenues.clear();
        mockEvents.clear();
        mockCtx.warn.mockClear();
        mockVenues.set(VALID_VENUE_ID, VALID_VENUE);
    });

    test('CREATE: rule present + isRepeating omitted → normalizes to isRepeating=true', async () => {
        const req = makeCreateReq({ recurrenceRule: WEEKLY_RULE });
        const res = await createHandler(req, mockCtx);
        expect(res.status).toBe(201);
        expect(parseBody(res).data.isRepeating).toBe(true);
    });

    test('CREATE: rule present + isRepeating=null → normalizes to isRepeating=true', async () => {
        const req = makeCreateReq({ recurrenceRule: WEEKLY_RULE, isRepeating: null });
        const res = await createHandler(req, mockCtx);
        expect(res.status).toBe(201);
        expect(parseBody(res).data.isRepeating).toBe(true);
    });

    test('CREATE: rule present + isRepeating=false (explicit) → 400 contradictory', async () => {
        const req = makeCreateReq({ recurrenceRule: WEEKLY_RULE, isRepeating: false });
        const res = await createHandler(req, mockCtx);
        expect(res.status).toBe(400);
        expect(parseBody(res).error).toMatch(/isRepeating=false and recurrenceRule cannot coexist/i);
    });

    test('CREATE: no rule + isRepeating=false → 201 (no rule = no inconsistency)', async () => {
        const req = makeCreateReq({ isRepeating: false });
        const res = await createHandler(req, mockCtx);
        expect(res.status).toBe(201);
    });

    test('CREATE: rule present + isRepeating=true (consistent) → 201', async () => {
        const req = makeCreateReq({ recurrenceRule: WEEKLY_RULE, isRepeating: true });
        const res = await createHandler(req, mockCtx);
        expect(res.status).toBe(201);
    });
});

// ── UPDATE guards ─────────────────────────────────────────────────────────────
describe('Events_Update — recurrence guards', () => {
    beforeEach(() => {
        mockVenues.clear();
        mockEvents.clear();
        mockCtx.warn.mockClear();
        mockVenues.set(VALID_VENUE_ID, VALID_VENUE);
        // Base event: has a live rule and isRepeating=true
        mockEvents.set(VALID_EVENT_ID, {
            _id: new ObjectId(VALID_EVENT_ID),
            appId: 1,
            title: 'Existing Series',
            recurrenceRule: WEEKLY_RULE,
            isRepeating: true,
            venueID: VALID_VENUE_ID,
            isActive: true,
        });
    });

    test('UPDATE: add rule to event with isRepeating=false (not explicitly false in PATCH) → normalizes to true', async () => {
        // Event starts with no rule and isRepeating=false
        mockEvents.set(VALID_EVENT_ID, {
            _id: new ObjectId(VALID_EVENT_ID),
            appId: 1,
            title: 'Single Event',
            recurrenceRule: null,
            isRepeating: false,
            venueID: VALID_VENUE_ID,
            isActive: true,
        });
        const req = makeUpdateReq({ recurrenceRule: WEEKLY_RULE });
        const res = await updateHandler(req, mockCtx);
        expect(res.status).toBe(200);
        expect(parseBody(res).data.isRepeating).toBe(true);
    });

    test('UPDATE: explicitly set isRepeating=false on event with live rule → 400 contradictory', async () => {
        const req = makeUpdateReq({ isRepeating: false });
        const res = await updateHandler(req, mockCtx);
        expect(res.status).toBe(400);
        expect(parseBody(res).error).toMatch(/isRepeating=false and recurrenceRule cannot coexist/i);
    });

    test('UPDATE: set rule AND isRepeating=false in same PATCH → 400 contradictory', async () => {
        mockEvents.set(VALID_EVENT_ID, {
            _id: new ObjectId(VALID_EVENT_ID),
            appId: 1,
            title: 'Single Event',
            recurrenceRule: null,
            isRepeating: false,
            venueID: VALID_VENUE_ID,
            isActive: true,
        });
        const req = makeUpdateReq({ recurrenceRule: WEEKLY_RULE, isRepeating: false });
        const res = await updateHandler(req, mockCtx);
        expect(res.status).toBe(400);
        expect(parseBody(res).error).toMatch(/isRepeating=false and recurrenceRule cannot coexist/i);
    });
});
