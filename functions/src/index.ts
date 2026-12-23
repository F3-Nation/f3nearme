/**
 * F3 Map Webhook Handler
 * 
 * This function handles webhook notifications from the F3 map system
 * for location and event updates.
 */

import * as functions from 'firebase-functions';
import * as admin from 'firebase-admin';
import { FieldValue } from 'firebase-admin/firestore';
import { Request, Response } from 'express';
import { Storage } from '@google-cloud/storage';
import * as webpush from 'web-push';

interface MapWebhook {
  action: 'map.updated'|'map.deleted';
  channel: string; // e.g. 'prod'
  data: {
    eventId?: number;
    locationId?: number;
    orgId: number;
  };
  receivedAt: string;   // e.g. "June 6, 2025 at 10:21:42 AM UTC-7"
  timestamp: string;    // ISO-8601, e.g. "2025-06-06T17:21:41.825Z"
  version: string;      // e.g. 1.0
};

// New API Types
interface ApiEventType {
  eventTypeId: number;
  eventTypeName: string;
}

interface ApiEvent {
  id: number;
  name: string;
  description: string | null;
  isActive: boolean;
  isPrivate: boolean;
  parent: string;
  locationId: number;
  startDate: string;
  dayOfWeek: string;
  startTime: string;
  endTime: string;
  email: string | null;
  created: string;
  locationName: string;
  locationAddress: string | null;
  locationAddress2: string | null;
  locationCity: string;
  locationState: string;
  locationZip: string;
  parents: Array<{
    parentId: number;
    parentName: string;
  }>;
  regions: Array<{
    regionId: number;
    regionName: string;
  }>;
  location: string; // Full address string
  eventTypes?: ApiEventType[]; // Now included in event list endpoint
}

interface ApiLocation {
  id: number;
  locationName: string;
  description: string | null;
  isActive: boolean;
  created: string;
  orgId: number;
  regionId: number;
  regionName: string;
  email: string | null;
  latitude: number;
  longitude: number;
  addressStreet: string | null;
  addressStreet2: string | null;
  addressCity: string;
  addressState: string;
  addressZip: string;
  addressCountry: string | null;
  meta: any;
}

interface EventResponse {
  event: ApiEvent;
}

interface LocationResponse {
  location: ApiLocation;
}

interface EventsResponse {
  events: ApiEvent[];
}

interface Beatdown {
  dayOfWeek: string;
  // One-time events only (all.json only): the single date (YYYY-MM-DD) it
  // happens on. dayOfWeek is '' for these, so anything that only knows the
  // weekly pattern skips them instead of repeating them every week.
  date?: string;
  timeString: string;
  type: string;
  region: string;
  website: string;
  notes: string;
  name: string;
  address: string;
  lat: number;
  long: number;
  locationId: number;
  eventId: number;
  // A number to call or text about this workout, and an address to write to
  // (all.json only): its AO's, when the AO has listed one with F3 Nation.
  // The region's are in regions.json.
  phone?: string;
  email?: string;
  // Next-occurrence enrichment from the F3 calendar (all.json only)
  nextDate?: string;
  nextQ?: string;
  hcCount?: number;
  // Who has the Q on dates after the next one, keyed by date (all.json
  // only): from the F3 calendar, or the Q line-up for the Boise area
  upcomingQs?: Record<string, string>;
  // Closed / different-time / different-place occurrences, keyed by date (all.json only)
  exceptions?: Record<string, InstanceException>;
  lastUpdated?: admin.firestore.FieldValue | admin.firestore.Timestamp | Date;
  deleted?: boolean;
  deletedAt?: admin.firestore.FieldValue | admin.firestore.Timestamp | Date;
}

admin.initializeApp();

// Cloud Storage Configuration
const storage = new Storage();
const BUCKET_NAME = process.env.GCLOUD_STORAGE_BUCKET || `${process.env.GCLOUD_PROJECT}.appspot.com`;
const DATA_PREFIX = 'data';

// API Configuration
const API_BASE_URL = 'https://api.f3nation.com';
// Get API key from environment - REQUIRED, no default.
// Set in functions/.env (gitignored): F3_API_KEY=... / F3_CLIENT=f3nearme
// (functions.config() was shut down by Firebase and returns empty for new deploys)
const API_KEY = process.env.F3_API_KEY;
const CLIENT_HEADER = process.env.F3_CLIENT || 'f3nearme';

if (!API_KEY) {
  // Don't throw here: deploy-time function discovery loads this module without
  // env vars. At runtime the values from functions/.env are always present.
  console.warn('[CONFIG] F3_API_KEY is not set — F3 Nation API calls will fail');
}

const API_HEADERS = {
  'Authorization': `Bearer ${API_KEY}`,
  'client': CLIENT_HEADER
};

/**
 * Helper function to format military time to AM/PM
 */
function formatTime(militaryTime: string | null | undefined): string {
  if (!militaryTime) {
    return '';
  }
  // Ensure we have a 4-digit string
  const paddedTime = militaryTime.padStart(4, '0');
  const hours = parseInt(paddedTime.substring(0, 2));
  const minutes = paddedTime.substring(2);
  const period = hours >= 12 ? 'pm' : 'am';
  const displayHours = hours % 12 || 12;
  return `${displayHours}:${minutes} ${period}`;
}

/**
 * Fetches location data from the F3 API
 */
async function fetchLocationData(locationId: number): Promise<{ location: ApiLocation; events: ApiEvent[] }> {
  const startTime = Date.now();
  console.log(`[API] Starting fetch for locationId: ${locationId}`);
  
  try {
    // Fetch location details
    const locationUrl = `${API_BASE_URL}/v1/location/id/${locationId}`;
    console.log(`[API] Fetching location URL: ${locationUrl}`);
    
    const locationResponse = await fetch(locationUrl, { headers: API_HEADERS });
    const locationDuration = Date.now() - startTime;
    
    if (!locationResponse.ok) {
      throw new Error(`HTTP ${locationResponse.status}: ${locationResponse.statusText}`);
    }
    
    const locationData: LocationResponse = await locationResponse.json();
    const location = locationData.location;
    console.log(`[API] Location ${locationId} fetched: name="${location.locationName}", active=${location.isActive}, duration=${locationDuration}ms`);
    
    // Fetch all events and filter by locationId
    const eventsUrl = `${API_BASE_URL}/v1/event`;
    console.log(`[API] Fetching events URL: ${eventsUrl}`);
    
    const eventsResponse = await fetch(eventsUrl, { headers: API_HEADERS });
    if (!eventsResponse.ok) {
      throw new Error(`HTTP ${eventsResponse.status}: ${eventsResponse.statusText}`);
    }
    
    const eventsData: EventsResponse = await eventsResponse.json();
    const locationEvents = eventsData.events.filter(e => e.locationId === locationId);
    
    const totalDuration = Date.now() - startTime;
    console.log(`[API] Found ${locationEvents.length} events for locationId ${locationId}, total duration=${totalDuration}ms`);
    
    return {
      location,
      events: locationEvents
    };
  } catch (error) {
    const duration = Date.now() - startTime;
    console.error(`[API] Error fetching locationId ${locationId} after ${duration}ms:`, error);
    throw error;
  }
}

/**
 * Fetches a single event by eventId
 */
