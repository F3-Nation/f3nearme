/**
 * Ways to reach a region: its website, phone and social accounts, as links.
 * From regions.json, which only has what a region has listed with F3 Nation,
 * so the list is often short and sometimes empty.
 */
import type {RegionContact} from '../pages/nearby/nearby.page';

export interface ContactLink {
  /** Which icon stands for it */
  kind: 'website'|'phone'|'facebook'|'instagram'|'x';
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

/** Only ever link to a web page (never a javascript: or data: URL from the feed) */
const isWebUrl = (url: string|null|undefined): url is string => /^https?:\/\//i.test(url ?? '');

/**
 * A region's links in the order they are shown: website, phone, then social
 * accounts. `phone` is the number to use where it isn't the region's own (a
 * workout's AO may list one).
 */
export function contactLinks(
    contact: RegionContact|null|undefined, fallbackWebsite = '', phone: string|null|undefined = contact?.phone):
    ContactLink[] {
  const web: ContactLink[] = [
    {kind: 'website', label: 'Website', url: contact?.website || fallbackWebsite},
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
  const call = phoneLink(phone);
  if (call) links.splice(links[0]?.kind === 'website' ? 1 : 0, 0, call);
  return links;
}
