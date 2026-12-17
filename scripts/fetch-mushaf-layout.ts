// Downloads the 15-line Madinah mushaf page layout (King Fahd Complex, Hafs — the layout the
// KFGQPC Hafs font/text is printed in) into public/data/mushaf-layout.json. Needs internet.
// Usage: npm run data:fetch-layout [-- --cache <dir>]
//
// Source: Quran.com API v4, `verses/by_page/{page}?words=true&word_fields=line_number&mushaf=5`
// (mushaf 5 = "KFGQPC Hafs"). Only the page / line placement of each word is taken — never any
// text: the words themselves always come from the bundled KFGQPC text (public/data/quran-text.json).
//
// Nothing is written unless every check passes:
//  * 604 pages; each line number 1..15; lines on a page in reading order;
//  * every one of the 6236 ayat appears, in order, exactly once;
//  * per ayah, the number of words equals the word count of the KFGQPC text (so the line breaks
//    can be applied word by word to the app's own tokens);
//  * the empty lines of every page are exactly the surah title (+ basmala) lines of the surahs
//    starting there, and page starts agree with divisions.json.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildMushafLayout, type RawPage } from '../src/core/quran/mushafLayout.ts';
import { QuranText, type QuranTextDataset } from '../src/core/quran/text.ts';
import type { DivisionDataset } from '../src/core/quran/divisions.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = join(root, 'public', 'data');
const API = 'https://api.quran.com/api/v4';
const MUSHAF_ID = 5;
const cacheArg = process.argv.indexOf('--cache');
const cacheDir = cacheArg > 0 ? process.argv[cacheArg + 1] : undefined;

interface ApiWord { char_type_name: string; line_number: number; page_number: number }
interface ApiVerse { verse_key: string; words: ApiWord[] }

async function page(n: number): Promise<RawPage> {
  const cached = cacheDir ? join(cacheDir, `page-${n}.json`) : null;
  let body: { verses: ApiVerse[] } | null = null;
  if (cached) body = await readFile(cached, 'utf8').then((s) => JSON.parse(s), () => null);
  if (!body) {
    const url = `${API}/verses/by_page/${n}?words=true&word_fields=line_number,page_number&fields=verse_key&per_page=300&mushaf=${MUSHAF_ID}`;
    for (let attempt = 1; ; attempt++) {
      const res = await fetch(url, { headers: { 'user-agent': 'hafeez-helfer-data-fetch/0.1' } });
      if (res.ok) { body = await res.json() as { verses: ApiVerse[] }; break; }
      if (attempt >= 4) throw new Error(`HTTP ${res.status} for page ${n}`);
      await new Promise((r) => setTimeout(r, 1000 * attempt));
    }
    if (cached) await writeFile(cached, JSON.stringify(body));
  }
  return {
    page: n,
    verses: body.verses.map((v) => {
      const [s, a] = v.verse_key.split(':').map(Number) as [number, number];
      return {
        surah: s,
        ayah: a,
        words: v.words.map((w) => {
          if (w.page_number !== n) throw new Error(`page ${n}: ${v.verse_key} has a word on page ${w.page_number}`);
          return { end: w.char_type_name === 'end', line: w.line_number };
        }),
      };
    }),
  };
}

if (cacheDir) await mkdir(cacheDir, { recursive: true });
const raw: RawPage[] = [];
const CONCURRENCY = 6;
for (let start = 1; start <= 604; start += CONCURRENCY) {
  const batch = await Promise.all(Array.from({ length: Math.min(CONCURRENCY, 605 - start) }, (_, i) => page(start + i)));
  raw.push(...batch);
  process.stdout.write(`\rpages ${raw.length}/604`);
}
console.log();

const text = new QuranText(JSON.parse(await readFile(join(outDir, 'quran-text.json'), 'utf8')) as QuranTextDataset);
const divisions = JSON.parse(await readFile(join(outDir, 'divisions.json'), 'utf8')) as DivisionDataset;
const { layout, problems } = buildMushafLayout(raw, (idx) => text.ayahAt(idx).tokens.filter((t) => t.position !== null).length, divisions.pageStarts ?? null, {
  retrievedAt: new Date().toISOString(),
  url: `${API}/verses/by_page/{page}?mushaf=${MUSHAF_ID}`,
});
if (problems.length || !layout) {
  console.error(`Verification failed; nothing was written:\n- ${problems.slice(0, 40).join('\n- ')}${problems.length > 40 ? `\n(+${problems.length - 40} more)` : ''}`);
  process.exit(1);
}
await writeFile(join(outDir, 'mushaf-layout.json'), JSON.stringify(layout));
console.log(`✓ wrote public/data/mushaf-layout.json (${layout.pages.length} pages)`);
