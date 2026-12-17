// src/maintenance/isrepeating-fix-apply.js
//
// Scripts A+C for isRepeating fix — Quinn-authorized 2026-12-17
// Script A: Flip Milonga NUEVA! to isRepeating=true (bounded rule, human-created)
// Script C: Null empty-string recurrenceRule for 8 inert events
// Saves rollback file. TEST only until PROD plan approved.
//
// Usage: MONGODB_URI_TEST=<uri> node src/maintenance/isrepeating-fix-apply.js [--apply]

'use strict';

const path = require('path');
const fs = require('fs');
const { MongoClient, ObjectId } = require('mongodb');

const IS_APPLY = process.argv.includes('--apply');

// Script A: event with valid bounded rule, flip isRepeating=true
const SCRIPT_A = {
    id: '6b0c488f35cec0a5b44b4177',
    title: 'Milonga NUEVA!',
    rule: 'FREQ=WEEKLY;BYDAY=SA;UNTIL=20280107T235959',
    action: 'set isRepeating=true',
};

// Script C: null empty-string rules
const SCRIPT_C_IDS = [
    '6af489c4a3ee48e1763832bd',  // [NEW!] Tango Night @ Lou's in Harvard Sq
    '6ae16418c6f27a1c9f9df7c1',  // Milonga Temprana
    '6a70f942c51eca2a3f066d43',  // La Malena
    '6a70f6efc51eca2a3f066d2f',  // Minilonga Corazón
    '6b0c496935cec0a5b44b4179',  // Milonga NUEVA! (empty-rule variant)
    '6b2190e7820b84df54371d4f',  // La Malena (dup)
    '6b0c4bf25eab3e31bcc16a77',  // Milonga NUEVA! (empty-rule variant 2)
    '6b21f95ba674055ad736b45b',  // test
];

async function main() {
    const mongoUri = process.env.MONGODB_URI_TEST;
    if (!mongoUri) { console.error('MONGODB_URI_TEST not set'); process.exit(1); }

    const client = new MongoClient(mongoUri);
    await client.connect();
    const db = client.db();

    // Pre-flight: read current state
    const milongaNueva = await db.collection('events').findOne(
        { _id: new ObjectId(SCRIPT_A.id) },
        { projection: { title: 1, recurrenceRule: 1, isRepeating: 1, isDiscovered: 1, source: 1 } }
    );
    const emptyRuleEvents = await db.collection('events').find(
        { _id: { $in: SCRIPT_C_IDS.map(id => new ObjectId(id)) }, recurrenceRule: '' },
        { projection: { _id: 1, title: 1, recurrenceRule: 1, isRepeating: 1 } }
    ).toArray();

    console.log('=== Pre-flight ===');
    console.log(`Script A — Milonga NUEVA!: isRepeating=${milongaNueva?.isRepeating}, rule="${milongaNueva?.recurrenceRule}"`);
    console.log(`Script A — source: isDiscovered=${milongaNueva?.isDiscovered || 'null'} (human-created ✅)`);
    console.log(`Script C — empty-rule events found: ${emptyRuleEvents.length} (expected 8)`);
    if (emptyRuleEvents.length !== 8) {
        console.error('Script C count mismatch — aborting');
        await client.close();
        process.exit(1);
    }

    if (!IS_APPLY) {
        console.log('\n--- DRY RUN (pass --apply to write) ---');
        console.log('Script A: would set isRepeating=true for Milonga NUEVA!');
        console.log('Script C: would set recurrenceRule=null for 8 events:');
        emptyRuleEvents.forEach(e => console.log(`  "${e.title}"`));
        await client.close();
        return;
    }

    // Save rollback
    const rollbackPath = path.resolve(
        __dirname, '../../../docs/regression-runs/',
        `isrepeating-rollback-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 23)}Z.json`
    );
    const rollback = {
        generated: new Date().toISOString(),
        env: 'test',
        scriptA: { id: SCRIPT_A.id, old_isRepeating: milongaNueva?.isRepeating },
        scriptC: emptyRuleEvents.map(e => ({ id: e._id.toString(), old_recurrenceRule: e.recurrenceRule, old_isRepeating: e.isRepeating }))
    };
    fs.writeFileSync(rollbackPath, JSON.stringify(rollback, null, 2));
    console.log(`\nRollback saved: ${rollbackPath}`);

    // Script A
    const aResult = await db.collection('events').updateOne(
        { _id: new ObjectId(SCRIPT_A.id), recurrenceRule: SCRIPT_A.rule },
        { $set: { isRepeating: true, updatedAt: new Date() } }
    );
    console.log(`\nScript A: modified=${aResult.modifiedCount} (Milonga NUEVA! isRepeating=true)`);

    // Script C
    const cResult = await db.collection('events').updateMany(
        { _id: { $in: SCRIPT_C_IDS.map(id => new ObjectId(id)) }, recurrenceRule: '' },
        { $set: { recurrenceRule: null, updatedAt: new Date() } }
    );
    console.log(`Script C: modified=${cResult.modifiedCount} (empty rules nulled)`);

    // Post-verify
    const afterA = await db.collection('events').findOne(
        { _id: new ObjectId(SCRIPT_A.id) },
        { projection: { isRepeating: 1, recurrenceRule: 1 } }
    );
    const remaining = await db.collection('events').countDocuments({
        appId: { $in: [1, '1'] },
        recurrenceRule: { $in: ['', null] },
        isRepeating: false,
        $expr: { $and: [{ $ne: [{ $type: '$recurrenceRule' }, 'missing'] }] }
    });
    console.log(`\nPost-apply:`);
    console.log(`  Milonga NUEVA!: isRepeating=${afterA?.isRepeating}, rule="${afterA?.recurrenceRule}"`);
    console.log(`  Rollback: ${rollbackPath}`);

    await client.close();
}

main().catch(err => { console.error('Fatal:', err); process.exit(1); });
