/**
 * SYNTHETIC TEST FIXTURES — NOT QURAN TEXT, NOT REAL DIVISION BOUNDARIES.
 *
 * - Text: every "ayah" is made of placeholder Arabic words (letter names / the word "كلمة"
 *   meaning "word"), never Quranic text.
 * - Divisions: juz starts and hizb 1–11 starts are the real verified anchors (so validation
 *   passes); ALL OTHER quarter starts are interpolated placeholders. Tests must only
 *   assert real-world boundaries that follow from the verified anchors (e.g. Hizb 5 = 2:253–3:14).
 */
import { VERIFIED_HIZB_STARTS, VERIFIED_JUZ_STARTS } from '../../src/core/quran/anchors.ts';
import type { DivisionDataset } from '../../src/core/quran/divisions.ts';
import { fromIndex, toIndex } from '../../src/core/quran/refs.ts';
import { SURAHS, TOTAL_AYAT } from '../../src/core/quran/surahs.ts';
import type { MushafLayoutDataset, SerializedLine } from '../../src/core/quran/mushafLayout.ts';
import { QuranText, type QuranTextDataset } from '../../src/core/quran/text.ts';

const PLACEHOLDER_OPENING = ['ألف', 'باء', 'تاء', 'ثاء'];
const WORD = 'كلمة';
const PAUSE_MARK = 'ۖ'; // U+06D6, a pause sign (not a word)

function interpolate(known: Map<number, number>, total: number): number[] {
  const keys = [...known.keys()].sort((a, b) => a - b);
  const out: number[] = [];
  for (let q = 0; q < total; q++) {
    if (known.has(q)) {
      out.push(known.get(q) as number);
      continue;
    }
    const lo = [...keys].reverse().find((k) => k < q) as number;
    const hi = keys.find((k) => k > q);
    const loIdx = known.get(lo) as number;
    const hiIdx = hi === undefined ? TOTAL_AYAT + 1 : (known.get(hi) as number);
    const span = (hi ?? total) - lo;
    out.push(Math.round(loIdx + ((hiIdx - loIdx) * (q - lo)) / span));
  }
  return out;
}

export function syntheticDivisions(opts: { withPages?: boolean } = {}): DivisionDataset {
  const known = new Map<number, number>();
  VERIFIED_JUZ_STARTS.forEach(([s, a], j) => known.set(j * 8, toIndex({ surah: s, ayah: a })));
  for (const [h, [s, a]] of VERIFIED_HIZB_STARTS) known.set((h - 1) * 4, toIndex({ surah: s, ayah: a }));
  const quarters = interpolate(known, 240);
  const toPair = (i: number) => {
    const r = fromIndex(i);
    return [r.surah, r.ayah] as [number, number];
  };
  return {
    schema: 'hafeez-divisions/1',
    id: 'synthetic-fixture',
    label: 'SYNTHETIC FIXTURE (not real boundaries except verified anchors)',
    numbering: 'hafs-kufan',
    source: { name: 'Synthetic test fixture', url: 'tests/fixtures/synthetic.ts', license: 'MIT' },
    synthetic: true,
    juzStarts: VERIFIED_JUZ_STARTS,
    quarterStarts: quarters.map(toPair),
    // Evenly spread placeholder pages, consistent with the page numbers in syntheticText().
    ...(opts.withPages ? { pageStarts: syntheticPageStarts().map(toPair) } : {}),
  };
}

function syntheticPageStarts(): number[] {
  const starts: number[] = [];
  let last = 0;
  for (let g = 1; g <= TOTAL_AYAT; g++) {
    const p = Math.min(604, Math.ceil((g * 604) / TOTAL_AYAT));
    if (p !== last) starts.push(g);
    last = p;
  }
  return starts;
}

/** Synthetic "text": surah ≥ 2 (except 9) ayah 1 is prefixed with the placeholder opening, mimicking the source's basmala prefix. */
export function syntheticText(): QuranTextDataset {
  const ayat: string[] = [];
  for (const s of SURAHS) {
    for (let a = 1; a <= s.ayahCount; a++) {
      if (s.number === 1 && a === 1) {
        ayat.push(PLACEHOLDER_OPENING.join(' '));
        continue;
      }
      const n = 3 + ((s.number + a) % 5);
      const words = Array.from({ length: n }, () => WORD);
      if (a % 4 === 0) words.splice(2, 0, PAUSE_MARK);
      const body = words.join(' ');
      ayat.push(a === 1 && s.number !== 1 && s.number !== 9 ? `${PLACEHOLDER_OPENING.join(' ')} ${body}` : body);
    }
  }
  return {
    schema: 'hafeez-text/1',
    edition: 'synthetic-fixture',
    label: 'SYNTHETIC FIXTURE — NOT QURAN TEXT',
    source: { name: 'Synthetic test fixture', url: 'tests/fixtures/synthetic.ts', license: 'MIT' },
    synthetic: true,
    ayat,
  };
}

