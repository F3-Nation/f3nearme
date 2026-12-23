import {Component, OnDestroy, OnInit, ViewChild} from '@angular/core';
import {ActivatedRoute, Router} from '@angular/router';
import {Subscription} from 'rxjs';
import {BdMapComponent, MapPin} from 'src/app/components/bd-map/bd-map.component';
import {REGION_PAGES, RegionPage} from 'src/app/config/region-pages';
import {ContactLink, contactLinks, emailLink} from 'src/app/util/contacts';
import {addDays, DAY_NAMES, relativeDayLabel, toLocalISO} from 'src/app/util/dates';
import {startMinutes} from 'src/app/util/exceptions';
import {firstDayOffset, Occurrence, occurrenceOn, startLabel, TimeParts, timeParts, typeLabel, TypeTone, typeTone} from 'src/app/util/workouts';

import {BeatdownService} from '../../services/beatdown.service';
import {Beatdown, RegionContact} from '../nearby/nearby.page';

/** One workout on the weekly schedule */
interface ScheduleRow {
  bd: Beatdown;
  time: TimeParts;
  type: string;
  tone: TypeTone;
  /** Its next meeting, when that one is closed, moved or at another time */
  next: Occurrence|null;
}

interface ScheduleDay {
  name: string;   // Monday
  today: boolean;
  rows: ScheduleRow[];
}

interface EventRow {
  bd: Beatdown;
  when: string;   // "Sat, Dec 12"
  time: string;   // "7:00 AM"
}

/** Monday first, the way a training week reads */
const WEEK = [1, 2, 3, 4, 5, 6, 0];
const ALL = 'All';

/**
 * A region's own page: who to contact, where it meets, and its week. Built
 * from the same published workout file as the rest of the app, so it costs
 * nothing extra to serve.
 */
@Component({
  selector: 'app-region',
  templateUrl: './region.page.html',
  styleUrls: ['./region.page.scss'],
})
export class RegionPageComponent implements OnInit, OnDestroy {
  @ViewChild(BdMapComponent) map?: BdMapComponent;

  page: RegionPage|null = null;
  loading = true;
  error = false;

  /** "All", then each region the page covers that has workouts */
  filters: string[] = [];
  filter = ALL;
  /** The region's website, a number to call or text and social accounts, where it has listed any */
  links: ContactLink[] = [];
  /** Where to write: the page's own address, or else the one a region has listed */
  email: ContactLink|null = null;

  workoutCount = 0;
  locationCount = 0;
  days: ScheduleDay[] = [];
  events: EventRow[] = [];
  pins: MapPin[] = [];
  mapFitKey = '';
  selectedPinId: string|null = null;
  /** The workouts at the tapped pin */
  selectedHere: ScheduleRow[] = [];

  private all: Beatdown[] = [];
  private byPin = new Map<string, Beatdown[]>();
  private readonly subs = new Subscription();

  constructor(
      private readonly route: ActivatedRoute,
      private readonly router: Router,
      private readonly beatdowns: BeatdownService,
  ) {}

  ngOnInit() {
    const slug = this.route.snapshot.data['region'];
    this.page = REGION_PAGES.find(page => page.slug === slug) ?? null;
    if (!this.page) {
      void this.router.navigateByUrl('/nearby');
      return;
    }
    this.email = emailLink(this.page.email);
    const regions = new Set(this.page.regions);
    this.subs.add(this.beatdowns.getNearbyBeatdowns().subscribe({
      next: beatdowns => {
        this.all = beatdowns.filter(bd => regions.has(bd.region));
        const present = this.page.regions.filter(name => this.all.some(bd => bd.region === name));
        this.filters = present.length > 1 ? [ALL, ...present] : [];
        this.loading = false;
        this.build();
      },
      error: () => {
        this.error = true;
        this.loading = false;
      },
    }));
    void this.beatdowns.getRegionContacts().then(contacts => {
      // the regions share one site and set of accounts: take the first of each
      const merged = this.page.regions.map(name => contacts[name] ?? {}).reduce((sum, contact) => ({
        website: sum.website || contact.website,
        email: sum.email || contact.email,
        facebook: sum.facebook || contact.facebook,
        instagram: sum.instagram || contact.instagram,
        twitter: sum.twitter || contact.twitter,
        phone: sum.phone || contact.phone,
      }), {} as RegionContact);
      this.email = this.email ?? emailLink(merged.email);
      // the address has the button beside these
      this.links = contactLinks({...merged, website: this.page.website || merged.website, email: undefined});
    });
  }

