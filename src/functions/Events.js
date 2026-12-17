// src/functions/Events.js
// Domain: Events - All event CRUD operations with MongoDB integration
const { app } = require('@azure/functions');
const { MongoClient, ObjectId } = require('mongodb');
const { standardMiddleware } = require('../middleware');
const { firebaseAuth, unauthorizedResponse } = require('../middleware/firebaseAuth');
const { enrichEventsWithTimezone } = require('../utils/timezoneService');
const { logEventActivity, getChanges, getIpAddress, getUserEmailForLog } = require('../utils/activityLog');
// CALBEAF-110: classifyAndEnrichEvent superseded by runDataQualityPipeline (Phase 6 wiring).
// Old import retained as no-op reference until eventClassification.js is fully retired.
const { runDataQualityPipeline } = require('../utils/enrichment');
// CALBEAF-171: BE defense-in-depth — reject Events_Create/Update without categoryFirstId.
const { validateCategoryFirstIdPresence } = require('../utils/eventCategoryValidation');
const { getTimezoneForVenue } = require('../utils/timezoneMapping');
const { find: geoTzFind } = require('geo-tz');

// CALBEAF-173: parentSlug resolver for parent-scoped events query.
// parentSlug is NOT denormalized on masteredcities (verified TEST 0/272, PROD 0/272 on
// 2026-05-04 via scripts/verify-parentslug-masteredcities.js). Mirrors the per-request
// compute pattern from SEO_GeoSummary.js + SEO_CityPage.js. A future Question/Delete/Simplify
// ticket should consolidate the three local toSlug copies into a shared utility.
function toSlug(name) {
    if (!name) return '';
    return name
        .normalize('NFKD')
        .replace(/[̀-ͯ]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '');
}

/**
 * Resolve the IANA timezone for a venue document.
 * Priority: geo coordinates (geo-tz) → city/state/country heuristic.
 * Returns null if neither resolves (caller must reject with 400).
 * 'UTC' is treated as missing — not a valid stored timezone.
 */
function resolveVenueTz(venue) {
    const existing = venue.timezone;
    if (existing && existing !== 'UTC') return existing;
    // Coordinates-first (geo-tz)
    const lat = venue.latitude ?? (venue.geolocation && venue.geolocation.coordinates && venue.geolocation.coordinates[1]);
    const lng = venue.longitude ?? (venue.geolocation && venue.geolocation.coordinates && venue.geolocation.coordinates[0]);
    if (lat != null && lng != null) {
        const zones = geoTzFind(lat, lng);
        if (zones && zones.length > 0) return zones[0];
    }
    // Fallback: city/state/country heuristic.
    // Pass timezone=null so getTimezoneForVenue does not echo back the invalid stored tz ('UTC').
    // getTimezoneForVenue also returns 'America/New_York' as ultimate default — only trust it
    // if the venue is in a region where that is plausible (US-state match or US country).
    const derived = getTimezoneForVenue({ ...venue, timezone: null });
    if (derived && derived !== 'UTC' && derived !== 'America/New_York') return derived;
    if (derived === 'America/New_York' && venue.state && venue.country && venue.country.toUpperCase().startsWith('US')) return derived;
    return null;
}

/**
 * Resolve a parentSlug (state slug for US, country slug for international) to the
 * list of masteredcity ObjectIds whose computed parentSlug matches.
 *
 * parentSlug = toSlug(stateName) for US cities, toSlug(countryName) for international.
 * Mirrors SEO_GeoSummary.js compute logic exactly.
 *
 * @param {Db} db - MongoDB database handle
 * @param {string} parentSlug - parent slug to resolve (e.g. "california", "australia")
 * @returns {Promise<ObjectId[]>} city IDs whose parentSlug matches; [] when no match
 *
 * Fail-closed: returns [] (NOT all cities) when no match. Caller must short-circuit
 * to empty events on [] — must NOT fall through to no-city-filter (which would return
 * all events). Per Fulton's feedback_orphaned_hierarchy_join_pattern memory rule.
 */
async function resolveParentSlugToCityIds(db, parentSlug) {
    if (!parentSlug) return [];

    const cityDocs = await db.collection('masteredcities').find(
        {},
        { projection: { _id: 1, stateName: 1, countryCode: 1 } }
    ).toArray();

    // Country lookup table for non-US cities (parentSlug is toSlug(countryName) for intl).
    // Matches SEO_GeoSummary.js fallback chain for masteredCountryName.
    const countries = await db.collection('masteredcountries').find(
        {},
        { projection: { countryCode: 1, countryName: 1 } }
    ).toArray();
    const countryNameByCode = new Map(
        countries.map(c => [c.countryCode || '', c.countryName])
    );

    const matchedIds = [];
    for (const city of cityDocs) {
        const isUS = city.countryCode === 'US';
        const parentName = isUS && city.stateName
            ? city.stateName
            : countryNameByCode.get(city.countryCode || '') || null;
        if (!parentName) continue;
        if (toSlug(parentName) === parentSlug) {
            matchedIds.push(city._id);
        }
    }
    return matchedIds;
}

// CALBEAF-112: Series-as-singletons FTPNTD Layer 2 heuristic.
// Detect if an organizer is submitting a same-title non-recurring event after
// ≥2 past non-recurring events of the same title in the last 30 days.
// Returns a seriesHint object when pattern matches; null otherwise.
// Non-blocking — creation proceeds; hint surfaces in response for FE to prompt user.
async function detectSeriesAsSingletons(db, appId, ownerOrganizerID, title, isRepeating) {
    if (!ownerOrganizerID || !title) return null;
    if (isRepeating) return null;  // already recurring — no hint needed
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 3600 * 1000);
    const ownerId = typeof ownerOrganizerID === 'string' ? new ObjectId(ownerOrganizerID) : ownerOrganizerID;
    const pastCount = await db.collection('events').countDocuments({
        appId,
        ownerOrganizerID: ownerId,
        title: title,  // exact match (title is usually identical for series-as-singletons)
        isRepeating: { $ne: true },
        startDate: { $gte: thirtyDaysAgo },
    });
    if (pastCount >= 2) {
        return {
            pattern: 'series-as-singletons',
            message: `This organizer has ${pastCount} prior non-recurring events with this exact title in the last 30 days. Consider publishing this as a recurring event instead (use isRepeating=true with a recurrenceRule).`,
            pastCount,
        };
    }
    return null;
}

// ============================================
// HELPER: Convert string IDs to ObjectId
// ============================================
/**
 * Convert string ID fields to MongoDB ObjectId
 * Handles the common case where frontend sends IDs as strings in JSON
 * @param {object} data - Event data object
 * @returns {object} - Data with ID fields converted to ObjectId
 */
function convertIdFields(data) {
    const idFields = [
        'ownerOrganizerID',
        'authorOrganizerID',
        'grantedOrganizerID',
        'alternateOrganizerID',
        'venueID',
        'categoryFirstId',
        'categorySecondId',
        'categoryThirdId',
        'masteredCityId',
        'masteredDivisionId',
        'masteredRegionId'
    ];

    for (const field of idFields) {
        if (data[field] && typeof data[field] === 'string') {
            try {
                data[field] = new ObjectId(data[field]);
            } catch (err) {
                // Invalid ObjectId string - leave as-is, will fail validation later
            }
        }
    }

    return data;
}

// ============================================
// FUNCTION 1: GET /api/events
// ============================================

