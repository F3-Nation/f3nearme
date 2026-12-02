import {Component, ElementRef, OnDestroy, OnInit, ViewChild} from '@angular/core';
import {ActivatedRoute, Router} from '@angular/router';
import {ActionSheetController, Platform} from '@ionic/angular';
import {Subscription} from 'rxjs';
import {BdMapComponent, MapPin, MapPoint} from 'src/app/components/bd-map/bd-map.component';
import {openDirections} from 'src/app/util/external-links';
import {BeatdownService} from '../../services/beatdown.service';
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
  status: 'closed' | 'different-time';
  timeString?: string;  // the overridden time, different-time only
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

interface IPLocation {
  ip: string;
  city: string;
  region: string;
  country_name: string;
  country_code: string;
  postal: string;
  latitude: number;
  longitude: number;
  timezone: string;
  org: string;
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
const MAX_PLACE_SUGGESTIONS = 4;
/** ...and when a region, city or workout already matches, addresses take a back seat */
const MAX_PLACE_SUGGESTIONS_BESIDE_MATCHES = 2;
/** With nothing typed yet: the closest cities */
const MAX_NEARBY_CITY_SUGGESTIONS = 6;
/** How long to wait after the last keystroke before looking up addresses */
const PLACE_LOOKUP_DEBOUNCE_MS = 350;
/** Addresses further than this from every workout aren't offered */
const PLACE_MAX_MILES_FROM_A_WORKOUT = 50;
/** Ask for more than we show: many answers are far from any workout */
const PLACE_LOOKUP_LIMIT = 12;
const CITY_AND_STATE = /^[A-Za-z][A-Za-z .'-]+, [A-Z]{2}$/;
/** localStorage: the region or place picked last, for when location is off */
const SCOPE_KEY = 'f3nearme.findScope';
const ZIP_CODE = /^\d{5}$/;

/** Lowercase, punctuation to spaces: "Charleston, SC" and "charleston sc" compare equal */
const normalize = (text: string | null | undefined): string =>
    (text ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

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
  @ViewChild('searchInput') searchInput?: ElementRef<HTMLInputElement>;

  allBDs: Beatdown[];
  nearbyMap = new Map<string, Beatdown[]>;
  /** Where the next loadOneWeek starts, in days from today (null: from the top) */
  private nextDayOffset: number | null = null;
  ipLocation: IPLocation | null = null;

  days: Day[];
  limit = this.loadLimit();
  showRegion = false;
  /** A free-text search across every workout in the country */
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

  private rowByPin = new Map<string, Row>();
  private readonly subs = new Subscription();

  myLocation: Coords | null = null;
  selectedLocation: Coords | null = null;
  locationFailure = false;
  /** The prompt's "Use my device location" button is waiting on the browser */
  locating = false;
  /** ...and the browser said no again */
  locationRetryFailed = false;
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
  ) {}

  ngOnInit() {
    this.subs.add(this.route.queryParamMap.subscribe(params => {
      const open = params.get('view') === 'map';
      if (open !== this.mapOpen) {
        this.mapOpen = open;
        // the map just changed size; frame it for the new shape
        setTimeout(() => this.map?.recenter(), 60);
      }
    }));
    this.setMyLocation();
    this.loadBeatdowns();
  }

  ngOnDestroy() {
    this.subs.unsubscribe();
    clearTimeout(this.placeTimer);
  }

  /** The address link: the phone's map app rather than a browser sheet. */
  openDirections(event: Event, bd: Beatdown) {
    event.preventDefault();
    event.stopPropagation();
    openDirections(bd.lat, bd.long);
  }

  get filterTooShort(): boolean {
    return this.filterText && this.filterText?.length < MIN_FILTER_TEXT_LENGTH;
  }

  get emptyText(): string {
    if (this.filterTooShort) {
      return `Your filter needs to be at least ${
          MIN_FILTER_TEXT_LENGTH} characters`;
    }

    if (this.filterText) return `No F3 workouts matching "${this.filterText}"`;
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
    try {
      if (navigator.geolocation) {
        const options = {
          enableHighAccuracy: true,
          timeout: 5000,
          maximumAge: 0
        };
        
        navigator.geolocation.getCurrentPosition(
          this.onGeolocationSuccess.bind(this),
          this.onGeolocationFailure.bind(this),
          options
        );
      } else {
        this.onGeolocationFailure();
      }
    } catch (error) {
      console.error('Error getting location:', error);
      this.onGeolocationFailure();
    }
  }

  /**
   * Fetch IP-based location as a fallback
   */
  private async fetchIPLocation() {
    try {
      const response = await fetch('https://ipapi.co/json/');
      const ipLocation = await response.json();
      // a rate-limited lookup answers with an error body and no coordinates
      if (!Number.isFinite(ipLocation?.latitude) || !Number.isFinite(ipLocation?.longitude)) {
        return;
      }
      // only an estimate to offer: it can be hundreds of miles off, so the
      // person chooses whether to use it
      this.ipLocation = ipLocation;
    } catch (error) {
      console.error('Error getting IP location:', error);
    }
  }

  /**
   * Handle successfully getting the user's location
   */
  onGeolocationSuccess(position: GeolocationPosition) {
    const {latitude, longitude} = position.coords;
    this.myLocation = {latitude, longitude};
    this.locating = false;
    this.locationRetryFailed = false;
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
    if (failure) {
      switch (failure.code) {
        case 1: // PERMISSION_DENIED
          break;
        case 2: // POSITION_UNAVAILABLE
          break;
        case 3: // TIMEOUT
          break;
      }
    }
    this.myLocation = null;
    // asked for by the button on the prompt, and still no luck
    this.locationRetryFailed = this.locating;
    this.locating = false;
    // a place picked while the browser was still thinking stays picked
    if (!this.explicitScope) {
      this.locationFailure = true;
      this.selectedLocation = null;
      // rather than guess, ask where to look, unless they told us last time
      if (!this.restoreSavedScope()) {
        this.days = [];
        this.refreshView();
      }
    }
    if (!this.ipLocation) this.fetchIPLocation();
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

      if (this.regionFilter) return bd.region === this.regionFilter;
      return this.filterText ? matchesText(bd) : dist < this.limit;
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

    const open = (rows: Row[]) => rows.find(row => !row.occ.closed);
    // a search reaches the whole country, so "closest" no longer describes it
    this.hero = this.filterText ? null : (days.map(d => open(d.rows)).find(Boolean) ?? null);

    // cards are rebuilt on every search, so re-find the selected one by key
    const rows = this.visibleDays.reduce((all, d) => all.concat(d.rows), [] as Row[]);
    const previous = this.selected?.key;
    this.selected = rows.find(row => row.key === previous) ?? open(rows) ?? null;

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
    const locationOf = (bd: Beatdown) => `${bd.lat},${bd.long}`;

    for (const day of this.visibleDays) {
      for (const row of day.rows) {
        const location = locationOf(row.bd);
        if (row.occ.closed || byLocation.has(location)) continue;
        byLocation.set(location, {
          pin: this.pinFor(row, false),
          miles: center ? this.distance(row.bd.lat, row.bd.long, center.latitude, center.longitude) : 0,
        });
        this.rowByPin.set(row.key, row);
      }
    }

    // the selected card takes over the pin at its location
    this.selectedPinId = null;
    if (this.selected && !this.selected.occ.closed) {
      const entry = byLocation.get(locationOf(this.selected.bd));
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
      lat: row.bd.lat,
      long: row.bd.long,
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
      document.getElementById(`card-${row.key}`)?.scrollIntoView({block: 'nearest', behavior: 'smooth'});
    });
  }

