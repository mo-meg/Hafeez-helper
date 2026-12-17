/**
 * Browser end-to-end harness. Runs the REAL app UI against the REAL IndexedDB adapter, with a
 * mocked audio backend and SYNTHETIC fixture text (placeholder words, not Quran text).
 * Results are rendered at the top of the page and in document.title ("HARNESS PASS n/n").
 * Build: npm run test:e2e  → open dist-harness/harness.html in a browser.
 */
import '../src/ui/styles.css';
import { AudioCache } from '../src/browser/audioCache.ts';
import { createIdbStore } from '../src/browser/idbStore.ts';
import type { AudioBackend, CueSoundSource } from '../src/core/audio/playbackController.ts';
import type { CueSound } from '../src/core/settings/preferences.ts';
import { exportBackup, parseBackup, restoreBackup } from '../src/core/storage/backup.ts';
import { createMemoryStore } from '../src/core/storage/memoryStore.ts';
import { createServices } from '../src/core/services.ts';
import type { Store } from '../src/core/storage/store.ts';
import { randomIds, systemClock } from '../src/core/util/ids.ts';
import { App } from '../src/ui/app.ts';
import { syntheticDivisions, syntheticText } from '../tests/fixtures/synthetic.ts';
import { FakeSupabase } from '../tests/fixtures/fakeSupabase.ts';
import { AuthClient, SessionManager, type AuthSession } from '../src/core/sync/authClient.ts';
import { SupabaseRecords, SyncEngine } from '../src/core/sync/syncEngine.ts';
import type { AccountController } from '../src/ui/auth/account.ts';
import { showAuthScreen } from '../src/ui/auth/authView.ts';
import { AutoScrollSession } from '../src/ui/components/autoScroll.ts';
import { ensureLive } from '../src/ui/components/reciteSession.ts';
import type { WordStatus } from '../src/core/recitation/tracker.ts';

declare const SHOWCASE: string | undefined;
declare const SHOWCASE_LANG: string | undefined;
const showcase = typeof SHOWCASE === 'string' ? SHOWCASE : '';
/** Interface language for the final showcase screen (journeys themselves run in both languages). */
const showcaseLang = typeof SHOWCASE_LANG === 'string' ? SHOWCASE_LANG : 'en';

/** Mock audio: each "file" plays for 15 ms; URLs containing a failing marker reject. */
class FakeAudio implements AudioBackend {
  readonly loads: string[] = [];
  failing = new Set<string>();
  private ended: () => void = () => {};
  private timer: ReturnType<typeof setTimeout> | null = null;
  async load(url: string) {
    this.loads.push(url);
    if ([...this.failing].some((f) => url.includes(f))) throw new Error('HTTP 404 (simulated missing file)');
  }
  async play() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.ended(), 15);
  }
  pause() {
    if (this.timer) clearTimeout(this.timer);
  }
  stop() {
    if (this.timer) clearTimeout(this.timer);
  }
  setRate() {}
  onEnded(cb: () => void) {
    this.ended = cb;
  }
  onError() {}
}

/** Cue sounds become fake `cue://<sound>` files that FakeAudio "plays" like any ayah. */
class FakeCueSounds implements CueSoundSource {
  readonly previews: CueSound[] = [];
  async sources(sound: CueSound) {
    return sound === 'none' ? [] : [`cue://${sound}`];
  }
  preview(sound: CueSound) {
    this.previews.push(sound);
  }
}
const cueSounds = new FakeCueSounds();

const results: Array<{ name: string; ok: boolean; detail: string }> = [];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor<T>(fn: () => T | null | undefined | false, what: string, timeout = 4000): Promise<T> {
  const t0 = performance.now();
  for (;;) {
    const v = fn();
    if (v) return v;
    if (performance.now() - t0 > timeout) throw new Error(`Timed out waiting for ${what}`);
    await sleep(20);
  }
}
function check(cond: unknown, msg: string): void {
  if (!cond) throw new Error(msg);
}
async function step(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    results.push({ name, ok: true, detail: '' });
  } catch (e) {
    results.push({ name, ok: false, detail: e instanceof Error ? e.message : String(e) });
  }
}
const $ = <T extends Element = HTMLElement>(sel: string, root: ParentNode = document) => root.querySelector<T>(sel);
const $$ = <T extends Element = HTMLElement>(sel: string, root: ParentNode = document) => [...root.querySelectorAll<T>(sel)];
const byText = (sel: string, text: string | RegExp, root: ParentNode = document) =>
  $$<HTMLElement>(sel, root).find((el) => (typeof text === 'string' ? el.textContent?.trim() === text : text.test(el.textContent ?? '')));
const go = async (hash: string) => {
  location.hash = hash;
  await sleep(60);
};
const dialog = () => $<HTMLDialogElement>('dialog[open]');
const setInput = (el: HTMLInputElement | HTMLSelectElement, value: string) => {
  el.value = value;
  el.dispatchEvent(new Event('change', { bubbles: true }));
};

async function makeApp(store: Store, audio: FakeAudio, root: HTMLElement): Promise<App> {
  const services = createServices({ store, clock: systemClock, ids: randomIds, fetcher: async () => ({ ok: false, status: 404, json: async () => ({}) }) });
  const app = new App({ services, audioBackend: audio, cueSounds, audioCache: new AudioCache(store.audio), isOnline: () => true, fixture: { text: syntheticText(), divisions: syntheticDivisions({ withPages: true }) }, enableReminders: false });
  await app.start(root);
  return app;
}

