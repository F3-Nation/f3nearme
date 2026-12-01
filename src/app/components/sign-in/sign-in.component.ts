import {Component} from '@angular/core';
import {ModalController} from '@ionic/angular';

/**
 * The sign-in sheet: prove a phone number with a texted code. Signing in is
 * only for keeping trips in sync across devices, and says so.
 */
@Component({
  selector: 'app-sign-in',
  templateUrl: './sign-in.component.html',
  styleUrls: ['./sign-in.component.scss'],
})
export class SignInComponent {
  constructor(private readonly modalCtrl: ModalController) {}

  close() {
    this.modalCtrl.dismiss(null, 'cancel');
  }

  done() {
    this.modalCtrl.dismiss(null, 'signed-in');
  }
}
