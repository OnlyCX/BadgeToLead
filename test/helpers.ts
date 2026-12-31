import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import sharp from 'sharp';
import { buildApp } from '../server/app.ts';
import { createLink } from '../server/auth.ts';
import { loadConfig } from '../server/config.ts';
import { createContext } from '../server/context.ts';
import { openDb } from '../server/db.ts';
import { startWorker } from '../server/worker.ts';
import type { Fetcher } from '../server/ai/website.ts';

export const ORIGIN = 'https://leads.example.com';

// ---- A passkey device in software, so tests run through the real verification ----

type Cbor = number | string | Uint8Array | Map<Cbor, Cbor>;
function cbor(value: Cbor): Buffer {
  const head = (major: number, n: number) => (n < 24 ? Buffer.from([(major << 5) | n]) : n < 256 ? Buffer.from([(major << 5) | 24, n]) : Buffer.from([(major << 5) | 25, n >> 8, n & 255]));
  if (typeof value === 'number') return value >= 0 ? head(0, value) : head(1, -1 - value);
  if (typeof value === 'string') return Buffer.concat([head(3, Buffer.byteLength(value)), Buffer.from(value)]);
  if (value instanceof Map) return Buffer.concat([head(5, value.size), ...[...value].flatMap(([k, v]) => [cbor(k), cbor(v)])]);
  return Buffer.concat([head(2, value.length), value]);
}

export class Device {
  id = randomBytes(16);
  key: KeyObject;
  pub: Buffer;
  counter = 0;
  userVerified = true;
  constructor() {
    const pair = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    this.key = pair.privateKey;
    const jwk = pair.publicKey.export({ format: 'jwk' });
    this.pub = cbor(new Map<Cbor, Cbor>([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x!, 'base64url')], [-3, Buffer.from(jwk.y!, 'base64url')]]));
  }
  #data(rpId: string, attested: boolean) {
    const count = Buffer.alloc(4);
    count.writeUInt32BE(++this.counter);
    const flags = 1 | (this.userVerified ? 4 : 0) | (attested ? 64 : 0);
    const base = [createHash('sha256').update(rpId).digest(), Buffer.from([flags]), count];
    return Buffer.concat(attested ? [...base, Buffer.alloc(16), Buffer.from([0, this.id.length]), this.id, this.pub] : base);
  }
  #client(type: string, challenge: string, origin: string) {
    return Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
  }
  create(options: any, origin = ORIGIN) {
    const id = this.id.toString('base64url');
    const attestation = cbor(new Map<Cbor, Cbor>([['fmt', 'none'], ['attStmt', new Map()], ['authData', this.#data(options.rp.id, true)]]));
    return {
      id, rawId: id, type: 'public-key', clientExtensionResults: {},
      response: { clientDataJSON: this.#client('webauthn.create', options.challenge, origin).toString('base64url'), attestationObject: attestation.toString('base64url'), transports: ['internal'] },
    };
  }
  get(options: any, origin = ORIGIN) {
    const id = this.id.toString('base64url');
    const client = this.#client('webauthn.get', options.challenge, origin);
    const data = this.#data(options.rpId, false);
    const signature = sign('sha256', Buffer.concat([data, createHash('sha256').update(client).digest()]), this.key);
    return {
      id, rawId: id, type: 'public-key', clientExtensionResults: {},
      response: { clientDataJSON: client.toString('base64url'), authenticatorData: data.toString('base64url'), signature: signature.toString('base64url') },
    };
  }
}

// ---- A server that behaves like the AI providers ----

export type Call = { path: string; headers: IncomingMessage['headers']; body: any; raw: string };
export type Reply = { status?: number; json?: unknown; headers?: Record<string, string> } | undefined;

export const CONTACT = { first: 'Nele', last: 'Tolvig', company: 'Nebelbrück Stadtwerke GmbH', position: 'Leitung Kundenservice', email: 'n.tolvig@nebelbrueck.example', phone: '+49 30 0000000', website: '' };
const SITE = 'https://www.nebelbrueck.example/';
export const FACTS = {
  ind: { value: 'Energieversorgung', source: 'website', url: SITE },
  size: { value: 'ca. 220', source: 'estimated', url: '' },
  loc: { value: 'Nebelbrück', source: 'imprint', url: `${SITE}impressum` },
  web: { value: 'https://www.nebelbrueck.example', source: 'website', url: SITE },
};

export async function fakeAi(override: (call: Call) => Reply | Promise<Reply> = () => undefined) {
  const calls: Call[] = [];
  const state = { override };
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks).toString('latin1');
    let body: any = null;
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* audio */ }
    const call = { path: req.url!, headers: req.headers, body, raw };
    calls.push(call);
    const custom = await state.override(call);
    const send = (status: number, json: unknown, headers = {}) => res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(json));
    if (custom) return send(custom.status ?? 200, custom.json ?? {}, custom.headers);
    const schema = body?.output_config?.format?.schema ?? body?.response_format?.json_schema?.schema ?? body?.text?.format?.schema;
    const keys = Object.keys(schema?.properties ?? {});
    const answer = keys.includes('company') ? CONTACT
      : keys.includes('text') ? { text: 'FAIR 42' }
      : Object.fromEntries(keys.map((key) => [key, (FACTS as any)[key] ?? { value: '', source: 'estimated', url: '' }]));
    const text = JSON.stringify(answer);
    if (req.url === '/v1/messages') {
      const search = body.tools ? [
        { type: 'server_tool_use', id: 'srvtoolu_1', name: 'web_search', input: { query: 'x' } },
        { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_1', content: [{ type: 'web_search_result', url: SITE, title: 'x', encrypted_content: 'x', page_age: null }] },
      ] : [];
      return send(200, { id: 'msg_1', type: 'message', role: 'assistant', model: body.model, content: [...search, { type: 'text', text }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } });
    }
    if (req.url === '/v1/chat/completions') return send(200, { choices: [{ message: { role: 'assistant', content: text } }] });
    if (req.url === '/v1/responses') {
      return send(200, { output: [{ type: 'web_search_call', action: { type: 'search', sources: [{ type: 'url', url: SITE }] } }, { type: 'message', content: [{ type: 'output_text', text, annotations: [] }] }] });
    }
    if (req.url === '/v1/audio/transcriptions') return send(200, { text: ' Will im März eine Demo sehen.' });
    if (req.url?.startsWith('/v1/listen')) return send(200, { results: { channels: [{ alternatives: [{ transcript: 'Will im März eine Demo sehen.' }] }] } });
    return send(404, { error: { message: 'unknown path' } });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  return { url, calls, state, close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }) };
}

