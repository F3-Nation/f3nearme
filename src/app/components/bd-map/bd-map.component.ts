import {AfterViewInit, Component, ElementRef, EventEmitter, Input, NgZone, OnChanges, OnDestroy, Output, SimpleChanges, ViewChild} from '@angular/core';
import * as L from 'leaflet';

/** A labeled marker on the map */
export interface MapPin {
  id: string;
  lat: number;
  long: number;
  /** The text on the pin: a start time, or "Name · 5:30" */
  label: string;
  /** For screen readers and the hover tooltip */
  title?: string;
  kind?: 'default'|'event';
  /** Overrides the pin's colors (the trip map colors a pin per day) */
  bg?: string;
  fg?: string;
}

export interface MapPoint {
  lat: number;
  long: number;
}

const METERS_PER_MILE = 1609.344;
/**
 * OpenStreetMap's own tiles: no API key, and what the /maps page already
 * uses. They only come in one (light) style, so global.scss mutes them and,
 * in dark mode, inverts them to sit under the pins.
 */
const TILE_URL = 'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png';
const TILE_ATTRIBUTION =
    '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> contributors';

const HOUSE_ICON =
    '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" aria-hidden="true">' +
    '<path d="M3 11l9-7 9 7v9a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z"/></svg>';

/** A small teardrop pin, its tip on the spot */
const PLACE_ICON =
    '<svg width="22" height="28" viewBox="0 0 22 28" aria-hidden="true">' +
    '<path class="body" d="M11 26.5S2 17.6 2 10.5a9 9 0 0 1 18 0c0 7.1-9 16-9 16z"/><circle class="eye" cx="11" cy="10.5" r="3.2"/></svg>';

/**
 * The map every screen shares: time-labeled pins, an optional "you are
 * here" (or "your stay") marker and a dashed search-radius ring. The parent
 * owns what is selected; this only draws it and reports taps.
 */
@Component({
  selector: 'app-bd-map',
  template: '<div #host class="host"></div>',
  styles: [`
    /* The component fills its (positioned) parent. Leaflet may force
       position: relative onto its own container, so that inner element is
       sized by percentages, not by insets it would lose. */
    :host { display: block; position: absolute; inset: 0; }
    .host { width: 100%; height: 100%; }
  `],
})
export class BdMapComponent implements AfterViewInit, OnChanges, OnDestroy {
  /** Closest first: the view opens framed on the first {@link fitCount} */
  @Input() pins: MapPin[] = [];
  @Input() selectedId: string|null = null;
  /** The blue marker: where the user is, or where they're staying */
  @Input() home: MapPoint|null = null;
  /** me: the device's own fix (a dot); place: a picked city or address (a small pin); stay: a trip's lodging */
  @Input() homeKind: 'me'|'place'|'stay' = 'me';
  /** Center of the dashed search-radius ring (none drawn without a radius) */
  @Input() ringCenter: MapPoint|null = null;
  @Input() ringMiles: number|null = null;
  @Input() ringColor = '#ff7a3d';
  /** false: a static preview, with no panning, zooming or controls */
  @Input() interactive = true;
  /** The view is re-framed whenever this changes (a new search, another trip) */
  @Input() fitKey = '';
  @Input() fitCount = 12;
  /** Zoom to use when there is a single point to show */
  @Input() zoom = 15;

  @Output() pinSelect = new EventEmitter<string>();
  /** A tap on the map itself, not on a pin */
  @Output() backgroundClick = new EventEmitter<void>();

  @ViewChild('host', {static: true}) host: ElementRef<HTMLDivElement>;

  private map: L.Map|null = null;
  private readonly markers = new Map<string, {marker: L.Marker; signature: string}>();
  private homeMarker: L.Marker|null = null;
  private ring: L.Circle|null = null;
  private resizeObserver: ResizeObserver|null = null;
  /** A fit asked for while the container had no size yet (page still hidden) */
  private fitPending = true;

  constructor(private readonly zone: NgZone) {}

  ngAfterViewInit() {
    this.zone.runOutsideAngular(() => {
      const interactive = this.interactive;
      this.map = L.map(this.host.nativeElement, {
        zoomControl: false,
        attributionControl: true,
        dragging: interactive,
        touchZoom: interactive,
        scrollWheelZoom: interactive,
        doubleClickZoom: interactive,
        boxZoom: interactive,
        keyboard: interactive,
        zoomSnap: 0.5,
      });
      this.map.attributionControl.setPrefix(false);
      L.tileLayer(TILE_URL, {attribution: TILE_ATTRIBUTION, maxZoom: 19}).addTo(this.map);
      if (interactive) {
        L.control.zoom({position: 'topright'}).addTo(this.map);
      }
      this.map.setView([39.5, -98.35], 4);
      this.map.on('click', () => {
        if (this.backgroundClick.observers.length) {this.zone.run(() => this.backgroundClick.emit());}
      });

      this.sync();
      this.resizeObserver = new ResizeObserver(() => this.onResize());
      this.resizeObserver.observe(this.host.nativeElement);
    });
  }

  ngOnChanges(changes: SimpleChanges) {
    if (!this.map) {return;}
    if (changes['fitKey']) {this.fitPending = true;}
    this.zone.runOutsideAngular(() => this.sync(!!changes['selectedId']));
  }

  ngOnDestroy() {
    this.resizeObserver?.disconnect();
    this.map?.remove();
    this.map = null;
  }

  /** Back to the framing a fresh search would get */
  recenter() {
    this.fitPending = true;
    this.zone.runOutsideAngular(() => this.fit());
  }

