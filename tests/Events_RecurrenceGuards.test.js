/**
 * Tests for recurrence consistency guards
 * CREATE: rule+missing/null isRepeating → normalize to true; rule+explicit false → 400
 * UPDATE: guard fires ONLY when body sets recurrenceRule; body-rule without isRepeating=true → 400;
 *         title-only or non-rule edits on events with stored rules pass through unchanged.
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
        // Base event: singleton (no rule, isRepeating=false)
        mockEvents.set(VALID_EVENT_ID, {
            _id: new ObjectId(VALID_EVENT_ID),
            appId: 1,
            title: 'Single Event',
            recurrenceRule: null,
            isRepeating: false,
            venueID: VALID_VENUE_ID,
            isActive: true,
        });
    });

    // ── Quinn-spec (a): title-only edit on event with stored rule → saves unchanged
    test('UPDATE (a): title-only PATCH on event with stored rule + isRepeating=false → 200, isRepeating still false', async () => {
        mockEvents.set(VALID_EVENT_ID, {
            _id: new ObjectId(VALID_EVENT_ID),
            appId: 1,
            title: 'Old Title',
            recurrenceRule: WEEKLY_RULE,
            isRepeating: false,
            venueID: VALID_VENUE_ID,
            isActive: true,
        });
        const req = makeUpdateReq({ title: 'New Title' });
        const res = await updateHandler(req, mockCtx);
        expect(res.status).toBe(200);
        expect(parseBody(res).data.isRepeating).toBe(false);
    });

    // ── Quinn-spec (b): body adds rule without isRepeating → 400 explicit confirmation required
    test('UPDATE (b): body adds rule without isRepeating → 400 explicit confirmation required', async () => {
        const req = makeUpdateReq({ recurrenceRule: WEEKLY_RULE });
        const res = await updateHandler(req, mockCtx);
        expect(res.status).toBe(400);
        expect(parseBody(res).error).toMatch(/set isRepeating=true explicitly/i);
    });

    // ── Quinn-spec (c): body adds rule + isRepeating=true → saves
    test('UPDATE (c): body adds rule + isRepeating=true → 200 saves', async () => {
        const req = makeUpdateReq({ recurrenceRule: WEEKLY_RULE, isRepeating: true });
        const res = await updateHandler(req, mockCtx);
        expect(res.status).toBe(200);
    });

    // ── Existing: set rule AND isRepeating=false in same PATCH → 400
    test('UPDATE: body sets rule AND isRepeating=false → 400', async () => {
        const req = makeUpdateReq({ recurrenceRule: WEEKLY_RULE, isRepeating: false });
        const res = await updateHandler(req, mockCtx);
        expect(res.status).toBe(400);
        expect(parseBody(res).error).toMatch(/set isRepeating=true explicitly/i);
    });

    // ── isRepeating=false in body without a rule (guard does not fire) → 200
    test('UPDATE: set isRepeating=false in body with no rule → 200 (guard not triggered)', async () => {
        const req = makeUpdateReq({ isRepeating: false });
        const res = await updateHandler(req, mockCtx);
        expect(res.status).toBe(200);
    });
});