async function run() {
  const dbName = `hafeez-harness-${Date.now()}`;
  let store: Store;
  let storeKind = 'IndexedDB';
  try {
    store = await createIdbStore(dbName);
  } catch {
    store = createMemoryStore();
    storeKind = 'memory (IndexedDB unavailable here)';
  }
  const audio = new FakeAudio();
  const root = document.getElementById('app') as HTMLElement;
  let app = await makeApp(store, audio, root);

  await step('A fresh install starts in Arabic, right-to-left', async () => {
    const html = document.documentElement;
    check(app.prefs.language === 'ar', `default language is ${app.prefs.language}`);
    check(html.lang === 'ar' && html.dir === 'rtl', `html lang=${html.lang} dir=${html.dir}`);
    check(getComputedStyle(document.body).direction === 'rtl', 'body direction rtl');
    check($('.rail a[data-route="dashboard"]')?.textContent?.trim() === 'الرئيسية', 'navigation in Arabic');
    check(byText('main h1', 'السلام عليكم'), 'dashboard heading in Arabic');
  });

  // The established journeys below drive the UI by its English labels; Arabic journeys follow later.
  check(app.prefs.cueGroupSound === 'istiadha' && app.prefs.cueMistakeSound === 'knock', 'listening cues are on by default');
  // Cues add real silences; the older journeys run without them (a dedicated journey covers them).
  await app.savePrefs({ ...app.prefs, language: 'en', cueGroupSound: 'none', cueMistakeSound: 'none', repeat: { ...app.prefs.repeat, pauseBetweenAyatMs: 0, pauseBetweenRepetitionsMs: 0 } });
  check(document.documentElement.lang === 'en' && document.documentElement.dir === 'ltr', 'switched to English');

  await step('Opens Hizb 5 with verified boundaries (2:253 to 3:14)', async () => {
    await go('#/quran?hizb=5');
    const panel = await waitFor(() => $('.division-panel'), 'division panel');
    check(panel.querySelector('h2')?.textContent === 'Hizb 5', 'panel title');
    const text = panel.textContent ?? '';
    check(text.includes('Al-Baqarah 2:253'), 'start 2:253 shown');
    check(text.includes("Al 'Imran 3:14"), 'end 3:14 shown');
    check($$('.sub-list li.quarter', panel).length === 4, 'four quarters listed');
    check(($$('.sub-list li.quarter', panel)[0]?.textContent ?? '').includes('2:253'), 'first quarter starts at 2:253');
  });

  await step('Quran text is right-to-left', async () => {
    const q = await waitFor(() => $('.quran'), 'text');
    check(q.getAttribute('dir') === 'rtl' && getComputedStyle(q).direction === 'rtl', 'direction rtl');
  });

  await step('Selecting a subdivision navigates to its starting ayah', async () => {
    const btn = $$<HTMLButtonElement>('.division-panel .sub-list li.quarter button')[1];
    check(btn, 'second quarter button');
    btn?.click();
    await sleep(80);
    check(location.hash.startsWith('#/quran?quarter=18'), `navigated (${location.hash})`);
    await go('#/quran?hizb=5');
  });

  await step('Quran browser: arrow opens last read and surah/page/juz/hizb lists, no quick links', async () => {
    await go('#/quran?hizb=5');
    check(!$('.navigator'), 'old navigator panel removed');
    const toggle = await waitFor(() => $<HTMLButtonElement>('[data-key="qb-toggle"]'), 'browser arrow');
    check(toggle.getAttribute('aria-expanded') === 'false' && ($('#qb-panel') as HTMLElement).hidden, 'closed by default');
    toggle.click();
    const panel = await waitFor(() => (($('#qb-panel') as HTMLElement | null)?.hidden === false ? $('#qb-panel') : null), 'panel open');
    check(byText('.qb-section-title', 'Last read', panel) && !byText('.qb-section-title', 'Quick links', panel), 'last read section, no quick links');
    check($$('.qb-tab', panel).map((b) => b.textContent).join(',') === 'Surah,Page,Juz,Hizb', 'tabs in order');
    check($('[data-key="qb-tab-hizb"]', panel)?.getAttribute('aria-selected') === 'true', 'hizb tab preselected for a hizb');
    check($$('.qb-row', panel).length === 60, '60 hizb rows');
    check($('.qb-row.current', panel)?.dataset.key === 'hizb-5', 'current hizb highlighted');
    check(!!$('.qb-row[data-key="hizb-5"] .qb-w', panel)?.textContent, 'first words shown');
    ($('[data-key="qb-tab-juz"]', panel) as HTMLButtonElement).click();
    check($$('.qb-row', panel).length === 30, '30 juz rows');
    ($('[data-key="qb-exp-juz-2"]', panel) as HTMLButtonElement).click();
    check($$('.qb-row[data-key="juz-2"] .qb-sublist li', panel).length === 8, 'juz 2 expands to 8 quarters');
    ($('[data-key="qb-tab-surah"]', panel) as HTMLButtonElement).click();
    check($$('.qb-row', panel).length === 114, '114 surahs');
    const search = $<HTMLInputElement>('[data-key="qb-search"]', panel) as HTMLInputElement;
    search.value = 'kahf';
    search.dispatchEvent(new Event('input'));
    check($$('.qb-row', panel).length === 1 && $('.qb-row', panel)?.dataset.key === 's-18', 'search finds Al-Kahf');
    search.value = '2:255';
    search.dispatchEvent(new Event('input'));
    search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await sleep(80);
    check(location.hash === '#/quran?surah=2&focus=262', `reference search navigates (${location.hash})`);
    check(($('#qb-panel') as HTMLElement | null)?.hidden !== false, 'panel closes after choosing');
    await go('#/quran?hizb=5');
  });

  await step('Marks a whole ayah (2:260) from the ayah number', async () => {
    const end = await waitFor(() => $<HTMLButtonElement>('button.ayah-end[data-end="267"]'), 'ayah 2:260 end marker');
    end.click();
    const d1 = await waitFor(dialog, 'ayah dialog');
    byText('button', 'Mark whole ayah', d1)?.click();
    const d2 = await waitFor(() => (dialog() && byText('button', 'Mark mistake', dialog() as ParentNode) ? dialog() : null), 'mark dialog');
    ($<HTMLInputElement>('input[value="hesitation"]', d2 as ParentNode) as HTMLInputElement).click();
    byText('button', 'Mark mistake', d2 as ParentNode)?.click();
    await waitFor(() => $('button.ayah-end.has-mistake[data-end="267"]'), 'ayah marked');
  });

  await step('Marks a single word (2:255, word 2) with a category and note', async () => {
    const w = await waitFor(() => $<HTMLButtonElement>('button.w[data-a="262"][data-p="2"]'), 'word button');
    w.click();
    const d = await waitFor(dialog, 'mark dialog');
    ($<HTMLInputElement>('input[value="incorrect_word"]', d) as HTMLInputElement).click();
    ($<HTMLTextAreaElement>('textarea', d) as HTMLTextAreaElement).value = 'Said a different word';
    byText('button', 'Mark mistake', d)?.click();
    await waitFor(() => $('button.w.marked[data-a="262"][data-p="2"]'), 'word highlighted');
  });

  await step('Re-marking the same word does not create a duplicate', async () => {
    $<HTMLButtonElement>('button.w[data-a="262"][data-p="2"]')?.click();
    const d = await waitFor(dialog, 'existing mistake dialog');
    check(d.querySelector('h2')?.textContent === 'Recorded mistake', 'opens existing record');
    byText('button', 'It happened again', d)?.click();
    await sleep(150);
    const all = await store.mistakes.getAll();
    check(all.length === 2, `two records (got ${all.length})`);
    check(all.find((m) => m.globalIndex === 262)?.lapseCount === 1, 'recurrence recorded');
  });

  await step('Marks a mistake outside the assignment (18:28)', async () => {
    await go('#/quran?surah=18');
    const end = await waitFor(() => $<HTMLButtonElement>('button.ayah-end[data-end="2168"]'), '18:28 marker');
    end.click();
    byText('button', 'Mark whole ayah', await waitFor(dialog, 'dialog'))?.click();
    const d = await waitFor(() => (dialog() && byText('button', 'Mark mistake', dialog() as ParentNode) ? dialog() : null), 'mark dialog');
    byText('button', 'Mark mistake', d as ParentNode)?.click();
    await waitFor(() => $('button.ayah-end.has-mistake[data-end="2168"]'), 'marked');
  });

  await step(`Mistakes persist after restarting the app (${storeKind})`, async () => {
    if (store.kind !== 'indexeddb') throw new Error('IndexedDB not available in this browser context; persistence not verifiable here');
    const fresh = await createIdbStore(dbName);
    app = await makeApp(fresh, audio, root);
    store = fresh;
    await go('#/quran?hizb=5');
    await waitFor(() => $('button.w.marked[data-a="262"][data-p="2"]'), 'word still marked after restart');
    check((await fresh.mistakes.getAll()).length === 3, 'three mistakes reloaded');
  });

  await step("Sets today's revision to Hizb 5", async () => {
    await go('#/revision?edit=1');
    setInput(await waitFor(() => $<HTMLSelectElement>('#plan-kind'), 'kind select'), 'hizb');
    setInput($<HTMLInputElement>('#plan-num') as HTMLInputElement, '5');
    byText('button', 'Set today’s revision')?.click();
    await waitFor(() => $('#today-title')?.textContent === 'Today: Hizb 5', 'plan card');
    const unresolved = byText('.metric', /Unresolved/);
    check(unresolved?.querySelector('.value')?.textContent === '2', 'two unresolved mistakes in Hizb 5 (18:28 excluded)');
  });

  await step('Builds the playlist in Quran order and honours the repeat count', async () => {
    $<HTMLButtonElement>('[data-key="start-revision"]')?.click();
    await waitFor(() => location.hash === '#/session' && $('[data-key="start-session"]'), 'session preview');
    setInput(await waitFor(() => $<HTMLInputElement>('input[data-key="cfg-ayah"]'), 'repeat input'), '3');
    await sleep(60);
    const rows = $$('table tbody tr').map((tr) => tr.children[1]?.textContent ?? '');
    check(rows.join('|') === 'Al-Baqarah 2:255|Al-Baqarah 2:260', `order was ${rows.join('|')}`);
    check(byText('.metric', /Plays in total/)?.querySelector('.value')?.textContent === '6', 'six plays in total');
  });

  await step('Plays each ayah 3 times, asks for recall, records outcomes', async () => {
    audio.loads.length = 0;
    $<HTMLButtonElement>('[data-key="start-session"]')?.click();
    await waitFor(() => app.player.state.status === 'awaiting_assessment', 'assessment pause after 2:255', 6000);
    check(byText('.ref-big', 'Al-Baqarah 2:255'), 'current ayah 2:255');
    $<HTMLButtonElement>('[data-key="o-correct_difficult"]')?.click();
    await waitFor(() => app.player.state.status === 'awaiting_assessment' && app.player.state.current?.item.ref.ayah === 260, 'assessment pause after 2:260', 6000);
    $<HTMLButtonElement>('[data-key="o-mistake_again"]')?.click();
    await waitFor(() => app.player.state.status === 'finished', 'playlist finished', 6000);
    const files = audio.loads.map((u) => u.slice(-10, -4));
    check(files.join(',') === '002255,002255,002255,002260,002260,002260', `audio order ${files.join(',')}`);
  });

  await step('Finishing the session completes the plan but resolves nothing', async () => {
    $<HTMLButtonElement>('[data-key="finish"]')?.click();
    await sleep(200);
    const plan = (await store.plans.getAll())[0];
    check(plan?.status === 'completed', 'plan completed');
    const ms = await store.mistakes.getAll();
    check(ms.every((m) => m.status !== 'resolved'), 'no mistake auto-resolved');
    check(ms.find((m) => m.globalIndex === 262)?.status === 'under_review', '2:255 under review');
    check(ms.find((m) => m.globalIndex === 267)?.status === 'needs_practice', '2:260 needs practice');
  });

  await step('Dashboard reflects recorded answers only', async () => {
    await go('#/dashboard');
    await waitFor(() => $('.score .num'), 'score');
    check(byText('.metric', /Unresolved mistakes/)?.querySelector('.value')?.textContent === '3', 'three unresolved');
    check(byText('.metric', /Ayat with mistakes/)?.querySelector('.value')?.textContent === '3', 'three ayat');
  });

  await step('Resolves and reopens a mistake from My mistakes', async () => {
    await go('#/mistakes');
    const m = (await store.mistakes.getAll()).find((x) => x.globalIndex === 267);
    $<HTMLButtonElement>(`[data-key="details-${m?.id}"]`)?.click();
    byText('button', 'Mark resolved', await waitFor(dialog, 'details dialog'))?.click();
    await sleep(150);
    check((await store.mistakes.get(m?.id ?? ''))?.status === 'resolved', 'resolved');
    setInput(await waitFor(() => $<HTMLSelectElement>('[data-key="f-status"]'), 'status filter'), 'all');
    await sleep(60);
    $<HTMLButtonElement>(`[data-key="details-${m?.id}"]`)?.click();
    byText('button', 'Reopen', await waitFor(dialog, 'details dialog'))?.click();
    await sleep(150);
    check((await store.mistakes.get(m?.id ?? ''))?.status === 'reopened', 'reopened');
    check((await store.mistakeEvents.getAll()).some((e) => e.mistakeId === m?.id && e.type === 'resolved'), 'history kept');
  });

  await step('Missing audio stops with an explicit error; skipping is explicit', async () => {
    audio.failing.add('002255');
    await go('#/revision');
    $<HTMLButtonElement>('[data-key="start-revision"]')?.click();
    await waitFor(() => $('[data-key="start-session"]'), 'preview');
    $<HTMLButtonElement>('[data-key="start-session"]')?.click();
    await waitFor(() => app.player.state.status === 'error', 'error state');
    const alert = await waitFor(() => $('.now-playing .notice.error'), 'error notice');
    check(/2:255/.test(alert.textContent ?? '') && /Nothing was skipped/.test(alert.textContent ?? ''), 'clear message');
    $<HTMLButtonElement>('[data-key="skip"]')?.click();
    await waitFor(() => app.player.state.current?.item.ref.ayah === 260, 'moved on after explicit skip');
    check(app.player.state.skippedAyat.includes(262), 'skip recorded');
    audio.failing.clear();
    app.player.stop();
    await app.endSession(false);
  });

  await step('Marking the first word of an ayah pre-selects "Linking ayat"', async () => {
    await go('#/quran?hizb=5');
    (await waitFor(() => $<HTMLButtonElement>('button.w[data-a="263"][data-p="1"]'), '2:256 first word')).click();
    const d = await waitFor(dialog, 'mark dialog');
    check(($<HTMLInputElement>('input[value="ayah_transition"]', d) as HTMLInputElement).checked, 'transition type pre-selected');
    check(/first word of the ayah/.test(d.textContent ?? ''), 'explanation shown');
    byText('button', 'Mark mistake', d)?.click();
    await waitFor(() => !dialog() && $('button.w.marked[data-a="263"][data-p="1"]'), 'word marked');
    check((await store.mistakes.getAll()).length === 4, 'saved as a new record');
    check((await store.mistakes.getAll()).find((m) => m.globalIndex === 263)?.category === 'ayah_transition', 'saved as linking ayat');
  });

  await step('Test: hides from the mistake word to the end of the ayah; hint and reveal', async () => {
    await go('#/test');
    setInput(await waitFor(() => $<HTMLSelectElement>('#test-kind'), 'kind'), 'hizb');
    setInput(await waitFor(() => $<HTMLInputElement>('#test-num'), 'number'), '5');
    await sleep(50);
    check(/3 ayat to test/.test($('main')?.textContent ?? ''), 'three ayat in Hizb 5 (18:28 excluded)');
    $<HTMLButtonElement>('[data-key="test-start"]')?.click();
    const target = await waitFor(() => $('.test-target .quran'), 'first card');
    check(/2:255/.test($('.test-target')?.textContent ?? ''), 'first card is 2:255 (Quran order)');
    const total = $$('.w, .hidden-word', target).length;
    check($$('.w', target).length === 1 && $$('.hidden-word', target).length === total - 1, 'word 1 visible, word 2 (the mistake) to the end hidden');
    check(/2:254/.test($('.test-prompt')?.textContent ?? '') && $$('.test-prompt .hidden-word').length === 0, 'previous ayah 2:254 shown in full');
    $<HTMLButtonElement>('[data-key="test-hint"]')?.click();
    await sleep(30);
    check($$('.test-target .hidden-word').length === total - 2, 'hint uncovers exactly one word');
    $<HTMLButtonElement>('[data-key="test-reveal"]')?.click();
    await sleep(30);
    check($$('.test-target .hidden-word').length === 0, 'reveal shows the rest');
    check(($<HTMLButtonElement>('[data-key="test-o-correct_easy"]') as HTMLButtonElement).disabled, 'after a hint, "correct" is not allowed');
    $<HTMLButtonElement>('[data-key="test-o-needed_prompt"]')?.click();
  });

  await step('Test: a linking-ayat mistake shows the previous ayah and hides the whole next ayah', async () => {
    await waitFor(() => /2:256/.test($('.test-target')?.textContent ?? ''), 'second card 2:256');
    check(/2:255/.test($('.test-prompt')?.textContent ?? ''), 'previous ayah 2:255 shown in full');
    check($$('.test-prompt .hidden-word').length === 0, 'prompt fully visible');
    check($$('.test-target .w').length === 0 && $$('.test-target .hidden-word').length > 0, 'whole ayah hidden');
    $<HTMLButtonElement>('[data-key="test-reveal"]')?.click();
    await sleep(30);
    $<HTMLButtonElement>('[data-key="test-o-correct_easy"]')?.click();
    await waitFor(() => /2:260/.test($('.test-target')?.textContent ?? ''), 'third card: whole-ayah mistake');
    check(/2:259/.test($('.test-prompt')?.textContent ?? ''), 'whole-ayah mark also shows the previous ayah');
    $<HTMLButtonElement>('[data-key="test-end"]')?.click();
    await waitFor(() => /Test finished/.test($('main h1')?.textContent ?? ''), 'summary');
    const reviews = await store.reviews.getAll();
    check(reviews.some((r) => r.globalIndex === 262 && r.outcome === 'needed_prompt' && r.assisted), 'hinted answer recorded as needed a prompt');
    check(reviews.some((r) => r.globalIndex === 263 && r.outcome === 'correct_easy'), 'linking answer recorded');
    check((await store.sessions.getAll()).some((x) => x.mode === 'test' && x.status === 'completed' && x.completedSteps === 2), 'test session saved');
    const after = await store.mistakes.getAll();
    check(after.find((m) => m.globalIndex === 263)?.status === 'resolved', '"correct without difficulty" resolved 2:256');
    check(after.find((m) => m.globalIndex === 262)?.status !== 'resolved', 'hinted answer did not resolve 2:255');
    $<HTMLButtonElement>('[data-key="test-new"]')?.click();
  });

  await step('Write from memory: previous ayah clear, whole mistake ayah faint, ink, reveal; practice only', async () => {
    await go('#/test');
    setInput(await waitFor(() => $<HTMLSelectElement>('#test-kind'), 'kind'), 'hizb');
    setInput(await waitFor(() => $<HTMLInputElement>('#test-num'), 'number'), '5');
    await sleep(50);
    const reviewsBefore = (await store.reviews.getAll()).length;
    const statusBefore = (await store.mistakes.getAll()).find((m) => m.globalIndex === 262)?.status;
    $<HTMLButtonElement>('[data-key="write-start"]')?.click();
    await waitFor(() => $('.write-target canvas'), 'writing card');
    check(/2:255/.test($('.write-target')?.textContent ?? ''), 'first card is 2:255');
    check(/2:254/.test($('.test-prompt')?.textContent ?? '') && !$('.test-prompt .hidden-word'), 'previous ayah 2:254 shown clearly');
    check($$('.write-target .w').length > 1 && !$('.write-target .hidden-word') && !$('.write-target.revealed'), 'whole ayah present as faint text');
    check(!!$('.write-target .ayah-end') && !!$('.test-prompt .ayah-end'), 'ayah numbers visible');
    check(!$('.write-target .w.marked'), 'no mistake emphasis before reveal');
    const canvas = $<HTMLCanvasElement>('.write-target canvas') as HTMLCanvasElement;
    const r = canvas.getBoundingClientRect();
    const pe = (type: string, dx: number) => canvas.dispatchEvent(new PointerEvent(type, { pointerId: 7, pointerType: 'pen', pressure: 0.5, buttons: type === 'pointerup' ? 0 : 1, clientX: r.left + 20 + dx, clientY: r.top + r.height / 2, bubbles: true, cancelable: true }));
    pe('pointerdown', 0); pe('pointermove', 30); pe('pointermove', 60); pe('pointerup', 60);
    check(app.write?.ink.length === 1 && (app.write?.ink[0]?.pts.length ?? 0) >= 9, 'a pen stroke is recorded');
    canvas.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 8, pointerType: 'touch', clientX: r.left + 5, clientY: r.top + 5, bubbles: true }));
    canvas.dispatchEvent(new PointerEvent('pointerup', { pointerId: 8, pointerType: 'touch', clientX: r.left + 5, clientY: r.top + 5, bubbles: true }));
    check(app.write?.ink.length === 1, 'a finger does not draw in stylus-only mode');
    setInput($<HTMLInputElement>('[data-key="write-size"]') as HTMLInputElement, '150');
    $<HTMLInputElement>('[data-key="write-size"]')?.dispatchEvent(new Event('input', { bubbles: true }));
    check($<HTMLElement>('.write-card')?.style.getPropertyValue('--write-scale') === '1.5', 'text size slider sets 150%');
    $<HTMLButtonElement>('[data-key="write-reveal"]')?.click();
    await sleep(30);
    check(!!$('.write-target.revealed') && !!$('.write-target .w.marked'), 'reveal shows the text with the mistake word coloured');
    check(app.write?.ink.length === 1, 'ink survives the reveal');
    $<HTMLButtonElement>('[data-key="write-undo"]')?.click();
    check(app.write?.ink.length === 0, 'undo removes the stroke');
    $<HTMLButtonElement>('[data-key="write-next"]')?.click();
    await waitFor(() => /2:260/.test($('.write-target')?.textContent ?? ''), 'second card 2:260');
    check(!$('.write-target.revealed') && app.write?.ink.length === 0, 'next card starts faint with no ink');
    $<HTMLButtonElement>('[data-key="write-end"]')?.click();
    await waitFor(() => /Writing finished/.test($('main h1')?.textContent ?? ''), 'summary');
    const ws = (await store.sessions.getAll()).find((x) => x.mode === 'write');
    check(ws?.status === 'completed' && ws.playedAyahIndexes.join() === '262', 'write session saved with the written ayah');
    check((await store.reviews.getAll()).length === reviewsBefore, 'writing records no review');
    check((await store.mistakes.getAll()).find((m) => m.globalIndex === 262)?.status === statusBefore, 'mistake status unchanged');
    $<HTMLButtonElement>('[data-key="write-new"]')?.click();
    await waitFor(() => $('[data-key="test-start"]'), 'back to setup');
  });

  await step('Test: two mistakes in one ayah, reveal stops before the second one', async () => {
    await app.s.mistakes.markWord({ surah: 2, ayah: 257 }, { position: 2, tokenText: 'كلمة', edition: 'synthetic-fixture' }, { category: 'forgotten' });
    await app.s.mistakes.markWord({ surah: 2, ayah: 257 }, { position: 4, tokenText: 'كلمة', edition: 'synthetic-fixture' }, { category: 'incorrect_word' });
    await app.refresh();
    await go('#/test');
    setInput(await waitFor(() => $<HTMLSelectElement>('#test-kind'), 'kind'), 'hizb');
    setInput(await waitFor(() => $<HTMLInputElement>('#test-num'), 'number'), '5');
    await sleep(50);
    $<HTMLButtonElement>('[data-key="test-start"]')?.click();
    for (let i = 0; i < 5 && !/2:257/.test($('.test-target')?.textContent ?? ''); i++) {
      $<HTMLButtonElement>('[data-key="test-skip"]')?.click();
      await sleep(80);
    }
    check(/2:257/.test($('.test-target')?.textContent ?? ''), 'reached the 2:257 card');
    check(/mistake 1 of 2 in this ayah/.test($('main')?.textContent ?? ''), 'step indicator shown');
    const visible = () => $$('.test-target .w').length;
    check(visible() === 1, 'only word 1 visible before the first mistake');
    $<HTMLButtonElement>('[data-key="test-reveal"]')?.click();
    await sleep(40);
    check(visible() === 3 && $$('.test-target .hidden-word').length > 0, 'reveal shows words 2–3 and keeps word 4 (next mistake) hidden');
    $<HTMLButtonElement>('[data-key="test-o-correct_easy"]')?.click();
    await waitFor(() => /mistake 2 of 2 in this ayah/.test($('main')?.textContent ?? ''), 'second step');
    check(visible() === 3, 'revealed words stay visible');
    check($$('.test-target .w.marked.resolved').length === 1, 'the just-resolved mistake turns green');
    $<HTMLButtonElement>('[data-key="test-reveal"]')?.click();
    await sleep(40);
    check($$('.test-target .hidden-word').length === 0, 'second reveal shows the rest of the ayah');
    $<HTMLButtonElement>('[data-key="test-o-mistake_again"]')?.click();
    await sleep(150);
    const ms = (await store.mistakes.getAll()).filter((m) => m.globalIndex === 264);
    check(ms.find((m) => m.word?.position === 2)?.status === 'resolved', 'first mistake (correct without difficulty) resolved on its own');
    check(ms.find((m) => m.word?.position === 4)?.status === 'needs_practice', 'second mistake got its own answer');
    $<HTMLButtonElement>('[data-key="test-end"]')?.click();
    await waitFor(() => /Test finished/.test($('main h1')?.textContent ?? ''), 'summary');
    $<HTMLButtonElement>('[data-key="test-new"]')?.click();
  });

  await step('Backup export and restore round-trip', async () => {
    const backup = parseBackup(JSON.parse(JSON.stringify(await exportBackup(store, new Date()))));
    const target = createMemoryStore();
    const res = await restoreBackup(target, backup, 'replace');
    check(res.summary.mistakes === 6 && res.summary.reviews >= 6, `restored ${JSON.stringify(res.summary)}`);
  });

  await step('Page bands mark where each mushaf page starts', async () => {
    await go('#/quran?hizb=5');
    const bands = await waitFor(() => { const b = $$('.quran .page-marker'); return b.length ? b : null; }, 'page bands');
    const nums = bands.map((b) => Number(b.dataset.page));
    const index = app.quran.index;
    const range = index.range('hizb', 5);
    const first = index.numberAt('page', range.startIndex) as number;
    const last = index.numberAt('page', range.endIndex) as number;
    check(nums[0] === first && nums.at(-1) === last, `pages ${nums[0]}..${nums.at(-1)} (expected ${first}..${last})`);
    check(nums.every((n, i) => i === 0 || n === (nums[i - 1] as number) + 1), 'one band per page, in order');
    check(bands[0]?.textContent === `Page ${first}`, `label "${bands[0]?.textContent}"`);
    check(($('.quran') as HTMLElement).firstElementChild === bands[0], 'portion opens with its page band');
    // Every later band sits right before the first ayah of its page.
    for (const b of bands.slice(1)) {
      const start = index.range('page', Number(b.dataset.page)).startIndex;
      let next = b.nextElementSibling as HTMLElement | null;
      while (next && !next.dataset.idx) next = next.nextElementSibling as HTMLElement | null;
      check(Number(next?.dataset.idx) === start, `page ${b.dataset.page} band before its first ayah`);
    }
    const band = getComputedStyle(bands[0] as HTMLElement);
    const hizbLine = getComputedStyle($('.division-marker') as HTMLElement);
    check(band.backgroundColor !== hizbLine.backgroundColor && band.backgroundColor !== 'rgba(0, 0, 0, 0)', 'filled band, unlike the hizb line');
    check($$('.ref-only').length === 0 || $$('.ref-only .page-marker').length > 0, 'reference list also has bands');
    await app.savePrefs({ ...app.prefs, language: 'ar' });
    check($('.quran .page-marker')?.textContent?.startsWith('الصفحة') ?? false, 'Arabic label');
    await app.savePrefs({ ...app.prefs, language: 'en' });
  });

  await step('Auto scroll: full-screen focus bar, speed, quick marks with undo, next portion', async () => {
    await go('#/quran?hizb=5');
    const before = (await store.mistakes.getAll()).length;
    (await waitFor(() => $<HTMLButtonElement>('[data-key="autoscroll-start"]'), 'floating auto-scroll button')).click();
    const bar = await waitFor(() => $('.autoscroll-bar'), 'auto-scroll bar');
    check(document.body.classList.contains('focus-reading'), 'focus mode on');
    check(getComputedStyle($('.division-panel') as HTMLElement).display === 'none', 'side panel hidden');
    check(getComputedStyle($('.qb') as HTMLElement).display === 'none', 'browser bar hidden');
    const status = $('.as-status', bar) as HTMLElement;
    const long = $('.as-long', status)?.textContent ?? '';
    check(/^\d+ minutes? \| \d+$/.test(long), `status "${long}"`);
    check(/^\d+ min \| \d+$/.test($('.as-short', status)?.textContent ?? ''), 'compact status for narrow phones');
    const shownStatus = [...status.children].filter((c) => getComputedStyle(c).display !== 'none');
    check(shownStatus.length === 1, 'exactly one status form is visible');
    const where = await waitFor(() => ($('[data-key="as-where"]', bar)?.textContent ?? '') || null, 'surah/juz/hizb in the bar');
    check(/Al-Baqarah|Al-Imran|Āl/.test(where) && /Juz \d+/.test(where) && /Hizb \d+/.test(where), `location in the bar "${where}"`);
    const app0 = app.autoScroll;
    check(app0?.active, 'session registered on the app');
    // The text keeps its width (no re-wrap) and the reading place is kept when the chrome hides.
    check(app0?.starting, 'waits for layout to settle before scrolling');
    await waitFor(() => app0 && !app0.starting, 'settled and scrolling', 2000);
    // Playing = a compositor glide of <main> (sub-pixel smooth); pausing commits it to a real scroll.
    const main = $('#main') as HTMLElement;
    const y0 = window.scrollY;
    check(app0?.gliding && main.getAnimations().length === 1, 'text glides with one compositor animation');
    app0?.setSpeed(30);
    await sleep(1200);
    const shown = (main.getBoundingClientRect().top + window.scrollY) - main.offsetTop;
    app0?.pause();
    check(!app0?.gliding && main.getAnimations().length === 0 && !main.style.willChange, 'pause removes the animation');
    check(window.scrollY > y0 + 5, `pause keeps the place as a real scroll position (${y0} -> ${window.scrollY})`);
    check(Math.abs((window.scrollY - y0) + shown) < 3 || shown === 0, `no jump when committing (${shown})`);
    app0?.setSpeed(8);
    const speed = app0?.speed ?? 0;
    $<HTMLButtonElement>('[data-key="as-faster"]', bar)?.click();
    check(app0?.speed === speed + 1 && status.dataset.speed === String(speed + 1), 'faster');
    $<HTMLButtonElement>('[data-key="as-slower"]', bar)?.click();
    $<HTMLButtonElement>('[data-key="as-slower"]', bar)?.click();
    check(app0?.speed === speed - 1, 'slower');
    app0?.setSpeed(99);
    check(app0?.speed === 30 && $<HTMLButtonElement>('[data-key="as-faster"]', bar)?.disabled, 'capped at 30');
    app0?.setSpeed(speed);
    const toggle = $<HTMLButtonElement>('[data-key="as-toggle"]', bar) as HTMLButtonElement;
    check(toggle.getAttribute('aria-label') === 'Resume auto scroll', 'paused label');
    toggle.click();
    check(!app0?.paused && toggle.getAttribute('aria-label') === 'Pause auto scroll', 'resumed');
    app0?.pause();

    // Tap a word (not the first of its ayah): marked "Forgotten word" at once, no dialog.
    const w = await waitFor(() => $$<HTMLButtonElement>('.quran button.w:not(.marked)').find((b) => b.dataset.p !== '1'), 'unmarked word');
    w.click();
    await waitFor(() => w.classList.contains('marked'), 'word painted as marked');
    check(!dialog(), 'no mark dialog in focus mode');
    let ms = await store.mistakes.getAll();
    const made = ms.find((m) => m.globalIndex === Number(w.dataset.a) && m.word?.position === Number(w.dataset.p));
    check(ms.length === before + 1 && made?.category === 'forgotten', `quick mark saved as ${made?.category}`);
    check(/Marked “Forgotten word”/.test($('.toast-region')?.textContent ?? ''), 'confirmation toast');
    (await waitFor(() => $<HTMLButtonElement>('[data-key="as-undo"]'), 'undo button')).click();
    await waitFor(() => !w.classList.contains('marked'), 'undo unpaints the word');
    check((await store.mistakes.getAll()).length === before, 'undo deleted the record');

    // First word of an ayah: "Linking ayat (transition)".
    const first = await waitFor(() => $$<HTMLButtonElement>('.quran button.w[data-p="1"]:not(.marked)')[0], 'unmarked first word');
    first.click();
    await waitFor(() => first.classList.contains('marked'), 'first word marked');
    ms = await store.mistakes.getAll();
    check(ms.find((m) => m.globalIndex === Number(first.dataset.a) && m.word?.position === 1)?.category === 'ayah_transition', 'saved as linking ayat');
    (await waitFor(() => $<HTMLButtonElement>('[data-key="as-undo"]'), 'undo button 2')).click();
    await waitFor(() => !first.classList.contains('marked'), 'second undo');
    await sleep(50);

    // An already-marked word is not counted twice.
    const marked = await waitFor(() => $<HTMLButtonElement>('.quran button.w.marked:not(.resolved)'), 'already marked word');
    marked.click();
    await waitFor(() => /Already marked/.test($('.toast-region')?.textContent ?? ''), 'already-marked toast');
    check((await store.mistakes.getAll()).length === before, `count unchanged (${(await store.mistakes.getAll()).length} vs ${before})`);
    // Double tap: the mark turns green (saved record resolved).
    const w2 = await waitFor(() => $$<HTMLButtonElement>('.quran button.w:not(.marked)').find((b) => b.dataset.p !== '1'), 'word to clear');
    w2.click();
    await waitFor(() => w2.classList.contains('marked'), 'tapped word marked');
    check((await store.mistakes.getAll()).length === before + 1, 'single tap saved a mark');
    w2.click();
    w2.click();
    await waitFor(() => /Marked as corrected/.test($('.toast-region')?.textContent ?? ''), 'corrected toast');
    check(w2.classList.contains('resolved') && (await store.mistakes.getAll()).filter((m) => m.status === 'resolved').length >= 1, 'double tap turned the mark green');
    // Ayah numbers do not open the options dialog in focus mode.
    $<HTMLButtonElement>('.quran .ayah-end')?.click();
    await sleep(30);
    check(!dialog(), 'ayah number inert');

    // End of the portion: asks, then continues into the next hizb and keeps scrolling.
    window.scrollTo(0, document.documentElement.scrollHeight);
    await sleep(30);
    app0?.resume();
    const endDlg = await waitFor(dialog, 'end-of-portion question');
    check(/end of Hizb 5/.test(endDlg.textContent ?? '') && /Hizb 6/.test(endDlg.textContent ?? ''), 'asks to continue into Hizb 6');
    $<HTMLButtonElement>('[data-key="as-continue"]', endDlg)?.click();
    await waitFor(() => app.route.params.get('hizb') === '6', 'navigated to Hizb 6');
    check(app.autoScroll === app0 && $('.autoscroll-bar'), 'focus mode kept across portions');
    await waitFor(() => app0 && !app0.paused, 'scrolling resumed', 4000);

    // Esc exits; leaving the Quran section also exits.
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    check(!$('.autoscroll-bar') && !document.body.classList.contains('focus-reading') && app.autoScroll === null, 'Esc exits focus mode');
    (await waitFor(() => $<HTMLButtonElement>('[data-key="autoscroll-start"]'), 'button back')).click();
    await waitFor(() => $('.autoscroll-bar'), 'bar again');
    $<HTMLButtonElement>('[data-key="as-close"]')?.click();
    check(!$('.autoscroll-bar') && app.autoScroll === null, 'X exits focus mode');
    (await waitFor(() => $<HTMLButtonElement>('[data-key="autoscroll-start"]'), 'button again')).click();
    await go('#/dashboard');
    check(!$('.autoscroll-bar') && !document.body.classList.contains('focus-reading'), 'leaving the Quran exits focus mode');
    document.querySelector('.toast-region')?.replaceChildren();
  });

  await step('Hafeez mode: eye hides the lower half, reveals line by line, optional first words', async () => {
    await go('#/quran?hizb=5');
    (await waitFor(() => $<HTMLButtonElement>('[data-key="autoscroll-start"]'), 'auto-scroll button')).click();
    const session = await waitFor(() => app.autoScroll, 'session');
    session.pause();
    window.scrollTo(0, 0);
    await sleep(30);
    const eye = await waitFor(() => $<HTMLButtonElement>('.autoscroll-bar [data-key="as-hafeez"]'), 'eye button');
    const plus = $('.autoscroll-bar [data-key="as-faster"]') as HTMLElement;
    check(plus.nextElementSibling === eye, 'eye sits beside +');
    check(eye.getAttribute('aria-pressed') === 'false' && /off/.test(eye.getAttribute('aria-label') ?? ''), 'starts off');

    eye.click();
    await sleep(80);
    check(session.hafeez === 'half' && document.body.classList.contains('hafeez-hide'), 'tap 1: lower half hidden');
    const line = $('.hafeez-line') as HTMLElement;
    const mid = line.getBoundingClientRect().top;
    check(mid > 100 && Math.abs(mid - (window.innerHeight - ($('.autoscroll-bar') as HTMLElement).offsetHeight) / 2) < 2, `boundary in the middle (${mid})`);
    const words = $$<HTMLElement>('.quran .w');
    const centre = (el: HTMLElement) => { const r = el.getBoundingClientRect(); return r.top + r.height / 2; };
    const above = words.filter((w) => centre(w) < mid - 4 && centre(w) > 0);
    const below = words.filter((w) => centre(w) > mid + 4 && centre(w) < window.innerHeight);
    check(above.length > 0 && below.length > 0, `words on both sides (${above.length}/${below.length})`);
    check(above.every((w) => !w.classList.contains('hz-h')) && below.every((w) => w.classList.contains('hz-h')), 'hidden exactly below the middle');
    const ghost = below.find((w) => w.dataset.p !== '1' && !w.classList.contains('marked')) as HTMLElement;
    const shownColor = getComputedStyle(above.find((w) => !w.classList.contains('marked')) as HTMLElement).color;
    check(getComputedStyle(ghost).color !== shownColor, 'hidden words are faint ghosts');
    check(getComputedStyle(ghost).pointerEvents === 'none', 'hidden words cannot be tapped');
    const num = $$<HTMLElement>('.quran .ayah-end').find((e) => centre(e) > mid + 4 && centre(e) < window.innerHeight);
    check(!num || getComputedStyle(num).visibility !== 'hidden', 'ayah numbers stay visible');

    // Line by line: scrolling up by one line reveals that line only.
    const firstHidden = below.sort((a, b) => centre(a) - centre(b))[0] as HTMLElement;
    const lineH = parseFloat(getComputedStyle($('.quran') as HTMLElement).lineHeight) || 60;
    const dy = centre(firstHidden) - mid + 2;
    window.scrollBy(0, dy);
    await sleep(80);
    check(!firstHidden.classList.contains('hz-h'), 'line revealed after crossing the middle');
    const stillHidden = below.filter((w) => centre(w) > mid + lineH * 0.6);
    check(stillHidden.length > 0 && stillHidden.every((w) => w.classList.contains('hz-h')), 'lines below stay hidden');
    window.scrollBy(0, -dy);
    await sleep(80);
    check(firstHidden.classList.contains('hz-h'), 'scrolling back hides it again');

    eye.click();
    await sleep(40);
    check(session.hafeez === 'hint' && /first words/.test(eye.getAttribute('aria-label') ?? ''), 'tap 2: first-word hints');
    const firstWord = $$<HTMLElement>('.quran .w.hz-h[data-p="1"]:not(.marked)')[0];
    check(firstWord && getComputedStyle(firstWord).color === shownColor, 'first word of a hidden ayah is visible');
    check(getComputedStyle(ghost).color !== shownColor, 'other hidden words stay faint');

    eye.click();
    await sleep(40);
    check(session.hafeez === 'off' && !$('.hz-h') && !$('.hafeez-line') && !document.body.classList.contains('hafeez-hide'), 'tap 3: off, everything visible');

    // The choice is remembered for the next time auto scroll starts.
    eye.click();
    await sleep(40);
    session.stop();
    check(!$('.hz-h') && !document.body.classList.contains('hafeez-hide'), 'X clears hafeez mode');
    (await waitFor(() => $<HTMLButtonElement>('[data-key="autoscroll-start"]'), 'button again')).click();
    await waitFor(() => app.autoScroll?.hafeez === 'half', 'restored saved mode');
    app.autoScroll?.cycleHafeez();
    app.autoScroll?.cycleHafeez();
    app.autoScroll?.stop();
    document.querySelector('.toast-region')?.replaceChildren();
  });

  await step('Settings: Hafeez hidden-half brightness 7% to 0%', async () => {
    await go('#/settings');
    const slider = await waitFor(() => $<HTMLInputElement>('[data-key="hafeez-ghost"]'), 'ghost slider');
    check(slider.min === '0' && slider.max === '7' && slider.value === '7', 'range 0..7, default 7');
    check(document.documentElement.style.getPropertyValue('--hafeez-ghost') === '7%', 'default css value');
    setInput(slider, '0');
    await waitFor(() => app.prefs.hafeezGhost === 0, 'saved');
    check(document.documentElement.style.getPropertyValue('--hafeez-ghost') === '0%', 'css follows setting');
    await go('#/quran?hizb=5');
    (await waitFor(() => $<HTMLButtonElement>('[data-key="autoscroll-start"]'), 'start')).click();
    const session = await waitFor(() => app.autoScroll, 'session');
    session.pause();
    session.setHafeez('half', false);
    await sleep(80);
    const hidden = await waitFor(() => $<HTMLElement>('.quran .w.hz-h:not(.marked)'), 'hidden word');
    check(/rgba\(\s*\d+,\s*\d+,\s*\d+,\s*0\s*\)/.test(getComputedStyle(hidden).color) || getComputedStyle(hidden).color.includes(' 0)') || getComputedStyle(hidden).color.includes('/ 0)'), `fully invisible at 0% (${getComputedStyle(hidden).color})`);
    session.setHafeez('off', false);
    session.stop();
    await app.savePrefs({ ...app.prefs, hafeezGhost: 7 });
  });

  await step('Listening cues: choose sounds in Settings, preview them, hear them before each new mistake and before the marked ayah', async () => {
    await go('#/settings');
    check(byText('h3', 'Listening cues for mistakes'), 'section heading');
    const groupSel = await waitFor(() => $<HTMLSelectElement>('select[data-key="cue-group"]'), 'group sound list');
    const mistakeSel = await waitFor(() => $<HTMLSelectElement>('select[data-key="cue-mistake"]'), 'mistake sound list');
    const opts = (sel: HTMLSelectElement) => [...sel.options].map((o) => o.value).join(',');
    check(opts(groupSel) === 'istiadha,knock,page,whoosh,clap,tick,none', `group options ${opts(groupSel)}`);
    check(opts(mistakeSel) === 'knock,page,whoosh,clap,tick,none', `mistake options ${opts(mistakeSel)} (no Isti'adha)`);
    check(groupSel.value === 'none' && mistakeSel.value === 'none', 'lists show the saved choice');
    check([...groupSel.options].some((o) => o.textContent === 'Page turn'), 'sound names are readable');
    setInput(groupSel, 'page');
    await waitFor(() => app.prefs.cueGroupSound === 'page', 'group sound saved');
    setInput(mistakeSel, 'clap');
    await waitFor(() => app.prefs.cueMistakeSound === 'clap', 'mistake sound saved');
    check(app.prefs.cueGroupSound === 'page', 'second change keeps the first');
    $<HTMLButtonElement>('[data-key="cue-preview-mistake"]')?.click();
    check(cueSounds.previews.at(-1) === 'clap', `preview plays the selected sound (${cueSounds.previews.join(',')})`);
    const assess = app.prefs.pauseForAssessment;
    await app.savePrefs({ ...app.prefs, pauseForAssessment: false });
    app.player.setPauseForAssessment(false);
    try {
      await go('#/revision');
      (await waitFor(() => $<HTMLButtonElement>('[data-key="start-revision"]'), 'start revision')).click();
      await waitFor(() => $('[data-key="start-session"]'), 'preview');
      setInput(await waitFor(() => $<HTMLInputElement>('input[data-key="cfg-before"]'), 'ayat before'), '1');
      setInput(await waitFor(() => $<HTMLInputElement>('input[data-key="cfg-ayah"]'), 'repeat input'), '2');
      await sleep(60);
      audio.loads.length = 0;
      $<HTMLButtonElement>('[data-key="start-session"]')?.click();
      await waitFor(() => app.player.state.status === 'cue', 'cue phase');
      await waitFor(() => (document.querySelector('main')?.textContent ?? '').includes('Next mistake…'), 'cue status shown');
      await waitFor(() => app.player.state.status === 'finished', 'finished', 15000);
      const st = app.player.state.steps;
      const expected = st.flatMap((x) => [...x.cuesBefore.map((k) => (k === 'group' ? 'cue://page' : 'cue://clap')), 'ayah']);
      const heard = audio.loads.map((u) => (u.startsWith('cue://') ? u : 'ayah'));
      check(JSON.stringify(heard) === JSON.stringify(expected), `heard ${heard.join(',')} expected ${expected.join(',')}`);
      check(heard[0] === 'cue://page' && heard[2] === 'cue://clap', 'page turn → preceding ayah → clap → marked ayah');
      check(heard.filter((u) => u === 'cue://page').length >= 2, 'a cue before every new mistake');
      check(st.every((x) => x.cuesBefore.includes('mistake') === (x.role === 'mistake' && x.repetition === 1)), 'no cue on repetitions');
    } finally {
      app.player.stop();
      if (app.active) await app.endSession(false);
      await app.savePrefs({ ...app.prefs, pauseForAssessment: assess, cueGroupSound: 'none', cueMistakeSound: 'none' });
      app.player.setPauseForAssessment(assess);
    }
  });

  await step('Wird planner: create a plan in the editor, tick units, overdue carries over, other views', async () => {
    await go('#/wird?tab=plans&edit=new');
    const name = await waitFor(() => $<HTMLInputElement>('[data-key="wird-name"]'), 'plan editor');
    name.value = 'Madinah Revision';
    name.dispatchEvent(new Event('input', { bubbles: true }));
    const nums = $$<HTMLInputElement>('.wird-editor fieldset input[type="number"]');
    for (const [el, v] of [[nums[0], '13'], [nums[1], '30']] as const) {
      if (!el) throw new Error('range inputs missing');
      el.value = v;
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }
    // Every day a revision day, so the journey works on any weekday.
    for (const sel of $$<HTMLSelectElement>('.day-kinds select')) setInput(sel, 'rev');
    check($$('.week-preview tbody tr').length === 7, 'weekly preview shows 7 days');
    $<HTMLButtonElement>('[data-key="wird-save"]')?.click();
    const card = await waitFor(() => byText('.wird-card h3', 'Madinah Revision')?.closest<HTMLElement>('.wird-card'), 'Madinah card on Today');
    check($$('.unit-chip', card).length === 3, `Hizb 13–30 over 7 days starts with 3 units (got ${$$('.unit-chip', card).length})`);
    // A second, independent plan that started three days ago and was never done → overdue.
    const start = new Date();
    start.setDate(start.getDate() - 3);
    const key = `${start.getFullYear()}-${String(start.getMonth() + 1).padStart(2, '0')}-${String(start.getDate()).padStart(2, '0')}`;
    await app.s.wird.createPlan({ name: 'Morocco Revision', color: 1, startDate: key, config: { unit: 'hizb', from: 1, to: 10, revisionDays: [0, 1, 2, 3, 4, 5, 6], fullDays: [], weekStart: 6, cycle: 'daily', distribution: 'auto', manual: [], allowGaps: false, dailyAmount: 2, targetDate: null, carry: 'strict', fullDayOverdue: 'full_plus_overdue' } });
    await app.refresh();
    const morocco = await waitFor(() => byText('.wird-card h3', 'Morocco Revision')?.closest<HTMLElement>('.wird-card'), 'Morocco card');
    check($$('.wird-sec.overdue', morocco).length === 3, 'three missed days shown as overdue, by day');
    check($$('.wird-sec.overdue .unit-chip', morocco).length === 6, 'six overdue units');
    // Tick one Madinah unit: Morocco is untouched.
    ($('.unit-chip', card) as HTMLButtonElement).click();
    await waitFor(() => byText('.wird-card h3', 'Madinah Revision')?.closest('.wird-card')?.querySelector('.unit-chip[aria-pressed="true"]'), 'unit ticked');
    check(!$('.wird-card[data-plan] .unit-chip[aria-pressed="true"]', byText('.wird-card h3', 'Morocco Revision')?.closest('.wird-card') as ParentNode), 'other plan unaffected');
    // Mark all of Morocco done → completed; quality is optional (toast offers it).
    ($('[data-key^="wird-all-"]', byText('.wird-card h3', 'Morocco Revision')?.closest('.wird-card') as ParentNode) as HTMLButtonElement).click();
    await waitFor(() => byText('.wird-card h3', 'Morocco Revision')?.closest('.wird-card')?.classList.contains('done'), 'Morocco completed');
    check(!!$('[data-key="wird-rate"]'), 'rating offered, not required');
    await go('#/wird?tab=week');
    check($$('.week-day').length === 7 && $$('.week-entry').length >= 8, 'week view shows both plans');
    await go('#/wird?tab=stats');
    check($$('.wird-stats .metric').length === 7, 'statistics metrics');
    await go('#/wird?tab=history');
    check($$('.history-row').length >= 4, 'history lists completed units');
    await go('#/dashboard');
    check($$('.wird-card').length === 2, "dashboard shows today's wird for both plans");
  });

  await step('Every button and link has an accessible name on each page', async () => {
    for (const r of ['#/dashboard', '#/wird', '#/wird?tab=week', '#/wird?tab=plans', '#/wird?tab=stats', '#/wird?tab=history', '#/quran?hizb=5', '#/revision', '#/mistakes', '#/test', '#/progress', '#/settings']) {
      await go(r);
      const unnamed = $$('main button, main a, .rail a').filter((el) => !(el.textContent?.trim() || el.getAttribute('aria-label')));
      check(unnamed.length === 0, `${r}: ${unnamed.length} unnamed controls`);
    }
  });

  // ------------------------------------------------------------ Arabic / English
  const refsIn = (sel: string) => $$(sel).map((el) => /(\d+):(\d+)/.exec(el.textContent ?? '')?.[0] ?? '?');
  const quranWords = () => $$('.quran .w').map((w) => w.textContent).join('|');

  await step('Switching to Arabic keeps the route, marks and Quran text; labels and direction change', async () => {
    await go('#/quran?hizb=5');
    await waitFor(() => $('.division-panel'), 'reader');
    const wordsBefore = quranWords();
    const countBefore = (await store.mistakes.getAll()).length;
    const hashBefore = location.hash;
    ($<HTMLButtonElement>('.rail [data-key="lang-ar"]') as HTMLButtonElement).click();
    await waitFor(() => document.documentElement.lang === 'ar', 'html lang=ar');
    check(document.documentElement.dir === 'rtl', 'dir=rtl');
    check(location.hash === hashBefore, 'route unchanged');
    check($('.division-panel h2')?.textContent === 'الحزب 5', `panel title ${$('.division-panel h2')?.textContent}`);
    check(($('.division-panel')?.textContent ?? '').includes('البقرة 2:253'), 'start reference localized');
    check($('.rail a[data-route="quran"]')?.textContent?.trim() === 'المصحف', 'navigation localized');
    check(quranWords() === wordsBefore, 'Quran words identical in both languages');
    check($('.quran')?.getAttribute('dir') === 'rtl' && $('.quran')?.getAttribute('lang') === 'ar', 'Quran text stays rtl/ar');
    check($('button.w.marked[data-a="262"][data-p="2"]'), 'existing word mark still shown');
    check((await store.mistakes.getAll()).length === countBefore, 'no mistakes changed');
    check(($<HTMLButtonElement>('.rail [data-key="lang-ar"]') as HTMLButtonElement).getAttribute('aria-pressed') === 'true', 'switch shows Arabic as selected');
    const toast = getComputedStyle($('.toast-region') as HTMLElement);
    check(toast.left === '16px', `toasts sit on the inline end in RTL (left=${toast.left})`);
  });

  await step('Arabic: marks a whole ayah (2:258) with localized dialog', async () => {
    const before = (await store.mistakes.getAll()).length;
    (await waitFor(() => $<HTMLButtonElement>('button.ayah-end[data-end="265"]'), '2:258 end marker')).click();
    const d1 = await waitFor(dialog, 'ayah dialog');
    check(d1.querySelector('h2')?.textContent === 'البقرة 2:258', `dialog title ${d1.querySelector('h2')?.textContent}`);
    ($<HTMLButtonElement>('[data-key="markayah-265"]', d1) as HTMLButtonElement).click();
    const d2 = await waitFor(() => (dialog()?.querySelector('h2')?.textContent === 'تسجيل خطأ' ? dialog() : null), 'Arabic mark dialog');
    ($<HTMLButtonElement>('.dialog-actions button.primary', d2 as ParentNode) as HTMLButtonElement).click();
    await waitFor(() => $('button.ayah-end.has-mistake[data-end="265"]'), 'ayah marked');
    check((await store.mistakes.getAll()).length === before + 1, 'saved one new mistake');
  });

  await step('Playlist order is identical in Arabic and English', async () => {
    await go('#/revision');
    (await waitFor(() => $<HTMLButtonElement>('[data-key="start-revision"]'), 'start')).click();
    await waitFor(() => $('[data-key="start-session"]'), 'preview');
    const ar = refsIn('table tbody tr td:nth-child(2)');
    check($('main h1')?.textContent === 'الحزب 5', `Arabic title (${$('main h1')?.textContent})`);
    ($<HTMLButtonElement>('.rail [data-key="lang-en"]') as HTMLButtonElement).click();
    await waitFor(() => document.documentElement.lang === 'en', 'english');
    const en = refsIn('table tbody tr td:nth-child(2)');
    check(ar.length > 0 && ar.join(',') === en.join(','), `ar ${ar.join(',')} vs en ${en.join(',')}`);
    check($('main h1')?.textContent === 'Hizb 5', `title follows language (${$('main h1')?.textContent})`);
  });

  await step('Switching language during playback keeps the session and position', async () => {
    $<HTMLButtonElement>('[data-key="start-session"]')?.click();
    await waitFor(() => app.player.state.status === 'awaiting_assessment', 'first assessment pause', 6000);
    const before = { id: app.active?.id, index: app.player.state.index, done: app.player.state.completedSteps, steps: app.player.state.steps.length, status: app.player.state.status };
    ($<HTMLButtonElement>('.rail [data-key="lang-ar"]') as HTMLButtonElement).click();
    await waitFor(() => document.documentElement.lang === 'ar', 'arabic');
    const after = { id: app.active?.id, index: app.player.state.index, done: app.player.state.completedSteps, steps: app.player.state.steps.length, status: app.player.state.status };
    check(JSON.stringify(before) === JSON.stringify(after), `before ${JSON.stringify(before)} after ${JSON.stringify(after)}`);
    check(($('.now-playing .ref-big')?.textContent ?? '').startsWith('البقرة'), 'current ayah label localized');
    check($('[data-key="c-play"]')?.getAttribute('aria-label') === 'تشغيل', 'player control labels localized');
    $<HTMLButtonElement>('[data-key="o-correct_difficult"]')?.click();
    await waitFor(() => app.player.state.completedSteps > before.done || app.player.state.index > before.index, 'playback continues after answering', 6000);
    app.player.stop();
    await app.endSession(false);
  });

  await step('Arabic: every button and link has an accessible name on each page', async () => {
    for (const r of ['#/dashboard', '#/quran?hizb=5', '#/revision', '#/mistakes', '#/test', '#/progress', '#/settings']) {
      await go(r);
      const unnamed = $$('main button, main a, .rail a').filter((el) => !(el.textContent?.trim() || el.getAttribute('aria-label')));
      check(unnamed.length === 0, `${r}: ${unnamed.length} unnamed controls`);
    }
  });

  await step('The chosen language is saved and restored after a restart', async () => {
    check((await store.settings.get<{ language: string }>('preferences'))?.language === 'ar', 'saved as ar');
    if (store.kind === 'indexeddb') {
      const fresh = await createIdbStore(dbName);
      app = await makeApp(fresh, audio, root);
      store = fresh;
      check(app.prefs.language === 'ar' && document.documentElement.lang === 'ar', 'restored as ar');
    }
    await app.savePrefs({ ...app.prefs, language: 'en' });
    check(document.documentElement.lang === 'en' && document.documentElement.dir === 'ltr', 'back to English');
  });

  // ------------------------------------------------------------ accounts (simulated Supabase)
  const cloud = new FakeSupabase();
  const CLOUD = { url: 'https://harness.supabase.co', anonKey: 'anon-key' };
  const authClient = new AuthClient(CLOUD, cloud.fetch);
  let session: AuthSession | null = null;
  const fill = (sel: string, value: string) => {
    const el = $<HTMLInputElement>(sel) as HTMLInputElement;
    el.value = value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
  };
  const submitAuth = () => ($<HTMLButtonElement>('[data-key="auth-submit"]') as HTMLButtonElement).click();
  const alertText = () => $('.auth-card [role="alert"]')?.textContent ?? '';

  await step('Sign-in screen: validation, sign-up, wrong password, sign-in (English)', async () => {
    const pending = showAuthScreen(root, { client: authClient, redirectTo: location.href, onLanguage: () => {} });
    await waitFor(() => $('#auth-email'), 'sign-in form');
    fill('#auth-email', 'not-an-email');
    fill('#auth-password', 'secret-123');
    submitAuth();
    check(alertText().includes('valid email'), `email validation (${alertText()})`);
    $<HTMLButtonElement>('[data-key="auth-to-signup"]')?.click();
    await waitFor(() => $('#auth-password2'), 'sign-up form');
    fill('#auth-email', 'reader@example.com');
    fill('#auth-password', 'secret-123');
    fill('#auth-password2', 'secret-124');
    submitAuth();
    check(alertText().includes('do not match'), `match validation (${alertText()})`);
    fill('#auth-password2', 'secret-123');
    submitAuth();
    session = await pending;
    if (!session) throw new Error('no session');
    check(session.user.email === 'reader@example.com', 'signed up and signed in');

    const again = showAuthScreen(root, { client: authClient, redirectTo: location.href, onLanguage: () => {} });
    await waitFor(() => $('#auth-email'), 'sign-in form');
    fill('#auth-email', 'reader@example.com');
    fill('#auth-password', 'wrong-pass');
    submitAuth();
    await waitFor(() => alertText().includes('not correct'), 'wrong password message');
    fill('#auth-password', 'secret-123');
    submitAuth();
    const s2 = await again;
    if (!s2) throw new Error('no session');
    check(s2.user.id === session.user.id, 'signed in with the same account');
  });

  await step('Signed in: marks sync to the account and appear on a second device', async () => {
    if (!session) throw new Error('no session');
    const s = session;
    const mgr = new SessionManager({ client: authClient, session: s, onChange: () => {}, onExpired: () => {} });
    const engine = new SyncEngine({ base: createMemoryStore(), remote: new SupabaseRecords(CLOUD, cloud.fetch, mgr), debounceMs: 50 });
    await engine.init();
    const account: AccountController = { email: s.user.email, sync: engine, accessToken: () => mgr.accessToken(), sessionEnded: false, onSessionEnded: () => {}, signOut: async () => {}, signInAgain: () => {}, deleteAccount: () => engine.deleteAccount(), changePassword: async () => {} };
    const services = createServices({ store: engine.store, clock: systemClock, ids: randomIds, fetcher: async () => ({ ok: false, status: 404, json: async () => ({}) }) });
    app = new App({ services, audioBackend: audio, audioCache: new AudioCache(engine.store.audio), isOnline: () => true, fixture: { text: syntheticText(), divisions: syntheticDivisions({ withPages: true }) }, enableReminders: false, account });
    await app.start(root);
    await app.savePrefs({ ...app.prefs, language: 'en' });
    check(($('.account-mini .acct-email')?.textContent ?? '') === 'reader@example.com', 'email shown in the sidebar');
    await go('#/quran?hizb=5');
    (await waitFor(() => $<HTMLButtonElement>('button.ayah-end[data-end="262"]'), '2:255 end marker')).click();
    ($<HTMLButtonElement>('[data-key="markayah-262"]', await waitFor(dialog, 'ayah dialog')) as HTMLButtonElement).click();
    const d = await waitFor(() => (dialog() && byText('button', 'Mark mistake', dialog() as ParentNode) ? dialog() : null), 'mark dialog');
    byText('button', 'Mark mistake', d as ParentNode)?.click();
    await waitFor(() => [...cloud.rows.values()].some((r) => r.tbl === 'mistakes' && (r.data as { globalIndex?: number } | null)?.globalIndex === 262), 'mistake uploaded (debounced)', 6000);
    await waitFor(() => engine.status.state === 'synced' && engine.pendingCount() === 0, 'synced status');
    await go('#/settings?section=account');
    await waitFor(() => /Synced/.test($('#settings-account .sync-status')?.textContent ?? ''), 'account section shows sync status');

    const laptop = new SyncEngine({ base: createMemoryStore(), remote: new SupabaseRecords(CLOUD, cloud.fetch, mgr) });
    await laptop.init();
    await laptop.syncNow({ full: true });
    const ms = await laptop.store.mistakes.getAll();
    check(ms.length === 1 && ms[0]?.globalIndex === 262, `second device restored ${ms.length} mistake(s)`);
    check(![...cloud.rows.values()].some((r) => r.tbl === 'settings' && r.id === 'lastReminderDate'), 'device-only settings are not uploaded');
  });

  // Arabic showcases also use the light theme, so both themes can be reviewed visually.
  if (showcase && showcaseLang === 'ar') await app.savePrefs({ ...app.prefs, language: 'ar', theme: 'light' });
  if (showcase.startsWith('#/wird') || showcase === '#/dashboard') await seedWird(app);
  if (showcase === 'login-screen') {
    replaceAuthScreen();
  } else if (showcase === 'live-session') {
    await go('#/revision');
    $<HTMLButtonElement>('[data-key="start-revision"]')?.click();
    await waitFor(() => $('[data-key="start-session"]'), 'preview');
    $<HTMLButtonElement>('[data-key="start-session"]')?.click();
    await waitFor(() => app.player.state.status === 'awaiting_assessment', 'assessment', 6000).catch(() => null);
    window.scrollTo(0, 0);
  } else if (showcase === 'live-test') {
    await go('#/test');
    setInput(await waitFor(() => $<HTMLSelectElement>('#test-kind'), 'kind'), 'hizb');
    setInput(await waitFor(() => $<HTMLInputElement>('#test-num'), 'number'), '5');
    await sleep(50);
    $<HTMLButtonElement>('[data-key="test-start"]')?.click();
    await waitFor(() => $('.test-target'), 'card');
    for (let i = 0; i < 5 && !/2:257/.test($('.test-target')?.textContent ?? ''); i++) {
      $<HTMLButtonElement>('[data-key="test-skip"]')?.click();
      await sleep(80);
    }
    $<HTMLButtonElement>('[data-key="test-reveal"]')?.click();
    await sleep(30);
    window.scrollTo(0, 0);
  } else if (showcase === 'live-write') {
    await go('#/test');
    setInput(await waitFor(() => $<HTMLSelectElement>('#test-kind'), 'kind'), 'hizb');
    setInput(await waitFor(() => $<HTMLInputElement>('#test-num'), 'number'), '5');
    await sleep(50);
    $<HTMLButtonElement>('[data-key="write-start"]')?.click();
    await waitFor(() => $('.write-target canvas'), 'writing card');
    const w = app.write;
    const c = $<HTMLCanvasElement>('.write-target canvas');
    if (w && c) {
      // A sample of handwriting-like ink over the first half of the ayah.
      const { width, height } = c.getBoundingClientRect();
      for (let k = 0; k < 4; k++) {
        const pts: number[] = [];
        const x0 = width * (0.92 - k * 0.11);
        for (let i = 0; i <= 24; i++) pts.push(x0 - i * 3, height * 0.42 + Math.sin(i / 2.4 + k) * 9, 3.6);
        w.ink.push({ pts });
      }
      app.render(true);
    }
    window.scrollTo(0, 0);
  } else if (showcase === 'hafeez-mode') {
    await go('#/quran?hizb=5');
    (await waitFor(() => $<HTMLButtonElement>('[data-key="autoscroll-start"]'), 'auto-scroll button')).click();
    app.autoScroll?.pause();
    app.autoScroll?.setSpeed(15);
    window.scrollTo(0, 0);
    await sleep(50);
    app.autoScroll?.setHafeez('hint', false);
  } else if (showcase === 'auto-scroll-live') {
    // Manual smoothness check: surah 2 (longest) gliding at speed 15, with a frame-gap readout.
    await go('#/quran?surah=2');
    (await waitFor(() => $<HTMLButtonElement>('[data-key="autoscroll-start"]'), 'auto-scroll button')).click();
    app.autoScroll?.setSpeed(15);
    const gaps: number[] = [];
    let last = 0;
    const meter = (ts: number) => {
      if (last) gaps.push(ts - last);
      last = ts;
      if (gaps.length < 600) requestAnimationFrame(meter);
      else {
        const msg = `Frame check over ${gaps.length} frames while gliding: max gap ${Math.max(...gaps).toFixed(1)} ms, gaps over 25 ms: ${gaps.filter((g) => g > 25).length}`;
        document.title = msg;
        const r = document.getElementById('harness-report');
        if (r) {
          r.textContent = msg;
          r.style.cssText += ';position:fixed;top:0;inset-inline:0;z-index:99';
        }
      }
    };
    requestAnimationFrame(meter);
  } else if (showcase === 'quran-browser') {
    await go('#/quran?hizb=5');
    await app.setReadingPosition({ surah: 7, ayah: 23 });
    await app.setReadingPosition({ surah: 5, ayah: 14 });
    await app.setReadingPosition({ surah: 2, ayah: 253 });
    (await waitFor(() => $<HTMLButtonElement>('[data-key="qb-toggle"]'), 'browser arrow')).click();
    ($('[data-key="qb-tab-juz"]') as HTMLButtonElement | null)?.click();
    ($('[data-key="qb-exp-juz-1"]') as HTMLButtonElement | null)?.click();
    window.scrollTo(0, 0);
  } else if (showcase === 'auto-scroll') {
    await go('#/quran?hizb=5');
    (await waitFor(() => $<HTMLButtonElement>('[data-key="autoscroll-start"]'), 'auto-scroll button')).click();
    app.autoScroll?.pause();
    app.autoScroll?.setSpeed(15);
    window.scrollTo(0, 0);
  } else if (showcase === 'recite-voice') {
    // Screens only (no model in the harness): a session state is injected after the start fails for want of a key.
    await go('#/quran?hizb=5');
    window.scrollTo(0, 0);
    AutoScrollSession.startVoice(app, { label: 'Hizb 5', next: null, prev: null });
    const l = ensureLive(app);
    if (l) {
      await waitFor(() => !l.preparing || null, 'start settles', 4000).catch(() => undefined);
      document.querySelector('.toast-region')?.replaceChildren();
      const from = l.corpus.ayahStart(256);
      const status = new Map<number, WordStatus>();
      for (let k = from; k < from + 14; k++) status.set(k, k === from + 6 ? 'incorrect' : k === from + 10 ? 'skipped' : k === from + 13 ? 'forgotten' : 'correct');
      l.state = { status: 'listening', error: null, silent: false, paused: false, autoPaused: false, heard: '', progress: null,
        tracker: { mode: 'focused', cursor: from + 13, location: null, status, findings: [], heardCorrect: new Set(), recitedWords: 13, selfCorrections: 0 } };
      l.preparing = false;
      for (const fn of l.listeners) fn();
    }
  } else if (showcase) await go(showcase);
  else await go('#/dashboard');
  report(storeKind);
}

