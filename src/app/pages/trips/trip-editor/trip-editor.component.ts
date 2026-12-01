import {Component, Input, OnDestroy, OnInit} from '@angular/core';
import {ModalController} from '@ionic/angular';
import {DEFAULT_TRIP_RADIUS, MAX_TRIP_DAYS, Trip, TRIP_RADIUS_OPTIONS} from 'src/app/models/trip';
import {GeocodeResult, GeocodingService} from 'src/app/services/geocoding.service';
import {TripsService} from 'src/app/services/trips.service';
import {CityOption} from 'src/app/util/cities';
import {addDays, eachDay, todayISO, toLocalISO} from 'src/app/util/dates';
import {milesBetween} from 'src/app/util/geo';
import {happensOn} from 'src/app/util/workouts';

import {Beatdown} from '../../nearby/nearby.page';

/** How many F3 cities to suggest while typing */
const CITY_SUGGESTIONS = 5;
/** Typing pauses this long before addresses are looked up */
const TYPEAHEAD_DEBOUNCE_MS = 350;

/**
 * Add or edit a trip: pick a place (an address via the geocoder, or one of
 * the cities that already has F3 workouts), the dates, and how far to look.
 */
@Component({
  selector: 'app-trip-editor',
  templateUrl: './trip-editor.component.html',
  styleUrls: ['./trip-editor.component.scss'],
})
export class TripEditorComponent implements OnInit, OnDestroy {
  /** Present when editing; absent for a new trip */
  @Input() trip?: Trip;
  /** Cities with F3 workouts, for instant suggestions without a lookup */
  @Input() cities: CityOption[] = [];
  /** Every workout, to preview what a trip will turn up before it's saved */
  @Input() beatdowns: Beatdown[] = [];

  /** What the trip as entered would find; null until a place is picked */
  preview: {count: number; days: number; closestMiles: number|null}|null = null;

  readonly radiusOptions = TRIP_RADIUS_OPTIONS;
  readonly maxTripDays = MAX_TRIP_DAYS;
  readonly minDate = todayISO();
  readonly maxDate = toLocalISO(addDays(new Date(), 366));

  query = '';
  place: GeocodeResult|null = null;
  name = '';
  startDate = todayISO();
  endDate = todayISO();
  radiusMiles = DEFAULT_TRIP_RADIUS;

  citySuggestions: CityOption[] = [];
  addressResults: GeocodeResult[] = [];
  searching = false;
  searchError = '';
  searched = false;

  private typeTimer: ReturnType<typeof setTimeout>|null = null;
  /** Counts lookups, so a slow answer to an older query can't replace a newer one */
  private lookupSeq = 0;

  constructor(
      private readonly modalCtrl: ModalController,
      private readonly geocoding: GeocodingService,
      private readonly trips: TripsService,
  ) {}

  ngOnInit() {
    // the nearby tab's miles setting is a good default for a new trip too
    const savedMiles = Number(localStorage.getItem('miles'));
    if (TRIP_RADIUS_OPTIONS.includes(savedMiles)) {this.radiusMiles = savedMiles;}

    if (this.trip) {
      this.place = {
        label: this.trip.name,
        placeName: this.trip.placeName,
        lat: this.trip.lat,
        long: this.trip.long,
      };
      this.name = this.trip.name;
      this.startDate = this.trip.startDate;
      this.endDate = this.trip.endDate;
      this.radiusMiles = this.trip.radiusMiles;
    }
    this.updatePreview();
  }

  /** Count the workouts the trip as entered would line up */
  updatePreview() {
    if (!this.place || !this.startDate || !this.endDate || this.tooLong) {
      this.preview = null;
      return;
    }
    const nearby = this.beatdowns
        .map(bd => ({bd, miles: milesBetween(bd.lat, bd.long, this.place.lat, this.place.long)}))
        .filter(entry => entry.miles <= this.radiusMiles);
    const [first, last] = [this.startDate, this.endDate].sort();
    const days = eachDay(first, last, MAX_TRIP_DAYS);
    let count = 0;
    let closestMiles: number|null = null;
    for (const dateISO of days) {
      for (const {bd, miles} of nearby) {
        if (!happensOn(bd, dateISO) || bd.exceptions?.[dateISO]?.status === 'closed') {continue;}
        count++;
        if (closestMiles === null || miles < closestMiles) {closestMiles = miles;}
      }
    }
    this.preview = {count, days: days.length, closestMiles};
  }

  setRadius(miles: number) {
    this.radiusMiles = miles;
    this.updatePreview();
  }

  ngOnDestroy() {
    clearTimeout(this.typeTimer);
  }

  get isEdit(): boolean {
    return !!this.trip;
  }

