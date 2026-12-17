// src/maintenance/backfill-event-tz-cascade-dryrun.js
//
// Event TZ cascade dry-run — after Phase 1 venue backfill
// For each venue updated in Phase 1, finds events where event.venueTimezone !== venue.timezone
// Reports counts and 10 sample before/after rows.
// NEVER writes UTC. DRY RUN ONLY.
//
// Usage: MONGODB_URI_TEST=<uri> node src/maintenance/backfill-event-tz-cascade-dryrun.js

'use strict';

const path = require('path');
const fs = require('fs');
const { MongoClient, ObjectId } = require('mongodb');

const ROLLBACK_PATH = path.resolve(
    __dirname,
    '../../../docs/regression-runs/venue-tz-rollback-2026-12-17T21-42-12-746Z.json'
);

async function main() {
    const mongoUri = process.env.MONGODB_URI_TEST;
    if (!mongoUri) {
        console.error('MONGODB_URI_TEST env var not set');
        process.exit(1);
    }

    // Load the rollback file to get the list of venues that were updated (and their new tz)
    if (!fs.existsSync(ROLLBACK_PATH)) {
        console.error('Rollback file not found:', ROLLBACK_PATH);
        console.error('Update ROLLBACK_PATH to point to the actual rollback file.');
        process.exit(1);
    }
    const rollbackData = JSON.parse(fs.readFileSync(ROLLBACK_PATH, 'utf8'));
    const updatedVenueIds = rollbackData.venues.map(v => v.venueId);

    const client = new MongoClient(mongoUri);
    await client.connect();
    const db = client.db();

    // Fetch current tz for all updated venues
    const venueIds = updatedVenueIds.map(id => new ObjectId(id));
    const venues = await db.collection('venues').find(
        { _id: { $in: venueIds } },
        { projection: { _id: 1, name: 1, timezone: 1 } }
    ).toArray();

    const venueTzMap = new Map();
    for (const v of venues) {
        if (v.timezone && v.timezone !== 'UTC') {
            venueTzMap.set(v._id.toString(), { name: v.name, tz: v.timezone });
        }
    }

    console.log(`Updated venues with valid tz: ${venueTzMap.size} of ${updatedVenueIds.length}`);

    // Find events on those venues where venueTimezone doesn't match
    const venueObjectIds = [...venueTzMap.keys()].map(id => new ObjectId(id));
    const now = new Date();

    const needsCascade = await db.collection('events').aggregate([
        {
            $match: {
                appId: { $in: [1, '1'] },
                isActive: { $ne: false },
                venueID: { $in: venueObjectIds },
            }
        },
        {
            $lookup: {
                from: 'venues',
                localField: 'venueID',
                foreignField: '_id',
                as: 'venue',
                pipeline: [{ $project: { timezone: 1 } }]
            }
        },
        { $unwind: '$venue' },
        {
            $match: {
                $expr: { $ne: ['$venueTimezone', '$venue.timezone'] }
            }
        },
        {
            $project: {
                _id: 1,
                title: 1,
                startDate: 1,
                venueID: 1,
                venueTimezone: 1,
                isDiscovered: 1,
                'venue.timezone': 1
            }
        }
    ]).toArray();

    // Split future vs past
    const future = needsCascade.filter(e => e.startDate > now);
    const past = needsCascade.filter(e => e.startDate <= now);

    console.log(`\nEvent cascade summary:`);
    console.log(`  Total events needing cascade: ${needsCascade.length}`);
    console.log(`  Future events (startDate > now): ${future.length}`);
    console.log(`  Past events: ${past.length}`);

    // Count by isDiscovered
    const byDisc = {};
    for (const e of needsCascade) {
        const key = String(e.isDiscovered);
        byDisc[key] = (byDisc[key] || 0) + 1;
    }
    console.log(`  By isDiscovered:`, JSON.stringify(byDisc));

    // Check for any UTC proposals (should be 0)
    const wouldWriteUtc = needsCascade.filter(e => e.venue?.timezone === 'UTC');
    console.log(`  Would-write-UTC (should be 0): ${wouldWriteUtc.length}`);

    // 10 sample rows
    console.log(`\n10 sample before/after (future-first):`);
    const samples = [...future.slice(0, 7), ...past.slice(0, 3)];
    for (const e of samples) {
        const newTz = e.venue?.timezone || '(null)';
        const isFuture = e.startDate > now ? 'FUTURE' : 'past';
        console.log(`  [${isFuture}] "${e.title?.slice(0, 50)}" | venueTimezone: ${e.venueTimezone || 'null'} → ${newTz} | start: ${e.startDate?.toISOString()?.slice(0,10)}`);
    }

    console.log(`\nFull JSON output:`);
    console.log(JSON.stringify({
        generated: new Date().toISOString(),
        env: 'test',
        summary: {
            total_cascade: needsCascade.length,
            future_cascade: future.length,
            past_cascade: past.length,
            by_isDiscovered: byDisc,
            would_write_utc: wouldWriteUtc.length,
        },
        samples: samples.map(e => ({
            id: e._id.toString(),
            title: e.title,
            startDate: e.startDate,
            current_venueTimezone: e.venueTimezone || null,
            new_venueTimezone: e.venue?.timezone || null,
            isFuture: e.startDate > now,
            isDiscovered: e.isDiscovered,
        }))
    }, null, 2));

    await client.close();
}

main().catch(err => {
    console.error('Fatal:', err);
    process.exit(1);
});