/**
 * GET /api/events
 * List all events with optional filtering - CALBEAF-65/74: Express parity
 *
 * Query Parameters:
 * - appId: Application ID (1=TangoTiempo, 2=HarmonyJunction) (required)
 * - start: Filter events from date (YYYY-MM-DD) - Express parity
 * - end: Filter events to date (YYYY-MM-DD) - Express parity
 * - startDate: Alias for start (legacy support)
 * - endDate: Alias for end (legacy support)
 * - categoryId: Filter by category
 * - venueId: Filter by venue
 * - limit: Results per page (default: 100, max: 500)
 * - page: Page number (default: 1)
 * - active: Filter by isActive (default: "true")
 * - featured: Filter by isFeatured ("true"/"false")
 * - canceled: Filter by isCanceled ("true"/"false")
 * - discovered: Filter by isDiscovered ("true"/"false")
 * - includeAiGenerated: Include AI-generated events ("true"/"false", default excludes them)
 * - masteredRegionName: Filter by region name (string equality)
 * - masteredDivisionName: Filter by division name (string equality)
 * - masteredCityName: Filter by city name (string equality)
 * - cityIds: Filter by city ObjectIds (comma-separated or single)
 * - parentSlug: CALBEAF-173 — filter to events in cities under one parent (state slug
 *   for US, country slug for international, e.g. "california", "australia"). Resolves
 *   to a set of cityIds and applies the same masteredCityId $in filter as cityIds.
 *   Fail-closed: returns empty events if parentSlug doesn't match any city.
 * - organizerId: Filter by organizer ownership (matches owner, granted, or alternate)
 * - authorOrganizerId: Filter by original event creator (immutable field)
 * - useGeoSearch: Enable geo search ("true") — requires lat, lng
 * - lat: Latitude for geo search (-90 to 90)
 * - lng: Longitude for geo search (-180 to 180)
 * - radius: Search radius with unit (default: "50km", supports km/m/mi)
 * - useCity: Use masteredCityGeolocation instead of venueGeolocation ("true"/"false")
 * - sortByDistance: Sort results by distance from lat/lng ("true"/"false")
 * - travelWorthy: Filter by travelWorthy classification ("true"/"false") — CALBEAF-109
 * - beginnerFriendly: Filter by beginnerFriendly classification ("true"/"false") — CALBEAF-109
 *
 * Default Date Behavior (if no dates provided):
 * - start: First day of current month
 * - end: Last day of 6 months from now
 *
 * IMPORTANT: Recurring events are ALWAYS returned regardless of date filter!
 *
 * Response: { events: [...], pagination: { total, page, limit, pages } }
 */
