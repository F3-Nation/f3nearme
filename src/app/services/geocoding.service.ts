import {Injectable} from '@angular/core';

/** A place the user can point a trip at */
export interface GeocodeResult {
  /** Short, human label ("Charlotte, NC") */
  label: string;
  /** The full matched address */
  placeName: string;
  lat: number;
  long: number;
}

interface NominatimResult {
  display_name: string;
  lat: string;
  lon: string;
  name?: string;
  address?: Record<string, string>;
}

interface PhotonFeature {
  properties: Record<string, string>;
  geometry: {coordinates: [number, number]};
}

/**
 * Address lookup on OpenStreetMap data, free and keyless, from two services:
 *
 * - {@link suggest}: Photon, a geocoder built for search-as-you-type. This is
 *   what runs while the user types.
 * - {@link search}: Nominatim, the more thorough matcher. Its usage policy
 *   forbids per-keystroke autocomplete and asks for at most one request a
 *   second, so it only runs on an explicit submit (Enter).
 */
@Injectable({providedIn: 'root'})
export class GeocodingService {
  private lastRequestAt = 0;

  /** Places matching what's been typed so far; safe to call as the user types */
  async suggest(query: string, limit = 6): Promise<GeocodeResult[]> {
    const q = query.trim();
    if (q.length < 3) {return [];}

    const url = new URL('https://photon.komoot.io/api/');
    url.searchParams.set('q', q);
    url.searchParams.set('limit', `${limit}`);
    url.searchParams.set('lang', 'en');

    const response = await fetch(url.toString(), {headers: {Accept: 'application/json'}});
    if (!response.ok) {
      throw new Error(`Address lookup failed (${response.status})`);
    }
    const {features} = await response.json() as {features?: PhotonFeature[]};
    const seen = new Set<string>();
    return (features ?? []).map(photonResult)
        .filter(r => Number.isFinite(r.lat) && Number.isFinite(r.long))
        // the same building often comes back once per OSM object
        .filter(r => !seen.has(r.placeName) && !!seen.add(r.placeName));
  }

  /**
   * A US ZIP code, from Zippopotam (free, keyless). The general geocoder
   * answers a bare five digits with postcodes from all over the world.
   */
  async zip(code: string): Promise<GeocodeResult[]> {
    const response = await fetch(`https://api.zippopotam.us/us/${encodeURIComponent(code.trim())}`);
    if (response.status === 404) {return [];}
    if (!response.ok) {
      throw new Error(`ZIP lookup failed (${response.status})`);
    }
    const body = await response.json() as {places?: Array<Record<string, string>>};
    return (body.places ?? []).map(place => {
      const label = `${place['place name']}, ${place['state abbreviation']} ${code.trim()}`;
      return {label, placeName: label, lat: Number(place['latitude']), long: Number(place['longitude'])};
    }).filter(r => Number.isFinite(r.lat) && Number.isFinite(r.long)).slice(0, 1);
  }

  async search(query: string): Promise<GeocodeResult[]> {
    const q = query.trim();
    if (q.length < 3) {return [];}

    // pace requests to the policy's one-per-second
    const wait = this.lastRequestAt + 1000 - Date.now();
    if (wait > 0) {await new Promise(resolve => setTimeout(resolve, wait));}
    this.lastRequestAt = Date.now();

    const url = new URL('https://nominatim.openstreetmap.org/search');
    url.searchParams.set('format', 'jsonv2');
    url.searchParams.set('limit', '6');
    url.searchParams.set('addressdetails', '1');
    url.searchParams.set('q', q);

    const response = await fetch(url.toString(), {headers: {Accept: 'application/json'}});
    if (!response.ok) {
      throw new Error(`Address lookup failed (${response.status})`);
    }
    const results = await response.json() as NominatimResult[];
    return results.map(r => ({
      label: shortLabel(r),
      placeName: r.display_name,
      lat: Number(r.lat),
      long: Number(r.lon),
    })).filter(r => Number.isFinite(r.lat) && Number.isFinite(r.long));
  }
}

/** Photon's address parts as a short label and a full one-line address */
function photonResult(feature: PhotonFeature): GeocodeResult {
  const p = feature.properties ?? {};
  const street = p['street'] ? [p['housenumber'], p['street']].filter(Boolean).join(' ') : '';
  const locality = p['city'] || p['town'] || p['village'] || p['county'];
  const lead = p['name'] || street || locality || p['state'] || p['country'] || '';
  const [long, lat] = feature.geometry?.coordinates ?? [];
  return {
    label: unique([lead, locality, p['state']]).slice(0, 3).join(', '),
    placeName: unique([p['name'], street, locality, p['state'], p['postcode'], p['country']]).join(', '),
    lat,
    long,
  };
}

const unique = (parts: Array<string|undefined>): string[] =>
    parts.filter((part, index) => !!part && parts.indexOf(part) === index);

/** "Charlotte, NC" style label from the address parts, falling back to the name */
function shortLabel(r: NominatimResult): string {
  const a = r.address ?? {};
  const locality = a.city || a.town || a.village || a.hamlet || a.municipality || a.county;
  const state = a['ISO3166-2-lvl4']?.split('-')[1] || a.state;
  const street = a.house_number && a.road ? `${a.house_number} ${a.road}` : a.road;
  const parts = [r.name && r.name !== locality ? r.name : street, locality, state]
      .filter(Boolean);
  if (parts.length === 0) {return r.display_name.split(',').slice(0, 2).join(',').trim();}
  return parts.join(', ');
}
