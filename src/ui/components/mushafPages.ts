/**
 * Mushaf pages layout of the Quran reader: the 15-line Madinah mushaf, page for page and line for
 * line (layout data: src/core/quran/mushafLayout.ts). Two facing pages on wide screens (odd page on
 * the right, like a printed mushaf), one page on narrow ones. The words are the same `button.w`
 * elements as in the flowing text, so marks, taps, Hafeez and the recitation colours all apply.
 *
 * Every line is a flex row justified edge to edge. The KFGQPC font is not page-specific, so a
 * line can come out a little wider than the page: such a line is scaled down to fit (measured
 * once per render; the ratio does not depend on the page size because all sizes are in cqw).
 */
import type { Mistake } from '../../core/model.ts';
import { isUnresolved } from '../../core/model.ts';
import { MUSHAF_PAGES, spreadOf, type MushafLayout, type MushafLine, type MushafPage } from '../../core/quran/mushafLayout.ts';
import { fromIndex, surahStartIndex } from '../../core/quran/refs.ts';
import { surahInfo } from '../../core/quran/surahs.ts';
import type { Token } from '../../core/quran/tokenize.ts';
import type { App } from '../app.ts';
import { arabicDigits, h, type Child } from '../dom.ts';
import { dir, fmtNum, t, tn } from '../i18n/index.ts';
import { divisionLabel, refLabel, surahName } from '../i18n/labels.ts';
import type { PortionInfo } from './autoScroll.ts';
import { wordMarkClasses, wordMarkState } from './wordMark.ts';

export interface MistakeMaps {
  readonly byWord: ReadonlyMap<string, Mistake>;
  readonly byAyah: ReadonlyMap<number, readonly Mistake[]>;
}

/** Page width / height of a printed Madinah mushaf page (text block plus margins). */
const PAGE_RATIO = 0.64;
/** A page is never taller than its width divided by this (phones in portrait). */
const MAX_TALL = 0.56;
/** Lines narrower than this share of the page are not stretched (they are centred). */
const MIN_JUSTIFY = 0.55;

/** Two facing pages when both fit at (nearly) full height; otherwise one page. */
export function wantSpread(): boolean {
  const main = document.getElementById('main');
  const w = main?.clientWidth ?? window.innerWidth;
  const pageW = Math.max(240, window.innerHeight - 140) * PAGE_RATIO;
  return w >= 640 && w >= pageW * 2 * 0.85;
}

/** The pages on screen for a requested page. */
export function pagesFor(page: number, spread: boolean): number[] {
  const p = Math.min(Math.max(1, page), MUSHAF_PAGES);
  if (!spread) return [p];
  const [r, l] = spreadOf(p);
  return r === l ? [r] : [r, l];
}

/** Word tokens of an ayah with the marks (pause signs, ۞) that belong to each word. */
interface WordGroup { readonly before: Token[]; readonly word: Token; readonly after: Token[] }
function groupsOf(tokens: readonly Token[]): Map<number, WordGroup> {
  const out = new Map<number, WordGroup>();
  let lead: Token[] = [];
  let last: WordGroup | null = null;
  for (const tk of tokens) {
    if (tk.position === null) {
      if (last) last.after.push(tk);
      else lead.push(tk);
      continue;
    }
    last = { before: lead, word: tk, after: [] };
    lead = [];
    out.set(tk.position, last);
  }
  return out;
}

function markSpan(tk: Token): HTMLElement {
  return h('span', { class: 'pause-mark', 'aria-hidden': 'true' }, tk.text);
}

function lineEl(app: App, line: MushafLine, page: MushafPage, maps: MistakeMaps, focus: number | null, groups: (idx: number) => Map<number, WordGroup>): HTMLElement {
  if (line.kind === 'surah') {
    const info = surahInfo(line.surah);
    return h('div', { class: 'mp-line mp-title', dataset: { surah: line.surah } }, h('span', { class: 'mp-title-name' }, `سُورَةُ ${info.nameArabic}`));
  }
  if (line.kind === 'basmala') {
    const b = app.quran.text?.ayahAt(surahStartIndex(line.surah)).basmalaPrefix ?? app.quran.text?.ayahAt(1).text ?? '';
    return h('div', { class: 'mp-line mp-basmala' }, h('span', null, b));
  }
  const kids: Child[] = [];
  for (const it of line.items) {
    const ayahMarked = (maps.byAyah.get(it.idx) ?? []).some((m) => !m.word && isUnresolved(m.status));
    const cls = `mp-wg${ayahMarked ? ' mp-ayah-marked' : ''}${focus === it.idx ? ' mp-cur' : ''}`;
    if (it.end) {
      const ms = maps.byAyah.get(it.idx) ?? [];
      const allResolved = ms.length > 0 && ms.every((m) => m.status === 'resolved');
      const ref = fromIndex(it.idx);
      kids.push(h('span', { class: cls, dataset: { idx: it.idx } }, h('button', {
        type: 'button',
        class: `mp-end${ms.length ? ' has-mistake' : ''}${allResolved ? ' all-resolved' : ''}`,
        dataset: { end: it.idx, key: `end-${it.idx}` },
        'aria-label': tn('quran.ayahAria', ms.length, { ref: refLabel(ref) }),
      }, `۝${arabicDigits(ref.ayah)}`)));
      continue;
    }
    const g = groups(it.idx).get(it.pos);
    if (!g) continue;
    const m = maps.byWord.get(`${it.idx}:${it.pos}`);
    kids.push(h(
      'span',
      { class: cls, dataset: { idx: it.idx } },
      g.before.map(markSpan),
      h('button', {
        type: 'button',
        class: `w${wordMarkClasses(wordMarkState(m))}`,
        dataset: { a: it.idx, p: it.pos, key: `w-${it.idx}-${it.pos}` },
        'aria-describedby': m ? 'marked-desc' : null,
      }, g.word.text),
      g.after.map(markSpan),
    ));
  }
  return h('div', { class: `mp-line mp-text${page.centered ? ' mp-center' : ''}` }, kids);
}