async function eventsGetHandler(request, context) {
    // Extract query parameters - support both 'start/end' (Express) and 'startDate/endDate' (legacy)
    const appId = request.query.get('appId');
    const startParam = request.query.get('start') || request.query.get('startDate');
    const endParam = request.query.get('end') || request.query.get('endDate');
    const categoryId = request.query.get('categoryId');
    const venueId = request.query.get('venueId');
    const page = request.query.get('page') || '1';
    const limit = request.query.get('limit') || '100';

    // CALBEAF-74: Additional query params — Express parity (items 1-6)
    // Boolean flags
    const featured = request.query.get('featured');
    const canceled = request.query.get('canceled');
    const discovered = request.query.get('discovered');
    const includeAiGenerated = request.query.get('includeAiGenerated');

    // CALBEAF-109: Classification filters
    const travelWorthy = request.query.get('travelWorthy');
    const beginnerFriendly = request.query.get('beginnerFriendly');
    const forBeginners = request.query.get('forBeginners');

    // Location name filters
    const masteredRegionName = request.query.get('masteredRegionName');
    const masteredDivisionName = request.query.get('masteredDivisionName');
    const masteredCityName = request.query.get('masteredCityName');

    // Multi-city filter
    const cityIds = request.query.get('cityIds');

    // CALBEAF-173: parent-scoped events filter (resolved via masteredcities lookup)
    const parentSlug = request.query.get('parentSlug');

    // Organizer ownership filter (for RO filtering their own events)
    const organizerId = request.query.get('organizerId');
    // Author organizer filter (original creator - immutable)
    const authorOrganizerId = request.query.get('authorOrganizerId');

    // Geo search params
    const useGeoSearch = request.query.get('useGeoSearch');
    const lat = request.query.get('lat');
    const lng = request.query.get('lng');
    const radius = request.query.get('radius');
    const useCity = request.query.get('useCity');
    const sortByDistance = request.query.get('sortByDistance');

    // Log request details
    context.log('Events_Get: Request received', {
        appId,
        start: startParam,
        end: endParam,
        categoryId,
        venueId,
        page,
        limit,
        featured,
        canceled,
        discovered,
        includeAiGenerated,
        masteredRegionName,
        masteredDivisionName,
        masteredCityName,
        cityIds,
        parentSlug,
        organizerId,
        authorOrganizerId,
        useGeoSearch,
        lat,
        lng,
        sortByDistance,
        travelWorthy,
        beginnerFriendly,
        forBeginners
    });

    // Validate required parameters
    if (!appId) {
        context.log('Missing appId in events request');
        return {
            status: 400,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ message: 'appId is required' })
        };
    }

    // CALBEAF-132: travelWorthy scrape-guard
    // Referer check — reject requests with no/wrong Referer when travelWorthy=true
    // Bypass in local dev (NODE_ENV=development) so localhost frontends work
    if (travelWorthy === 'true' && process.env.NODE_ENV !== 'development') {
        const referer = request.headers.get('referer') || request.headers.get('Referer') || '';
        const allowed = /^https?:\/\/([a-z0-9-]+\.)*tangotiempo\.com(\/|$)/i.test(referer);
        if (!allowed) {
            context.log('CALBEAF-132: travelWorthy request blocked — invalid Referer', { referer });
            return {
                status: 403,
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ message: 'Forbidden' })
            };
        }
    }

    let mongoClient;

    try {
        // Parse and validate pagination parameters
        const pageNum = Math.max(1, parseInt(page) || 1);
        // CALBEAF-146: travelWorthy page cap raised 100→500 to fit /explore (~308 events
        // today, growing). Best-effort scrape deterrent only — Referer check (above) is
        // the real guard; the cap is bypassable via pagination. Other endpoints keep their
        // smaller limits since travelWorthy is the heaviest /explore use case.
        const TRAVEL_WORTHY_LIMIT = 500;
        const globalLimit = travelWorthy === 'true' ? TRAVEL_WORTHY_LIMIT : 500;
        const limitNum = Math.min(globalLimit, Math.max(1, parseInt(limit) || 100));
        const skip = (pageNum - 1) * limitNum;

        // CALBEAF-65 v1.13.9: Match Express date calculation EXACTLY
        // Express uses: new Date(year, month, day) which is LOCAL server time
        // Since Azure Functions runs in UTC, we need to match Express (EST) behavior
        const today = new Date();
        let startDate, endDate;

        if (startParam) {
            startDate = new Date(startParam);
            if (isNaN(startDate.getTime())) {
                return {
                    status: 400,
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ message: 'Invalid date format for start parameter' })
                };
            }
        } else {
            // Default: First day of current month (matches Express line 301)
            // Express: new Date(today.getFullYear(), today.getMonth(), 1)
            // This creates a LOCAL time date - we replicate the same logic
            startDate = new Date(today.getFullYear(), today.getMonth(), 1);
        }

        if (endParam) {
            endDate = new Date(endParam);
            if (isNaN(endDate.getTime())) {
                return {
                    status: 400,
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ message: 'Invalid date format for end parameter' })
                };
            }
        } else {
            // Default: Last day of 6 months from now (matches Express line 302)
            // Express: new Date(today.getFullYear(), today.getMonth() + 6, 0)
            endDate = new Date(today.getFullYear(), today.getMonth() + 6, 0);
        }

        context.log(`Events_Get: Date range ${startDate.toISOString()} to ${endDate.toISOString()}`);

        // Connect to MongoDB
        const mongoUri = process.env.MONGODB_URI;
        if (!mongoUri) {
            throw new Error('MongoDB connection string not configured');
        }

        mongoClient = new MongoClient(mongoUri);
        await mongoClient.connect();

        const db = mongoClient.db();
        const collection = db.collection('events');

        // CALBEAF-65: Build query with Express parity - recurring events ALWAYS included
        // Express logic: Regular events within date range OR any recurring events
        const baseFilter = { appId };

        // CALBEAF-65 v1.13.4: Express has active="true" as DEFAULT (line 267)
        // So isActive=true IS applied by default (Ben's correction)
        const activeParam = request.query.get('active');
        if (activeParam === 'false') {
            baseFilter.isActive = false;
        } else {
            // Default: isActive=true (matches Express default active="true" on line 267)
            baseFilter.isActive = true;
        }

        // CALBEAF-74: Boolean flag filters (Express parity — items 5, 6)
        // Note: request.query.get() returns null (not undefined) for missing params
        if (featured) {
            baseFilter.isFeatured = featured === 'true';
        }
        if (canceled) {
            baseFilter.isCanceled = canceled === 'true';
        }
        if (discovered) {
            baseFilter.isDiscovered = discovered === 'true';
        }
        // CALBEAF-74 item 6: includeAiGenerated — Express never implemented this filter
        // but both frontends send it. We implement it properly: exclude AI-generated events
        // by default unless explicitly included.
        if (includeAiGenerated !== 'true') {
            baseFilter.isAiGenerated = { $ne: true };
        }

        // CALBEAF-109: Classification filters
        if (travelWorthy) {
            baseFilter.travelWorthy = travelWorthy === 'true';
        }
        if (beginnerFriendly) {
            baseFilter.beginnerFriendly = beginnerFriendly === 'true';
        }
        if (forBeginners) {
            baseFilter.forBeginners = forBeginners === 'true';
        }

        // ?view=main|beginner|all visibility split
        // - main: exclude ALL forBeginners=true events (organizer + AI-discovered alike);
        //   beginnerFriendly events remain visible in Local.
        // - beginner: include forBeginners=true OR beginnerFriendly=true so the Beginner
        //   tab shows the full welcoming-event set, not just explicitly-for-beginners events.
        // - all (or unset): no view-based filter (Organizer view).
        const view = request.query.get('view');
        if (view === 'main') {
            baseFilter.$nor = (baseFilter.$nor || []).concat([
                { forBeginners: true }
            ]);
        } else if (view === 'beginner') {
            baseFilter.$or = (baseFilter.$or || []).concat([
                { forBeginners: true },
                { beginnerFriendly: true }
            ]);
        }

        // Collection for $and conditions (like calendar-be's andConditions array)
        const andConditions = [];

        // Add category filter if provided
        // CALBEAF-65: Match calendar-be - search all 3 category fields with $or
        if (categoryId) {
            try {
                const categoryObjId = new ObjectId(categoryId);
                andConditions.push({
                    $or: [
                        { categoryFirstId: categoryObjId },
                        { categorySecondId: categoryObjId },
                        { categoryThirdId: categoryObjId }
                    ]
                });
            } catch (err) {
                context.log(`Invalid categoryId format: ${categoryId}`);
                return {
                    status: 400,
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ message: 'Invalid categoryId format' })
                };
            }
        }

        // Add organizer ownership filter if provided
        // Matches events where organizerId is owner, granted, or alternate organizer
        // Same logic as /api/events/count endpoint
        if (organizerId) {
            try {
                const organizerObjId = new ObjectId(organizerId);
                andConditions.push({
                    $or: [
                        { ownerOrganizerID: organizerObjId },
                        { grantedOrganizerID: organizerObjId },
                        { alternateOrganizerID: organizerObjId }
                    ]
                });
            } catch (err) {
                context.log(`Invalid organizerId format: ${organizerId}`);
                return {
                    status: 400,
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ message: 'Invalid organizerId format' })
                };
            }
        }

        // Add author organizer filter if provided (immutable original creator)
        if (authorOrganizerId) {
            try {
                baseFilter.authorOrganizerID = new ObjectId(authorOrganizerId);
            } catch (err) {
                context.log(`Invalid authorOrganizerId format: ${authorOrganizerId}`);
                return {
                    status: 400,
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ message: 'Invalid authorOrganizerId format' })
                };
            }
        }

        // Add venue filter if provided
        // CALBEAF-65: Match calendar-be - use venueID (capital ID)
        if (venueId) {
            try {
                baseFilter.venueID = new ObjectId(venueId);
            } catch (err) {
                context.log(`Invalid venueId format: ${venueId}`);
                return {
                    status: 400,
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ message: 'Invalid venueId format' })
                };
            }
        }

        // CALBEAF-74 item 1: Mastered location name filters (Express parity)
        // String equality match on event document fields
        if (masteredRegionName) {
            baseFilter.masteredRegionName = masteredRegionName;
        }
        if (masteredDivisionName) {
            baseFilter.masteredDivisionName = masteredDivisionName;
        }
        if (masteredCityName) {
            baseFilter.masteredCityName = masteredCityName;
        }

        // CALBEAF-74 item 2: Multi-city filtering (Express parity)
        // cityIds can be a single ID or comma-separated list
        if (cityIds) {
            try {
                const idArray = Array.isArray(cityIds) ? cityIds : cityIds.split(',');
                const cityObjectIds = idArray
                    .map(id => id.trim())
                    .filter(id => id.length > 0)
                    .map(id => new ObjectId(id));
                if (cityObjectIds.length > 0) {
                    baseFilter.masteredCityId = { $in: cityObjectIds };
                }
            } catch (_err) {
                context.log(`Invalid cityIds format: ${cityIds}`);
                return {
                    status: 400,
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ message: 'Invalid cityIds format — expected ObjectId strings' })
                };
            }
        }

        // CALBEAF-173: parentSlug → cityIds resolution.
        // Run AFTER cityIds so that combining ?parentSlug=...&cityIds=... intersects
        // the two sets (caller-provided cityIds wins narrowing).
        // Fail-closed: empty resolution short-circuits to empty result set per Fulton's
        // orphan-hierarchy rule — must NOT fall through to "no city filter" (would leak
        // country-wide events, the very bug Track A hotfixed).
        if (parentSlug) {
            const resolvedCityIds = await resolveParentSlugToCityIds(db, parentSlug);
            context.log(`CALBEAF-173: parentSlug="${parentSlug}" resolved to ${resolvedCityIds.length} cityIds`);

            if (resolvedCityIds.length === 0) {
                // Unknown parentSlug or zero matching cities → 200 + empty (NOT 404).
                // URL semantically resolves to "no events," not "endpoint not found."
                return {
                    status: 200,
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        events: [],
                        pagination: { total: 0, page: 1, limit: parseInt(limit) || 100, pages: 0 }
                    })
                };
            }

            if (baseFilter.masteredCityId && Array.isArray(baseFilter.masteredCityId.$in)) {
                // cityIds also provided — intersect the two sets
                const cityIdsSet = new Set(baseFilter.masteredCityId.$in.map(id => id.toString()));
                const intersected = resolvedCityIds.filter(id => cityIdsSet.has(id.toString()));
                if (intersected.length === 0) {
                    return {
                        status: 200,
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            events: [],
                            pagination: { total: 0, page: 1, limit: parseInt(limit) || 100, pages: 0 }
                        })
                    };
                }
                baseFilter.masteredCityId = { $in: intersected };
            } else {
                baseFilter.masteredCityId = { $in: resolvedCityIds };
            }
        }

        // CALBEAF-74 item 3: Geospatial search (Express parity)
        // Uses $geoWithin / $centerSphere for location-based filtering
        let geoLat = null;
        let geoLng = null;
        if (useGeoSearch === 'true' && lat && lng) {
            geoLat = parseFloat(lat);
            geoLng = parseFloat(lng);

            if (isNaN(geoLat) || isNaN(geoLng) ||
                geoLat < -90 || geoLat > 90 ||
                geoLng < -180 || geoLng > 180) {
                return {
                    status: 400,
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ message: 'Invalid lat/lng values. lat: -90 to 90, lng: -180 to 180' })
                };
            }

            // Parse radius: number + optional unit (km, m, mi). Default 50km
            let radiusMeters = 50000; // 50km default
            if (radius) {
                const radiusMatch = radius.match(/^([\d.]+)\s*(km|m|mi)?$/i);
                if (radiusMatch) {
                    const radiusValue = parseFloat(radiusMatch[1]);
                    const radiusUnit = (radiusMatch[2] || 'km').toLowerCase();
                    if (radiusUnit === 'km') {
                        radiusMeters = radiusValue * 1000;
                    } else if (radiusUnit === 'mi') {
                        radiusMeters = radiusValue * 1609.344;
                    } else {
                        radiusMeters = radiusValue;
                    }
                }
            }

            // Convert meters to radians (Earth radius = 6378137m)
            const radiusRadians = radiusMeters / 6378137;

            // Choose geo field based on useCity param (Express parity)
            const geoField = useCity === 'true'
                ? 'masteredCityGeolocation'
                : 'venueGeolocation';

            baseFilter[geoField] = {
                $geoWithin: {
                    $centerSphere: [[geoLng, geoLat], radiusRadians]
                }
            };

            context.log(`Events_Get: Geo search enabled — ${geoField}, radius ${radiusMeters}m (${radiusRadians.toFixed(6)} rad)`);
        } else if (lat && lng) {
            // Basic geo filter without explicit useGeoSearch (Express fallback — lines 646-669)
            geoLat = parseFloat(lat);
            geoLng = parseFloat(lng);
            if (!isNaN(geoLat) && !isNaN(geoLng) &&
                geoLat >= -90 && geoLat <= 90 &&
                geoLng >= -180 && geoLng <= 180) {
                const defaultRadiusRadians = 50000 / 6378137; // 50km default
                const geoField = useCity === 'true'
                    ? 'masteredCityGeolocation'
                    : 'venueGeolocation';
                baseFilter[geoField] = {
                    $geoWithin: {
                        $centerSphere: [[geoLng, geoLat], defaultRadiusRadians]
                    }
                };
            }
        }

        // Combined query: (regular events in date range) OR (recurring events)
        // CALBEAF-65 v1.13.6: Match Express EXACTLY (serverEvents.js lines 311-325)
        //
        // Express uses Mongoose which interprets { $ne: null, $ne: '' } by internally
        // converting it. For native MongoDB driver, we need explicit structure.
        //
        // Key insight: Express { $exists: true, $ne: null, $ne: '' } is INVALID syntax
        // but Mongoose converts it. For native driver, use $and array.
        const dateConditions = [
            // Condition 1: Regular events in date range (non-recurring)
            {
                startDate: { $gte: startDate, $lte: endDate },
                $or: [
                    { recurrenceRule: { $exists: false } },
                    { recurrenceRule: null },
                    { recurrenceRule: '' }
                ]
            },
            // Condition 2: ALL recurring events (no date filter)
            // Use $and to properly check: exists AND not null AND not empty
            {
                $and: [
                    { recurrenceRule: { $exists: true } },
                    { recurrenceRule: { $ne: null } },
                    { recurrenceRule: { $ne: '' } }
                ]
            }
        ];

        // Build final filter: baseFilter + dateConditions + andConditions
        // CALBEAF-65: Use $and to combine multiple $or clauses (like calendar-be)
        // Extract baseFilter.$or (view=beginner sets it) before spreading so it doesn't
        // get overwritten by $or: dateConditions below.
        const { $or: viewOrCondition, ...baseFilterNoOr } = baseFilter;
        if (viewOrCondition) {
            andConditions.push({ $or: viewOrCondition });
        }

        let filter = {
            ...baseFilterNoOr,
            $or: dateConditions
        };

        // If we have andConditions (e.g., category filter or view=beginner), wrap in $and
        if (andConditions.length > 0) {
            filter = {
                $and: [
                    { ...baseFilterNoOr, $or: dateConditions },
                    ...andConditions
                ]
            };
        }

        // CALBEAF-74 item 4: sortByDistance — when enabled with lat/lng, sort results
        // by distance from the provided coordinates using Haversine formula.
        // For distance sorting we need ALL matching docs first, then sort, then paginate.
        const wantDistanceSort = sortByDistance === 'true' && geoLat !== null && geoLng !== null;

        let events, total;

        if (wantDistanceSort) {
            // Fetch all matching events (no skip/limit yet — we sort then paginate)
            const [allEvents, count] = await Promise.all([
                collection.find(filter).sort({ startDate: 1 }).toArray(),
                collection.countDocuments(filter)
            ]);
            total = count;

            // Haversine distance calculation (Express parity — serverEvents.js lines 767-786)
            const toRad = (deg) => deg * Math.PI / 180;
            const haversine = (lat1, lon1, lat2, lon2) => {
                const R = 6371; // Earth radius in km
                const dLat = toRad(lat2 - lat1);
                const dLon = toRad(lon2 - lon1);
                const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
                    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) *
                    Math.sin(dLon / 2) * Math.sin(dLon / 2);
                const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
                return R * c;
            };

            // Calculate distance for each event and attach it
            const geoField = useCity === 'true' ? 'masteredCityGeolocation' : 'venueGeolocation';
            for (const event of allEvents) {
                const geo = event[geoField];
                if (geo && geo.coordinates && geo.coordinates.length === 2) {
                    // GeoJSON coordinates are [lng, lat]
                    event.distance = Math.round(haversine(geoLat, geoLng, geo.coordinates[1], geo.coordinates[0]) * 100) / 100;
                    event.distanceUnit = 'km';
                } else {
                    event.distance = null;
                    event.distanceUnit = 'km';
                }
            }

            // Sort by distance (nulls at end), then paginate
            allEvents.sort((a, b) => {
                if (a.distance === null && b.distance === null) return 0;
                if (a.distance === null) return 1;
                if (b.distance === null) return -1;
                return a.distance - b.distance;
            });

            events = allEvents.slice(skip, skip + limitNum);
        } else {
            // Standard query path — sort by startDate, paginate in MongoDB
            const eventQuery = collection
                .find(filter)
                .sort({ startDate: 1 })
                .skip(skip)
                .limit(limitNum);

            [events, total] = await Promise.all([
                eventQuery.toArray(),
                collection.countDocuments(filter)
            ]);

            // If lat/lng provided but no sortByDistance, still compute distance for display
            if (geoLat !== null && geoLng !== null) {
                const toRad = (deg) => deg * Math.PI / 180;
                const haversine = (lat1, lon1, lat2, lon2) => {
                    const R = 6371;
                    const dLat = toRad(lat2 - lat1);
                    const dLon = toRad(lon2 - lon1);
                    const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
                        Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) *
                        Math.sin(dLon / 2) * Math.sin(dLon / 2);
                    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
                    return R * c;
                };
                const geoField = useCity === 'true' ? 'masteredCityGeolocation' : 'venueGeolocation';
                for (const event of events) {
                    const geo = event[geoField];
                    if (geo && geo.coordinates && geo.coordinates.length === 2) {
                        event.distance = Math.round(haversine(geoLat, geoLng, geo.coordinates[1], geo.coordinates[0]) * 100) / 100;
                        event.distanceUnit = 'km';
                    }
                }
            }
        }

        context.log(`Found ${events.length} events for appId: ${appId} (page ${pageNum}/${Math.ceil(total/limitNum)})`);

        // Return response with pagination info
        return {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                events: enrichEventsWithTimezone(events || []),
                pagination: {
                    total,
                    page: pageNum,
                    limit: limitNum,
                    pages: Math.ceil(total / limitNum)
                }
            })
        };

    } finally {
        if (mongoClient) {
            await mongoClient.close();
        }
    }
}

