// src/functions/Organizers.js
// Domain: Organizers - GET endpoint for retrieving organizers with filtering and pagination
const { app } = require('@azure/functions');
const { MongoClient, ObjectId } = require('mongodb');
const { standardMiddleware } = require('../middleware');
const { validateOrFail, duplicateShortNameResponse, backfeedAidi } = require('../lib/shortNameHelpers');

/**
 * GET /api/organizers
 * Retrieve organizers with filtering and pagination from MongoDB
 *
 * Query Parameters:
 * - appId: Application ID (default: "1")
 * - limit: Results per page (default: 100, max: 500)
 * - page: Page number (default: 1)
 * - isActive: Filter by active status (optional)
 * - isEnabled: Filter by enabled status (optional)
 * - wantRender: Filter by render status (optional)
 * - includeHidden: Include hidden organizers (isVisible=false) (optional)
 * - masteredRegionId: Filter by mastered region ID (optional)
 * - masteredDivisionId: Filter by mastered division ID (optional)
 * - masteredCityId: Filter by mastered city ID (optional)
 * - select: Comma-separated fields to return (optional)
 *
 * Response: { organizers: [...], pagination: { total, page, limit, pages } }
 */
async function organizersGetHandler(request, context) {
    context.log('Organizers_Get: Request received');

    let mongoClient;

    try {
        // Parse query parameters
        const appId = request.query.get('appId') || '1';
        const limit = Math.min(500, Math.max(1, parseInt(request.query.get('limit') || '100', 10)));
        const page = Math.max(1, parseInt(request.query.get('page') || '1', 10));
        const isActiveParam = request.query.get('isActive');
        const isEnabledParam = request.query.get('isEnabled');
        const wantRenderParam = request.query.get('wantRender');
        const includeHidden = request.query.get('includeHidden') === 'true';
        const masteredRegionId = request.query.get('masteredRegionId') || request.query.get('organizerRegion');
        const masteredDivisionId = request.query.get('masteredDivisionId') || request.query.get('organizerDivision');
        const masteredCityId = request.query.get('masteredCityId') || request.query.get('organizerCity');
        const select = request.query.get('select');

        context.log(`Fetching organizers: appId=${appId}, page=${page}, limit=${limit}`);

        // Connect to MongoDB
        const mongoUri = process.env.MONGODB_URI;
        if (!mongoUri) {
            throw new Error('MongoDB connection string not configured');
        }

        mongoClient = new MongoClient(mongoUri);
        await mongoClient.connect();

        const db = mongoClient.db();
        const organizersCollection = db.collection('organizers');

        // Build query filter
        const query = { appId };

        // Filter by isVisible unless includeHidden=true explicitly
        // CALBEAF-65: Match Express logic (line 447-449)
        if (!includeHidden || includeHidden !== 'true') {
            query.isVisible = { $ne: false };
        }

        // Filter by isActive if provided
        if (isActiveParam !== null && isActiveParam !== undefined) {
            query.isActive = isActiveParam === 'true';
        }

        // Filter by isEnabled if provided
        if (isEnabledParam !== null && isEnabledParam !== undefined) {
            query.isEnabled = isEnabledParam === 'true';
        }

        // Filter by wantRender if provided
        if (wantRenderParam !== null && wantRenderParam !== undefined) {
            query.wantRender = wantRenderParam === 'true';
        }

        // Filter by location IDs — stored as ObjectId in organizer docs; convert from string param
        if (masteredRegionId) {
            query.masteredRegionId = ObjectId.isValid(masteredRegionId) ? new ObjectId(masteredRegionId) : masteredRegionId;
        }
        if (masteredDivisionId) {
            query.masteredDivisionId = ObjectId.isValid(masteredDivisionId) ? new ObjectId(masteredDivisionId) : masteredDivisionId;
        }
        if (masteredCityId) {
            query.masteredCityId = ObjectId.isValid(masteredCityId) ? new ObjectId(masteredCityId) : masteredCityId;
        }

        // Calculate pagination
        const skip = (page - 1) * limit;

        // Build projection if select is provided
        const projection = {};
        if (select) {
            select.split(',').forEach(field => {
                projection[field.trim()] = 1;
            });
        } else {
            // Default fields for better performance
            projection._id = 1;
            projection.fullName = 1;
            projection.shortName = 1;
            projection.isActive = 1;
            projection.isEnabled = 1;
            projection.wantRender = 1;
            projection.isVisible = 1;
            projection.firebaseUserId = 1;
            projection.organizerRegion = 1;
            projection.masteredRegionId = 1;
            projection.masteredDivisionId = 1;
            projection.masteredCityId = 1;
        }

        // Execute query with pagination
        const organizersQuery = organizersCollection
            .find(query, { projection: Object.keys(projection).length > 0 ? projection : undefined })
            .sort({ fullName: 1 })
            .skip(skip)
            .limit(limit);

        const organizers = await organizersQuery.toArray();

        // Get total count for pagination info
        const total = await organizersCollection.countDocuments(query);
        const totalPages = Math.ceil(total / limit);

        context.log(`Found ${organizers.length} organizers (page ${page}/${totalPages}, total: ${total})`);

        return {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                organizers,
                pagination: {
                    total,
                    page,
                    limit,
                    pages: totalPages
                },
                timestamp: new Date().toISOString()
            })
        };

    } finally {
        if (mongoClient) {
            await mongoClient.close();
        }
    }
}

