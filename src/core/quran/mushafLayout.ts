/**
 * The 15-line Madinah mushaf page layout (King Fahd Complex print, Hafs): which words stand on
 * which line of which of the 604 pages. The layout holds ONLY positions — the words themselves
 * always come from the app's KFGQPC text, so a line is "from word p of ayah i up to the next
 * line's first word". Built by `npm run data:fetch-layout` (scripts/fetch-mushaf-layout.ts).
 */
import { fromIndex, toIndex } from './refs.ts';
import { SURAHS, TOTAL_AYAT } from './surahs.ts';

export const MUSHAF_PAGES = 604;
export const LINES_PER_PAGE = 15;

/**
 * One serialized line: a surah title line `['s', surah]`, a basmala line `['b', surah]`, or a text
 * line `[ayahIndex, position]` naming its first item. Position 0 = the line begins with the
 * ayah-end marker (number) of `ayahIndex`, which happens when the number did not fit on the
 * line before (e.g. At-Tawbah 3, page 187).
 */
export type SerializedLine = readonly ['s', number] | readonly ['b', number] | readonly [number, number];

export interface MushafLayoutDataset {
  readonly schema: 'hafeez-mushaf/1';
  readonly id: string;
  readonly label: string;
  readonly source: { readonly name: string; readonly url: string; readonly license: string; readonly retrievedAt?: string };
  /** 604 pages; pages 1–2 have 8 lines, every other page 15. */
  readonly pages: ReadonlyArray<ReadonlyArray<SerializedLine>>;
}

/** A word (position ≥ 1) or the ayah-end marker (`end`) of an ayah. */
export interface LineItem {
  readonly idx: number;
  readonly pos: number;
  readonly end: boolean;
}

export type MushafLine =
  | { readonly kind: 'surah'; readonly surah: number }
  | { readonly kind: 'basmala'; readonly surah: number }
  | { readonly kind: 'text'; readonly items: readonly LineItem[] };

export interface MushafPage {
  readonly number: number;
  readonly lines: readonly MushafLine[];
  /** First and last ayah with at least one word (or its marker) on the page. */
  readonly firstIndex: number;
  readonly lastIndex: number;
  /** Pages 1–2 are printed with short centred lines. */
  readonly centered: boolean;
}

export type WordCounter = (ayahIndex: number) => number;

const isText = (l: SerializedLine): l is readonly [number, number] => typeof l[0] === 'number';

/** Checks a dataset's structure against the text's word counts; returns problems (empty = ok). */
export function validateMushafLayout(d: unknown, wordCount: WordCounter): string[] {
  const o = d as MushafLayoutDataset | undefined;
  if (!o || o.schema !== 'hafeez-mushaf/1' || !Array.isArray(o.pages)) return ['not a mushaf layout dataset'];
  const problems: string[] = [];
  if (o.pages.length !== MUSHAF_PAGES) problems.push(`${o.pages.length} pages, expected ${MUSHAF_PAGES}`);
  let prev = -1;
  let first = true;
  for (const [i, page] of o.pages.entries()) {
    if (!Array.isArray(page) || page.length < 1 || page.length > LINES_PER_PAGE) {
      problems.push(`page ${i + 1}: ${Array.isArray(page) ? page.length : '?'} lines`);
      continue;
    }
    for (const line of page) {
      if (!Array.isArray(line) || line.length !== 2) { problems.push(`page ${i + 1}: bad line`); continue; }
      if (!isText(line as unknown as SerializedLine)) {
        const [k, s] = line as unknown as readonly [string, number];
        if ((k !== 's' && k !== 'b') || !Number.isInteger(s) || s < 1 || s > SURAHS.length) problems.push(`page ${i + 1}: bad title line`);
        continue;
      }
      const [idx, pos] = line as unknown as readonly [number, number];
      if (!Number.isInteger(idx) || idx < 1 || idx > TOTAL_AYAT || !Number.isInteger(pos) || pos < 0) { problems.push(`page ${i + 1}: bad start ${idx}:${pos}`); continue; }
      const wc = wordCount(idx);
      if (pos > wc) problems.push(`page ${i + 1}: ${idx} has ${wc} words, line starts at word ${pos}`);
      const key = idx * 1000 + (pos === 0 ? wc + 1 : pos);
      if (first && key !== 1001) problems.push('the first line must start at Al-Fatihah 1, word 1');
      if (key <= prev) problems.push(`page ${i + 1}: line start ${idx}:${pos} is out of order`);
      prev = key;
      first = false;
    }
  }
  return problems;
}