// Register function with standard middleware
app.http('Events_Get', {
    methods: ['GET'],
    authLevel: 'anonymous',
    route: 'events',
    handler: standardMiddleware(eventsGetHandler)
});

// ============================================
// FUNCTION 1b: GET /api/events/count
// ============================================

/**
 * GET /api/events/count
 * Return count of events matching appId and ownerId - used by useMigratedOrganizers.js
 *
 * Query Parameters:
 * - appId: Application ID (required)
 * - ownerId: Organizer ObjectId (required) — matches ownerOrganizerID, grantedOrganizerID, or alternateOrganizerID
 *
 * Response: { count: <number> }
 */
async function eventsCountHandler(request, context) {
    const appId = request.query.get('appId');
    const ownerId = request.query.get('ownerId');

    context.log('Events_Count: Request received', { appId, ownerId });

    if (!appId) {
        return {
            status: 400,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ message: 'appId is required' })
        };
    }

    if (!ownerId) {
        return {
            status: 400,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ message: 'ownerId is required' })
        };
    }

    let mongoClient;

    try {
        const mongoUri = process.env.MONGODB_URI;
        if (!mongoUri) {
            throw new Error('MongoDB connection string not configured');
        }

        mongoClient = new MongoClient(mongoUri);
        await mongoClient.connect();

        const db = mongoClient.db();
        const collection = db.collection('events');

        // Match Express owner lookup: check all 3 organizer ID fields
        // See calendar-be serverEvents.js lines 1240-1242
        let ownerObjectId;
        try {
            ownerObjectId = new ObjectId(ownerId);
        } catch {
            return {
                status: 400,
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ message: 'Invalid ownerId format' })
            };
        }

        const filter = {
            appId,
            isActive: true,
            $or: [
                { ownerOrganizerID: ownerObjectId },
                { grantedOrganizerID: ownerObjectId },
                { alternateOrganizerID: ownerObjectId }
            ]
        };

        const count = await collection.countDocuments(filter);

        context.log(`Events_Count: Found ${count} events for ownerId ${ownerId}`);

        return {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ count })
        };
    } finally {
        if (mongoClient) {
            await mongoClient.close();
        }
    }
}

app.http('Events_Count', {
    methods: ['GET'],
    authLevel: 'anonymous',
    route: 'events/count',
    handler: standardMiddleware(eventsCountHandler)
});

// ============================================
// FUNCTION 2: GET /api/events/{eventId}
// ============================================

/**
 * GET /api/events/{eventId}
 * Get single event by ID
 *
 * @param {string} eventId - Event ID (MongoDB ObjectId)
 */
