import { z } from 'zod';
import { DEFAULT_RECITER_ID } from '../audio/reciters.ts';
import { MISTAKE_CATEGORIES, type RepeatConfig } from '../model.ts';
import { REPEAT_LIMITS } from '../playlist/sequence.ts';

const int = (min: number, max: number) => z.number().int().min(min).max(max);

/**
 * Orientation cue sounds for mistakes playback. None is musical: 'istiadha' is the reciter's
 * recorded Isti'adha (falls back to 'knock' when unavailable); the others are synthesized noise
 * shapes (wood knock, paper page turn, air whoosh, hand clap, dry tick).
 */
export const CUE_SOUNDS = ['istiadha', 'knock', 'page', 'whoosh', 'clap', 'tick', 'none'] as const;
export type CueSound = (typeof CUE_SOUNDS)[number];
/** Sounds offered before the marked ayah (the Isti'adha belongs to the start of a group). */
export const MISTAKE_CUE_SOUNDS: readonly CueSound[] = CUE_SOUNDS.filter((s) => s !== 'istiadha');

export const RepeatConfigSchema = z.object({
  ayahRepeat: int(1, REPEAT_LIMITS.maxRepeat),
  groupRepeat: int(1, REPEAT_LIMITS.maxRepeat),
  playlistRepeat: int(1, REPEAT_LIMITS.maxRepeat),
  repeatContext: z.boolean(),
  pauseBetweenRepetitionsMs: z.number().min(0).max(REPEAT_LIMITS.maxPauseMs),
  pauseBetweenAyatMs: z.number().min(0).max(REPEAT_LIMITS.maxPauseMs),
  playbackRate: z.number().min(REPEAT_LIMITS.minRate).max(REPEAT_LIMITS.maxRate),
});

export const CustomReciterSchema = z.object({
  id: z.string().regex(/^custom-[a-z0-9-]+$/),
  name: z.string().min(1).max(80),
  nameArabic: z.string().max(80),
  style: z.enum(['murattal', 'mujawwad']),
  host: z.literal('custom'),
  urlTemplate: z.string().min(8).max(500),
  verification: z.literal('user'),
  attribution: z.string().max(400),
});

const dateKey = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

/**
 * The active week or month revision plan: only its dates. What to revise on each day lives in the
 * daily revision plans for those dates; a date in the period without one is a rest day.
 */
export const PeriodPlanSchema = z.object({
  period: z.enum(['week', 'month']),
  start: dateKey,
  end: dateKey,
}).refine((p) => p.start <= p.end, 'plan ends before it starts');

export const PreferencesSchema = z.object({
  version: z.literal(1),
  reciterId: z.string(),
  customReciters: z.array(CustomReciterSchema),
  repeat: RepeatConfigSchema,
  /** Plays per ayah when listening to a complete portion. */
  portionAyahRepeat: int(1, REPEAT_LIMITS.maxRepeat),
  contextBefore: int(0, 5),
  contextAfter: int(0, 5),
  contextAcrossSurahs: z.boolean(),
  wordPractice: z.enum(['grouped', 'per_word']),
  categories: z.array(z.enum(MISTAKE_CATEGORIES)),
  pauseForAssessment: z.boolean(),
  /** Mistakes playback: sound before each new group (a new mistake with its preceding ayat). */
  cueGroupSound: z.enum(CUE_SOUNDS),
  /** Mistakes playback: sound right before the marked ayah itself. */
  cueMistakeSound: z.enum(CUE_SOUNDS).refine((v) => v !== 'istiadha'),
  theme: z.enum(['system', 'light', 'dark']),
  fontScale: z.number().min(0.8).max(2.5),
  /** Quran reader: 'flow' = continuous text, 'mushaf' = the 15-line Madinah mushaf pages. */
  quranLayout: z.enum(['flow', 'mushaf']),
  /** Mushaf pages, timed page turning: seconds per page. */
  pageTurnSec: z.number().int().min(10).max(600),
  /** Hafeez mode: brightness (percent, 0 to 7) of the hidden lower half. 0 = fully invisible. */
  hafeezGhost: z.number().int().min(0).max(7),
  reminder: z.object({ enabled: z.boolean(), time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/) }),
  /** Interface language. Arabic is the default; Quran text is never affected by it. */
  language: z.enum(['ar', 'en']),
  /** Week or month revision goal; null until the user sets one. */
  periodPlan: PeriodPlanSchema.nullable(),
  /** Reciting aloud: what the Recitation tracker checks (words only, or also letters and vowels). */
  recitationCheck: z.enum(['memorization', 'vowels']),
  /** How readily a suspected mistake is reported (see tracker SENSITIVITY). */
  recitationSensitivity: z.enum(['lenient', 'normal', 'strict']),
  /** Recognition chunks: 'fast' 160 ms (hadr) or 'accurate' 320 ms (the model's default). */
  recitationSpeed: z.enum(['fast', 'accurate']),
  /** Reciting: seconds stuck before the next word is shown and recorded as forgotten (0 = never). */
  recitationPromptSec: z.number().int().min(0).max(30),
  /** Reciting: seconds without recitation before listening pauses by itself (0 = never). */
  recitationAutoPauseSec: z.number().int().min(0).max(600),
});

