import { describe, it, expect } from 'vitest';

import {
  detectArabicVoiceAvailability,
  isArabicText,
  type SpeechSynthLike,
  type SpeechVoiceLike,
} from '@/lib/audio/arabic-voice-availability';

function makeSynth(
  initial: SpeechVoiceLike[],
  later?: { voices: SpeechVoiceLike[]; delayMs: number },
): SpeechSynthLike {
  let voices = initial;
  const listeners = new Set<() => void>();
  if (later) {
    setTimeout(() => {
      voices = later.voices;
      for (const listener of [...listeners]) listener();
    }, later.delayMs);
  }
  return {
    getVoices: () => voices,
    addEventListener: (_type, listener) => listeners.add(listener),
    removeEventListener: (_type, listener) => listeners.delete(listener),
  };
}

const EN = { lang: 'en-US', voiceURI: 'en', name: 'Google US English' };
const AR = { lang: 'ar-EG', voiceURI: 'ar', name: 'Microsoft Salma' };

describe('detectArabicVoiceAvailability', () => {
  it('reports arabic when an Arabic voice is installed', async () => {
    await expect(
      detectArabicVoiceAvailability({ synth: makeSynth([EN, AR]), timeoutMs: 50 }),
    ).resolves.toBe('arabic');
  });

  it('reports none when voices loaded but no Arabic voice exists', async () => {
    await expect(
      detectArabicVoiceAvailability({ synth: makeSynth([EN]), timeoutMs: 50 }),
    ).resolves.toBe('none');
  });

  it('waits for voiceschanged instead of falsely reporting none on a slow list', async () => {
    const synth = makeSynth([], { voices: [EN, AR], delayMs: 40 });
    await expect(detectArabicVoiceAvailability({ synth, timeoutMs: 1000 })).resolves.toBe(
      'arabic',
    );
  });

  it('reports unknown when the list stays empty after the settle window', async () => {
    await expect(
      detectArabicVoiceAvailability({ synth: makeSynth([]), timeoutMs: 60 }),
    ).resolves.toBe('unknown');
  });

  it('treats an explicitly selected existing voice as usable (no alert)', async () => {
    await expect(
      detectArabicVoiceAvailability({
        synth: makeSynth([EN, AR]),
        selectedVoice: 'en',
        timeoutMs: 50,
      }),
    ).resolves.toBe('arabic');
  });

  it('reports unknown when speechSynthesis is unavailable', async () => {
    await expect(detectArabicVoiceAvailability({ synth: null })).resolves.toBe('unknown');
  });
});

describe('isArabicText', () => {
  it('detects predominantly Arabic narration text', () => {
    expect(isArabicText('الخَلِيَّةُ هِيَ وَحْدَةُ بِنَاءِ الكَائِنَاتِ الحَيَّةِ')).toBe(true);
  });

  it('ignores English text', () => {
    expect(isArabicText('The cell is the basic unit of life.')).toBe(false);
  });

  it('ignores short mentions of Arabic words inside English text', () => {
    expect(isArabicText('We learned the word خلية today in class.')).toBe(false);
  });
});