async function eventsGetByIdHandler(request, context) {
    const eventId = request.params.eventId;
    context.log(`Events_GetById: Request for event ${eventId}`);

    let mongoClient;

    try {
        // Connect to MongoDB
        const mongoUri = process.env.MONGODB_URI;
        if (!mongoUri) {
            throw new Error('MongoDB connection string not configured');
        }

        mongoClient = new MongoClient(mongoUri);
        await mongoClient.connect();

        const db = mongoClient.db();
        const collection = db.collection('events');

        // Find event by ID
        const event = await collection.findOne({ _id: new ObjectId(eventId) });

        if (!event) {
            context.log(`Event not found: ${eventId}`);
            return {
                status: 404,
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    success: false,
                    error: 'Event not found',
                    timestamp: new Date().toISOString()
                })
            };
        }

        context.log(`Event found: ${eventId}`);

        // Enrich single event with timezone display fields
        const [enriched] = enrichEventsWithTimezone([event]);

        // Return event at root level to match calendar-be response format
        return {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(enriched)
        };
    } finally {
        if (mongoClient) {
            await mongoClient.close();
        }
    }
}

app.http('Events_GetById', {
    methods: ['GET'],
    authLevel: 'anonymous',
    route: 'events/id/{eventId}',
    handler: standardMiddleware(eventsGetByIdHandler)
});

// ============================================
// FUNCTION 3: POST /api/events
// ============================================

/**
 * POST /api/events
 * Create new event - Express parity with calendar-be
 *
 * @body {object} event - Event data
 * Required fields: appId, title, startDate, endDate (matches calendar-be)
 */
async function eventsCreateHandler(request, context) {
    context.log('Events_Create: Request received');

    // Firebase auth — matches calendar-be authenticateToken middleware
    const user = await firebaseAuth(request, context);
    if (!user) {
        return unauthorizedResponse();
    }
    context.log(`Events_Create: Authenticated user ${user.uid}`);

    let mongoClient;

    try {
        const requestBody = await request.json();

        // Validate required fields - match calendar-be exactly
        if (!requestBody.appId) {
            return {
                status: 400,
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    success: false,
                    error: 'appId is required',
                    timestamp: new Date().toISOString()
                })
            };
        }

        // Express parity: calendar-be requires title, startDate, endDate
        if (!requestBody.title || !requestBody.startDate || !requestBody.endDate) {
            return {
                status: 400,
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    success: false,
                    error: 'Title, Start Date, and End Date are required',
                    timestamp: new Date().toISOString()
                })
            };
        }

        // Toby rule: every event has a venue; event TZ derives from that venue.
        if (!requestBody.venueID && !requestBody.venueId) {
            return {
                status: 400,
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    success: false,
                    error: 'venueID is required — every event must have a venue',
                    timestamp: new Date().toISOString()
                })
            };
        }

        // CALBEAF-171: BE defense-in-depth — categoryFirstId must be present on create.
        // Prevents headless events from any API caller (FE Save Anyway, Porter loaders,
        // niche-harvest, partner integrations, direct API testing).
        const categoryCheck = validateCategoryFirstIdPresence(requestBody, 'create');
        if (!categoryCheck.valid) {
            return {
                status: 400,
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    success: false,
                    error: categoryCheck.error,
                    timestamp: new Date().toISOString()
                })
            };
        }

        // Parse and validate dates
        const parsedStartDate = new Date(requestBody.startDate);
        if (isNaN(parsedStartDate.getTime())) {
            return {
                status: 400,
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    success: false,
                    error: 'Invalid startDate format',
                    timestamp: new Date().toISOString()
                })
            };
        }

        const parsedEndDate = new Date(requestBody.endDate);
        if (isNaN(parsedEndDate.getTime())) {
            return {
                status: 400,
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    success: false,
                    error: 'Invalid endDate format',
                    timestamp: new Date().toISOString()
                })
            };
        }

        // Connect to MongoDB
        const mongoUri = process.env.MONGODB_URI;
        if (!mongoUri) {
            throw new Error('MongoDB connection string not configured');
        }

        mongoClient = new MongoClient(mongoUri);
        await mongoClient.connect();

        const db = mongoClient.db();
        const collection = db.collection('events');

        // Build new event document - use startDate/endDate like calendar-be
        // Pass through all fields from request, with explicit date parsing
        const newEvent = {
            ...requestBody,
            startDate: parsedStartDate,
            endDate: parsedEndDate,
            isAllDay: requestBody.isAllDay || false,
            isActive: requestBody.isActive !== undefined ? requestBody.isActive : true,
            createdAt: new Date(),
            updatedAt: new Date()
        };

        // Convert string IDs to ObjectId (frontend sends IDs as strings in JSON)
        convertIdFields(newEvent);

        // Set authorOrganizerID to ownerOrganizerID at creation (immutable original creator)
        // This field should never change, even if ownerOrganizerID is reassigned later
        if (newEvent.ownerOrganizerID && !newEvent.authorOrganizerID) {
            newEvent.authorOrganizerID = newEvent.ownerOrganizerID;
        }

        // Populate venueTimezone from venue document — Toby rule: TZ is derived from venue.
        // 'UTC' is treated as missing (not a valid stored timezone).
        const venueIdForTz = requestBody.venueID || requestBody.venueId;
        {
            const venuesCollection = db.collection('venues');
            const venue = await venuesCollection.findOne({ _id: new ObjectId(venueIdForTz) });
            if (!venue) {
                return {
                    status: 400,
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        success: false,
                        error: `Venue ${venueIdForTz} not found — cannot create event without a valid venue`,
                        timestamp: new Date().toISOString()
                    })
                };
            }
            const resolvedTz = resolveVenueTz(venue);
            if (!resolvedTz) {
                return {
                    status: 400,
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        success: false,
                        error: `Venue ${venueIdForTz} has no resolvable timezone (no coordinates or recognized location) — fix the venue before creating events at it`,
                        timestamp: new Date().toISOString()
                    })
                };
            }
            newEvent.venueTimezone = resolvedTz;
        }

        // TIEMPO-362: Multi-day events cannot be repeating
        // Use duration check (>18 hours) instead of date comparison
        // An event from 8pm-1am crosses midnight but is NOT multi-day (only 5 hours)
        // A festival from Fri 7pm - Sun 10pm IS multi-day (51 hours)
        const durationHours = (parsedEndDate - parsedStartDate) / (1000 * 60 * 60);
        if (durationHours > 24) {
            if (newEvent.isRepeating || newEvent.recurrenceRule) {
                context.log(`Events_Create: Multi-day event detected (${durationHours.toFixed(1)} hours), forcing isRepeating=false`);
            }
            newEvent.isRepeating = false;
            newEvent.recurrenceRule = null;
        }

        // Recurrence consistency guard on create: normalize (rule + missing isRepeating → true)
        // or reject 400 (rule + explicit isRepeating=false → contradictory).
        if (newEvent.recurrenceRule && newEvent.recurrenceRule !== '') {
            if (requestBody.isRepeating === false) {
                return { status: 400, jsonBody: { error: 'isRepeating=false and recurrenceRule cannot coexist — set isRepeating=true or omit the recurrenceRule' } };
            }
            if (!newEvent.isRepeating) {
                newEvent.isRepeating = true;
                // Sibling check log: same organizer+title existing as singletons could signal
                // an accidental rule (e.g. monthly series submitted as weekly).
                const siblingCount = await db.collection('events').countDocuments({
                    appId: newEvent.appId, isActive: { $ne: false },
                    ownerOrganizerID: newEvent.ownerOrganizerID,
                    title: newEvent.title,
                });
                context.log(`RECURRENCE-NORMALIZE: title="${newEvent.title}" orgId=${newEvent.ownerOrganizerID} sibling_count=${siblingCount} — auto-set isRepeating=true`);
            }
        }

        // CALBEAF-110: Run full data quality pipeline (classification + travelWorthy +
        // country denorm + venue resolution + warn-only DQ checks). Mutates newEvent in place.
        const { report: dqReport } = await runDataQualityPipeline(newEvent, db, { appId: requestBody.appId });
        // Surface WARN-only DQ findings to logs (not blocking)
        for (const s of dqReport.skipped) {
            if (s.reason && s.reason.startsWith('WARN:')) {
                context.log(`Events_Create DQ warn: ${s.field} — ${s.reason}`);
            }
        }
        // enrichmentStatus = 'complete' when pipeline runs to end. Required-field WARNs
        // do NOT flip status (spec §4: warn-only). Pipeline exceptions bubble up as 5xx.
        newEvent.enrichmentStatus = 'complete';

        // CALBEAF-112: Series-as-singletons heuristic (Layer 2, non-blocking)
        const seriesHint = await detectSeriesAsSingletons(db, requestBody.appId, newEvent.ownerOrganizerID, newEvent.title, newEvent.isRepeating);
        if (seriesHint) {
            context.log(`Events_Create SAS-hint: ${seriesHint.message}`);
        }

        // Insert into MongoDB
        const result = await collection.insertOne(newEvent);

        context.log(`Event created: ${result.insertedId}`);

        // Log activity for audit trail
        const roleName = requestBody.selectedRole || 'RegionalOrganizer';
        // Always look up user email from userlogins (authoritative source)
        const userEmail = await getUserEmailForLog(db, user.uid, requestBody.appId) || user.email || null;
        await logEventActivity(db, {
            eventId: result.insertedId,
            action: 'CREATE',
            appId: requestBody.appId,
            firebaseUserId: user.uid,
            userEmail: userEmail,
            roleName: roleName,
            endpoint: '/api/events',
            ipAddress: getIpAddress(request),
            createdEvent: { ...newEvent, _id: result.insertedId },
            context
        });

        // CALBEAF-57: Reactivate venue if it's currently inactive
        // When an event is created with an inactive venue, set venue.isActive=true
        // Note: calendar-be uses venueID (capital ID)
        const venueId = newEvent.venueID || newEvent.venueId;
        if (venueId) {
            try {
                const venuesCollection = db.collection('venues');
                const venueObjectId = typeof venueId === 'string'
                    ? new ObjectId(venueId)
                    : venueId;

                const venueUpdateResult = await venuesCollection.updateOne(
                    { _id: venueObjectId, isActive: false },
                    {
                        $set: {
                            isActive: true,
                            reactivatedAt: new Date(),
                            reactivatedByEventId: result.insertedId
                        }
                    }
                );

                if (venueUpdateResult.modifiedCount > 0) {
                    context.log(`CALBEAF-57: Venue ${venueId} reactivated due to event creation ${result.insertedId}`);
                }
            } catch (venueError) {
                // Log but don't fail event creation if venue update fails
                context.warn(`CALBEAF-57: Failed to check/reactivate venue ${venueId}: ${venueError.message}`);
            }
        }

        return {
            status: 201,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                success: true,
                data: {
                    _id: result.insertedId,
                    ...newEvent
                },
                hints: seriesHint ? [seriesHint] : undefined,
                timestamp: new Date().toISOString()
            })
        };
    } finally {
        if (mongoClient) {
            await mongoClient.close();
        }
    }
}

