import {Component, Input} from '@angular/core';

import {ContactLink} from '../../util/contacts';

/**
 * Ways to reach a region or an AO as a row of icons: its website, a number
 * to call or text, its social accounts. A phone number is only ever behind
 * its icon, never printed on the page.
 */
@Component({
  selector: 'app-contact-icons',
  templateUrl: './contact-icons.component.html',
  styleUrls: ['./contact-icons.component.scss'],
})
export class ContactIconsComponent {
  @Input() links: ContactLink[] = [];
}
