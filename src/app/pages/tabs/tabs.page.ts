import {Component, OnDestroy} from '@angular/core';
import {NavigationEnd, Router} from '@angular/router';
import {Subscription} from 'rxjs';
import {filter} from 'rxjs/operators';

/**
 * The top-level views: workouts near you (as a list or a map) and the trips
 * you've planned. On a phone they sit in a bar along the bottom; on a wide
 * screen the bar is hidden and the top bar's links do the same job.
 */
@Component({
  selector: 'app-tabs',
  templateUrl: 'tabs.page.html',
  styleUrls: ['tabs.page.scss'],
})
export class TabsPage implements OnDestroy {
  active: 'find'|'map'|'trips' = 'find';

  private readonly sub: Subscription;

  constructor(private readonly router: Router) {
    this.setActive(router.url);
    this.sub = router.events.pipe(filter(e => e instanceof NavigationEnd))
        .subscribe((e: NavigationEnd) => this.setActive(e.urlAfterRedirects));
  }

  ngOnDestroy() {
    this.sub.unsubscribe();
  }

  private setActive(url: string) {
    if (url.startsWith('/trips')) {
      this.active = 'trips';
    } else if (url.startsWith('/nearby') || url === '/') {
      this.active = /[?&]view=map\b/.test(url) ? 'map' : 'find';
    }
  }
}