app.http('Events_Create', {
    methods: ['POST'],
    authLevel: 'anonymous',
    route: 'events',
    handler: standardMiddleware(eventsCreateHandler)
});

// Legacy route alias: calendar-be used POST /api/events/post
// Multiple frontends (TangoTiempo, HarmonyJunction) call this path
app.http('Events_Create_Legacy', {
    methods: ['POST'],
    authLevel: 'anonymous',
    route: 'events/post',
    handler: standardMiddleware(eventsCreateHandler)
});

// ============================================
// FUNCTION 4: PUT /api/events/{eventId}
// ============================================

/**
 * PUT /api/events/{eventId}
 * Update existing event
 *
 * @param {string} eventId - Event ID
 * @body {object} event - Updated event data
 */
async function eventsUpdateHandler(request, context) {
    const eventId = request.params.eventId;
    context.log(`Events_Update: Request for event ${eventId}`);

    // Firebase auth — matches calendar-be authenticateToken middleware
    const user = await firebaseAuth(request, context);
    if (!user) {
        return unauthorizedResponse();
    }
    context.log(`Events_Update: Authenticated user ${user.uid}`);

    let mongoClient;

    try {
        const requestBody = await request.json();

        // CALBEAF-171: BE defense-in-depth — if categoryFirstId is being set on update,
        // it must not be cleared to null/empty. Absence (undefined) is fine — partial update.
        const categoryCheck = validateCategoryFirstIdPresence(requestBody, 'update');
        if (!categoryCheck.valid) {
            return {
                status: 400,
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    success: false,
                    error: categoryCheck.error,
                    timestamp: new Date().toISOString()
                })
            };
        }

        // Connect to MongoDB
        const mongoUri = process.env.MONGODB_URI;
        if (!mongoUri) {
            throw new Error('MongoDB connection string not configured');
        }

        mongoClient = new MongoClient(mongoUri);
        await mongoClient.connect();

        const db = mongoClient.db();
        const collection = db.collection('events');

        // Capture event BEFORE update for activity log
        const eventBefore = await collection.findOne({ _id: new ObjectId(eventId) });
        if (!eventBefore) {
            context.log(`Event not found: ${eventId}`);
            return {
                status: 404,
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    success: false,
                    error: 'Event not found',
                    timestamp: new Date().toISOString()
                })
            };
        }

        // Build update document - use startDate/endDate like calendar-be
        const updateDoc = {
            $set: {
                ...requestBody,
                startDate: requestBody.startDate ? new Date(requestBody.startDate) : undefined,
                endDate: requestBody.endDate ? new Date(requestBody.endDate) : undefined,
                updatedAt: new Date()
            }
        };

        // Convert string IDs to ObjectId (frontend sends IDs as strings in JSON)
        convertIdFields(updateDoc.$set);

        // Remove undefined fields
        Object.keys(updateDoc.$set).forEach(key =>
            updateDoc.$set[key] === undefined && delete updateDoc.$set[key]
        );

        // Remove _id from update body (immutable in MongoDB)
        delete updateDoc.$set._id;

        // Re-derive venueTimezone whenever venueID is present in the update body.
        // 'UTC' is treated as missing. Tier A: resolve via geo-tz/heuristic. Tier B: reject if venue not found.
        const updatedVenueId = requestBody.venueID || requestBody.venueId;
        if (updatedVenueId) {
            const venuesCollection = db.collection('venues');
            const venue = await venuesCollection.findOne({ _id: new ObjectId(updatedVenueId) });
            if (!venue) {
                return {
                    status: 400,
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        success: false,
                        error: `Venue ${updatedVenueId} not found — cannot update event with an invalid venue`,
                        timestamp: new Date().toISOString()
                    })
                };
            }
            const resolvedTz = resolveVenueTz(venue);
            if (!resolvedTz) {
                return {
                    status: 400,
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        success: false,
                        error: `Cannot save event: venue "${venue.name || updatedVenueId}" has no timezone information (missing GPS coordinates and unrecognized location). Ask the site administrator to update the venue with valid GPS coordinates before saving events here.`,
                        timestamp: new Date().toISOString()
                    })
                };
            }
            updateDoc.$set.venueTimezone = resolvedTz;
        }

        // TIEMPO-362: Multi-day events cannot be repeating
        // If startDate and endDate span multiple calendar days, force isRepeating=false
        const finalStartDate = updateDoc.$set.startDate || eventBefore.startDate;
        const finalEndDate = updateDoc.$set.endDate || eventBefore.endDate;
        if (finalStartDate && finalEndDate) {
            // Use duration check (>18 hours) instead of date comparison
            // An event from 8pm-1am crosses midnight but is NOT multi-day (only 5 hours)
            const durationHours = (new Date(finalEndDate) - new Date(finalStartDate)) / (1000 * 60 * 60);
            if (durationHours > 24) {
                if (updateDoc.$set.isRepeating || eventBefore.isRepeating || updateDoc.$set.recurrenceRule || eventBefore.recurrenceRule) {
                    context.log(`Events_Update: Multi-day event detected (${durationHours.toFixed(1)} hours), forcing isRepeating=false`);
                }
                updateDoc.$set.isRepeating = false;
                updateDoc.$set.recurrenceRule = null;
            }
        }

        // Recurrence consistency guard on update: normalize (rule + inherited-false isRepeating → true)
        // or reject 400 (rule + explicit isRepeating=false in this request → contradictory).
        const incomingIsRepeating = updateDoc.$set.isRepeating !== undefined ? updateDoc.$set.isRepeating : eventBefore.isRepeating;
        const incomingRule = updateDoc.$set.recurrenceRule !== undefined ? updateDoc.$set.recurrenceRule : eventBefore.recurrenceRule;
        if (incomingRule && incomingRule !== '') {
            if (updateDoc.$set.isRepeating === false) {
                return { status: 400, jsonBody: { error: 'isRepeating=false and recurrenceRule cannot coexist — set isRepeating=true or clear the rule' } };
            }
            if (!incomingIsRepeating) {
                updateDoc.$set.isRepeating = true;
                const siblingCount = await db.collection('events').countDocuments({
                    appId: eventBefore.appId, isActive: { $ne: false },
                    ownerOrganizerID: eventBefore.ownerOrganizerID,
                    title: eventBefore.title,
                    _id: { $ne: eventBefore._id },
                });
                context.log(`RECURRENCE-NORMALIZE: eventId=${eventId} title="${eventBefore.title}" orgId=${eventBefore.ownerOrganizerID} sibling_count=${siblingCount} — auto-set isRepeating=true`);
            }
        }

        // CALBEAF-109: Recompute classification fields on update
        // Build merged view: existing event + incoming updates
        const mergedForClassification = {
            ...eventBefore,
            ...updateDoc.$set,
            startDate: updateDoc.$set.startDate || eventBefore.startDate,
            endDate: updateDoc.$set.endDate || eventBefore.endDate,
            categoryFirstId: updateDoc.$set.categoryFirstId || eventBefore.categoryFirstId,
            masteredRegionId: updateDoc.$set.masteredRegionId || eventBefore.masteredRegionId
        };
        // CALBEAF-110: Run full data quality pipeline (classification + travelWorthy +
        // country denorm + venue resolution + warn-only DQ checks).
        const { report: dqReport } = await runDataQualityPipeline(mergedForClassification, db, { appId: eventBefore.appId });
        for (const s of dqReport.skipped) {
            if (s.reason && s.reason.startsWith('WARN:')) {
                context.log(`Events_Update DQ warn: ${s.field} — ${s.reason}`);
            }
        }
        updateDoc.$set.travelWorthy = mergedForClassification.travelWorthy;
        updateDoc.$set.beginnerFriendly = mergedForClassification.beginnerFriendly;
        updateDoc.$set.forBeginners = mergedForClassification.forBeginners;
        updateDoc.$set.travelWorthyOverride = mergedForClassification.travelWorthyOverride;
        updateDoc.$set.beginnerFriendlyOverride = mergedForClassification.beginnerFriendlyOverride;
        updateDoc.$set.forBeginnersOverride = mergedForClassification.forBeginnersOverride;
        updateDoc.$set.masteredCountryId = mergedForClassification.masteredCountryId;
        updateDoc.$set.masteredCountryName = mergedForClassification.masteredCountryName;
        // New venue-resolution fields (only set if pipeline computed them — preserves existing if already set)
        if (mergedForClassification.venueGeolocation) updateDoc.$set.venueGeolocation = mergedForClassification.venueGeolocation;
        if (mergedForClassification.venueCityName) updateDoc.$set.venueCityName = mergedForClassification.venueCityName;
        if (mergedForClassification.venueTimezone) updateDoc.$set.venueTimezone = mergedForClassification.venueTimezone;
        // enrichmentStatus = 'complete' when pipeline runs to end. Required-field WARNs
        // do NOT flip status (spec §4: warn-only). Pipeline exceptions bubble up as 5xx.
        updateDoc.$set.enrichmentStatus = 'complete';

        // Update document — MongoDB driver 6.x returns doc directly (not {value: doc})
        const updatedDoc = await collection.findOneAndUpdate(
            { _id: new ObjectId(eventId) },
            updateDoc,
            { returnDocument: 'after' }
        );

        if (!updatedDoc) {
            context.log(`Event not found: ${eventId}`);
            return {
                status: 404,
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    success: false,
                    error: 'Event not found',
                    timestamp: new Date().toISOString()
                })
            };
        }

        context.log(`Event updated: ${eventId}`);

        // Log activity for audit trail
        const roleName = requestBody.selectedRole || eventBefore.selectedRole || 'RegionalOrganizer';
        const changes = getChanges(eventBefore, updatedDoc);
        // Always look up user email from userlogins (authoritative source)
        const userEmail = await getUserEmailForLog(db, user.uid, eventBefore.appId) || user.email || null;
        await logEventActivity(db, {
            eventId: new ObjectId(eventId),
            action: 'UPDATE',
            appId: eventBefore.appId,
            firebaseUserId: user.uid,
            userEmail: userEmail,
            roleName: roleName,
            endpoint: `/api/events/${eventId}`,
            ipAddress: getIpAddress(request),
            changes: changes,
            context
        });

        return {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                success: true,
                data: updatedDoc,
                timestamp: new Date().toISOString()
            })
        };
    } finally {
        if (mongoClient) {
            await mongoClient.close();
        }
    }
}

