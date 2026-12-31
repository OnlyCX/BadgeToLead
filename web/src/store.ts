import { useSyncExternalStore } from 'react';
import { browserSupportsWebAuthn, startAuthentication, startRegistration, WebAuthnError } from '@simplewebauthn/browser';
import { errorText, TEXTS, type Lang } from './i18n.ts';

export type Fact = { value: string; source: 'website' | 'imprint' | 'search' | 'estimated' | 'manual'; url: string };
export type Status = 'new' | 'done' | 'meet';
export type Lead = {
  id: string; eventId: string; status: Status; first: string; last: string; company: string; position: string; email: string; phone: string; note: string; manual: string[]; fromNote: string[];
  state: 'queue' | 'reject' | 'read' | 'find' | 'ok' | 'err'; error: string; hasPhoto: boolean; unread: boolean; voice: '' | 'pending' | 'failed'; by: string; capturedAt: number; facts: Record<string, Fact>;
};
export type FairEvent = { id: string; name: string; from: string; to: string; archived: boolean };
export type Field = { key: string; label: string; builtin: boolean; enabled: boolean };
export type User = { id: string; name: string; email: string; role: 'user' | 'admin' };
type Synced = { rev: string; user: User; events: FairEvent[]; fields: Field[]; stt: boolean; leads: Lead[] };
export type Contact = Record<'first' | 'last' | 'company' | 'position' | 'email' | 'phone', string>;
/** Photos are kept as plain bytes, because some iPhone versions lose stored Blobs. */
export type Queued = { id: string; userId: string; eventId: string; note: string; capturedAt: number; photo?: ArrayBuffer; contact?: Contact; audio?: ArrayBuffer; audioType?: string; error?: string };

type State = { phase: 'loading' | 'login' | 'app'; data: Synced | null; queue: Queued[]; online: boolean; lang: Lang; toast: { text: string; bad: boolean } | null };

// ---- Small observable store ----

const savedLang = localStorage.getItem('lang');
let state: State = { phase: 'loading', data: null, queue: [], online: navigator.onLine, lang: savedLang === 'en' ? 'en' : 'de', toast: null };
const listeners = new Set<() => void>();
export const getState = () => state;
function set(patch: Partial<State>) {
  state = { ...state, ...patch };
  for (const listener of listeners) listener();
}
export const useStore = () => useSyncExternalStore((listener) => (listeners.add(listener), () => listeners.delete(listener)), getState);
export const useT = () => TEXTS[useStore().lang];

export function setLang(lang: Lang) {
  localStorage.setItem('lang', lang);
  document.documentElement.lang = lang;
  set({ lang });
}

let toastTimer = 0;
export function say(text: string, bad = false) {
  clearTimeout(toastTimer);
  set({ toast: { text, bad } });
  toastTimer = window.setTimeout(() => set({ toast: null }), bad ? 5000 : 2800);
}
export const clearToast = () => state.toast && set({ toast: null });
export const sayError = (error: unknown) => say(errorText(TEXTS[state.lang], error instanceof ApiError ? error.code : 'server'), true);

/** Runs an action and shows its error, if any. */
export async function attempt<T>(work: () => Promise<T>): Promise<T | undefined> {
  try {
    return await work();
  } catch (error) {
    sayError(error);
    return undefined;
  }
}

// ---- Server ----

export class ApiError extends Error {
  code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

export async function api<T = { ok: true }>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`/api${path}`, {
      method, signal: signal ?? AbortSignal.timeout(body instanceof FormData ? 120_000 : 60_000), credentials: 'same-origin',
      ...(body !== undefined && (body instanceof FormData ? { body } : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } })),
    });
  } catch {
    if (!signal?.aborted) set({ online: false });
    throw new ApiError('offline');
  }
  const data = await response.json().catch(() => null);
  // A captive portal or a restarting server answers too, but not with our JSON.
  if (!data || response.status === 502 && !data.error) {
    set({ online: false });
    throw new ApiError('offline');
  }
  if (!state.online) set({ online: true });
  if (response.ok) return data as T;
  if (response.status === 401 && data.error === 'login_required') await signedOut();
  throw new ApiError(String(data.error ?? 'server'));
}

// ---- Passkeys ----

