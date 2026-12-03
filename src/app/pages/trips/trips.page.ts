import {Component, OnDestroy, OnInit} from '@angular/core';
import {AlertController, ModalController, ToastController} from '@ionic/angular';
import {combineLatest, Subscription} from 'rxjs';
import {map} from 'rxjs/operators';
import {MapPin, MapPoint} from 'src/app/components/bd-map/bd-map.component';
import {Trip} from 'src/app/models/trip';
import {AccountUiService} from 'src/app/services/account-ui.service';
import {AuthService} from 'src/app/services/auth.service';
import {BeatdownService} from 'src/app/services/beatdown.service';
import {PushService, REMINDER_HOUR} from 'src/app/services/push.service';
import {TripsSyncService} from 'src/app/services/trips-sync.service';
import {TripsService} from 'src/app/services/trips.service';
import {CityOption, extractCities} from 'src/app/util/cities';
import {dateRangeLabel, dayOfWeek, daysFromToday, eachDay, relativeDayLabel} from 'src/app/util/dates';
import {startMinutes} from 'src/app/util/exceptions';
import {openDirections} from 'src/app/util/external-links';
import {formatPhone} from 'src/app/util/phone';
import {milesBetween} from 'src/app/util/geo';
import {firstDayOffset, occurrencesOn, pinTime, startLabel, TimeParts, timeParts, typeLabel} from 'src/app/util/workouts';

import {Beatdown, InstanceException} from '../nearby/nearby.page';

import {TripEditorComponent} from './trip-editor/trip-editor.component';

/** A workout as seen from a trip's address */
export interface TripBeatdown {
  bd: Beatdown;
  miles: number;
  exception?: InstanceException;
  /** the time to show: the one-off change on this date, else the usual */
  timeString: string;
  time: TimeParts;
  type: string;
  closed: boolean;
  /** Q and HC count, when the F3 calendar has them for this date */
  q?: string;
  hc?: number;
}

export interface TripDay {
  dateISO: string;
  label: string;        // Today, Tomorrow, Mon, Nov 17
  weekday: string;      // Monday
  color: string;        // this morning's color on the map and its column
  /** the closest workout that's actually on: the morning's pick */
  top: TripBeatdown|null;
  /** everything else that day, closest first */
  others: TripBeatdown[];
  beatdowns: TripBeatdown[];
  expanded: boolean;    // show every workout, not just the closest few
}

/** What a tapped pin on the trip map shows */
export interface PinDetail {
  tb: TripBeatdown;
  /** "Thu, Dec 24 · 5:30 AM" */
  when: string;
}

export interface TripView {
  trip: Trip;
  rangeLabel: string;
  radiusLabel: string;
  /** "in 7 days", "happening now", "past trip" */
  status: string;
  /** "3 mornings" / "2 mornings left" */
  mornings: string;
  days: TripDay[];
  workoutCount: number;
  closestMiles: number|null;
  coveredDays: number;
  region: string;
  past: boolean;
}

/** How many more workouts a day lists under its pick before "show more" */
const PREVIEW_COUNT = 2;
/** Mornings get a color each, repeating on long trips */
const DAY_COLORS = ['#ff7a3d', '#6cb8ee', '#e3b65c', '#b79be8', '#9ccf4a', '#ee8fb0', '#5fc9b4'];
/** Only the first mornings get a named pin; more would bury the map */
const MAX_DAY_PINS = 7;
const MAX_OTHER_PINS = 120;

@Component({
  selector: 'app-trips',
  templateUrl: 'trips.page.html',
  styleUrls: ['trips.page.scss'],
})
export class TripsPage implements OnInit, OnDestroy {
  allBDs: Beatdown[]|null = null;
  trips: Trip[] = [];
  views: TripView[] = [];
  pastViews: TripView[] = [];
  /** The trip on screen */
  selected: TripView|null = null;
  pins: MapPin[] = [];
  /** The pin tapped on the map, and the workout it stands for */
  selectedPinId: string|null = null;
  pinDetail: PinDetail|null = null;
  private pinDetails = new Map<string, PinDetail>();
  stay: MapPoint|null = null;
  cities: CityOption[] = [];
  loadError = false;

