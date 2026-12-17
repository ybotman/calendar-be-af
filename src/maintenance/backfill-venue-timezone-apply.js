// src/maintenance/backfill-venue-timezone-apply.js
//
// Phase 1 venue TZ backfill — TEST ONLY (Quinn-authorized 2026-12-17)
// Applies the tz proposals from backfill-venue-timezone-dryrun.js
//
// Usage:
//   node src/maintenance/backfill-venue-timezone-apply.js            # dry-run (default, safe)
//   node src/maintenance/backfill-venue-timezone-apply.js --apply    # write to DB
//
// Pre-flight: compares venue list against exclusion list; aborts if count is unexpected.
// Writes rollback file to docs/regression-runs/venue-tz-rollback-<timestamp>.json before any writes.
// Idempotent: re-running --apply after a successful run skips already-correct venues.
// ONLY updates the `timezone` field — does not touch updatedAt or any other field.

'use strict';

const path = require('path');
const fs = require('fs');
const { MongoClient, ObjectId } = require('mongodb');

const IS_APPLY = process.argv.includes('--apply');
const REPORT_PATH = path.resolve(__dirname, '../../../docs/regression-runs/venue-tz-dryrun-2026-12-17-TEST.json');
const ROLLBACK_DIR = path.resolve(__dirname, '../../../docs/regression-runs');

// Venue IDs to EXCLUDE regardless of dry-run proposal.
// These have wrong coordinates (blob or East Texas fallback) and would get a wrong-country tz.
const EXCLUDED_IDS = new Set([
    '698a5218deba0f261cb7f73e',   // Buenos Aires Argentina (AR) — Charleston SC blob coords
    '69ea42f03f55ae66ba506855',   // Band Hall (London UK) — East Texas coords (32.238, -94.940)
]);

// Venue names confirmed safe even though they triggered sanity flags (Quinn-authorized 2026-12-17)
const SAFE_FLAGGED_NAMES = new Set([
    'Studio West School of Dance',  // suspect_us_only_zone: LA→Phoenix is correct for Tucson AZ
    'Funchal',                       // continent_mismatch: Atlantic/Madeira is correct (not Europe/)
    'Los Llanos',                    // continent_mismatch: Atlantic/Canary is correct
    'La Orotava',                    // continent_mismatch: Atlantic/Canary is correct
]);

// Exact blob coordinate pairs (lat rounded to 4 dp) to double-check exclusions at runtime
const EXACT_BLOB_SET = new Set([
    '33.0467,-80.1086',  // Charleston SC
    '40.7622,-73.9869',  // NYC upper east
    '37.7879,-122.4075', // SF city center
    '38.581,-121.4939',  // Sacramento city center
]);

function blobKey(lat, lng) {
    return `${Math.round(lat * 10000) / 10000},${Math.round(lng * 10000) / 10000}`;
}

