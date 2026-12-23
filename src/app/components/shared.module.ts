import {CommonModule} from '@angular/common';
import {NgModule} from '@angular/core';
import {FormsModule} from '@angular/forms';
import {RouterModule} from '@angular/router';
import {IonicModule} from '@ionic/angular';

import {BdMapComponent} from './bd-map/bd-map.component';
import {ContactIconsComponent} from './contact-icons/contact-icons.component';
import {PhoneVerifyComponent} from './phone-verify/phone-verify.component';
import {SignInComponent} from './sign-in/sign-in.component';
import {SiteHeaderComponent} from './site-header/site-header.component';

/** The pieces every screen uses: the top bar, the map and the sign-in sheet */
@NgModule({
  // FormsModule: without it the sign-in <form> submits natively and reloads the page
  imports: [CommonModule, FormsModule, RouterModule, IonicModule],
  declarations: [SiteHeaderComponent, BdMapComponent, ContactIconsComponent, PhoneVerifyComponent, SignInComponent],
  exports: [SiteHeaderComponent, BdMapComponent, ContactIconsComponent],
})
export class SharedModule {
}
