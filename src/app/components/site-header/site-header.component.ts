import {Component, Input} from '@angular/core';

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
}
