#!/usr/bin/env node
// ============================================================
// Venue timezone dry-run report
// Finds venues with missing/wrong timezone and proposes corrections.
// NOTHING IS WRITTEN — output is a JSON report for Quinn/Toby review.
//
// Scope:
//   Category 1: timezone is null, undefined, or ''
//   Category 2: timezone === 'UTC' (treated as missing)
//   Category 3: non-US/CA venue carrying an America/* timezone (candidate wrong)
//
// Resolution priority:
//   1. geo-tz from venue lat/lng coordinates
//   2. getTimezoneForVenue (city → state → country heuristic) — only if confident
//
// Usage:
//   node scripts/backfill-venue-timezone-dryrun.js [--app-id=1] [--env=test|prod]
//   node scripts/backfill-venue-timezone-dryrun.js --app-id=1 --env=test > /tmp/venue-tz-dryrun.json
// ============================================================

const { MongoClient } = require('mongodb');
const { find: geoTzFind } = require('geo-tz');
const { getTimezoneForVenue } = require('../utils/timezoneMapping');

const args = process.argv.slice(2);
const flags = {
    appId: parseInt((args.find(a => a.startsWith('--app-id=')) || '--app-id=1').split('=')[1], 10),
    env: (args.find(a => a.startsWith('--env=')) || '--env=test').split('=')[1],
};

const ENV_URIS = {
    test: process.env.MONGODB_URI_TEST || process.env.MONGODB_URI,
    prod: process.env.MONGODB_URI_PROD || process.env.MONGODB_URI,
};

function resolveFromCoords(venue) {
    const lat = venue.latitude ?? (venue.geolocation?.coordinates?.[1]);
    const lng = venue.longitude ?? (venue.geolocation?.coordinates?.[0]);
    if (lat != null && lng != null && !isNaN(lat) && !isNaN(lng)) {
        const zones = geoTzFind(lat, lng);
        if (zones && zones.length > 0) return { tz: zones[0], source: 'geo_coordinates' };
    }
    return null;
}

function resolveFromHeuristic(venue) {
    const derived = getTimezoneForVenue(venue);
    if (!derived) return null;
    // Only trust the America/New_York default if the venue is verifiably in an ET region
    if (derived === 'America/New_York') {
        const country = (venue.country || '').toUpperCase();
        const isUS = country === 'US' || country === 'USA' || country === 'UNITED STATES';
        if (!isUS) return null; // Don't trust default for non-US
    }
    return { tz: derived, source: derived.startsWith('America/') ? 'city_map' : 'country_map' };
}

function isNonUsCa(venue) {
    const country = (venue.country || '').toUpperCase().trim();
    const nonUsVariants = ['US', 'USA', 'UNITED STATES', 'U.S.A', 'U.S.'];
    const nonCaVariants = ['CA', 'CAN', 'CANADA'];
    return !nonUsVariants.includes(country) && !nonCaVariants.includes(country) && country !== '';
}

// US-only canonical zones — not applicable to non-US/CA venues
const US_ONLY_ZONES = new Set([
    'America/New_York', 'America/Chicago', 'America/Denver',
    'America/Los_Angeles', 'America/Phoenix', 'America/Anchorage',
    'Pacific/Honolulu',
]);

// country code/name → expected tz continent prefix
const COUNTRY_CONTINENT = {
    // Europe
    DE: 'Europe', AT: 'Europe', CH: 'Europe', FR: 'Europe', IT: 'Europe',
    ES: 'Europe', PT: 'Europe', GB: 'Europe', UK: 'Europe', IE: 'Europe',
    NL: 'Europe', BE: 'Europe', LU: 'Europe', DK: 'Europe', SE: 'Europe',
    NO: 'Europe', FI: 'Europe', PL: 'Europe', CZ: 'Europe', SK: 'Europe',
    HU: 'Europe', SI: 'Europe', HR: 'Europe', RS: 'Europe', BA: 'Europe',
    ME: 'Europe', MK: 'Europe', AL: 'Europe', GR: 'Europe', TR: 'Europe',
    RO: 'Europe', BG: 'Europe', MD: 'Europe', UA: 'Europe', BY: 'Europe',
    RU: 'Europe', EE: 'Europe', LV: 'Europe', LT: 'Europe', MT: 'Europe',
    CY: 'Europe', IS: 'Europe', LI: 'Europe', SM: 'Europe', MC: 'Europe',
    AD: 'Europe', VA: 'Europe', SLOVENIA: 'Europe', SLOVAKIA: 'Europe',
    CROATIA: 'Europe', HUNGARY: 'Europe', CZECHIA: 'Europe', AUSTRIA: 'Europe',
    GERMANY: 'Europe', FRANCE: 'Europe', ITALY: 'Europe', SPAIN: 'Europe',
    PORTUGAL: 'Europe', 'UNITED KINGDOM': 'Europe', NETHERLANDS: 'Europe',
    BELGIUM: 'Europe', SWITZERLAND: 'Europe', TURKEY: 'Europe',
    UKRAINE: 'Europe', RUSSIA: 'Europe', POLAND: 'Europe', ROMANIA: 'Europe',
    BULGARIA: 'Europe', SERBIA: 'Europe', FINLAND: 'Europe', SWEDEN: 'Europe',
    NORWAY: 'Europe', DENMARK: 'Europe', GREECE: 'Europe',
    // Asia
    IL: 'Asia', JP: 'Asia', CN: 'Asia', KR: 'Asia', IN: 'Asia',
    TH: 'Asia', SG: 'Asia', MY: 'Asia', ID: 'Asia', PH: 'Asia',
    VN: 'Asia', HK: 'Asia', TW: 'Asia', AE: 'Asia', SA: 'Asia',
    QA: 'Asia', BH: 'Asia', KW: 'Asia', OM: 'Asia', JO: 'Asia',
    LB: 'Asia', SY: 'Asia', IQ: 'Asia', IR: 'Asia', PK: 'Asia',
    BD: 'Asia', NP: 'Asia', LK: 'Asia', MM: 'Asia', KH: 'Asia',
    LA: 'Asia', MN: 'Asia', UZ: 'Asia', KZ: 'Asia', AZ: 'Asia',
    GE: 'Asia', AM: 'Asia', ISRAEL: 'Asia', JAPAN: 'Asia',
    // Africa
    ZA: 'Africa', NG: 'Africa', EG: 'Africa', MA: 'Africa', TN: 'Africa',
    KE: 'Africa', ET: 'Africa', GH: 'Africa', CI: 'Africa', SN: 'Africa',
    'SOUTH AFRICA': 'Africa', NIGERIA: 'Africa', EGYPT: 'Africa',
    MOROCCO: 'Africa', KENYA: 'Africa',
    // Australia/Oceania
    AU: 'Australia', NZ: 'Pacific', AUSTRALIA: 'Australia', 'NEW ZEALAND': 'Pacific',
};

