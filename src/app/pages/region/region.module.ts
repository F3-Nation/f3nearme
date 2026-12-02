import {CommonModule} from '@angular/common';
import {NgModule} from '@angular/core';
import {RouterModule} from '@angular/router';
import {IonicModule} from '@ionic/angular';

import {SharedModule} from '../../components/shared.module';

import {RegionPageComponent} from './region.page';

@NgModule({
  imports: [
    CommonModule,
    IonicModule,
    SharedModule,
    RouterModule.forChild([{path: '', component: RegionPageComponent}]),
  ],
  declarations: [RegionPageComponent],
})
export class RegionPageModule {
}
