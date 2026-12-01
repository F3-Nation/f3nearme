import 'firebase/compat/auth';

import {Injectable, isDevMode} from '@angular/core';
import {AngularFireAuth} from '@angular/fire/compat/auth';
import firebase from 'firebase/compat/app';
import {Observable} from 'rxjs';
import {shareReplay} from 'rxjs/operators';

/** The slice of a Firebase user the app uses */
export interface AppUser {
  uid: string;
  /** E.164, e.g. "+12085550123" */
  phoneNumber: string|null;
}

/**
 * Firebase Auth, wrapped. The only way in is a phone number proven with a
 * texted code; an account exists so someone's trips can follow them from one
 * device to the next (see TripsSyncService). Everything else in the app
 * works signed out.
 */
@Injectable({providedIn: 'root'})
export class AuthService {
  /** The signed-in user, or null. Replays the latest to late subscribers. */
  readonly user$: Observable<AppUser|null> =
      (this.afAuth.authState as Observable<AppUser|null>)
          .pipe(shareReplay({bufferSize: 1, refCount: false}));

  /** The reCAPTCHA behind the last text we asked for. */
  private phoneVerifier?: {clear(): void};
  /** Handle for the last code texted, needed to redeem it. */
  private phoneVerificationId?: string;
  private phoneSendAttempt = 0;

  constructor(private readonly afAuth: AngularFireAuth) {
    // Local automated tests only: skips reCAPTCHA, and Firebase honours it
    // solely for the fictional test numbers set up in the console.
    if (isDevMode() && readFlag('e2e')) {
      this.auth.settings.appVerificationDisabledForTesting = true;
    }
  }

  private get auth(): any {
    return firebase.auth();
  }

  get currentUser(): AppUser|null {
    return this.auth.currentUser;
  }

  /**
   * Text a 6-digit code. The reCAPTCHA check is invisible by default; pass
   * `visible` to render the "I'm not a robot" checkbox into `host` instead,
   * for when the invisible check stalls.
   */
  async sendPhoneCode(phoneE164: string, host: HTMLElement, visible = false):
      Promise<void> {
    const attempt = ++this.phoneSendAttempt;
    this.clearPhoneVerifier();
    host.innerHTML = '<div></div>';
    const verifier = new firebase.auth.RecaptchaVerifier(
        host.firstElementChild, {size: visible ? 'normal' : 'invisible'});
    this.phoneVerifier = verifier;
    const verificationId =
        await new firebase.auth.PhoneAuthProvider().verifyPhoneNumber(
            phoneE164, verifier);
    // Ignore a slow earlier attempt that finishes after a newer one started
    if (attempt === this.phoneSendAttempt) {
      this.phoneVerificationId = verificationId;
    }
  }

  /** Sign in with the code from the text. */
  async signInWithPhoneCode(code: string): Promise<void> {
    if (!this.phoneVerificationId) {throw new Error('Send a code first.');}
    const credential = firebase.auth.PhoneAuthProvider.credential(
        this.phoneVerificationId, code.trim());
    await this.auth.signInWithCredential(credential);
  }

  async signOut(): Promise<void> {
    await this.afAuth.signOut();
  }

  /** Whether reCAPTCHA has a picture puzzle up for the user to solve. */
  phoneChallengeShowing(): boolean {
    return Array.from(document.querySelectorAll<HTMLElement>(RECAPTCHA_CHALLENGE))
        .some(frame => {
          // reCAPTCHA hides the popup by hiding the wrapper it sits in
          let el: HTMLElement = frame;
          while (el.parentElement && el.parentElement !== document.body) {
            el = el.parentElement;
          }
          const style = getComputedStyle(el);
          return style.visibility !== 'hidden' && style.display !== 'none' &&
              frame.getBoundingClientRect().height > 0;
        });
  }

  /** Drop the last reCAPTCHA, and the challenge popup it may leave behind. */
  clearPhoneVerifier(): void {
    try {
      this.phoneVerifier?.clear();
    } catch (e) {
      // already gone
    }
    this.phoneVerifier = undefined;
    // clear() can leave an abandoned challenge covering the page
    document.querySelectorAll(RECAPTCHA_CHALLENGE).forEach(frame => {
      let el: Element = frame;
      while (el.parentElement && el.parentElement !== document.body) {
        el = el.parentElement;
      }
      el.remove();
    });
  }
}

/** The popup reCAPTCHA appends to the page for its picture puzzle. */
const RECAPTCHA_CHALLENGE = 'iframe[src*="recaptcha/api2/bframe"]';

function readFlag(key: string): boolean {
  try {
    return localStorage.getItem(key) === '1';
  } catch (e) {
    return false;
  }
}