  ngOnDestroy() {
    this.subs.unsubscribe();
  }

  pickFilter(filter: string) {
    this.filter = filter;
    this.build();
  }

  /** A pin: list what meets there */
  onPinSelect(pinId: string) {
    this.selectedPinId = pinId;
    this.selectedHere = (this.byPin.get(pinId) ?? []).map(bd => this.row(bd, new Date()))
        .sort((a, b) => WEEK.indexOf(DAY_NAMES.indexOf(a.bd.dayOfWeek)) - WEEK.indexOf(DAY_NAMES.indexOf(b.bd.dayOfWeek)) ||
            startMinutes(a.bd.timeString) - startMinutes(b.bd.timeString));
  }

  clearPin() {
    this.selectedPinId = null;
    this.selectedHere = [];
  }

  dayLabel(row: ScheduleRow): string {
    const day = row.bd.dayOfWeek;
    return day ? day[0].toUpperCase() + day.slice(1) : '';
  }

  trackByDay(_index: number, day: ScheduleDay): string {
    return day.name;
  }

  trackByRow(_index: number, row: ScheduleRow): string {
    return row.bd.id;
  }

  /** Re-derive the schedule, the events and the pins for the picked region */
  private build() {
    const now = new Date();
    const shown = this.all.filter(bd => this.filter === ALL || bd.region === this.filter);
    const weekly = shown.filter(bd => !bd.date);
    const today = DAY_NAMES[now.getDay()];

    this.days = WEEK.map(index => DAY_NAMES[index]).map(name => ({
      name: name[0].toUpperCase() + name.slice(1),
      today: name === today,
      rows: weekly.filter(bd => bd.dayOfWeek === name)
          .sort((a, b) => startMinutes(a.timeString) - startMinutes(b.timeString) || a.name.localeCompare(b.name))
          .map(bd => this.row(bd, now)),
    })).filter(day => day.rows.length > 0);

    const todayISO = toLocalISO(now);
    this.events = shown.filter(bd => bd.date && bd.date >= todayISO)
        .sort((a, b) => a.date.localeCompare(b.date) || startMinutes(a.timeString) - startMinutes(b.timeString))
        .map(bd => ({bd, when: relativeDayLabel(bd.date, now), time: startLabel(bd.timeString)}));

    // one pin per place, named for what meets there
    this.byPin = new Map<string, Beatdown[]>();
    for (const bd of weekly) {
      const key = `${bd.lat},${bd.long}`;
      this.byPin.set(key, [...(this.byPin.get(key) ?? []), bd]);
    }
    this.pins = Array.from(this.byPin.entries()).map(([key, here]) => ({
      id: key,
      lat: here[0].lat,
      long: here[0].long,
      label: shortName(here),
      title: `${here[0].name}, ${here[0].address}`,
    }));
    this.workoutCount = weekly.length;
    this.locationCount = this.byPin.size;
    this.clearPin();
    this.mapFitKey = `${this.filter}:${this.pins.length}`;
  }

  private row(bd: Beatdown, now: Date): ScheduleRow {
    return {bd, time: timeParts(bd.timeString), type: typeLabel(bd.type), tone: typeTone(bd.type), next: nextChange(bd, now)};
  }
}

/** The workout's next meeting, if it's closed, moved or at another time; else null */
function nextChange(bd: Beatdown, now: Date): Occurrence|null {
  if (!bd.exceptions) return null;
  const first = firstDayOffset(now);
  for (let i = first; i < first + 7; i++) {
    const day = addDays(now, i);
    if (DAY_NAMES[day.getDay()] !== bd.dayOfWeek) continue;
    const occ = occurrenceOn(bd, toLocalISO(day));
    return occ.closed || occ.moved || occ.timeChanged ? occ : null;
  }
  return null;
}

/** A pin's label: the name the workouts there share, or the first with a count */
function shortName(here: Beatdown[]): string {
  const names = Array.from(new Set(here.map(bd => bd.name)));
  return names.length === 1 ? names[0] : `${names[0]} +${names.length - 1}`;
}
