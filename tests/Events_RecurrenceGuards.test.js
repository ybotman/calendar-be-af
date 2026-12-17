/**
 * Tests for recurrence consistency guards (normalize + enforce)
 * Quinn-authorized 2026-12-17: rule+missing-isRepeating → normalize; rule+explicit-false → 400
 * These tests FAIL on old code (warn-only), PASS on new code.
 */
'use strict';

const { MongoClient, ObjectId } = require('mongodb');

const MONGO_URI = process.env.MONGODB_URI_TEST || process.env.MONGODB_URI;
const BASE_URL = process.env.AF_BASE_URL || 'http://localhost:7071';
const APP_ID = 1;

// Minimal valid event fixture (all required fields)
function makeEventFixture(overrides = {}) {
    return {
        appId: APP_ID,
        title: `Test Recurrence Guard ${Date.now()}`,
        startDate: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
        endDate: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000 + 3 * 60 * 60 * 1000).toISOString(),
        venueID: null,
        isDiscovered: false,
        isActive: true,
        ...overrides
    };
}

let client, db;
const createdIds = [];

beforeAll(async () => {
    if (!MONGO_URI) return;
    client = new MongoClient(MONGO_URI);
    await client.connect();
    db = client.db();
});

afterAll(async () => {
    if (db && createdIds.length > 0) {
        await db.collection('events').deleteMany({ _id: { $in: createdIds.map(id => new ObjectId(id)) } });
    }
    if (client) await client.close();
});

async function postEvent(body) {
    const r = await fetch(`${BASE_URL}/api/Events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
    });
    return { status: r.status, body: await r.json().catch(() => ({})) };
}

async function patchEvent(id, body) {
    const r = await fetch(`${BASE_URL}/api/Events/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
    });
    return { status: r.status, body: await r.json().catch(() => ({})) };
}

// ── CREATE: normalize ──────────────────────────────────────────────────────────

test('CREATE: rule present + isRepeating omitted → normalizes to isRepeating=true', async () => {
    const r = await postEvent(makeEventFixture({
        recurrenceRule: 'FREQ=WEEKLY;BYDAY=SA;UNTIL=20270101T235959',
        // isRepeating NOT set
    }));
    expect(r.status).toBe(201);
    if (r.body._id) {
        createdIds.push(r.body._id);
        const saved = await db.collection('events').findOne({ _id: new ObjectId(r.body._id) });
        expect(saved.isRepeating).toBe(true);
    }
});

test('CREATE: rule present + isRepeating=null → normalizes to isRepeating=true', async () => {
    const r = await postEvent(makeEventFixture({
        recurrenceRule: 'FREQ=WEEKLY;BYDAY=SA;UNTIL=20270101T235959',
        isRepeating: null,
    }));
    expect(r.status).toBe(201);
    if (r.body._id) {
        createdIds.push(r.body._id);
        const saved = await db.collection('events').findOne({ _id: new ObjectId(r.body._id) });
        expect(saved.isRepeating).toBe(true);
    }
});

// ── CREATE: enforce ────────────────────────────────────────────────────────────

test('CREATE: rule present + isRepeating=false (explicit) → 400 contradictory', async () => {
    const r = await postEvent(makeEventFixture({
        recurrenceRule: 'FREQ=WEEKLY;BYDAY=SA;UNTIL=20270101T235959',
        isRepeating: false,
    }));
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(/isRepeating=false/);
});

// ── CREATE: no rule → no interference ─────────────────────────────────────────

test('CREATE: no rule + isRepeating=false → 201 (no rule = no inconsistency)', async () => {
    const r = await postEvent(makeEventFixture({ isRepeating: false }));
    expect(r.status).toBe(201);
    if (r.body._id) createdIds.push(r.body._id);
});

test('CREATE: rule present + isRepeating=true (consistent) → 201', async () => {
    const r = await postEvent(makeEventFixture({
        recurrenceRule: 'FREQ=WEEKLY;BYDAY=SA;UNTIL=20270101T235959',
        isRepeating: true,
    }));
    expect(r.status).toBe(201);
    if (r.body._id) createdIds.push(r.body._id);
});

// ── UPDATE: normalize ──────────────────────────────────────────────────────────

test('UPDATE: add rule to event with isRepeating=false (not explicitly false in PATCH) → normalizes to true', async () => {
    // Create a plain non-repeating event
    const r1 = await postEvent(makeEventFixture({ isRepeating: false }));
    expect(r1.status).toBe(201);
    if (!r1.body._id) return;
    createdIds.push(r1.body._id);

    // Now PATCH to add a rule without setting isRepeating → should normalize
    const r2 = await patchEvent(r1.body._id, {
        recurrenceRule: 'FREQ=WEEKLY;BYDAY=SA;UNTIL=20270101T235959'
    });
    expect(r2.status).toBe(200);
    if (db) {
        const saved = await db.collection('events').findOne({ _id: new ObjectId(r1.body._id) });
        expect(saved.isRepeating).toBe(true);
    }
});

// ── UPDATE: enforce ────────────────────────────────────────────────────────────

test('UPDATE: explicitly set isRepeating=false on event with live rule → 400 contradictory', async () => {
    // Create a properly recurring event
    const r1 = await postEvent(makeEventFixture({
        recurrenceRule: 'FREQ=WEEKLY;BYDAY=SA;UNTIL=20270101T235959',
        isRepeating: true,
    }));
    expect(r1.status).toBe(201);
    if (!r1.body._id) return;
    createdIds.push(r1.body._id);

    // Try to explicitly set isRepeating=false without clearing the rule → 400
    const r2 = await patchEvent(r1.body._id, { isRepeating: false });
    expect(r2.status).toBe(400);
    expect(r2.body.error).toMatch(/isRepeating=false/);
});

test('UPDATE: set rule AND isRepeating=false in same PATCH → 400 contradictory', async () => {
    const r1 = await postEvent(makeEventFixture({ isRepeating: false }));
    expect(r1.status).toBe(201);
    if (!r1.body._id) return;
    createdIds.push(r1.body._id);

    const r2 = await patchEvent(r1.body._id, {
        recurrenceRule: 'FREQ=WEEKLY;BYDAY=SA;UNTIL=20270101T235959',
        isRepeating: false,
    });
    expect(r2.status).toBe(400);
});