  readonly pushState$ = this.push.state$;
  readonly pushError$ = this.push.error$;
  readonly reminderHour = `${REMINDER_HOUR % 12 || 12}${REMINDER_HOUR >= 12 ? 'pm' : 'am'}`;
  sendingTest = false;

  /** Who is signed in, and whether their trips have reached the account */
  readonly account$ = combineLatest([this.auth.user$, this.sync.state$]).pipe(
      map(([user, state]) => ({signedIn: !!user, phone: formatPhone(user?.phoneNumber), state})));

  private selectedId: string|null = null;
  private subs = new Subscription();

  constructor(
      private readonly beatdownService: BeatdownService,
      private readonly tripsService: TripsService,
      private readonly push: PushService,
      private readonly modalCtrl: ModalController,
      private readonly alertCtrl: AlertController,
      private readonly toastCtrl: ToastController,
      private readonly auth: AuthService,
      private readonly sync: TripsSyncService,
      private readonly accountUi: AccountUiService,
  ) {}

  signIn() {
    void this.accountUi.signIn();
  }

  signOut() {
    void this.accountUi.signOut();
  }

  ngOnInit() {
    this.subs.add(this.tripsService.trips$.subscribe(trips => {
      this.trips = trips;
      this.rebuild();
    }));
    this.beatdownService.getNearbyBeatdowns().subscribe({
      next: (beatdowns) => {
        this.allBDs = beatdowns;
        this.cities = extractCities(beatdowns);
        this.rebuild();
      },
      error: (error) => {
        console.error('Error loading beatdowns:', error);
        this.allBDs = [];
        this.loadError = true;
        this.rebuild();
      },
    });
  }

  ngOnDestroy() {
    this.subs.unsubscribe();
  }

  /** The date may have rolled over since the tab was last shown */
  ionViewWillEnter() {
    this.rebuild();
  }

  get hasTrips(): boolean {
    return this.trips.length > 0;
  }

  /** Open the editor for a new trip */
  async addTrip() {
    await this.openEditor();
  }

  async editTrip(trip: Trip) {
    await this.openEditor(trip);
  }

  selectTrip(view: TripView) {
    this.selectedId = view.trip.id;
    this.selectedPinId = null;
    this.rebuild();
  }

  /** A pin on the trip map: show its workout */
  onPinSelect(pinId: string) {
    this.selectedPinId = pinId;
    this.refreshPins();
  }

  closePin() {
    this.selectedPinId = null;
    this.refreshPins();
  }

  /** Redraw the pins for the trip on screen, keeping the tapped one if it's still there */
  private refreshPins() {
    this.pins = this.selected ? this.buildPins(this.selected) : [];
    this.pinDetail = this.selectedPinId ? this.pinDetails.get(this.selectedPinId) ?? null : null;
    if (!this.pinDetail) {this.selectedPinId = null;}
  }

  async confirmDelete(trip: Trip) {
    const alert = await this.alertCtrl.create({
      header: 'Delete this trip?',
      message: `${trip.name} will be removed from your plans.`,
      buttons: [
        {text: 'Cancel', role: 'cancel'},
        {text: 'Delete', role: 'destructive', handler: () => this.tripsService.remove(trip.id)},
      ],
    });
    await alert.present();
  }

  toggleDay(day: TripDay) {
    day.expanded = !day.expanded;
  }

  visibleOthers(day: TripDay): TripBeatdown[] {
    return day.expanded ? day.others : day.others.slice(0, PREVIEW_COUNT);
  }

  hiddenCount(day: TripDay): number {
    return Math.max(0, day.others.length - PREVIEW_COUNT);
  }

  /** The address link: the phone's map app rather than a browser sheet. */
  openDirections(event: Event, bd: Beatdown) {
    event.preventDefault();
    event.stopPropagation();
    openDirections(bd.lat, bd.long);
  }

  /** The reminders toggle */
  async toggleReminders(event: Event) {
    const wantOn = !!(event as CustomEvent).detail?.checked;
    if (wantOn && this.push.state$.value !== 'on') {
      await this.push.enable();
    } else if (!wantOn && this.push.state$.value === 'on') {
      await this.push.disable();
    }
  }