function getSanityFlags(proposed_tz, country) {
    const flags = [];
    if (!proposed_tz) return flags;
    const c = (country || '').toUpperCase().trim();

    // Flag 1: canonical US-only timezone on a non-US/CA country
    if (US_ONLY_ZONES.has(proposed_tz) && isNonUsCa({ country })) {
        flags.push('suspect_us_only_zone');
    }

    // Flag 2: continent mismatch (expected continent ≠ proposed tz prefix)
    const expectedContinent = COUNTRY_CONTINENT[c];
    if (expectedContinent) {
        const tzPrefix = proposed_tz.split('/')[0];
        if (tzPrefix !== expectedContinent) {
            flags.push('continent_mismatch');
        }
    }

    return flags;
}

async function main() {
    const uri = ENV_URIS[flags.env];
    if (!uri) {
        console.error('No MongoDB URI found. Set MONGODB_URI or MONGODB_URI_TEST/PROD env var.');
        process.exit(1);
    }

    const client = new MongoClient(uri);
    await client.connect();
    const db = client.db();

    // appId stored as string in this DB; match both forms
    const venues = await db.collection('venues').find({ appId: { $in: [flags.appId, String(flags.appId)] } }).toArray();
    await client.close();

    const report = [];
    const summary = { total_venues: venues.length, cat1_missing: 0, cat2_utc: 0, cat3_wrong: 0, update: 0, skip_same: 0, unresolvable: 0 };

    for (const v of venues) {
        const currentTz = v.timezone || null;
        const isMissing = !currentTz || currentTz === '';
        const isUtc = currentTz === 'UTC';
        const isWrongAmerica = !isMissing && !isUtc && currentTz.startsWith('America/') && isNonUsCa(v);

        let category = null;
        if (isMissing) { category = 1; summary.cat1_missing++; }
        else if (isUtc) { category = 2; summary.cat2_utc++; }
        else if (isWrongAmerica) { category = 3; summary.cat3_wrong++; }
        else continue; // Not in scope

        // Resolve proposed timezone
        let proposed = null;
        let source = null;

        const geoResult = resolveFromCoords(v);
        if (geoResult) {
            proposed = geoResult.tz;
            source = geoResult.source;
        } else {
            const heurResult = resolveFromHeuristic(v);
            if (heurResult) {
                proposed = heurResult.tz;
                source = heurResult.source;
            }
        }

        let action;
        if (!proposed) {
            action = 'unresolvable';
            summary.unresolvable++;
        } else if (proposed === currentTz) {
            action = 'skip_same';
            summary.skip_same++;
        } else {
            action = 'update';
            summary.update++;
        }

        const sanityFlags = getSanityFlags(proposed, v.country);

        report.push({
            venueId: v._id.toString(),
            name: v.name || '',
            city: v.city || '',
            state: v.state || '',
            country: v.country || '',
            lat: v.latitude ?? null,
            lng: v.longitude ?? null,
            current_tz: currentTz,
            proposed_tz: proposed,
            source: source || 'none',
            action,
            category,
            sanity_flags: sanityFlags,
        });
    }

    const flaggedRows = report.filter(r => r.sanity_flags && r.sanity_flags.length > 0);
    const output = {
        generated_at: new Date().toISOString(),
        env: flags.env,
        appId: flags.appId,
        summary,
        flagged_rows_count: flaggedRows.length,
        flagged_rows: flaggedRows,
        venues: report,
    };
    console.log(JSON.stringify(output, null, 2));
    process.stderr.write(`\nSummary: ${summary.total_venues} venues total | cat1_missing=${summary.cat1_missing} cat2_utc=${summary.cat2_utc} cat3_wrong=${summary.cat3_wrong} | update=${summary.update} skip_same=${summary.skip_same} unresolvable=${summary.unresolvable}\n`);
    if (flaggedRows.length > 0) {
        process.stderr.write(`\nFLAGGED ROWS (${flaggedRows.length}) — require manual review before apply:\n`);
        for (const r of flaggedRows) {
            process.stderr.write(`  [${r.sanity_flags.join(',')}] ${r.name} | ${r.city}, ${r.country} | lat=${r.lat} lng=${r.lng} | ${r.current_tz} → ${r.proposed_tz} (${r.source})\n`);
        }
    }
}

main().catch(err => { console.error(err); process.exit(1); });
