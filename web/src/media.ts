import { useEffect, useRef, useState } from 'react';
import { api, ApiError, getState, say } from './store.ts';
import { TEXTS } from './i18n.ts';

/** Makes the photo smaller on the phone: quicker uploads in a crowded hall and less storage while offline. */
export async function preparePhoto(file: File): Promise<Blob> {
  try {
    const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
    const scale = Math.min(1, 2000 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    canvas.getContext('2d')!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.88));
    canvas.width = canvas.height = 0;
    if (blob && blob.size > 0) return blob;
  } catch { /* handled below */ }
  // The server can still read these. Anything else would only fail after the upload, when the badge is gone.
  if (['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) return file;
  throw new ApiError('bad_photo');
}

const MAX_SECONDS = 180;
const FORMATS = ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus'];

export type Voice = { mode: 'idle' | 'on' | 'work' | 'later'; seconds: number; audio: Blob | null; toggle: () => void; take: () => Promise<Blob | null> };

/** Records with the phone's microphone and turns it into text, or keeps the recording for later. */
export function useVoice(onText: (text: string) => void): Voice {
  const [mode, setMode] = useState<Voice['mode']>('idle');
  const [seconds, setSeconds] = useState(0);
  const recorder = useRef<MediaRecorder | null>(null);
  const audio = useRef<Blob | null>(null);
  const request = useRef<AbortController | null>(null);
  const finished = useRef<Promise<void>>(Promise.resolve());
  const quiet = useRef(false);
  const text = useRef(onText);
  text.current = onText;
  const t = () => TEXTS[getState().lang];

  const stopMic = () => recorder.current?.stream.getTracks().forEach((track) => track.stop());

  useEffect(() => {
    quiet.current = false;
    return () => {
      quiet.current = true;
      if (recorder.current?.state === 'recording') recorder.current.stop();
      stopMic();
      request.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (mode !== 'on') return;
    const timer = setInterval(() => setSeconds((value) => value + 1), 1000);
    return () => clearInterval(timer);
  }, [mode]);

  useEffect(() => {
    if (mode === 'on' && seconds >= MAX_SECONDS) recorder.current?.stop();
  }, [mode, seconds]);

  async function convert(blob: Blob) {
    audio.current = blob;
    if (quiet.current) return;
    if (!getState().online) return setMode('later');
    setMode('work');
    const controller = (request.current = new AbortController());
    const limit = setTimeout(() => controller.abort(), 60_000);
    try {
      const form = new FormData();
      form.set('audio', blob, 'note');
      const answer = await api<{ text: string }>('POST', '/transcribe', form, controller.signal);
      if (controller.signal.aborted) return;
      audio.current = null;
      setMode('idle');
      if (answer.text) text.current(answer.text);
      else say(t().micEmpty);
    } catch {
      // The recording is not lost: it goes to the server together with the lead.
      if (!quiet.current) setMode('later');
    } finally {
      clearTimeout(limit);
    }
  }

  async function start() {
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
    } catch {
      return say(t().micDenied, true);
    }
    if (quiet.current) return stream.getTracks().forEach((track) => track.stop());
    const mimeType = FORMATS.find((format) => MediaRecorder.isTypeSupported(format));
    const active = new MediaRecorder(stream, { ...(mimeType && { mimeType }), audioBitsPerSecond: 48_000 });
    const chunks: Blob[] = [];
    active.ondataavailable = (event) => chunks.push(event.data);
    finished.current = new Promise((resolve) => {
      active.onstop = () => {
        stopMic();
        const blob = new Blob(chunks, { type: (active.mimeType || mimeType || 'audio/mp4').split(';')[0] });
        void convert(blob);
        resolve();
      };
    });
    recorder.current = active;
    setSeconds(0);
    active.start(1000);
    setMode('on');
  }

  return {
    mode, seconds, audio: audio.current,
    toggle: () => {
      if (mode === 'on') recorder.current?.stop();
      else if (mode !== 'work') void start();
    },
    /** For saving: ends whatever is running and hands over a recording that has no text yet. */
    take: async () => {
      quiet.current = true;
      if (recorder.current?.state === 'recording') recorder.current.stop();
      await finished.current;
      request.current?.abort();
      return audio.current;
    },
  };
}
