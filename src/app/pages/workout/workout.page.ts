import { Component, OnInit, Optional } from '@angular/core';
import { ActivatedRoute, Router } from '@angular/router';
import { BeatdownService } from '../../services/beatdown.service';
import { Beatdown, InstanceException } from '../nearby/nearby.page';
import { upcomingExceptions } from 'src/app/util/exceptions';
import { DAY_NAMES, relativeDayLabel, whenLabel } from 'src/app/util/dates';
import { IonRouterOutlet, NavController, ToastController } from '@ionic/angular';
import { directionsWebUrl, openDirections, openPlace, openWebsite } from 'src/app/util/external-links';
import { MapPin } from 'src/app/components/bd-map/bd-map.component';
import { milesBetween } from 'src/app/util/geo';
import { Occurrence, occurrencesOn, startLabel, TimeParts, timeParts, typeLabel, TypeTone, typeTone, upcomingOccurrences } from 'src/app/util/workouts';
import { startMinutes } from 'src/app/util/exceptions';
import { ContactLink, contactLinks } from 'src/app/util/contacts';

/** A line in "Upcoming here": one workout at this location on one date */
interface UpcomingRow {
  occ: Occurrence;
  dateLabel: string;
  time: string;
  /** another workout that shares this location, rather than the one on the page */
  other: boolean;
}

/** One cell of the weekly grid */
interface WeekCell {
  short: string;          // MON
  time: string;           // "5:30", '' when nothing meets that day
  more: number;           // further workouts here the same day
  /** this page's own day */
  current: boolean;
  /** the workout to open from this cell (another one at this location) */
  linkId: string | null;
}

/** Another workout the same morning, close by */
interface NearbyRow {
  bd: Beatdown;
  miles: number;
  time: string;
  type: string;
  hc?: number;
}

/** How far to look for "same morning, nearby" */
const NEARBY_MILES = 10;
const NEARBY_COUNT = 4;
/** How many days of "Upcoming here" to list */
const UPCOMING_DAYS = 14;

@Component({
  selector: 'app-workout',
  templateUrl: './workout.page.html',
  styleUrls: ['./workout.page.scss']
})
export class WorkoutPage implements OnInit {
  workout: Beatdown;
  relatedWorkouts: Beatdown[] = [];
  /** Another workout meets weekly at this spot (one-time events there don't count) */
  weeklyHere = false;
  /** The related workouts that don't meet in the next two weeks, so "Upcoming here" can't show them */
  moreHere: Beatdown[] = [];
  directionsUrl: string;
  loading = true;
  error = false;
  canShare = false;
  /** "Today", "Tomorrow" or "Thursday, Oct 9" for the Q/HC info, or '' once it is stale */
  nextLabel = '';
  /** Upcoming closed or time-changed occurrences (next 30 days), labeled like nextLabel */
  exceptions: Array<{label: string; exception: InstanceException}> = [];
  /**
   * Ways to reach the region, where it has listed any: its website, social
   * accounts, and an email and a number to call or text (the AO's own, or
   * else the region's)
   */
  contactLinks: ContactLink[] = [];

  type = '';
  tone: TypeTone = 'other';
  pins: MapPin[] = [];
  /** The next time this workout actually meets (closed days skipped) */
  next: Occurrence | null = null;
  nextTime: TimeParts | null = null;
  nextDayLabel = '';
  /** The featured panel's first line: "Saturday beatdown · Dec 5" */
  nextEyebrow = '';
  /** Another day's workout at this spot that meets before this one next does */
  sooner: UpcomingRow | null = null;
  /** Other days' workouts meet at this same location */
  sharesSpot = false;
  upcoming: UpcomingRow[] = [];
  week: WeekCell[] = [];
  nearby: NearbyRow[] = [];

  constructor(
    private route: ActivatedRoute,
    private router: Router,
    private beatdownService: BeatdownService,
    private toastController: ToastController,
    private navCtrl: NavController,
    @Optional() private routerOutlet: IonRouterOutlet,
  ) {
    // Check if Web Share API is available
    this.canShare = 'share' in navigator;
  }

  ngOnInit() {
    const id = this.route.snapshot.paramMap.get('id');
    if (!id) {
      this.error = true;
      this.loading = false;
      return;
    }

    this.loadWorkout(id);
  }

