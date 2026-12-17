import { isUnresolved, suggestedCategory, type Mistake } from '../../core/model.ts';
import { DivisionUnavailableError } from '../../core/quran/divisions.ts';
import { nextPortion, portionQuery, previousPortion, type NextPortion } from '../../core/reading/autoScroll.ts';
import { fromIndex, surahEndIndex, surahStartIndex, toIndex } from '../../core/quran/refs.ts';
import { surahInfo } from '../../core/quran/surahs.ts';
import type { AyahRef, DivisionKind, DivisionRange } from '../../core/quran/types.ts';
import { DEFAULT_PREFERENCES } from '../../core/settings/preferences.ts';
import { RECITE_ENABLED, type App } from '../app.ts';
import { paintWordMark, wordMarkClasses, wordMarkState } from '../components/wordMark.ts';
import { AutoScrollSession, type PortionInfo } from '../components/autoScroll.ts';
import { fitLines, mushafBar, mushafReader, sizeBook, wantSpread } from '../components/mushafPages.ts';
import { openDialog } from '../components/dialog.ts';
import { icon } from '../components/icons.ts';
import { openMarkDialog, statusChip } from '../components/markDialog.ts';
import { quranBrowser } from '../components/quranBrowser.ts';
import { arabicDigits, h, type Child } from '../dom.ts';
import { dir, fmtNum, t, tn } from '../i18n/index.ts';
import { categoryLabel, divisionLabel, errorText, kindName, refLabel, surahName } from '../i18n/labels.ts';

const KINDS: DivisionKind[] = ['juz', 'hizb', 'quarter', 'page'];

interface ViewRange {
  readonly start: number;
  readonly end: number;
  readonly division: DivisionRange | null;
  readonly surah: number | null;
}

function resolveRange(app: App): { range: ViewRange; problem: string | null } {
  const p = app.route.params;
  const index = app.quran.index;
  for (const kind of KINDS) {
    const v = p.get(kind);
    if (v === null) continue;
    try {
      const d = index.range(kind, Number(v));
      return { range: { start: d.startIndex, end: d.endIndex, division: d, surah: null }, problem: null };
    } catch (e) {
      const msg = e instanceof DivisionUnavailableError ? errorText(e) : t('error.divisionMissing', { label: divisionLabel(kind, Number(v)) });
      const s = app.readingPosition?.surah ?? 1;
      return { range: { start: surahStartIndex(s), end: surahEndIndex(s), division: null, surah: s }, problem: msg };
    }
  }
  const s = Number(p.get('surah') ?? app.readingPosition?.surah ?? 1);
  const surah = s >= 1 && s <= 114 ? s : 1;
  return { range: { start: surahStartIndex(surah), end: surahEndIndex(surah), division: null, surah }, problem: null };
}

function mistakeMaps(mistakes: readonly Mistake[]) {
  const byWord = new Map<string, Mistake>();
  const byAyah = new Map<number, Mistake[]>();
  for (const m of mistakes) {
    byWord.set(`${m.globalIndex}:${m.word?.position ?? 'a'}`, m);
    byAyah.set(m.globalIndex, [...(byAyah.get(m.globalIndex) ?? []), m]);
  }
  return { byWord, byAyah };
}

function stepLinks(app: App, range: ViewRange): HTMLElement {
  const d = range.division;
  if (d) {
    const max = app.quran.index.count(d.kind);
    return h(
      'div',
      { class: 'row spread step-links' },
      h('button', { type: 'button', disabled: d.number <= 1, onclick: () => app.navigate(`#/quran?${d.kind}=${d.number - 1}`) }, t('quran.prevDivision', { kind: kindName(d.kind) })),
      h('strong', null, divisionLabel(d.kind, d.number)),
      h('button', { type: 'button', disabled: d.number >= max, onclick: () => app.navigate(`#/quran?${d.kind}=${d.number + 1}`) }, t('quran.nextDivision', { kind: kindName(d.kind) })),
    );
  }
  const s = range.surah ?? 1;
  return h(
    'div',
    { class: 'row spread step-links' },
    h('button', { type: 'button', disabled: s <= 1, onclick: () => app.navigate(`#/quran?surah=${s - 1}`) }, t('quran.prevSurah')),
    h('strong', null, t('quran.surahHeading', { name: surahName(s), count: surahInfo(s).ayahCount })),
    h('button', { type: 'button', disabled: s >= 114, onclick: () => app.navigate(`#/quran?surah=${s + 1}`) }, t('quran.nextSurah')),
  );
}

