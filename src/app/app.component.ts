import {Component} from '@angular/core';

import {AppUpdateService} from './services/app-update.service';
import {PushService} from './services/push.service';
import {SavedLocationService} from './services/saved-location.service';
import {TripsSyncService} from './services/trips-sync.service';

@Component({
  selector: 'app-root',
  templateUrl: 'app.component.html',
  styleUrls: ['app.component.scss'],
})
export class AppComponent {
  readonly updateReady$ = this.appUpdate.updateReady$;

  constructor(
      private readonly appUpdate: AppUpdateService,
      private readonly push: PushService,
      private readonly tripsSync: TripsSyncService,
      private readonly savedLocation: SavedLocationService,
  ) {
    appUpdate.start();
    // keeps the reminder backend's copy of saved trips current
    push.start();
    // keeps a signed-in person's trips the same on every device
    tripsSync.start();
    // carries a hand-picked Find location to a signed-in person's other devices
    savedLocation.start();
  }
}
