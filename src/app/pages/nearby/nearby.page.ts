import {Component, OnDestroy, OnInit, ViewChild} from '@angular/core';
import {ActivatedRoute, Router} from '@angular/router';
import {ActionSheetController, Platform} from '@ionic/angular';
import {Subscription} from 'rxjs';
import {BdMapComponent, MapPin, MapPoint} from 'src/app/components/bd-map/bd-map.component';
import {openDirections} from 'src/app/util/external-links';
import {BeatdownService} from '../../services/beatdown.service';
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

const MILES_OPTIONS = [10, 20, 30, 50, 100];
const DEFAULT_LIMIT = 30;

const MIN_FILTER_TEXT_LENGTH = 3;

/** How long to wait after the last keystroke before searching */
const SEARCH_DEBOUNCE_MS = 400;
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

  allBDs: Beatdown[];
  nearbyMap = new Map<string, Beatdown[]>;
  /** Where the next loadOneWeek starts, in days from today (null: from the top) */
  private nextDayOffset: number | null = null;
  ipLocation: IPLocation | null = null;

  days: Day[];
  limit = this.loadLimit();
  showRegion = false;
  filterText: string;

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
  private searchTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly subs = new Subscription();

  myLocation: Coords | null = null;
  selectedLocation: Coords | null = null;
  locationFailure = false;
  locationHelpLink = this.getLocationHelpLink();

  // Region selection
  showRegionSelector = false;
  cities: RegionCity[] = [];
  filteredCities: RegionCity[] = [];
  citySearchText = '';

  selectedCity: RegionCity | null = null;
  showRegionModal = false;
  showNearbyCities = false;

  constructor(
      private readonly beatdownService: BeatdownService,
      private readonly actionSheetController: ActionSheetController,
      private readonly platform: Platform,
      private readonly route: ActivatedRoute,
      private readonly router: Router,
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
    clearTimeout(this.searchTimer);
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

    return this.filterText ?
        `No F3 workouts matching "${this.filterText}"` :
        `No F3 workouts within ${this.limit} miles of your location`;
  }

  /**
   * Load the beatdowns from Firestore
   */
  loadBeatdowns() {
    this.beatdownService.getNearbyBeatdowns().subscribe({
      next: (beatdowns) => {
        this.allBDs = beatdowns;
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
      this.ipLocation = ipLocation;
      
      // Only set location if we don't have one yet
      if (!this.selectedLocation) {
        this.selectedLocation = {
          latitude: this.ipLocation.latitude,
          longitude: this.ipLocation.longitude
        };
        this.extractCities();
        this.setNearbyBeatdowns();
      }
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
    this.selectedLocation = {latitude, longitude};  // Set selected location to match my location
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
    this.locationFailure = true;
    this.myLocation = null;
    this.selectedLocation = null;
    this.fetchIPLocation();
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

    // filter down to the bds within N miles (as the crow flies)
    const inRange = this.allBDs.filter(bd => {
      const dist = this.distance(
          bd.lat,
          bd.long,
          this.selectedLocation.latitude,
          this.selectedLocation.longitude,
      );

      // Only set milesFromMe if we're using my location
      if (this.userLocation) {
        bd.milesFromMe = this.distance(
          bd.lat,
          bd.long,
          this.userLocation.latitude,
          this.userLocation.longitude,
        );
      }

      return this.filterText ? this.appliesToFilter(bd) : dist < this.limit;
    });

    // the type chips come from what's actually around; the chosen one then
    // narrows the list
    this.typeOptions = this.buildTypeOptions(inRange);
    if (!this.typeOptions.includes(this.typeFilter)) this.typeFilter = ALL_TYPES;
    const nearby = inRange.filter(bd => this.matchesType(bd));

    // sort the bds by distance from your location if using my location,
    // otherwise sort by time and then alphabetically
    if (this.userLocation) {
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
      this.filterText ?? '', this.typeFilter,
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
        if (!this.userLocation &&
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
    const lead = this.userLocation ? 'Closest' : 'First';
    return `${lead} beatdown ${when}${sub ? ` · ${sub}` : ''}`;
  }

  /** The blue "you are here" dot: only where we actually know that */
  get homePoint(): MapPoint | null {
    const location = this.userLocation;
    return location ? {lat: location.latitude, long: location.longitude} : null;
  }

  /** The search radius ring, drawn around the place being searched */
  get ringCenter(): MapPoint | null {
    const location = this.selectedLocation;
    return location && !this.filterText ? {lat: location.latitude, long: location.longitude} : null;
  }

  /** The search box: wait for a pause in typing, then filter */
  onSearchInput(event: Event) {
    this.filterText = (event.target as HTMLInputElement).value;
    clearTimeout(this.searchTimer);
    this.searchTimer = setTimeout(() => this.setNearbyBeatdowns(), SEARCH_DEBOUNCE_MS);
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
   * Return true if the provided beatdown applies to the filter
   */
  appliesToFilter(bd: Beatdown): boolean {
    const {name, address, region, notes, type} = bd;
    return [name, address, region, notes, type].some(field => {
      return field?.toLowerCase().includes(this.filterText?.toLowerCase());
    });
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
    
    this.filteredCities = [...this.cities];
  }

  /**
   * Filter cities based on search text
   */
  filterCities(event: any) {
    const searchText = event.target.value.toLowerCase();
    this.citySearchText = searchText;
    
    if (!searchText) {
      this.filteredCities = [...this.cities];
      return;
    }

    // Check if the search text matches a state name
    const matchingStates = Object.entries(STATE_MAP).filter(([state, abbr]) => state.toLowerCase().includes(searchText) || abbr.toLowerCase().includes(searchText));

    this.filteredCities = this.cities.filter(rc => {
      // If searching for a state, check if the city's state matches
      if (matchingStates.length > 0) {
        const cityState = rc.city.split(',').pop()?.trim().toLowerCase();
        if (matchingStates.some(([state, abbr]) => cityState === state.toLowerCase() || cityState === abbr.toLowerCase())) {
          return true;
        }
      }
      
      // Otherwise do the normal city/region search
      return rc.city.toLowerCase().includes(searchText) || 
             rc.regions.some(r => r.toLowerCase().includes(searchText));
    });
  }

  /**
   * Handle city selection
   */
  selectCity(city: RegionCity) {
    this.selectedCity = city;
    this.selectedLocation = {
      latitude: city.lat,
      longitude: city.long
    };
    this.locationFailure = false;
    this.showRegionModal = false;
    this.setNearbyBeatdowns();
  }

  /**
   * When user selects "My Location" from modal
   */
  selectMyLocation() {
    this.selectedCity = null;
    this.showRegionModal = false;
    this.selectedLocation = {
      latitude: this.myLocation?.latitude,
      longitude: this.myLocation?.longitude
    };
    
    // If we already know location access is denied, don't try again
    if (this.locationFailure) {
      return;
    }
    
    this.setMyLocation();
  }

  /**
   * For the "From" dropdown label
   */
  get fromLabel(): string {
    if (this.selectedCity) return `${this.selectedCity.city}`;
    if (this.userLocation && this.selectedLocation) return 'My Location';
    return 'Choose Location';
  }

  /**
   * Get the user's current location, preferring myLocation and falling back to ipLocation
   */
  get userLocation(): Coords | null {
    if (this.myLocation) {
      return this.myLocation;
    }
    if (this.ipLocation) {
      return {
        latitude: this.ipLocation.latitude,
        longitude: this.ipLocation.longitude
      };
    }
    return null;
  }

  /**
   * Show modal
   */
  openRegionModal() {
    this.showRegionModal = true;
    this.citySearchText = '';
    this.filteredCities = [...this.cities];
  }

  /**
   * Hide modal
   */
  closeRegionModal() {
    this.showRegionModal = false;
  }

  clearSearch() {
    clearTimeout(this.searchTimer);
    this.filterText = '';
    this.setNearbyBeatdowns();
  }

  /**
   * Get a friendly message about the approximate location
   */
  get approximateLocationMessage(): string {
    if (!this.userLocation) return '';

    // if we have the user's location, just point them to nearby cities
    if (this.myLocation) {
      return `Here are some of the closest cities where you can find F3 workouts:`;
    }
    
    // if we don't have the user's location, use the IP location and tell them how we know
    let location = this.ipLocation.city;
    if (this.ipLocation.region && this.ipLocation.region !== location) {
      location = `${location}, ${this.ipLocation.region}`;
    } else if (this.ipLocation.country_name && this.ipLocation.country_name !== location) {
      location = `${location}, ${this.ipLocation.country_name}`;
    }
    return `Based on your IP address, you appear to be near ${location}. Here are some of the closest cities where you can find F3 workouts:`;
  }
}