export const RECITATION_PROMPT_CHOICES = [0, 2, 3, 4, 5, 7, 10] as const;
export const RECITATION_AUTOPAUSE_CHOICES = [0, 15, 30, 60, 120, 300] as const;

export type Preferences = z.infer<typeof PreferencesSchema>;

export const DEFAULT_REPEAT: RepeatConfig = {
  ayahRepeat: 1,
  groupRepeat: 1,
  playlistRepeat: 1,
  repeatContext: false,
  pauseBetweenRepetitionsMs: 0,
  pauseBetweenAyatMs: 0,
  playbackRate: 1,
};

export const DEFAULT_PREFERENCES: Preferences = {
  version: 1,
  reciterId: DEFAULT_RECITER_ID,
  customReciters: [],
  repeat: DEFAULT_REPEAT,
  portionAyahRepeat: 1,
  contextBefore: 0,
  contextAfter: 0,
  contextAcrossSurahs: false,
  wordPractice: 'grouped',
  categories: [],
  pauseForAssessment: true,
  cueGroupSound: 'istiadha',
  cueMistakeSound: 'knock',
  theme: 'system',
  fontScale: 1.2,
  quranLayout: 'flow',
  pageTurnSec: 60,
  hafeezGhost: 7,
  reminder: { enabled: false, time: '07:00' },
  language: 'ar',
  periodPlan: null,
  recitationCheck: 'memorization',
  recitationSensitivity: 'normal',
  recitationSpeed: 'fast',
  recitationPromptSec: 3,
  recitationAutoPauseSec: 30,
};

/** Merges stored (possibly older/partial) preferences onto defaults; invalid fields fall back. */
export function normalizePreferences(raw: unknown): Preferences {
  if (!raw || typeof raw !== 'object') return DEFAULT_PREFERENCES;
  const r = { ...(raw as Record<string, unknown>) };
  // 2026-11-05 builds stored on/off ticks; keep an explicit "off" as 'none'.
  if (r.cueGroupSound === undefined && r.cueGroupTick === false) r.cueGroupSound = 'none';
  if (r.cueMistakeSound === undefined && r.cueMistakeTick === false) r.cueMistakeSound = 'none';
  delete r.cueGroupTick;
  delete r.cueMistakeTick;
  const merged = {
    ...DEFAULT_PREFERENCES,
    ...r,
    version: 1,
    repeat: { ...DEFAULT_PREFERENCES.repeat, ...((r.repeat as object) ?? {}) },
    reminder: { ...DEFAULT_PREFERENCES.reminder, ...((r.reminder as object) ?? {}) },
  };
  const parsed = PreferencesSchema.safeParse(merged);
  if (parsed.success) return parsed.data;
  // Drop only the invalid top-level keys.
  const bad = new Set(parsed.error.issues.map((i) => String(i.path[0])));
  const repaired: Record<string, unknown> = { ...merged };
  for (const k of bad) repaired[k] = (DEFAULT_PREFERENCES as Record<string, unknown>)[k];
  const second = PreferencesSchema.safeParse(repaired);
  return second.success ? second.data : DEFAULT_PREFERENCES;
}