function pageEl(app: App, page: MushafPage, maps: MistakeMaps, focus: number | null, side: 'right' | 'left' | 'single'): HTMLElement {
  const cache = new Map<number, Map<number, WordGroup>>();
  const groups = (idx: number) => {
    let g = cache.get(idx);
    if (!g) {
      g = groupsOf(app.quran.text?.ayahAt(idx).tokens ?? []);
      cache.set(idx, g);
    }
    return g;
  };
  return h(
    'section',
    { class: `mp-page mp-${side}${page.centered ? ' mp-opening' : ''}`, dataset: { page: page.number }, 'aria-label': divisionLabel('page', page.number) },
    h('div', { class: 'mp-sheet' },
      h('div', { class: 'mp-text-block quran', lang: 'ar', dir: 'rtl' }, page.lines.map((l) => lineEl(app, l, page, maps, focus, groups))),
      h('div', { class: 'mp-folio', 'aria-hidden': 'true' }, arabicDigits(page.number)),
    ),
  );
}

/**
 * "¼ Hizb 6": the last hizb quarter that begins on the pages on screen (as its ۞ sign is printed
 * there), otherwise the quarter the first ayah belongs to.
 */
function quarterLabel(app: App, firstIdx: number, lastIdx: number): string | null {
  const index = app.quran.index;
  if (!index.has('quarter')) return null;
  let q = index.numberAt('quarter', lastIdx);
  if (q === null) return null;
  if (index.range('quarter', q).startIndex < firstIdx) q = index.numberAt('quarter', firstIdx) ?? q;
  const hizb = Math.ceil(q / 4);
  const part = (q - 1) % 4;
  const name = divisionLabel('hizb', hizb);
  return part === 0 ? name : `${['', '¼', '½', '¾'][part]} ${name}`;
}

/**
 * Scales down lines that are wider than the page and centres lines that are much shorter.
 * Runs once the font is ready; ratios hold at every size, so resizing needs no new pass.
 */
export function fitLines(root: HTMLElement): void {
  const run = () => {
    if (!root.isConnected) return;
    for (const line of root.querySelectorAll<HTMLElement>('.mp-text')) {
      line.style.removeProperty('--fit');
      line.classList.remove('mp-short');
      const avail = line.clientWidth;
      if (!avail) continue;
      const kids = [...line.children].filter((c) => !c.classList.contains('mp-hl'));
      let natural = 0;
      for (const c of kids) natural += c.getBoundingClientRect().width;
      const fs = parseFloat(getComputedStyle(line).fontSize) || 16;
      natural += fs * 0.12 * Math.max(0, kids.length - 1); // a minimal space between words
      if (natural > avail) line.style.setProperty('--fit', (Math.max(0.6, avail / natural) * 0.995).toFixed(4));
      else if (natural < avail * MIN_JUSTIFY && !line.classList.contains('mp-center')) line.classList.add('mp-short');
    }
    highlightFocus(root);
  };
  requestAnimationFrame(() => {
    run();
    void document.fonts?.ready.then(() => requestAnimationFrame(run));
  });
}

/** Height of the book: what is left of the screen below its top edge, above the info bar. */
export function sizeBook(book: HTMLElement): void {
  if (!book.isConnected) return;
  const focus = document.body.classList.contains('focus-reading');
  // The lowest free y: above any bar fixed to the bottom (phone navigation, player dock, focus bar).
  let floor = window.innerHeight;
  for (const el of document.querySelectorAll<HTMLElement>('.rail, .dock, .autoscroll-bar')) {
    if (el.hidden || getComputedStyle(el).position !== 'fixed') continue;
    const r = el.getBoundingClientRect();
    if (r.height && r.top > window.innerHeight / 2) floor = Math.min(floor, r.top);
  }
  const bar = focus ? null : document.querySelector<HTMLElement>('.mp-bar');
  const top = book.getBoundingClientRect().top + window.scrollY;
  // On a tall phone the page would get very long lines spacing: keep it at most this tall for its width.
  const n = book.querySelectorAll('.mp-page').length || 1;
  const width = (book.parentElement?.clientWidth ?? window.innerWidth) / n;
  const hgt = Math.max(320, Math.min(floor - top - (bar ? bar.offsetHeight + 14 : 8), width / MAX_TALL));
  book.style.height = `${Math.round(hgt)}px`;
}