  async sendTest() {
    if (this.sendingTest) {return;}
    this.sendingTest = true;
    try {
      const message = await this.push.sendTest();
      await this.toast(message);
    } catch (error) {
      console.error('Test reminder failed:', error);
      await this.toast((error as Error)?.message || 'Could not send a test reminder');
    } finally {
      this.sendingTest = false;
    }
  }

  trackByTrip(_index: number, view: TripView): string {
    return view.trip.id;
  }

  trackByDay(_index: number, day: TripDay): string {
    return day.dateISO;
  }

  private async openEditor(trip?: Trip) {
    const modal = await this.modalCtrl.create({
      component: TripEditorComponent,
      componentProps: {trip, cities: this.cities, beatdowns: this.allBDs ?? []},
      cssClass: 'trip-editor-modal',
    });
    await modal.present();
    const {data, role} = await modal.onDidDismiss<Trip>();
    if (role === 'save' && data) {
      try {
        // show the trip that was just saved
        this.selectedId = data.id;
        this.tripsService.save(data);
        await this.toast(trip ? 'Trip updated' : 'Trip saved');
      } catch (error) {
        await this.toast((error as Error).message);
      }
    }
  }

  /** Recompute every trip's per-day workout lists */
  private rebuild() {
    const now = new Date();
    const expanded = new Map<string, boolean>();
    for (const view of [...this.views, ...this.pastViews]) {
      for (const day of view.days) {
        if (day.expanded) {expanded.set(`${view.trip.id}|${day.dateISO}`, true);}
      }
    }

    const views = this.trips.map(trip => this.buildView(trip, now, expanded));
    this.views = views.filter(v => !v.past);
    this.pastViews = views.filter(v => v.past).reverse();

    // keep the trip on screen; otherwise the soonest, else the latest past one
    this.selected = views.find(v => v.trip.id === this.selectedId) ?? this.views[0] ?? this.pastViews[0] ?? null;
    this.selectedId = this.selected?.trip.id ?? null;
    this.stay = this.selected ? {lat: this.selected.trip.lat, long: this.selected.trip.long} : null;
    this.refreshPins();
  }

  private buildView(trip: Trip, now: Date, expanded: Map<string, boolean>): TripView {
    // like the nearby list: past noon, today's workouts are over
    const firstOffset = firstDayOffset(now);
    // everything in range, once, rather than measuring per day
    const inRange = (this.allBDs ?? [])
        .map(bd => ({bd, miles: milesBetween(bd.lat, bd.long, trip.lat, trip.long)}))
        .filter(entry => entry.miles <= trip.radiusMiles);
    const milesById = new Map(inRange.map(entry => [entry.bd.id, entry.miles] as [string, number]));
    const nearby = inRange.map(entry => entry.bd);

    const days: TripDay[] = eachDay(trip.startDate, trip.endDate)
        .filter(dateISO => daysFromToday(dateISO, now) >= firstOffset)
        .map((dateISO, index) => {
          const weekday = dayOfWeek(dateISO);
          const beatdowns = this.workoutsFor(nearby, milesById, dateISO);
          // The list leads with one-time events, so its first card isn't
          // always the nearest: the pick labelled "Closest" goes by miles.
          const top = beatdowns.filter(tb => !tb.closed)
              .reduce<TripBeatdown|null>((best, tb) => !best || tb.miles < best.miles ? tb : best, null);
          return {
            dateISO,
            label: relativeDayLabel(dateISO, now),
            weekday: weekday.charAt(0).toUpperCase() + weekday.slice(1),
            color: DAY_COLORS[index % DAY_COLORS.length],
            top,
            others: beatdowns.filter(tb => tb !== top),
            beatdowns,
            expanded: expanded.get(`${trip.id}|${dateISO}`) ?? false,
          };
        });

    const past = days.length === 0 && daysFromToday(trip.endDate, now) < firstOffset;
    const startsIn = daysFromToday(trip.startDate, now);
    const open = days.reduce((all, d) => all.concat(d.beatdowns.filter(tb => !tb.closed)), [] as TripBeatdown[]);
    const totalDays = eachDay(trip.startDate, trip.endDate).length;

    return {
      trip,
      rangeLabel: dateRangeLabel(trip.startDate, trip.endDate, now),
      radiusLabel: `${trip.radiusMiles} mi`,
      status: past ? 'Past trip' :
          startsIn > 1 ? `Trip · in ${startsIn} days` :
          startsIn === 1 ? 'Trip · starts tomorrow' : 'Trip · happening now',
      mornings: past ? plural(totalDays, 'day') :
          days.length < totalDays ? `${plural(days.length, 'morning')} left` : plural(days.length, 'morning'),
      days,
      workoutCount: days.reduce((sum, d) => sum + d.beatdowns.length, 0),
      closestMiles: open.length ? Math.min(...open.map(tb => tb.miles)) : null,
      coveredDays: days.filter(d => d.top).length,
      region: mostCommon(open.map(tb => tb.bd.region)),
      past,
    };
  }