// ---- A complete BadgeToLead in a temporary folder ----

export async function start(options: { aiUrl?: string; fetcher?: Fetcher; retry?: number[]; worker?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'badgetolead-'));
  const config = loadConfig({ BADGETOLEAD_ORIGIN: ORIGIN, BADGETOLEAD_SECRET_KEY: randomBytes(32).toString('base64'), BADGETOLEAD_DATA: dir, BADGETOLEAD_WHISPER_URL: options.aiUrl });
  const db = openDb(config);
  const logs: string[] = [];
  const ctx = createContext(config, db, (message, extra) => logs.push(JSON.stringify({ message, ...extra })));
  const app = await buildApp(ctx);
  const worker = options.worker === false ? null : startWorker(ctx, { retry: options.retry ?? [5, 5, 5], fetcher: options.fetcher });

  type Options = { cookie?: string; body?: unknown; headers?: Record<string, string>; payload?: Buffer };
  async function call(method: string, url: string, { cookie, body, headers, payload }: Options = {}) {
    const response = await app.inject({
      method: method as 'GET', url, payload: payload ?? (body === undefined ? undefined : JSON.stringify(body)),
      headers: { origin: ORIGIN, ...(cookie && { cookie }), ...(body !== undefined && { 'content-type': 'application/json' }), ...headers },
    });
    const set = response.cookies[0];
    return { status: response.statusCode, headers: response.headers, raw: response.rawPayload, text: response.body, json: () => response.json(), cookie: set?.value ? `${set.name}=${set.value}` : undefined, setCookie: set };
  }

  async function register(link: string, device = new Device(), person: object = {}) {
    const token = link.split('#')[1]!;
    const first = await call('POST', '/api/auth/register/options', { body: { token, ...person } });
    if (first.status !== 200) return { ...first, device };
    const { flow, options: creation } = first.json();
    return { ...(await call('POST', '/api/auth/register/verify', { body: { flow, token, response: device.create(creation) } })), device };
  }
  async function login(device: Device) {
    const { flow, options: request } = (await call('POST', '/api/auth/login/options')).json();
    return call('POST', '/api/auth/login/verify', { body: { flow, response: device.get(request) } });
  }

  const setupLink = () => createLink(ctx, 'setup', null);
  async function admin() {
    const result = await register(setupLink(), new Device(), { name: 'Demo-Admin', email: 'admin@example.com' });
    return { cookie: result.cookie!, device: result.device };
  }
  async function invite(adminCookie: string, role = 'user', name = 'Demo-Team') {
    const { id, link } = (await call('POST', '/api/users', { cookie: adminCookie, body: { name, email: 'team@example.com', role } })).json();
    const result = await register(link);
    return { id: id as string, link: link as string, cookie: result.cookie!, device: result.device };
  }
  const newEvent = async (cookie: string, name = 'Testmesse') => (await call('POST', '/api/events', { cookie, body: { name } })).json().id as string;
  const provider = (cookie: string, id: string, body: object) => call('PUT', `/api/providers/${id}`, { cookie, body: { name: id, model: 'test-model', active: true, ...body } });

  async function upload(cookie: string, fields: Record<string, string>, files: { photo?: Buffer; audio?: Buffer; audioType?: string } = {}) {
    const form = new FormData();
    for (const [key, value] of Object.entries(fields)) form.set(key, value);
    if (files.photo) form.set('photo', new Blob([new Uint8Array(files.photo)], { type: 'image/jpeg' }), 'photo.jpg');
    if (files.audio) form.set('audio', new Blob([new Uint8Array(files.audio)], { type: files.audioType ?? 'audio/mp4' }), 'note.m4a');
    const request = new Request('http://x', { method: 'POST', body: form });
    return call('POST', '/api/leads', { cookie, payload: Buffer.from(await request.arrayBuffer()), headers: { 'content-type': request.headers.get('content-type')! } });
  }
  const leads = async (cookie: string) => (await call('GET', '/api/sync', { cookie })).json().leads as any[];

  return {
    dir, ctx, db, app, worker, logs, call, register, login, setupLink, admin, invite, newEvent, provider, upload, leads,
    async stop() {
      await worker?.stop();
      await app.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export const photo = (options: { exif?: boolean } = {}) => {
  const image = sharp({ create: { width: 900, height: 600, channels: 3, background: '#fff' } }).jpeg();
  return (options.exif ? image.withExif({ IFD0: { Copyright: 'SECRET-LOCATION' } }) : image).toBuffer();
};
