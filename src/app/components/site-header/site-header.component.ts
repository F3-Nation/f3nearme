import {Component, Input} from '@angular/core';
import {map} from 'rxjs/operators';

import {AccountUiService} from '../../services/account-ui.service';
import {AuthService} from '../../services/auth.service';
import {formatPhone} from '../../util/phone';

/**
 * The bar across the top of every screen. On a wide screen it carries the
 * wordmark and the Find / Downrange links; on a phone those live in the
 * bottom tab bar, so only the page's own controls (projected in) remain.
 */
@Component({
  selector: 'app-site-header',
  templateUrl: './site-header.component.html',
  styleUrls: ['./site-header.component.scss'],
})
export class SiteHeaderComponent {
  @Input() active: 'find'|'trips'|'' = '';

  readonly account$ = this.auth.user$.pipe(map(user => ({
    signedIn: !!user,
    phone: formatPhone(user?.phoneNumber),
  })));

  constructor(
      private readonly auth: AuthService,
      private readonly accountUi: AccountUiService,
  ) {}

  signIn() {
    void this.accountUi.signIn();
  }

  signOut() {
    void this.accountUi.signOut();
  }
}
