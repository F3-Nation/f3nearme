import {CommonModule} from '@angular/common';
import {NgModule} from '@angular/core';
import {RouterModule} from '@angular/router';
import {IonicModule} from '@ionic/angular';

import {BdMapComponent} from './bd-map/bd-map.component';
import {PhoneVerifyComponent} from './phone-verify/phone-verify.component';
import {SignInComponent} from './sign-in/sign-in.component';
import {SiteHeaderComponent} from './site-header/site-header.component';

/** The pieces every screen uses: the top bar, the map and the sign-in sheet */
@NgModule({
  imports: [CommonModule, RouterModule, IonicModule],
  declarations: [SiteHeaderComponent, BdMapComponent, PhoneVerifyComponent, SignInComponent],
  exports: [SiteHeaderComponent, BdMapComponent],
})
export class SharedModule {
}
