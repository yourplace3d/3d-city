/**
 * Poster-quality PNG: the current view rendered off-screen at high resolution,
 * framed on a paper background with the place name, coordinates and the data
 * attribution (required by the OSM and terrain licences on exports too).
 */

import { drawStreetMap, MAP_COLOURS, type MapPalette, type MapSheet } from '../export/streetMap';
import { formatLatLon, type LngLat } from '../geo/projection';
import { area, num, t } from '../i18n';
import type { Viewer } from '../scene/viewer';

export interface PosterInfo {
  title: string;
  /** an optional second line, e.g. "Where we met · June 2019" */
  subtitle?: string;
  center: LngLat;
  sizeM: number;
  exaggeration: number;
  /** the small line under the title; coordinates, area and terrain unless replaced, none if empty */
  meta?: string;
}

/** The poster's small line by default: "48.77650° N, 9.17720° E · 2 × 2 km · terrain ×1.5". */
export function posterMeta(center: LngLat, sizeM: number, exaggeration: number): string {
  return `${formatLatLon(center)}   ·   ${area(sizeM)}   ·   ${t.terrainTimes(num(exaggeration, 1))}`;
}

export const ATTRIBUTION_TEXT = `© OpenStreetMap ${t.footerContributors} (ODbL) · © OpenMapTiles · OpenFreeMap · ${t.footerTerrain} Mapzen, AWS Terrain Tiles`;

export async function makePoster(viewer: Viewer, info: PosterInfo, width = 2400): Promise<Blob> {
  const render = viewer.renderStill(width, width);
  const W = render.width;
  const footer = Math.round(W * 0.25);
  const H = W + footer;
  const c = document.createElement('canvas');
  c.width = W;
  c.height = H;
  const ctx = c.getContext('2d')!;

  const bg = ctx.createRadialGradient(W / 2, W * 0.4, W * 0.1, W / 2, W * 0.5, W * 0.9);
  bg.addColorStop(0, '#f6f3ee');
  bg.addColorStop(1, '#dfd9ce');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, H);
  ctx.drawImage(render, 0, 0);

  const pad = Math.round(W * 0.06);
  const serif = "ui-serif, 'Iowan Old Style', 'Palatino Linotype', Palatino, Georgia, serif";
  const sans = "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif";
  const y0 = W + footer * 0.08;

  ctx.fillStyle = '#c8431a';
  ctx.fillRect(pad, y0, Math.round(W * 0.05), Math.max(3, Math.round(W * 0.003)));

  ctx.fillStyle = '#1e1c19';
  ctx.textBaseline = 'top';
  let titleSize = Math.round(W * 0.055);
  ctx.font = `500 ${titleSize}px ${serif}`;
  while (ctx.measureText(info.title).width > W - 2 * pad && titleSize > 20) {
    titleSize -= 4;
    ctx.font = `500 ${titleSize}px ${serif}`;
  }
  ctx.fillText(info.title, pad, y0 + footer * 0.1);
  let y = y0 + footer * 0.1 + titleSize * 1.25;

  const subtitle = info.subtitle?.trim();
  if (subtitle) {
    let subSize = Math.round(titleSize * 0.5);
    ctx.font = `italic 400 ${subSize}px ${serif}`;
    while (ctx.measureText(subtitle).width > W - 2 * pad && subSize > 14) {
      subSize -= 2;
      ctx.font = `italic 400 ${subSize}px ${serif}`;
    }
    ctx.fillStyle = '#3a352f';
    ctx.fillText(subtitle, pad, y - titleSize * 0.12);
    y += subSize * 1.3;
  }

  const meta = (info.meta ?? posterMeta(info.center, info.sizeM, info.exaggeration)).trim();
  if (meta) {
    let metaSize = Math.round(W * 0.019);
    ctx.fillStyle = '#5c564d';
    ctx.font = `450 ${metaSize}px ${sans}`;
    while (ctx.measureText(meta).width > W - 2 * pad && metaSize > 12) {
      metaSize -= 2;
      ctx.font = `450 ${metaSize}px ${sans}`;
    }
    ctx.fillText(meta, pad, y);
  }

  ctx.fillStyle = '#8a8378';
  ctx.font = `400 ${Math.round(W * 0.0125)}px ${sans}`;
  ctx.textBaseline = 'bottom';
  ctx.fillText(ATTRIBUTION_TEXT, pad, H - footer * 0.12);

  return new Promise((resolve, reject) => c.toBlob((b) => (b ? resolve(b) : reject(new Error('PNG encoding failed'))), 'image/png'));
}