/**
 * The ayah the reader jumped to (?focus=) gets one continuous highlight per line, drawn behind the
 * words, like the selection box of a printed-mushaf app (word groups alone would leave gaps).
 */
function highlightFocus(root: HTMLElement): void {
  for (const old of root.querySelectorAll('.mp-hl')) old.remove();
  for (const line of root.querySelectorAll<HTMLElement>('.mp-text')) {
    const cur = [...line.querySelectorAll<HTMLElement>('.mp-cur')];
    if (!cur.length) continue;
    const base = line.getBoundingClientRect();
    const rects = cur.map((el) => el.getBoundingClientRect());
    const left = Math.min(...rects.map((r) => r.left)) - base.left;
    const right = Math.max(...rects.map((r) => r.right)) - base.left;
    const hl = h('span', { class: 'mp-hl', 'aria-hidden': 'true' });
    hl.style.insetInlineStart = '';
    hl.style.left = `${(left / base.width) * 100}%`;
    hl.style.width = `${((right - left) / base.width) * 100}%`;
    line.prepend(hl);
  }
}

export interface MushafReader {
  readonly node: HTMLElement;
  readonly book: HTMLElement;
  readonly pages: readonly number[];
  readonly portion: PortionInfo;
}

/**
 * Builds the book (one or two pages) for `page`. `focus` (an ayah index) is outlined, as when the
 * reader jumped to that ayah. `bar` holds the info bar's centre controls (mic, timed turning).
 */
export function mushafReader(app: App, layout: MushafLayout, page: number, maps: MistakeMaps, focus: number | null, spread: boolean): MushafReader {
  const pages = pagesFor(page, spread);
  const objs = pages.map((n) => layout.page(n));
  const sides = pages.length === 2 ? (['right', 'left'] as const) : (['single'] as const);
  const book = h('div', { class: `mp-book${pages.length === 2 ? ' mp-spread' : ''}`, dir: 'rtl', 'data-key': 'mp-book' },
    objs.map((p, i) => pageEl(app, p, maps, focus, sides[i] ?? 'single')));
  const first = objs[0] as MushafPage;
  const last = objs[objs.length - 1] as MushafPage;
  const step = pages.length;
  const nextPage = (pages[pages.length - 1] as number) + 1;
  const prevPage = (pages[0] as number) - step;
  const pageHash = (n: number) => `#/quran?page=${n}`;
  const label = pages.map((n) => divisionLabel('page', n)).join(t('common.listSep'));
  const portion: PortionInfo = {
    label,
    start: first.firstIndex,
    end: last.lastIndex,
    next: nextPage <= MUSHAF_PAGES ? { hash: pageHash(nextPage), label: divisionLabel('page', nextPage) } : null,
    prev: prevPage >= 1 || (pages[0] as number) > 1 ? { hash: pageHash(Math.max(1, prevPage)), label: divisionLabel('page', Math.max(1, prevPage)) } : null,
    paged: true,
    locate: (idx, pos) => {
      const n = layout.pageOfWord(idx, pos);
      return pages.includes(n) ? null : `#/quran?page=${n}`;
    },
    lines: () => [...book.querySelectorAll<HTMLElement>('.mp-page')].map((p) => [...p.querySelectorAll<HTMLElement>('.mp-text')]),
  };
  return { node: book, book, pages, portion };
}

/** The bar under the book: pages and hizb quarter · centre buttons · surah and juz (as in a printed mushaf). */
export function mushafBar(app: App, reader: MushafReader, layout: MushafLayout, centre: Child, ends: { start: Child; end: Child }): HTMLElement {
  const firstIdx = layout.page(reader.pages[0] as number).firstIndex || 1;
  const lastIdx = layout.page(reader.pages[reader.pages.length - 1] as number).lastIndex || firstIdx;
  const q = quarterLabel(app, firstIdx, lastIdx);
  const juz = app.quran.index.numberAt('juz', firstIdx);
  const surahs = [...new Set(reader.pages.map((n) => fromIndex(layout.page(n).firstIndex || 1).surah))];
  return h(
    'div',
    { class: 'mp-bar', dir: dir(), role: 'group', 'aria-label': t('mp.barLabel') },
    ends.start,
    h('div', { class: 'mp-info mp-info-pages' },
      h('strong', { 'data-key': 'mp-pages' }, reader.pages.map((n) => fmtNum(n)).join(t('common.listSep'))),
      q ? h('small', { class: 'mp-quarter' }, q) : null),
    h('div', { class: 'mp-centre' }, centre),
    h('div', { class: 'mp-info mp-info-surah' },
      h('strong', null, surahs.map((s) => surahName(s)).join(t('common.listSep'))),
      juz !== null ? h('small', null, divisionLabel('juz', juz)) : null),
    ends.end,
  );
}