// Register function with standard middleware
app.http('Organizers_Get', {
    methods: ['GET'],
    authLevel: 'anonymous',
    route: 'organizers',
    handler: standardMiddleware(organizersGetHandler)
});

/**
 * GET /api/organizers/{id}
 * Get single organizer by ID
 *
 * @param {string} id - Organizer ID (MongoDB ObjectId)
 */
async function organizersGetByIdHandler(request, context) {
    const organizerId = request.params.id;
    const appId = request.query.get('appId') || '1';

    context.log(`Organizers_GetById: Request for organizer ${organizerId}`);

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
        const collection = db.collection('organizers');

        // Find organizer by ID and appId
        const organizer = await collection.findOne({
            _id: new ObjectId(organizerId),
            appId
        });

        if (!organizer) {
            context.log(`Organizer not found: ${organizerId}`);
            return {
                status: 404,
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    success: false,
                    error: 'Organizer not found',
                    timestamp: new Date().toISOString()
                })
            };
        }

        context.log(`Organizer found: ${organizerId}`);

        return {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(organizer)
        };
    } finally {
        if (mongoClient) {
            await mongoClient.close();
        }
    }
}

app.http('Organizers_GetById', {
    methods: ['GET'],
    authLevel: 'anonymous',
    route: 'organizers/{id}',
    handler: standardMiddleware(organizersGetByIdHandler)
});

/**
 * GET /api/organizers/firebase/{firebaseUserId}
 * Get single organizer by Firebase User ID
 *
 * @param {string} firebaseUserId - The Firebase user ID to look up
 * Query Parameters:
 * - appId: Application ID (default: "1")
 */
async function organizersGetByFirebaseIdHandler(request, context) {
    const firebaseUserId = request.params.firebaseUserId;
    const appId = request.query.get('appId') || '1';

    context.log(`Organizers_GetByFirebaseId: Request for firebaseUserId ${firebaseUserId}`);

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
        const collection = db.collection('organizers');

        // Find organizer by firebaseUserId and appId
        const organizer = await collection.findOne({
            firebaseUserId,
            appId
        });

        if (!organizer) {
            context.log(`Organizer not found for firebaseUserId: ${firebaseUserId}`);
            return {
                status: 404,
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    success: false,
                    error: 'Organizer not found',
                    timestamp: new Date().toISOString()
                })
            };
        }

        context.log(`Organizer found for firebaseUserId: ${firebaseUserId}, organizerId: ${organizer._id}`);

        return {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(organizer)
        };
    } finally {
        if (mongoClient) {
            await mongoClient.close();
        }
    }
}

app.http('Organizers_GetByFirebaseId', {
    methods: ['GET'],
    authLevel: 'anonymous',
    route: 'organizers/firebase/{firebaseUserId}',
    handler: standardMiddleware(organizersGetByFirebaseIdHandler)
});

/**
 * POST /api/organizers
 * Create a new organizer
 */