/** Marker shown inside the text where a juz, hizb or quarter starts. */
function divisionMarker(app: App, idx: number): HTMLElement | null {
  const index = app.quran.index;
  const startsAt = (kind: DivisionKind) => {
    const n = index.numberAt(kind, idx);
    return n !== null && index.range(kind, n).startIndex === idx ? n : null;
  };
  const juz = startsAt('juz');
  const hizb = startsAt('hizb');
  const quarter = startsAt('quarter');
  const parts: string[] = [];
  if (juz) parts.push(t('division.markerJuz', { n: juz }));
  if (hizb) parts.push(t('division.markerHizb', { n: hizb }));
  else if (quarter) parts.push(t('division.markerQuarter', { hizb: Math.ceil(quarter / 4), q: ((quarter - 1) % 4) + 1 }));
  return parts.length ? h('span', { class: 'division-marker', role: 'note', dir: dir() }, parts.join(t('common.listSep'))) : null;
}

/**
 * Full-width band where a mushaf page begins (e.g. "Page 155"). Also shown at the top of the view
 * when the portion starts mid-page, so the reader always knows which page they are on.
 */
function pageMarker(app: App, idx: number, atRangeStart: boolean): HTMLElement | null {
  const index = app.quran.index;
  if (!index.has('page')) return null;
  const n = index.numberAt('page', idx);
  if (n === null) return null;
  if (!atRangeStart && index.range('page', n).startIndex !== idx) return null;
  return h('div', { class: 'page-marker', role: 'note', dir: dir(), dataset: { page: n } }, t('division.markerPage', { n }));
}

function ayahActions(app: App, ref: AyahRef, ms: readonly Mistake[]) {
  const idx = toIndex(ref);
  openDialog({
    title: refLabel(ref),
    body: [
      ms.length
        ? h('ul', { class: 'sub-list' }, ms.map((m) => h('li', null, h('button', { type: 'button', onclick: () => void openMarkDialog(app, { ref, word: m.word }) }, h('span', null, m.word ? t('common.word', { n: m.word.position }) : t('common.wholeAyah')), statusChip(m)))))
        : h('p', { class: 'muted' }, t('quran.noMistakesOnAyah')),
    ],
    actions: (close) => [
      h('button', { type: 'button', onclick: () => { close(); void app.setReadingPosition(ref).then(() => app.toast(t('quran.positionSet', { ref: refLabel(ref) }))); } }, t('quran.setPosition')),
      h('button', {
        type: 'button',
        onclick: () => {
          close();
          const p = app.prefs ?? DEFAULT_PREFERENCES;
          app.prepare({
            mode: ms.some((m) => isUnresolved(m.status)) ? 'mistakes' : 'full',
            scope: { type: 'range', start: ref, end: ref },
            planId: null,
            label: `${ref.surah}:${ref.ayah}`,
            options: { contextBefore: p.contextBefore, contextAfter: p.contextAfter, contextAcrossSurahs: p.contextAcrossSurahs, wordPractice: p.wordPractice },
            repeat: p.repeat,
            portionAyahRepeat: p.repeat.ayahRepeat,
            reciterId: p.reciterId,
          }, () => refLabel(ref));
        },
      }, t('quran.listen')),
      h('button', { type: 'button', class: 'primary', 'data-key': `markayah-${idx}`, onclick: () => { close(); void openMarkDialog(app, { ref, word: null }); } }, ms.some((m) => !m.word) ? t('quran.openAyahMistake') : t('quran.markAyah')),
    ],
  });
}