app.http('Events_Update', {
    methods: ['PUT'],
    authLevel: 'anonymous',
    route: 'events/{eventId}',
    handler: standardMiddleware(eventsUpdateHandler)
});

// ============================================
// FUNCTION 4b: PATCH /api/events/{eventId}
// Partial update - supports excludedDates for RRULE EXDATE
// ============================================

/**
 * PATCH /api/events/{eventId}
 * Partial update for specific fields (excludedDates, instanceOverrides, etc.)
 * Used for RRULE EXDATE additions without full event replacement.
 *
 * @param {string} eventId - Event ID
 * @body {object} Partial update fields:
 *   - excludedDates: Array of ISO date strings to exclude from recurrence
 *   - instanceOverrides: Array of override objects (optional)
 */
async function eventsPatchHandler(request, context) {
    const eventId = request.params.eventId;
    context.log(`Events_Patch: Request for event ${eventId}`);

    // Firebase auth required
    const user = await firebaseAuth(request, context);
    if (!user) {
        return unauthorizedResponse();
    }
    context.log(`Events_Patch: Authenticated user ${user.uid}`);

    let mongoClient;

    try {
        const requestBody = await request.json();

        // Connect to MongoDB
        const mongoUri = process.env.MONGODB_URI;
        if (!mongoUri) {
            throw new Error('MongoDB connection string not configured');
        }

        mongoClient = new MongoClient(mongoUri);
        await mongoClient.connect();

        const db = mongoClient.db();
        const collection = db.collection('events');

        // Check event exists
        const existingEvent = await collection.findOne({ _id: new ObjectId(eventId) });
        if (!existingEvent) {
            return {
                status: 404,
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    success: false,
                    error: 'Event not found',
                    timestamp: new Date().toISOString()
                })
            };
        }

        // Build $set for allowed PATCH fields
        const updateDoc = { $set: { updatedAt: new Date() } };

        // Handle excludedDates - validate and set
        if (requestBody.excludedDates !== undefined) {
            if (!Array.isArray(requestBody.excludedDates)) {
                return {
                    status: 400,
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        success: false,
                        error: 'excludedDates must be an array',
                        timestamp: new Date().toISOString()
                    })
                };
            }
            // Store as ISO strings (consistent with frontend)
            updateDoc.$set.excludedDates = requestBody.excludedDates.map(d =>
                typeof d === 'string' ? d : new Date(d).toISOString()
            );
            context.log(`Events_Patch: Setting excludedDates (${updateDoc.$set.excludedDates.length} dates)`);
        }

        // Handle instanceOverrides if passed (full replacement)
        if (requestBody.instanceOverrides !== undefined) {
            if (!Array.isArray(requestBody.instanceOverrides)) {
                return {
                    status: 400,
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        success: false,
                        error: 'instanceOverrides must be an array',
                        timestamp: new Date().toISOString()
                    })
                };
            }
            updateDoc.$set.instanceOverrides = requestBody.instanceOverrides;
            context.log(`Events_Patch: Setting instanceOverrides (${requestBody.instanceOverrides.length} overrides)`);
        }

        // Perform update
        const updatedDoc = await collection.findOneAndUpdate(
            { _id: new ObjectId(eventId) },
            updateDoc,
            { returnDocument: 'after' }
        );

        if (!updatedDoc) {
            return {
                status: 500,
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    success: false,
                    error: 'Failed to update event',
                    timestamp: new Date().toISOString()
                })
            };
        }

        context.log(`Events_Patch: Event ${eventId} updated successfully`);

        return {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                success: true,
                data: updatedDoc,
                timestamp: new Date().toISOString()
            })
        };

    } finally {
        if (mongoClient) {
            await mongoClient.close();
        }
    }
}

app.http('Events_Patch', {
    methods: ['PATCH'],
    authLevel: 'anonymous',
    route: 'events/{eventId}',
    handler: standardMiddleware(eventsPatchHandler)
});

// ============================================
// FUNCTION 5: DELETE /api/events/{eventId}
// ============================================

/**
 * DELETE /api/events/{eventId}
 * Delete event
 *
 * @param {string} eventId - Event ID
 */