async function organizersCreateHandler(request, context) {
    context.log('Organizers_Create: Request received');

    let mongoClient;

    try {
        const body = await request.json();
        const appId = body.appId || '1';

        // Validate required fields
        if (!body.fullName) {
            return {
                status: 400,
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    success: false,
                    error: 'ValidationError',
                    message: 'fullName is required',
                    timestamp: new Date().toISOString()
                })
            };
        }

        if (!body.shortName) {
            return {
                status: 400,
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    success: false,
                    error: 'ValidationError',
                    message: 'shortName is required',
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
        const collection = db.collection('organizers');

        // CALBEAF-107 §1.2 validator (appId=1 only; pass-through for other appIds)
        const v = validateOrFail(body.shortName, appId);
        if (!v.ok) return v.response;
        const normalizedShortName = v.normalized;

        // Check for duplicate shortName
        const existing = await collection.findOne({
            shortName: normalizedShortName,
            appId
        });

        if (existing) {
            return duplicateShortNameResponse(normalizedShortName);
        }

        // Create organizer document
        const newOrganizer = {
            appId,
            fullName: body.fullName,
            shortName: normalizedShortName,
            description: body.description || '',
            publicContactInfo: body.publicContactInfo || {},
            organizerRegion: body.organizerRegion || null,
            organizerDivision: body.organizerDivision || null,
            organizerCity: body.organizerCity || null,
            masteredRegionId: body.masteredRegionId || null,
            masteredDivisionId: body.masteredDivisionId || null,
            masteredCityId: body.masteredCityId || null,
            wantRender: body.wantRender || false,
            isActive: body.isActive !== undefined ? body.isActive : false,
            isEnabled: body.isEnabled !== undefined ? body.isEnabled : false,
            isVisible: body.isVisible !== undefined ? body.isVisible : true,
            organizerTypes: body.organizerTypes || {
                isEventOrganizer: true,
                isVenue: false,
                isTeacher: false,
                isMaestro: false,
                isDJ: false,
                isOrchestra: false
            },
            firebaseUserId: body.firebaseUserId || null,
            linkedUserLogin: body.linkedUserLogin || null,
            images: body.images || [],
            // CALBEAF-168: discovery provenance fields (additive, optional)
            // Allowlist these explicitly — matches Venues_Create.
            isDiscovered:     body.isDiscovered === true,
            discoverySource:  typeof body.discoverySource === 'string' ? body.discoverySource : null,
            discoveryBatchId: typeof body.discoveryBatchId === 'string' ? body.discoveryBatchId : null,
            createdAt: new Date(),
            updatedAt: new Date()
        };

        const result = await collection.insertOne(newOrganizer);
        newOrganizer._id = result.insertedId;

        context.log(`[ORGANIZER CREATE] Name: "${newOrganizer.fullName}", ShortName: "${newOrganizer.shortName}", OrganizerId: ${newOrganizer._id}`);

        // CALBEAF-107 §1.1.6 — backfeed to AIDI. Awaited (max 2s internal timeout)
        // because Azure Functions kills the invocation's async work after the
        // response is sent. backfeedAidi never throws; 2s cap is the blast-radius
        // commitment (never fail organizer create on AIDI outage).
        await backfeedAidi({
            context,
            orgId: newOrganizer._id.toString(),
            orgToken: body.orgToken || null,
            shortName: normalizedShortName,
            appId
        });

        return {
            status: 201,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(newOrganizer)
        };

    } finally {
        if (mongoClient) {
            await mongoClient.close();
        }
    }
}

app.http('Organizers_Create', {
    methods: ['POST'],
    authLevel: 'anonymous',
    route: 'organizers',
    handler: standardMiddleware(organizersCreateHandler)
});

/**
 * PUT /api/organizers/{id}
 * Update an organizer
 */