  /**
   * Keep the selected pin clear of whatever the parent has laid over the map:
   * `coverTop` / `coverBottom` are how many pixels of each edge are hidden.
   */
  reveal(coverTop = 0, coverBottom = 0) {
    const marker = this.selectedId ? this.markers.get(this.selectedId)?.marker : null;
    if (!marker || !this.map) {return;}
    this.zone.runOutsideAngular(() => {
      const size = this.map.getSize();
      const at = this.map.latLngToContainerPoint(marker.getLatLng());
      const bottom = size.y - coverBottom;
      // the pin's label sits above its point, and is roughly this big
      const clear = at.x > 70 && at.x < size.x - 70 && at.y > coverTop + 50 && at.y < bottom - 12;
      if (clear || bottom - coverTop < 80) {return;}
      this.map.panBy([at.x - size.x / 2, at.y - (coverTop + (bottom - coverTop) * 0.6)]);
    });
  }

  private onResize() {
    if (!this.map) {return;}
    this.map.invalidateSize();
    if (this.fitPending) {this.fit();}
  }

  private sync(selectionChanged = false) {
    this.syncRing();
    this.syncHome();
    this.syncPins();
    if (this.fitPending) {
      this.fit();
    } else if (selectionChanged) {
      this.revealSelected();
    }
  }

  private syncRing() {
    this.ring?.remove();
    this.ring = null;
    if (isPoint(this.ringCenter) && this.ringMiles) {
      this.ring = L.circle([this.ringCenter.lat, this.ringCenter.long], {
        radius: this.ringMiles * METERS_PER_MILE,
        color: this.ringColor,
        weight: 1,
        opacity: 0.45,
        dashArray: '5 6',
        fillColor: this.ringColor,
        fillOpacity: 0.04,
        interactive: false,
      }).addTo(this.map);
    }
  }

  private syncHome() {
    this.homeMarker?.remove();
    this.homeMarker = null;
    if (!isPoint(this.home)) {return;}
    const kind = this.homeKind;
    const icon = kind === 'stay' ? HOUSE_ICON : (kind === 'place' ? PLACE_ICON : '');
    this.homeMarker = L.marker([this.home.lat, this.home.long], {
      icon: L.divIcon({
        className: 'bd-home-anchor',
        iconSize: [0, 0],
        html: `<span class="bd-home${icon ? ' ' + kind : ''}">${icon}</span>`,
      }),
      interactive: false,
      keyboard: false,
      zIndexOffset: 500,
    }).addTo(this.map);
  }

  private syncPins() {
    const pins = this.pins.filter(isPoint);
    const wanted = new Set(pins.map(p => p.id));
    for (const [id, entry] of this.markers) {
      if (!wanted.has(id)) {
        entry.marker.remove();
        this.markers.delete(id);
      }
    }
    for (const pin of pins) {
      const selected = pin.id === this.selectedId;
      const signature = [pin.lat, pin.long, pin.label, pin.kind, pin.bg, pin.fg, selected].join('|');
      const existing = this.markers.get(pin.id);
      if (existing?.signature === signature) {continue;}
      existing?.marker.remove();

      const classes = ['bd-pin', pin.kind === 'event' ? 'event' : '', selected ? 'selected' : ''].filter(Boolean).join(' ');
      const colors = !selected && pin.bg ? ` style="--pin-bg:${pin.bg};--pin-fg:${pin.fg ?? '#0b0e13'}"` : '';
      const marker = L.marker([pin.lat, pin.long], {
        icon: L.divIcon({
          className: 'bd-pin-anchor',
          iconSize: [0, 0],
          html: `<span class="${classes}"${colors}>${escapeHtml(pin.label)}</span>`,
        }),
        title: pin.title ?? pin.label,
        alt: pin.title ?? pin.label,
        keyboard: this.interactive,
        interactive: this.interactive,
        zIndexOffset: selected ? 1000 : (pin.bg ? 200 : 0),
      });
      marker.on('click', () => this.zone.run(() => this.pinSelect.emit(pin.id)));
      marker.addTo(this.map);
      this.markers.set(pin.id, {marker, signature});
    }
  }

  /** Frame the closest pins together with the home / ring center */
  private fit() {
    const size = this.map.getSize();
    if (size.x === 0 || size.y === 0) {return;}  // hidden; onResize tries again

    // a small preview only has room for the closest handful
    const count = size.y < 220 ? Math.min(this.fitCount, 5) : this.fitCount;
    const points: L.LatLngExpression[] = this.pins.filter(isPoint).slice(0, count).map(p => [p.lat, p.long] as [number, number]);
    const anchor = this.ringCenter ?? this.home;
    if (isPoint(anchor)) {points.push([anchor.lat, anchor.long]);}
    if (points.length === 0) {return;}

    this.fitPending = false;
    if (points.length === 1) {
      this.map.setView(points[0], this.zoom, {animate: false});
      return;
    }
    const pad = Math.min(70, Math.round(Math.min(size.x, size.y) * 0.18));
    this.map.fitBounds(L.latLngBounds(points), {
      paddingTopLeft: [pad, pad + 24],
      paddingBottomRight: [pad, pad],
      maxZoom: 15,
      animate: false,
    });
  }

  /** Bring a newly selected pin into view if it's off screen */
  private revealSelected() {
    const marker = this.selectedId ? this.markers.get(this.selectedId)?.marker : null;
    if (marker && !this.map.getBounds().pad(-0.1).contains(marker.getLatLng())) {
      this.map.panTo(marker.getLatLng());
    }
  }
}

/** A location fix can come back empty; never hand Leaflet one */
const isPoint = (point: MapPoint|null|undefined): point is MapPoint =>
    !!point && Number.isFinite(point.lat) && Number.isFinite(point.long);

const escapeHtml = (value: string): string =>
    value.replace(/[&<>"']/g, ch => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\'': '&#39;'}[ch]));