async function passkey<T>(work: () => Promise<T>): Promise<T> {
  if (!browserSupportsWebAuthn()) throw new ApiError('passkey_support');
  try {
    return await work();
  } catch (error) {
    if (error instanceof ApiError) throw error;
    if (error instanceof WebAuthnError && error.code === 'ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED') throw new ApiError('passkey_exists');
    throw new ApiError('passkey_cancel');
  }
}

type Flow = { flow: string; options: any };

export async function signIn() {
  const { flow, options } = await api<Flow>('POST', '/auth/login/options');
  const response = await passkey(() => startAuthentication({ optionsJSON: options }));
  await api('POST', '/auth/login/verify', { flow, response });
  await sync(true);
}

export async function register(token: string, person: { name?: string; email?: string } = {}) {
  const { flow, options } = await api<Flow>('POST', '/auth/register/options', { token, ...person });
  const response = await passkey(() => startRegistration({ optionsJSON: options }));
  await api('POST', '/auth/register/verify', { flow, token, response });
  await sync(true);
}

export async function addPasskey() {
  const { flow, options } = await fresh(() => api<Flow>('POST', '/me/passkeys/options'));
  const response = await passkey(() => startRegistration({ optionsJSON: options }));
  await api('POST', '/me/passkeys/verify', { flow, response });
}

/** Some actions need a recent passkey check. Asks for it and then repeats the action. */
export async function fresh<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (!(error instanceof ApiError) || error.code !== 'reauth') throw error;
    await signIn();
    return work();
  }
}

export async function signOut() {
  await api('POST', '/auth/logout').catch((error) => {
    if (!(error instanceof ApiError) || error.code !== 'login_required') throw error;
  });
  await signedOut();
}

/** Counts logins. An answer that belongs to an earlier one is thrown away. */
let session = 0;

/** Leads leave the device, photos that were not uploaded yet stay until their owner signs in again. */
async function signedOut() {
  session++;
  await db('cache', 'readwrite', (store) => store.clear()).catch(() => {});
  set({ phase: 'login', data: null });
}

// ---- Offline storage ----

let opened: Promise<IDBDatabase> | null = null;
function open(): Promise<IDBDatabase> {
  opened ??= new Promise((resolve, reject) => {
    const request = indexedDB.open('badgetolead', 2);
    request.onupgradeneeded = () => {
      const names = request.result.objectStoreNames;
      if (!names.contains('queue')) request.result.createObjectStore('queue', { keyPath: 'id' });
      if (!names.contains('cache')) request.result.createObjectStore('cache');
      if (!names.contains('draft')) request.result.createObjectStore('draft', { keyPath: 'userId' });
    };
    request.onsuccess = () => {
      // iPhones close the connection when the app sleeps for long. The next access opens a new one.
      request.result.onclose = () => (opened = null);
      resolve(request.result);
    };
    request.onerror = () => {
      opened = null;
      reject(request.error);
    };
  });
  return opened;
}

async function db<T>(name: 'queue' | 'cache' | 'draft', mode: IDBTransactionMode, work: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const run = async () => {
    const connection = await open();
    return new Promise<T>((resolve, reject) => {
      const transaction = connection.transaction(name, mode, { durability: 'strict' });
      const request = work(transaction.objectStore(name));
      transaction.oncomplete = () => resolve(request.result);
      transaction.onerror = transaction.onabort = () => reject(transaction.error);
    });
  };
  try {
    return await run();
  } catch (error) {
    if (!(error instanceof DOMException) || error.name !== 'InvalidStateError') throw error;
    opened = null;
    return run();
  }
}

const loadQueue = async () => set({ queue: await db<Queued[]>('queue', 'readonly', (store) => store.getAll()) });

export async function enqueue(item: Queued) {
  await db('queue', 'readwrite', (store) => store.put(item));
  await loadQueue();
  void navigator.storage?.persist?.();
  void flush();
}

export async function dropQueued(id: string) {
  await db('queue', 'readwrite', (store) => store.delete(id));
  await loadQueue();
}

// ---- The lead that is being captured right now ----

type Draft = { userId: string; photo: ArrayBuffer | null; note: string; contact?: Contact };
const me = () => state.data?.user.id ?? '';
export const loadDraft = () => db<Draft | undefined>('draft', 'readonly', (store) => store.get(me())).catch(() => undefined);
export async function saveDraft(photo: Blob | null, note: string, contact: Contact) {
  const draft: Draft = { userId: me(), photo: photo ? await photo.arrayBuffer() : null, note, contact };
  if (draft.userId) await db('draft', 'readwrite', (store) => store.put(draft)).catch(() => {});
}
export const dropDraft = () => db('draft', 'readwrite', (store) => store.delete(me())).catch(() => {});