  get canSave(): boolean {
    return !!this.place && !!this.startDate && !!this.endDate;
  }

  get dayCount(): number {
    if (!this.startDate || !this.endDate) {return 0;}
    const [a, b] = [this.startDate, this.endDate].sort();
    return eachDay(a, b, MAX_TRIP_DAYS + 1).length;
  }

  get tooLong(): boolean {
    return this.dayCount > MAX_TRIP_DAYS;
  }

  /**
   * Typing: matching F3 cities show instantly (no network), and after a
   * short pause so do matching addresses.
   */
  onQueryInput(event: Event) {
    this.query = `${(event.target as HTMLInputElement)?.value ?? ''}`;
    this.addressResults = [];
    this.searchError = '';
    this.searched = false;
    const q = this.query.trim().toLowerCase();
    this.citySuggestions = q.length < 2 ? [] :
        this.cities.filter(c => c.city.toLowerCase().includes(q) ||
                                c.regions.some(r => r.toLowerCase().includes(q)))
            .slice(0, CITY_SUGGESTIONS);

    clearTimeout(this.typeTimer);
    this.lookupSeq++;  // anything still in flight is for older text
    this.searching = false;
    if (q.length >= 3) {
      this.typeTimer = setTimeout(() => this.lookup(text => this.geocoding.suggest(text)), TYPEAHEAD_DEBOUNCE_MS);
    }
  }

  /** Enter: the thorough address search, for what the typeahead didn't find */
  searchAddress() {
    clearTimeout(this.typeTimer);
    return this.lookup(text => this.geocoding.search(text));
  }

  private async lookup(find: (text: string) => Promise<GeocodeResult[]>) {
    const q = this.query.trim();
    if (q.length < 3) {return;}
    const seq = ++this.lookupSeq;
    this.searching = true;
    this.searchError = '';
    try {
      const results = await find(q);
      if (seq !== this.lookupSeq) {return;}
      this.addressResults = results;
      this.searched = true;
    } catch (error) {
      if (seq !== this.lookupSeq) {return;}
      console.error('Address lookup failed:', error);
      this.searchError = 'Address lookup failed. Check your connection and try again.';
    } finally {
      if (seq === this.lookupSeq) {this.searching = false;}
    }
  }

  pickCity(city: CityOption) {
    this.choose({
      label: city.city,
      placeName: `${city.city} (${city.regions.join(', ')})`,
      lat: city.lat,
      long: city.long,
    });
  }

  pickAddress(result: GeocodeResult) {
    this.choose(result);
  }

  /** Back to the search box to pick a different place */
  changePlace() {
    clearTimeout(this.typeTimer);
    this.lookupSeq++;
    this.searching = false;
    this.place = null;
    this.query = '';
    this.citySuggestions = [];
    this.addressResults = [];
    this.searched = false;
    this.preview = null;
  }

  /** Native date inputs: the OS picker on phones, a clearable field on desktop */
  onStartChange(event: Event) {
    const input = event.target as HTMLInputElement;
    this.startDate = isoDate(input.value) || this.startDate;
    input.value = this.startDate;
    if (this.endDate < this.startDate) {
      this.endDate = this.startDate;
    }
    this.updatePreview();
  }

  onEndChange(event: Event) {
    const input = event.target as HTMLInputElement;
    this.endDate = isoDate(input.value) || this.endDate;
    input.value = this.endDate;
    if (this.endDate < this.startDate) {
      this.startDate = this.endDate;
    }
    this.updatePreview();
  }

  cancel() {
    this.modalCtrl.dismiss(null, 'cancel');
  }

  save() {
    if (!this.canSave || this.tooLong) {return;}
    const trip: Trip = {
      id: this.trip?.id ?? this.trips.newId(),
      name: this.name.trim() || this.place.label,
      placeName: this.place.placeName,
      lat: this.place.lat,
      long: this.place.long,
      startDate: this.startDate,
      endDate: this.endDate,
      radiusMiles: this.radiusMiles,
      createdAt: this.trip?.createdAt ?? Date.now(),
    };
    this.modalCtrl.dismiss(trip, 'save');
  }

  private choose(place: GeocodeResult) {
    clearTimeout(this.typeTimer);
    this.lookupSeq++;
    this.searching = false;
    this.place = place;
    // a new trip takes the place's name; an edit keeps whatever it was called
    if (!this.isEdit || !this.name.trim()) {this.name = place.label;}
    this.citySuggestions = [];
    this.addressResults = [];
    this.updatePreview();
  }
}

/** Only a complete YYYY-MM-DD counts; a cleared field keeps the previous date */
function isoDate(value: unknown): string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : '';
}
