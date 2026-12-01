import {Injectable} from '@angular/core';
import {AngularFirestore} from '@angular/fire/compat/firestore';
import firebase from 'firebase/compat/app';
import {BehaviorSubject, Subscription} from 'rxjs';
import {debounceTime, distinctUntilChanged, map, skip} from 'rxjs/operators';

import {Trip} from '../models/trip';

import {AuthService} from './auth.service';
import {isTrip, TripsService} from './trips.service';

/**
 * Keeps a signed-in person's trips the same on every device.
 *
 * Trips still live in localStorage (TripsService), so the app works signed
 * out and offline exactly as before. Signing in adds one Firestore document,
 * userTrips/{uid}, holding the whole list:
 *
 *  - The first time an account is used on a device, the trips already on
 *    the device are merged into the account's.
 *  - After that the account's copy is the truth: a change made elsewhere
 *    replaces what's here, and a change made here is written up.
 *  - A change made here that never reached the server (made offline, app
 *    closed) is remembered, and wins when the device next connects.
 *
 * One small document per person, read once per launch and on change, keeps
 * this inside Firestore's free allowance.
 */
const COLLECTION = 'userTrips';
/** Whose trips localStorage currently holds (a uid), if anyone's */
const OWNER_KEY = 'f3nearme.trips.owner';
/** Set while a local change hasn't been confirmed by the server */
const DIRTY_KEY = 'f3nearme.trips.dirty';
/** Let a burst of edits settle into one write */
const WRITE_DEBOUNCE_MS = 600;

export type SyncState = 'off'|'syncing'|'synced'|'error';

@Injectable({providedIn: 'root'})
export class TripsSyncService {
  /** off: signed out. syncing: catching up. synced: up to date. error: couldn't reach the account. */
  readonly state$ = new BehaviorSubject<SyncState>('off');

  private uid: string|null = null;
  private stopListening: (() => void)|null = null;
  /** The list as the server last had it, to tell our own echo from news */
  private lastSynced = '';
  /** False until the account's copy has been read once this session */
  private caughtUp = false;
  private started = false;
  private subs = new Subscription();

  constructor(
      private readonly afs: AngularFirestore,
      private readonly auth: AuthService,
      private readonly trips: TripsService,
  ) {}

  /** Follow sign-ins and sign-outs for the life of the app */
  start() {
    if (this.started) {return;}
    this.started = true;

    this.subs.add(this.auth.user$
        .pipe(map(user => user?.uid ?? null), distinctUntilChanged())
        .subscribe(uid => uid ? this.attach(uid) : this.detach()));

    // a trip added, edited or removed on this device
    this.subs.add(this.trips.trips$
        .pipe(skip(1), debounceTime(WRITE_DEBOUNCE_MS))
        .subscribe(trips => {
          if (!this.uid) {return;}
          if (!this.caughtUp) {
            // edited before the account could be reached (offline, say):
            // remember it, so this version wins once it can
            write(DIRTY_KEY, '1');
            return;
          }
          if (serialize(trips) !== this.lastSynced) {void this.push(trips);}
        }));
  }

  /**
   * Sign out and take the account's trips off this device. They stay in the
   * account, and come back with the next sign-in.
   */
  async signOut() {
    this.detach();
    await this.auth.signOut();
    remove(OWNER_KEY);
    remove(DIRTY_KEY);
    this.trips.replaceAll([]);
  }

  private attach(uid: string) {
    this.detach();
    this.uid = uid;
    this.state$.next('syncing');
    const ref = this.afs.firestore.collection(COLLECTION).doc(uid);
    this.stopListening = ref.onSnapshot(
        snapshot => {
          // our own write on its way up; the confirmed copy follows
          if (snapshot.metadata.hasPendingWrites) {return;}
          const data = snapshot.data() as {trips?: unknown[]}|undefined;
          const remote = Array.isArray(data?.trips) ? data.trips.filter(isTrip) : [];
          if (this.caughtUp) {
            this.receive(remote);
          } else {
            this.catchUp(uid, remote, snapshot.exists);
          }
        },
        error => {
          console.error('Trip sync failed:', error);
          this.state$.next('error');
        });
  }

  private detach() {
    this.stopListening?.();
    this.stopListening = null;
    this.uid = null;
    this.caughtUp = false;
    this.lastSynced = '';
    this.state$.next('off');
  }

  /** First read after signing in or launching: reconcile device and account */
  private catchUp(uid: string, remote: Trip[], exists: boolean) {
    const local = this.trips.trips;
    const sameOwner = read(OWNER_KEY) === uid;
    let merged: Trip[];
    if (sameOwner && read(DIRTY_KEY)) {
      // this account's own unsent changes: they are the newer version
      merged = local;
    } else if (sameOwner && exists) {
      merged = remote;
    } else {
      // an account new to this device: keep both, the account's copy
      // winning where a trip is in both
      const ids = new Set(remote.map(trip => trip.id));
      merged = [...remote, ...local.filter(trip => !ids.has(trip.id))];
    }

    write(OWNER_KEY, uid);
    this.caughtUp = true;
    this.lastSynced = serialize(remote);
    if (serialize(merged) !== serialize(local)) {this.trips.replaceAll(merged);}
    // read back what TripsService kept (it caps and tidies the list)
    const settled = this.trips.trips;
    if (!exists || serialize(settled) !== this.lastSynced) {
      void this.push(settled);
    } else {
      remove(DIRTY_KEY);
      this.state$.next('synced');
    }
  }

  /** The account's copy changed on another device */
  private receive(remote: Trip[]) {
    this.lastSynced = serialize(remote);
    remove(DIRTY_KEY);
    if (serialize(this.trips.trips) !== this.lastSynced) {this.trips.replaceAll(remote);}
    this.state$.next('synced');
  }

  private async push(trips: Trip[]) {
    const uid = this.uid;
    if (!uid) {return;}
    const sent = serialize(trips);
    this.lastSynced = sent;
    write(DIRTY_KEY, '1');
    this.state$.next('syncing');
    try {
      await this.afs.firestore.collection(COLLECTION).doc(uid).set({
        trips,
        updatedAt: firebase.firestore.FieldValue.serverTimestamp(),
      });
      // only settled if nothing changed again while this was in flight
      if (this.uid === uid && serialize(this.trips.trips) === sent) {
        remove(DIRTY_KEY);
        this.state$.next('synced');
      }
    } catch (error) {
      console.error('Could not save trips to the account:', error);
      if (this.uid === uid) {this.state$.next('error');}
    }
  }
}

/** Order-independent fingerprint of a list of trips */
const serialize = (trips: Trip[]): string =>
    JSON.stringify([...trips].sort((a, b) => a.id.localeCompare(b.id)).map(trip => [
      trip.id, trip.name, trip.placeName, trip.lat, trip.long,
      trip.startDate, trip.endDate, trip.radiusMiles, trip.createdAt,
    ]));

function read(key: string): string|null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // private mode: this device re-merges on its next launch, which is harmless
  }
}

function remove(key: string) {
  try {
    localStorage.removeItem(key);
  } catch {
    // nothing to remove
  }
}
