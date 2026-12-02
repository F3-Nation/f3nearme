import {Injectable, NgZone} from '@angular/core';
import {SwUpdate, VersionReadyEvent} from '@angular/service-worker';
import {BehaviorSubject} from 'rxjs';
import {filter} from 'rxjs/operators';

/** Delay before the first explicit update check, so startup stays snappy. */
const FIRST_CHECK_MS = 10 * 1000;
/** How often to poll for a new deployment while the app stays open. */
const CHECK_INTERVAL_MS = 30 * 60 * 1000;

/** The service worker's list of the deployed version's files, fetched past the worker itself */
const MANIFEST_URL = '/ngsw.json?ngsw-bypass=true';

/**
 * Keeps the app on the newest deployment.
 *
 * Opening the site always loads the newest version: page loads go to the
 * network first (ngsw-config's navigationRequestStrategy), with the cached
 * copy only as the offline fallback. So the only time there is something to
 * offer is when a deploy lands while the app is already open, as an installed
 * PWA left in the background is; then this exposes that a version is ready
 * so the app can offer a one-tap reload.
 */
@Injectable({providedIn: 'root'})
export class AppUpdateService {
  /** True once a new version has been downloaded and is waiting to activate. */
  readonly updateReady$ = new BehaviorSubject(false);

  private started = false;

  constructor(
      private readonly updates: SwUpdate,
      private readonly zone: NgZone,
  ) {}

  start(): void {
    if (this.started || !this.updates.isEnabled) {
      return;
    }
    this.started = true;

    this.updates.versionUpdates
        .pipe(filter(
            (e): e is VersionReadyEvent => e.type === 'VERSION_READY'))
        .subscribe(() => void this.onVersionReady());

    // A broken/partial cache state is rare but unrecoverable without a reload.
    this.updates.unrecoverable.subscribe(() => document.location.reload());

    // Poll shortly after launch, then periodically, and whenever the user
    // switches back to the app (the common path for a home-screen PWA). The
    // timers run outside Angular so they never trigger change detection.
    this.zone.runOutsideAngular(() => {
      setTimeout(() => {
        this.check();
        setInterval(() => this.check(), CHECK_INTERVAL_MS);
      }, FIRST_CHECK_MS);
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') {
          this.check();
        }
      });
    });
  }

  /**
   * The worker has finished downloading a version. If this page was loaded
   * after that deploy it is already running it (the worker was just behind),
   * so there's nothing to offer: quietly point the worker at it too.
   */
  private async onVersionReady() {
    if (await this.runningDeployedVersion()) {
      await this.updates.activateUpdate().catch(() => false);
      return;
    }
    this.zone.run(() => this.updateReady$.next(true));
  }

  /** Whether the scripts this page loaded are the ones currently deployed */
  private async runningDeployedVersion(): Promise<boolean> {
    try {
      const response = await fetch(MANIFEST_URL, {cache: 'no-store'});
      const deployed = Object.keys((await response.json()).hashTable ?? {});
      const loaded = Array.from(document.scripts)
          .map(script => script.src && new URL(script.src).pathname)
          .filter(path => /^\/main\.[^/]*js$/.test(path));
      return loaded.length > 0 && loaded.every(path => deployed.includes(path));
    } catch {
      return false;
    }
  }

  /** Activates the already-downloaded version by reloading the page. */
  reload(): void {
    document.location.reload();
  }

  /** Hides the offer for this session; the new version loads next launch. */
  dismiss(): void {
    this.updateReady$.next(false);
  }

  private check(): void {
    this.updates.checkForUpdate().catch(() => {
      // Offline or the server is unreachable; the next check will retry.
    });
  }
}