/** Showcase data for the Wird planner: two plans with nine days of mixed history. */
async function seedWird(app: App) {
  const d = new Date();
  d.setDate(d.getDate() - 9);
  const start = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const base = { weekStart: 6 as const, distribution: 'auto' as const, manual: [], allowGaps: false, targetDate: null, startOffset: 0 };
  await app.s.wird.createPlan({ name: app.prefs.language === 'ar' ? 'مراجعة المدينة' : 'Madinah Revision', color: 0, startDate: start, config: { ...base, unit: 'hizb', from: 13, to: 30, revisionDays: [0, 1, 2, 3, 4], fullDays: [5], cycle: 'weekly', dailyAmount: 1, carry: 'strict', fullDayOverdue: 'full_plus_overdue' } });
  await app.s.wird.createPlan({ name: app.prefs.language === 'ar' ? 'مراجعة المغرب' : 'Morocco Revision', color: 2, startDate: start, config: { ...base, unit: 'hizb', from: 1, to: 10, revisionDays: [0, 1, 2, 3, 4], fullDays: [6], cycle: 'weekly', dailyAmount: 1, carry: 'priority', fullDayOverdue: 'full_plus_overdue' } });
  await app.s.wird.refresh();
  const today = app.today();
  const qualities = ['excellent', 'good', 'good', 'needs_practice', 'weak'] as const;
  const tasks = (await app.s.store.wirdTasks.getAll()).filter((t) => t.date < today);
  let i = 0;
  // Most days done, one day of each plan left open (it carries over to today).
  const updated = tasks.map((t, k) => (k % 4 === 2 ? t : { ...t, units: t.units.map((u) => ({ ...u, doneAt: `${t.date}T19:00:00.000Z`, doneOn: t.date, quality: qualities[i++ % qualities.length] ?? null })) }));
  await app.s.store.wirdTasks.putMany(updated);
  await app.refresh();
}

