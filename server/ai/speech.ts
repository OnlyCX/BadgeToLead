import { join, post } from './http.ts';
import type { ProviderConfig } from './types.ts';

/** Browsers record in different formats: iPhones as MP4, Chrome and Firefox as WebM or Ogg. */
export const AUDIO_TYPES: Record<string, string> = {
  'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a', 'audio/aac': 'aac', 'audio/webm': 'webm', 'audio/ogg': 'ogg', 'audio/mpeg': 'mp3', 'audio/wav': 'wav', 'audio/x-wav': 'wav',
};
export const audioType = (extension: string) => Object.entries(AUDIO_TYPES).find(([, ext]) => ext === extension)?.[0] ?? 'application/octet-stream';

export async function transcribe(config: ProviderConfig, audio: Buffer, type: string): Promise<string> {
  const bytes = new Uint8Array(audio);
  let text: unknown;
  if (config.id === 'deepgram') {
    // "multi" recognises German, English and other languages within one recording, but only Nova-3 has it.
    const query = new URLSearchParams({ model: config.model, smart_format: 'true', ...(config.model.startsWith('nova-3') ? { language: 'multi' } : { detect_language: 'true' }) });
    const answer = await post(`${join(config.baseUrl, '/listen')}?${query}`, { authorization: `Token ${config.key}`, 'content-type': type }, bytes, 60_000);
    text = answer.results?.channels?.[0]?.alternatives?.[0]?.transcript;
  } else {
    const form = new FormData();
    form.set('file', new Blob([bytes], { type }), `note.${AUDIO_TYPES[type] ?? 'bin'}`);
    form.set('model', config.model);
    form.set('response_format', 'json');
    const answer = await post(join(config.baseUrl, '/audio/transcriptions'), config.key ? { authorization: `Bearer ${config.key}` } : {}, form, 180_000);
    text = answer.text;
  }
  // Whisper writes markers such as [BLANK_AUDIO] or (Musik) when nobody speaks.
  return typeof text === 'string' ? text.replace(/\[[A-Z_ ]+\]|^\s*\([^)]*\)\s*$/g, '').replace(/\s+/g, ' ').trim().slice(0, 5000) : '';
}

/** One second of silence, for the connection test. */
export function silence(): Buffer {
  const samples = 16_000;
  const wav = Buffer.alloc(44 + samples * 2);
  wav.write('RIFF', 0); wav.writeUInt32LE(36 + samples * 2, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(samples, 24); wav.writeUInt32LE(samples * 2, 28);
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(samples * 2, 40);
  return wav;
}