function textBody(app: App, range: ViewRange, maps: ReturnType<typeof mistakeMaps>): HTMLElement {
  const text = app.quran.text;
  const container = h('div', { class: 'quran', lang: 'ar', dir: 'rtl' });
  const current = app.readingPosition ? toIndex(app.readingPosition) : null;
  for (let idx = range.start; idx <= range.end; idx++) {
    const ref = fromIndex(idx);
    const ayah = text?.ayahAt(idx);
    const page = pageMarker(app, idx, idx === range.start);
    if (page) container.append(page);
    if (idx === range.start && ref.ayah !== 1) {
      const info = surahInfo(ref.surah);
      container.append(h('div', { class: 'surah-head', dir: dir() }, h('span', { class: 'tr' }, t('quran.continuing', { name: surahName(info.number), ref: `${ref.surah}:${ref.ayah}` }))));
    }
    if (ref.ayah === 1) {
      const info = surahInfo(ref.surah);
      container.append(h('div', { class: 'surah-head', dir: dir() }, h('span', { class: 'ar', lang: 'ar', dir: 'rtl' }, `سورة ${info.nameArabic}`), h('span', { class: 'tr' }, t('quran.surahInfo', { n: info.number, name: surahName(info.number), count: info.ayahCount }))));
      if (ayah?.basmalaPrefix) container.append(h('div', { class: 'basmala' }, ayah.basmalaPrefix));
    }
    const marker = divisionMarker(app, idx);
    if (marker) container.append(marker);
    const ms = maps.byAyah.get(idx) ?? [];
    const ayahMark = ms.find((m) => !m.word);
    const children: Child[] = [];
    for (const t of ayah?.tokens ?? []) {
      if (t.position === null) {
        children.push(h('span', { class: 'pause-mark', 'aria-hidden': 'true' }, t.text), ' ');
        continue;
      }
      const m = maps.byWord.get(`${idx}:${t.position}`);
      children.push(
        h(
          'button',
          {
            type: 'button',
            class: `w${wordMarkClasses(wordMarkState(m))}`,
            dataset: { a: idx, p: t.position, key: `w-${idx}-${t.position}` },
            'aria-describedby': m ? 'marked-desc' : null,
          },
          t.text,
        ),
        ' ',
      );
    }
    const allResolved = ms.length > 0 && ms.every((m) => m.status === 'resolved');
    children.push(
      h('button', {
        type: 'button',
        class: `ayah-end${ms.length ? ' has-mistake' : ''}${allResolved ? ' all-resolved' : ''}`,
        dataset: { end: idx, key: `end-${idx}` },
        'aria-label': tn('quran.ayahAria', ms.length, { ref: refLabel(ref) }),
      }, arabicDigits(ref.ayah)),
      ' ',
    );
    container.append(h('span', { class: `ayah${idx === current ? ' current' : ''}${ayahMark && isUnresolved(ayahMark.status) ? ' marked-ayah' : ''}`, id: `a-${idx}`, dataset: { idx } }, children));
  }
  wireClicks(app, container, maps);
  return container;
}

/**
 * Word and ayah-number taps (flowing text and mushaf pages). Normal reading: a word opens the mark
 * dialog, an ayah number the ayah options. Focus modes: one tap records a mistake, a double tap
 * turns the word green; ayah numbers are inert.
 */
function wireClicks(app: App, container: HTMLElement, maps: ReturnType<typeof mistakeMaps>): void {
  container.addEventListener('click', (e) => {
    const el = (e.target as HTMLElement).closest<HTMLElement>('button');
    if (!el || !container.contains(el)) return;
    if (app.autoScroll?.active) {
      if (el.classList.contains('w')) focusTap(app, el);
      return;
    }
    if (el.classList.contains('w')) {
      const idx = Number(el.dataset.a);
      const pos = Number(el.dataset.p);
      const ref = fromIndex(idx);
      void app.setReadingPosition(ref);
      void openMarkDialog(app, { ref, word: { position: pos, tokenText: el.textContent ?? '' } });
    } else if (el.dataset.end) {
      const idx = Number(el.dataset.end);
      ayahActions(app, fromIndex(idx), maps.byAyah.get(idx) ?? []);
    }
  });
}

/** Two taps on the same word within this time are a double tap. */
const DOUBLE_TAP_MS = 320;
let pendingTap: { el: HTMLElement; timer: ReturnType<typeof setTimeout> } | null = null;

/**
 * Focus modes (auto scroll / Hafeez and reciting): the first tap waits briefly for a second one.
 * Single tap = mark a mistake; double tap = back to plain text (saved mark deleted, recitation
 * colour cleared) — a quick way to correct the user's or the tracker's wrong call.
 */
function focusTap(app: App, el: HTMLElement): void {
  if (pendingTap?.el === el) {
    clearTimeout(pendingTap.timer);
    pendingTap = null;
    void clearWord(app, el);
    return;
  }
  if (pendingTap) {
    // A tap on another word: the earlier one was a single tap.
    clearTimeout(pendingTap.timer);
    const prev = pendingTap.el;
    pendingTap = null;
    void quickMark(app, prev);
  }
  const timer = setTimeout(() => {
    if (pendingTap?.el !== el) return;
    pendingTap = null;
    void quickMark(app, el);
  }, DOUBLE_TAP_MS);
  pendingTap = { el, timer };
}

/**
 * Auto-scroll mode: marks the tapped word without opening the dialog. The type follows the same
 * rule as the dialog's suggestion: first word of an ayah = linking ayat, otherwise forgotten word.
 * The word is updated in place (no re-render) so scrolling stays smooth; Undo is offered.
 * An "improving" (yellow) word turns red again. While reciting, the tracker's colour for the
 * word becomes a mistake too (so it is not counted as recited correctly).
 */