export function posterFileName(title: string, sizeM: number): string {
  return exportFileName(title, sizeM, 'png');
}

// ---------------------------------------------------------------- the street map poster

export type MapPosterInfo = Pick<PosterInfo, 'title' | 'subtitle' | 'meta' | 'center' | 'sizeM'>;

/** The map poster's small line by default: "48.77650° N, 9.17720° E · 2 × 2 km" (a flat map has no terrain to mention). */
export function mapPosterMeta(center: LngLat, sizeM: number): string {
  return `${formatLatLon(center)}   ·   ${area(sizeM)}`;
}

export const MAP_ATTRIBUTION_TEXT = `© OpenStreetMap ${t.footerContributors} (ODbL) · © OpenMapTiles · OpenFreeMap`;

/** Letters of these scripts join, stack or run right to left: set apart one by one they would fall to pieces. */
const KEEP_AS_WRITTEN = /[\u0590-\u08ff\u0900-\u109f\u1780-\u18af\ufb1d-\ufdff\ufe70-\ufeff]/;

/** A map poster's title: capitals set wide. `spacing` is the gap between letters, in ems. */
export function posterCaps(title: string): { text: string; spacing: number } {
  const text = title.trim().replace(/\s+/g, ' ');
  return KEEP_AS_WRITTEN.test(text) ? { text, spacing: 0 } : { text: text.toLocaleUpperCase(), spacing: 0.2 };
}

function letters(text: string): string[] {
  const Segmenter = (Intl as { Segmenter?: new (locale?: string, options?: { granularity: 'grapheme' }) => { segment(s: string): Iterable<{ segment: string }> } }).Segmenter;
  return Segmenter ? Array.from(new Segmenter(undefined, { granularity: 'grapheme' }).segment(text), (g) => g.segment) : Array.from(text);
}

/** Text centred on `cx` with `gap` pixels between its letters; returns its width. `draw: false` only measures. */
function spacedText(ctx: CanvasRenderingContext2D, text: string, cx: number, y: number, gap: number, draw = true): number {
  if (!gap) {
    const w = ctx.measureText(text).width;
    if (draw) {
      ctx.textAlign = 'center';
      ctx.fillText(text, cx, y);
    }
    return w;
  }
  const parts = letters(text);
  const widths = parts.map((p) => ctx.measureText(p).width);
  const total = widths.reduce((a, b) => a + b, 0) + gap * Math.max(0, parts.length - 1);
  if (draw) {
    ctx.textAlign = 'left';
    let x = cx - total / 2;
    parts.forEach((p, i) => {
      ctx.fillText(p, x, y);
      x += widths[i] + gap;
    });
  }
  return total;
}

/**
 * The street map poster on a canvas of any size (4 : 5): the map in a frame of paper, the title
 * in wide capitals under it. The same drawing serves the preview and the download.
 */