/** Builds a response shaped like AlQuran.cloud's /v1/quran/{edition} from synthetic data. */
export function syntheticAlQuranCloudResponse(): unknown {
  const div = syntheticDivisions();
  const text = syntheticText();
  const qStarts = (div.quarterStarts ?? []).map(([s, a]) => toIndex({ surah: s, ayah: a }));
  const jStarts = div.juzStarts.map(([s, a]) => toIndex({ surah: s, ayah: a }));
  const numberAt = (starts: number[], idx: number) => starts.filter((x) => x <= idx).length;
  let g = 0;
  return {
    code: 200,
    status: 'OK',
    data: {
      edition: { identifier: 'synthetic-edition', englishName: 'Synthetic' },
      surahs: SURAHS.map((s) => ({
        number: s.number,
        ayahs: Array.from({ length: s.ayahCount }, (_, i) => {
          g++;
          return {
            number: g,
            text: text.ayat[g - 1],
            numberInSurah: i + 1,
            juz: numberAt(jStarts, g),
            page: Math.min(604, Math.ceil((g * 604) / TOTAL_AYAT)),
            hizbQuarter: numberAt(qStarts, g),
          };
        }),
      })),
    },
  };
}

/**
 * Synthetic mushaf page layout for the synthetic text (NOT the real Madinah layout): the pages
 * follow syntheticPageStarts(); every page fills at most 15 lines (title and basmala lines
 * included) with evenly sized lines of words and ayah numbers.
 */
export function syntheticMushafLayout(text: QuranTextDataset = syntheticText()): MushafLayoutDataset {
  const qt = new QuranText(text);
  const words = (idx: number) => qt.ayahAt(idx).tokens.filter((t) => t.position !== null).length;
  const starts = syntheticPageStarts();
  const pages: SerializedLine[][] = [];
  for (let p = 0; p < 604; p++) {
    const from = starts[p] as number;
    const to = (starts[p + 1] ?? TOTAL_AYAT + 1) - 1;
    type Item = { idx: number; pos: number } | { title: SerializedLine };
    const items: Item[] = [];
    for (let idx = from; idx <= to; idx++) {
      const r = fromIndex(idx);
      if (r.ayah === 1) {
        items.push({ title: ['s', r.surah] });
        if (r.surah !== 1 && r.surah !== 9) items.push({ title: ['b', r.surah] });
      }
      for (let pos = 1; pos <= words(idx); pos++) items.push({ idx, pos });
      items.push({ idx, pos: 0 });
    }
    // Exactly 15 lines: title lines, and the text between them shared out over the other lines.
    const segments: Array<SerializedLine | Array<{ idx: number; pos: number }>> = [];
    for (const it of items) {
      if ('title' in it) segments.push(it.title);
      else {
        const last = segments[segments.length - 1];
        if (Array.isArray(last) && typeof last[0] === 'object') (last as Array<{ idx: number; pos: number }>).push(it);
        else segments.push([it]);
      }
    }
    const texts = segments.filter((x): x is Array<{ idx: number; pos: number }> => Array.isArray(x) && typeof x[0] === 'object');
    let free = 15 - (segments.length - texts.length);
    const share = texts.map(() => 1);
    free -= texts.length;
    while (free > 0) {
      // Give the next line to the segment with the most items per line.
      let best = 0;
      texts.forEach((t, i) => { if (t.length / ((share[i] as number) + 1) > (texts[best] as unknown[]).length / ((share[best] as number) + 1) && (share[i] as number) < t.length) best = i; });
      if ((share[best] as number) >= (texts[best] as unknown[]).length) break;
      share[best] = (share[best] as number) + 1;
      free--;
    }
    const lines: SerializedLine[] = [];
    let k = 0;
    for (const seg of segments) {
      if (!(Array.isArray(seg) && typeof seg[0] === 'object')) { lines.push(seg as SerializedLine); continue; }
      const t = seg as Array<{ idx: number; pos: number }>;
      const n = share[k++] as number;
      for (let j = 0; j < n; j++) {
        const first = t[Math.floor((j * t.length) / n)] as { idx: number; pos: number };
        lines.push([first.idx, first.pos]);
      }
    }
    pages.push(lines);
  }
  return {
    schema: 'hafeez-mushaf/1',
    id: 'synthetic-fixture',
    label: 'SYNTHETIC FIXTURE (not the real page layout)',
    source: { name: 'Synthetic test fixture', url: 'tests/fixtures/synthetic.ts', license: 'MIT' },
    pages,
  };
}
