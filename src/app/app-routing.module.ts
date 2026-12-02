import {NgModule} from '@angular/core';
import {PreloadAllModules, RouterModule, Routes} from '@angular/router';

import {REGION_PAGES} from './config/region-pages';

const routes: Routes = [
  // a trial: only the slugs in REGION_PAGES exist, and nothing links to them
  ...REGION_PAGES.map(page => ({
    path: page.slug,
    data: {region: page.slug},
    loadChildren: () => import('./pages/region/region.module').then(m => m.RegionPageModule),
  })),
  {
    path: 'workout',
    loadChildren: () => import('./pages/workout/workout.module').then(m => m.WorkoutPageModule)
  },
  {
    path: 'admin',
    loadChildren: () => import('./pages/admin/admin.module').then( m => m.AdminPageModule)
  },
  // the tabbed shell owns /nearby and /trips (and redirects / to /nearby)
  {
    path: '',
    loadChildren: () => import('./pages/tabs/tabs.module').then(m => m.TabsPageModule)
  },
];
@NgModule({
  imports:
      [RouterModule.forRoot(routes, {preloadingStrategy: PreloadAllModules})],
  exports: [RouterModule]
})
export class AppRoutingModule {
}