  private select(row: Row) {
    this.selected = row;
    this.buildPins();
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

  /** A text or region search isn't limited to the radius */
  get unbounded(): boolean {
    return !!this.filterText || !!this.regionFilter;
  }

  /** A region, city, address or text search was chosen, rather than "near me" */
  private get explicitScope(): boolean {
    return this.unbounded || !!this.selectedPlace || !!this.selectedCity;
  }

  /** Where distances are measured from: the searched address, else you */
  get origin(): Coords | null {
    if (this.selectedPlace) {
      return {latitude: this.selectedPlace.lat, longitude: this.selectedPlace.long};
    }
    return this.userLocation;
  }

  // -------------------------------------------------------------------------
  // The search box: regions, cities, workouts and addresses in one place
  // -------------------------------------------------------------------------

  /** What the closed box shows: the search in force ('' when it's just "near me") */
  get scopeLabel(): string {
    if (this.filterText) return this.filterText;
    if (this.regionFilter) return `${this.regionFilter} region`;
    if (this.selectedPlace) return this.selectedPlace.label;
    return this.selectedCity?.city ?? '';
  }

  get searchPlaceholder(): string {
    return this.selectedLocation ? 'Search a region, workout, city or ZIP…' : 'Enter a city, ZIP or region…';
  }

  get activeOptionId(): string | null {
    return this.searchOpen && this.suggestions[this.activeIndex] ? `find-option-${this.activeIndex}` : null;
  }

  headingFor(index: number): string {
    const kind = this.suggestions[index].kind;
    return index > 0 && this.suggestions[index - 1].kind === kind ? '' : SUGGESTION_HEADINGS[kind];
  }

  openSearch() {
    if (this.searchOpen) return;
    // a text search can be edited; anything else starts fresh
    this.query = this.filterText || '';
    this.searchOpen = true;
    this.places = [];
    this.buildSuggestions();
    this.schedulePlaceLookup();
  }

  closeSearch() {
    this.searchOpen = false;
    this.query = '';
    this.placeSeq++;
    this.placesLoading = false;
    clearTimeout(this.placeTimer);
  }

  /** The "Choose location" button on the empty state */
  focusSearch() {
    this.searchInput?.nativeElement.focus();
  }

  onSearchInput(event: Event) {
    this.query = (event.target as HTMLInputElement).value;
    this.searchOpen = true;
    this.places = [];
    this.buildSuggestions();
    this.schedulePlaceLookup();
  }

  onSearchKeydown(event: KeyboardEvent) {
    switch (event.key) {
      case 'ArrowDown':
      case 'ArrowUp': {
        event.preventDefault();
        const count = this.suggestions.length;
        if (!count) return;
        const step = event.key === 'ArrowDown' ? 1 : -1;
        this.activeIndex = (this.activeIndex + step + count) % count;
        setTimeout(() => document.getElementById(`find-option-${this.activeIndex}`)?.scrollIntoView({block: 'nearest'}));
        break;
      }
      case 'Enter':
        event.preventDefault();
        void this.submitSearch();
        break;
      case 'Escape':
        this.searchInput?.nativeElement.blur();
        break;
    }
  }

  /**
   * Enter: take the highlighted row. If the only thing on offer so far is the
   * text search and the address lookup hasn't answered (a ZIP code, typed
   * fast), wait for it: the place is what was meant.
   */
  private async submitSearch() {
    if (this.suggestions[this.activeIndex]?.kind === 'text' || !this.suggestions.length) {
      await this.lookupPlaces();
    }
    const choice = this.suggestions[this.activeIndex];
    if (choice) this.pick(choice);
  }

  pick(choice: Suggestion) {
    if (choice.kind === 'workout') {
      this.searchInput?.nativeElement.blur();
      this.closeSearch();
      // let the list close on screen before this page is put away
      setTimeout(() => this.router.navigate(['/workout', choice.bd.id]));
      return;
    }

    this.filterText = '';
    this.regionFilter = null;
    this.selectedPlace = null;
    this.selectedCity = null;
    switch (choice.kind) {
      case 'me':
        this.useMyLocation();
        break;
      case 'region':
        this.regionFilter = choice.region.name;
        this.selectedLocation = {latitude: choice.region.lat, longitude: choice.region.long};
        break;
      case 'city':
        this.selectedCity = choice.city;
        this.selectedLocation = {latitude: choice.city.lat, longitude: choice.city.long};
        break;
      case 'place':
        this.selectedPlace = choice.place;
        this.selectedLocation = {latitude: choice.place.lat, longitude: choice.place.long};
        break;
      case 'text':
        this.filterText = this.query.trim();
        // a text search needs somewhere to stand, even with no location known
        this.selectedLocation = this.selectedLocation ?? {latitude: 39.5, longitude: -98.35};
        break;
    }
    if (choice.kind !== 'me') this.locationFailure = false;
    this.saveScope();
    this.searchInput?.nativeElement.blur();
    this.closeSearch();
    if (!this.selectedLocation) {
      // nowhere to search from until the location comes back
      this.days = [];
      this.refreshView();
    }
    this.setNearbyBeatdowns();
  }

  /** The rows under the box for what's typed so far (addresses arrive separately) */
  private buildSuggestions() {
    const text = normalize(this.query);
    const tokens = text.split(' ').filter(Boolean);
    const matches = (key: string) => tokens.every(token => key.includes(token));
    const miles = (distance?: number) => distance >= 0 ? `${distance.toFixed(distance < 10 ? 1 : 0)} mi away` : '';
    const join = (...parts: string[]) => parts.filter(Boolean).join(' · ');
    const result: Suggestion[] = [];
    // addresses are typed by hand; only offer the ones that came out as "City, ST"
    const cities = this.cities.filter(city => CITY_AND_STATE.test(city.city));

    if (text.length < 2) {
      result.push({kind: 'me', title: 'Use my location', sub: this.myLocation ? '' : 'Asks your browser where you are'});
      // without knowing where you are there's no "closest" to offer
      const nearest = this.userLocation ? cities.slice(0, MAX_NEARBY_CITY_SUGGESTIONS) : [];
      for (const city of nearest) {
        result.push({kind: 'city', title: city.city, sub: join(miles(city.distance), city.regions.join(', ')), city});
      }
    } else {
      this.regions.filter(region => matches(normalize(region.name)))
          .slice(0, MAX_REGION_SUGGESTIONS)
          .forEach(region => result.push({
            kind: 'region',
            title: region.name,
            sub: join(`${region.count} workout${region.count === 1 ? '' : 's'}`, region.where, miles(region.distance)),
            region,
          }));

      cities.filter(city => matches(this.cityKey(city)))
          .slice(0, MAX_CITY_SUGGESTIONS)
          .forEach(city => result.push({
            kind: 'city', title: city.city, sub: join(miles(city.distance), city.regions.join(', ')), city,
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
        sub: join(bd.date ? 'One-time event' : typeLabel(bd.type), bd.region, bd.address ? this.extractCity(bd.address) : ''),
        bd,
      }));

      this.places.slice(0, result.length ? MAX_PLACE_SUGGESTIONS_BESIDE_MATCHES : MAX_PLACE_SUGGESTIONS).forEach(place => result.push({
        kind: 'place', title: place.label, sub: place.placeName === place.label ? '' : place.placeName, place,
      }));

      if (this.query.trim().length >= MIN_FILTER_TEXT_LENGTH && !ZIP_CODE.test(this.query.trim())) {
        result.push({
          kind: 'text',
          title: `Search every workout for “${this.query.trim()}”`,
          sub: 'Names, addresses, types and notes',
        });
      }
    }

    this.suggestions = result;
    this.activeIndex = 0;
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
    const q = this.query.trim();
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
      const active = this.activeIndex;
      // an address with no F3 anywhere near it is only noise
      this.places = places.filter(place => this.hasWorkoutsNear(place));
      this.placesLoading = false;
      this.buildSuggestions();
      // rows above the places didn't move; keep an arrow-key choice among them
      if (this.suggestions[active] && this.suggestions[active].kind !== 'place' && this.suggestions[active].kind !== 'text') {
        this.activeIndex = active;
      }
    });
    return this.placeLookup;
  }

  private hasWorkoutsNear(place: GeocodeResult): boolean {
    return (this.allBDs ?? []).some(
        bd => this.distance(bd.lat, bd.long, place.lat, place.long) < PLACE_MAX_MILES_FROM_A_WORKOUT);
  }

  /** Back to "near me": wherever the browser (or failing that, the IP lookup) puts you */
  private useMyLocation() {
    const known = this.userLocation;
    this.selectedLocation = known ? {...known} : null;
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
    const userLoc = this.userLocation;
    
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
    this.pick({kind: 'city', title: city.city, sub: '', city});
  }

  /** Where the device says you are. (The IP estimate is only ever offered, never assumed.) */
  get userLocation(): Coords | null {
    return this.myLocation;
  }

  // -------------------------------------------------------------------------
  // No device location: ask where to look instead of guessing
  // -------------------------------------------------------------------------

  /** "Atlanta, Georgia": where the IP lookup guesses you are, if it answered */
  get ipEstimate(): string {
    const ip = this.ipLocation;
    if (!ip) return '';
    return [ip.city, ip.region || ip.country_name].filter(Boolean).join(', ');
  }

  useIpEstimate() {
    const label = `Near ${this.ipEstimate}`;
    this.pick({
      kind: 'place', title: label, sub: '',
      place: {label, placeName: label, lat: this.ipLocation.latitude, long: this.ipLocation.longitude},
    });
  }

  /** The prompt's button: ask the browser again (the permission may have changed) */
  retryMyLocation() {
    this.locating = true;
    this.locationRetryFailed = false;
    this.setMyLocation();
  }

  /** Remember a picked region or place on this device, for visits where location is off */
  private saveScope() {
    try {
      if (this.regionFilter && this.selectedLocation) {
        const {latitude: lat, longitude: long} = this.selectedLocation;
        localStorage.setItem(SCOPE_KEY, JSON.stringify({region: this.regionFilter, lat, long}));
      } else if (this.selectedPlace || this.selectedCity) {
        const place = this.selectedPlace ?? {label: this.selectedCity.city, lat: this.selectedCity.lat, long: this.selectedCity.long};
        localStorage.setItem(SCOPE_KEY, JSON.stringify({label: place.label, lat: place.lat, long: place.long}));
      } else if (!this.filterText) {
        localStorage.removeItem(SCOPE_KEY);
      }
    } catch {
      // private browsing: just don't remember
    }
  }

  /** Put back the place picked last time; false if there wasn't one */
  private restoreSavedScope(): boolean {
    try {
      const saved = JSON.parse(localStorage.getItem(SCOPE_KEY) ?? 'null');
      if (!saved || !Number.isFinite(saved.lat) || !Number.isFinite(saved.long)) return false;
      if (typeof saved.region === 'string') {
        this.regionFilter = saved.region;
      } else if (typeof saved.label === 'string') {
        this.selectedPlace = {label: saved.label, placeName: saved.label, lat: saved.lat, long: saved.long};
      } else {
        return false;
      }
      this.selectedLocation = {latitude: saved.lat, longitude: saved.long};
      this.locationFailure = false;
      this.setNearbyBeatdowns();
      return true;
    } catch {
      return false;
    }
  }

  /** The x in the search box: drop the search and go back to "near me" */
  clearSearch() {
    this.pick({kind: 'me', title: '', sub: ''});
  }

  /** Above the closest cities, when nothing is within range of you */
  get approximateLocationMessage(): string {
    return this.userLocation ? 'Here are some of the closest cities where you can find F3 workouts:' : '';
  }
}