export function drawMapPoster(c: HTMLCanvasElement, sheet: MapSheet, info: MapPosterInfo, palette: MapPalette): void {
  const W = c.width;
  const H = c.height;
  const colours = MAP_COLOURS[palette];
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = colours.paper;
  ctx.fillRect(0, 0, W, H);

  const pad = Math.round(W * 0.07);
  const side = W - 2 * pad;
  drawStreetMap(ctx, pad, pad, side, sheet, colours);
  // a hairline around the map: where the streets stop is then meant, not cut off
  ctx.strokeStyle = colours.text;
  ctx.lineWidth = Math.max(1, W * 0.0009);
  ctx.strokeRect(pad, pad, side, side);

  const serif = "ui-serif, 'Iowan Old Style', 'Palatino Linotype', Palatino, Georgia, serif";
  const sans = "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif";
  const cx = W / 2;
  const room = side;
  // every line is placed by its baseline, this far under the line's top: browsers disagree about
  // where a font's "top" is (0.77 em in Chrome, about 0.97 em on an iPad, where the title then sat
  // close to the rule under it)
  const ASCENT = 0.78;
  ctx.textBaseline = 'alphabetic';

  // sizes first: the lines of text then sit as one block in the paper under the map
  const fit = (text: string, size: number, font: (px: number) => string, gapEm: number, least: number) => {
    ctx.font = font(size);
    while (spacedText(ctx, text, cx, 0, size * gapEm, false) > room && size > least) {
      size -= Math.max(1, Math.round(size * 0.04));
      ctx.font = font(size);
    }
    return size;
  };
  const titleFont = (px: number) => `500 ${px}px ${serif}`;
  const subFont = (px: number) => `italic 400 ${px}px ${serif}`;
  const metaFont = (px: number) => `450 ${px}px ${sans}`;
  const caps = posterCaps(info.title);
  const subtitle = info.subtitle?.trim() ?? '';
  const meta = (info.meta ?? mapPosterMeta(info.center, info.sizeM)).trim();
  const metaGap = KEEP_AS_WRITTEN.test(meta) ? 0 : 0.06;
  const titleSize = caps.text ? fit(caps.text, Math.round(W * 0.05), titleFont, caps.spacing, 12) : 0;
  const subSize = subtitle ? fit(subtitle, Math.round(W * 0.023), subFont, 0, 8) : 0;
  const metaSize = meta ? fit(meta, Math.round(W * 0.0155), metaFont, metaGap, 8) : 0;
  const rule = Math.max(2, Math.round(W * 0.0028));
  const attributionSize = Math.max(7, Math.round(W * 0.0098));
  const attributionY = H - pad * 0.42;

  const block = titleSize * 1.32 + rule + W * 0.02 + subSize * 1.55 + metaSize * 1.1;
  const top = pad + side;
  let y = top + Math.max(W * 0.03, (attributionY - attributionSize * 1.5 - top - block) * 0.46);

  if (titleSize) {
    ctx.font = titleFont(titleSize);
    ctx.fillStyle = colours.title;
    spacedText(ctx, caps.text, cx, y + titleSize * ASCENT, titleSize * caps.spacing);
    y += titleSize * 1.32;
  }
  ctx.fillStyle = colours.accent;
  ctx.fillRect(cx - W * 0.03, y, W * 0.06, rule);
  y += rule + W * 0.02;
  if (subSize) {
    ctx.font = subFont(subSize);
    ctx.fillStyle = colours.title;
    spacedText(ctx, subtitle, cx, y + subSize * ASCENT, 0);
    y += subSize * 1.55;
  }
  if (metaSize) {
    ctx.font = metaFont(metaSize);
    ctx.fillStyle = colours.text;
    spacedText(ctx, meta, cx, y + metaSize * ASCENT, metaSize * metaGap);
  }

  ctx.fillStyle = colours.faint;
  ctx.font = `400 ${attributionSize}px ${sans}`;
  ctx.textAlign = 'center';
  ctx.fillText(MAP_ATTRIBUTION_TEXT, cx, attributionY - attributionSize * 0.25);
  ctx.textAlign = 'left';
}

/** Poster-quality PNG of the street map: 3200 × 4000 px, about 27 × 34 cm at 300 dpi. */
export function makeMapPoster(sheet: MapSheet, info: MapPosterInfo, palette: MapPalette, width = 3200): Promise<Blob> {
  const c = document.createElement('canvas');
  c.width = width;
  c.height = Math.round(width * 1.25);
  drawMapPoster(c, sheet, info, palette);
  return new Promise((resolve, reject) => c.toBlob((b) => (b ? resolve(b) : reject(new Error('PNG encoding failed'))), 'image/png'));
}

/** "your-place-kleinfelde-1km.png", "your-place-kleinfelde-1km-15cm.stl" */
export function exportFileName(title: string, sizeM: number, suffix: string): string {
  const slug = title
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 48);
  const size = sizeM < 1000 ? `${sizeM}m` : `${Number((sizeM / 1000).toFixed(1))}km`;
  return `your-place-${slug || 'model'}-${size}${suffix.includes('.') ? '-' : '.'}${suffix}`;
}