async function quickMark(app: App, el: HTMLElement): Promise<void> {
  const idx = Number(el.dataset.a);
  const position = Number(el.dataset.p);
  const ref = fromIndex(idx);
  const where = t('mark.where', { ref: refLabel(ref), n: position });
  const edition = app.quran.text?.edition;
  if (!edition) {
    app.toast(t('error.wordNeedsText'), 'error');
    return;
  }
  await app.act(async () => {
    app.autoScroll?.correctWord(idx, position, 'incorrect');
    const existing = await app.s.mistakes.findByKey(ref, position);
    if (existing && isUnresolved(existing.status) && existing.status !== 'improved') {
      app.toast(t('auto.alreadyMarked', { where }));
      return;
    }
    const before = wordMarkState(existing);
    const category = existing?.category ?? suggestedCategory(position) ?? 'forgotten';
    const result = await app.s.mistakes.markWord(ref, { position, tokenText: el.textContent ?? '', edition }, { category });
    paintWordMark(el, 'marked');
    el.classList.remove('just-marked');
    void el.offsetWidth; // restart the confirmation pulse
    el.classList.add('just-marked');
    await app.reloadData();
    app.toast(t('auto.marked', { cat: categoryLabel(category), where }), 'info', {
      label: t('auto.undo'),
      key: 'as-undo',
      run: () => void app.act(async () => {
        if (result.action === 'created') {
          await app.s.mistakes.deletePermanently(result.mistake.id);
          app.autoScroll?.correctWord(idx, position, null);
        } else if (before === 'improving') await app.s.mistakes.setStatus(result.mistake.id, 'improved');
        else await app.s.mistakes.resolve(result.mistake.id);
        paintWordMark(el, before);
        await app.reloadData();
      }, t('auto.undone')),
    });
  });
}

/**
 * Double tap: the mistake turns green. A saved mark (red or yellow) is resolved and the tracker's
 * colour for the word becomes "correct". A word with no saved mark just turns green.
 */
async function clearWord(app: App, el: HTMLElement): Promise<void> {
  const idx = Number(el.dataset.a);
  const position = Number(el.dataset.p);
  const ref = fromIndex(idx);
  const where = t('mark.where', { ref: refLabel(ref), n: position });
  await app.act(async () => {
    app.autoScroll?.correctWord(idx, position, 'correct');
    el.classList.remove('just-marked');
    const existing = await app.s.mistakes.findByKey(ref, position);
    if (existing) {
      await app.s.mistakes.resolve(existing.id);
      paintWordMark(el, 'resolved');
      await app.reloadData();
    }
    app.toast(t('auto.cleared', { where }));
  });
}

function refOnlyBody(app: App, range: ViewRange, maps: ReturnType<typeof mistakeMaps>): HTMLElement {
  const rows: HTMLElement[] = [];
  for (let idx = range.start; idx <= range.end; idx++) {
    const ref = fromIndex(idx);
    const ms = maps.byAyah.get(idx) ?? [];
    const page = pageMarker(app, idx, idx === range.start);
    if (page) rows.push(page);
    const marker = divisionMarker(app, idx);
    if (marker) rows.push(marker);
    rows.push(
      h(
        'div',
        { class: 'ayah-row', id: `a-${idx}`, dataset: { idx } },
        h('span', null, refLabel(ref)),
        h('span', { class: 'row' }, ms.map((m) => statusChip(m)), h('button', { type: 'button', 'data-key': `end-${idx}`, onclick: () => ayahActions(app, ref, ms) }, ms.length ? t('quran.options') : t('quran.markOrListen'))),
      ),
    );
  }
  return h('div', { class: 'ref-only' }, rows);
}

function startWords(app: App, idx: number): string | null {
  const t = app.quran.text?.ayahAt(idx);
  if (!t) return null;
  return t.tokens.filter((x) => x.position !== null).slice(0, 3).map((x) => x.text).join(' ');
}