async function fetchEventData(eventId: number): Promise<ApiEvent> {
  const startTime = Date.now();
  console.log(`[API] Starting fetch for eventId: ${eventId}`);
  
  try {
    const url = `${API_BASE_URL}/v1/event/id/${eventId}`;
    console.log(`[API] Fetching event URL: ${url}`);
    
    const response = await fetch(url, { headers: API_HEADERS });
    const duration = Date.now() - startTime;
    
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}: ${response.statusText}`);
    }
    
    const data: EventResponse = await response.json();
    const event = data.event;
    console.log(`[API] Event ${eventId} fetched: name="${event.name}", duration=${duration}ms`);
    
    return event;
  } catch (error) {
    const duration = Date.now() - startTime;
    console.error(`[API] Error fetching eventId ${eventId} after ${duration}ms:`, error);
    throw error;
  }
}

/**
 * Transforms API data into our Beatdown format
 */
function transformToBeatdown(location: ApiLocation, event: ApiEvent): Beatdown {
  // Get region name from event (preferred) or location
  const regionName = event.regions?.[0]?.regionName || location.regionName || 'Unknown Region';
  
  // Get website from parents array (first parent's website if available)
  // Note: API doesn't return website in event, so we'll use empty string for now
  const website = '';
  
  // Build full address from event location string or location fields
  const address = event.location || 
    [event.locationAddress, event.locationAddress2, event.locationCity, event.locationState, event.locationZip]
      .filter(Boolean)
      .join(', ') ||
    [location.addressStreet, location.addressStreet2, location.addressCity, location.addressState, location.addressZip]
      .filter(Boolean)
      .join(', ');
  
  // Get event type name
  const eventType = event.eventTypes?.[0]?.eventTypeName || 'Unknown';
  
  return {
    dayOfWeek: event.dayOfWeek,
    timeString: `${formatTime(event.startTime)} - ${formatTime(event.endTime)}`,
    type: eventType,
    region: regionName,
    website: website,
    notes: event.description || location.description || '',
    name: event.name || event.locationName || location.locationName || '',
    address: address,
    lat: location.latitude,
    long: location.longitude,
    locationId: event.locationId,
    eventId: event.id
  };
}

/**
 * Helper function to generate a consistent document ID
 * IMPORTANT: Must include eventId to handle multiple events per location/day
 * Otherwise, events at the same location on the same day will overwrite each other
 * Using eventId ensures each event gets a unique, stable document ID
 */
function generateBeatdownId(beatdown: Beatdown): string {
  // Create ID using region name, beatdown name, day, and eventId
  // This ensures multiple events at the same location on the same day get unique IDs
  // eventId is stable and unique per event, so it's the best identifier
  const baseString = `${beatdown.region}_${beatdown.name}_${beatdown.dayOfWeek}_${beatdown.eventId}`;
  // Convert to lowercase and replace spaces/special chars with hyphens
  return baseString.toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
}

/**
 * Updates or creates a beatdown document in Firestore
 */
async function updateBeatdown(db: admin.firestore.Firestore, beatdown: Beatdown, existingBeatdown: Beatdown): Promise<void> {
  const docId = generateBeatdownId(beatdown);
  const existingId = generateBeatdownId(existingBeatdown);

  // If the ID changed, soft delete the old document
  if (existingId !== docId) {
    console.log(`[DB] Beatdown ID changed from ${existingId} to ${docId}, soft deleting old document`);
    await db.collection('beatdowns')
      .doc(existingId)
      .update({
        deleted: true,
        deletedAt: FieldValue.serverTimestamp(),
        lastUpdated: FieldValue.serverTimestamp()
      });
  }

  // Save this beatdown with the new ID, setting lastUpdated
  await db.collection('beatdowns')
      .doc(docId)
      .set({
        ...beatdown,
        deleted: false,
        deletedAt: FieldValue.delete(),
        lastUpdated: FieldValue.serverTimestamp()
      }, { merge: true });
}

const BATCH_SIZE = 500; // Firestore batch write limit

/**
 * Helper function to chunk array into batches
 */
function chunkArray<T>(array: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < array.length; i += size) {
    chunks.push(array.slice(i, i + size));
  }
  return chunks;
}

/**
 * Updates all beatdowns for a specific location
 */
async function updateLocationBeatdowns(db: admin.firestore.Firestore, locationId: number): Promise<void> {
  const startTime = Date.now();
  console.log(`[DB] Starting updateLocationBeatdowns for locationId: ${locationId}`);
  
  try {
    const { location, events } = await fetchLocationData(locationId);

    if (!location) {
      console.error(`[DB] No location data returned from API for locationId: ${locationId}`);
      return;
    }

    // Get all existing beatdowns for this location
    console.log(`[DB] Querying existing beatdowns for locationId: ${locationId}`);
    const snapshot = await db.collection('beatdowns')
      .where('locationId', '==', locationId)
      .get();
    
    console.log(`[DB] Found ${snapshot.docs.length} existing beatdowns for locationId: ${locationId}`);

    // Build a map of existing docs by docId
    const existingDocs = new Map<string, FirebaseFirestore.QueryDocumentSnapshot>();
    snapshot.docs.forEach(doc => {
      existingDocs.set(doc.id, doc);
    });

    // Events from the list endpoint now include eventTypes, so no need to fetch individually.
    // Filter out private events — they should not appear in Near Me.
    const publicEvents = events.filter((e: ApiEvent) => !e.isPrivate);
    console.log(`[DB] Processing ${publicEvents.length} public events from API for locationId: ${locationId} (filtered ${events.length - publicEvents.length} private)`);
    const beatdownsToSave: { docId: string, beatdown: Beatdown }[] = publicEvents.map((event: ApiEvent) => {
      const beatdown = transformToBeatdown(location, event);
      const docId = generateBeatdownId(beatdown);
      console.log(`[DB] Transformed event ${event.id} ("${event.name}") to beatdown with docId: ${docId}`);
      return { docId, beatdown };
    });
    const toSaveDocIds = new Set(beatdownsToSave.map(b => b.docId));

    // Debug logging
    console.log(`[DB] Existing doc IDs for locationId ${locationId}:`, Array.from(existingDocs.keys()));
    console.log(`[DB] To-save doc IDs for locationId ${locationId}:`, Array.from(toSaveDocIds));

    // Upsert all beatdowns from the API response
    const saveBatches = chunkArray(beatdownsToSave, BATCH_SIZE);
    console.log(`[DB] Saving ${beatdownsToSave.length} beatdowns in ${saveBatches.length} batches for locationId: ${locationId}`);
    
    for (let i = 0; i < saveBatches.length; i++) {
      const batch = saveBatches[i];
      console.log(`[DB] Processing save batch ${i + 1}/${saveBatches.length} with ${batch.length} items`);
      const writeBatch = db.batch();
      for (const { docId, beatdown } of batch) {
        const docRef = db.collection('beatdowns').doc(docId);
        writeBatch.set(docRef, {
          ...beatdown,
          deleted: false,
          deletedAt: FieldValue.delete(),
          lastUpdated: FieldValue.serverTimestamp()
        }, { merge: true });
      }
      await writeBatch.commit();
      console.log(`[DB] Committed save batch ${i + 1}/${saveBatches.length}`);
    }

    // Delete any existing docs not in toSave
    const docsToDelete = Array.from(existingDocs.entries())
      .filter(([docId]) => !toSaveDocIds.has(docId))
      .map(([, doc]) => doc);
    console.log(`[DB] Docs to delete for locationId ${locationId}:`, docsToDelete.map(doc => doc.id));
    
    const deleteBatches = chunkArray(docsToDelete, BATCH_SIZE);
    if (deleteBatches.length > 0) {
      console.log(`[DB] Soft deleting ${docsToDelete.length} beatdowns in ${deleteBatches.length} batches for locationId: ${locationId}`);
      
      for (let i = 0; i < deleteBatches.length; i++) {
        const batch = deleteBatches[i];
        console.log(`[DB] Processing soft delete batch ${i + 1}/${deleteBatches.length} with ${batch.length} items`);
        const writeBatch = db.batch();
        for (const doc of batch) {
          writeBatch.update(doc.ref, {
            deleted: true,
            deletedAt: FieldValue.serverTimestamp(),
            lastUpdated: FieldValue.serverTimestamp()
          });
        }
        await writeBatch.commit();
        console.log(`[DB] Committed soft delete batch ${i + 1}/${deleteBatches.length}`);
      }
    }
    
    const duration = Date.now() - startTime;
    console.log(`[DB] Successfully completed updateLocationBeatdowns for locationId ${locationId} in ${duration}ms: saved=${beatdownsToSave.length}, deleted=${docsToDelete.length}`);
  } catch (error) {
    const duration = Date.now() - startTime;
    console.error(`[DB] Error updating location ${locationId} after ${duration}ms:`, error);
    throw error;
  }
}

/**
 * Updates a beatdown for a specific event
 */
async function updateEventBeatdown(db: admin.firestore.Firestore, eventId: number): Promise<void> {
  const startTime = Date.now();
  console.log(`[DB] Starting updateEventBeatdown for eventId: ${eventId}`);
  
  try {
    // Fetch the event first so we can check isPrivate and isActive before deciding what to do.
    // This also handles the case where a private event is made public (no existing beatdown yet).
    let event: ApiEvent | null = null;
    try {
      event = await fetchEventData(eventId);
    } catch (fetchError) {
      console.log(`[DB] Could not fetch event ${eventId} (may be deleted): ${fetchError}`);
    }

    if (event && event.isActive && !event.isPrivate) {
      // Event is active and public — create or update its beatdown.
      console.log(`[DB] Event ${eventId} ("${event.name}") is active and public, upserting beatdown`);

      // Look up any existing beatdown so updateBeatdown can handle doc-ID changes.
      const snapshot = await db.collection('beatdowns')
        .where('eventId', '==', eventId)
        .limit(1)
        .get();

      const { location } = await fetchLocationData(event.locationId);
      if (!location) {
        console.error(`[DB] No location data returned for locationId ${event.locationId} when updating eventId ${eventId}`);
        return;
      }

      const beatdown = transformToBeatdown(location, event);

      if (snapshot.empty) {
        // Brand-new public event (or previously private, now public) — create beatdown.
        const docId = generateBeatdownId(beatdown);
        await db.collection('beatdowns').doc(docId).set({
          ...beatdown,
          deleted: false,
          deletedAt: FieldValue.delete(),
          lastUpdated: FieldValue.serverTimestamp()
        }, { merge: true });
        console.log(`[DB] Created new beatdown for eventId ${eventId} with docId: ${docId}`);
      } else {
        const existingBeatdown = snapshot.docs[0].data() as Beatdown;
        console.log(`[DB] Found existing beatdown for eventId ${eventId}: docId=${snapshot.docs[0].id}`);
        await updateBeatdown(db, beatdown, existingBeatdown);
      }

      const duration = Date.now() - startTime;
      console.log(`[DB] Successfully upserted beatdown for eventId ${eventId} in ${duration}ms`);
    } else {
      // Event is inactive, private, or not found — soft delete any existing beatdown.
      const reason = !event ? 'not found' : !event.isActive ? 'inactive' : 'private';
      console.log(`[DB] Event ${eventId} is ${reason}, soft deleting any existing beatdown`);
      await deleteBeatdownsByEvent(db, eventId);
      const duration = Date.now() - startTime;
      console.log(`[DB] Successfully handled ${reason} event ${eventId} in ${duration}ms`);
    }
  } catch (error) {
    const duration = Date.now() - startTime;
    console.error(`[DB] Error updating event ${eventId} after ${duration}ms:`, error);
    throw error;
  }
}

/**
 * Deletes beatdowns by location ID
 */
async function deleteBeatdownsByLocation(db: admin.firestore.Firestore, locationId: number): Promise<void> {
  const startTime = Date.now();
  console.log(`[DB] Starting deleteBeatdownsByLocation for locationId: ${locationId}`);
  
  try {
    const snapshot = await db.collection('beatdowns')
      .where('locationId', '==', locationId)
      .get();
    
    console.log(`[DB] Found ${snapshot.docs.length} beatdowns to delete for locationId: ${locationId}`);
    
    if (snapshot.docs.length === 0) {
      console.log(`[DB] No beatdowns found to delete for locationId: ${locationId}`);
      return;
    }
    
    const batches = chunkArray(snapshot.docs, BATCH_SIZE);
    console.log(`[DB] Soft deleting ${snapshot.docs.length} beatdowns in ${batches.length} batches for locationId: ${locationId}`);
    
    for (let i = 0; i < batches.length; i++) {
      const batch = batches[i];
      console.log(`[DB] Processing soft delete batch ${i + 1}/${batches.length} with ${batch.length} items`);
      const writeBatch = db.batch();
      batch.forEach(doc => {
        console.log(`[DB] Marking doc ${doc.id} for soft deletion`);
        writeBatch.update(doc.ref, {
          deleted: true,
          deletedAt: FieldValue.serverTimestamp(),
          lastUpdated: FieldValue.serverTimestamp()
        });
      });
      await writeBatch.commit();
      console.log(`[DB] Committed soft delete batch ${i + 1}/${batches.length}`);
    }
    
    const duration = Date.now() - startTime;
    console.log(`[DB] Successfully deleted ${snapshot.docs.length} beatdowns for locationId ${locationId} in ${duration}ms`);
  } catch (error) {
    const duration = Date.now() - startTime;
    console.error(`[DB] Error deleting location ${locationId} after ${duration}ms:`, error);
    throw error;
  }
}

/**
 * Deletes beatdowns by event ID
 */
async function deleteBeatdownsByEvent(db: admin.firestore.Firestore, eventId: number): Promise<void> {
  const startTime = Date.now();
  console.log(`[DB] Starting deleteBeatdownsByEvent for eventId: ${eventId}`);
  
  try {
    const snapshot = await db.collection('beatdowns')
      .where('eventId', '==', eventId)
      .get();
    
    console.log(`[DB] Found ${snapshot.docs.length} beatdowns to delete for eventId: ${eventId}`);
    
    if (snapshot.docs.length === 0) {
      console.log(`[DB] No beatdowns found to delete for eventId: ${eventId}`);
      return;
    }
    
    const batches = chunkArray(snapshot.docs, BATCH_SIZE);
    console.log(`[DB] Soft deleting ${snapshot.docs.length} beatdowns in ${batches.length} batches for eventId: ${eventId}`);
    
    for (let i = 0; i < batches.length; i++) {
      const batch = batches[i];
      console.log(`[DB] Processing soft delete batch ${i + 1}/${batches.length} with ${batch.length} items`);
      const writeBatch = db.batch();
      batch.forEach(doc => {
        console.log(`[DB] Marking doc ${doc.id} for soft deletion`);
        writeBatch.update(doc.ref, {
          deleted: true,
          deletedAt: FieldValue.serverTimestamp(),
          lastUpdated: FieldValue.serverTimestamp()
        });
      });
      await writeBatch.commit();
      console.log(`[DB] Committed soft delete batch ${i + 1}/${batches.length}`);
    }
    
    const duration = Date.now() - startTime;
    console.log(`[DB] Successfully deleted ${snapshot.docs.length} beatdowns for eventId ${eventId} in ${duration}ms`);
  } catch (error) {
    const duration = Date.now() - startTime;
    console.error(`[DB] Error deleting event ${eventId} after ${duration}ms:`, error);
    throw error;
  }
}

/**
 * Creates a webhook log entry
 */
interface WebhookLog {
  action: 'map.updated'|'map.deleted';
  channel: string;
  data: {
    eventId?: number;
    locationId?: number;
    orgId: number;
  };
  receivedAt: admin.firestore.FieldValue | string | null;
  timestamp: string;
  version: string;
  actionedAt: admin.firestore.FieldValue | null;
  rerunAt?: admin.firestore.FieldValue;
  error?: any;
}

function createWebhookLog(webhookData: MapWebhook): WebhookLog {
  return {
    ...webhookData,
    receivedAt: FieldValue.serverTimestamp(),
    actionedAt: null as admin.firestore.FieldValue | null,
  };
}

/**
 * Admin callable function to get all location IDs from the F3 map
 */
export const adminGetAllLocationIds = functions.https.onCall(async (data) => {
  const startTime = Date.now();
  console.log(`[ADMIN] Get all location IDs callable request`);

  try {
    console.log(`[ADMIN] Fetching all events from F3 API`);
    
    const url = `${API_BASE_URL}/v1/event`;
    const response = await fetch(url, { headers: API_HEADERS });
    
    if (!response.ok) {
      throw new functions.https.HttpsError('internal', `HTTP ${response.status}: ${response.statusText}`);
    }
    
    const apiData: EventsResponse = await response.json();
    
    if (!apiData?.events || !Array.isArray(apiData.events)) {
      throw new functions.https.HttpsError('internal', 'Invalid response format from F3 API');
    }
    
    // Extract unique location IDs from events
    const uniqueLocationIds = new Set<number>();
    
    apiData.events.forEach((event: ApiEvent) => {
      if (event.locationId && typeof event.locationId === 'number') {
        uniqueLocationIds.add(event.locationId);
      }
    });
    
    const locationIds = Array.from(uniqueLocationIds).sort((a, b) => a - b);
    const duration = Date.now() - startTime;
    
    console.log(`[ADMIN] Found ${locationIds.length} unique location IDs in ${duration}ms`);
    
    return {
      message: 'Successfully retrieved location IDs',
      count: locationIds.length,
      locationIds,
      duration
    };
    
  } catch (error) {
    const duration = Date.now() - startTime;
    console.error(`[ADMIN] Error getting location IDs after ${duration}ms:`, error);
    if (error instanceof functions.https.HttpsError) {
      throw error;
    }
    throw new functions.https.HttpsError('internal', 'Failed to get location IDs');
  }
});

/**
 * Admin callable function to update a single location by locationId
 */
export const adminUpdateSingleLocation = functions.https.onCall(async (data) => {
  const startTime = Date.now();
  console.log(`[ADMIN] Update single location callable request`);

  try {
    const { locationId } = data;
    
    if (!locationId || typeof locationId !== 'number') {
      throw new functions.https.HttpsError('invalid-argument', 'locationId is required and must be a number');
    }

    console.log(`[ADMIN] Updating single location: ${locationId}`);
    
    const db = admin.firestore();
    await updateLocationBeatdowns(db, locationId);
    
    const duration = Date.now() - startTime;
    console.log(`[ADMIN] Successfully updated location ${locationId} in ${duration}ms`);
    
    return {
      message: 'Location updated successfully',
      locationId,
      duration
    };
    
  } catch (error) {
    const duration = Date.now() - startTime;
    console.error(`[ADMIN] Error updating single location after ${duration}ms:`, error);
    
    if (error instanceof functions.https.HttpsError) {
      throw error;
    }
    throw new functions.https.HttpsError('internal', error instanceof Error ? error.message : 'Failed to update location');
  }
});

/**
 * Admin callable function to re-run webhooks after a specific date
 */
export const adminRerunWebhooks = functions.https.onCall(async (data) => {
  const startTime = Date.now();
  console.log(`[ADMIN] Re-run webhooks callable request`);

  try {
    const { afterDate, dryRun = false } = data;
    
    if (!afterDate) {
      throw new functions.https.HttpsError('invalid-argument', 'afterDate is required (ISO string)');
    }

    const afterTimestamp = new Date(afterDate);
    console.log(`[ADMIN] Re-running webhooks after: ${afterTimestamp.toISOString()}, dryRun: ${dryRun}`);

    const db = admin.firestore();
    const webhookLogs = await db.collection('webhookLogs')
      .where('timestamp', '>=', afterTimestamp.toISOString())
      .where('channel', '==', 'prod')
      .orderBy('timestamp', 'desc')
      .get();

    console.log(`[ADMIN] Found ${webhookLogs.docs.length} webhook logs to process`);
    
    const results = [];
    let processed = 0;
    let errors = 0;

    for (const doc of webhookLogs.docs) {
      const webhookData = doc.data() as WebhookLog;
      
      // Skip if already actioned successfully (has actionedAt and no error)
      if (webhookData.actionedAt && !webhookData.error) {
        continue;
      }

      console.log(`[ADMIN] Processing webhook ${doc.id}: action=${webhookData.action}, locationId=${webhookData.data?.locationId}, eventId=${webhookData.data?.eventId}`);
      
      if (!dryRun) {
        try {
          const { locationId, eventId } = webhookData.data;
          
          if (webhookData.action === 'map.updated') {
            if (locationId) {
              await updateLocationBeatdowns(db, locationId);
            } else if (eventId) {
              await updateEventBeatdown(db, eventId);
            }
          } else if (webhookData.action === 'map.deleted') {
            if (locationId) {
              await deleteBeatdownsByLocation(db, locationId);
            } else if (eventId) {
              await deleteBeatdownsByEvent(db, eventId);
            }
          }
          
          // Update the webhook log to mark as actioned
          await doc.ref.update({
            actionedAt: FieldValue.serverTimestamp(),
            rerunAt: FieldValue.serverTimestamp(),
            error: FieldValue.delete()
          });
          
          processed++;
        } catch (error) {
          console.error(`[ADMIN] Error processing webhook ${doc.id}:`, error);
          errors++;
          
          // Update with error info
          await doc.ref.update({
            rerunAt: FieldValue.serverTimestamp(),
            error: {
              message: error instanceof Error ? error.message : String(error),
              rerunError: true
            }
          });
        }
      }
      
      results.push({
        id: doc.id,
        action: webhookData.action,
        locationId: webhookData.data?.locationId,
        eventId: webhookData.data?.eventId,
        timestamp: webhookData.timestamp,
        processed: !dryRun
      });
    }

    const duration = Date.now() - startTime;
    console.log(`[ADMIN] Completed webhook rerun in ${duration}ms: ${processed} processed, ${errors} errors`);
    
    return {
      message: `Webhook rerun ${dryRun ? 'simulation' : 'execution'} completed`,
      afterDate: afterTimestamp.toISOString(),
      totalFound: webhookLogs.docs.length,
      candidatesForRerun: results.length,
      processed,
      errors,
      duration,
      dryRun,
      results
    };
    
  } catch (error) {
    const duration = Date.now() - startTime;
    console.error(`[ADMIN] Error in webhook rerun after ${duration}ms:`, error);
    
    if (error instanceof functions.https.HttpsError) {
      throw error;
    }
    throw new functions.https.HttpsError('internal', error instanceof Error ? error.message : 'Failed to rerun webhooks');
  }
});

/**
 * Admin callable function to refresh specific locations
 */
export const adminRefreshSpecificLocations = functions.https.onCall(async (data) => {
  const startTime = Date.now();
  console.log(`[ADMIN] Refresh specific locations callable request`);

  try {
    const { locationIds, dryRun = false } = data;
    
    if (!locationIds || !Array.isArray(locationIds) || locationIds.length === 0) {
      throw new functions.https.HttpsError('invalid-argument', 'locationIds array is required and must not be empty');
    }

    const targetLocationIds: number[] = locationIds;
    console.log(`[ADMIN] Refreshing ${targetLocationIds.length} specific locations, dryRun: ${dryRun}`);
    
    if (dryRun) {
      return {
        message: 'Location refresh simulation completed',
        locationIds: targetLocationIds,
        count: targetLocationIds.length,
        dryRun: true
      };
    }

    const db = admin.firestore();
    const results = [];
    let processed = 0;
    let errors = 0;

    // Process locations in parallel batches to avoid overwhelming the API
    const BATCH_SIZE = 10;
    const batches = [];
    for (let i = 0; i < targetLocationIds.length; i += BATCH_SIZE) {
      batches.push(targetLocationIds.slice(i, i + BATCH_SIZE));
    }

    for (let batchIndex = 0; batchIndex < batches.length; batchIndex++) {
      const batch = batches[batchIndex];
      console.log(`[ADMIN] Processing batch ${batchIndex + 1}/${batches.length} with ${batch.length} locations`);
      
      const batchPromises = batch.map(async (locationId) => {
        try {
          console.log(`[ADMIN] Refreshing location ${locationId}`);
          await updateLocationBeatdowns(db, locationId);
          processed++;
          return { locationId, success: true };
        } catch (error) {
          console.error(`[ADMIN] Error refreshing location ${locationId}:`, error);
          errors++;
          return { 
            locationId, 
            success: false, 
            error: error instanceof Error ? error.message : String(error) 
          };
        }
      });

      const batchResults = await Promise.all(batchPromises);
      results.push(...batchResults);
      
      // Small delay between batches to be nice to the API
      if (batchIndex < batches.length - 1) {
        await new Promise(resolve => setTimeout(resolve, 1000));
      }
    }

    const duration = Date.now() - startTime;
    console.log(`[ADMIN] Completed location refresh in ${duration}ms: ${processed} processed, ${errors} errors`);
    
    return {
      message: 'Location refresh completed',
      totalLocations: targetLocationIds.length,
      processed,
      errors,
      duration,
      results
    };
    
  } catch (error) {
    const duration = Date.now() - startTime;
    console.error(`[ADMIN] Error in location refresh after ${duration}ms:`, error);
    
    if (error instanceof functions.https.HttpsError) {
      throw error;
    }
    throw new functions.https.HttpsError('internal', error instanceof Error ? error.message : 'Failed to refresh locations');
  }
});


export const mapWebhook = functions.https.onRequest(async (req: Request, res: Response) => {
  const webhookStartTime = Date.now();
  const requestId = Math.random().toString(36).substring(2, 11);
  console.log(`[WEBHOOK:${requestId}] Received ${req.method} request from ${req.ip || 'unknown'} at ${new Date().toISOString()}`);
  
  // Only allow POST requests
  if (req.method !== 'POST') {
    console.log(`[WEBHOOK:${requestId}] Rejected non-POST request: ${req.method}`);
    res.status(405).json({ error: 'Method not allowed' });
    return;
  }

  try {
    const webhookData = req.body as MapWebhook;
    console.log(`[WEBHOOK:${requestId}] Webhook data:`, JSON.stringify({
      action: webhookData.action,
      channel: webhookData.channel,
      locationId: webhookData.data?.locationId,
      eventId: webhookData.data?.eventId,
      orgId: webhookData.data?.orgId,
      timestamp: webhookData.timestamp,
      version: webhookData.version
    }, null, 2));
    
    const webhookLog = createWebhookLog(webhookData);
    let actionTaken = false;
    
    // Only process prod channel webhooks
    if (webhookData.channel === 'prod') {
      console.log(`[WEBHOOK:${requestId}] Processing prod channel webhook`);
      const db = admin.firestore();
      const { locationId, eventId } = webhookData.data;
      
      if (webhookData.action === 'map.updated') {
        console.log(`[WEBHOOK:${requestId}] Processing map.updated action`);
        
        if (locationId) {
          console.log(`[WEBHOOK:${requestId}] Updating location beatdowns: ${locationId}`);
          await updateLocationBeatdowns(db, locationId);
          actionTaken = true;
        } else if (eventId) {
          console.log(`[WEBHOOK:${requestId}] Updating single event: ${eventId}`);
          await updateEventBeatdown(db, eventId);
          actionTaken = true;
        } else {
          console.warn(`[WEBHOOK:${requestId}] map.updated action received but no locationId or eventId provided`);
        }
        
      } else if (webhookData.action === 'map.deleted') {
        console.log(`[WEBHOOK:${requestId}] Processing map.deleted action`);
        
        if (locationId) {
          console.log(`[WEBHOOK:${requestId}] Deleting location beatdowns: ${locationId}`);
          await deleteBeatdownsByLocation(db, locationId);
          actionTaken = true;
        } else if (eventId) {
          console.log(`[WEBHOOK:${requestId}] Deleting event beatdowns: ${eventId}`);
          await deleteBeatdownsByEvent(db, eventId);
          actionTaken = true;
        } else {
          console.warn(`[WEBHOOK:${requestId}] map.deleted action received but no locationId or eventId provided`);
        }
      } else {
        console.warn(`[WEBHOOK:${requestId}] Unknown action: ${webhookData.action}`);
      }
      
      if (actionTaken) {
        webhookLog.actionedAt = FieldValue.serverTimestamp();
        console.log(`[WEBHOOK:${requestId}] Action completed successfully`);
        
        // Regenerate JSON cache after successful update
        console.log(`[WEBHOOK:${requestId}] Triggering JSON cache regeneration`);
        try {
          await generateJsonCache();
          console.log(`[WEBHOOK:${requestId}] JSON cache regenerated successfully`);
        } catch (jsonError) {
          console.error(`[WEBHOOK:${requestId}] Error regenerating JSON cache:`, jsonError);
          // Don't fail the webhook if JSON generation fails
        }
      }
      
    } else {
      console.log(`[WEBHOOK:${requestId}] Ignoring non-prod channel: ${webhookData.channel}`);
    }

    // Store in Firestore
    console.log(`[WEBHOOK:${requestId}] Storing webhook log in Firestore`);
    const logRef = await admin.firestore()
      .collection('webhookLogs')
      .add(webhookLog);
    console.log(`[WEBHOOK:${requestId}] Webhook log stored with ID: ${logRef.id}`);

    const totalDuration = Date.now() - webhookStartTime;
    console.log(`[WEBHOOK:${requestId}] Webhook processed successfully in ${totalDuration}ms (action taken: ${actionTaken})`);
    
    res.status(200).json({ 
      message: 'Webhook received and processed successfully',
      requestId,
      duration: totalDuration,
      actionTaken,
      logId: logRef.id
    });
    
  } catch (error) {
    const totalDuration = Date.now() - webhookStartTime;
    console.error(`[WEBHOOK:${requestId}] Error processing webhook after ${totalDuration}ms:`, error);
    
    // Try to log the error webhook
    try {
      const errorLog = {
        ...req.body,
        receivedAt: FieldValue.serverTimestamp(),
        actionedAt: null,
        error: {
          message: error instanceof Error ? error.message : String(error),
          stack: error instanceof Error ? error.stack : undefined,
          duration: totalDuration
        }
      };
      await admin.firestore()
        .collection('webhookLogs')
        .add(errorLog);
      console.log(`[WEBHOOK:${requestId}] Error webhook logged to Firestore`);
    } catch (logError) {
      console.error(`[WEBHOOK:${requestId}] Failed to log error webhook:`, logError);
    }
    
    res.status(500).json({ 
      error: 'Internal server error',
      requestId,
      duration: totalDuration
    });
  }
});

/**
 * Fetch every row from a paginated F3 Nation list endpoint. The API caps
 * pageSize at 100 (it used to accept huge values and return everything in
 * one response), so walk pageIndex until totalCount rows are collected.
 */
async function fetchAllPages<T>(path: string, key: 'events' | 'locations'): Promise<T[]> {
  const pageSize = 100;
  const items: T[] = [];
  let totalCount = Infinity;
  for (let pageIndex = 0; items.length < totalCount; pageIndex++) {
    const response = await fetchWithRetry(`${API_BASE_URL}${path}?pageIndex=${pageIndex}&pageSize=${pageSize}`);
    const page = (response?.[key] ?? []) as T[];
    if (typeof response?.totalCount === 'number') {
      totalCount = response.totalCount;
    }
    items.push(...page);
    if (page.length < pageSize) break;
    if (pageIndex >= 2000) throw new Error(`Pagination runaway fetching ${path} (${items.length} rows)`);
  }
  return items;
}

/**
 * Fetch all active, public beatdowns directly from the F3 Nation API.
 * This is the source of truth for the JSON cache — Firestore is only
 * maintained for legacy clients during the migration window.
 */
async function fetchAllBeatdownsFromApi(): Promise<{
  beatdowns: Array<Beatdown & { id: string }>;
  locationMap: Map<number, ApiLocation>;
  // each series' AO (its org id), by event id: contact details hang off the AO
  aoByEvent: Map<number, number>;
}> {
  const events = await fetchAllPages<ApiEvent>('/v1/event', 'events');
  console.log(`[JSON] Fetched ${events.length} events from API`);

  const locations = await fetchAllPages<ApiLocation>('/v1/location', 'locations');
  const locationMap = new Map<number, ApiLocation>();
  for (const location of locations) {
    locationMap.set(location.id, location);
  }
  console.log(`[JSON] Fetched ${locationMap.size} locations from API`);

  const beatdowns: Array<Beatdown & { id: string }> = [];
  const aoByEvent = new Map<number, number>();
  let privateSkipped = 0;
  let missingLocation = 0;
  for (const event of events) {
    // Private events are tracked in Slack but must not appear in Near Me
    if (event.isPrivate) {
      privateSkipped++;
      continue;
    }
    const location = locationMap.get(event.locationId);
    if (!location) {
      missingLocation++;
      continue;
    }
    const beatdown = transformToBeatdown(location, event);
    beatdowns.push({ ...beatdown, id: generateBeatdownId(beatdown) });
    const aoId = event.parents?.[0]?.parentId;
    if (aoId) aoByEvent.set(event.id, aoId);
  }

  // Stable ordering keeps the file diffable between generations
  beatdowns.sort((a, b) => a.id.localeCompare(b.id));
  console.log(`[JSON] Built ${beatdowns.length} beatdowns from API (skipped ${privateSkipped} private, ${missingLocation} without location)`);
  return { beatdowns, locationMap, aoByEvent };
}

// ---------------------------------------------------------------------------
// Next-occurrence Q / HC enrichment
//
// The Nation API has no bulk endpoint for planned Qs or HCs:
//  - calendar-home-schedule returns ~2 weeks of instances per REGION,
//    including plannedQs (one call per region, ~590 regions)
//  - planned attendance (HCs) is only available per event INSTANCE
// So we sweep the regions for Qs, then fetch attendance only for imminent
// instances that have a Q assigned — in practice HCs without an assigned Q
// are vanishingly rare. That keeps the sweep to ~2200 rate-paced calls.
//
// The same schedules carry the one-time events (convergences, CSAUPs...):
// instances with no seriesId. Those are keyed by instance id, which is the
// eventId buildOneTimeBeatdowns gives them. There are few of them and PAX
// commit to them well ahead, so their HCs are fetched whatever the date, Q or no.
// The result is cached in Cloud Storage so webhook-triggered cache
// regenerations reuse it; only the hourly scheduled run refreshes it.
// ---------------------------------------------------------------------------

interface CalendarScheduleEvent {
  id: number;            // event instance id
  seriesId: number | null;
  startDate: string;     // YYYY-MM-DD, region-local
  startTime: string | null;
  plannedQs: string | string[] | null;
  seriesException?: string | null;
}

interface QHcInfo {
  // absent when the next occurrence has no Q yet but a later one does
  nextDate?: string;
  nextQ?: string;
  hcCount?: number;
  // who has the Q on dates after the next one, keyed by date
  upcomingQs?: Record<string, string>;
}

/** What a sweep finds: series by event id, one-time events by instance id */
interface QHcEnrichment {
  series: Record<string, QHcInfo>;
  instances: Record<string, QHcInfo>;
}

const QHC_CACHE_FILE = `${DATA_PREFIX}/qhc-cache.json`;
const QHC_CACHE_MAX_AGE_MS = 50 * 60 * 1000; // hourly job refreshes; anything younger is reused
const QHC_CONCURRENCY = 4;
// 4 workers x 500ms floor = max 8 req/s. From inside GCP (near-zero latency)
// 300ms slots produced a sustained ~13 req/s, which sat just above the F3
// API's limiter and 429'd through the whole sweep; 8 req/s runs clean.
const QHC_MIN_SLOT_MS = 500;
const QHC_HC_WINDOW_DAYS = 1; // HC counts only matter for today/tomorrow instances
// Qs past the next occurrence are kept this far out: as far as the app's
// schedules look, and a bound on how much all.json grows. They come out of
// the schedules the sweep already downloads, so they cost no extra API calls.
const QHC_UPCOMING_Q_DAYS = 14;
const QHC_MAX_ATTENDANCE_CALLS = 2000;
// The schedule endpoint returns 45 instances unless asked for more, which is
// under a week for a big region: its later Qs and one-time events were cut off.
// 200 covers the two weeks the app shows for the busiest regions (~11 a day).
const QHC_SCHEDULE_LIMIT = 200;

async function mapWithConcurrency<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      // each slot takes at least QHC_MIN_SLOT_MS so the sweep stays under the API's rate limit
      [results[i]] = await Promise.all([fn(items[i]), delay(QHC_MIN_SLOT_MS)]);
    }
  });
  await Promise.all(workers);
  return results;
}

/** The Q (and any co-Qs) signed up for a calendar instance, or '' if none yet. */
function plannedQNames(ev: CalendarScheduleEvent): string {
  return (Array.isArray(ev.plannedQs) ? ev.plannedQs.filter(Boolean).join(', ') : ev.plannedQs) || '';
}

/**
 * Sweep every region's calendar schedule and build a map of
 * eventId (series) -> next occurrence's date, planned Q, and HC count.
 */
async function buildQHcEnrichment(): Promise<QHcEnrichment> {
  const startTime = Date.now();
  const regionsResponse = await fetchWithRetry(`${API_BASE_URL}/v1/map/location/regions`);
  const regions: Array<{ id: number }> = regionsResponse.regions ?? [];
  console.log(`[QHC] Sweeping calendar schedules for ${regions.length} regions`);

  let regionFailures = 0;
  const regionEvents = await mapWithConcurrency(regions, QHC_CONCURRENCY, async (region) => {
    try {
      const res = await fetchWithRetry(
        `${API_BASE_URL}/v1/event-instance/calendar-home-schedule?regionOrgId=${region.id}&limit=${QHC_SCHEDULE_LIMIT}`);
      return (res.events ?? []) as CalendarScheduleEvent[];
    } catch (error) {
      regionFailures++;
      return [];
    }
  });

  // Keep only the soonest upcoming instance of each series — that's the
  // occurrence the app's cards represent next.
  const bySeries = new Map<number, CalendarScheduleEvent>();
  // ...and, for every occurrence in the next two weeks, who has the Q
  const qsBySeries = new Map<number, Record<string, string>>();
  const upcomingQEnd = new Date(Date.now() + QHC_UPCOMING_Q_DAYS * 24 * 60 * 60 * 1000)
    .toISOString().slice(0, 10);
  // One-time events, by instance id
  const standalone = new Map<number, CalendarScheduleEvent>();
  for (const ev of regionEvents.flat()) {
    if (!ev.startDate) continue;
    // A closed occurrence isn't the next workout; the one after it is
    if (ev.seriesException === 'closed') continue;
    if (!ev.seriesId) {
      standalone.set(ev.id, ev);
      continue;
    }
    const q = plannedQNames(ev);
    if (q && ev.startDate <= upcomingQEnd) {
      qsBySeries.set(ev.seriesId, { ...qsBySeries.get(ev.seriesId), [ev.startDate]: q });
    }
    const current = bySeries.get(ev.seriesId);
    const evKey = `${ev.startDate} ${ev.startTime ?? ''}`;
    if (!current || evKey < `${current.startDate} ${current.startTime ?? ''}`) {
      bySeries.set(ev.seriesId, ev);
    }
  }
  console.log(`[QHC] Found upcoming instances for ${bySeries.size} series (${regionFailures} region fetch failures)`);

  const enrichment: Record<string, QHcInfo> = {};
  const hcWindowEnd = new Date(Date.now() + QHC_HC_WINDOW_DAYS * 24 * 60 * 60 * 1000)
    .toISOString().slice(0, 10);
  // each attendance lookup, and where its count goes
  const hcCandidates: Array<{ instanceId: number; setHcCount: (count: number) => void }> = [];

  // One-time events first, so the cap below can never cut them
  const instances: Record<string, QHcInfo> = {};
  for (const [instanceId, ev] of standalone) {
    const nextQ = plannedQNames(ev);
    if (nextQ) instances[instanceId] = { nextDate: ev.startDate, nextQ };
    // however far out: a convergence collects HCs for weeks
    hcCandidates.push({
      instanceId,
      setHcCount: count => {
        instances[instanceId] = { nextDate: ev.startDate, ...instances[instanceId], hcCount: count };
      },
    });
  }
  const standaloneLookups = hcCandidates.length;

  for (const [seriesId, ev] of bySeries) {
    const nextQ = plannedQNames(ev);
    if (!nextQ) continue;
    const info: QHcInfo = { nextDate: ev.startDate, nextQ };
    enrichment[seriesId] = info;
    if (ev.startDate <= hcWindowEnd) {
      hcCandidates.push({ instanceId: ev.id, setHcCount: count => { info.hcCount = count; } });
    }
  }

  const capped = hcCandidates.slice(0, QHC_MAX_ATTENDANCE_CALLS);
  if (capped.length < hcCandidates.length) {
    console.warn(`[QHC] Attendance lookups capped at ${QHC_MAX_ATTENDANCE_CALLS} of ${hcCandidates.length} candidates`);
  }
  console.log(`[QHC] Fetching attendance for ${capped.length} instances (${standaloneLookups} one-time events, the rest imminent with a Q)`);
  let hcInstances = 0;
  await mapWithConcurrency(capped, QHC_CONCURRENCY, async (candidate) => {
    try {
      const res = await fetchWithRetry(`${API_BASE_URL}/v1/attendance/event-instance/${candidate.instanceId}`);
      const records: Array<{ isPlanned: boolean; userId?: number }> = res.attendance ?? [];
      // Everyone committed, the Q and co-Qs included: it is what regions
      // see in Slack, and how the Boise count works. One per person.
      const planned = records.filter(r => r.isPlanned);
      const hcCount = new Set(planned.map((r, i) => r.userId ?? `row-${i}`)).size;
      if (hcCount > 0) {
        candidate.setHcCount(hcCount);
        hcInstances++;
      }
    } catch (error) {
      // best effort — a missing HC badge is not worth failing the sweep
    }
  });

  // Qs on later dates. The next occurrence's Q already rides on nextQ, so
  // it isn't repeated here.
  let laterQs = 0;
  for (const [seriesId, qs] of qsBySeries) {
    const info = enrichment[seriesId] ?? {};
    if (info.nextDate) delete qs[info.nextDate];
    if (Object.keys(qs).length === 0) continue;
    info.upcomingQs = qs;
    enrichment[seriesId] = info;
    laterQs += Object.keys(qs).length;
  }
  console.log(`[QHC] ${laterQs} Qs signed up for dates past the next occurrence`);

  console.log(`[QHC] Sweep complete in ${Date.now() - startTime}ms: ${Object.keys(enrichment).length} series with a Q, ${Object.keys(instances).length} one-time events with a Q or HCs, ${hcInstances} instances with HCs`);
  return { series: enrichment, instances };
}

/**
 * Return the Q/HC enrichment map, using the Cloud Storage cache when fresh.
 * With refresh=false this never calls the F3 API: it serves the cache at any
 * age (the hourly job keeps it ~fresh) or returns empty if none exists yet.
 */
async function getQHcEnrichment(refresh: boolean): Promise<QHcEnrichment> {
  const file = storage.bucket(BUCKET_NAME).file(QHC_CACHE_FILE);
  try {
    const [contents] = await file.download();
    // instances is absent in caches written before one-time events were swept
    const cached = JSON.parse(contents.toString()) as { generatedAt: string } & Partial<QHcEnrichment>;
    const series = cached.series ?? {};
    const ageMs = Date.now() - new Date(cached.generatedAt).getTime();
    if (!refresh || ageMs < QHC_CACHE_MAX_AGE_MS) {
      console.log(`[QHC] Using cached enrichment (${Math.round(ageMs / 60000)}min old, ${Object.keys(series).length} series)`);
      return { series, instances: cached.instances ?? {} };
    }
  } catch (error) {
    if (!refresh) {
      console.log(`[QHC] No enrichment cache yet; skipping Q/HC badges until the next scheduled sweep`);
      return { series: {}, instances: {} };
    }
  }

  const enrichment = await buildQHcEnrichment();
  await file.save(JSON.stringify({ generatedAt: new Date().toISOString(), ...enrichment }), {
    contentType: 'application/json',
    gzip: true,
  });
  return enrichment;
}

// ---------------------------------------------------------------------------
// Per-date instance exceptions and one-time events
//
// Regions can close a single occurrence of a series or move it to another
// time without touching the series itself. upcoming-instances returns the
// next 30 days of those exceptions in a single call, so every cache
// regeneration fetches it fresh. `closed` and `different-time` are surfaced
// as the API flags them; `miscellaneous` has no visible change.
//
// Each instance also carries its own location. When that isn't where the
// series normally meets (a pre-blast moved that morning somewhere else), the
// date is flagged `different-place` with the address and coordinates for the
// day. The API has no flag for this, so it is worked out by comparison.
//
// The feed has no reason for a closure: `description` is the workout's own
// blurb where it is set at all, so there is nothing to publish for "why".
//
// The same feed carries the one-time events (convergences, CSAUPs, 2nd F
// gatherings...) that aren't part of any series: instances with no seriesId.
// /v1/event only lists series, so this is the only place they come from.
// ---------------------------------------------------------------------------

interface InstanceException {
  status: 'closed' | 'different-time' | 'different-place';
  timeString?: string; // the overridden time, different-time only
  // Where it meets on this date, when that isn't the usual spot
  // (different-place, or a different-time that also moved)
  address?: string;
  lat?: number;
  long?: number;
}

/** Further apart than this, and under another address, counts as a move */
const MOVED_MIN_MILES = 0.25;
const normalizeAddress = (address: string | null | undefined): string =>
  (address ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/**
 * Where an instance meets, if that isn't where its series does. Both the
 * address and the coordinates have to differ: the same address is often
 * pinned twice a little apart, and that isn't a move.
 */
function movedPlace(
  inst: UpcomingInstance,
  series: Beatdown | undefined,
): { address: string; lat: number; long: number } | null {
  if (!series || typeof inst.lat !== 'number' || typeof inst.lon !== 'number') return null;
  const address = (inst.fullAddress ?? '').trim();
  const usual = normalizeAddress(series.address);
  if (!address || !usual || normalizeAddress(address) === usual) return null;
  if (milesBetween(inst.lat, inst.lon, series.lat, series.long) < MOVED_MIN_MILES) return null;
  return { address, lat: inst.lat, long: inst.lon };
}

interface UpcomingInstance {
  id: number;            // event instance id
  seriesId: number | null;
  locationId: number | null;
  startDate: string;     // YYYY-MM-DD, region-local
  startTime: string | null;
  endTime: string | null;
  seriesException: string | null;
  name: string | null;
  aoName: string | null;
  lat: number | null;
  lon: number | null;
  fullAddress: string | null;
  eventTypes?: Array<{ id: number; name: string }> | null;
}

/** The next 30 days of instances that differ from the weekly pattern */
async function fetchUpcomingInstances(): Promise<UpcomingInstance[]> {
  const instances = await fetchWithRetry(`${API_BASE_URL}/v1/map/location/upcoming-instances`);
  if (!Array.isArray(instances)) {
    throw new Error('upcoming-instances did not return a list');
  }
  return instances;
}

/**
 * Build a map of eventId (series) -> date -> exception from the API.
 */
export function buildInstanceExceptions(
  instances: UpcomingInstance[],
  seriesById: Map<number, Beatdown> = new Map(),
): Map<number, Record<string, InstanceException>> {
  const bySeries = new Map<number, Record<string, InstanceException>>();
  for (const inst of instances) {
    if (!inst.seriesId || !inst.startDate) continue;
    const moved = movedPlace(inst, seriesById.get(inst.seriesId));
    let exception: InstanceException;
    if (inst.seriesException === 'closed') {
      exception = { status: 'closed' };
    } else if (inst.seriesException === 'different-time' && inst.startTime) {
      exception = {
        status: 'different-time',
        timeString: `${formatTime(inst.startTime)} - ${formatTime(inst.endTime)}`,
        ...(moved ?? {}),
      };
    } else if (moved) {
      exception = { status: 'different-place', ...moved };
    } else {
      continue;
    }
    const dates = bySeries.get(inst.seriesId) ?? {};
    dates[inst.startDate] = exception;
    bySeries.set(inst.seriesId, dates);
  }
  return bySeries;
}

const ONE_TIME_REGION_MAX_MILES = 30;

/**
 * Turn the feed's one-time events (no seriesId) into beatdowns pinned to
 * their date. Events without coordinates are dropped: there is nowhere to
 * put them in a list ordered by distance (the Nation map can't place them
 * either). `recurring` supplies a region for events at a location the
 * location list doesn't know.
 */
export function buildOneTimeBeatdowns(
  instances: UpcomingInstance[],
  locationMap: Map<number, ApiLocation>,
  recurring: Beatdown[],
): Array<Beatdown & { id: string }> {
  const oneTime: Array<Beatdown & { id: string }> = [];
  const seen = new Set<number>();
  for (const inst of instances) {
    if (inst.seriesId || seen.has(inst.id)) continue;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(inst.startDate ?? '')) continue;
    if (typeof inst.lat !== 'number' || typeof inst.lon !== 'number') continue;
    seen.add(inst.id);

    const location = inst.locationId ? locationMap.get(inst.locationId) : undefined;
    let region = location?.regionName || '';
    if (!region) {
      // borrow the region of the closest regular workout
      let closest = ONE_TIME_REGION_MAX_MILES;
      for (const bd of recurring) {
        const miles = milesBetween(inst.lat, inst.lon, bd.lat, bd.long);
        if (miles < closest) {
          closest = miles;
          region = bd.region;
        }
      }
    }

    const name = (inst.name || inst.aoName || 'F3 event').trim();
    const start = formatTime(inst.startTime);
    const end = formatTime(inst.endTime);
    const address = (inst.fullAddress || '').trim() || (location ?
      [location.addressStreet, location.addressStreet2, location.addressCity, location.addressState, location.addressZip]
        .filter(Boolean).join(', ') : '');
    // the feed has no description; say where it is when the name doesn't
    const ao = (inst.aoName || '').trim();
    const notes = ao && ao.toLowerCase() !== name.toLowerCase() ? `At ${ao}` : '';

    const beatdown: Beatdown = {
      dayOfWeek: '',
      date: inst.startDate,
      timeString: start ? (end ? `${start} - ${end}` : start) : 'Time TBD',
      type: inst.eventTypes?.[0]?.name || 'Unknown',
      region: region || ao || 'Unknown Region',
      website: '',
      notes,
      name,
      address: address || 'Map location',
      lat: inst.lat,
      long: inst.lon,
      locationId: inst.locationId ?? 0,
      // an instance id, not a series id: nothing keyed by series applies
      eventId: inst.id,
    };
    if (inst.seriesException === 'closed') {
      beatdown.exceptions = { [inst.startDate]: { status: 'closed' } };
    }
    const slug = `${beatdown.region}_${name}_${inst.startDate}`
      .toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
    oneTime.push({ ...beatdown, id: `${slug}-event-${inst.id}` });
  }
  return oneTime.sort((a, b) => a.id.localeCompare(b.id));
}

// ---------------------------------------------------------------------------
// Boise-area Q and HC enrichment
//
// The Boise regions (City of Trees, High Desert, Settlers, Canyon — and any
// future Treasure Valley splits) run their own Slack-based stack instead of
// the F3 Nation calendar, so the Nation sweep above never finds Qs or HCs
// for them. Their scraper exposes the Slack Q line-up per AO and date, and a
// per-date preblast reaction summary where an "hc" reaction is a hard
// commit. The data is overlaid onto beatdowns within BOISE_RADIUS_MILES of
// downtown Boise, so new nearby regions are picked up automatically.
//
// HCs and Q swaps happen in Slack right up until launch, so a dedicated
// 10-minute schedule (scheduledBoiseQHcSync) fetches today's and tomorrow's
// data (three small requests), caches it in Cloud Storage, and republishes
// all.json with the fresh overlay. The main hourly sync never calls the
// scraper — it applies the latest cached data, so an outage or slow response
// at the scraper can only ever delay Boise badges, never the main publish.
// ---------------------------------------------------------------------------

const BOISE_HC_URL = 'https://f3-scraper-rs.fly.dev/reactions_log/pre-blast-data';
// The Boise Q line-up (who is Q'ing each AO on each date) lives in Slack too
const BOISE_Q_URL = 'https://f3-scraper-rs.fly.dev/q_line_up/list';
const BOISE_CENTER = { lat: 43.615, long: -116.2023 };
const BOISE_RADIUS_MILES = 100;
const BOISE_TIMEZONE = 'America/Boise';
const BOISE_HC_FETCH_TIMEOUT_MS = 15000;
const BOISE_SUMMARY_RULE = '--------------------';

// Preblast headings that must never be matched against map names. Canyon's
// "Liberty Park" AO is not on the Nation map, and fuzzy matching would pin
// its HCs onto Settlers' distinct "OTB Liberty Park" AO.
const BOISE_UNMATCHABLE_HEADINGS = new Set(['liberty park']);

function milesBetween(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const toRad = (deg: number) => deg * (Math.PI / 180);
  const R = 3958.8; // Earth's radius in miles
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/** Boise-local calendar date (YYYY-MM-DD) and lowercase weekday, offset days from now. */
function boiseDay(offsetDays: number): { dateISO: string; dayOfWeek: string } {
  const d = new Date(Date.now() + offsetDays * 24 * 60 * 60 * 1000);
  return {
    dateISO: d.toLocaleDateString('en-CA', { timeZone: BOISE_TIMEZONE }),
    dayOfWeek: d.toLocaleDateString('en-US', { timeZone: BOISE_TIMEZONE, weekday: 'long' }).toLowerCase(),
  };
}

/**
 * Parses the scraper's plain-text preblast reaction summary into
 * AO heading -> count of PAX still holding an "hc" reaction.
 *
 * Format: an AO heading is a line directly followed by the dashed rule;
 * "Name:" lines introduce a PAX; an "hc:" line marks their HC and a
 * "Removed hc" line within the same PAX block retracts it.
 */
function parseBoiseHcCounts(summary: string): Map<string, Set<string>> {
  const hcs = new Map<string, Set<string>>();
  const lines = summary.split('\n').map(line => line.trim());

  let ao: string | undefined;
  let pax: string | undefined;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line || line === BOISE_SUMMARY_RULE || line === 'Reactions log:') continue;

    const isHeading = lines[i + 1] === BOISE_SUMMARY_RULE && !line.endsWith(':') &&
      !line.startsWith('first added') && !line.startsWith('Removed');
    if (isHeading) {
      ao = line.toLowerCase();
      pax = undefined;
      if (!hcs.has(ao)) hcs.set(ao, new Set());
      continue;
    }

    if (line === 'hc:') {
      if (ao && pax) hcs.get(ao)!.add(pax);
      continue;
    }
    if (line.startsWith('Removed hc')) {
      if (ao && pax) hcs.get(ao)!.delete(pax);
      continue;
    }
    if (line === 'sc:' || line.startsWith('Removed ') || line.startsWith('first added')) {
      continue;
    }
    if (line.endsWith(':')) {
      pax = line.slice(0, -1).trim().toLowerCase();
    }
  }

  return hcs;
}

function normalizeBoiseAoName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9\s]/g, '').replace(/\s+/g, ' ').trim();
}

/** Tokens for fuzzy AO matching; "the" carries no signal ("Gem" vs "The Gem"). */
function boiseAoTokens(name: string): string[] {
  return normalizeBoiseAoName(name).split(' ').filter(t => t && t !== 'the');
}

/**
 * Match a scraper AO heading to beatdowns by name. The headings are Slack
 * channel names while the map uses fuller location names ("Cynthia Mann" vs
 * "OTB Cynthia Mann Elementary", "Ruckership Canyon" vs "Canyon Ruckership"),
 * so after an exact normalized match we fall back to sorted-token equality,
 * then to a heading-tokens-subset match — but only when it is unambiguous
 * across the candidate names.
 */
function matchBoiseBeatdowns(heading: string, beatdowns: Beatdown[]): Beatdown[] {
  const normalized = normalizeBoiseAoName(heading);
  if (BOISE_UNMATCHABLE_HEADINGS.has(normalized)) return [];

  const exact = beatdowns.filter(bd => normalizeBoiseAoName(bd.name) === normalized);
  if (exact.length > 0) return exact;

  const tokenKey = boiseAoTokens(heading).sort().join(' ');
  if (!tokenKey) return [];
  const tokenEqual = beatdowns.filter(bd => boiseAoTokens(bd.name).sort().join(' ') === tokenKey);
  if (tokenEqual.length > 0) return tokenEqual;

  const headingTokens = boiseAoTokens(heading);
  const subset = beatdowns.filter(bd => {
    const nameTokens = new Set(boiseAoTokens(bd.name));
    return headingTokens.every(t => nameTokens.has(t));
  });
  // Only trust a subset match when every candidate is the same AO
  const names = new Set(subset.map(bd => normalizeBoiseAoName(bd.name)));
  return names.size === 1 ? subset : [];
}

interface BoiseQLineupEntry {
  ao: string;
  date: string;      // YYYY-MM-DD
  closed: boolean;
  text: string | null;
  qs: string[] | null;
}

/** The scraper's PAX names are lowercase ("pete dean"); show them as "Pete Dean". */
function boiseDisplayName(name: string): string {
  return name.trim().split(/\s+/)
    .map(word => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

/**
 * The Q line-up keys AOs by Slack channel name ("old-glory",
 * "otb-cynthia-mann", "1st-f") while the preblast summary and the map use
 * spoken names. Turn the channel name into the spoken form so it goes
 * through the same matcher as the preblast headings.
 */
function boiseLineupAoName(channel: string): string {
  return channel.replace(/-/g, ' ').replace(/^otb\s+/i, '').trim();
}

/** Who has the Q at each Boise AO between two dates, inclusive. */
async function fetchBoiseQLineup(startISO: string, endISO: string): Promise<BoiseQLineupEntry[]> {
  const res = await fetch(`${BOISE_Q_URL}?start=${startISO}&end=${endISO}`, {
    signal: AbortSignal.timeout(BOISE_HC_FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${res.statusText}`);
  const entries = await res.json();
  return Array.isArray(entries) ? entries : [];
}

