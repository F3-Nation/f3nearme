/**
 * Ways to reach a region: its website, email, phone and social accounts, as
 * links. From regions.json, which only has what a region has listed with F3
 * Nation, so the list is often short and sometimes empty.
 */
import type {RegionContact} from '../pages/nearby/nearby.page';

export interface ContactLink {
  /** Which icon stands for it */
  kind: 'website'|'email'|'phone'|'facebook'|'instagram'|'x';
  /** What the icon is read out as, and its tooltip */
  label: string;
  url: string;
}

/**
 * A phone number from the feed as a link to call or text it. The number is
 * shown behind an icon, so it is in the label ("843-345-8837" reads "Call or
 * text (843) 345-8837") for the man on a computer, where the link can't dial.
 * Nothing for anything that isn't a whole number.
 */
export function phoneLink(phone: string|null|undefined): ContactLink|null {
  const text = (phone ?? '').trim();
  const us = /^(\d{3})-(\d{3})-(\d{4})$/.exec(text);
  if (us) {
    return {kind: 'phone', label: `Call or text (${us[1]}) ${us[2]}-${us[3]}`, url: `tel:+1${us[1]}${us[2]}${us[3]}`};
  }
  return /^\+\d{8,15}$/.test(text) ? {kind: 'phone', label: `Call or text ${text}`, url: `tel:${text}`} : null;
}

/**
 * An address from the feed as a link to write to it. Like a number it sits
 * behind an icon, so it is in the label too. Only one plain address: in a
 * mailto: link a "?" or a second address would mean something.
 */
export function emailLink(email: string|null|undefined): ContactLink|null {
  const text = (email ?? '').trim();
  if (!/^[\w.+-]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(text)) return null;
  return {kind: 'email', label: `Email ${text}`, url: `mailto:${text}`};
}

/** Only ever link to a web page (never a javascript: or data: URL from the feed) */
const isWebUrl = (url: string|null|undefined): url is string => /^https?:\/\//i.test(url ?? '');

/**
 * The links in the order they are shown: website, email, phone, then social
 * accounts. For a workout, pass its AO's own phone and email in place of the
 * region's where the AO lists them.
 */
export function contactLinks(contact: RegionContact|null|undefined): ContactLink[] {
  const web: ContactLink[] = [
    {kind: 'website', label: 'Website', url: contact?.website},
    {kind: 'x', label: 'X', url: contact?.twitter},
    {kind: 'facebook', label: 'Facebook', url: contact?.facebook},
    {kind: 'instagram', label: 'Instagram', url: contact?.instagram},
  ];
  // a region that lists its Facebook page as its website doesn't need it twice
  const seen = new Set<string>();
  const links = web.filter(link => {
    if (!isWebUrl(link.url) || seen.has(link.url)) return false;
    seen.add(link.url);
    return true;
  });
  const direct = [emailLink(contact?.email), phoneLink(contact?.phone)].filter((link): link is ContactLink => !!link);
  links.splice(links[0]?.kind === 'website' ? 1 : 0, 0, ...direct);
  return links;
}