async function organizersUpdateHandler(request, context) {
    const organizerId = request.params.id;
    context.log(`Organizers_Update: Request for organizer ${organizerId}`);

    let mongoClient;

    try {
        const body = await request.json();
        const appId = body.appId || request.query.get('appId') || '1';

        // Connect to MongoDB
        const mongoUri = process.env.MONGODB_URI;
        if (!mongoUri) {
            throw new Error('MongoDB connection string not configured');
        }

        mongoClient = new MongoClient(mongoUri);
        await mongoClient.connect();

        const db = mongoClient.db();
        const collection = db.collection('organizers');

        // Check if organizer exists
        const existing = await collection.findOne({
            _id: new ObjectId(organizerId),
            appId
        });

        if (!existing) {
            return {
                status: 404,
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    success: false,
                    error: 'Organizer not found',
                    timestamp: new Date().toISOString()
                })
            };
        }

        // If updating shortName, validate via §1.2 and check uniqueness per §1.4.2
        let shortNameWasUpdated = false;
        let normalizedShortNameForBackfeed = null;
        if (body.shortName) {
            const v = validateOrFail(body.shortName, appId);
            if (!v.ok) return v.response;
            const normalizedShortName = v.normalized;

            const duplicate = await collection.findOne({
                shortName: normalizedShortName,
                appId,
                _id: { $ne: new ObjectId(organizerId) }
            });

            if (duplicate) {
                return duplicateShortNameResponse(normalizedShortName);
            }

            body.shortName = normalizedShortName;
            shortNameWasUpdated = true;
            normalizedShortNameForBackfeed = normalizedShortName;
        }

        // Build update object
        const updateData = { ...body };
        delete updateData.appId; // Don't update appId
        delete updateData._id;   // Don't update _id
        updateData.updatedAt = new Date();

        const result = await collection.findOneAndUpdate(
            { _id: new ObjectId(organizerId), appId },
            { $set: updateData },
            { returnDocument: 'after' }
        );

        context.log(`[ORGANIZER UPDATE] OrganizerId: ${organizerId}, UpdatedFields: ${Object.keys(updateData).join(', ')}`);

        // CALBEAF-107 §1.1.6 — backfeed only if shortName was part of the patch.
        // Awaited (2s cap inside helper) per Azure Functions async lifecycle.
        if (shortNameWasUpdated) {
            await backfeedAidi({
                context,
                orgId: organizerId,
                orgToken: existing.orgToken || null,
                shortName: normalizedShortNameForBackfeed,
                appId
            });
        }

        return {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(result)
        };

    } finally {
        if (mongoClient) {
            await mongoClient.close();
        }
    }
}

app.http('Organizers_Update', {
    methods: ['PUT'],
    authLevel: 'anonymous',
    route: 'organizers/{id}',
    handler: standardMiddleware(organizersUpdateHandler)
});

/**
 * DELETE /api/organizers/{id}
 * Delete an organizer
 */
async function organizersDeleteHandler(request, context) {
    const organizerId = request.params.id;
    const appId = request.query.get('appId') || '1';

    context.log(`Organizers_Delete: Request for organizer ${organizerId}`);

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
        const collection = db.collection('organizers');

        // Find organizer first for logging
        const organizer = await collection.findOne({
            _id: new ObjectId(organizerId),
            appId
        });

        if (!organizer) {
            return {
                status: 404,
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    success: false,
                    error: 'Organizer not found',
                    timestamp: new Date().toISOString()
                })
            };
        }

        // Delete the organizer
        await collection.deleteOne({
            _id: new ObjectId(organizerId),
            appId
        });

        context.log(`[ORGANIZER DELETE] OrganizerId: ${organizerId}, Name: "${organizer.fullName}"`);

        return {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                success: true,
                message: 'Organizer deleted',
                timestamp: new Date().toISOString()
            })
        };

    } finally {
        if (mongoClient) {
            await mongoClient.close();
        }
    }
}

app.http('Organizers_Delete', {
    methods: ['DELETE'],
    authLevel: 'anonymous',
    route: 'organizers/{id}',
    handler: standardMiddleware(organizersDeleteHandler)
});

/**
 * PATCH /api/organizers/{id}/connect-user
 * Connect a Firebase user to an organizer
 */