/** One Boise-local day of scraper data, in a shape that serializes to the cache file. */
interface BoiseQHcDay {
  dateISO: string;
  dayOfWeek: string;
  hcsByHeading: Record<string, string[]>;  // preblast AO heading -> PAX holding an HC
  qsByAo: Record<string, string[]>;        // spoken AO name -> who has the Q
}

/** One Boise-local day of the Q line-up: who has signed up to lead, by AO. */
interface BoiseLineupDay {
  dateISO: string;
  dayOfWeek: string;
  qsByAo: Record<string, string[]>;        // spoken AO name -> who has the Q
}

/** Everything the scraper knows that the app shows, as cached between syncs. */
interface BoiseQHcData {
  /** today and tomorrow: Qs and HCs */
  days: BoiseQHcDay[];
  /** the next BOISE_LINEUP_DAYS days: Qs only (absent in caches from before it existed) */
  lineup?: BoiseLineupDay[];
}

/** How far ahead to publish who has the Q; matches the app's two-week schedule */
const BOISE_LINEUP_DAYS = 14;

const BOISE_QHC_CACHE_FILE = `${DATA_PREFIX}/boise-qhc-cache.json`;
// The 10-minute schedule keeps the cache fresh; if it has been down long
// enough for the data to be this old, publish without Boise badges rather
// than with counts nobody has been able to change.
const BOISE_QHC_CACHE_MAX_AGE_MS = 3 * 60 * 60 * 1000;