async function eventsDeleteHandler(request, context) {
    const eventId = request.params.eventId;
    context.log(`Events_Delete: Request for event ${eventId}`);

    // Firebase auth — matches calendar-be authenticateToken middleware
    const user = await firebaseAuth(request, context);
    if (!user) {
        return unauthorizedResponse();
    }
    context.log(`Events_Delete: Authenticated user ${user.uid}`);

    let mongoClient;

    try {
        // Connect to MongoDB
        const mongoUri = process.env.MONGODB_URI;
        if (!mongoUri) {
            throw new Error('MongoDB connection string not configured');
        }

        mongoClient = new MongoClient(mongoUri);
        await mongoClient.connect();

        const db = mongoClient.db();
        const collection = db.collection('events');

        // Capture event BEFORE delete for activity log
        const eventToDelete = await collection.findOne({ _id: new ObjectId(eventId) });
        if (!eventToDelete) {
            context.log(`Event not found: ${eventId}`);
            return {
                status: 404,
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    success: false,
                    error: 'Event not found',
                    timestamp: new Date().toISOString()
                })
            };
        }

        // Delete document
        const result = await collection.deleteOne({ _id: new ObjectId(eventId) });

        if (result.deletedCount === 0) {
            context.log(`Event delete failed: ${eventId}`);
            return {
                status: 500,
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    success: false,
                    error: 'Failed to delete event',
                    timestamp: new Date().toISOString()
                })
            };
        }

        context.log(`Event deleted: ${eventId}`);

        // Log activity for audit trail (preserve deleted event)
        const roleName = eventToDelete.selectedRole || 'RegionalOrganizer';
        // Always look up user email from userlogins (authoritative source)
        const userEmail = await getUserEmailForLog(db, user.uid, eventToDelete.appId) || user.email || null;
        await logEventActivity(db, {
            eventId: new ObjectId(eventId),
            action: 'DELETE',
            appId: eventToDelete.appId,
            firebaseUserId: user.uid,
            userEmail: userEmail,
            roleName: roleName,
            endpoint: `/api/events/${eventId}`,
            ipAddress: getIpAddress(request),
            deletedEvent: eventToDelete,
            context
        });

        return {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                success: true,
                message: `Event ${eventId} deleted successfully`,
                timestamp: new Date().toISOString()
            })
        };
    } finally {
        if (mongoClient) {
            await mongoClient.close();
        }
    }
}

app.http('Events_Delete', {
    methods: ['DELETE'],
    authLevel: 'anonymous',
    route: 'events/{eventId}',
    handler: standardMiddleware(eventsDeleteHandler)
});

// ============================================
// DEBUG: GET /api/events-debug - Recurring events analysis
// ============================================
async function eventsDebugHandler(request, context) {
    const appId = request.query.get('appId') || '1';

    let mongoClient;
    try {
        const mongoUri = process.env.MONGODB_URI;
        mongoClient = new MongoClient(mongoUri);
        await mongoClient.connect();

        const db = mongoClient.db();
        const collection = db.collection('events');

        const baseFilter = { appId, isActive: true };

        // CALBEAF-65: Calculate date range like Express
        const today = new Date();
        const startDate = new Date(today.getFullYear(), today.getMonth(), 1);
        const endDate = new Date(today.getFullYear(), today.getMonth() + 6, 0);

        // Various recurring event queries
        const results = {
            // Date range info
            dateRange: {
                start: startDate.toISOString(),
                end: endDate.toISOString(),
                todayLocal: today.toISOString(),
                month: today.getMonth(),
                monthPlusSix: today.getMonth() + 6
            },

            // Total active events
            totalActive: await collection.countDocuments(baseFilter),

            // Recurring: all queries return same (30)
            recurringCount: await collection.countDocuments({
                ...baseFilter,
                $and: [
                    { recurrenceRule: { $exists: true } },
                    { recurrenceRule: { $ne: null } },
                    { recurrenceRule: { $ne: '' } }
                ]
            }),

            // Non-recurring in date range (Express query logic)
            nonRecurringInRange: await collection.countDocuments({
                ...baseFilter,
                startDate: { $gte: startDate, $lte: endDate },
                $or: [
                    { recurrenceRule: { $exists: false } },
                    { recurrenceRule: null },
                    { recurrenceRule: '' }
                ]
            }),

            // Alternative: events with startDate in range, without recurrenceRule filter
            eventsInRangeNoRecurrenceFilter: await collection.countDocuments({
                ...baseFilter,
                startDate: { $gte: startDate, $lte: endDate }
            }),

            // Total from combined query (what AF Events returns)
            combinedQuery: await collection.countDocuments({
                ...baseFilter,
                $or: [
                    {
                        startDate: { $gte: startDate, $lte: endDate },
                        $or: [
                            { recurrenceRule: { $exists: false } },
                            { recurrenceRule: null },
                            { recurrenceRule: '' }
                        ]
                    },
                    {
                        $and: [
                            { recurrenceRule: { $exists: true } },
                            { recurrenceRule: { $ne: null } },
                            { recurrenceRule: { $ne: '' } }
                        ]
                    }
                ]
            }),

            // Without applying recurrence conditions at all
            simpleRangeOnly: await collection.countDocuments({
                ...baseFilter,
                startDate: { $gte: startDate, $lte: endDate }
            }),

            // Events before start date
            beforeRange: await collection.countDocuments({
                ...baseFilter,
                startDate: { $lt: startDate }
            }),

            // Events after end date
            afterRange: await collection.countDocuments({
                ...baseFilter,
                startDate: { $gt: endDate }
            }),

            // Has recurrenceRule field at all
            hasField: await collection.countDocuments({
                ...baseFilter,
                recurrenceRule: { $exists: true }
            }),

            // Events with empty string recurrenceRule
            emptyStringRecurrence: await collection.countDocuments({
                ...baseFilter,
                recurrenceRule: ''
            }),

            // Sample of recurrenceRule values
            sampleRecurrenceRules: await collection.aggregate([
                { $match: { ...baseFilter, recurrenceRule: { $exists: true } } },
                { $group: { _id: '$recurrenceRule', count: { $sum: 1 } } },
                { $sort: { count: -1 } },
                { $limit: 10 }
            ]).toArray()
        };

        // Calculate expected total
        results.expectedTotal = results.recurringCount + results.nonRecurringInRange;
        results.mathCheck = `${results.recurringCount} + ${results.nonRecurringInRange} = ${results.expectedTotal}`;
        results.rangeCheck = `before:${results.beforeRange} + inRange:${results.eventsInRangeNoRecurrenceFilter} + after:${results.afterRange} = ${results.beforeRange + results.eventsInRangeNoRecurrenceFilter + results.afterRange} (should be ${results.totalActive})`;

        return {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(results, null, 2)
        };
    } finally {
        if (mongoClient) await mongoClient.close();
    }
}

app.http('Events_Debug', {
    methods: ['GET'],
    authLevel: 'anonymous',
    route: 'events-debug',
    handler: eventsDebugHandler
});

// ============================================
// DEBUG: GET /api/db-info - MongoDB connection info
// ============================================
async function dbInfoHandler(request, context) {
    let mongoClient;
    try {
        const mongoUri = process.env.MONGODB_URI;

        // Extract host (masked) and database name from URI
        const uriParts = mongoUri.match(/mongodb\+srv:\/\/[^@]+@([^/]+)\/([^?]+)/);
        const clusterHost = uriParts ? uriParts[1] : 'unknown';
        const dbName = uriParts ? uriParts[2] : 'unknown';

        mongoClient = new MongoClient(mongoUri);
        await mongoClient.connect();

        const db = mongoClient.db();
        const actualDbName = db.databaseName;

        // Get total counts (no filters)
        const totalEvents = await db.collection('events').countDocuments({ appId: '1' });
        const totalOrganizers = await db.collection('organizers').countDocuments({ appId: '1' });
        const totalVenues = await db.collection('venues').countDocuments({ appId: '1' });

        return {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                version: require('../../package.json').version,
                mongodb: {
                    clusterHost,
                    configuredDb: dbName,
                    actualDb: actualDbName
                },
                rawCounts: {
                    events: totalEvents,
                    organizers: totalOrganizers,
                    venues: totalVenues
                },
                timestamp: new Date().toISOString()
            }, null, 2)
        };
    } finally {
        if (mongoClient) await mongoClient.close();
    }
}

app.http('DB_Info', {
    methods: ['GET'],
    authLevel: 'anonymous',
    route: 'db-info',
    handler: dbInfoHandler
});
