import {Component, ElementRef, OnDestroy, OnInit, ViewChild} from '@angular/core';
import {ActivatedRoute, Router} from '@angular/router';
import {ActionSheetController, IonContent, Platform, ToastController} from '@ionic/angular';
import {Subscription} from 'rxjs';
import {BdMapComponent, MapPin, MapPoint} from 'src/app/components/bd-map/bd-map.component';
import {openDirections} from 'src/app/util/external-links';
import {BeatdownService} from '../../services/beatdown.service';
import {SavedLocationService} from '../../services/saved-location.service';
import {GeocodeResult, GeocodingService} from '../../services/geocoding.service';
import {startMinutes} from 'src/app/util/exceptions';
import {milesBetween} from 'src/app/util/geo';
import {Occurrence, occurrenceOn, pinTime, startLabel, TimeParts, timeParts, typeLabel, TypeTone, typeTone} from 'src/app/util/workouts';

export interface Beatdown {
  id: string;
  dayOfWeek: string;
  // One-time events (convergences, CSAUPs...) only: the single date
  // (YYYY-MM-DD) it happens on. dayOfWeek is '' for these.
  date?: string;
  timeString: string;
  type: string;
  region: string;
  website: string;
  notes: string;
  name: string;
  address: string;
  lat: number;
  long: number;
  milesFromMe: number;
  // A number to call or text about this workout, where its AO has listed one
  // with F3 Nation ("843-345-8837", or "+" and the digits outside the US)
  phone?: string;
  // An address to write to about it, likewise its AO's own
  email?: string;
  // Next occurrence's date (YYYY-MM-DD), planned Q, and HC count from the
  // F3 calendar — only present when someone has signed up
  nextDate?: string;
  nextQ?: string;
  hcCount?: number;
  // Who has the Q on later dates, keyed by date (YYYY-MM-DD), where someone
  // has signed up: from the F3 calendar, or the Boise regions' Q line-up
  upcomingQs?: Record<string, string>;
  // Occurrences the region closed or moved to another time, keyed by date
  // (YYYY-MM-DD) — only the next 30 days, only when there's an exception
  exceptions?: Record<string, InstanceException>;
  lastUpdated?: Date;
  deleted?: boolean;
  deletedAt?: Date;
}

export interface InstanceException {
  status: 'closed' | 'different-time' | 'different-place';
  timeString?: string;  // the overridden time, different-time only
  // where it meets on this date, when that isn't the usual spot
  address?: string;
  lat?: number;
  long?: number;
}

/** How to reach a region: its website, email, phone and social accounts (regions.json) */
export interface RegionContact {
  website?: string;
  email?: string;
  phone?: string;
  twitter?: string;
  facebook?: string;
  instagram?: string;
  logo?: string;
}

interface Day {
  daysFromToday: number;  // 0 for today, 1 tomorrow, etc
  dateDisplay: string;    // Today, Tomorrow, Wednesday, "Mon, Jul 12", etc
  sub: string;            // the date beside a relative name: "Wed, Dec 2" / "Dec 3"
  weekdayShort: string;   // Wed
  dateISO: string;        // YYYY-MM-DD, to match against Beatdown.nextDate
  beatdowns: Beatdown[];  // the beatdowns ordered by distance from you
  rows: Row[];            // the same beatdowns, ready to draw
}

/** One card in the list: a beatdown as it happens on one day */
interface Row {
  key: string;            // unique per beatdown per day
  bd: Beatdown;
  day: Day;
  occ: Occurrence;        // closed / time change / Q / HC for this day
  time: TimeParts;
  startLabel: string;     // "5:30 AM"
  usualStart: string;     // the struck-through usual time on a time change
  type: string;
  tone: TypeTone;
  aria: string;
}

interface Coords {
  latitude: number;
  longitude: number;
}

interface RegionCity {
  city: string;
  regions: string[];
  lat: number;
  long: number;
  distance?: number;  // Distance from current location
}

/** A region as the search box offers it: every workout it runs, wherever they are */
interface RegionInfo {
  name: string;
  count: number;
  /** the middle of its workouts */
  lat: number;
  long: number;
  /** a city it meets in, to tell two same-named regions apart */
  where: string;
  distance?: number;
}

/** One row under the search box */
interface Suggestion {
  kind: 'me'|'region'|'city'|'workout'|'place'|'text';
  title: string;
  sub: string;
  region?: RegionInfo;
  city?: RegionCity;
  bd?: Beatdown;
  place?: GeocodeResult;
}

const SUGGESTION_HEADINGS: Record<Suggestion['kind'], string> = {
  me: '',
  region: 'Regions',
  city: 'Cities',
  workout: 'Workouts & events',
  place: 'Places',
  text: '',
};

