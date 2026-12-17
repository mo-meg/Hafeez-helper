import { ANCHOR_ONLY_DATASET, DivisionIndex, type DivisionDataset } from '../quran/divisions.ts';
import { validateDivisionDataset, type ValidationResult } from '../quran/divisionValidation.ts';
import { MushafLayout, type MushafLayoutDataset } from '../quran/mushafLayout.ts';
import { QuranText, type QuranTextDataset } from '../quran/text.ts';
import { TOTAL_AYAT } from '../quran/surahs.ts';
import type { KeyValue } from '../storage/store.ts';
import { ALQURAN_CLOUD, DataFormatError, diffStartLists, parseAlQuranCloudFullQuran, parseAlQuranCloudMeta } from './alquranCloud.ts';

export type Fetcher = (url: string, init?: { signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export interface QuranDataState {
  readonly text: QuranText | null;
  readonly index: DivisionIndex;
  readonly divisions: DivisionDataset;
  readonly validation: ValidationResult;
  /** Where the active data came from. */
  readonly origin: 'none' | 'cache' | 'bundled' | 'download' | 'fixture';
}

const KEY_TEXT = 'text';
const KEY_DIVISIONS = 'divisions';
const KEY_LAYOUT = 'mushafLayout';

/** Startup must never hang: a request that has not answered by then counts as unavailable. */
const FETCH_TIMEOUT_MS = 15_000;

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new DataFormatError(message)), ms);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error: unknown) => { clearTimeout(timer); reject(error); },
    );
  });
}

export async function sha256Hex(text: string): Promise<string | undefined> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return undefined;
  const buf = await subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function anchorState(): QuranDataState {
  return { text: null, index: new DivisionIndex(ANCHOR_ONLY_DATASET), divisions: ANCHOR_ONLY_DATASET, validation: validateDivisionDataset(ANCHOR_ONLY_DATASET), origin: 'none' };
}

export function isTextDataset(x: unknown): x is QuranTextDataset {
  const o = x as QuranTextDataset | undefined;
  return !!o && o.schema === 'hafeez-text/1' && Array.isArray(o.ayat) && o.ayat.length === TOTAL_AYAT && o.ayat.every((a) => typeof a === 'string');
}

/**
 * Loads the KFGQPC Hafs V30 Quran text and the division metadata from local storage or from the
 * bundled data in `public/data/` (produced by `npm run data:fetch` + `npm run data:import`).
 * There is exactly one text: the app never fetches a different edition at runtime, so word
 * positions recorded in mistakes always refer to the same mushaf text.
 */
export class QuranDataService {
  private readonly cache: KeyValue;
  private readonly fetcher: Fetcher;
  private readonly bundledBase: string;
  private current: QuranDataState = anchorState();
  private layout: { text: QuranText; layout: MushafLayout } | null = null;
  private layoutFixture: MushafLayoutDataset | null = null;

  constructor(deps: { cache: KeyValue; fetcher: Fetcher; bundledBase?: string }) {
    this.cache = deps.cache;
    this.fetcher = deps.fetcher;
    this.bundledBase = deps.bundledBase ?? './data';
  }

  get state(): QuranDataState {
    return this.current;
  }

  private activate(text: QuranTextDataset | null, divisions: DivisionDataset, origin: QuranDataState['origin']): QuranDataState {
    const validation = validateDivisionDataset(divisions);
    if (!validation.ok) throw new DataFormatError(`Division data failed verification: ${validation.errors.slice(0, 3).join('; ')}`);
    this.current = { text: text ? new QuranText(text) : null, index: new DivisionIndex(divisions), divisions, validation, origin };
    return this.current;
  }

  async init(): Promise<QuranDataState> {
    const cached = await this.cachedState();
    if (cached) return cached;
    const bundled = await this.bundledState();
    if (bundled) return bundled;
    // Nothing usable anywhere: keep the verified division anchors so the app still starts.
    this.current = anchorState();
    return this.current;
  }

  /** The last verified copy, if the cache is intact. Damaged entries are dropped so they cannot block a reload. */
  private async cachedState(): Promise<QuranDataState | null> {
    const [cachedText, cachedDivisions] = await Promise.all([this.cache.get<unknown>(KEY_TEXT), this.cache.get<DivisionDataset>(KEY_DIVISIONS)]);
    if (!isTextDataset(cachedText) || !cachedDivisions) return null;
    try {
      return this.activate(cachedText, cachedDivisions, 'cache');
    } catch {
      await Promise.all([this.cache.delete(KEY_TEXT), this.cache.delete(KEY_DIVISIONS)]);
      return null;
    }
  }

  /** Loads the dataset shipped with the app (public/data/). Fails when a file is missing or damaged. */
  private async bundledState(): Promise<QuranDataState | null> {
    try {
      const [t, d] = await Promise.all([this.fetchJson(`${this.bundledBase}/quran-text.json`), this.fetchJson(`${this.bundledBase}/divisions.json`)]);
      if (!isTextDataset(t) || !d) return null;
      const state = this.activate(t, d as DivisionDataset, 'bundled');
      await this.persist(t, d as DivisionDataset);
      return state;
    } catch {
      return null;
    }
  }

  private async fetchJson(url: string): Promise<unknown> {
    const res = await withTimeout(this.fetcher(url), FETCH_TIMEOUT_MS, `Timed out requesting ${url}`);
    if (!res.ok) throw new DataFormatError(`HTTP ${res.status} for ${url}`);
    // A body that never arrives must not hold up startup: the reader then opens with references only.
    return await withTimeout(res.json(), FETCH_TIMEOUT_MS, `Timed out reading ${url}`);
  }