/** Showcase: the sign-in screen (not resolved; nothing is submitted). */
function replaceAuthScreen() {
  const root = document.getElementById('app') as HTMLElement;
  void showAuthScreen(root, { client: new AuthClient({ url: 'https://harness.supabase.co', anonKey: 'anon-key' }, new FakeSupabase().fetch), redirectTo: location.href, onLanguage: () => {} });
}

function report(storeKind: string) {
  const passed = results.filter((r) => r.ok).length;
  const el = document.getElementById('harness-report') as HTMLElement;
  el.dir = 'ltr';
  el.lang = 'en';
  document.title = `HARNESS ${passed === results.length ? 'PASS' : 'FAIL'} ${passed}/${results.length}`;
  document.querySelector('.toast-region')?.replaceChildren();
  el.setAttribute('style', `font: 14px/1.5 system-ui; color: #1c2420; padding: 0.75rem 1rem; background: ${passed === results.length ? '#e1efe7' : '#fbe7e4'}; border-bottom: 2px solid ${passed === results.length ? '#2d6a4f' : '#b42318'}`);
  if (showcase) {
    el.textContent = `Browser harness: ${passed}/${results.length} journeys passed (storage: ${storeKind}). Synthetic placeholder text, not Quran text.`;
    return;
  }
  el.replaceChildren(
    Object.assign(document.createElement('strong'), { textContent: `Browser harness: ${passed}/${results.length} passed (storage: ${storeKind}). Text shown is a synthetic placeholder, not Quran text.` }),
    // Failures first, so they are visible without scrolling.
    ...[...results.filter((r) => !r.ok), ...results.filter((r) => r.ok)].map((r) => Object.assign(document.createElement('div'), { textContent: `${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.detail ? `: ${r.detail}` : ''}` })),
  );
}

run().catch((e: unknown) => {
  results.push({ name: 'Harness crashed', ok: false, detail: e instanceof Error ? `${e.message}\n${e.stack}` : String(e) });
  report('unknown');
});
