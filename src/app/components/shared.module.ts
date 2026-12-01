import {CommonModule} from '@angular/common';
import {NgModule} from '@angular/core';
import {RouterModule} from '@angular/router';

import {BdMapComponent} from './bd-map/bd-map.component';
import {SiteHeaderComponent} from './site-header/site-header.component';

/** The pieces every screen uses: the top bar and the map */
@NgModule({
  imports: [CommonModule, RouterModule],
  declarations: [SiteHeaderComponent, BdMapComponent],
  exports: [SiteHeaderComponent, BdMapComponent],
})
export class SharedModule {
}