function divisionPanel(app: App, range: ViewRange): HTMLElement {
  const index = app.quran.index;
  const inRange = app.data.mistakes.filter((m) => m.globalIndex >= range.start && m.globalIndex <= range.end);
  const unresolved = inRange.filter((m) => isUnresolved(m.status)).length;
  const d = range.division;
  const startRef = fromIndex(range.start);
  const endRef = fromIndex(range.end);
  const loc = index.locate(startRef);
  const pos = app.readingPosition && toIndex(app.readingPosition) >= range.start && toIndex(app.readingPosition) <= range.end ? refLabel(app.readingPosition) : t('quran.notInPortion');

  const subItem = (r: DivisionRange, cls: string, label: string) => {
    const w = startWords(app, r.startIndex);
    const count = inRange.filter((m) => m.globalIndex >= r.startIndex && m.globalIndex <= r.endIndex && isUnresolved(m.status)).length;
    return h(
      'li',
      { class: cls },
      h(
        'button',
        { type: 'button', onclick: () => app.navigate(`#/quran?${r.kind}=${r.number}&focus=${r.startIndex}`) },
        h('span', null, h('strong', null, label), h('br'), h('small', null, t('quran.fromRef', { ref: refLabel(r.start) })), count ? h('small', { style: { color: 'var(--mistake)' } }, t('quran.openCount', { count })) : null),
        w ? h('span', { class: 'start-words', lang: 'ar', dir: 'rtl' }, w) : null,
      ),
    );
  };

  let subs: Child = null;
  if (d && (d.kind === 'hizb' || d.kind === 'juz')) {
    const items = index.children(d, 'quarter').map((q) => subItem(q, 'quarter', t('division.quarterOfHizb', { q: ((q.number - 1) % 4) + 1, hizb: Math.ceil(q.number / 4) })));
    subs = h(
      'div',
      null,
      h('h3', { style: { 'margin-top': '1rem' } }, t('quran.subdivisions')),
      items.length ? h('ul', { class: 'sub-list' }, items) : h('p', { class: 'muted' }, t('quran.noQuarters')),
    );
  }

  return h(
    'aside',
    { class: 'panel division-panel', 'aria-label': t('quran.portionDetails') },
    h('h2', null, d ? divisionLabel(d.kind, d.number) : t('scope.surah', { name: surahName(range.surah ?? 1) })),
    h(
      'dl',
      { class: 'kv' },
      h('dt', null, t('common.starts')), h('dd', null, refLabel(startRef)),
      h('dt', null, t('common.ends')), h('dd', null, refLabel(endRef)),
      h('dt', null, t('common.ayat')), h('dd', null, fmtNum(range.end - range.start + 1)),
      h('dt', null, t('common.juz')), h('dd', null, `${loc.juz ?? '—'}${index.locate(endRef).juz !== loc.juz ? `–${index.locate(endRef).juz}` : ''}`),
      index.has('hizb') ? [h('dt', null, t('common.hizb')), h('dd', null, `${loc.hizb}${index.locate(endRef).hizb !== loc.hizb ? `–${index.locate(endRef).hizb}` : ''}`)] : null,
      h('dt', null, t('quran.readingPosition')), h('dd', { id: 'reading-pos' }, pos),
      h('dt', null, t('common.markedMistakes')), h('dd', null, fmtNum(inRange.length)),
      h('dt', null, t('common.unresolved')), h('dd', null, fmtNum(unresolved)),
      h('dt', null, t('common.resolved')), h('dd', null, fmtNum(inRange.length - unresolved)),
    ),
    h(
      'div',
      { class: 'row' },
      h('button', {
        type: 'button', class: 'primary', disabled: unresolved === 0,
        onclick: () => {
          const p = app.prefs;
          const scope = d ? { type: 'division' as const, kind: d.kind, number: d.number } : { type: 'surahs' as const, surahs: [range.surah ?? 1] };
          app.prepare({ mode: 'mistakes', scope, planId: null, label: d ? `${d.kind} ${d.number}` : `surah ${range.surah ?? 1}`, options: { contextBefore: p.contextBefore, contextAfter: p.contextAfter, contextAcrossSurahs: p.contextAcrossSurahs, wordPractice: p.wordPractice, categories: p.categories }, repeat: p.repeat, portionAyahRepeat: p.portionAyahRepeat, reciterId: p.reciterId });
        },
      }, t('quran.reviseHere')),
      d ? h('button', { type: 'button', onclick: () => void app.act(async () => { await app.s.plans.setPlan(app.today(), { type: 'division', kind: d.kind, number: d.number }); await app.refresh(); }, t('quran.madeToday', { label: divisionLabel(d.kind, d.number) })) }, t('quran.makeToday')) : null,
    ),
    subs,
  );
}

/** Explains the colours used for marks inside the Quran text (colour is never the only cue). */
function legend(): HTMLElement {
  return h(
    'div',
    { class: 'legend', role: 'note', 'aria-label': t('quran.legend') },
    h('span', null, h('span', { class: 'swatch marked', 'aria-hidden': 'true' }), t('quran.legendMarked')),
    h('span', null, h('span', { class: 'swatch improving', 'aria-hidden': 'true' }), t('quran.legendImproving')),
    h('span', null, h('span', { class: 'swatch resolved', 'aria-hidden': 'true' }), t('quran.legendResolved')),
    h('span', null, h('span', { class: 'swatch ayah', 'aria-hidden': 'true' }), t('quran.legendAyah')),
  );
}