/** Runtime lookup over a validated dataset. */
export class MushafLayout {
  readonly dataset: MushafLayoutDataset;
  private readonly pagesCache: MushafPage[];
  /** Page of the first word of every ayah (index 0 unused). */
  private readonly ayahPage: Int16Array;
  /** "idx:pos" → page, only for words on a different page than their ayah's first word. */
  private readonly splitWords = new Map<string, number>();

  constructor(dataset: MushafLayoutDataset, wordCount: WordCounter) {
    const problems = validateMushafLayout(dataset, wordCount);
    if (problems.length) throw new Error(`Mushaf layout failed verification: ${problems.slice(0, 3).join('; ')}`);
    this.dataset = dataset;
    this.ayahPage = new Int16Array(TOTAL_AYAT + 1);
    // Every text line start in reading order, to know where each line ends.
    const starts: Array<{ page: number; idx: number; pos: number }> = [];
    for (const [i, page] of dataset.pages.entries()) {
      for (const line of page) if (isText(line)) starts.push({ page: i + 1, idx: line[0], pos: line[1] === 0 ? wordCount(line[0]) + 1 : line[1] });
    }
    let k = 0;
    this.pagesCache = dataset.pages.map((page, i) => {
      const number = i + 1;
      let firstIndex = Infinity;
      let lastIndex = 0;
      const lines: MushafLine[] = page.map((line) => {
        if (!isText(line)) return line[0] === 's' ? { kind: 'surah', surah: line[1] } : { kind: 'basmala', surah: line[1] };
        const from = starts[k] as { idx: number; pos: number };
        const to = starts[k + 1] ?? { idx: TOTAL_AYAT + 1, pos: 1 };
        k++;
        const items: LineItem[] = [];
        let idx = from.idx;
        let pos = from.pos;
        while (idx < to.idx || (idx === to.idx && pos < to.pos)) {
          const wc = wordCount(idx);
          const end = pos === wc + 1;
          items.push({ idx, pos: end ? 0 : pos, end });
          if (pos === 1) this.ayahPage[idx] = number;
          if (!end && pos !== 1 && this.ayahPage[idx] !== number) this.splitWords.set(`${idx}:${pos}`, number);
          firstIndex = Math.min(firstIndex, idx);
          lastIndex = Math.max(lastIndex, idx);
          if (end) { idx++; pos = 1; } else pos++;
        }
        return { kind: 'text', items };
      });
      return { number, lines, firstIndex: Number.isFinite(firstIndex) ? firstIndex : 0, lastIndex, centered: number <= 2 };
    });
  }

  page(n: number): MushafPage {
    const p = this.pagesCache[Math.min(Math.max(1, Math.round(n)), MUSHAF_PAGES) - 1];
    if (!p) throw new RangeError(`page ${n}`);
    return p;
  }

  /** The page where an ayah begins. */
  pageOfAyah(idx: number): number {
    return this.ayahPage[Math.min(Math.max(1, idx), TOTAL_AYAT)] || 1;
  }

  /** The page a word stands on (an ayah can run over a page break). */
  pageOfWord(idx: number, pos: number): number {
    return this.splitWords.get(`${idx}:${pos}`) ?? this.pageOfAyah(idx);
  }
}

/** Facing pages: odd pages are on the right, so a spread is (odd, odd + 1). */
export function spreadOf(page: number): readonly [number, number] {
  const right = page % 2 === 1 ? page : page - 1;
  return [right, Math.min(right + 1, MUSHAF_PAGES)];
}

// ------------------------------------------------------------------ building from raw data

/** One page as delivered by the source: each ayah's word placements, in reading order. */
export interface RawPage {
  readonly page: number;
  readonly verses: ReadonlyArray<{ readonly surah: number; readonly ayah: number; readonly words: ReadonlyArray<{ readonly end: boolean; readonly line: number }> }>;
}