async function organizersConnectUserHandler(request, context) {
    const organizerId = request.params.id;
    context.log(`Organizers_ConnectUser: Request for organizer ${organizerId}`);

    let mongoClient;

    try {
        const body = await request.json();
        const { firebaseUserId, appId = '1' } = body;

        if (!firebaseUserId) {
            return {
                status: 400,
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    success: false,
                    error: 'ValidationError',
                    message: 'firebaseUserId is required',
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
        const organizersCollection = db.collection('organizers');
        const userLoginsCollection = db.collection('userlogins');
        const rolesCollection = db.collection('roles');

        // Find the organizer
        const organizer = await organizersCollection.findOne({
            _id: new ObjectId(organizerId),
            appId
        });

        if (!organizer) {
            return {
                status: 404,
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    success: false,
                    error: 'Organizer not found',
                    timestamp: new Date().toISOString()
                })
            };
        }

        // Find the user
        const user = await userLoginsCollection.findOne({ firebaseUserId, appId });

        if (!user) {
            return {
                status: 404,
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    success: false,
                    error: 'User not found',
                    timestamp: new Date().toISOString()
                })
            };
        }

        // Check if Firebase ID is already used by another organizer
        const existingOrganizer = await organizersCollection.findOne({
            firebaseUserId,
            appId,
            _id: { $ne: new ObjectId(organizerId) }
        });

        if (existingOrganizer) {
            return {
                status: 409,
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    success: false,
                    error: 'ConflictError',
                    message: 'This Firebase user is already linked to another organizer',
                    existingOrganizerId: existingOrganizer._id,
                    timestamp: new Date().toISOString()
                })
            };
        }

        // Update the organizer
        await organizersCollection.updateOne(
            { _id: new ObjectId(organizerId) },
            {
                $set: {
                    firebaseUserId,
                    linkedUserLogin: user._id,
                    updatedAt: new Date()
                }
            }
        );

        // Get the RegionalOrganizer + Spotlighter roles
        // CALBEAF-151 policy: RO grants imply SL (lesser-rights bundled capability).
        // Admin UpdateRoles path (UserLogins.js) is unaffected and retains exact-set semantics.
        const organizerRole = await rolesCollection.findOne({ roleName: 'RegionalOrganizer', appId });
        const spotlighterRole = await rolesCollection.findOne({ roleName: 'Spotlighter', appId });

        // Update the user's regionalOrganizerInfo and add role
        const userUpdate = {
            $set: {
                'regionalOrganizerInfo.organizerId': new ObjectId(organizerId),
                'regionalOrganizerInfo.isApproved': true,
                'regionalOrganizerInfo.isEnabled': true,
                'regionalOrganizerInfo.isActive': true,
                'regionalOrganizerInfo.ApprovalDate': new Date(),
                updatedAt: new Date()
            }
        };

        // Bundle RO + SL via $addToSet so existing role grants are preserved
        const rolesToAdd = [organizerRole?._id, spotlighterRole?._id].filter(Boolean);
        if (rolesToAdd.length > 0) {
            userUpdate.$addToSet = { roleIds: { $each: rolesToAdd } };
        }

        await userLoginsCollection.updateOne(
            { _id: user._id },
            userUpdate
        );

        context.log(`[ORGANIZER CONNECT] OrganizerId: ${organizerId} connected to User: ${user._id}`);

        return {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                success: true,
                message: 'User connected to organizer successfully',
                organizer: {
                    _id: organizerId,
                    firebaseUserId,
                    linkedUserLogin: user._id
                },
                timestamp: new Date().toISOString()
            })
        };

    } finally {
        if (mongoClient) {
            await mongoClient.close();
        }
    }
}

app.http('Organizers_ConnectUser', {
    methods: ['PATCH'],
    authLevel: 'anonymous',
    route: 'organizers/{id}/connect-user',
    handler: standardMiddleware(organizersConnectUserHandler)
});

/**
 * PATCH /api/organizers/{id}/disconnect-user
 * Disconnect a Firebase user from an organizer
 */