function portionName(range: ViewRange): string {
  return range.division ? divisionLabel(range.division.kind, range.division.number) : t('scope.surah', { name: surahName(range.surah ?? 1) });
}

function nextName(p: NextPortion): string {
  return p.kind === 'surah' ? t('scope.surah', { name: surahName(p.number) }) : divisionLabel(p.kind, p.number);
}

function portionInfo(app: App, range: ViewRange): PortionInfo {
  const n = nextPortion(range, (k) => app.quran.index.count(k));
  const p = previousPortion(range);
  return {
    label: portionName(range),
    start: range.start,
    end: range.end,
    next: n ? { hash: `#/quran?${portionQuery(n)}`, label: nextName(n) } : null,
    prev: p ? { hash: `#/quran?${portionQuery(p)}`, label: nextName(p) } : null,
  };
}

/**
 * Horizontal swipe on the Quran page (normal reading and focus/Hafeez mode) moves between portions.
 * The Quran reads right to left, so swiping right turns to the next portion and swiping left goes back.
 */
let swipeApp: App | null = null;
let swipeInfo: PortionInfo | null = null;
let swipeInstalled = false;
function installSwipe(app: App): void {
  swipeApp = app;
  if (swipeInstalled) return;
  swipeInstalled = true;
  let x0 = 0, y0 = 0, t0 = 0, tracking = false;
  window.addEventListener('touchstart', (e) => {
    const target = e.target as HTMLElement | null;
    tracking = e.touches.length === 1 && !target?.closest('input, textarea, select, dialog, .table-wrap, .autoscroll-bar');
    if (!tracking) return;
    const t1 = e.touches[0] as Touch;
    x0 = t1.clientX; y0 = t1.clientY; t0 = Date.now();
  }, { passive: true });
  window.addEventListener('touchend', (e) => {
    if (!tracking) return;
    tracking = false;
    const a = swipeApp, info = swipeInfo, t1 = e.changedTouches[0];
    if (!a || !info || !t1 || a.route.name !== 'quran' || document.querySelector('dialog[open]')) return;
    const dx = t1.clientX - x0, dy = t1.clientY - y0;
    if (Math.abs(dx) < 80 || Math.abs(dx) < Math.abs(dy) * 2 || Date.now() - t0 > 800) return;
    const dest = dx > 0 ? info.next : info.prev;
    if (!dest) {
      a.toast(t(dx > 0 ? 'auto.swipeEnd' : 'auto.swipeStart'));
      return;
    }
    if (a.autoScroll?.active) a.autoScroll.goToPortion(dest.hash);
    else a.navigate(dest.hash);
  }, { passive: true });
}

/** Floating button that starts auto-scroll focus mode from the current position. */
function autoScrollButton(app: App, range: ViewRange): HTMLElement {
  return h(
    'button',
    {
      type: 'button', class: 'autoscroll-fab', 'data-key': 'autoscroll-start',
      'aria-label': t('auto.start'), title: t('auto.start'),
      onclick: () => AutoScrollSession.start(app, portionInfo(app, range)),
    },
    icon('autoScroll'),
  );
}

/** Switches the reader between flowing text and mushaf pages (remembered in the preferences). */
function layoutToggle(app: App, range: ViewRange, cls = ''): HTMLElement {
  const toPages = app.prefs.quranLayout !== 'mushaf';
  const label = toPages ? t('mp.toPages') : t('mp.toFlow');
  return h('button', {
    type: 'button', class: `layout-toggle ${cls}`.trim(), 'data-key': 'layout-toggle', 'aria-label': label, title: label,
    onclick: () => void app.act(async () => {
      // Keep the reader's place: the ayah at the top of the current page / reading position.
      const at = toPages
        ? (app.readingPosition && toIndex(app.readingPosition) >= range.start && toIndex(app.readingPosition) <= range.end ? toIndex(app.readingPosition) : range.start)
        : (app.mushaf ? app.mushaf.page(currentPage(app, range)).firstIndex || range.start : range.start);
      await app.savePrefs({ ...app.prefs, quranLayout: toPages ? 'mushaf' : 'flow' });
      if (toPages) app.navigate(app.mushaf ? `#/quran?page=${app.mushaf.pageOfAyah(at)}&focus=${at}` : `#/quran?surah=${fromIndex(at).surah}&focus=${at}`);
      else app.navigate(`#/quran?surah=${fromIndex(at).surah}&focus=${at}`);
    }),
  }, icon(toPages ? 'pages' : 'flow'), h('span', null, toPages ? t('mp.pagesShort') : t('mp.flowShort')));
}

