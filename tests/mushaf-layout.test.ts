import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildMushafLayout, MushafLayout, spreadOf, validateMushafLayout, type MushafLayoutDataset, type RawPage, type SerializedLine } from '../src/core/quran/mushafLayout.ts';
import { fromIndex, toIndex } from '../src/core/quran/refs.ts';
import { QuranText } from '../src/core/quran/text.ts';
import { syntheticDivisions, syntheticMushafLayout, syntheticText } from './fixtures/synthetic.ts';

const text = new QuranText(syntheticText());
const words = (idx: number) => text.ayahAt(idx).tokens.filter((t) => t.position !== null).length;

/** Turns a layout back into the per-word line numbers the source API delivers. */
function rawFrom(d: MushafLayoutDataset): RawPage[] {
  const layout = new MushafLayout(d, words);
  return d.pages.map((_, i) => {
    const page = layout.page(i + 1);
    const verses = new Map<number, { surah: number; ayah: number; words: Array<{ end: boolean; line: number }> }>();
    page.lines.forEach((line, n) => {
      if (line.kind !== 'text') return;
      for (const it of line.items) {
        const r = fromIndex(it.idx);
        const v = verses.get(it.idx) ?? { surah: r.surah, ayah: r.ayah, words: [] };
        v.words.push({ end: it.end, line: n + 1 });
        verses.set(it.idx, v);
      }
    });
    return { page: i + 1, verses: [...verses.values()] };
  });
}

describe('mushaf page layout', () => {
  const data = syntheticMushafLayout();
  const layout = new MushafLayout(data, words);

  it('accepts a complete layout and resolves every line to words and ayah numbers', () => {
    assert.deepEqual(validateMushafLayout(data, words), []);
    const p1 = layout.page(1);
    assert.equal(p1.lines[0]?.kind, 'surah');
    const first = p1.lines.find((l) => l.kind === 'text');
    assert.ok(first && first.kind === 'text');
    assert.deepEqual(first.items[0], { idx: 1, pos: 1, end: false });
    // Every word and every ayah number appears exactly once, in order.
    let count = 0;
    let last = 0;
    for (let n = 1; n <= 604; n++) {
      for (const line of layout.page(n).lines) {
        if (line.kind !== 'text') continue;
        for (const it of line.items) {
          const key = it.idx * 1000 + (it.end ? 999 : it.pos);
          assert.ok(key > last, `order at page ${n}`);
          last = key;
          count++;
        }
      }
    }
    let expected = 0;
    for (let i = 1; i <= 6236; i++) expected += words(i) + 1;
    assert.equal(count, expected);
  });

  it('finds the page of an ayah and of a word that runs over a page break', () => {
    const p = layout.page(10);
    assert.equal(layout.pageOfAyah(p.firstIndex), p.firstIndex === layout.page(9).lastIndex ? 9 : 10);
    // A hand-made layout where ayah 1:7 continues on page 2.
    const pages: SerializedLine[][] = data.pages.map((x) => [...x]);
    pages[0] = [['s', 1], [1, 1], [7, 1]];
    // Keep at most 15 lines: the synthetic page 2 is already full.
    pages[1] = [[7, 2] as SerializedLine, ...(data.pages[1] ?? []).filter((l) => typeof l[0] !== 'number' || (l[0] as number) > 7)].slice(0, 15);
    const split = new MushafLayout({ ...data, pages }, words);
    assert.equal(split.pageOfAyah(7), 1);
    assert.equal(split.pageOfWord(7, 1), 1);
    assert.equal(split.pageOfWord(7, 2), 2);
  });

  it('pairs facing pages with the odd page on the right', () => {
    assert.deepEqual(spreadOf(53), [53, 54]);
    assert.deepEqual(spreadOf(54), [53, 54]);
    assert.deepEqual(spreadOf(1), [1, 2]);
    assert.deepEqual(spreadOf(604), [603, 604]);
  });

  it('rejects layouts that do not match the text', () => {
    assert.match(validateMushafLayout({ ...data, pages: data.pages.slice(1) }, words)[0] ?? '', /603 pages/);
    const swapped: SerializedLine[][] = data.pages.map((x) => [...x]);
    swapped[3] = [...(swapped[3] ?? [])].reverse();
    assert.ok(validateMushafLayout({ ...data, pages: swapped }, words).some((p) => /out of order/.test(p)));
    const tooFar: SerializedLine[][] = data.pages.map((x) => [...x]);
    tooFar[5] = [[toIndex({ surah: 2, ayah: 40 }), 99]];
    assert.ok(validateMushafLayout({ ...data, pages: tooFar }, words).some((p) => /words, line starts at word 99/.test(p)));
    assert.throws(() => new MushafLayout({ ...data, schema: 'x' } as unknown as MushafLayoutDataset, words), /verification/);
  });

  it('builds the dataset from per-word line numbers, with title lines and basmalas where lines are empty', () => {
    const div = syntheticDivisions({ withPages: true });
    const { layout: built, problems } = buildMushafLayout(rawFrom(data), words, div.pageStarts ?? null, { retrievedAt: 'x', url: 'y' }, {});
    assert.deepEqual(problems, []);
    assert.ok(built);
    // Pages 3+ are always 15 lines in the real mushaf; the synthetic pages may be shorter, so
    // compare the non-empty lines.
    for (let n = 0; n < 604; n++) assert.deepEqual(built.pages[n]?.slice(0, data.pages[n]?.length), data.pages[n], `page ${n + 1}`);
  });

  it('maps the known word-split differences between the source and the KFGQPC text', () => {
    const raw = rawFrom(data);
    // Pretend the source writes words 2 and 3 of one ayah as a single word.
    const page = raw[30] as RawPage;
    const v = page.verses[1] as { surah: number; ayah: number; words: Array<{ end: boolean; line: number }> };
    v.words.splice(1, 1);
    const { problems } = buildMushafLayout(raw, words, null, { retrievedAt: 'x', url: 'y' }, { [`${v.surah}:${v.ayah}`]: { 2: 2 } });
    assert.deepEqual(problems, []);
  });

  it('refuses to build when the source splits an ayah into a different number of words', () => {
    const raw = rawFrom(data);
    const v = raw[20]?.verses[1];
    assert.ok(v);
    (v.words as Array<{ end: boolean; line: number }>).splice(0, 1); // one word fewer than the text
    const { layout: built, problems } = buildMushafLayout(raw, words, null, { retrievedAt: 'x', url: 'y' }, {});
    assert.equal(built, null);
    assert.ok(problems.some((p) => /covers \d+ words/.test(p)), problems.join('\n'));
  });
});
