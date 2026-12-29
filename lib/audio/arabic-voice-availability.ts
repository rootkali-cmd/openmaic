/**
 * Arabic browser-voice availability for playback narration.
 *
 * Browsers load `speechSynthesis.getVoices()` asynchronously (notably
 * Chrome): an empty list right after page load does not mean the device has
 * no voices. Detection therefore waits for `voiceschanged` (bounded) before
 * concluding anything, mirrors the engine's own 2s settle window, and
 * distinguishes three outcomes so the player can react appropriately:
 *
 * - `'arabic'` — an Arabic voice is installed (or the user explicitly
 *   selected a voice that exists): speak as today, no alert.
 * - `'none'` — voices loaded successfully but none is Arabic: the browser
 *   would read Arabic text with a non-Arabic default voice. The player
 *   holds narration before the first line until the student chooses text
 *   mode, so no opening lines are lost to mispronunciation or skips.
 * - `'unknown'` — no voice list at all after the settle window (some
 *   platforms, e.g. iOS Safari, only populate it lazily): never block on
 *   this; the player proceeds and shows a small opt-in hint instead.
 */

export type ArabicVoiceAvailability = 'arabic' | 'none' | 'unknown';

export interface SpeechVoiceLike {
  lang?: string;
  voiceURI?: string;
  name?: string;
}

export interface SpeechSynthLike {
  getVoices(): SpeechVoiceLike[];
  addEventListener?: (type: string, listener: () => void) => void;
  removeEventListener?: (type: string, listener: () => void) => void;
}

export interface DetectArabicVoiceOptions {
  /** Injectable synthesis backend for tests; defaults to the global one. */
  synth?: SpeechSynthLike | null;
  /** The user's configured voice (URI or name); a found selection needs no alert. */
  selectedVoice?: string | null;
  /** How long to wait for `voiceschanged` when the list starts empty. */
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 2000;

function defaultSynth(): SpeechSynthLike | null {
  if (typeof window === 'undefined') return null;
  const synth = (window as { speechSynthesis?: SpeechSynthLike }).speechSynthesis;
  return synth ?? null;
}

function isArabicLang(lang: string | undefined): boolean {
  return !!lang && lang.toLowerCase().startsWith('ar');
}

/**
 * Whether a chunk of text is predominantly Arabic, so the availability
 * check only gates Arabic narration (an English lesson on a device without
 * Arabic voices must never alert).
 */
export function isArabicText(text: string): boolean {
  if (!text.trim()) return false;
  const arabicCount = (text.match(/[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF]/g) || []).length;
  if (arabicCount < 8) return false;
  const nonSpace = text.replace(/\s/g, '').length;
  return nonSpace > 0 && arabicCount / nonSpace >= 0.25;
}

/** True when the settled voice list can speak Arabic (or a chosen voice exists). */
export function hasUsableArabicVoice(
  voices: SpeechVoiceLike[],
  selectedVoice?: string | null,
): boolean {
  if (selectedVoice && selectedVoice !== 'default') {
    const selected = voices.find((v) => v.voiceURI === selectedVoice || v.name === selectedVoice);
    if (selected) return true;
  }
  return voices.some((v) => isArabicLang(v.lang));
}

function waitForVoicesChanged(synth: SpeechSynthLike, timeoutMs: number): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      synth.removeEventListener?.('voiceschanged', finish);
      resolve();
    };
    synth.addEventListener?.('voiceschanged', finish);
    setTimeout(finish, timeoutMs);
  });
}

/**
 * Settle the browser voice list, then classify Arabic availability.
 * An initially empty list waits for `voiceschanged` up to `timeoutMs`
 * (default 2s, matching the playback engine) so slow-loading voices —
 * Chrome's Google voices included — never produce a false `'none'`.
 */
export async function detectArabicVoiceAvailability(
  options: DetectArabicVoiceOptions = {},
): Promise<ArabicVoiceAvailability> {
  const synth = options.synth === undefined ? defaultSynth() : options.synth;
  if (!synth) return 'unknown';

  let voices = synth.getVoices() ?? [];
  if (voices.length === 0) {
    await waitForVoicesChanged(synth, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    voices = synth.getVoices() ?? [];
  }
  if (voices.length === 0) return 'unknown';
  return hasUsableArabicVoice(voices, options.selectedVoice) ? 'arabic' : 'none';
}
