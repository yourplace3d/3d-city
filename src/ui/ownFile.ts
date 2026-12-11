/**
 * A map file of the user's own, for a layer that otherwise reads a city's server (Noise, Air): the
 * part of its panel that says where such files come from and takes one, then names the file and
 * lets the user pick its column, load another or remove it.
 *
 * The files are kept in memory (not stored) so a new place reads them again; reloading the page
 * forgets them, and they're never uploaded.
 */

import { t } from '../i18n';
import { GeoProblem } from '../data/sources/geoFile';
import type { LngLat } from '../geo/projection';
import type { Extent } from '../data/sources/areaFile';

export interface OwnFiles {
  files: Array<{ blob: Blob; name: string }>;
  /** for the panel: the file's name, or the first of several */
  name: string;
}

export interface OwnFileHooks {
  picked(files: OwnFiles): void;
  removed(): void;
  column(column: string): void;
  /** open a square where the file has data */
  go(): void;
}

/** What the panel shows about the file. */
export interface OwnFileView {
  /** the column shown, and the others the user can pick (shown only when there are several) */
  columns: string[];
  column: string;
  /** a problem to say, or '' */
  problem: string;
  /** the file has data, but none in this square */
  elsewhere: boolean;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> & { dataset?: Record<string, string> } = {}, ...kids: (Node | string)[]): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  const { dataset, ...rest } = props;
  Object.assign(e, rest);
  if (dataset) Object.assign(e.dataset, dataset);
  e.append(...kids);
  return e;
}

/** A Shapefile's parts, GeoJSON, CSV, or a ZIP of them. */
const ACCEPT = '.zip,.geojson,.json,.csv,.txt,.tsv,.shp,.dbf,.prj,.cpg,.shx';

export class OwnFileBlock {
  readonly root: HTMLElement;
  files: OwnFiles | null = null;
  private readonly input: HTMLInputElement;
  private readonly intro: HTMLElement;
  private readonly load: HTMLButtonElement;
  private readonly formats: HTMLElement;
  private readonly yours: HTMLElement;
  private readonly name: HTMLElement;
  private readonly columnRow: HTMLElement;
  private readonly select: HTMLSelectElement;
  private readonly problem: HTMLElement;
  private readonly go: HTMLButtonElement;

  /** `id` names the block's parts (`<id>-load`, `<id>-input`, `<id>-column` …) for tests. */
  constructor(id: string, hooks: OwnFileHooks) {
    this.input = el('input', { type: 'file', multiple: true, accept: ACCEPT, hidden: true, id: `${id}-input` });
    this.intro = el('p', { className: 'route-note own-intro', id: `${id}-intro` });
    this.load = el('button', { type: 'button', className: 'btn btn-wide', id: `${id}-load` });
    this.formats = el('p', { className: 'route-note', textContent: `${t.ownFormats} ${t.routeLocal}` });
    this.name = el('p', { className: 'route-note own-name', id: `${id}-name` });
    this.select = el('select', { className: 'area-select', id: `${id}-column` });
    this.columnRow = el('div', { className: 'control-label area-column', hidden: true }, el('label', { htmlFor: `${id}-column`, textContent: t.areaShowing }), this.select);
    this.problem = el('p', { className: 'traffic-status own-problem', id: `${id}-problem`, hidden: true });
    this.problem.setAttribute('role', 'status');
    this.go = el('button', { type: 'button', className: 'btn', id: `${id}-go`, hidden: true, textContent: t.areaGoThere });
    this.yours = el(
      'div',
      { className: 'own-yours', hidden: true },
      this.name,
      this.columnRow,
      el(
        'div',
        { className: 'traffic-actions' },
        el('button', { type: 'button', className: 'btn', id: `${id}-another`, textContent: t.areaAnother, dataset: { act: 'another' } }),
        el('button', { type: 'button', className: 'btn', id: `${id}-remove`, textContent: t.areaRemove, dataset: { act: 'remove' } }),
      ),
    );
    this.root = el('div', { className: 'own-file', id }, this.problem, el('div', { className: 'traffic-actions' }, this.go), this.yours, this.intro, this.load, this.formats, this.input);

    this.load.addEventListener('click', () => this.input.click());
    this.yours.addEventListener('click', (e) => {
      const act = (e.target as HTMLElement).closest<HTMLElement>('[data-act]')?.dataset.act;
      if (act === 'another') this.input.click();
      else if (act === 'remove') {
        this.files = null;
        hooks.removed();
      }
    });
    this.go.addEventListener('click', () => hooks.go());
    this.select.addEventListener('change', () => hooks.column(this.select.value));
    this.input.addEventListener('change', () => {
      const list = [...(this.input.files ?? [])];
      this.input.value = '';
      if (!list.length) return;
      this.files = { files: list.map((f) => ({ blob: f, name: f.name })), name: list.find((f) => /\.(zip|shp|geojson|json|csv)$/i.test(f.name))?.name ?? list[0].name };
      hooks.picked(this.files);
    });
  }

  /** Where such files come from (`intro`, shown while the user has none) and the button's words. */
  setTexts(intro: string, load: string): void {
    this.intro.textContent = intro;
    this.load.textContent = load;
  }

  /**
   * Shows the block: with no file, the intro (when `explain`: there's no data here otherwise) and the
   * button; with one, its name, its columns, and what went wrong.
   */
  render(explain: boolean, view: OwnFileView | null): void {
    const has = !!this.files;
    this.intro.hidden = has || !explain;
    this.load.hidden = has;
    this.formats.hidden = has || !explain;
    this.yours.hidden = !has;
    this.problem.hidden = !view?.problem && !view?.elsewhere;
    this.problem.textContent = view?.problem || (view?.elsewhere ? t.ownOutside : '');
    this.go.hidden = !view?.elsewhere;
    if (!has) return;
    this.name.textContent = t.areaOwnFile(this.files!.name);
    const columns = view?.columns ?? [];
    this.columnRow.hidden = columns.length < 2;
    if (columns.length >= 2) {
      this.select.replaceChildren(...columns.map((c) => el('option', { value: c, textContent: c, selected: c === view?.column })));
      this.select.value = view?.column ?? columns[0];
    }
  }
}

/** The panel's words for a problem reading a file. */
export function ownProblem(err: unknown): string {
  if (err instanceof GeoProblem) return t.ownProblems[err.kind] ?? t.ownProblems.unreadable;
  return t.ownProblems.unreadable;
}

/** The middle of where a file has data. */
export function middleOf(x: Extent): LngLat {
  return { lat: (x.south + x.north) / 2, lon: (x.west + x.east) / 2 };
}
