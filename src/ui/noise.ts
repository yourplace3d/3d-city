/**
 * The Noise layer of Your Place · Data: road noise over a day, evening and night, painted on the
 * ground from the noise map a city publishes (Hamburg's and Berlin's so far), with how much of the
 * square is how loud and the level at the pin. Elsewhere the panel says so and offers those cities.
 */

import { num, t } from '../i18n';
import { squareBBox, type LngLat } from '../geo/projection';
import type { CityModel } from '../scene/cityModel';
import type { Viewer } from '../scene/viewer';
import { fetchNoiseMap, noiseProviderFor, NOISE_BANDS, NOISE_NONE, NOISE_PROVIDERS, NOISE_QUIET, type NoiseProvider, type NoiseRaster } from '../data/sources/noiseMaps';
import { bandShares, loudestNear, shareAtLeast } from '../data/match/noise';
import { NOISE_COLOURS, NoiseDisplay } from '../data/display/noise';

export interface NoiseHost {
  viewer: Viewer;
  model(): CityModel | null;
  /** open a city with this layer on */
  open(center: LngLat, size: number, label: string): void;
  /** the description should follow */
  changed(): void;
  /** where the pin is (metres E, N), or null */
  pin(): [number, number] | null;
}

/** At the pin: the loudest level this close (m), so a pin on a house tells its facade. */
const PIN_RADIUS_M = 15;
/** "65 dB or louder" in the summary */
const LOUD_BAND = 2;
/** Maps fetched for a square are kept this long. */
const CACHE_MS = 30 * 60_000;

type Status = 'idle' | 'loading' | 'error' | 'outside' | 'ready';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

/** "55–59 dB" … "75 dB and more" */
export function noiseLabels(): string[] {
  return NOISE_BANDS.map((lo, i) => (i < NOISE_BANDS.length - 1 ? t.noiseBand(num(lo), num(NOISE_BANDS[i + 1] - 1)) : t.noiseOver(num(lo))));
}

const pct = (share: number) => `${num(Math.round(share * 100))} %`;

export class NoiseController {
  on = false;
  private status: Status = 'idle';
  private last: { model: CityModel; center: LngLat } | null = null;
  private provider: NoiseProvider | null = null;
  private raster: NoiseRaster | null = null;
  private rasterKey = '';
  private display: { model: CityModel; overlay: NoiseDisplay } | null = null;
  private abort: AbortController | null = null;
  private readonly cache = new Map<string, { at: number; raster: NoiseRaster }>();

