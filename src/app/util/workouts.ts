/**
 * Presentation helpers shared by the Find list, the workout page and the
 * trip planner: how a time string splits into a big start time and a small
 * tail, which color family a workout type belongs to, and which workouts
 * actually happen on a given date.
 */
import type {Beatdown, InstanceException} from '../pages/nearby/nearby.page';

import {addDays, dayOfWeek, toLocalISO} from './dates';
import {startMinutes} from './exceptions';

export interface TimeParts {
  /** "5:30", or "TBD" when the time string isn't a clock time */
  start: string;
  /** "AM" / "PM", or '' */
  meridiem: string;
  /** "6:15", or "1:00 PM" when the end falls in the other half of the day; '' if none */
  end: string;
}

const TIME_RANGE = /^\s*(\d{1,2}:\d{2})\s*(am|pm)(?:\s*-\s*(\d{1,2}:\d{2})\s*(am|pm))?/i;

/** Split "5:30 am - 6:15 am" for display */
export function timeParts(timeString: string|null|undefined): TimeParts {
  const match = TIME_RANGE.exec(timeString ?? '');
  if (!match) {
    return {start: 'TBD', meridiem: '', end: ''};
  }
  const meridiem = match[2].toUpperCase();
  const endMeridiem = (match[4] ?? '').toUpperCase();
  const end = match[3] ? (endMeridiem && endMeridiem !== meridiem ? `${match[3]} ${endMeridiem}` : match[3]) : '';
  return {start: match[1], meridiem, end};
}

/** "5:30 AM" */
export function startLabel(timeString: string|null|undefined): string {
  const {start, meridiem} = timeParts(timeString);
  return meridiem ? `${start} ${meridiem}` : start;
}

/** The short time a map pin carries: "5:30", or "5:30 PM" for the rare evening one */
export function pinTime(timeString: string|null|undefined): string {
  const {start, meridiem} = timeParts(timeString);
  return meridiem === 'PM' ? `${start} PM` : start;
}

export type TypeTone = 'bootcamp'|'run'|'ruck'|'gear'|'event'|'other';

/** Which badge color a workout type gets */
export function typeTone(type: string|null|undefined): TypeTone {
  const t = (type ?? '').toLowerCase();
  if (t.includes('boot')) {return 'bootcamp';}
  if (t.includes('run')) {return 'run';}
  if (t.includes('ruck')) {return 'ruck';}
  if (/gear|sand|kettle|weight|bag/.test(t)) {return 'gear';}
  return 'other';
}

/** Regions enter types by hand ("BOOTCAMP", "bootcamp"): one spelling for display and grouping */
export function typeLabel(type: string|null|undefined): string {
  const t = (type ?? '').trim();
  if (!t) {return 'Workout';}
  if (t === t.toUpperCase() || t === t.toLowerCase()) {
    return t.toLowerCase().replace(/(^|[\s/-])([a-z])/g, (_m, sep, ch) => sep + ch.toUpperCase());
  }
  return t;
}

/** Past noon, today's workouts are over; schedules start from tomorrow */
export function firstDayOffset(now: Date): number {
  return now.getHours() >= 12 ? 1 : 0;
}

/** A workout as it happens on one particular date */
export interface Occurrence {
  dateISO: string;
  bd: Beatdown;
  exception?: InstanceException;
  /** the time on this date: a one-off change if there is one, else the usual */
  timeString: string;
  closed: boolean;
  timeChanged: boolean;
  /** it meets somewhere other than the usual spot on this date */
  moved: boolean;
  /** where it meets on this date: the one-off place if it moved, else the usual */
  address: string;
  lat: number;
  long: number;
  /** the planned Q, where known: the next occurrence, or a published line-up */
  q?: string;
  /** the HC count, only known for the workout's next occurrence */
  hc?: number;
}

export function occurrenceOn(bd: Beatdown, dateISO: string): Occurrence {
  const exception = bd.exceptions?.[dateISO];
  const closed = exception?.status === 'closed';
  const timeChanged = exception?.status === 'different-time' && !!exception.timeString;
  const isNext = bd.nextDate === dateISO && !closed;
  const moved = !closed && !!exception?.address &&
      Number.isFinite(exception.lat) && Number.isFinite(exception.long);
  return {
    dateISO,
    bd,
    exception,
    timeString: timeChanged ? exception.timeString : bd.timeString,
    closed,
    timeChanged,
    moved,
    address: moved ? exception.address : bd.address,
    lat: moved ? exception.lat : bd.lat,
    long: moved ? exception.long : bd.long,
    q: closed ? undefined : ((isNext && bd.nextQ) || bd.upcomingQs?.[dateISO] || undefined),
    hc: isNext ? bd.hcCount : undefined,
  };
}

/** Does this workout fall on that date? One-time events only on their own date. */
export function happensOn(bd: Beatdown, dateISO: string, weekday = dayOfWeek(dateISO)): boolean {
  return bd.date ? bd.date === dateISO : bd.dayOfWeek === weekday;
}

/** Everything among these workouts that happens on the date (unsorted) */
export function occurrencesOn(bds: Beatdown[], dateISO: string): Occurrence[] {
  const weekday = dayOfWeek(dateISO);
  return bds.filter(bd => happensOn(bd, dateISO, weekday)).map(bd => occurrenceOn(bd, dateISO));
}

/**
 * The next `horizonDays` days of these workouts, soonest first. One-time
 * events further out than the horizon are included too, so an event page
 * never shows an empty schedule.
 */
export function upcomingOccurrences(bds: Beatdown[], now: Date, horizonDays = 14): Occurrence[] {
  const first = firstDayOffset(now);
  const result: Occurrence[] = [];
  let lastISO = '';
  for (let i = first; i < first + horizonDays; i++) {
    lastISO = toLocalISO(addDays(now, i));
    result.push(...occurrencesOn(bds, lastISO).sort(byStart));
  }
  const later = bds.filter(bd => bd.date && bd.date > lastISO)
      .map(bd => occurrenceOn(bd, bd.date))
      .sort((a, b) => a.dateISO.localeCompare(b.dateISO) || byStart(a, b));
  return [...result, ...later];
}

const byStart = (a: Occurrence, b: Occurrence) =>
    startMinutes(a.timeString) - startMinutes(b.timeString) || a.bd.name.localeCompare(b.bd.name);