  private loadWorkout(id: string) {
    this.beatdownService.getBeatdown(id).subscribe({
      next: (workout) => {
        if (!workout) {
          // Beatdown is deleted or doesn't exist - try partial ID match
          this.beatdownService.findBeatdownsByPartialId(id).subscribe({
            next: (matchingBeatdowns) => {
              if (matchingBeatdowns.length > 0) {
                // Found a match - redirect to the correct URL
                // Angular will re-initialize the component with the new route
                const matchedId = matchingBeatdowns[0].id;
                this.router.navigate(['/workout', matchedId], { replaceUrl: true });
              } else {
                // No match found
                this.error = true;
                this.loading = false;
              }
            },
            error: (err) => {
              console.error('Error searching for beatdown:', err);
              this.error = true;
              this.loading = false;
            }
          });
          return;
        }
        this.workout = workout;
        this.type = typeLabel(workout.type);
        this.tone = workout.date ? 'event' : typeTone(workout.type);
        this.pins = [{id: workout.id, lat: workout.lat, long: workout.long, label: workout.name}];
        this.nextLabel = this.getNextLabel(workout.nextDate);
        // no Q/HC line for an occurrence that isn't happening
        if (workout.nextDate && workout.exceptions?.[workout.nextDate]?.status === 'closed') {
          this.nextLabel = '';
        }
        this.exceptions = upcomingExceptions(workout, new Date())
          .map(({dateISO, exception}) => ({label: this.getNextLabel(dateISO), exception}));
        this.directionsUrl = directionsWebUrl(workout.lat, workout.long);
        // what the workout itself carries, until its region's list is in
        this.contactLinks = contactLinks(workout);
        void this.beatdownService.getRegionContacts().then(regions => {
          if (this.workout !== workout) return;
          const region = regions[workout.region];
          this.contactLinks = contactLinks({
            ...region,
            website: region?.website || workout.website,
            email: workout.email || region?.email,
            phone: workout.phone || region?.phone,
          });
        });
        this.buildSchedule();
        this.loadRelatedWorkouts();
        this.loadNearby();
        this.loading = false;
      },
      error: (err) => {
        console.error('Error loading workout:', err);
        this.error = true;
        this.loading = false;
      }
    });
  }

  async shareWorkout() {
    const url = window.location.href;
    const title = `${this.workout.name} - ${whenLabel(this.workout)} at ${this.workout.timeString}`;
    const text = `Check out this F3 workout: ${this.workout.name} at ${this.workout.address}`;

    if (this.canShare) {
      try {
        await navigator.share({
          title,
          text,
          url
        });
      } catch (err) {
        console.error('Error sharing:', err);
        this.copyToClipboard(url);
      }
    } else {
      this.copyToClipboard(url);
    }
  }