  /** Workouts on that day within the trip's radius: one-time events, then closest first */
  private workoutsFor(nearby: Beatdown[], milesById: Map<string, number>, dateISO: string): TripBeatdown[] {
    return occurrencesOn(nearby, dateISO)
        .map(occ => ({
          bd: occ.bd,
          miles: milesById.get(occ.bd.id),
          exception: occ.exception,
          timeString: occ.timeString,
          time: timeParts(occ.timeString),
          type: typeLabel(occ.bd.type),
          closed: occ.closed,
          q: occ.q,
          hc: occ.hc,
        }))
        // one-time events lead the day so "show more" never hides them
        .sort((a, b) => Number(!a.bd.date) - Number(!b.bd.date) ||
                  a.miles - b.miles ||
                  startMinutes(a.timeString) - startMinutes(b.timeString));
  }

  /**
   * Each morning's pick as a named pin in that morning's color, then every
   * other spot in range as a plain time pin.
   */
  private buildPins(view: TripView): MapPin[] {
    const picks: MapPin[] = [];
    const taken = new Set<string>();
    this.pinDetails = new Map<string, PinDetail>();
    const detail = (id: string, day: TripDay, tb: TripBeatdown) =>
        this.pinDetails.set(id, {tb, when: `${day.label} · ${startLabel(tb.timeString)}`});
    const locationOf = (bd: Beatdown) => `${bd.lat},${bd.long}`;

    for (const day of view.days.slice(0, MAX_DAY_PINS)) {
      if (!day.top || taken.has(locationOf(day.top.bd))) {continue;}
      taken.add(locationOf(day.top.bd));
      detail(`${day.dateISO}|${day.top.bd.id}`, day, day.top);
      picks.push({
        id: `${day.dateISO}|${day.top.bd.id}`,
        lat: day.top.bd.lat,
        long: day.top.bd.long,
        label: `${day.weekday.slice(0, 3)} · ${day.top.bd.name}`,
        bg: day.color,
        fg: '#12161c',
      });
    }

    const others = new Map<string, {pin: MapPin; miles: number}>();
    for (const day of view.days) {
      for (const tb of day.beatdowns) {
        const location = locationOf(tb.bd);
        if (tb.closed || taken.has(location) || others.has(location)) {continue;}
        detail(tb.bd.id, day, tb);
        // the tapped pin names its workout, like the selected pin on Find
        const time = pinTime(tb.timeString);
        others.set(location, {
          miles: tb.miles,
          pin: {
            id: tb.bd.id,
            lat: tb.bd.lat,
            long: tb.bd.long,
            label: tb.bd.id === this.selectedPinId ? `${tb.bd.name} · ${time}` : time,
            title: tb.bd.name,
            kind: tb.bd.date ? 'event' : 'default',
          },
        });
      }
    }
    const rest = Array.from(others.values())
        .sort((a, b) => a.miles - b.miles)
        .slice(0, MAX_OTHER_PINS)
        .map(entry => entry.pin);
    return [...picks, ...rest];
  }

  private async toast(message: string) {
    const toast = await this.toastCtrl.create({message, duration: 2500, position: 'bottom'});
    await toast.present();
  }
}

const plural = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? '' : 's'}`;

/** The value that appears most often ('' for an empty list) */
const mostCommon = (values: string[]): string => {
  const counts = new Map<string, number>();
  let best = '';
  for (const value of values) {
    if (!value) {continue;}
    counts.set(value, (counts.get(value) ?? 0) + 1);
    if (!best || counts.get(value) > counts.get(best)) {best = value;}
  }
  return best;
};
