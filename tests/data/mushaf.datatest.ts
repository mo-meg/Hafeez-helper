// Real-data check of the 15-line Madinah page layout (public/data/mushaf-layout.json, produced by
// `npm run data:fetch-layout`) against the KFGQPC text. Expected lines were read off a printed
// King Fahd Complex mushaf (page 53 = Al 'Imran 23–29, page 187 opens At-Tawbah).
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { MushafLayout, type MushafLayoutDataset } from '../../src/core/quran/mushafLayout.ts';
import { toIndex } from '../../src/core/quran/refs.ts';
import { QuranText } from '../../src/core/quran/text.ts';

const TEXT = 'public/data/quran-text.json';
const LAYOUT = 'public/data/mushaf-layout.json';
const have = existsSync(TEXT) && existsSync(LAYOUT);

describe('real mushaf page layout', { skip: !have && 'run `npm run data:fetch-layout` first' }, () => {
  const text = have ? new QuranText(JSON.parse(readFileSync(TEXT, 'utf8'))) : null;
  const words = (idx: number) => text?.ayahAt(idx).tokens.filter((t) => t.position !== null).length ?? 0;
  const layout = have ? new MushafLayout(JSON.parse(readFileSync(LAYOUT, 'utf8')) as MushafLayoutDataset, words) : null;
  const ref = (s: number, a: number) => toIndex({ surah: s, ayah: a });

  it('has 604 pages of 15 lines (8 on the first two)', () => {
    assert.ok(layout);
    for (let n = 1; n <= 604; n++) assert.equal(layout.page(n).lines.length, n <= 2 ? 8 : 15, `page ${n}`);
  });

  it('matches the printed page 53 line by line', () => {
    assert.ok(layout);
    const p = layout.page(53);
    const starts = p.lines.map((l) => (l.kind === 'text' ? `${l.items[0]?.idx}:${l.items[0]?.end ? 'end' : l.items[0]?.pos}` : l.kind));
    assert.equal(starts[0], `${ref(3, 23)}:1`); // أَلَمۡ تَرَ إِلَى ٱلَّذِينَ
    assert.equal(starts[1], `${ref(3, 23)}:12`); // ٱللَّهِ لِيَحۡكُمَ
    assert.equal(starts[2], `${ref(3, 24)}:1`); // ذَٰلِكَ بِأَنَّهُمۡ
    assert.equal(p.lastIndex, ref(3, 29));
    const last = p.lines[14];
    assert.ok(last?.kind === 'text' && last.items[last.items.length - 1]?.end);
  });

  it('opens surahs with their title and basmala lines', () => {
    assert.ok(layout);
    assert.deepEqual(layout.page(1).lines[0], { kind: 'surah', surah: 1 });
    assert.deepEqual(layout.page(2).lines.slice(0, 2), [{ kind: 'surah', surah: 2 }, { kind: 'basmala', surah: 2 }]);
    assert.deepEqual(layout.page(187).lines[0], { kind: 'surah', surah: 9 }); // At-Tawbah: no basmala
    assert.equal(layout.page(187).lines[1]?.kind, 'text');
    // At-Tawbah 3: its number did not fit and opens line 8.
    const l8 = layout.page(187).lines[7];
    assert.ok(l8?.kind === 'text');
    assert.deepEqual(l8.items[0], { idx: ref(9, 3), pos: 0, end: true });
  });

  it('places well-known ayat on their pages', () => {
    assert.ok(layout);
    assert.equal(layout.pageOfAyah(ref(2, 255)), 42);
    assert.equal(layout.pageOfAyah(ref(18, 1)), 293);
    assert.equal(layout.pageOfAyah(ref(36, 1)), 440);
    assert.equal(layout.pageOfAyah(ref(114, 1)), 604);
  });
});