  constructor(private readonly host: NoiseHost) {
    $('noise-retry').addEventListener('click', () => {
      this.rasterKey = '';
      this.refresh();
    });
    const places = $('noise-places');
    places.replaceChildren(
      ...NOISE_PROVIDERS.map((p) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'btn';
        b.dataset.place = p.id;
        b.textContent = t.showPlace(p.place);
        b.addEventListener('click', () => host.open({ lat: p.demo.lat, lon: p.demo.lon }, p.demo.size, p.place));
        return b;
      }),
    );
    this.syncPanel();
  }

  set(on: boolean): void {
    if (on === this.on) return;
    this.on = on;
    if (!on) {
      this.abort?.abort();
      this.abort = null;
      this.detach();
      this.syncPanel();
      this.host.viewer.requestRender();
      return;
    }
    this.refresh();
  }

  /** A newly built model (a new place or size): the map for its square. */
  attach(model: CityModel, center: LngLat): void {
    this.last = { model, center };
    if (this.on) this.refresh();
  }

  /** The pin moved: say the level there. */
  pinMoved(): void {
    if (this.on) this.syncPanel();
  }

  private refresh(): void {
    const last = this.last;
    const model = this.host.model();
    if (!this.on || !last || last.model !== model) {
      this.detach();
      this.syncPanel();
      return;
    }
    const size = model.sizeM;
    const box = squareBBox(last.center, size);
    const provider = noiseProviderFor(box);
    this.provider = provider;
    if (!provider) {
      this.raster = null;
      this.rasterKey = '';
      this.detach();
      this.setStatus('outside');
      return;
    }
    const key = `${provider.id}|${last.center.lat.toFixed(5)}|${last.center.lon.toFixed(5)}|${size}`;
    if (this.raster && this.rasterKey === key) {
      if (this.display?.model !== model) this.show(model);
      return;
    }
    const cached = this.cache.get(key);
    if (cached && Date.now() - cached.at < CACHE_MS) {
      this.apply(cached.raster, key, model);
      return;
    }
    this.abort?.abort();
    const ac = new AbortController();
    this.abort = ac;
    this.detach();
    this.raster = null;
    this.setStatus('loading');
    // 2 m a pixel (the map's squares are 10 m), within what a server draws at once
    const px = Math.max(512, Math.min(2048, Math.round(size / 2)));
    fetchNoiseMap(provider, box, px, ac.signal).then(
      (raster) => {
        if (this.abort !== ac) return;
        this.abort = null;
        this.cache.set(key, { at: Date.now(), raster });
        const m = this.host.model();
        if (this.on && m && this.last?.model === m) this.apply(raster, key, m);
      },
      (err) => {
        if (ac.signal.aborted || this.abort !== ac) return;
        this.abort = null;
        console.warn('The noise map could not be loaded', err);
        this.setStatus('error');
      },
    );
  }

  private apply(raster: NoiseRaster, key: string, model: CityModel): void {
    this.raster = raster;
    this.rasterKey = key;
    this.status = 'ready';
    this.show(model);
  }

  private show(model: CityModel): void {
    this.detach();
    if (!this.raster) return;
    const overlay = new NoiseDisplay(this.raster);
    model.addOverlay(overlay);
    this.display = { model, overlay };
    this.syncPanel();
    this.host.changed();
    this.host.viewer.requestRender();
  }

  private detach(): void {
    const d = this.display;
    if (!d) return;
    this.display = null;
    // on a model that has been replaced, it went with that model
    if (d.model === this.host.model()) d.model.removeOverlay(d.overlay);
  }

  private setStatus(s: Status): void {
    this.status = s;
    this.syncPanel();
    this.host.changed();
  }

  /** The class at the pin, or null when there's no pin or no map. */
  private pinClass(): number | null {
    const r = this.shownRaster();
    const pin = this.host.pin();
    const model = this.host.model();
    if (!r || !pin || !model) return null;
    return loudestNear(r, model.sizeM, pin[0], pin[1], PIN_RADIUS_M);
  }

  private shownRaster(): NoiseRaster | null {
    return this.on && this.display && this.display.model === this.host.model() ? this.raster : null;
  }

  private syncPanel(): void {
    const s = this.status;
    const text = !this.on ? '' : s === 'loading' ? t.noiseLoading : s === 'error' ? t.noiseFailed : s === 'outside' ? t.noiseOutside : '';
    $('noise-status').textContent = text;
    $('noise-status').hidden = !text;
    $('noise-retry').hidden = !(this.on && s === 'error');
    $('noise-places').hidden = !(this.on && s === 'outside');
    const r = this.shownRaster();
    $('noise-key').hidden = !r;
    if (!r) return;
    const { shares } = bandShares(r);
    const labels = noiseLabels();
    $('noise-scale').replaceChildren(
      ...labels.map((label, i) => {
        const li = document.createElement('li');
        const sw = document.createElement('i');
        sw.className = 'area-swatch';
        sw.style.background = NOISE_COLOURS[i];
        const share = document.createElement('span');
        share.className = 'noise-share';
        share.textContent = pct(shares[i]);
        li.append(sw, document.createTextNode(label), share);
        return li;
      }),
    );
    const c = this.pinClass();
    const pin = $('noise-pin');
    pin.hidden = c === null;
    if (c !== null) pin.textContent = c < NOISE_BANDS.length ? t.noisePin(labels[c]) : c === NOISE_QUIET ? t.noisePinQuiet : t.noisePinNone;
    const p = this.provider;
    $('noise-credit').textContent = p ? `${p.attribution.text}, ${p.year} (${p.attribution.licence})` : '';
  }

  /** A sentence for the model's description, or null when the layer is off. */
  describe(): string | null {
    const r = this.shownRaster();
    if (!r || !this.provider) return null;
    const { shares } = bandShares(r);
    return t.noiseSummary(this.provider.place, pct(shareAtLeast(shares, LOUD_BAND)));
  }

  /** The data's credit for images, or null. */
  credit(): string | null {
    return this.shownRaster() && this.provider ? `${this.provider.attribution.text} (${this.provider.attribution.licence})` : null;
  }

  debugInfo(): unknown {
    const r = this.shownRaster();
    const c = this.pinClass();
    return {
      on: this.on,
      status: this.status,
      provider: this.provider?.id ?? null,
      shown: !!r,
      size: r ? [r.width, r.height] : null,
      shares: r ? bandShares(r).shares.map((s) => Math.round(s * 1000) / 1000) : null,
      pin: c === null ? null : c < NOISE_BANDS.length ? NOISE_BANDS[c] : c === NOISE_QUIET ? 'quiet' : c === NOISE_NONE ? 'none' : c,
    };
  }
}