/**
 * Ayat where the layout source splits words differently from the KFGQPC text (checked by hand
 * against both): source word number → how many KFGQPC words it covers. 2 = the source writes two
 * KFGQPC words as one (e.g. "بَعۡدَ مَا"); 0 = the source splits one KFGQPC word in two, this
 * source word continues the previous one ("لَّوۡمَا", Al-Hijr 7). Every other word covers one.
 * Any new difference makes the build fail instead of shifting line breaks.
 */
export const SOURCE_WORD_DIFFERENCES: Readonly<Record<string, Readonly<Record<number, number>>>> = {
  '2:181': { 3: 2 }, // بَعۡدَ مَا
  '8:6': { 4: 2 }, // بَعۡدَ مَا
  '13:37': { 8: 2 }, // بَعۡدَ مَا
  '15:7': { 2: 0 }, // لَّوۡمَا
  '37:130': { 3: 2 }, // إِلۡ يَاسِينَ
};

/**
 * Converts raw per-word line numbers into the compact dataset and verifies it against the app's
 * text (word counts per ayah), the surah structure, and the page starts of divisions.json.
 */
export function buildMushafLayout(
  raw: readonly RawPage[],
  wordCount: WordCounter,
  pageStarts: ReadonlyArray<readonly [number, number]> | null,
  source: { retrievedAt: string; url: string },
  differences: Readonly<Record<string, Readonly<Record<number, number>>>> = SOURCE_WORD_DIFFERENCES,
): { layout: MushafLayoutDataset | null; problems: string[] } {
  const problems: string[] = [];
  if (raw.length !== MUSHAF_PAGES) problems.push(`${raw.length} pages, expected ${MUSHAF_PAGES}`);
  const seenWords = new Map<number, number>();
  /** KFGQPC words covered so far per ayah (differs from seenWords only in SOURCE_WORD_DIFFERENCES). */
  const covered = new Map<number, number>();
  const seenEnd = new Set<number>();
  let expectIdx = 1;
  let expectPos = 1;
  const pages: SerializedLine[][] = [];
  // Surahs whose title lines are still owed (a title at the foot of a page belongs to the next one).
  for (const rp of raw) {
    const byLine = new Map<number, LineItem>();
    for (const v of rp.verses) {
      const idx = toIndex({ surah: v.surah, ayah: v.ayah });
      for (const w of v.words) {
        if (!Number.isInteger(w.line) || w.line < 1 || w.line > LINES_PER_PAGE) { problems.push(`page ${rp.page}: line ${w.line}`); continue; }
        // Reading order must be unbroken: each item follows the previous one.
        let item: LineItem;
        if (w.end) {
          if (idx !== expectIdx || seenEnd.has(idx)) problems.push(`page ${rp.page}: marker of ${idx} out of order`);
          const n = covered.get(idx) ?? 0;
          if (n !== wordCount(idx)) problems.push(`${v.surah}:${v.ayah}: source covers ${n} words (${seenWords.get(idx) ?? 0} source words), KFGQPC text has ${wordCount(idx)}`);
          seenEnd.add(idx);
          item = { idx, pos: 0, end: true };
          expectIdx = idx + 1;
          expectPos = 1;
        } else {
          const n = (seenWords.get(idx) ?? 0) + 1;
          seenWords.set(idx, n);
          if (idx !== expectIdx || n !== expectPos) problems.push(`page ${rp.page}: word ${v.surah}:${v.ayah}#${n} out of order`);
          const cover = differences[`${v.surah}:${v.ayah}`]?.[n] ?? 1;
          const before = covered.get(idx) ?? 0;
          covered.set(idx, before + cover);
          // A continuation (cover 0) shares the previous KFGQPC word.
          item = { idx, pos: cover === 0 ? Math.max(1, before) : before + 1, end: false };
          if (cover === 0 && !byLine.has(w.line)) {
            problems.push(`page ${rp.page}: a line starts inside ${v.surah}:${v.ayah} word ${item.pos}`);
          }
          expectPos = n + 1;
        }
        if (!byLine.has(w.line)) byLine.set(w.line, item);
      }
    }
    const used = [...byLine.keys()].sort((a, b) => a - b);
    const lineCount = rp.page <= 2 ? (used[used.length - 1] ?? 0) : LINES_PER_PAGE;
    const lines: Array<SerializedLine | null> = [];
    for (let n = 1; n <= lineCount; n++) {
      const it = byLine.get(n);
      lines.push(it ? [it.idx, it.end ? 0 : it.pos] : null);
    }
    pages.push(lines as SerializedLine[]);
  }
  if (expectIdx !== TOTAL_AYAT + 1) problems.push(`the source ends at ayah ${expectIdx - 1}, expected ${TOTAL_AYAT}`);

  // Empty lines are surah titles and basmalas: they belong to the surah that starts at the next
  // text line (possibly on the next page).
  for (let p = 0; p < pages.length; p++) {
    const lines = pages[p] as Array<SerializedLine | null>;
    let i = 0;
    while (i < lines.length) {
      if (lines[i] !== null) { i++; continue; }
      let j = i;
      while (j < lines.length && lines[j] === null) j++;
      const run = j - i;
      const nextLine = j < lines.length ? lines[j] : (pages[p + 1] ?? []).find((l) => l !== null);
      if (!nextLine || !isText(nextLine) || nextLine[1] !== 1 || fromIndex(nextLine[0]).ayah !== 1) {
        problems.push(`page ${p + 1}: ${run} empty line(s) at ${i + 1} not followed by a surah start`);
        i = j;
        continue;
      }
      const s = fromIndex(nextLine[0]).surah;
      const fill: SerializedLine[] = s === 1 || s === 9 ? [['s', s]] : [['s', s], ['b', s]];
      // A title can end one page while its basmala opens the next.
      const tail = j >= lines.length && run < fill.length;
      if (run === fill.length || tail) {
        for (let n = 0; n < run; n++) lines[i + n] = fill[n] as SerializedLine;
        if (tail) {
          const nextPage = pages[p + 1] as Array<SerializedLine | null>;
          const k = nextPage.findIndex((l) => l === null);
          if (k === 0) nextPage[0] = fill[run] as SerializedLine; // handled again below if more are missing
        }
      } else problems.push(`page ${p + 1}: ${run} empty line(s) before surah ${s}`);
      i = j;
    }
    if (lines.some((l) => l === null)) problems.push(`page ${p + 1}: unexplained empty line`);
  }

  // Every surah has exactly one title line, before its first ayah.
  const titles = pages.flat().filter((l) => l && !isText(l) && l[0] === 's').map((l) => l[1]);
  if (titles.length !== SURAHS.length || titles.some((s, i) => s !== i + 1)) problems.push(`found ${titles.length} surah titles in order ${titles.slice(0, 5).join(',')}…`);

  if (pageStarts && pageStarts.length === MUSHAF_PAGES) {
    const differ: number[] = [];
    for (const [i, page] of pages.entries()) {
      const firstText = page.find(isText);
      const [s, a] = pageStarts[i] as readonly [number, number];
      if (!firstText) continue;
      const ref = fromIndex(firstText[0]);
      // A page that opens mid-ayah is listed (in the divisions) under the ayah that continues there.
      if (firstText[1] === 1 && (ref.surah !== s || ref.ayah !== a)) differ.push(i + 1);
    }
    if (differ.length) problems.push(`page starts differ from divisions.json on pages ${differ.slice(0, 10).join(', ')}`);
  }

  const dataset: MushafLayoutDataset = {
    schema: 'hafeez-mushaf/1',
    id: 'madinah-kfgqpc-hafs-15',
    label: 'Madinah mushaf, 15 lines (King Fahd Complex, Hafs)',
    source: {
      name: 'Quran.com API v4 — mushaf 5 (KFGQPC Hafs) word line numbers',
      url: source.url,
      license: 'Page/line placement of the King Fahd Glorious Quran Printing Complex Madinah mushaf, as published by Quran.com. Only positions are stored; the text is the bundled KFGQPC Hafs text.',
      retrievedAt: source.retrievedAt,
    },
    pages,
  };
  if (!problems.length) problems.push(...validateMushafLayout(dataset, wordCount));
  return { layout: problems.length ? null : dataset, problems };
}