export const myQueue = (current: State) => current.queue.filter((item) => item.userId === current.data?.user.id);

let flushing = false;
/** Sends waiting leads one after another. Something is only removed here once the server has confirmed it. */
export async function flush(again = false): Promise<void> {
  if (flushing || state.phase !== 'app') return;
  flushing = true;
  let sent = false;
  try {
    for (const item of myQueue(state).filter((entry) => again || !entry.error).sort((a, b) => a.capturedAt - b.capturedAt)) {
      // Someone else may have signed in while the previous upload was running.
      if (item.userId !== state.data?.user.id) break;
      const form = new FormData();
      form.set('userId', item.userId);
      form.set('id', item.id);
      form.set('eventId', item.eventId);
      form.set('note', item.note);
      form.set('capturedAt', String(item.capturedAt));
      for (const [key, value] of Object.entries(item.contact ?? {})) if (value) form.set(key, value);
      if (item.photo) form.set('photo', new Blob([item.photo], { type: 'image/jpeg' }), 'photo.jpg');
      if (item.audio) form.set('audio', new Blob([item.audio], { type: item.audioType }), 'note');
      try {
        await api('POST', '/leads', form);
        await dropQueued(item.id);
        sent = true;
      } catch (error) {
        const code = error instanceof ApiError ? error.code : 'server';
        // These will not get better by waiting. Everything else is tried again later.
        if (['bad_photo', 'bad_audio', 'too_large', 'bad_request', 'photo_required', 'no_event'].includes(code)) {
          await db('queue', 'readwrite', (store) => store.put({ ...item, error: code }));
          await loadQueue();
        } else break;
      }
    }
  } finally {
    flushing = false;
  }
  if (sent) await sync(true);
}

// ---- Keeping data current ----

let syncing: Promise<void> | null = null;
export function sync(force = false): Promise<void> {
  if (syncing && !force) return syncing;
  const run = (syncing ?? Promise.resolve()).then(async () => {
    const started = session;
    try {
      const rev = !force && state.data ? `?rev=${encodeURIComponent(state.data.rev)}` : '';
      const answer = await api<Partial<Synced> & { rev: string }>('GET', `/sync${rev}`);
      if (started !== session) return;
      if (answer.leads) {
        const data = answer as Synced;
        set({ data, phase: 'app' });
        await db('cache', 'readwrite', (store) => store.put(data, 'data')).catch(() => {});
      }
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      if (state.phase === 'loading') set({ phase: state.data ? 'app' : 'login' });
    }
  });
  syncing = run.finally(() => {
    if (syncing === current) syncing = null;
  });
  const current = syncing;
  return run;
}

export async function startStore() {
  document.documentElement.lang = state.lang;
  await loadQueue().catch(() => {});
  const cached = await db<Synced | undefined>('cache', 'readonly', (store) => store.get('data')).catch(() => undefined);
  if (cached) set({ data: cached, phase: 'app' });
  const refresh = () => {
    if (document.visibilityState === 'visible') void sync().then(() => flush());
  };
  addEventListener('online', refresh);
  addEventListener('offline', () => set({ online: false }));
  document.addEventListener('visibilitychange', refresh);
  refresh();
  let ticks = 0;
  setInterval(() => {
    ticks++;
    if (state.phase !== 'app' || document.visibilityState !== 'visible') return;
    const busy = state.data?.leads.some((lead) => lead.state === 'read' || lead.state === 'find' || lead.voice === 'pending');
    if (busy || ticks % 5 === 0) refresh();
  }, 3000);
}

// ---- Changes ----

/** Shows a change at once and takes it back when the server refuses it. */
export async function patchLead(id: string, patch: Partial<Record<'first' | 'last' | 'company' | 'position' | 'email' | 'phone' | 'note' | 'noteBase' | 'eventId', string>> & { status?: Status; facts?: Record<string, string> }) {
  const { facts: _facts, noteBase: _base, ...simple } = patch;
  if (state.data) set({ data: { ...state.data, rev: '', leads: state.data.leads.map((lead) => (lead.id === id ? { ...lead, ...simple } : lead)) } });
  try {
    await api('PATCH', `/leads/${id}`, patch);
  } finally {
    await sync(true);
  }
}