/**
 * Fetch today's and tomorrow's HC reactions, and the Q line-up for the next
 * two weeks, from the Boise scraper. Throws if any source fails — callers
 * keep the previous data rather than publishing a partial picture (e.g. HCs
 * without their Q).
 */
async function fetchBoiseQHcDays(): Promise<BoiseQHcData> {
  const days = [boiseDay(0), boiseDay(1)];
  const lineupDays = Array.from({ length: BOISE_LINEUP_DAYS }, (_, i) => boiseDay(i));
  const [summaries, lineup] = await Promise.all([
    Promise.all(days.map(async ({ dateISO }) => {
      const res = await fetch(`${BOISE_HC_URL}?date=${dateISO}`, {
        signal: AbortSignal.timeout(BOISE_HC_FETCH_TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${res.statusText}`);
      return res.text();
    })),
    fetchBoiseQLineup(lineupDays[0].dateISO, lineupDays[lineupDays.length - 1].dateISO),
  ]);

  const qsOn = (dateISO: string): Record<string, string[]> => {
    const qsByAo: Record<string, string[]> = {};
    for (const entry of lineup) {
      if (entry.date !== dateISO || entry.closed || !entry.qs?.length) continue;
      const names = entry.qs.filter(Boolean);
      if (names.length > 0) qsByAo[boiseLineupAoName(entry.ao)] = names;
    }
    return qsByAo;
  };

  const hcDays = days.map(({ dateISO, dayOfWeek }, i) => {
    const hcsByHeading: Record<string, string[]> = {};
    for (const [heading, pax] of parseBoiseHcCounts(summaries[i])) {
      if (pax.size > 0) hcsByHeading[heading] = [...pax];
    }

    return { dateISO, dayOfWeek, hcsByHeading, qsByAo: qsOn(dateISO) };
  });

  return {
    days: hcDays,
    lineup: lineupDays
      .map(({ dateISO, dayOfWeek }) => ({ dateISO, dayOfWeek, qsByAo: qsOn(dateISO) }))
      .filter(day => Object.keys(day.qsByAo).length > 0),
  };
}

/** Beatdowns close enough to Boise to live on its Slack stack. */
function boiseAreaBeatdowns(beatdowns: Beatdown[]): Beatdown[] {
  return beatdowns.filter(bd =>
    typeof bd.lat === 'number' && typeof bd.long === 'number' &&
    milesBetween(bd.lat, bd.long, BOISE_CENTER.lat, BOISE_CENTER.long) <= BOISE_RADIUS_MILES);
}

/**
 * Record who has the Q on each upcoming date at Boise-area beatdowns, so
 * the app can show a Q beside dates past the next one. Pure matching — no
 * network.
 */
function applyBoiseQLineup(beatdowns: Beatdown[], lineup: BoiseLineupDay[]): number {
  const boiseBds = boiseAreaBeatdowns(beatdowns);
  let slots = 0;
  for (const { dateISO, dayOfWeek, qsByAo } of lineup) {
    // a one-time event only meets on its own date
    const dayBds = boiseBds.filter(bd =>
      bd.date ? bd.date === dateISO : bd.dayOfWeek?.toLowerCase() === dayOfWeek);
    for (const [ao, names] of Object.entries(qsByAo)) {
      for (const bd of matchBoiseBeatdowns(ao, dayBds)) {
        bd.upcomingQs = { ...bd.upcomingQs, [dateISO]: names.map(boiseDisplayName).join(', ') };
        slots++;
      }
    }
  }
  console.log(`[BoiseHC] Recorded ${slots} upcoming Q slots across ${lineup.length} days`);
  return slots;
}

/** Overlay everything in the Boise cache: imminent Qs and HCs, then the line-up. */
function applyBoiseQHcData(beatdowns: Beatdown[], data: BoiseQHcData): void {
  applyBoiseQHcDays(beatdowns, data.days);
  applyBoiseQLineup(beatdowns, data.lineup ?? []);
}

/**
 * Overlay the Slack Q and the committed count onto Boise-area beatdowns
 * whose next occurrence is today or tomorrow (the only window either
 * matters for). The Q counts as committed whether or not they also HC'd,
 * the same way the F3 Boise app counts them. Pure matching — no network.
 */
function applyBoiseQHcDays(beatdowns: Beatdown[], days: BoiseQHcDay[]): number {
  const boiseBds = boiseAreaBeatdowns(beatdowns);
  if (boiseBds.length === 0) return 0;

  let enriched = 0;
  for (const { dateISO, dayOfWeek, hcsByHeading, qsByAo } of days) {
    const dayBds = boiseBds.filter(bd => bd.dayOfWeek?.toLowerCase() === dayOfWeek);
    // everyone committed to each beatdown that day: HCs, plus the Q
    const committed = new Map<Beatdown, Set<string>>();
    const add = (bd: Beatdown, names: Iterable<string>) => {
      const set = committed.get(bd) ?? new Set<string>();
      // One entry per person: a Q who also HC'd must not count twice, even
      // if the line-up and the preblast spell them apart ("Big Sky", "bigsky")
      for (const name of names) set.add(name.toLowerCase().replace(/[^a-z0-9]/g, ''));
      committed.set(bd, set);
    };

    for (const [heading, pax] of Object.entries(hcsByHeading)) {
      for (const bd of matchBoiseBeatdowns(heading, dayBds)) add(bd, pax);
    }

    const qs = new Map<Beatdown, string>();
    for (const [ao, names] of Object.entries(qsByAo)) {
      for (const bd of matchBoiseBeatdowns(ao, dayBds)) {
        qs.set(bd, names.map(boiseDisplayName).join(', '));
        add(bd, names);
      }
    }

    for (const [bd, names] of committed) {
      // Don't fight a Nation-calendar enrichment that points at another date
      if (bd.nextDate && bd.nextDate !== dateISO) continue;
      bd.nextDate = dateISO;
      names.delete('');
      bd.hcCount = names.size;
      const q = qs.get(bd);
      if (q) bd.nextQ = q;
      enriched++;
    }
  }
  console.log(`[BoiseHC] Enriched ${enriched} of ${boiseBds.length} Boise-area beatdowns with Qs and HC counts`);
  return enriched;
}

/**
 * Overlay the cached Boise data onto freshly built beatdowns. Used by the
 * main sync so it never waits on the Boise scraper; the 10-minute schedule
 * is what keeps the cache fresh.
 */
async function applyBoiseQHcFromCache(beatdowns: Beatdown[]): Promise<void> {
  const file = storage.bucket(BUCKET_NAME).file(BOISE_QHC_CACHE_FILE);
  let cached: BoiseQHcData & { generatedAt: string };
  try {
    const [contents] = await file.download();
    cached = JSON.parse(contents.toString());
  } catch (error) {
    console.log(`[BoiseHC] No Boise Q/HC cache yet; skipping Boise badges until the next scheduled refresh`);
    return;
  }
  const ageMs = Date.now() - new Date(cached.generatedAt).getTime();
  if (!(ageMs < BOISE_QHC_CACHE_MAX_AGE_MS)) {
    console.warn(`[BoiseHC] Boise Q/HC cache is ${Math.round(ageMs / 60000)}min old; skipping Boise badges`);
    return;
  }
  applyBoiseQHcData(beatdowns, cached);
}

/**
 * Refresh the Boise Q/HC cache from the scraper and republish all.json with
 * the fresh overlay, without rebuilding the beatdowns from the Nation API.
 * Runs on its own frequent schedule so Slack HCs and Q swaps show up within
 * minutes instead of waiting on the hourly sync.
 */
async function refreshBoiseQHc(): Promise<void> {
  const data = await fetchBoiseQHcDays();
  const bucket = storage.bucket(BUCKET_NAME);
  await bucket.file(BOISE_QHC_CACHE_FILE).save(
    JSON.stringify({ generatedAt: new Date().toISOString(), ...data }),
    { contentType: 'application/json', gzip: true });

  const allFile = bucket.file(`${DATA_PREFIX}/all.json`);
  let contents: Buffer;
  let generation: string | number | undefined;
  let prevMetadata: Record<string, string> = {};
  try {
    const [meta] = await allFile.getMetadata();
    generation = meta.generation;
    prevMetadata = (meta.metadata as Record<string, string>) ?? {};
    [contents] = await allFile.download();
  } catch (error) {
    console.log(`[BoiseHC] No all.json to overlay yet; cache saved for the next sync`);
    return;
  }

  const beatdowns: Beatdown[] = JSON.parse(contents.toString());
  const before = JSON.stringify(beatdowns);
  // Rebuild the overlay from scratch so retracted HCs and Q swaps disappear.
  // Every region within the radius lives on the Boise stack, not the Nation
  // calendar, so there is no Nation enrichment here to preserve.
  for (const bd of boiseAreaBeatdowns(beatdowns)) {
    delete bd.nextDate;
    delete bd.nextQ;
    delete bd.hcCount;
    delete bd.upcomingQs;
  }
  applyBoiseQHcData(beatdowns, data);

  const allJson = JSON.stringify(beatdowns);
  if (allJson === before) {
    console.log(`[BoiseHC] all.json already up to date; nothing to republish`);
    return;
  }

  try {
    await allFile.save(allJson, {
      contentType: 'application/json',
      gzip: true,
      // Refuse to clobber a publish that landed while we were working; the
      // next tick (or the sync itself, via the cache) carries the fresh data
      preconditionOpts: { ifGenerationMatch: Number(generation) },
      metadata: {
        cacheControl: 'public, max-age=300, stale-while-revalidate=3600',
        metadata: { ...prevMetadata, boiseRefreshedAt: new Date().toISOString() },
      },
    });
  } catch (error: any) {
    if (error?.code === 412) {
      console.log(`[BoiseHC] all.json changed underneath us; skipping republish this tick`);
      return;
    }
    throw error;
  }
  await allFile.makePublic();
  console.log(`[BoiseHC] Republished all.json with fresh Boise Q/HC data`);
}

// ---------------------------------------------------------------------------
// Contact details (regions.json, and each workout's phone and email)
//
// How to reach each region: its website, social accounts, email and phone
// number, from the Nation's org list. Published as its own small file so
// pages that want it fetch it from the CDN.
//
// An AO can list a phone and an email of its own, which go on its workouts
// in all.json. One in ten does, so those are kept in a small file beside the
// others (ao-contacts.json, by AO org id) for the cache builds in between.
//
// Both are refreshed at most once a day: they change rarely, and the org
// list is some sixty pages of API calls.
// ---------------------------------------------------------------------------

interface ApiOrg {
  id: number;
  name: string;
  orgType: string;
  isActive: boolean;
  logoUrl: string | null;
  website: string | null;
  email?: string | null;
  phone?: string | null;
  twitter: string | null;
  facebook: string | null;
  instagram: string | null;
}

interface RegionContact {
  website?: string;
  email?: string;
  phone?: string;
  twitter?: string;
  facebook?: string;
  instagram?: string;
  logo?: string;
}

const ORG_CONTACTS_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** A link as a region typed it: a full URL, or just a handle ("@F3Gettysburg") */
export function contactUrl(value: string | null | undefined, handleBase?: string): string | undefined {
  const text = (value ?? '').trim();
  if (!text) return undefined;
  if (/^https?:\/\/\S+$/i.test(text)) return text;
  if (/^[\w.-]+\.[a-z]{2,}(\/\S*)?$/i.test(text) && !handleBase) return `https://${text}`;
  const handle = text.replace(/^@/, '');
  return handleBase && /^[\w.-]+$/.test(handle) ? `${handleBase}${handle}` : undefined;
}

const DIGIT_WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'];

/**
 * A phone number as a region typed it ("703.973.8942", "+1 (573) 702-9026",
 * even "843/ 345 /883 seven"), as one that can be dialed: "703-973-8942" for
 * a US number, "+" and the digits for one from elsewhere. Nothing for
 * anything that isn't a whole number, since half a number is worse than none.
 */
export function contactPhone(value: string | null | undefined): string | undefined {
  let text = (value ?? '').trim().toLowerCase();
  if (!text) return undefined;
  // an extension can't be dialed from a link; keep the number before it
  text = text.replace(/\s*(?:ext\.?|x)\s*\d+\s*$/, '');
  DIGIT_WORDS.forEach((word, digit) => {
    text = text.replace(new RegExp(`\\b${word}\\b`, 'g'), String(digit));
  });
  // anything else spelled out means it isn't just a number
  if (/[a-z]/.test(text)) return undefined;
  const international = text.startsWith('+');
  let digits = text.replace(/\D/g, '');
  if (digits.length === 11 && digits.startsWith('1')) digits = digits.slice(1);
  if (digits.length === 10 && /^[2-9]\d\d[2-9]/.test(digits)) {
    return `${digits.slice(0, 3)}-${digits.slice(3, 6)}-${digits.slice(6)}`;
  }
  return international && digits.length >= 8 && digits.length <= 15 ? `+${digits}` : undefined;
}

/**
 * An email address as a region typed it, when it is one address and nothing
 * more: it becomes a mailto: link, where a "?" or a second address would
 * mean something.
 */
export function contactEmail(value: string | null | undefined): string | undefined {
  const text = (value ?? '').trim().replace(/^mailto:/i, '');
  return /^[\w.+-]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(text) ? text : undefined;
}

export function buildRegionContacts(orgs: ApiOrg[]): Record<string, RegionContact> {
  const regions: Record<string, RegionContact> = {};
  for (const org of orgs) {
    if (org.orgType !== 'region' || !org.isActive || !org.name) continue;
    const contact: RegionContact = {
      website: contactUrl(org.website),
      email: contactEmail(org.email),
      phone: contactPhone(org.phone),
      twitter: contactUrl(org.twitter, 'https://x.com/'),
      facebook: contactUrl(org.facebook, 'https://www.facebook.com/'),
      instagram: contactUrl(org.instagram, 'https://www.instagram.com/'),
      logo: contactUrl(org.logoUrl),
    };
    // JSON.stringify drops the undefined ones; skip regions with nothing at all
    if (Object.values(contact).some(Boolean)) regions[org.name] = contact;
  }
  return regions;
}

interface AoContact {
  phone?: string;
  email?: string;
}

/** The AOs that list a phone or an email of their own, by org id */
export function buildAoContacts(orgs: ApiOrg[]): Record<string, AoContact> {
  const contacts: Record<string, AoContact> = {};
  for (const org of orgs) {
    if (org.orgType !== 'ao' || !org.isActive) continue;
    const contact: AoContact = { phone: contactPhone(org.phone), email: contactEmail(org.email) };
    if (contact.phone || contact.email) contacts[org.id] = contact;
  }
  return contacts;
}

async function fetchActiveOrgs(orgType: 'region' | 'ao'): Promise<ApiOrg[]> {
  const orgs: ApiOrg[] = [];
  for (let pageIndex = 0; pageIndex < 500; pageIndex++) {
    const response = await fetchWithRetry(
      `${API_BASE_URL}/v1/org?orgTypes=${orgType}&statuses=active&pageIndex=${pageIndex}&pageSize=100`);
    const page = (response?.orgs ?? []) as ApiOrg[];
    orgs.push(...page);
    if (page.length < 100) break;
  }
  return orgs;
}

/**
 * Refresh regions.json and the AOs' contacts from the org list, unless they
 * were refreshed in the last day. Returns the AOs' contacts, by org id.
 */
async function publishOrgContacts(): Promise<Record<string, AoContact>> {
  const bucket = storage.bucket(BUCKET_NAME);
  // written last, so its stamp says when both were last refreshed
  const aoFile = bucket.file(`${DATA_PREFIX}/ao-contacts.json`);
  try {
    const [meta] = await aoFile.getMetadata();
    const generatedAt = Date.parse(String((meta?.metadata as any)?.generatedAt ?? ''));
    if (Date.now() - generatedAt < ORG_CONTACTS_MAX_AGE_MS) {
      const [contents] = await aoFile.download();
      return JSON.parse(contents.toString('utf8'));
    }
  } catch {
    // not published yet
  }

  const orgs = await fetchActiveOrgs('region');
  const regions = buildRegionContacts(orgs);
  const count = Object.keys(regions).length;
  if (count === 0) throw new Error('org list had no region with contact details');

  const regionsFile = bucket.file(`${DATA_PREFIX}/regions.json`);
  await regionsFile.save(JSON.stringify(regions), {
    contentType: 'application/json',
    gzip: true,
    metadata: {
      cacheControl: 'public, max-age=3600, stale-while-revalidate=86400',
      metadata: { regionCount: String(count), generatedAt: new Date().toISOString() },
    },
  });
  await regionsFile.makePublic();
  console.log(`[Contacts] Published contact details for ${count} of ${orgs.length} regions`);

  const aos = await fetchActiveOrgs('ao');
  const aoContacts = buildAoContacts(aos);
  await aoFile.save(JSON.stringify(aoContacts), {
    contentType: 'application/json',
    metadata: { metadata: { generatedAt: new Date().toISOString() } },
  });
  console.log(`[Contacts] ${Object.keys(aoContacts).length} of ${aos.length} AOs list a phone or an email`);
  return aoContacts;
}

/**
 * Generate JSON cache file from the F3 Nation API and upload to Cloud Storage
 * Creates: /data/all.json - all active beatdowns (minified, stored gzipped)
 */
async function generateJsonCache(options: { refreshQHc?: boolean } = {}): Promise<void> {
  const startTime = Date.now();
  console.log(`[JSON] Starting JSON cache generation`);

  try {
    const { beatdowns, locationMap, aoByEvent } = await fetchAllBeatdownsFromApi();

    // one-time events are built further down; their Qs and HCs wait here
    let oneTimeQHc: Record<string, QHcInfo> = {};
    try {
      const qhc = await getQHcEnrichment(options.refreshQHc === true);
      oneTimeQHc = qhc.instances;
      let enriched = 0;
      for (const bd of beatdowns) {
        const info = qhc.series[bd.eventId];
        if (info) {
          Object.assign(bd, info);
          enriched++;
        }
      }
      console.log(`[QHC] Enriched ${enriched} beatdowns with next Q / HC info`);
    } catch (qhcError) {
      console.error(`[QHC] Enrichment failed; publishing without Q/HC badges:`, qhcError);
    }

    let oneTime: Array<Beatdown & { id: string }> = [];
    try {
      const instances = await fetchUpcomingInstances();
      const exceptions = buildInstanceExceptions(instances, new Map(beatdowns.map(bd => [bd.eventId, bd])));
      let flagged = 0;
      for (const bd of beatdowns) {
        const dates = exceptions.get(bd.eventId);
        if (dates) {
          bd.exceptions = dates;
          flagged++;
        }
      }
      console.log(`[Exceptions] Flagged ${flagged} beatdowns with closed / different-time / different-place dates`);
      oneTime = buildOneTimeBeatdowns(instances, locationMap, beatdowns);
      let oneTimeEnriched = 0;
      for (const bd of oneTime) {
        // a one-time event's eventId is its instance id
        const info = oneTimeQHc[bd.eventId];
        if (info) {
          Object.assign(bd, info);
          oneTimeEnriched++;
        }
      }
      console.log(`[OneTime] Found ${oneTime.length} one-time events in the next 30 days, ${oneTimeEnriched} with a Q or HCs`);
    } catch (exceptionsError) {
      console.error(`[Exceptions] Fetch failed; publishing without closed / time-change flags or one-time events:`, exceptionsError);
    }

    try {
      // The Boise regions keep Qs and HCs in their own stack, invisible to
      // the Nation calendar sweep — overlay them from the cache the
      // 10-minute Boise schedule maintains (never calls their scraper here)
      await applyBoiseQHcFromCache(beatdowns);
    } catch (boiseError) {
      console.error(`[BoiseHC] Enrichment failed; publishing without Boise Q/HC badges:`, boiseError);
    }

    try {
      const aoContacts = await publishOrgContacts();
      let withContact = 0;
      for (const bd of beatdowns) {
        const contact = aoContacts[aoByEvent.get(bd.eventId) ?? ''];
        if (!contact) continue;
        if (contact.phone) bd.phone = contact.phone;
        if (contact.email) bd.email = contact.email;
        withContact++;
      }
      console.log(`[Contacts] ${withContact} beatdowns carry their AO's phone or email`);
    } catch (contactsError) {
      console.error(`[Contacts] Could not refresh contact details; the previous regions.json stays up:`, contactsError);
    }

    // appended last: the enrichments above are all keyed by series id, and
    // a one-time event's eventId is an instance id
    beatdowns.push(...oneTime);


    const bucket = storage.bucket(BUCKET_NAME);
    const allFile = bucket.file(`${DATA_PREFIX}/all.json`);

    // Safety check: if the API returned drastically fewer beatdowns than the
    // previous generation (outage, rate limit, partial response), keep the
    // existing file rather than publishing a gutted dataset.
    try {
      const [meta] = await allFile.getMetadata();
      const prevCount = Number((meta?.metadata as any)?.beatdownCount);
      if (prevCount > 100 && beatdowns.length < prevCount * 0.5) {
        throw new Error(`SAFETY CHECK: new count ${beatdowns.length} < 50% of previous ${prevCount}; aborting cache write`);
      }
    } catch (metaError: any) {
      if (String(metaError?.message).startsWith('SAFETY CHECK')) {
        throw metaError;
      }
      // No previous file/metadata — first generation, nothing to compare
      console.log(`[JSON] No previous cache metadata to compare; continuing`);
    }

    const allJson = JSON.stringify(beatdowns);
    await allFile.save(allJson, {
      contentType: 'application/json',
      gzip: true, // stored and served compressed (~10x smaller on the wire)
      metadata: {
        // Short TTL so edits show up fast; stale-while-revalidate lets
        // browsers render the cached copy instantly while refreshing behind
        // the scenes. Revalidations are 304s — near-zero cost.
        cacheControl: 'public, max-age=300, stale-while-revalidate=3600',
        metadata: {
          beatdownCount: String(beatdowns.length),
          generatedAt: new Date().toISOString(),
        },
      },
    });
    await allFile.makePublic();
    console.log(`[JSON] Uploaded all.json (${beatdowns.length} beatdowns, ${allJson.length} bytes raw)`);

    const duration = Date.now() - startTime;
    console.log(`[JSON] Successfully generated JSON cache in ${duration}ms`);

  } catch (error) {
    const duration = Date.now() - startTime;
    console.error(`[JSON] Error generating JSON cache after ${duration}ms:`, error);
    throw error;
  }
}

/**
 * Callable function to manually regenerate JSON cache
 */
export const adminRegenerateJsonCache = functions
  .runWith({ timeoutSeconds: 540 })
  .https.onCall(async (data) => {
  const startTime = Date.now();
  console.log(`[ADMIN] Regenerate JSON cache callable request`);

  try {
    // Pass {refreshQHc: true} to force a fresh Q/HC calendar sweep
    await generateJsonCache({ refreshQHc: data?.refreshQHc === true });

    const duration = Date.now() - startTime;
    console.log(`[ADMIN] Successfully regenerated JSON cache in ${duration}ms`);
    
    return {
      message: 'JSON cache regenerated successfully',
      duration
    };
    
  } catch (error) {
    const duration = Date.now() - startTime;
    console.error(`[ADMIN] Error regenerating JSON cache after ${duration}ms:`, error);
    
    if (error instanceof functions.https.HttpsError) {
      throw error;
    }
    throw new functions.https.HttpsError('internal', error instanceof Error ? error.message : 'Failed to regenerate JSON cache');
  }
});

/**
 * Helper function to delay execution
 */
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Helper function to make API calls with retry logic for rate limits
 */
async function fetchWithRetry(url: string, retryCount: number = 0, maxRetries: number = 3): Promise<any> {
  try {
    const response = await fetch(url, {
      headers: API_HEADERS
    });
    
    if (!response.ok) {
      if (response.status === 429) {
        // Rate limit - wait and retry
        const waitTime = 10000; // 10 seconds default
        if (retryCount < maxRetries) {
          console.log(`⏳ Rate limit exceeded. Waiting ${waitTime / 1000}s before retry ${retryCount + 1}/${maxRetries}...`);
          await delay(waitTime);
          return fetchWithRetry(url, retryCount + 1, maxRetries);
        } else {
          throw new Error(`Rate limit exceeded after ${maxRetries} retries`);
        }
      }
      throw new Error(`HTTP ${response.status}: ${response.statusText}`);
    }
    
    return await response.json();
  } catch (error) {
    if (retryCount < maxRetries && error instanceof Error && error.message.includes('Rate limit')) {
      const waitTime = 10000;
      await delay(waitTime);
      return fetchWithRetry(url, retryCount + 1, maxRetries);
    }
    throw error;
  }
}

/**
 * Helper function to normalize values for comparison
 */
function normalizeValue(val: any): any {
  if (val === null || val === undefined) return '';
  if (typeof val === 'number') {
    // For integers (locationId, eventId), compare as integers
    if (Number.isInteger(val)) {
      return val;
    }
    // For floats (lat, long), round to 5 decimal places (~1.1 meters precision)
    return Math.round(val * 100000) / 100000;
  }
  // Convert to string and trim for string comparison
  return String(val).trim();
}

/**
 * Helper function to check if two coordinates are effectively the same
 */
function coordinatesAreEqual(lat1: number, long1: number, lat2: number, long2: number): boolean {
  const normalizedLat1 = normalizeValue(lat1);
  const normalizedLong1 = normalizeValue(long1);
  const normalizedLat2 = normalizeValue(lat2);
  const normalizedLong2 = normalizeValue(long2);
  
  // If normalized values match, they're equal
  if (normalizedLat1 === normalizedLat2 && normalizedLong1 === normalizedLong2) {
    return true;
  }
  
  // Calculate distance in meters (Haversine formula approximation for small distances)
  const latDiff = Math.abs(lat1 - lat2) * 111000;
  const longDiff = Math.abs(long1 - long2) * 111000 * Math.cos((lat1 + lat2) / 2 * Math.PI / 180);
  const distance = Math.sqrt(latDiff * latDiff + longDiff * longDiff);
  
  // Consider coordinates equal if within 10 meters
  return distance < 10;
}

/**
 * Helper function to compare beatdowns and check if they're different
 */
function beatdownsAreEqual(bd1: Beatdown, bd2: Beatdown): boolean {
  return (
    normalizeValue(bd1.dayOfWeek) === normalizeValue(bd2.dayOfWeek) &&
    normalizeValue(bd1.timeString) === normalizeValue(bd2.timeString) &&
    normalizeValue(bd1.type) === normalizeValue(bd2.type) &&
    normalizeValue(bd1.region) === normalizeValue(bd2.region) &&
    normalizeValue(bd1.website) === normalizeValue(bd2.website) &&
    normalizeValue(bd1.notes) === normalizeValue(bd2.notes) &&
    normalizeValue(bd1.name) === normalizeValue(bd2.name) &&
    normalizeValue(bd1.address) === normalizeValue(bd2.address) &&
    coordinatesAreEqual(bd1.lat, bd1.long, bd2.lat, bd2.long)
  );
}

/**
 * Full sync function that replicates the sync-beatdowns.ts script
 * Fetches all events and locations from API, compares with Firestore,
 * and only writes changes. Also cleans up deleted beatdowns.
 */
interface SyncResult {
  newBeatdowns: number;
  updatedBeatdowns: number;
  undeletedBeatdowns: number;
  skippedUnchanged: number;
  deletedBeatdowns: number;
  dryRun: boolean;
  durationMs: number;
}

// Exported so scripts/run-sync.js can call it directly against prod
export async function syncAllBeatdowns(db: admin.firestore.Firestore, options?: { dryRun?: boolean }): Promise<SyncResult> {
  const dryRun = options?.dryRun ?? false;
  const startTime = Date.now();
  console.log(`[SYNC] Starting full beatdown sync${dryRun ? ' (DRY RUN — no writes)' : ''}`);
  
  try {
    // Fetch all existing beatdowns
    console.log(`[SYNC] Fetching existing beatdowns from Firestore...`);
    const existingBeatdownsSnapshot = await db.collection('beatdowns').get();
    const existingBeatdowns = new Map<string, Beatdown>();
    existingBeatdownsSnapshot.forEach((doc) => {
      existingBeatdowns.set(doc.id, doc.data() as Beatdown);
    });
    console.log(`[SYNC] Found ${existingBeatdowns.size} existing beatdowns in Firestore`);

    // Fetch all events from API
    console.log(`[SYNC] Fetching events from API...`);
    const events = await fetchAllPages<ApiEvent>('/v1/event', 'events');
    console.log(`[SYNC] Found ${events.length} events in API`);

    // Fetch all locations from API
    console.log(`[SYNC] Fetching locations from API...`);
    const locations = await fetchAllPages<ApiLocation>('/v1/location', 'locations');
    const locationMap = new Map<number, ApiLocation>();
    for (const location of locations) {
      locationMap.set(location.id, location);
    }
    console.log(`[SYNC] Fetched ${locationMap.size} locations from API`);

    // Transform events to beatdowns, skipping private events.
    // Private events are tracked in Slack but must not appear in Near Me or Maps.
    console.log(`[SYNC] Transforming events to beatdowns...`);
    const beatdowns: Beatdown[] = [];
    let privateSkipped = 0;
    for (const event of events) {
      if (event.isPrivate) {
        privateSkipped++;
        continue;
      }
      const location = locationMap.get(event.locationId);
      if (location) {
        beatdowns.push(transformToBeatdown(location, event));
      } else {
        console.warn(`[SYNC] Location ${event.locationId} not found for event ${event.id}`);
      }
    }
    console.log(`[SYNC] Transformed ${beatdowns.length} beatdowns (skipped ${privateSkipped} private events)`);

    // Compare beatdowns and find changes
    console.log(`[SYNC] Comparing beatdowns with existing data...`);
    const beatdownsToWrite: Beatdown[] = [];
    let newBeatdowns = 0;
    let updatedBeatdowns = 0;
    let undeletedBeatdowns = 0;
    let skippedUnchanged = 0;
    const processedIds = new Set<string>();

    for (const beatdown of beatdowns) {
      const docId = generateBeatdownId(beatdown);
      processedIds.add(docId);
      
      const existingBeatdown = existingBeatdowns.get(docId);
      
      if (!existingBeatdown) {
        // New beatdown
        beatdownsToWrite.push(beatdown);
        newBeatdowns++;
      } else if (existingBeatdown.deleted) {
        // Previously soft-deleted but reappeared in API - undelete it
        beatdownsToWrite.push(beatdown);
        undeletedBeatdowns++;
      } else if (!beatdownsAreEqual(existingBeatdown, beatdown)) {
        // Changed beatdown
        beatdownsToWrite.push(beatdown);
        updatedBeatdowns++;
      } else if (!existingBeatdown.lastUpdated) {
        // Unchanged but missing lastUpdated - add it
        beatdownsToWrite.push(beatdown);
        updatedBeatdowns++;
      } else {
        // Unchanged - skip
        skippedUnchanged++;
      }
    }

    console.log(`[SYNC] Found ${beatdownsToWrite.length} beatdowns to write (${newBeatdowns} new, ${updatedBeatdowns} updated, ${undeletedBeatdowns} undeleted, ${skippedUnchanged} unchanged)`);

    // Write beatdowns in batches
    if (beatdownsToWrite.length > 0) {
      if (dryRun) {
        console.log(`[SYNC] DRY RUN: Would write ${beatdownsToWrite.length} beatdowns (${newBeatdowns} new, ${updatedBeatdowns} updated, ${undeletedBeatdowns} undeleted)`);
      } else {
        const beatdownBatches = chunkArray(beatdownsToWrite, BATCH_SIZE);
        
        for (const [batchIndex, beatdownBatch] of beatdownBatches.entries()) {
          console.log(`[SYNC] Writing batch ${batchIndex + 1}/${beatdownBatches.length} (${beatdownBatch.length} beatdowns)`);
          
          const batch = db.batch();
          for (const beatdown of beatdownBatch) {
            const docId = generateBeatdownId(beatdown);
            const docRef = db.collection('beatdowns').doc(docId);
            batch.set(docRef, {
              ...beatdown,
              deleted: false,
              deletedAt: FieldValue.delete(),
              lastUpdated: FieldValue.serverTimestamp()
            }, { merge: true });
          }
          await batch.commit();
        }
      }
    } else {
      console.log(`[SYNC] No beatdowns need to be written - all are up to date`);
    }

    // Cleanup: Soft delete beatdowns that no longer exist in API
    // Skip beatdowns already marked as deleted to avoid wasteful writes
    console.log(`[SYNC] Cleaning up deleted beatdowns...`);
    const docsToDelete = Array.from(existingBeatdowns.entries())
      .filter(([id, bd]) => !processedIds.has(id) && !bd.deleted)
      .map(([id]) => id);
    
    // Safety check: if we'd delete more than 50% of active beatdowns, the API
    // likely returned incomplete data (outage, rate limit, pagination issue).
    // Abort the deletion step to prevent mass false-deletions.
    const activeExistingCount = Array.from(existingBeatdowns.values()).filter(b => !b.deleted).length;
    const deletionRatio = activeExistingCount > 0 ? docsToDelete.length / activeExistingCount : 0;

    let deletedCount = 0;
    if (docsToDelete.length > 0 && deletionRatio > 0.5 && activeExistingCount > 100) {
      console.error(`[SYNC] SAFETY CHECK: Would delete ${docsToDelete.length} of ${activeExistingCount} active beatdowns (${(deletionRatio * 100).toFixed(1)}% > 50%). Skipping deletion step — the API may have returned incomplete data.`);
    } else if (docsToDelete.length > 0) {
      deletedCount = docsToDelete.length;
      if (dryRun) {
        console.log(`[SYNC] DRY RUN: Would soft delete ${docsToDelete.length} beatdowns`);
      } else {
        console.log(`[SYNC] Found ${docsToDelete.length} beatdowns to soft delete`);
        const deleteBatches = chunkArray(docsToDelete, BATCH_SIZE);
        
        for (const [deleteBatchIndex, deleteBatch] of deleteBatches.entries()) {
          console.log(`[SYNC] Soft deleting batch ${deleteBatchIndex + 1}/${deleteBatches.length} (${deleteBatch.length} documents)`);
          const batch = db.batch();
          deleteBatch.forEach(docId => {
            const docRef = db.collection('beatdowns').doc(docId);
            batch.update(docRef, {
              deleted: true,
              deletedAt: FieldValue.serverTimestamp(),
              lastUpdated: FieldValue.serverTimestamp()
            });
          });
          await batch.commit();
        }
        console.log(`[SYNC] Successfully soft deleted ${docsToDelete.length} beatdowns`);
      }
    } else {
      console.log(`[SYNC] No beatdowns to delete - all existing beatdowns are still valid`);
    }

    const duration = Date.now() - startTime;
    console.log(`[SYNC] ${dryRun ? 'DRY RUN completed' : 'Sync completed successfully'} in ${duration}ms`);
    console.log(`[SYNC] Summary: ${newBeatdowns} new, ${updatedBeatdowns} updated, ${undeletedBeatdowns} undeleted, ${skippedUnchanged} unchanged, ${deletedCount} deleted`);

    return {
      newBeatdowns,
      updatedBeatdowns,
      undeletedBeatdowns,
      skippedUnchanged,
      deletedBeatdowns: deletedCount,
      dryRun,
      durationMs: duration
    };

  } catch (error) {
    const duration = Date.now() - startTime;
    console.error(`[SYNC] Error during sync after ${duration}ms:`, error);
    throw error;
  }
}

/**
 * Scheduled function to sync all beatdowns hourly (equivalent to running npm run sync)
 */
export const scheduledSyncAllBeatdowns = functions
  .runWith({ timeoutSeconds: 540 }) // Q/HC sweep is ~2000 rate-paced API calls (~4 min)
  .pubsub
  .schedule('every 1 hours')
  .timeZone('UTC')
  .onRun(async (context) => {
    console.log(`[SCHEDULED] Starting scheduled beatdown sync`);
    const db = admin.firestore();
    await syncAllBeatdowns(db);
    console.log(`[SCHEDULED] Completed scheduled beatdown sync`);

    // Also regenerate JSON cache after sync; this is the run that refreshes
    // the Q/HC enrichment cache for the hour
    console.log(`[SCHEDULED] Regenerating JSON cache after sync`);
    await generateJsonCache({ refreshQHc: true });
    console.log(`[SCHEDULED] Completed JSON cache regeneration`);
  });

/**
 * Scheduled function to refresh Boise Q/HC data every 10 minutes. Separate
 * from the hourly sync so Slack HCs and Q swaps show up within minutes, and
 * so a slow or down Boise scraper can never hold up the main publish.
 */
export const scheduledBoiseQHcSync = functions
  .runWith({ timeoutSeconds: 120 })
  .pubsub
  .schedule('every 10 minutes')
  .timeZone('UTC')
  .onRun(async () => {
    try {
      await refreshBoiseQHc();
    } catch (error) {
      // Keep the previous cache and published data; the next tick retries
      console.warn(`[BoiseHC] Scheduled refresh failed; keeping previous data:`, error);
    }
  });

/**
 * Callable function to manually trigger full sync
 */
export const adminSyncAllBeatdowns = functions
  .runWith({ timeoutSeconds: 540 }) // the full sync outlasts the 60s default
  .https.onCall(async (data) => {
  const dryRun = data?.dryRun === true;
  const startTime = Date.now();
  console.log(`[ADMIN] Sync all beatdowns callable request${dryRun ? ' (DRY RUN)' : ''}`);
  
  try {
    const db = admin.firestore();
    const result = await syncAllBeatdowns(db, { dryRun });
    
    // Skip JSON cache regeneration on dry run
    if (!dryRun) {
      await generateJsonCache();
    }
    
    const duration = Date.now() - startTime;
    console.log(`[ADMIN] Successfully completed ${dryRun ? 'dry run' : 'sync and JSON cache regeneration'} in ${duration}ms`);
    
    return {
      message: dryRun ? 'Dry run completed — no changes written' : 'Sync completed successfully',
      duration,
      ...result
    };
    
  } catch (error) {
    const duration = Date.now() - startTime;
    console.error(`[ADMIN] Error during sync after ${duration}ms:`, error);
    
    if (error instanceof functions.https.HttpsError) {
      throw error;
    }
    throw new functions.https.HttpsError('internal', error instanceof Error ? error.message : 'Failed to sync beatdowns');
  }
});

/**
 * Local-only HTTP triggers for invoking scheduled functions during development.
 * These endpoints only exist when running in the Firebase Emulator.
 * Trigger via: curl http://localhost:5001/f3-workout/us-central1/localTriggerSync
 */
if (process.env.FUNCTIONS_EMULATOR === 'true') {
  exports.localTriggerSync = functions.https.onRequest(async (req: Request, res: Response) => {
    const dryRun = req.query.dryRun === 'true';
    console.log(`[LOCAL] Triggering syncAllBeatdowns${dryRun ? ' (DRY RUN)' : ''}`);
    try {
      const db = admin.firestore();
      const result = await syncAllBeatdowns(db, { dryRun });
      // JSON cache writes to Cloud Storage which is not emulated locally - best-effort only
      if (!dryRun) {
        try {
          await generateJsonCache();
        } catch (cacheError) {
          console.warn(`[LOCAL] JSON cache generation failed (expected without Storage emulator):`, cacheError);
        }
      }
      res.status(200).json({ message: dryRun ? 'Dry run completed' : 'Sync completed', ...result });
    } catch (error) {
      console.error(`[LOCAL] Error:`, error);
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  exports.localTriggerJsonCache = functions.https.onRequest(async (req: Request, res: Response) => {
    console.log(`[LOCAL] Triggering generateJsonCache`);
    try {
      // ?refreshQHc=1 forces a fresh Q/HC calendar sweep
      await generateJsonCache({ refreshQHc: req.query.refreshQHc === '1' });
      res.status(200).json({ message: 'JSON cache generation completed' });
    } catch (error) {
      console.error(`[LOCAL] Error:`, error);
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });
}

// ============================================================================
// Trip reminders (web push)
//
// The app saves a user's downrange trips on the device. When they turn on
// reminders, it writes the browser's push subscription, the trips and the
// device timezone straight into pushSubscriptions/{sha256(endpoint)} — the
// Firestore rules validate the shape and pin the id to the endpoint, and
// nothing in the collection is listable. Every 15 minutes the scheduler
// looks for devices where it's 8pm local time and tomorrow falls inside a
// trip, and pushes the closest workouts for tomorrow. Stamping a doc with
// testRequestedAt fires a trigger that sends a sample right away and writes
// back how it went. Payloads are shaped for the Angular service worker,
// which shows the notification and opens /trips on tap.
// ============================================================================

const PUSH_COLLECTION = 'pushSubscriptions';
/** Local hour the reminder goes out (the evening before a trip day) */
const REMINDER_HOUR = 20;
/** How many workouts a reminder lists */
const REMINDER_MAX_WORKOUTS = 3;
const REMINDER_MAX_TRIPS = 20;
const REMINDER_MAX_TRIP_DAYS = 60;
const REMINDER_DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

interface ReminderTrip {
  id: string;
  name: string;
  lat: number;
  long: number;
  startDate: string; // YYYY-MM-DD, local to the device
  endDate: string;
  radiusMiles: number;
}

interface PushSubscriptionDoc {
  subscription: { endpoint: string; keys: { p256dh: string; auth: string } };
  timezone: string;
  trips: ReminderTrip[];
  updatedAt?: admin.firestore.FieldValue | admin.firestore.Timestamp;
  /** The trip day the last reminder covered, so a day is only sent once */
  lastReminderFor?: string;
  lastReminderAt?: admin.firestore.FieldValue | admin.firestore.Timestamp;
  /** Client stamp (ms since epoch) asking for a sample push */
  testRequestedAt?: number;
  testResult?: { requestedAt: number; ok: boolean; message: string };
}

interface ReminderWorkout {
  id: string;
  name: string;
  timeString: string;
  miles: number;
}

function vapidConfigured(): boolean {
  return !!(process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY);
}

function configureWebPush(): void {
  if (!vapidConfigured()) {
    throw new Error('Push notifications are not configured on the server (VAPID keys missing)');
  }
  webpush.setVapidDetails(
    process.env.VAPID_SUBJECT || 'mailto:taylor.matt777@gmail.com',
    process.env.VAPID_PUBLIC_KEY!,
    process.env.VAPID_PRIVATE_KEY!,
  );
}

function isISODate(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && !isNaN(Date.parse(value));
}

/** The rules already validate writes; this guards the scheduler against anything older or odd */
function parseSubscriptionDoc(input: any): PushSubscriptionDoc | null {
  const endpoint = input?.subscription?.endpoint;
  const p256dh = input?.subscription?.keys?.p256dh;
  const auth = input?.subscription?.keys?.auth;
  if (typeof endpoint !== 'string' || !/^https:\/\/.{10,2000}$/.test(endpoint) ||
      typeof p256dh !== 'string' || p256dh.length > 200 ||
      typeof auth !== 'string' || auth.length > 100) {
    return null;
  }
  return {
    subscription: { endpoint, keys: { p256dh, auth } },
    timezone: validateTimezone(input?.timezone),
    trips: validateTrips(input?.trips),
    lastReminderFor: typeof input?.lastReminderFor === 'string' ? input.lastReminderFor : undefined,
    testRequestedAt: typeof input?.testRequestedAt === 'number' ? input.testRequestedAt : undefined,
    testResult: input?.testResult,
  };
}

function validateTimezone(input: unknown): string {
  if (typeof input === 'string' && input.length <= 64) {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: input });
      return input;
    } catch {
      // fall through
    }
  }
  return 'UTC';
}

function validateTrips(input: unknown): ReminderTrip[] {
  if (!Array.isArray(input)) return [];
  const trips: ReminderTrip[] = [];
  for (const raw of input.slice(0, REMINDER_MAX_TRIPS)) {
    const t = raw ?? {};
    const lat = Number(t.lat);
    const long = Number(t.long);
    const radius = Number(t.radiusMiles);
    if (typeof t.id !== 'string' || !t.id || t.id.length > 64) continue;
    if (!isISODate(t.startDate) || !isISODate(t.endDate)) continue;
    if (!Number.isFinite(lat) || Math.abs(lat) > 90 || !Number.isFinite(long) || Math.abs(long) > 180) continue;
    const [startDate, endDate] = t.startDate <= t.endDate ? [t.startDate, t.endDate] : [t.endDate, t.startDate];
    trips.push({
      id: t.id,
      name: String(t.name ?? '').slice(0, 60) || 'your trip',
      lat,
      long,
      startDate,
      endDate: addDaysISO(startDate, Math.min(daysBetweenISO(startDate, endDate), REMINDER_MAX_TRIP_DAYS - 1)),
      radiusMiles: Number.isFinite(radius) ? Math.min(Math.max(radius, 1), 200) : 20,
    });
  }
  return trips.sort((a, b) => a.startDate.localeCompare(b.startDate));
}

/** YYYY-MM-DD plus n days, done in UTC so DST can't shift the date */
function addDaysISO(iso: string, days: number): string {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function daysBetweenISO(fromISO: string, toISO: string): number {
  return Math.round((Date.parse(`${toISO}T12:00:00Z`) - Date.parse(`${fromISO}T12:00:00Z`)) / 86400000);
}

function weekdayOfISO(iso: string): string {
  return REMINDER_DAYS[new Date(`${iso}T12:00:00Z`).getUTCDay()];
}

/** The wall-clock date and hour right now in a timezone */
function localNow(now: Date, timeZone: string): { dateISO: string; hour: number } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit',
  }).formatToParts(now);
  const get = (type: string) => parts.find(p => p.type === type)?.value ?? '00';
  return {
    dateISO: `${get('year')}-${get('month')}-${get('day')}`,
    hour: Number(get('hour')) % 24,
  };
}

/** all.json as published to the CDN (what the app renders from) */
async function loadPublishedBeatdowns(): Promise<Array<Beatdown & { id: string }>> {
  const [contents] = await storage.bucket(BUCKET_NAME).file(`${DATA_PREFIX}/all.json`).download();
  return JSON.parse(contents.toString('utf8'));
}

/** The closest open workouts to a trip's address on a given date */
function closestWorkouts(trip: ReminderTrip, dateISO: string, beatdowns: Array<Beatdown & { id: string }>): ReminderWorkout[] {
  const weekday = weekdayOfISO(dateISO);
  return beatdowns
    .filter(bd => (bd.date ? bd.date === dateISO : bd.dayOfWeek?.toLowerCase() === weekday) &&
      bd.exceptions?.[dateISO]?.status !== 'closed')
    .map(bd => ({
      id: bd.id,
      name: bd.name,
      timeString: bd.exceptions?.[dateISO]?.timeString || bd.timeString,
      miles: milesBetween(bd.lat, bd.long, trip.lat, trip.long),
      oneTime: !!bd.date,
    }))
    .filter(w => w.miles <= trip.radiusMiles)
    // one-time events lead, like the trip's day list in the app
    .sort((a, b) => Number(!a.oneTime) - Number(!b.oneTime) || a.miles - b.miles)
    .slice(0, REMINDER_MAX_WORKOUTS)
    .map(({ oneTime, ...workout }) => workout);
}

/** The first trip covering a date, trips being sorted by start */
function tripOn(trips: ReminderTrip[], dateISO: string): ReminderTrip | undefined {
  return trips.find(t => t.startDate <= dateISO && dateISO <= t.endDate);
}

/** The push payload the Angular service worker turns into a notification */
function reminderPayload(trip: ReminderTrip, dateISO: string, workouts: ReminderWorkout[], label: string): string {
  const startTime = (w: ReminderWorkout) => w.timeString.split(/\s*-\s*/)[0];
  const lines = workouts.map(w => `${startTime(w)} · ${w.name} · ${w.miles.toFixed(1)} mi`);
  return JSON.stringify({
    notification: {
      title: `${label} near ${trip.name}`,
      body: lines.join('\n'),
      icon: '/assets/icon/android-chrome-192x192.png',
      badge: '/assets/icon/favicon-32x32.png',
      tag: `trip-${trip.id}-${dateISO}`,
      data: {
        tripId: trip.id,
        dateISO,
        onActionClick: {
          default: { operation: 'navigateLastFocusedOrOpen', url: '/trips' },
        },
      },
    },
  });
}

/**
 * Deliver a payload; a 404/410 means the browser dropped the subscription
 * (app uninstalled, permission revoked), so the record goes too.
 */
async function sendPush(docRef: admin.firestore.DocumentReference, doc: PushSubscriptionDoc, payload: string): Promise<boolean> {
  try {
    await webpush.sendNotification(doc.subscription, payload, { TTL: 12 * 60 * 60, urgency: 'normal' });
    return true;
  } catch (error: any) {
    const status = Number(error?.statusCode);
    if (status === 404 || status === 410) {
      console.log(`[PUSH] Subscription ${docRef.id} is gone (${status}); removing`);
      await docRef.delete();
    } else {
      console.error(`[PUSH] Failed to send to ${docRef.id}:`, error?.body || error?.message || error);
    }
    return false;
  }
}

/**
 * A device asked for a sample push (the app stamped testRequestedAt): send
 * the next trip day's reminder, or a hello if no trip day has workouts, and
 * write back the outcome for the app to show. A Firestore trigger rather
 * than a callable so nothing here needs an invoker IAM policy.
 */
export const onPushSubscriptionTestRequested = functions.firestore
  .document(`${PUSH_COLLECTION}/{id}`)
  .onUpdate(async (change) => {
    const before = change.before.data() as PushSubscriptionDoc;
    const after = parseSubscriptionDoc(change.after.data());
    const requestedAt = after?.testRequestedAt;
    if (!after || !requestedAt || before.testRequestedAt === requestedAt) {
      return;
    }

    const reply = (ok: boolean, message: string) =>
      change.after.ref.set({ testResult: { requestedAt, ok, message } }, { merge: true });

    try {
      configureWebPush();
      // the next trip day from tomorrow on, else a generic hello
      const { dateISO: today } = localNow(new Date(), after.timezone);
      let payload: string | null = null;
      let message = 'Sent a hello — reminders are working';
      let beatdowns: Array<Beatdown & { id: string }> | null = null;
      for (let offset = 1; offset <= REMINDER_MAX_TRIP_DAYS && !payload; offset++) {
        const dateISO = addDaysISO(today, offset);
        const trip = tripOn(after.trips, dateISO);
        if (!trip) continue;
        beatdowns = beatdowns ?? await loadPublishedBeatdowns();
        const workouts = closestWorkouts(trip, dateISO, beatdowns);
        if (workouts.length === 0) continue;
        const label = offset === 1 ? 'Tomorrow' : new Date(`${dateISO}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric', timeZone: 'UTC' });
        payload = reminderPayload(trip, dateISO, workouts, label);
        message = offset === 1 ? 'Sent a preview of your reminder for tomorrow' : `Sent a preview of your ${label} reminder`;
      }
      if (!payload) {
        payload = JSON.stringify({
          notification: {
            title: 'F3 Near Me reminders are on',
            body: `We'll ping you at ${REMINDER_HOUR - 12}pm the night before each trip day.`,
            icon: '/assets/icon/android-chrome-192x192.png',
            tag: 'trip-reminder-test',
            data: { onActionClick: { default: { operation: 'navigateLastFocusedOrOpen', url: '/trips' } } },
          },
        });
      }

      const sent = await sendPush(change.after.ref, after, payload);
      if (sent) {
        await reply(true, message);
      } else if ((await change.after.ref.get()).exists) {
        await reply(false, 'The push service rejected the message; try turning reminders off and on again');
      }
    } catch (error) {
      console.error(`[PUSH] Test push failed for ${change.after.id}:`, error);
      await reply(false, error instanceof Error ? error.message : 'Could not send a test push').catch(() => {});
    }
  });

/**
 * Every 15 minutes: for each device where it's 8pm local time, send
 * tomorrow's closest workouts if tomorrow is a trip day. Runs often enough
 * to hit 8pm in every timezone (including :30 and :45 offsets); a device
 * only gets one reminder per trip day.
 */
export const scheduledTripReminders = functions
  .runWith({ timeoutSeconds: 300 })
  .pubsub
  .schedule('every 15 minutes')
  .timeZone('UTC')
  .onRun(async () => {
    if (!vapidConfigured()) {
      console.warn('[PUSH] VAPID keys not configured; skipping reminders');
      return;
    }
    configureWebPush();

    const now = new Date();
    const snapshot = await admin.firestore().collection(PUSH_COLLECTION).get();
    let beatdowns: Array<Beatdown & { id: string }> | null = null;
    let sent = 0;
    let skipped = 0;

    for (const docSnap of snapshot.docs) {
      const doc = parseSubscriptionDoc(docSnap.data());
      if (!doc) continue;
      try {
        const { dateISO: today, hour } = localNow(now, doc.timezone);
        if (hour !== REMINDER_HOUR) continue;
        const tomorrow = addDaysISO(today, 1);
        if (doc.lastReminderFor === tomorrow) continue;

        const trip = tripOn(doc.trips, tomorrow);
        if (!trip) continue;

        beatdowns = beatdowns ?? await loadPublishedBeatdowns();
        const workouts = closestWorkouts(trip, tomorrow, beatdowns);

        // mark the day handled either way so the next tick doesn't redo it
        await docSnap.ref.set({ lastReminderFor: tomorrow, lastReminderAt: FieldValue.serverTimestamp() }, { merge: true });

        if (workouts.length === 0) {
          skipped++;
          continue;
        }
        if (await sendPush(docSnap.ref, doc, reminderPayload(trip, tomorrow, workouts, 'Tomorrow'))) {
          sent++;
        }
      } catch (error) {
        console.error(`[PUSH] Reminder failed for ${docSnap.id}:`, error);
      }
    }

    if (sent || skipped) {
      console.log(`[PUSH] Reminders: ${sent} sent, ${skipped} trip days with no workouts in range (${snapshot.size} devices)`);
    }
  });