/** The mushaf page for the current route: ?page=, else the focused ayah, else the portion start. */
function currentPage(app: App, range: ViewRange): number {
  const layout = app.mushaf;
  if (!layout) return 1;
  const p = Number(app.route.params.get('page'));
  if (Number.isInteger(p) && p >= 1 && p <= 604) return p;
  const focus = Number(app.route.params.get('focus') ?? NaN);
  if (Number.isInteger(focus) && focus >= range.start && focus <= range.end) return layout.pageOfAyah(focus);
  return layout.pageOfAyah(range.start);
}

/** Mushaf pages listeners (installed once): resize, focus-mode layout changes, arrow keys. */
let mpApp: App | null = null;
let mpBook: HTMLElement | null = null;
let mpSpread = false;
let mpInstalled = false;
function installMushafListeners(app: App): void {
  mpApp = app;
  if (mpInstalled) return;
  mpInstalled = true;
  const relayout = () => {
    const a = mpApp;
    if (!a || !mpBook?.isConnected || a.route.name !== 'quran') return;
    if (wantSpread() !== mpSpread) a.render(true);
    else sizeBook(mpBook);
  };
  window.addEventListener('resize', relayout);
  new MutationObserver(() => requestAnimationFrame(relayout)).observe(document.body, { attributes: true, attributeFilter: ['class'] });
  document.addEventListener('keydown', (e) => {
    const a = mpApp;
    if (!a || !mpBook?.isConnected || a.route.name !== 'quran' || document.querySelector('dialog[open]')) return;
    const target = e.target as HTMLElement | null;
    if (target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return;
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight' && e.key !== 'PageDown' && e.key !== 'PageUp') return;
    const info = swipeInfo;
    // The mushaf is read right to left: the left arrow turns to the next page.
    const dest = e.key === 'ArrowLeft' || e.key === 'PageDown' ? info?.next : info?.prev;
    if (!dest) return;
    e.preventDefault();
    if (a.autoScroll?.active) a.autoScroll.goToPortion(dest.hash);
    else a.navigate(dest.hash);
  });
}

function mushafView(app: App, range: ViewRange, problem: string | null, maps: ReturnType<typeof mistakeMaps>): Node {
  const head = [
    quranBrowser(app, { surah: range.surah, division: range.division, startIndex: range.start, endIndex: range.end, label: portionName(range) }),
    h('span', { id: 'marked-desc', class: 'sr-only' }, t('quran.markedDesc')),
    problem && !app.route.params.has('page') ? h('div', { class: 'notice warn', role: 'alert' }, problem) : null,
  ];
  const layout = app.mushaf;
  if (!layout) {
    app.ensureMushaf();
    const missing = app.mushafState === 'missing';
    return h('div', null, head, h('div', { class: `notice ${missing ? 'warn' : 'info'}`, role: missing ? 'alert' : 'status' },
      h('p', null, missing ? t('mp.missing') : t('mp.loading')),
      missing ? layoutToggle(app, range) : null));
  }
  const page = currentPage(app, range);
  const focusRaw = Number(app.route.params.get('focus') ?? NaN);
  const focus = Number.isInteger(focusRaw) ? focusRaw : null;
  mpSpread = wantSpread();
  const reader = mushafReader(app, layout, page, maps, focus, mpSpread);
  wireClicks(app, reader.book, maps);
  swipeInfo = reader.portion;
  installSwipe(app);
  installMushafListeners(app);
  mpBook = reader.book;
  app.autoScroll?.setPortion(reader.portion);
  // The reading position follows the page on screen.
  const firstIdx = layout.page(reader.pages[0] as number).firstIndex;
  const here = focus !== null && focus >= firstIdx && focus <= layout.page(reader.pages[reader.pages.length - 1] as number).lastIndex ? focus : firstIdx;
  if (firstIdx && (!app.readingPosition || toIndex(app.readingPosition) !== here)) void app.setReadingPosition(fromIndex(here));
  const nav = (dest: PortionInfo['next'], cls: string, label: string, ic: string) => h('button', {
    type: 'button', class: `mp-nav ${cls}`, 'data-key': cls, 'aria-label': label, title: label, disabled: !dest,
    onclick: () => { if (dest) app.navigate(dest.hash); },
  }, icon(ic));
  const centre = [
    RECITE_ENABLED ? h('button', {
      type: 'button', class: 'mp-fab recite-fab', 'data-key': 'recite-start',
      'aria-label': t('voice.start'), title: t('voice.start'), disabled: !app.deps.quranLabKey,
      onclick: () => AutoScrollSession.startVoice(app, reader.portion),
    }, icon('mic')) : null,
  ];
  const bar = mushafBar(app, reader, layout, centre, {
    start: layoutToggle(app, range, 'mp-bar-btn'),
    end: h('button', {
      type: 'button', class: 'layout-toggle mp-bar-btn', 'data-key': 'autoscroll-start',
      'aria-label': t('mp.timedStart'), title: t('mp.timedStart'),
      onclick: () => AutoScrollSession.startPages(app, reader.portion),
    }, icon('pageTurn'), h('span', null, t('mp.timedShort'))),
  });
  const stage = h('div', { class: 'mp-stage' },
    nav(reader.portion.next, 'mp-next', t('mp.nextPage'), 'chevronLeft'),
    reader.book,
    nav(reader.portion.prev ?? null, 'mp-prev', t('mp.prevPage'), 'chevronRight'));
  requestAnimationFrame(() => {
    sizeBook(reader.book);
    fitLines(reader.book);
    if (app.freshRoute) window.scrollTo(0, 0);
  });
  return h('div', { class: 'mp-reader' }, head, h('article', { class: 'mp-article', 'aria-label': t('quran.textLabel') }, stage), bar);
}

/** Floating mic button: reciting focus mode, the page follows the voice and colours the words. */
function reciteButton(app: App, range: ViewRange): HTMLElement {
  return h(
    'button',
    {
      type: 'button', class: 'autoscroll-fab recite-fab', 'data-key': 'recite-start',
      'aria-label': t('voice.start'), title: t('voice.start'), disabled: !app.deps.quranLabKey,
      onclick: () => AutoScrollSession.startVoice(app, portionInfo(app, range)),
    },
    icon('mic'),
  );
}

export function quranView(app: App): Node {
  const { range, problem } = resolveRange(app);
  const maps = mistakeMaps(app.data.mistakes);
  const hasText = !!app.quran.text;
  if (hasText && app.prefs.quranLayout === 'mushaf') return mushafView(app, range, problem, maps);
  const body = hasText ? textBody(app, range, maps) : refOnlyBody(app, range, maps);
  const mushaf = h('article', { class: 'mushaf', 'aria-label': t('quran.textLabel') }, body);
  swipeInfo = portionInfo(app, range);
  installSwipe(app);
  app.autoScroll?.setPortion(swipeInfo);

  // Scroll to a requested ayah and track the reading position while scrolling.
  const focus = Number(app.route.params.get('focus') ?? NaN);
  // Only jump to the focused ayah when the route is first entered; later re-renders keep the user's scroll.
  const jump = app.freshRoute;
  queueMicrotask(() => {
    if (jump && Number.isInteger(focus)) document.getElementById(`a-${focus}`)?.scrollIntoView({ block: 'center' });
    if (typeof IntersectionObserver === 'undefined') return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const obs = new IntersectionObserver((entries) => {
      const visible = entries.filter((e) => e.isIntersecting).map((e) => Number((e.target as HTMLElement).dataset.idx)).sort((a, b) => a - b)[0];
      if (!document.body.contains(mushaf)) {
        obs.disconnect();
        return;
      }
      if (visible === undefined) return;
      const ref = fromIndex(visible);
      const label = document.getElementById('reading-pos');
      if (label) label.textContent = refLabel(ref);
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => void app.setReadingPosition(ref), 800);
    }, { rootMargin: '-35% 0px -55% 0px' });
    mushaf.querySelectorAll('[data-idx]').forEach((el) => obs.observe(el));
  });

  return h(
    'div',
    null,
    quranBrowser(app, { surah: range.surah, division: range.division, startIndex: range.start, endIndex: range.end, label: portionName(range) }),
    h('p', { class: 'muted quran-intro' }, t('quran.intro')),
    h('span', { id: 'marked-desc', class: 'sr-only' }, t('quran.markedDesc')),
    problem ? h('div', { class: 'notice warn', role: 'alert' }, problem) : null,
    !hasText
      ? h('div', { class: 'notice info' }, h('p', null, t('quran.noText')), h('a', { class: 'btn', href: '#/settings?section=data', 'data-key': 'download-data' }, t('common.downloadQuranData')))
      : null,
    h('div', { class: 'reader-layout' }, h('div', null, stepLinks(app, range), h('div', { class: 'row spread legend-row' }, legend(), hasText ? layoutToggle(app, range) : null), mushaf), divisionPanel(app, range)),
    hasText ? autoScrollButton(app, range) : null,
    hasText && RECITE_ENABLED ? reciteButton(app, range) : null,
  );
}
