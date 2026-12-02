import {Injectable} from '@angular/core';
import {AngularFirestore} from '@angular/fire/compat/firestore';
import {Subject, Subscription} from 'rxjs';
import {distinctUntilChanged, map} from 'rxjs/operators';

import {AuthService} from './auth.service';

/** The place someone told the Find page they are, for when the device can't say */
export interface SavedLocation {
  label: string;
  lat: number;
  long: number;
  /** when it was picked (ms), so the newer of two copies wins */
  savedAt: number;
}

/**
 * Remembers the hand-picked Find location for people whose device doesn't
 * share its own.
 *
 * It lives in localStorage, so it works signed out. Signed in, it is also
 * kept in userProfiles/{uid}, so a new phone or browser starts in the same
 * place: the account's copy is read once per launch and the newer of the
 * two wins. One tiny document read per signed-in launch stays well inside
 * Firestore's free allowance.
 */
const STORAGE_KEY = 'f3nearme.findScope';
const COLLECTION = 'userProfiles';

@Injectable({providedIn: 'root'})
export class SavedLocationService {
  /** Fires when the account turned out to hold a newer place than this device */
  readonly arrived$ = new Subject<SavedLocation>();

  private uid: string|null = null;
  private started = false;
  private subs = new Subscription();

  constructor(
      private readonly afs: AngularFirestore,
      private readonly auth: AuthService,
  ) {}

  /** Follow sign-ins for the life of the app */
  start() {
    if (this.started) {return;}
    this.started = true;
    this.subs.add(this.auth.user$
        .pipe(map(user => user?.uid ?? null), distinctUntilChanged())
        .subscribe(uid => {
          this.uid = uid;
          if (uid) {void this.reconcile(uid);}
        }));
  }

  /** The place remembered on this device, if any */
  get current(): SavedLocation|null {
    try {
      return parse(JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null'));
    } catch {
      return null;
    }
  }

  /** Remember a newly picked place here and, signed in, in the account */
  save(place: {label: string, lat: number, long: number}) {
    const saved: SavedLocation = {label: place.label, lat: place.lat, long: place.long, savedAt: Date.now()};
    this.keep(saved);
    if (this.uid) {void this.push(this.uid, saved);}
  }

  /** Signed in: take the account's copy if it is newer, else send ours up */
  private async reconcile(uid: string) {
    try {
      const snapshot = await this.afs.firestore.collection(COLLECTION).doc(uid).get();
      const remote = parse(snapshot.data()?.['findLocation']);
      const local = this.current;
      if (remote && (!local || remote.savedAt > local.savedAt)) {
        this.keep(remote);
        this.arrived$.next(remote);
      } else if (local && (!remote || local.savedAt > remote.savedAt)) {
        await this.push(uid, local);
      }
    } catch (error) {
      console.error('Could not read the saved location from the account:', error);
    }
  }

  private async push(uid: string, findLocation: SavedLocation) {
    try {
      await this.afs.firestore.collection(COLLECTION).doc(uid).set({findLocation}, {merge: true});
    } catch (error) {
      console.error('Could not save the location to the account:', error);
    }
  }

  private keep(saved: SavedLocation) {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(saved));
    } catch {
      // private browsing: just don't remember
    }
  }
}

/** Anything stored, checked; older entries carry no savedAt and count as oldest */
function parse(raw: unknown): SavedLocation|null {
  const value = raw as Partial<SavedLocation>|null|undefined;
  if (!value || typeof value.label !== 'string' || !value.label) {return null;}
  if (!Number.isFinite(value.lat) || !Number.isFinite(value.long)) {return null;}
  return {
    label: value.label,
    lat: value.lat,
    long: value.long,
    savedAt: Number.isFinite(value.savedAt) ? value.savedAt : 0,
  };
}
