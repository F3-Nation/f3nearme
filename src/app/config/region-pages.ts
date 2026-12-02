/**
 * Region pages: a page of its own for a group of F3 regions, at a short URL
 * (/boise). A trial, for now: only the places listed here have one, and
 * nothing in the app links to them. They're reached by typing the URL.
 */
export interface RegionPage {
  /** The URL: /boise */
  slug: string;
  title: string;
  /** One line under the title */
  blurb: string;
  /** The F3 Nation regions it covers, as named in the workout data */
  regions: string[];
  /** Used when none of its regions lists a website with F3 Nation */
  website?: string;
  email?: string;
}

export const REGION_PAGES: RegionPage[] = [
  {
    slug: 'boise',
    title: 'F3 Boise',
    blurb: 'Free, peer-led workouts for men across the Treasure Valley. Open to all men, held outdoors, rain or shine.',
    regions: ['City of Trees', 'Settlers', 'High Desert', 'Canyon'],
    website: 'https://f3boise.com',
    // the address the Boise workouts' own notes give for questions
    email: 'commz@f3boise.com',
  },
];