  private async persist(text: QuranTextDataset, divisions: DivisionDataset) {
    await this.cache.set(KEY_TEXT, text);
    await this.cache.set(KEY_DIVISIONS, divisions);
  }

  /**
   * Brings the data back when the reader has none. The dataset shipped with the app is tried first
   * (a site that was just redeployed with `public/data/` needs no manual download); only then the
   * division metadata is downloaded. Without the shipped text nothing here can change the text:
   * the app is built with exactly one text, so the caller keeps the reference-only notice.
   */
  async recoverData(onProgress: (msg: string) => void = () => { }): Promise<QuranDataState> {
    onProgress('Looking for the Quran data bundled with the app…');
    const bundled = await this.bundledState();
    if (bundled) return bundled;
    return this.downloadDivisions(onProgress);
  }

  /** Downloads the division metadata (juz / quarter / page) and checks it against AlQuran.cloud /meta. */
  async downloadDivisions(onProgress: (msg: string) => void = () => { }): Promise<QuranDataState> {
    let base: string = ALQURAN_CLOUD.baseUrl;
    let json: unknown;
    onProgress('Downloading Quran division metadata from AlQuran.cloud…');
    try {
      json = await this.fetchJson(`${base}${ALQURAN_CLOUD.fullQuranPath(ALQURAN_CLOUD.defaultEdition)}`);
    } catch (first) {
      onProgress('Main server unreachable; trying the official mirror…');
      base = ALQURAN_CLOUD.mirrorBaseUrl;
      try {
        json = await this.fetchJson(`${base}${ALQURAN_CLOUD.fullQuranPath(ALQURAN_CLOUD.defaultEdition)}`);
      } catch {
        throw new DataFormatError(`Could not download the Quran data (${first instanceof Error ? first.message : String(first)}). Check your connection and try again.`);
      }
    }
    onProgress('Verifying division boundaries…');
    const parsed = parseAlQuranCloudFullQuran(json, new Date().toISOString());
    try {
      const meta = parseAlQuranCloudMeta(await this.fetchJson(`${base}${ALQURAN_CLOUD.metaPath}`));
      const diffs = [...diffStartLists(parsed.divisions.quarterStarts ?? [], meta.quarterStarts), ...diffStartLists(parsed.divisions.juzStarts, meta.juzStarts)];
      if (diffs.length) throw new DataFormatError(`Per-ayah metadata and /meta disagree: ${diffs.slice(0, 3).join(', ')}`);
    } catch (e) {
      if (e instanceof DataFormatError && e.message.startsWith('Per-ayah')) throw e;
      onProgress('Note: the /meta cross-check could not be performed; anchor verification still applies.');
    }
    if (this.current.divisions.quarterStarts) {
      const diffs = [
        ...diffStartLists(parsed.divisions.juzStarts, this.current.divisions.juzStarts),
        ...diffStartLists(parsed.divisions.quarterStarts ?? [], this.current.divisions.quarterStarts),
      ];
      if (diffs.length) throw new DataFormatError(`Downloaded divisions disagree with the loaded dataset: ${diffs.slice(0, 3).join(', ')}`);
    }
    return this.activate(this.current.text?.dataset ?? null, parsed.divisions, 'download');
  }

  /** Clears cached copies, then reloads the dataset shipped with the app. */
  async clearCache(): Promise<QuranDataState> {
    await this.cache.delete(KEY_TEXT);
    await this.cache.delete(KEY_DIVISIONS);
    await this.cache.delete(KEY_LAYOUT);
    this.layout = null;
    const bundled = await this.bundledState();
    if (bundled) return bundled;
    this.current = anchorState();
    return this.current;
  }

  /**
   * The 15-line Madinah page layout for the active text (public/data/mushaf-layout.json), loaded
   * on first use and kept in local storage for offline use. Null without text, or when the layout
   * is missing or does not match the text word for word.
   */
  async loadMushafLayout(): Promise<MushafLayout | null> {
    const text = this.current.text;
    if (!text) return null;
    if (this.layout?.text === text) return this.layout.layout;
    const words = (idx: number) => text.ayahAt(idx).tokens.reduce((n, t) => (t.position === null ? n : n + 1), 0);
    const use = (d: unknown): MushafLayout | null => {
      try {
        const layout = new MushafLayout(d as MushafLayoutDataset, words);
        this.layout = { text, layout };
        return layout;
      } catch {
        return null;
      }
    };
    if (this.layoutFixture) return use(this.layoutFixture);
    const cached = await this.cache.get<unknown>(KEY_LAYOUT).catch(() => undefined);
    if (cached && use(cached)) return this.layout?.layout ?? null;
    try {
      const d = await this.fetchJson(`${this.bundledBase}/mushaf-layout.json`);
      const layout = use(d);
      if (layout) await this.cache.set(KEY_LAYOUT, d).catch(() => undefined);
      return layout;
    } catch {
      return null;
    }
  }

  /** Used by tests and the browser harness only. Synthetic datasets are flagged in the UI. */
  useFixture(text: QuranTextDataset | null, divisions: DivisionDataset, layout?: MushafLayoutDataset): QuranDataState {
    this.layoutFixture = layout ?? null;
    return this.activate(text, divisions, 'fixture');
  }
}
