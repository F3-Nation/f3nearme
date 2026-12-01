import {Injectable} from '@angular/core';
import {AlertController, ModalController, ToastController} from '@ionic/angular';

import {SignInComponent} from '../components/sign-in/sign-in.component';
import {formatPhone} from '../util/phone';

import {AuthService} from './auth.service';
import {TripsSyncService} from './trips-sync.service';

/** The sign-in sheet and the sign-out confirmation, wherever they're opened from */
@Injectable({providedIn: 'root'})
export class AccountUiService {
  constructor(
      private readonly modalCtrl: ModalController,
      private readonly alertCtrl: AlertController,
      private readonly toastCtrl: ToastController,
      private readonly auth: AuthService,
      private readonly sync: TripsSyncService,
  ) {}

  /** @returns whether the person ended up signed in */
  async signIn(): Promise<boolean> {
    const modal = await this.modalCtrl.create({component: SignInComponent, cssClass: 'sign-in-modal'});
    await modal.present();
    const {role} = await modal.onDidDismiss();
    if (role !== 'signed-in') {return false;}
    const toast = await this.toastCtrl.create({
      message: 'Signed in. Your trips now sync across your devices.',
      duration: 2500,
      position: 'bottom',
    });
    await toast.present();
    return true;
  }

  async signOut() {
    const phone = formatPhone(this.auth.currentUser?.phoneNumber);
    const alert = await this.alertCtrl.create({
      header: 'Sign out?',
      message: `Your trips stay saved to ${phone || 'your account'} and come back when you sign in again. ` +
          'They\'ll be removed from this device.',
      buttons: [
        {text: 'Cancel', role: 'cancel'},
        {text: 'Sign out', role: 'destructive', handler: () => void this.sync.signOut()},
      ],
    });
    await alert.present();
  }
}