/** How many of each kind the search box offers */
const MAX_REGION_SUGGESTIONS = 4;
const MAX_CITY_SUGGESTIONS = 4;
const MAX_WORKOUT_SUGGESTIONS = 5;
const MAX_PLACE_SUGGESTIONS = 5;
/** With nothing typed yet: the closest cities */
const MAX_NEARBY_CITY_SUGGESTIONS = 6;
/** How long to wait after the last keystroke before looking up addresses */
const PLACE_LOOKUP_DEBOUNCE_MS = 350;
/** Addresses further than this from every workout aren't offered */
const PLACE_MAX_MILES_FROM_A_WORKOUT = 50;
/** Ask for more than we show: many answers are far from any workout */
const PLACE_LOOKUP_LIMIT = 12;
const CITY_AND_STATE = /^[A-Za-z][A-Za-z .'-]+, [A-Z]{2}$/;
/** localStorage: the place picked last, for when location is off */
const ZIP_CODE = /^\d{5}$/;

/** Lowercase, punctuation to spaces: "Charleston, SC" and "charleston sc" compare equal */
const normalize = (text: string | null | undefined): string =>
    (text ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

const joinParts = (...parts: string[]): string => parts.filter(Boolean).join(' · ');
const milesAway = (distance?: number): string =>
    distance >= 0 ? `${distance.toFixed(distance < 10 ? 1 : 0)} mi away` : '';

const MILES_OPTIONS = [10, 20, 30, 50, 100];
const DEFAULT_LIMIT = 30;

const MIN_FILTER_TEXT_LENGTH = 3;

/** The type chips: "All", the most common few nearby, and one-time events */
const ALL_TYPES = 'All';
const EVENTS_TYPE = 'Events';
const MAX_TYPE_CHIPS = 4;
/** More pins than this just paints the map solid */
const MAX_PINS = 250;
/** The list and the map sit side by side from this width up */
const WIDE_SCREEN = '(min-width: 900px)';
/** Ask the device up to this many times before giving up */
const LOCATION_MAX_TRIES = 3;
/** After a refusal that may just be iOS still asking about the browser app */
const LOCATION_DENIED_RETRY_MS = 2500;

/** Has this site itself been refused location (as far as the browser will say)? */
const siteDeniedLocation = async (): Promise<boolean> => {
  try {
    return (await navigator.permissions.query({name: 'geolocation'})).state === 'denied';
  } catch {
    return false;
  }
};

/** How long to wait for a rough location, then for the GPS, before giving up */
const LOCATION_TIMEOUT_MS = 10 * 1000;
const LOCATION_RETRY_TIMEOUT_MS = 20 * 1000;
/** A fix this recent is as good as a new one for finding what's nearby */
const LOCATION_MAX_AGE_MS = 5 * 60 * 1000;
/** localStorage: the full map's search controls were folded away */
const HEADER_COLLAPSED_KEY = 'mapHeaderCollapsed';

const loadHeaderCollapsed = (): boolean => {
  try {
    return localStorage.getItem(HEADER_COLLAPSED_KEY) === '1';
  } catch {
    return false;
  }
};

const DAYS = [
  'sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'
];

const STATE_MAP = {
  'alabama': 'AL', 'alaska': 'AK', 'arizona': 'AZ', 'arkansas': 'AR', 'california': 'CA',
  'colorado': 'CO', 'connecticut': 'CT', 'delaware': 'DE', 'florida': 'FL', 'georgia': 'GA',
  'hawaii': 'HI', 'idaho': 'ID', 'illinois': 'IL', 'indiana': 'IN', 'iowa': 'IA',
  'kansas': 'KS', 'kentucky': 'KY', 'louisiana': 'LA', 'maine': 'ME', 'maryland': 'MD',
  'massachusetts': 'MA', 'michigan': 'MI', 'minnesota': 'MN', 'mississippi': 'MS', 'missouri': 'MO',
  'montana': 'MT', 'nebraska': 'NE', 'nevada': 'NV', 'new hampshire': 'NH', 'new jersey': 'NJ',
  'new mexico': 'NM', 'new york': 'NY', 'north carolina': 'NC', 'north dakota': 'ND', 'ohio': 'OH',
  'oklahoma': 'OK', 'oregon': 'OR', 'pennsylvania': 'PA', 'rhode island': 'RI', 'south carolina': 'SC',
  'south dakota': 'SD', 'tennessee': 'TN', 'texas': 'TX', 'utah': 'UT', 'vermont': 'VT',
  'virginia': 'VA', 'washington': 'WA', 'west virginia': 'WV', 'wisconsin': 'WI', 'wyoming': 'WY',
  'district of columbia': 'DC'
};

@Component({
  selector: 'app-nearby',
  templateUrl: 'nearby.page.html',
  styleUrls: ['nearby.page.scss']
})
export class NearbyPage implements OnInit, OnDestroy {
  @ViewChild(BdMapComponent) map?: BdMapComponent;
  @ViewChild(IonContent) content?: IonContent;
  @ViewChild('searchInput') searchInput?: ElementRef<HTMLInputElement>;
  @ViewChild('mapCard') mapCard?: ElementRef<HTMLElement>;

  allBDs: Beatdown[];
  nearbyMap = new Map<string, Beatdown[]>;
  /** Where the next loadOneWeek starts, in days from today (null: from the top) */
  private nextDayOffset: number | null = null;

  days: Day[];
  limit = this.loadLimit();
  showRegion = false;
  /** A free-text search of the workouts within range */
  filterText: string;
  /** A picked region: show all of its workouts, however far apart */
  regionFilter: string | null = null;
  /** A picked address, city or ZIP code from the address lookup */
  selectedPlace: GeocodeResult | null = null;

  // The search box
  /** What's typed in the box while it's open */
  query = '';
  searchOpen = false;
  suggestions: Suggestion[] = [];
  /** The row Enter would pick */
  activeIndex = 0;
  // The location picker
  whereOpen = false;
  whereQuery = '';
  whereSuggestions: Suggestion[] = [];
  whereActiveIndex = 0;
  placesLoading = false;
  private places: GeocodeResult[] = [];
  private placeTimer: ReturnType<typeof setTimeout> | null = null;
  private placeLookup: Promise<void> | null = null;
  private placeSeq = 0;
  private regions: RegionInfo[] = [];
  /** Each workout's name, normalized once for matching as you type */
  private nameIndex: Array<{bd: Beatdown; key: string}> = [];

  /** The day pills: the first week's days that have a workout */
  dayPills: Day[] = [];
  /** The picked day (YYYY-MM-DD), or null for every day */
  dayFilter: string | null = null;
  /** `days`, narrowed to the picked day */
  visibleDays: Day[] = [];
  typeOptions: string[] = [];
  typeFilter = ALL_TYPES;
  /** The closest workout on the first day there is one */
  hero: Row | null = null;
  /** The highlighted card, and its pin on the map */
  selected: Row | null = null;
  selectedPinId: string | null = null;
  pins: MapPin[] = [];
  mapFitKey = '';
  /** Phones only: the map fills the screen (the Map tab, or "Full map") */
  mapOpen = false;
  /** The map's card was closed: don't pick another workout until a pin or card is tapped */
  private cardDismissed = false;
  /** Phones, full map: the search controls are folded away to give the map the room */
  headerCollapsed = loadHeaderCollapsed();

  private rowByPin = new Map<string, Row>();
  private readonly subs = new Subscription();

  myLocation: Coords | null = null;
  selectedLocation: Coords | null = null;
  locationFailure = false;
  /** The device was asked where it is and couldn't or wouldn't say */
  private deviceLocationOff = false;
  /** The prompt's "Use my device location" button is waiting on the browser */
  locating = false;
  /** ...and the browser said no again */
  locationRetryFailed = false;
  /** Counts location requests, so an answer to an earlier one is ignored */
  private locationRequest = 0;
  /** The last failure was a refusal (not a fix that never arrived) */
  locationDenied = false;
  /** "Use my device location" was picked: if it fails, say so rather than quietly going back */
  private askedForDeviceLocation = false;
  locationHelpLink = this.getLocationHelpLink();

  cities: RegionCity[] = [];
  selectedCity: RegionCity | null = null;

  constructor(
      private readonly beatdownService: BeatdownService,
      private readonly actionSheetController: ActionSheetController,
      private readonly platform: Platform,
      private readonly route: ActivatedRoute,
      private readonly router: Router,
      private readonly geocoding: GeocodingService,
      private readonly savedLocation: SavedLocationService,
      private readonly toastCtrl: ToastController,
  ) {}

  ngOnInit() {
    this.subs.add(this.route.queryParamMap.subscribe(params => {
      const open = params.get('view') === 'map';
      if (open !== this.mapOpen) {
        this.mapOpen = open;
        // the full map doesn't scroll; don't carry the list's scroll position into it
        if (open) void this.content?.scrollToTop(0);
        // the map just changed size; frame it for the new shape
        setTimeout(() => this.map?.recenter(), 60);
      }
    }));
    // the account held a place picked on another device: use it if we're still asking
    this.subs.add(this.savedLocation.arrived$.subscribe(() => {
      if (this.deviceLocationOff && !this.selectedLocation) this.restoreSavedScope();
    }));
    this.setMyLocation();
    this.loadBeatdowns();
  }

  ngOnDestroy() {
    this.subs.unsubscribe();
    clearTimeout(this.placeTimer);
  }

  /** The address link: the phone's map app rather than a browser sheet. */
  openDirections(event: Event, row: Row) {
    event.preventDefault();
    event.stopPropagation();
    // to where it meets that day, which a one-off move makes somewhere else
    openDirections(row.occ.lat, row.occ.long);
  }

  get filterTooShort(): boolean {
    return this.filterText && this.filterText?.length < MIN_FILTER_TEXT_LENGTH;
  }

  get emptyText(): string {
    if (this.filterTooShort) {
      return `Your filter needs to be at least ${
          MIN_FILTER_TEXT_LENGTH} characters`;
    }

    if (this.filterText && this.regionFilter) return `No F3 workouts in ${this.regionFilter} matching "${this.filterText}"`;
    if (this.filterText) return `No F3 workouts within ${this.limit} miles matching "${this.filterText}"`;
    if (this.regionFilter) return `No upcoming F3 workouts in ${this.regionFilter}`;
    return `No F3 workouts within ${this.limit} miles of ${this.selectedPlace || this.selectedCity ? 'there' : 'your location'}`;
  }

  /**
   * Load the beatdowns from Firestore
   */
  loadBeatdowns() {
    this.beatdownService.getNearbyBeatdowns().subscribe({
      next: (beatdowns) => {
        this.allBDs = beatdowns;
        this.nameIndex = beatdowns.map(bd => ({bd, key: normalize(bd.name)}));
        this.extractCities();
        this.setNearbyBeatdowns();
      },
      error: (error) => {
        console.error('Error loading beatdowns:', error);
        // On error, clear beatdowns and show empty state
        this.allBDs = [];
        this.extractCities();
        this.setNearbyBeatdowns();
      }
    });
  }

  /**
   * Try to get the user's location
   */
  setMyLocation() {
    const request = ++this.locationRequest;
    if (!navigator.geolocation) {
      this.onGeolocationFailure();
      return;
    }
    // A rough, recent fix is all "what's near me" needs, and it comes back
    // fast. Asking for a fresh GPS fix within 5 seconds (as this used to)
    // regularly ran out on phones, and running out looked the same as being
    // refused: people allowed the prompt and were still told their location
    // wasn't shared.
    const attempt = (tries: number, deniedBefore: boolean) => {
      const succeed = (position: GeolocationPosition) => {
        if (request === this.locationRequest) this.onGeolocationSuccess(position);
      };
      const fail = async (failure: GeolocationPositionError) => {
        if (request !== this.locationRequest) return;
        const denied = failure.code === failure.PERMISSION_DENIED;
        if (tries >= LOCATION_MAX_TRIES || (denied && deniedBefore) || (denied && await siteDeniedLocation())) {
          this.onGeolocationFailure(failure);
          return;
        }
        // On an iPhone, a browser other than Safari asks twice: iOS asks for
        // the browser app, then the browser asks for this site. The first
        // request is turned down (or left waiting) while the iOS question is
        // still up, and the site's own question never appears. Ask once more
        // after a pause, by which time the first one has been answered.
        if (denied) await new Promise(resolve => setTimeout(resolve, LOCATION_DENIED_RETRY_MS));
        if (request === this.locationRequest) attempt(tries + 1, denied);
      };
      try {
        navigator.geolocation.getCurrentPosition(succeed, fail, {
          // no quick answer the first time: wait longer, and let the GPS have a go
          enableHighAccuracy: tries > 1,
          timeout: tries > 1 ? LOCATION_RETRY_TIMEOUT_MS : LOCATION_TIMEOUT_MS,
          maximumAge: LOCATION_MAX_AGE_MS,
        });
      } catch (error) {
        console.error('Error getting location:', error);
        this.onGeolocationFailure();
      }
    };
    attempt(1, false);
  }

  /**
   * Handle successfully getting the user's location
   */
  onGeolocationSuccess(position: GeolocationPosition) {
    const {latitude, longitude} = position.coords;
    this.myLocation = {latitude, longitude};
    this.locating = false;
    this.locationRetryFailed = false;
    this.deviceLocationOff = false;
    this.askedForDeviceLocation = false;
    // a place picked while the browser was still thinking stays picked
    if (!this.explicitScope) this.selectedLocation = {latitude, longitude};
    this.locationFailure = false;
    setTimeout(() => {
      this.extractCities();
      this.setNearbyBeatdowns();
    });
  }

  /**
   * Handle being unable to load the user's location
   */
  onGeolocationFailure(failure?: GeolocationPositionError) {
    // refused outright, as opposed to allowed but no fix came back in time
    this.locationDenied = !failure || failure.code === 1;
    this.myLocation = null;
    // asked for by the button on the prompt, and still no luck
    this.locationRetryFailed = this.locating;
    this.locating = false;
    this.deviceLocationOff = true;
    const asked = this.askedForDeviceLocation;
    this.askedForDeviceLocation = false;
    // a place picked while the browser was still thinking stays picked, and
    // now that we know the device won't say where it is, is remembered
    if (this.explicitScope) {
      this.saveScope();
    } else {
      this.locationFailure = true;
      this.selectedLocation = null;
      // rather than guess, ask where to look, unless they told us last time
      if (!this.restoreSavedScope()) {
        this.days = [];
        this.refreshView();
      } else if (asked) {
        // they asked for the device's location and got the old place back: say why
        void this.explainNoDeviceLocation();
      }
    }
  }

  /**
   * Filter down to the nearby beatdowns and set the data in the app
   */
  setNearbyBeatdowns() {
    // no-op if we don't have beatdowns or a selected location
    if (!this.selectedLocation || !this.allBDs) return;

    // don't try to build up the days with too small of a filter text for
    // performance reasons
    if (this.filterTooShort) {
      this.days = [];
      return;
    }

    const regionSet = new Set<string>();
    this.nearbyMap = new Map<string, Beatdown[]>();
    this.days = [];

    const origin = this.origin;
    const matchesText = this.textMatcher(this.filterText);

    // filter down to the bds within N miles (as the crow flies)
    const inRange = this.allBDs.filter(bd => {
      const dist = this.distance(
          bd.lat,
          bd.long,
          this.selectedLocation.latitude,
          this.selectedLocation.longitude,
      );

      // miles are from you, or from the address you searched
      if (origin) {
        bd.milesFromMe = this.distance(bd.lat, bd.long, origin.latitude, origin.longitude);
      }

      // a region shows whole; anything else stays within range of you
      const inScope = this.regionFilter ? bd.region === this.regionFilter : dist < this.limit;
      return inScope && (!this.filterText || matchesText(bd));
    });

    // the type chips come from what's actually around; the chosen one then
    // narrows the list
    this.typeOptions = this.buildTypeOptions(inRange);
    if (!this.typeOptions.includes(this.typeFilter)) this.typeFilter = ALL_TYPES;
    const nearby = inRange.filter(bd => this.matchesType(bd));

    // sort the bds by distance from your location if using my location,
    // otherwise sort by time and then alphabetically
    if (origin) {
      nearby.sort((a, b) => a.milesFromMe - b.milesFromMe);
    } else {
      nearby.sort((a, b) => this.compareByTime(a, b));
    }

    // weekly workouts are keyed by weekday, one-time events by their date
    nearby.forEach(bd => {
      const key = bd.date ?? bd.dayOfWeek;
      const bds = this.nearbyMap.get(key) ?? [];
      bds.push(bd);
      regionSet.add(bd.region);
      this.nearbyMap.set(key, bds);
    });

    // only show region info if there are multiple regions displayed
    this.showRegion = regionSet.size > 1;

    // now that we have the sorted filtered list we care about, build out
    // the schedule of days. Where the only thing nearby is a one-time event
    // a few weeks out, keep going until it shows.
    this.nextDayOffset = null;
    for (let week = 0; week < 6 && this.days.length === 0; week++) {
      this.loadOneWeek();
      if (!nearby.some(bd => bd.date)) break;
    }

    this.dayPills = this.days.slice(0, 6);
    if (!this.dayPills.some(d => d.dateISO === this.dayFilter)) this.dayFilter = null;
    this.mapFitKey = [
      this.selectedLocation.latitude, this.selectedLocation.longitude, this.limit,
      this.filterText ?? '', this.regionFilter ?? '', this.typeFilter,
    ].join('|');
    this.refreshView();
  }

  /**
   * Load in 7 days at a time, can infinite scroll
   */
  loadOneWeek($event?: any) {
    // handle this being an ionic scroll event
    const ionicScrollEvent = $event as {target: {complete: Function}};

    // determine the day to start on
    const today = new Date();
    const todayDay = today.getDay();  // 4 = Wednesday
    // pick up where the last load stopped; if we're past noon, don't show
    // today's BDs any longer
    const daysFromToday = this.nextDayOffset ?? (today.getHours() >= 12 ? 1 : 0);
    this.nextDayOffset = daysFromToday + 7;

    // load in the next 7 days
    for (let i = daysFromToday; i < daysFromToday + 7; i++) {
      // add on todayDay to ensure we're picking the correct day to display
      const dayOfWeek = DAYS[(todayDay + i) % 7];
      const dateISO = this.toLocalISO(this.addDays(today, i));
      // one-time events on this date lead the day so they aren't buried
      // under the weekly schedule
      const oneTime = this.nearbyMap.get(dateISO) ?? [];
      let weekly = this.nearbyMap.get(dayOfWeek) ?? [];

      // only build up days that have beatdowns
      if (oneTime.length + weekly.length > 0) {
        const dateDisplay = this.getDateDisplay(today, i);
        // a time change moves that day's card to its new slot (distance
        // ordering doesn't care about time)
        if (!this.origin &&
            weekly.some(bd => bd.exceptions?.[dateISO]?.status === 'different-time')) {
          weekly = [...weekly].sort((a, b) => this.compareByTime(a, b, dateISO));
        }

        const date = this.addDays(today, i);
        const short = date.toLocaleDateString(undefined, {month: 'short', day: 'numeric'});
        const weekday = date.toLocaleDateString(undefined, {weekday: 'short'});
        const day: Day = {
          daysFromToday: i,
          dateDisplay,
          sub: i <= 1 ? `${weekday}, ${short}` : (i < 7 ? short : ''),
          weekdayShort: weekday,
          dateISO,
          beatdowns: [...oneTime, ...weekly],
          rows: [],
        };
        day.rows = day.beatdowns.map(bd => this.buildRow(bd, day));
        this.days.push(day);
      }
    }

    // if this was an ionic scroll event, complete it
    if (ionicScrollEvent) {
      ionicScrollEvent.target.complete();
      this.refreshView();
    }
  }

  /** Everything a card shows for a beatdown on one day */
  private buildRow(bd: Beatdown, day: Day): Row {
    const occ = occurrenceOn(bd, day.dateISO);
    const label = startLabel(occ.timeString);
    return {
      key: `${bd.id}|${day.dateISO}`,
      bd,
      day,
      occ,
      time: timeParts(occ.timeString),
      startLabel: label,
      usualStart: occ.timeChanged ? startLabel(bd.timeString) : '',
      type: typeLabel(bd.type),
      tone: bd.date ? 'event' : typeTone(bd.type),
      aria: `${bd.name}, ${day.dateDisplay} ${label}${occ.closed ? ', closed this day' : ''}`,
    };
  }

  /**
   * Re-derive what's on screen from `days`: the picked day's cards, the
   * closest-workout banner, the selection and the map pins.
   */
  private refreshView() {
    const days = this.days ?? [];
    this.visibleDays = this.dayFilter ? days.filter(d => d.dateISO === this.dayFilter) : days;

    // One-time events lead a day's list so they aren't buried, which makes
    // the first card not always the nearest one. Where distances are known,
    // "closest" has to mean the fewest miles.
    const open = (rows: Row[]) => {
      const on = rows.filter(row => !row.occ.closed);
      if (!this.origin) return on[0];
      return on.reduce<Row | undefined>(
          (best, row) => !best || row.bd.milesFromMe < best.bd.milesFromMe ? row : best, undefined);
    };
    // a search reaches the whole country, so "closest" no longer describes it
    this.hero = this.filterText ? null : (days.map(d => open(d.rows)).find(Boolean) ?? null);

    // cards are rebuilt on every search, so re-find the selected one by key
    const rows = this.visibleDays.reduce((all, d) => all.concat(d.rows), [] as Row[]);
    const previous = this.selected?.key;
    // a phone's map starts clear: its card only comes up for a tapped pin
    const pickOne = !this.cardDismissed && window.matchMedia(WIDE_SCREEN).matches;
    // like the banner: the closest one on the first day that has any
    const firstUp = () => this.visibleDays.map(d => open(d.rows)).find(Boolean);
    this.selected = rows.find(row => row.key === previous) ?? (pickOne ? firstUp() : null) ?? null;

    this.buildPins();
  }

  /**
   * One pin per location, labeled with the soonest start time there. The
   * selected card's location carries its name instead.
   */
  private buildPins() {
    const byLocation = new Map<string, {pin: MapPin; miles: number}>();
    this.rowByPin = new Map<string, Row>();
    const center = this.selectedLocation;
    const locationOf = (row: Row) => `${row.occ.lat},${row.occ.long}`;

    for (const day of this.visibleDays) {
      for (const row of day.rows) {
        const location = locationOf(row);
        if (row.occ.closed || byLocation.has(location)) continue;
        byLocation.set(location, {
          pin: this.pinFor(row, false),
          miles: center ? this.distance(row.occ.lat, row.occ.long, center.latitude, center.longitude) : 0,
        });
        this.rowByPin.set(row.key, row);
      }
    }

    // the selected card takes over the pin at its location
    this.selectedPinId = null;
    if (this.selected && !this.selected.occ.closed) {
      const entry = byLocation.get(locationOf(this.selected));
      if (entry) {
        this.rowByPin.delete(entry.pin.id);
        entry.pin = this.pinFor(this.selected, true);
        this.rowByPin.set(this.selected.key, this.selected);
        this.selectedPinId = this.selected.key;
      }
    }

    // closest first: the map frames the first few and draws the rest around them
    this.pins = Array.from(byLocation.values())
        .sort((a, b) => a.miles - b.miles)
        .slice(0, MAX_PINS)
        .map(entry => entry.pin);
  }

  private pinFor(row: Row, selected: boolean): MapPin {
    // across every day, a bare time doesn't say which morning: name the day.
    // With one day picked, the pill already does.
    const clock = pinTime(row.occ.timeString);
    const time = this.dayFilter ? clock : `${row.day.weekdayShort} ${clock}`;
    return {
      id: row.key,
      lat: row.occ.lat,
      long: row.occ.long,
      label: selected ? `${row.bd.name} · ${time}` : time,
      title: `${row.bd.name}, ${row.day.dateDisplay} ${row.startLabel}`,
      kind: row.bd.date ? 'event' : 'default',
    };
  }

  /** "All", then the most common types nearby, then one-time events if any */
  private buildTypeOptions(beatdowns: Beatdown[]): string[] {
    const counts = new Map<string, number>();
    for (const bd of beatdowns) {
      const type = typeLabel(bd.type);
      counts.set(type, (counts.get(type) ?? 0) + 1);
    }
    const common = Array.from(counts.entries())
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, MAX_TYPE_CHIPS)
        .map(([type]) => type);
    // a single type nearby leaves nothing to choose between
    const options = common.length > 1 ? [ALL_TYPES, ...common] : [ALL_TYPES];
    if (beatdowns.some(bd => bd.date)) options.push(EVENTS_TYPE);
    return options;
  }

  private matchesType(bd: Beatdown): boolean {
    if (this.typeFilter === ALL_TYPES) return true;
    if (this.typeFilter === EVENTS_TYPE) return !!bd.date;
    return typeLabel(bd.type) === this.typeFilter;
  }

  /** A day pill: narrow the list and the map to that day (null: every day) */
  pickDay(dateISO: string | null) {
    this.dayFilter = dateISO;
    this.refreshView();
    // a day's pins sit elsewhere than the week's; frame them
    setTimeout(() => this.map?.recenter());
  }

  pickType(type: string) {
    this.typeFilter = type;
    this.setNearbyBeatdowns();
  }

  /**
   * A card: on a wide screen it selects the workout (the map follows); on a
   * phone, where the map is only a preview, it opens the workout.
   */
  onCardClick(row: Row) {
    if (window.matchMedia(WIDE_SCREEN).matches) {
      this.select(row);
    } else {
      this.router.navigate(['/workout', row.bd.id]);
    }
  }

  /** A pin on the map: select its workout and bring its card into view */
  onPinSelect(pinId: string) {
    const row = this.rowByPin.get(pinId);
    if (!row) return;
    this.select(row);
    setTimeout(() => {
      if (window.matchMedia(WIDE_SCREEN).matches) {
        document.getElementById(`card-${row.key}`)?.scrollIntoView({block: 'nearest', behavior: 'smooth'});
      } else {
        // the card covers the bottom of a phone's map; slide the pin out from under it
        const card = this.mapCard?.nativeElement;
        const map = card?.parentElement;
        if (card && map) this.map?.reveal(60, map.clientHeight - card.offsetTop);
      }
    });
  }

  private select(row: Row) {
    this.selected = row;
    this.cardDismissed = false;
    this.buildPins();
  }

  /** The card's X: clear the map until another pin is tapped */
  dismissCard() {
    this.selected = null;
    this.cardDismissed = true;
    this.buildPins();
  }

  /** A tap on the bare map closes a phone's card, as it would a popup */
  onMapBackgroundClick() {
    if (this.selected && !window.matchMedia(WIDE_SCREEN).matches) this.dismissCard();
  }

  /** Phones, full map: fold the search controls away, or bring them back */
  toggleHeader() {
    this.headerCollapsed = !this.headerCollapsed;
    try {
      localStorage.setItem(HEADER_COLLAPSED_KEY, this.headerCollapsed ? '1' : '0');
    } catch {
      // private browsing: it just won't be remembered
    }
  }

  /** What the folded-away controls are set to: "Charleston · within 30 mi" */
  get scopeSummary(): string {
    return joinParts(this.whereLabel, this.unbounded ? '' : `within ${this.limit} mi`, this.searchLabel);
  }

  /** Phones: open the map full screen, or go back to the list */
  setMapOpen(open: boolean) {
    this.router.navigate([], {
      relativeTo: this.route,
      queryParams: {view: open ? 'map' : null},
      queryParamsHandling: 'merge',
    });
  }

  /** The banner's first line: "Closest beatdown tomorrow · Wed, Dec 2" */
  get heroEyebrow(): string {
    if (!this.hero) return '';
    const {dateDisplay, sub, daysFromToday} = this.hero.day;
    const when = daysFromToday <= 1 ? dateDisplay.toLowerCase() : (daysFromToday < 7 ? dateDisplay : `on ${dateDisplay}`);
    // without a location to measure from, the list runs by start time
    const lead = this.origin ? 'Closest' : 'First';
    return `${lead} beatdown ${when}${sub ? ` · ${sub}` : ''}`;
  }

  /** The marker distances run from: the searched address, else where you are (if known) */
  get homePoint(): MapPoint | null {
    const location = this.origin;
    return location ? {lat: location.latitude, long: location.longitude} : null;
  }

  /** The search radius ring, drawn around the place being searched */
  get ringCenter(): MapPoint | null {
    const location = this.selectedLocation;
    return location && !this.unbounded ? {lat: location.latitude, long: location.longitude} : null;
  }

  /** A region shows all of its workouts, however far apart: the radius doesn't apply */
  get unbounded(): boolean {
    return !!this.regionFilter;
  }

  /** A city or address was picked as "here", rather than the device's location */
  private get explicitScope(): boolean {
    return !!this.selectedPlace || !!this.selectedCity;
  }

  /** Where distances are measured from: the place you picked, else the device's location */
  get origin(): Coords | null {
    // a city, address or ZIP you picked is where you are, as far as distances go
    const picked = this.selectedPlace ?? this.selectedCity;
    return picked ? {latitude: picked.lat, longitude: picked.long} : this.userLocation;
  }

  // -------------------------------------------------------------------------
  // The search box: narrows what's listed, and never moves where you are
  // -------------------------------------------------------------------------

  /** What the closed box shows: the search in force */
  get searchLabel(): string {
    if (this.filterText) return this.filterText;
    return this.regionFilter ? `${this.regionFilter} region` : '';
  }

  get activeOptionId(): string | null {
    return this.searchOpen && this.suggestions[this.activeIndex] ? `find-option-${this.activeIndex}` : null;
  }

  headingFor(list: Suggestion[], index: number): string {
    const kind = list[index].kind;
    return index > 0 && list[index - 1].kind === kind ? '' : SUGGESTION_HEADINGS[kind];
  }

  openSearch() {
    if (this.searchOpen) return;
    // a text search can be edited; anything else starts fresh
    this.query = this.filterText || '';
    this.searchOpen = true;
    this.buildSuggestions();
  }

  closeSearch() {
    this.searchOpen = false;
    this.query = '';
  }

  onSearchInput(event: Event) {
    this.query = (event.target as HTMLInputElement).value;
    this.searchOpen = true;
    this.buildSuggestions();
  }

  onSearchKeydown(event: KeyboardEvent) {
    switch (event.key) {
      case 'ArrowDown':
      case 'ArrowUp':
        event.preventDefault();
        this.activeIndex = this.stepActive(this.suggestions, this.activeIndex, event.key, 'find-option-');
        break;
      case 'Enter': {
        event.preventDefault();
        const choice = this.suggestions[this.activeIndex];
        if (choice) {
          this.pick(choice);
        } else if (!this.query.trim()) {
          this.clearSearch();
        }
        break;
      }
      case 'Escape':
        this.searchInput?.nativeElement.blur();
        break;
    }
  }

  /** Arrow keys: move the highlighted row, wrapping at either end */
  private stepActive(list: Suggestion[], active: number, key: string, idPrefix: string): number {
    if (!list.length) return 0;
    const next = (active + (key === 'ArrowDown' ? 1 : -1) + list.length) % list.length;
    setTimeout(() => document.getElementById(`${idPrefix}${next}`)?.scrollIntoView({block: 'nearest'}));
    return next;
  }

  /** A row under the search box */
  pick(choice: Suggestion) {
    // leaving the box empties it, so read what was typed first
    const typed = this.query.trim();
    this.searchInput?.nativeElement.blur();
    if (choice.kind === 'workout') {
      this.closeSearch();
      // let the list close on screen before this page is put away
      setTimeout(() => this.router.navigate(['/workout', choice.bd.id]));
      return;
    }
    this.filterText = choice.kind === 'text' ? typed : '';
    this.regionFilter = choice.kind === 'region' ? choice.region.name : null;
    this.closeSearch();
    this.setNearbyBeatdowns();
  }

  /** The x in the search box: back to everything within range */
  clearSearch() {
    this.filterText = '';
    this.regionFilter = null;
    this.searchInput?.nativeElement.blur();
    this.closeSearch();
    this.setNearbyBeatdowns();
  }

  /** The rows under the search box for what's typed so far */
  private buildSuggestions() {
    const typed = this.query.trim();
    const matches = this.tokenMatcher(typed);
    const result: Suggestion[] = [];

    if (normalize(typed).length >= 2) {
      // first, so Enter does the plain thing: narrow the list in front of you
      if (typed.length >= MIN_FILTER_TEXT_LENGTH) {
        result.push({
          kind: 'text',
          title: `Workouts within ${this.limit} mi matching “${typed}”`,
          sub: 'Names, addresses, types and notes',
        });
      }

      this.regions.filter(region => matches(normalize(region.name)))
          .slice(0, MAX_REGION_SUGGESTIONS)
          .forEach(region => result.push({
            kind: 'region',
            title: region.name,
            sub: joinParts(`${region.count} workout${region.count === 1 ? '' : 's'}`, region.where, milesAway(region.distance)),
            region,
          }));

      // an AO meets several mornings a week: offer it once
      const seen = new Set<string>();
      const workouts = this.nameIndex
          .filter(entry => matches(entry.key))
          .map(entry => entry.bd)
          .filter(bd => {
            const key = `${normalize(bd.name)}|${bd.region}`;
            return !seen.has(key) && !!seen.add(key);
          });
      if (this.origin) workouts.sort((a, b) => a.milesFromMe - b.milesFromMe);
      workouts.slice(0, MAX_WORKOUT_SUGGESTIONS).forEach(bd => result.push({
        kind: 'workout',
        title: bd.name,
        // how far, first: a same-named workout several states away should look it
        sub: joinParts(this.origin ? milesAway(bd.milesFromMe) : '', bd.date ? 'One-time event' : typeLabel(bd.type), bd.region, bd.address ? this.extractCity(bd.address) : ''),
        bd,
      }));
    }

    this.suggestions = result;
    this.activeIndex = 0;
  }

  /** A test for "every word typed appears in this (normalized) text" */
  private tokenMatcher(typed: string): (key: string) => boolean {
    const tokens = normalize(typed).split(' ').filter(Boolean);
    return key => tokens.every(token => key.includes(token));
  }

  // -------------------------------------------------------------------------
  // The location picker: where you are, which is where distances run from
  // -------------------------------------------------------------------------

  /** The location button: the place picked, or the device's location */
  get whereLabel(): string {
    if (this.selectedPlace) return this.selectedPlace.label;
    if (this.selectedCity) return this.selectedCity.city;
    return this.myLocation && this.selectedLocation ? 'My location' : 'Set location';
  }

  openWhere() {
    this.whereQuery = '';
    this.places = [];
    this.placesLoading = false;
    this.buildWhereSuggestions();
    this.whereOpen = true;
  }

  closeWhere() {
    this.whereOpen = false;
    this.placeSeq++;
    this.placesLoading = false;
    clearTimeout(this.placeTimer);
  }

  /** The sheet is up: put the cursor in its box */
  onWherePresented() {
    document.getElementById('where-input')?.focus();
  }

  onWhereInput(event: Event) {
    this.whereQuery = (event.target as HTMLInputElement).value;
    this.places = [];
    this.buildWhereSuggestions();
    this.schedulePlaceLookup();
  }

  onWhereKeydown(event: KeyboardEvent) {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      this.whereActiveIndex = this.stepActive(this.whereSuggestions, this.whereActiveIndex, event.key, 'where-option-');
    } else if (event.key === 'Enter') {
      event.preventDefault();
      void this.submitWhere();
    }
  }

  /**
   * Enter: take the highlighted row. If the address lookup hasn't answered
   * yet (a ZIP code, typed fast) and nothing else matched, wait for it.
   */
  private async submitWhere() {
    const typedSomething = this.whereQuery.trim().length > 0;
    if (typedSomething && !this.whereSuggestions.length) await this.lookupPlaces();
    const choice = this.whereSuggestions[this.whereActiveIndex];
    if (choice && (typedSomething || choice.kind !== 'me')) this.pickWhere(choice);
  }

  /** A row in the location picker. Whatever is being searched for stays. */
  pickWhere(choice: Suggestion) {
    this.selectedPlace = null;
    this.selectedCity = null;
    if (choice.kind === 'me') {
      this.useMyLocation();
    } else {
      if (choice.kind === 'city') {
        this.selectedCity = choice.city;
      } else {
        this.selectedPlace = choice.place;
      }
      const picked = choice.city ?? choice.place;
      this.selectedLocation = {latitude: picked.lat, longitude: picked.long};
      this.locationFailure = false;
    }
    this.saveScope();
    // "here" moved: re-measure how far the cities and regions are
    this.extractCities();
    this.closeWhere();
    if (!this.selectedLocation) {
      // nowhere to search from until the location comes back
      this.days = [];
      this.refreshView();
    }
    this.setNearbyBeatdowns();
  }

  /** The rows in the location picker (addresses arrive separately) */
  private buildWhereSuggestions() {
    const typed = this.whereQuery.trim();
    const matches = this.tokenMatcher(typed);
    // addresses are typed by hand; only offer the ones that came out as "City, ST"
    const cities = this.cities.filter(city => CITY_AND_STATE.test(city.city));
    const cityRow = (city: RegionCity): Suggestion =>
        ({kind: 'city', title: city.city, sub: joinParts(milesAway(city.distance), city.regions.join(', ')), city});
    const result: Suggestion[] = [];

    if (normalize(typed).length < 2) {
      result.push({kind: 'me', title: 'Use my device location', sub: ''});
      // without knowing where you are there's no "closest" to offer
      if (this.origin) result.push(...cities.slice(0, MAX_NEARBY_CITY_SUGGESTIONS).map(cityRow));
    } else {
      // a city of that name first, then cities whose region has it
      const byName = (city: RegionCity) => matches(normalize(city.city)) ? 0 : 1;
      result.push(...cities.filter(city => matches(this.cityKey(city)))
          .sort((a, b) => byName(a) - byName(b))
          .slice(0, MAX_CITY_SUGGESTIONS)
          .map(cityRow));
      this.places.slice(0, MAX_PLACE_SUGGESTIONS).forEach(place => result.push({
        kind: 'place', title: place.label, sub: place.placeName === place.label ? '' : place.placeName, place,
      }));
    }

    this.whereSuggestions = result;
    this.whereActiveIndex = 0;
  }

  /** "charleston sc" and "charleston south carolina" both find "Charleston, SC" */
  private cityKey(city: RegionCity): string {
    const abbr = city.city.split(',').pop()?.trim().toUpperCase();
    const state = Object.keys(STATE_MAP).find(name => STATE_MAP[name] === abbr) ?? '';
    return normalize(`${city.city} ${state} ${city.regions.join(' ')}`);
  }

  private schedulePlaceLookup() {
    clearTimeout(this.placeTimer);
    this.placeLookup = null;
    const seq = ++this.placeSeq;
    this.placesLoading = this.placeQuery.length > 0;
    if (!this.placesLoading) return;
    this.placeTimer = setTimeout(() => {
      if (seq === this.placeSeq) void this.lookupPlaces();
    }, PLACE_LOOKUP_DEBOUNCE_MS);
  }

  /** What to send the address lookup: nothing for a few stray characters or a half-typed ZIP */
  private get placeQuery(): string {
    const q = this.whereQuery.trim();
    if (q.length < 3 || (/^\d+$/.test(q) && !ZIP_CODE.test(q))) return '';
    return q;
  }

  /** Look up addresses for what's typed now (once: a second call joins the first) */
  private lookupPlaces(): Promise<void> {
    if (this.placeLookup) return this.placeLookup;
    clearTimeout(this.placeTimer);
    const q = this.placeQuery;
    if (!q) return Promise.resolve();
    const seq = this.placeSeq;
    const lookup = ZIP_CODE.test(q) ? this.geocoding.zip(q) : this.geocoding.suggest(q, PLACE_LOOKUP_LIMIT);
    this.placeLookup = lookup.catch(() => [] as GeocodeResult[]).then(places => {
      // typed on since, or closed: this answer is stale
      if (seq !== this.placeSeq) return;
      const active = this.whereActiveIndex;
      // an address with no F3 anywhere near it is only noise
      this.places = places.filter(place => this.hasWorkoutsNear(place));
      this.placesLoading = false;
      this.buildWhereSuggestions();
      // the cities above the places didn't move; keep an arrow-key choice among them
      if (this.whereSuggestions[active]?.kind === 'city') this.whereActiveIndex = active;
    });
    return this.placeLookup;
  }

  private hasWorkoutsNear(place: GeocodeResult): boolean {
    return (this.allBDs ?? []).some(
        bd => this.distance(bd.lat, bd.long, place.lat, place.long) < PLACE_MAX_MILES_FROM_A_WORKOUT);
  }

  /** Back to "near me": wherever the browser puts you */
  private useMyLocation() {
    const known = this.userLocation;
    this.selectedLocation = known ? {...known} : null;
    // asked for outright: a refusal gets an answer (the prompt's, or a toast)
    this.askedForDeviceLocation = true;
    this.locating = true;
    this.locationRetryFailed = false;
    this.setMyLocation();
  }

  trackByDay(_index: number, day: Day): string {
    return day.dateISO;
  }

  trackByRow(_index: number, row: Row): string {
    return row.key;
  }

  /**
   * The exception to show for a beatdown on a day, if any
   */
  exceptionFor(bd: Beatdown, day: Day): InstanceException | undefined {
    return bd.exceptions?.[day.dateISO];
  }

  /**
   * Order by start time, then alphabetically by name. Given a date, a
   * time change on that date counts instead of the usual time.
   */
  compareByTime(a: Beatdown, b: Beatdown, dateISO?: string): number {
    const time = (bd: Beatdown) => startMinutes(
        (dateISO && bd.exceptions?.[dateISO]?.timeString) || bd.timeString);
    return time(a) - time(b) || a.name.localeCompare(b.name);
  }

  /**
   * Get the distance in miles (as the crow flies) between two points
   */
  distance(lat1: number, lon1: number, lat2: number, lon2: number): number {
    return milesBetween(lat1, lon1, lat2, lon2);
  }

  /**
   * A test for whether a beatdown matches a text search: every word typed
   * has to appear somewhere in its name, address, region, notes or type.
   */
  private textMatcher(text: string | null | undefined): (bd: Beatdown) => boolean {
    const tokens = normalize(text).split(' ').filter(Boolean);
    return bd => {
      const key = normalize([bd.name, bd.address, bd.region, bd.notes, bd.type].join(' '));
      return tokens.every(token => key.includes(token));
    };
  }

  /**
   * Return a pretty string to represent the day offset from today
   */
  getDateDisplay(today: Date, offset: number) {
    if (offset === 0) return 'Today';
    if (offset === 1) return 'Tomorrow';
    if (offset < 7) {
      const day = DAYS[(today.getDay() + offset) % 7];
      return day.charAt(0).toUpperCase() + day.slice(1);
    }
    return this.addDays(today, offset)
        .toLocaleDateString(undefined, {weekday: 'short', month: 'short', day: 'numeric'});
  }

  /**
   * Return a new date that is "days" days later
   */
  addDays(date: Date, days: number): Date {
    var result = new Date(date);
    result.setDate(result.getDate() + days);
    return result;
  }

  /**
   * Format a date as local YYYY-MM-DD (toISOString would shift to UTC)
   */
  toLocalISO(date: Date): string {
    const month = `${date.getMonth() + 1}`.padStart(2, '0');
    const day = `${date.getDate()}`.padStart(2, '0');
    return `${date.getFullYear()}-${month}-${day}`;
  }

  /**
   * Present a sheet to update the number of miles to filter to
   */
  async presentActionSheet() {
    // present the miles option in an action sheet
    const actionSheet = await this.actionSheetController.create({
      header: 'How many miles?',
      buttons: [
        ...MILES_OPTIONS.map(miles => {
          return {text: `${miles} miles`, role: `${miles}`};
        }),
        {text: 'Cancel', role: 'cancel'},
      ],
    });
    await actionSheet.present();

    // set the limit so long as cancel was not clicked
    const {role} = await actionSheet.onDidDismiss();
    if (!['backdrop', 'cancel'].includes(role)) {
      this.updateLimit(Number(role));
    }
  }

  /**
   * Save a given limit and re-load bds
   */
  updateLimit(limit: number) {
    this.limit = limit;
    localStorage.setItem('miles', `${limit}`);
    this.setNearbyBeatdowns();
  }

  /**
   * Returns the last limit (from cache) or the default
   */
  loadLimit(): number {
    return Number(localStorage.getItem('miles') || DEFAULT_LIMIT);
  }




  /**
   * Returns the URL to a help article for enabling location services based on
   * the device's platform
   */
  private getLocationHelpLink(): string {
    if (this.platform.is('ios')) {
      return 'https://support.apple.com/en-us/HT207092';
    }
    if (this.platform.is('android')) {
      return 'https://support.google.com/android/answer/6179507?hl=en';
    }
    return 'https://docs.buddypunch.com/en/articles/919258-how-to-enable-location-services-for-chrome-safari-edge-and-android-ios-devices-gps-setting';
  }

  /**
   * Extract city and state/country from address, e.g. 'Boise, ID'
   */
  private extractCity(address: string | null | undefined): string {
    if (!address) return 'Unknown Location';
    
    // Split by comma and clean up the parts
    const parts = address
      .split(',')
      .map(p => p.trim())
      .filter(p => p.length > 0); // Remove empty parts
    
    if (parts.length >= 3) {
      // e.g. '123 Main St, Boise, ID, USA' or 'Boise, ID, USA'
      // Take the last two parts for city,state
      return `${parts[parts.length - 2]}, ${parts[parts.length - 1]}`;
    } else if (parts.length === 2) {
      // e.g. 'Boise, ID'
      return `${parts[0]}, ${parts[1]}`;
    } else if (parts.length === 1) {
      return parts[0];
    }
    return address;
  }

  /**
   * Normalize a string for deduplication (lowercase, trim, remove extra spaces)
   */
  private normalizeKey(str: string | null | undefined): string {
    return (str || '').toLowerCase().replace(/\s+/g, ' ').trim();
  }

  /**
   * Extract unique regions and cities from beatdowns
   */
  private extractCities() {
    if (!this.allBDs) return;

    const cityMap = new Map<string, RegionCity>();
    // distances to cities and regions run from wherever "here" currently is
    const userLoc = this.origin;
    
    this.allBDs.forEach(bd => {
      const city = this.extractCity(bd.address);
      const region = bd.region || 'Unknown Region';
      const key = this.normalizeKey(city);
      
      if (!cityMap.has(key)) {
        cityMap.set(key, {
          city,
          regions: [region],
          lat: bd.lat,
          long: bd.long,
          distance: userLoc ? this.distance(
            bd.lat, 
            bd.long, 
            userLoc.latitude,
            userLoc.longitude
          ) : undefined,
        });
      } else {
        const cityData = cityMap.get(key);
        if (!cityData.regions.includes(region)) {
          cityData.regions.push(region);
        }
      }
    });

    this.cities = Array.from(cityMap.values())
      .sort((a, b) => {
        // Sort by distance, fall back to city name
        return (a.distance || 0) - (b.distance || 0) || a.city.localeCompare(b.city);
      });
    
    this.regions = this.buildRegions(userLoc);
  }

  /** Every region, closest first where we know where you are (else biggest first) */
  private buildRegions(userLoc: Coords | null): RegionInfo[] {
    const byName = new Map<string, {lat: number; long: number; count: number; where: string}>();
    for (const bd of this.allBDs) {
      if (!bd.region || !Number.isFinite(bd.lat) || !Number.isFinite(bd.long)) continue;
      const sum = byName.get(bd.region) ?? {lat: 0, long: 0, count: 0, where: this.extractCity(bd.address)};
      sum.lat += bd.lat;
      sum.long += bd.long;
      sum.count++;
      byName.set(bd.region, sum);
    }
    return Array.from(byName.entries())
        .map(([name, sum]) => {
          const lat = sum.lat / sum.count;
          const long = sum.long / sum.count;
          return {
            name, count: sum.count, lat, long, where: sum.where,
            distance: userLoc ? this.distance(lat, long, userLoc.latitude, userLoc.longitude) : undefined,
          };
        })
        .sort((a, b) => userLoc ? a.distance - b.distance : b.count - a.count);
  }

  /** A city from the "closest cities" list on the empty state */
  selectCity(city: RegionCity) {
    this.pickWhere({kind: 'city', title: city.city, sub: '', city});
  }

  /** Where the device says you are */
  get userLocation(): Coords | null {
    return this.myLocation;
  }

  // -------------------------------------------------------------------------
  // No device location: ask where to look instead of guessing
  // -------------------------------------------------------------------------

  /** The prompt's button: ask the browser again (the permission may have changed) */
  retryMyLocation() {
    this.locating = true;
    this.locationRetryFailed = false;
    this.setMyLocation();
  }

  /**
   * Remember a picked place (on this device and, signed in, in the account)
   * for people whose device doesn't share its location. When it does, nothing
   * is kept: the next visit starts from where they actually are.
   */
  private saveScope() {
    if (!this.deviceLocationOff) return;
    const picked = this.selectedPlace ?? (this.selectedCity && {label: this.selectedCity.city, lat: this.selectedCity.lat, long: this.selectedCity.long});
    if (picked) this.savedLocation.save(picked);
  }

  /** The device wouldn't say where it is, so the place picked before is back */
  private async explainNoDeviceLocation() {
    const toast = await this.toastCtrl.create({
      message: this.locationDenied ?
          `Your device isn’t sharing its location with this site, so this is still ${this.whereLabel}.` :
          `Couldn’t get a fix on your location just now, so this is still ${this.whereLabel}. Try again in a moment.`,
      duration: 8000,
      position: 'top',
      buttons: [
        ...(this.locationDenied ?
            [{text: 'How to fix', handler: () => { window.open(this.locationHelpLink, '_blank', 'noopener'); }}] : []),
        {text: 'OK', role: 'cancel'},
      ],
    });
    await toast.present();
  }

  /** Put back the place picked last time; false if there wasn't one */
  private restoreSavedScope(): boolean {
    const saved = this.savedLocation.current;
    if (!saved) return false;
    this.selectedPlace = {label: saved.label, placeName: saved.label, lat: saved.lat, long: saved.long};
    this.selectedCity = null;
    this.selectedLocation = {latitude: saved.lat, longitude: saved.long};
    this.locationFailure = false;
    this.extractCities();
    this.setNearbyBeatdowns();
    return true;
  }

  /** Above the closest cities, when nothing is within range of you */
  get approximateLocationMessage(): string {
    return this.origin ? 'Here are some of the closest cities where you can find F3 workouts:' : '';
  }
}
