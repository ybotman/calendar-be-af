// src/maintenance/backfill-event-tz-cascade-apply.js
//
// Event TZ cascade apply — Phase 1 follow-on (TEST only)
// Finds all events where event.venueTimezone !== venue.timezone, applies fix.
// Saves rollback file. Skips excluded venues and events where the proposed tz
// is worse than the current tz (blob-coord contamination discovered in reconcile).
// NEVER writes UTC.
//
// Usage: MONGODB_URI_TEST=<uri> node src/maintenance/backfill-event-tz-cascade-apply.js [--apply]

'use strict';

const path = require('path');
const fs = require('fs');
const { MongoClient, ObjectId } = require('mongodb');

const IS_APPLY = process.argv.includes('--apply');

// Explicitly excluded venue IDs (same as Phase 1 venue backfill)
const EXCLUDED_VENUE_IDS = new Set([
    '698a5218deba0f261cb7f73e',   // Buenos Aires Argentina (AR) — Charleston SC blob coords
    '69ea42f03f55ae66ba506855',   // Band Hall (London UK) — East Texas coords
]);

// Skip these event IDs: the proposed tz is a real IANA zone but would propagate
// a blob-coord error (venue has wrong Australian or US-West coords).
// These should be fixed by the Phase 2 coord fix, not by this cascade.
// Explanation for each:
//   Slovenia - Rogaska venues on Sacramento blob → America/Los_Angeles (wrong for Slovenia)
//   "Vilnius" venue with Australian coords → Australia/Sydney (wrong for Lithuania)
//   "Budapest" venue with Australian coords → Australia/Sydney (wrong for Hungary)
//   "Zakopane" venue with Australian coords → Australia/Sydney (wrong for Poland)
//   "Perpignan" venue with Australian coords → Australia/Sydney (wrong for France)
//   Perth venues whose coords returned Australia/Sydney in Phase 1 → Australia/Perth is correct
//   Brisbane venue whose coords returned Australia/Sydney → Australia/Brisbane uses no DST; not equivalent
const SKIP_EVENT_IDS = new Set([
    '69f1446c363703c39d28fc78',   // Tango Embrace Slovenia Encuentro — UTC→America/Los_Angeles
    '69f1446b363703c39d28fc74',   // Tango Embrace Slovenia 2027 — UTC→America/Los_Angeles
    '69f1446c363703c39d28fc76',   // Tango Embrace Slovenia Encuentro (dup) — UTC→America/Los_Angeles
    '69f14467363703c39d28fc5f',   // Caminito New Year Tango Event — venue=Vilnius, UTC→Australia/Sydney
    '69f14467363703c39d28fc5e',   // New Year Tango Marathon — venue=Budapest, UTC→Australia/Sydney
    '69f1446b363703c39d28fc72',   // Tango Infinity 3.0 — venue=Zakopane, UTC→Australia/Sydney
    '69f1446b363703c39d28fc75',   // El Palacio Encuentro Milonguero — venue=Perpignan, UTC→Australia/Sydney
    '69cdc24c67824002ed821763',   // Perth Tango Society Workshop — Australia/Perth→Australia/Sydney
    '69cdc24d67824002ed821770',   // Práctica de los Domingos — Australia/Perth→Australia/Sydney
    '69cdc24c67824002ed821765',   // Alma de Tango Practilonga — Australia/Brisbane→Australia/Sydney
]);