async function main() {
    // --- Load dry-run report ---
    if (!fs.existsSync(REPORT_PATH)) {
        console.error('Dry-run report not found:', REPORT_PATH);
        process.exit(1);
    }
    const report = JSON.parse(fs.readFileSync(REPORT_PATH, 'utf8'));
    const allVenues = report.venues || report.updates || [];

    // --- Build apply list ---
    const toApply = [];
    const skipped = [];

    for (const v of allVenues) {
        if (v.action !== 'update') continue;

        const id = v.venueId;
        const name = v.name;
        const lat = v.lat;
        const lng = v.lng;
        const flags = v.sanity_flags || [];
        const proposed = v.proposed_tz;

        if (!proposed || proposed === 'UTC') {
            skipped.push({ id, name, reason: 'proposed_tz missing or UTC' });
            continue;
        }

        if (EXCLUDED_IDS.has(id)) {
            skipped.push({ id, name, reason: 'explicit_exclude' });
            continue;
        }

        const onBlob = EXACT_BLOB_SET.has(blobKey(lat, lng));
        const hasDangerFlags = flags.includes('suspect_us_only_zone') || flags.includes('continent_mismatch');

        if ((onBlob || hasDangerFlags) && !SAFE_FLAGGED_NAMES.has(name)) {
            skipped.push({ id, name, reason: `flagged/blob (flags: ${flags.join(',')})` });
            continue;
        }

        toApply.push({
            venueId: id,
            name,
            current_tz: v.current_tz,
            proposed_tz: proposed,
            category: v.category,
        });
    }

    console.log(`\nPre-flight check:`);
    console.log(`  Dry-run total updates: ${allVenues.filter(v => v.action === 'update').length}`);
    console.log(`  Excluded (blob/flagged): ${skipped.length}`);
    console.log(`    - ${skipped.map(s => `${s.name} (${s.reason})`).join('\n    - ')}`);
    console.log(`  To apply: ${toApply.length}`);

    // Pre-flight count check (621 = 623 - 2 explicit excludes; note: 4 safe-flagged rows included)
    // Quinn quoted 617 from an earlier estimate; actual dry-run data shows 621.
    // If this check fails, abort and investigate before proceeding.
    const EXPECTED_COUNT = 621;
    if (toApply.length !== EXPECTED_COUNT) {
        console.error(`\n❌ PRE-FLIGHT FAILED: expected ${EXPECTED_COUNT} updates, got ${toApply.length}. Aborting.`);
        console.error('Investigate before proceeding. Skipped venues:');
        for (const s of skipped) console.error(`  ${s.id} | ${s.name} | ${s.reason}`);
        process.exit(1);
    }
    console.log(`  ✅ Pre-flight count: ${toApply.length} matches expected ${EXPECTED_COUNT}`);

    if (!IS_APPLY) {
        console.log('\n--- DRY RUN (pass --apply to write) ---');
        console.log('Sample of first 10 updates:');
        for (const v of toApply.slice(0, 10)) {
            console.log(`  ${v.name}: ${v.current_tz || 'null'} → ${v.proposed_tz}`);
        }
        console.log(`\n${toApply.length} venues would be updated.`);
        return;
    }

    // --- APPLY MODE ---
    const mongoUri = process.env.MONGODB_URI_TEST;
    if (!mongoUri) {
        console.error('MONGODB_URI_TEST env var not set');
        process.exit(1);
    }

    const client = new MongoClient(mongoUri);
    await client.connect();
    const db = client.db();

    // Write rollback file BEFORE any writes
    const rollbackTs = new Date().toISOString().replace(/[:.]/g, '-');
    const rollbackPath = path.join(ROLLBACK_DIR, `venue-tz-rollback-${rollbackTs}.json`);
    const rollbackData = {
        generated: new Date().toISOString(),
        env: 'test',
        appId: 1,
        note: 'Rollback by: db.venues.updateOne({_id:ObjectId(venueId)},{$set:{timezone:old_timezone}})',
        venues: toApply.map(v => ({ venueId: v.venueId, name: v.name, old_timezone: v.current_tz || null })),
    };
    fs.writeFileSync(rollbackPath, JSON.stringify(rollbackData, null, 2));
    console.log(`\nRollback file saved: ${rollbackPath}`);

    // Apply updates
    let updated = 0;
    let skippedAlreadyCorrect = 0;
    let errors = 0;

    for (const v of toApply) {
        try {
            // Idempotent: skip if already correct
            const current = await db.collection('venues').findOne(
                { _id: new ObjectId(v.venueId) },
                { projection: { timezone: 1 } }
            );
            if (!current) {
                console.warn(`  SKIP (not found): ${v.venueId} ${v.name}`);
                errors++;
                continue;
            }
            if (current.timezone === v.proposed_tz) {
                skippedAlreadyCorrect++;
                continue;
            }
            // Only update timezone field — do NOT touch updatedAt or any other field
            await db.collection('venues').updateOne(
                { _id: new ObjectId(v.venueId) },
                { $set: { timezone: v.proposed_tz } }
            );
            updated++;
        } catch (err) {
            console.error(`  ERROR on ${v.venueId}: ${err.message}`);
            errors++;
        }
    }

    await client.close();

    console.log(`\n--- APPLY COMPLETE ---`);
    console.log(`  Updated: ${updated}`);
    console.log(`  Already correct (skipped): ${skippedAlreadyCorrect}`);
    console.log(`  Errors: ${errors}`);
    console.log(`  Rollback file: ${rollbackPath}`);

    if (errors > 0) {
        console.error(`\n❌ ${errors} errors — check output above`);
        process.exit(1);
    }
}

main().catch(err => {
    console.error('Fatal:', err);
    process.exit(1);
});