async function organizersDisconnectUserHandler(request, context) {
    const organizerId = request.params.id;
    context.log(`Organizers_DisconnectUser: Request for organizer ${organizerId}`);

    let mongoClient;

    try {
        const body = await request.json().catch(() => ({}));
        const appId = body.appId || request.query.get('appId') || '1';

        // Connect to MongoDB
        const mongoUri = process.env.MONGODB_URI;
        if (!mongoUri) {
            throw new Error('MongoDB connection string not configured');
        }

        mongoClient = new MongoClient(mongoUri);
        await mongoClient.connect();

        const db = mongoClient.db();
        const organizersCollection = db.collection('organizers');
        const userLoginsCollection = db.collection('userlogins');

        // Find the organizer
        const organizer = await organizersCollection.findOne({
            _id: new ObjectId(organizerId),
            appId
        });

        if (!organizer) {
            return {
                status: 404,
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    success: false,
                    error: 'Organizer not found',
                    timestamp: new Date().toISOString()
                })
            };
        }

        // Check if organizer has a linked user
        if (!organizer.firebaseUserId || !organizer.linkedUserLogin) {
            return {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    success: true,
                    message: 'Organizer does not have a linked user',
                    timestamp: new Date().toISOString()
                })
            };
        }

        const firebaseUserId = organizer.firebaseUserId;
        const linkedUserLoginId = organizer.linkedUserLogin;

        // Update the organizer - remove user connection
        await organizersCollection.updateOne(
            { _id: new ObjectId(organizerId) },
            {
                $set: {
                    firebaseUserId: null,
                    linkedUserLogin: null,
                    updatedAt: new Date()
                }
            }
        );

        // Update the user's regionalOrganizerInfo
        await userLoginsCollection.updateOne(
            { firebaseUserId, appId },
            {
                $set: {
                    'regionalOrganizerInfo.organizerId': null,
                    'regionalOrganizerInfo.isApproved': false,
                    'regionalOrganizerInfo.isEnabled': false,
                    'regionalOrganizerInfo.isActive': false,
                    'regionalOrganizerInfo.ApprovalDate': null,
                    updatedAt: new Date()
                }
            }
        );

        context.log(`[ORGANIZER DISCONNECT] OrganizerId: ${organizerId} disconnected from User`);

        return {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                success: true,
                message: 'User disconnected from organizer successfully',
                organizer: {
                    _id: organizerId,
                    name: organizer.fullName || organizer.shortName
                },
                previousFirebaseUserId: firebaseUserId,
                previousUserLoginId: linkedUserLoginId,
                timestamp: new Date().toISOString()
            })
        };

    } finally {
        if (mongoClient) {
            await mongoClient.close();
        }
    }
}

app.http('Organizers_DisconnectUser', {
    methods: ['PATCH'],
    authLevel: 'anonymous',
    route: 'organizers/{id}/disconnect-user',
    handler: standardMiddleware(organizersDisconnectUserHandler)
});

// ============================================
// DEBUG: GET /api/organizers-debug - Organizers analysis (CALBEAF-65)
// ============================================
async function organizersDebugHandler(request, context) {
    const appId = request.query.get('appId') || '1';

    let mongoClient;
    try {
        const mongoUri = process.env.MONGODB_URI;
        mongoClient = new MongoClient(mongoUri);
        await mongoClient.connect();

        const db = mongoClient.db();
        const collection = db.collection('organizers');

        const results = {
            // Total organizers for appId
            totalAll: await collection.countDocuments({ appId }),

            // With isVisible filter (AF default query)
            withIsVisibleNotFalse: await collection.countDocuments({
                appId,
                isVisible: { $ne: false }
            }),

            // Organizers where isVisible=false (hidden)
            hiddenOrganizers: await collection.find({
                appId,
                isVisible: false
            }).project({ _id: 1, fullName: 1, shortName: 1, isVisible: 1, isActive: 1 }).toArray(),

            // Organizers where isVisible is missing/undefined
            noVisibleField: await collection.find({
                appId,
                isVisible: { $exists: false }
            }).project({ _id: 1, fullName: 1, shortName: 1 }).toArray(),

            // Organizers where isVisible=null
            nullVisible: await collection.find({
                appId,
                isVisible: null
            }).project({ _id: 1, fullName: 1, shortName: 1 }).toArray(),

            // Sample of isVisible field values
            isVisibleValues: await collection.aggregate([
                { $match: { appId } },
                { $group: { _id: '$isVisible', count: { $sum: 1 } } },
                { $sort: { count: -1 } }
            ]).toArray()
        };

        return {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(results, null, 2)
        };
    } finally {
        if (mongoClient) await mongoClient.close();
    }
}

app.http('Organizers_Debug', {
    methods: ['GET'],
    authLevel: 'anonymous',
    route: 'organizers-debug',
    handler: organizersDebugHandler
});