async function main() {
    const mongoUri = process.env.MONGODB_URI_TEST;
    if (!mongoUri) { console.error('MONGODB_URI_TEST not set'); process.exit(1); }

    const client = new MongoClient(mongoUri);
    await client.connect();
    const db = client.db();

    // Find all events where event tz != venue tz
    const mismatch = await db.collection('events').aggregate([
        { $match: { appId: { $in: [1, '1'] }, isActive: { $ne: false } } },
        {
            $lookup: {
                from: 'venues', localField: 'venueID', foreignField: '_id', as: 'v',
                pipeline: [{ $project: { timezone: 1, name: 1 } }]
            }
        },
        { $unwind: { path: '$v', preserveNullAndEmptyArrays: true } },
        {
            $match: {
                $expr: {
                    $and: [
                        { $ne: ['$venueTimezone', null] },
                        { $ne: ['$venueTimezone', ''] },
                        { $ne: ['$venueTimezone', { $ifNull: ['$v.timezone', '__MISSING__'] }] }
                    ]
                }
            }
        },
        { $project: { _id: 1, title: 1, venueID: 1, venueTimezone: 1, 'v.timezone': 1, 'v.name': 1 } }
    ]).toArray();

    console.log(`Total mismatch events found: ${mismatch.length}`);

    const toApply = [], skipped_excluded = [], skipped_would_utc = [], skipped_blob_error = [];

    for (const e of mismatch) {
        const eid = e._id.toString();
        const vid = e.venueID?.toString();
        const newTz = e.v?.timezone;

        if (EXCLUDED_VENUE_IDS.has(vid)) { skipped_excluded.push({ id: eid, title: e.title?.slice(0, 50) }); continue; }
        if (SKIP_EVENT_IDS.has(eid)) { skipped_blob_error.push({ id: eid, title: e.title?.slice(0, 50), old: e.venueTimezone, proposed: newTz }); continue; }
        if (!newTz || newTz === 'UTC') { skipped_would_utc.push({ id: eid, title: e.title?.slice(0, 50) }); continue; }

        toApply.push({ id: eid, title: e.title?.slice(0, 50), old: e.venueTimezone, new: newTz });
    }

    console.log(`\nClassification:`);
    console.log(`  To apply: ${toApply.length}`);
    console.log(`  Skipped (excluded venue): ${skipped_excluded.length}`);
    console.log(`  Skipped (would write UTC): ${skipped_would_utc.length}`);
    console.log(`  Skipped (blob-coord error — Phase 2): ${skipped_blob_error.length}`);
    console.log(`\nBlob-error skipped events (sent to Quinn for Phase 2):`);
    skipped_blob_error.forEach(e => console.log(`  ${e.old} → ${e.proposed} | "${e.title}"`));

    if (!IS_APPLY) {
        console.log(`\n--- DRY RUN (pass --apply to write) ---`);
        console.log(`Would update ${toApply.length} events:`);
        toApply.forEach(e => console.log(`  "${e.title}" | ${e.old} → ${e.new}`));
        await client.close();
        return;
    }

    // Save rollback
    const rollbackPath = path.resolve(
        __dirname,
        '../../../docs/regression-runs/',
        `event-tz-rollback-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 23)}Z.json`
    );
    const rollback = {
        generated: new Date().toISOString(),
        env: 'test',
        events: toApply.map(e => ({ eventId: e.id, old_venueTimezone: e.old }))
    };
    fs.writeFileSync(rollbackPath, JSON.stringify(rollback, null, 2));
    console.log(`\nRollback file saved: ${rollbackPath}`);

    // Apply
    let updated = 0, alreadyCorrect = 0, errors = 0;
    for (const e of toApply) {
        try {
            const result = await db.collection('events').updateOne(
                { _id: new ObjectId(e.id), venueTimezone: e.old },
                { $set: { venueTimezone: e.new } }
            );
            if (result.modifiedCount === 1) updated++;
            else alreadyCorrect++;
        } catch (err) {
            console.error(`Error updating ${e.id}: ${err.message}`);
            errors++;
        }
    }

    console.log(`\n--- APPLY COMPLETE ---`);
    console.log(`  Updated: ${updated}`);
    console.log(`  Already correct (skipped): ${alreadyCorrect}`);
    console.log(`  Errors: ${errors}`);
    console.log(`  Rollback: ${rollbackPath}`);

    // Post-check
    const remaining = await db.collection('events').aggregate([
        { $match: { appId: { $in: [1, '1'] }, isActive: { $ne: false } } },
        { $lookup: { from: 'venues', localField: 'venueID', foreignField: '_id', as: 'v', pipeline: [{ $project: { timezone: 1 } }] } },
        { $unwind: { path: '$v', preserveNullAndEmptyArrays: true } },
        { $match: { $expr: { $and: [{ $ne: ['$venueTimezone', null] }, { $ne: ['$venueTimezone', ''] }, { $ne: ['$venueTimezone', { $ifNull: ['$v.timezone', '__MISSING__'] }] }] } } },
        { $count: 'n' }
    ]).toArray();
    const utcRemaining = await db.collection('events').countDocuments({ appId: { $in: [1, '1'] }, isActive: { $ne: false }, venueTimezone: 'UTC' });

    console.log(`\nPost-apply counts:`);
    console.log(`  Events with venueTimezone='UTC': ${utcRemaining}`);
    console.log(`  Events with event.tz !== venue.tz: ${remaining[0]?.n || 0} (expected: ${skipped_blob_error.length} blob-error skips)`);

    await client.close();
}

main().catch(err => { console.error('Fatal:', err); process.exit(1); });
