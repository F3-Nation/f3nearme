/**
 * Ways to reach a region: its website and social accounts, as links. From
 * regions.json, which only has what a region has listed with F3 Nation, so
 * the list is often short and sometimes empty.
 */
import type {RegionContact} from '../pages/nearby/nearby.page';

export interface ContactLink {
  label: string;
  url: string;
}

/**
 * A phone number from the feed as a link to call or text it: "843-345-8837"
 * reads "(843) 345-8837". Nothing for anything that isn't a whole number.
 */
export function phoneLink(phone: string|null|undefined): ContactLink|null {
  const text = (phone ?? '').trim();
  const us = /^(\d{3})-(\d{3})-(\d{4})$/.exec(text);
  if (us) return {label: `(${us[1]}) ${us[2]}-${us[3]}`, url: `tel:+1${us[1]}${us[2]}${us[3]}`};
  return /^\+\d{8,15}$/.test(text) ? {label: text, url: `tel:${text}`} : null;
}

/** Only ever link to a web page (never a javascript: or data: URL from the feed) */
const isWebUrl = (url: string|null|undefined): url is string => /^https?:\/\//i.test(url ?? '');

export function contactLinks(contact: RegionContact|null|undefined, fallbackWebsite = ''): ContactLink[] {
  const links: ContactLink[] = [
    {label: 'Website', url: contact?.website || fallbackWebsite},
    {label: 'Facebook', url: contact?.facebook},
    {label: 'Instagram', url: contact?.instagram},
    {label: 'X', url: contact?.twitter},
  ];
  // a region that lists its Facebook page as its website doesn't need it twice
  const seen = new Set<string>();
  return links.filter(link => {
    if (!isWebUrl(link.url) || seen.has(link.url)) return false;
    seen.add(link.url);
    return true;
  });
}
