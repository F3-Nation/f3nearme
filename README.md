# F3 Near Me

Discover F3 workout locations near you. Find a free, outdoor, peer-led workout group for men today.

**Live site:** [https://f3near.me](https://f3near.me)

![localhost_8100_nearby(Pixel 5) (2)](https://user-images.githubusercontent.com/8845360/193480152-5bebfd00-8ac7-4b2a-bc9c-0152c11ffefc.png)

## Architecture

- **Frontend:** Ionic/Angular 14 PWA
- **Backend:** Firebase (Firestore, Cloud Functions, Cloud Storage)
- **Data source:** [F3 Nation API](https://api.f3nation.com) — workout events and locations
- **Hosting:** Firebase Hosting
- **Project ID:** `f3-workout`

### How data flows

1. The **F3 Nation API** is the source of truth for workout events and locations
2. **Cloud Functions** sync data from the API into **Firestore** (hourly scheduled + webhook-triggered)
3. A **JSON cache** (`all.json`) is generated from Firestore and stored in **Cloud Storage**
4. The **Angular app** loads workout data from the JSON cache (with Firestore as fallback)

The hourly run also sweeps the F3 calendar for each workout's **next Q and HC count**
(`calendar-home-schedule` per region, then attendance lookups for imminent Q'd instances —
there is no bulk endpoint for either). The result is cached in Cloud Storage
(`data/qhc-cache.json`, refreshed only by the hourly run since the sweep is ~2200 rate-paced
API calls) and merged into `all.json` as optional `nextDate` / `nextQ` / `hcCount` fields,
which the nearby cards show when the rendered day matches `nextDate`.

### One-time events

`/v1/event` only lists recurring series. Convergences, CSAUPs and other
one-time events come from `/v1/map/location/upcoming-instances` (the next 30
days, the same feed the Nation map uses): instances with no `seriesId` are
appended to `all.json` with a `date` (`YYYY-MM-DD`) and an empty `dayOfWeek`,
so they show on that date only. Events the feed has no coordinates for are
left out, since there is nowhere to place them.

### Trips and night-before reminders

The app has two tabs: **Near me** (workouts around your current location) and
**Trips**. A trip is a place (an address looked up via OpenStreetMap's
Nominatim, or one of the cities that already has F3 workouts), a date range
and a search radius; the tab lists the closest workouts for each day of the
trip. Trips live only on the device, in `localStorage` under a versioned key
(`f3nearme.trips`), which survives app updates and, for an installed PWA, is
exempt from Safari's storage eviction. See `src/app/services/trips.service.ts`.

Turning on **reminders** subscribes the browser to web push (Angular's
service worker handles the `push` event and the tap) and writes the
subscription, the saved trips and the device timezone straight to
`pushSubscriptions/{sha256(endpoint)}`. The Firestore rules (still deny-all
everywhere else) validate that doc's shape, pin its id to the endpoint, and
never allow listing, so the collection can't be enumerated and no callable or
invoker IAM policy is involved. `scheduledTripReminders` runs every 15 minutes
and, for each device where it is 8pm local time and tomorrow is a trip day,
pushes tomorrow's three closest workouts. "Send me a test" stamps the doc with
`testRequestedAt`; the `onPushSubscriptionTestRequested` trigger sends a sample
and writes back `testResult`. The app re-registers on every launch and whenever
trips change, so the timezone follows the traveler. Reminders need the VAPID
keys in `functions/.env` (`VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`,
`VAPID_SUBJECT`); the public key is also in `src/environments/*.ts`. Generate a
pair with `npx web-push generate-vapid-keys` — changing it invalidates every
existing subscription, so don't rotate it casually. On iPhone, web push only
works once the app is added to the Home Screen (iOS 16.4+). Rules deploy by
hand: `firebase deploy --only firestore:rules`.

### Cloud Functions

| Function | Trigger | Description |
|---|---|---|
| `scheduledSyncAllBeatdowns` | Pub/Sub (hourly) | Full sync from F3 API to Firestore |
| `scheduledRegenerateJsonCache` | Pub/Sub (hourly) | Regenerate `all.json` from Firestore |
| `mapWebhook` | HTTP POST | Processes webhook notifications for real-time updates |
| `adminSyncAllBeatdowns` | Callable | Manually trigger full sync (supports `dryRun`) |
| `localTriggerSync` | HTTP GET | Emulator-only endpoint to trigger sync |
| `adminRegenerateJsonCache` | Callable | Manually regenerate JSON cache |
| `adminGetAllLocationIds` | Callable | List all location IDs from API |
| `adminUpdateSingleLocation` | Callable | Update a single location |
| `adminRefreshSpecificLocations` | Callable | Refresh a batch of locations |
| `adminRerunWebhooks` | Callable | Re-process webhooks after a date |
| `onPushSubscriptionTestRequested` | Firestore (pushSubscriptions update) | Push a sample reminder when the app stamps `testRequestedAt` |
| `scheduledTripReminders` | Pub/Sub (every 15 min) | Send 8pm-local reminders with tomorrow's closest workouts |

## Prerequisites

- **Node.js 22.x** (`node -v` to verify; the Cloud Functions runtime is Node 22)
- **Java 11+** (required by Firebase emulators — `sudo apt install openjdk-21-jre-headless`)
- **Firebase CLI** (`npm install -g firebase-tools`) — must be on PATH; the emulator scripts call `firebase` directly
- **Ionic CLI** (`npm install -g @ionic/cli`)
- **Firebase service account** — place at `functions/service-account.json` (gitignored)

## Setup

```bash
# Clone and install
git clone <repo-url> && cd f3nearme
npm install
cd functions && npm install && cd ..  # functions has its own node_modules

# Configure local environment for Cloud Functions
cp functions/.env.example functions/.env
# Edit functions/.env and fill in F3_API_KEY and other values.
# Note: .env IS deployed to production — do not put secrets you want local-only here.
# Use .env.local for local-only overrides (it is NOT deployed).

# Create .runtimeconfig.json so functions.config() works in local scripts (sync, emulator)
# This is separate from .env — Firebase's functions.config() reads from this file locally.
cat > functions/.runtimeconfig.json << 'EOF'
{
  "f3": {
    "api_key": "YOUR_ACTUAL_API_KEY",
    "client": "f3nearme"
  }
}
EOF

# Place your Firebase service account key
# Download from: Firebase Console > Project Settings > Service Accounts > Generate new private key
cp /path/to/your/service-account.json functions/service-account.json
```

## Local Development

### Quick start (emulator)

```bash
# Build functions + start all emulators (Firestore, Functions, Storage, Hosting, Pub/Sub)
npm run emulator

# Emulator UI:        http://localhost:4000
# Functions:          http://localhost:5001
# Firestore:          http://localhost:8080
# Hosting:            http://localhost:5000
# Storage:            http://localhost:9199
```

The emulator persists data between runs in `emulator-data/`. To start with an empty database:

```bash
npm run emulator:empty   # starts without importing previous data (but still exports on exit)
```

### Stopping the emulator

**Ctrl-C** in the emulator terminal is the cleanest way — it exports data before shutting down.

Check if the emulator is still running:

```bash
curl -s http://localhost:8080 >/dev/null 2>&1 && echo "Running" || echo "Stopped"
```

If the terminal is gone or the emulator is stuck, kill the processes by port:

```bash
lsof -ti :5001 -ti :8080 -ti :8085 -ti :4000 | xargs -r kill -9
rm -f /tmp/hub-f3-workout.json   # clean up stale hub file
```

### Running the Angular app

In a separate terminal:

```bash
npm start   # ng serve on http://localhost:4200
```

To connect the Angular app to the emulators, set `useEmulators: true` in `src/environments/environment.ts`.

### Seeding emulator with production data (first time only)

You only need to do this **once**. After the initial seed, the emulator auto-exports its
data on exit to `emulator-data/`, and `npm run emulator` auto-imports it on startup.

```bash
# Step 1: Export from production Firestore (one-time, requires service-account.json)
node scripts/export-prod-data.js

# Step 2: Start emulator, seed it, and keep running (one command)
npm run emulator:seed
```

The `emulator:seed` command starts a fresh emulator, waits for Firestore to be ready,
imports the seed data, and keeps running. Once it finishes seeding you'll see:

```
[seed] Done! Emulator is seeded and running. Press Ctrl-C to stop.
```

From now on, just use `npm run emulator` — your data will persist automatically.

### Triggering scheduled functions locally

Scheduled functions (Pub/Sub triggers) can't be invoked from the Emulator UI directly. Instead, use the local-only HTTP endpoints that are automatically available when the emulator is running:

```bash
# Trigger full sync (syncAllBeatdowns + generateJsonCache)
curl http://localhost:5001/f3-workout/us-central1/localTriggerSync

# Dry run — see what would change without writing to Firestore
curl "http://localhost:5001/f3-workout/us-central1/localTriggerSync?dryRun=true"

# Trigger only JSON cache regeneration
curl http://localhost:5001/f3-workout/us-central1/localTriggerJsonCache
```

These endpoints only exist in the emulator — they are not deployed to production.

### Running sync against production Firestore

You can run your **local** sync logic against the **real** production Firestore without deploying.
This requires `functions/service-account.json`.

```bash
# Dry run — preview what would change (safe, read-only)
npm run sync:dry

# Live — actually write changes (prompts for confirmation)
npm run sync:live
```

Example dry-run output:

```
============================================================
  🔍  DRY RUN — no changes will be written to Firestore
  📦  Project: f3-workout
============================================================

[SYNC] Found 7742 existing beatdowns in Firestore
[SYNC] Found 6529 events in API
[SYNC] Found 67 beatdowns to write (0 new, 0 updated, 67 undeleted, 6364 unchanged)
[SYNC] DRY RUN completed in 5867ms

{ newBeatdowns: 0, updatedBeatdowns: 0, undeletedBeatdowns: 67, ... dryRun: true }
```

You can also trigger syncs from the **admin page** (`/admin`) in the deployed app.

## Debugging Functions (step-through)

1. Start the emulator with debug mode:

   ```bash
   npm run emulator:debug
   ```

   This starts the functions runtime with `--inspect` on port 9229.

2. In VS Code, open the **Run and Debug** panel and select **"Attach to Functions Emulator"**.

3. Set breakpoints in `functions/src/index.ts` (e.g., inside `syncAllBeatdowns`).

4. Trigger the function:

   ```bash
   curl http://localhost:5001/f3-workout/us-central1/localTriggerSync
   ```

5. The debugger will pause at your breakpoints. You can step through the sync logic, inspect variables, etc.

## Deployment

```bash
# Deploy only functions (most common)
firebase deploy --only functions

# Deploy everything (hosting + functions)
npm run build:prod && firebase deploy

# Deploy only hosting (also triggered automatically on push to main via GitHub Actions)
npm run build:prod && firebase deploy --only hosting
```

> **Note:** Both targets auto-deploy via GitHub Actions on push to `main`: hosting when `src/` changes (`firebase-hosting-merge.yml`), functions when `functions/` or `firebase.json` change (`deploy-functions.yml`). The functions workflow recreates the gitignored `functions/.env` from the `FUNCTIONS_ENV_FILE` repo secret — after rotating the API key, re-run `gh secret set FUNCTIONS_ENV_FILE < functions/.env`.

### Functions configuration (production)

API credentials are set via Firebase Functions config (not committed to repo):

```bash
firebase functions:config:set f3.api_key="YOUR_API_KEY"
firebase functions:config:set f3.client="f3nearme"
```

## Project Structure

```
├── functions/              # Firebase Cloud Functions
│   ├── src/
│   │   └── index.ts        # All function definitions + sync logic
│   ├── .env                # Env vars deployed to production Cloud Functions (gitignored)
│   ├── .env.local          # Local-only overrides — NOT deployed (gitignored)
│   ├── .env.example         # Template for .env / .env.local
│   ├── .runtimeconfig.json  # Emulator functions.config() (gitignored)
│   ├── service-account.json # Firebase Admin credentials (gitignored)
│   ├── package.json
│   └── tsconfig.json
├── src/                    # Angular/Ionic frontend
│   ├── app/
│   │   ├── pages/
│   │   │   ├── admin/       # Admin page for manual sync controls
│   │   │   ├── nearby/      # Main list view (Near me tab)
│   │   │   ├── tabs/        # Floating tab bar shell for nearby + trips
│   │   │   ├── trips/       # Downrange trip planner (Trips tab) + trip editor modal
│   │   │   └── workout/     # Individual workout detail
│   │   ├── services/
│   │   │   ├── beatdown.service.ts  # Data fetching (JSON cache + Firestore fallback)
│   │   │   ├── trips.service.ts     # Saved trips (localStorage, versioned)
│   │   │   ├── push.service.ts      # Web push subscription + reminder registration
│   │   │   ├── geocoding.service.ts # Address lookup (Nominatim)
│   │   │   └── http.service.ts
│   │   └── pipes/
│   ├── environments/        # Angular environment configs
│   └── assets/
├── scripts/                # Local development utility scripts
│   ├── export-prod-data.js  # Export prod Firestore to seed file
│   ├── run-sync.js          # Run sync against prod without deploying
│   ├── seed-emulator.js     # Import seed data into running emulator
│   └── start-and-seed.js    # One-command emulator start + seed
├── .vscode/
│   └── launch.json          # VS Code debug configurations
├── firebase.json            # Firebase config (hosting, functions, emulators)
├── firestore.rules
└── firestore.indexes.json
```