  private async copyToClipboard(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      const toast = await this.toastController.create({
        message: 'Link copied to clipboard!',
        duration: 2000,
        position: 'bottom'
      });
      toast.present();
    } catch (err) {
      console.error('Error copying to clipboard:', err);
    }
  }

  private loadRelatedWorkouts() {
    if (!this.workout) return;

    this.beatdownService.getBeatdownsByLatLong(this.workout.lat, this.workout.long).subscribe({
      next: (workouts) => {
        // Filter out the current workout and sort by day
        this.relatedWorkouts = workouts
          .filter(w => w.id !== this.workout.id)
          .sort((a, b) => {
            // one-time events first, soonest first, then the weekly schedule
            const days = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
            return (a.date ?? '9').localeCompare(b.date ?? '9') ||
              days.indexOf(a.dayOfWeek) - days.indexOf(b.dayOfWeek);
          });
        this.buildSchedule();
      },
      error: (err) => {
        console.error('Error loading related workouts:', err);
      }
    });
  }

  /**
   * What's on at this location: the next time this workout meets, the next
   * two weeks across everything that shares the spot, and the weekly grid.
   */
  private buildSchedule() {
    const now = new Date();
    const here = [this.workout, ...this.relatedWorkouts];
    const occurrences = upcomingOccurrences(here, now, UPCOMING_DAYS);

    this.next = occurrences.find(o => o.bd.id === this.workout.id && !o.closed) ?? null;
    this.nextTime = this.next ? timeParts(this.next.timeString) : null;
    this.nextDayLabel = this.next ? this.getNextLabel(this.next.dateISO) : '';

    const listed = new Set(occurrences.map(occ => occ.bd.id));
    this.moreHere = this.relatedWorkouts.filter(bd => !listed.has(bd.id));

    this.upcoming = occurrences.map(occ => ({
      occ,
      dateLabel: relativeDayLabel(occ.dateISO, now),
      time: startLabel(occ.timeString),
      other: occ.bd.id !== this.workout.id,
    }));

    // This page is one day's workout. Where the spot hosts other days too,
    // "next beatdown" would read as "nothing here until then", so name the
    // day instead and point at anything that meets sooner.
    this.weeklyHere = this.relatedWorkouts.some(bd => !bd.date);
    const sharesSpot = !this.workout.date && this.weeklyHere;
    this.sharesSpot = sharesSpot;
    if (!this.next) {
      this.nextEyebrow = '';
    } else if (sharesSpot) {
      const short = relativeDayLabel(this.next.dateISO, now).replace(/^\w{3}, /, '');
      this.nextEyebrow = `${whenLabel(this.workout)} beatdown · ${short}`;
    } else {
      this.nextEyebrow = `${this.workout.date ? 'One-time event' : 'Next beatdown'} · ${this.nextDayLabel}`;
    }
    this.sooner = this.next ?
        this.upcoming.find(u => u.other && !u.occ.closed && u.occ.dateISO < this.next.dateISO) ?? null : null;

    // Monday first, the way a training week reads
    this.week = [1, 2, 3, 4, 5, 6, 0].map(index => {
      const dayName = DAY_NAMES[index];
      const onDay = here.filter(bd => !bd.date && bd.dayOfWeek === dayName)
          .sort((a, b) => startMinutes(a.timeString) - startMinutes(b.timeString));
      const mine = onDay.find(bd => bd.id === this.workout.id);
      const shown = mine ?? onDay[0];
      return {
        short: dayName.slice(0, 3).toUpperCase(),
        time: shown ? timeParts(shown.timeString).start : '',
        more: Math.max(0, onDay.length - 1),
        current: !!mine,
        linkId: shown && !mine ? shown.id : null,
      };
    });
  }

  /** Other workouts the same morning as the next one here, closest first */
  private loadNearby() {
    if (!this.next) return;
    const {dateISO} = this.next;
    const {lat, long} = this.workout;
    this.beatdownService.getNearbyBeatdowns().subscribe({
      next: (all) => {
        this.nearby = occurrencesOn(all, dateISO)
          .filter(o => !o.closed && !(o.bd.lat === lat && o.bd.long === long))
          .map(o => ({
            bd: o.bd,
            miles: milesBetween(o.bd.lat, o.bd.long, lat, long),
            time: timeParts(o.timeString).start,
            type: typeLabel(o.bd.type),
            hc: o.hc,
          }))
          .filter(row => row.miles <= NEARBY_MILES)
          .sort((a, b) => a.miles - b.miles)
          .slice(0, NEARBY_COUNT);
      },
      error: (err) => {
        console.error('Error loading nearby workouts:', err);
      }
    });
  }

  /**
   * Label the Q/HC enrichment by how far out it is. The sweep only knows
   * about the next occurrence, so anything already behind us is dropped
   * rather than shown against the wrong day.
   */
  private getNextLabel(nextDate?: string): string {
    if (!nextDate) {
      return '';
    }
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const [year, month, day] = nextDate.split('-').map(Number);
    const next = new Date(year, month - 1, day);
    const daysOut = Math.round((next.getTime() - today.getTime()) / 86400000);
    if (daysOut < 0) {
      return '';
    }
    if (daysOut === 0) {
      return 'Today';
    }
    if (daysOut === 1) {
      return 'Tomorrow';
    }
    return next.toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric' });
  }

  /** "Saturday" or, for a one-time event, "Saturday, Dec 5" */
  whenLabel(workout: Beatdown): string {
    return whenLabel(workout);
  }

  /** Back to wherever the visitor came from; a shared link lands on Find */
  goBack() {
    if (this.routerOutlet?.canGoBack()) {
      this.navCtrl.back();
    } else {
      this.navCtrl.navigateBack('/nearby');
    }
  }

  openWeekCell(cell: WeekCell) {
    if (cell.linkId) {
      this.router.navigate(['/workout', cell.linkId]);
    }
  }

  openWebsite() {
    if (this.workout.website) {
      openWebsite(this.workout.website);
    }
  }

  /** Directions to where a moved date meets */
  placeUrl(exception: InstanceException): string {
    return directionsWebUrl(exception.lat, exception.long);
  }

  openMoved(exception: InstanceException) {
    openDirections(exception.lat, exception.long);
  }

  openDirections() {
    openDirections(this.workout.lat, this.workout.long);
  }

  openMap() {
    openPlace(this.workout.lat, this.workout.long);
  }
}
