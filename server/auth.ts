import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { randomUUID } from 'node:crypto';
import {
  generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse,
  type AuthenticationResponseJSON, type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import { ApiError, type Context } from './context.ts';
import { hashToken, randomToken } from './crypto.ts';
import { tx, type Db } from './db.ts';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const SESSION_IDLE = 30 * DAY;
const SESSION_MAX = 90 * DAY;
/** Creating logins for people or devices needs a passkey check from the last minutes, not just an old session. */
const FRESH = 15 * MINUTE;

export type User = { id: string; name: string; email: string; role: 'user' | 'admin' };
export type Session = { hash: string; authAt: number; passkeyId: string };

declare module 'fastify' {
  interface FastifyRequest { user: User; session: Session }
  interface FastifyContextConfig { public?: boolean; admin?: boolean; fresh?: boolean }
}

type LinkRow = { token_hash: string; kind: 'setup' | 'invite'; user_id: string | null; expires_at: number };
type PasskeyRow = { id: string; user_id: string; public_key: Uint8Array; counter: number; transports: string };

const cookieName = (ctx: Context) => (ctx.config.secure ? '__Host-badgetolead' : 'badgetolead');

export const hasAdmin = (db: Db) =>
  !!db.prepare("SELECT 1 FROM users u JOIN passkeys p ON p.user_id = u.id WHERE u.role = 'admin' AND u.blocked = 0 LIMIT 1").get();

export function createLink(ctx: Context, kind: 'setup' | 'invite', userId: string | null): string {
  const token = randomToken();
  tx(ctx.db, () => {
    // Only the newest link works.
    if (userId) ctx.db.prepare('DELETE FROM links WHERE user_id = ?').run(userId);
    else ctx.db.prepare("DELETE FROM links WHERE kind = 'setup'").run();
    ctx.db.prepare('INSERT INTO links(token_hash, kind, user_id, expires_at) VALUES(?,?,?,?)')
      .run(hashToken(token), kind, userId, Date.now() + (kind === 'setup' ? 30 * MINUTE : DAY));
  });
  // The token sits behind "#", so browsers never send it to a server and it stays out of every access log.
  return `${ctx.config.origin}/${kind === 'setup' ? 'setup' : 'einladung'}#${token}`;
}

function findLink(ctx: Context, token: string): LinkRow {
  const link = ctx.db.prepare('SELECT * FROM links WHERE token_hash = ? AND expires_at > ?').get(hashToken(token), Date.now()) as LinkRow | undefined;
  if (!link || (link.kind === 'setup' && hasAdmin(ctx.db))) throw new ApiError(410, 'link_invalid');
  return link;
}

function putChallenge(ctx: Context, kind: string, challenge: string, data: object = {}) {
  const id = randomToken();
  ctx.db.prepare('DELETE FROM challenges WHERE expires_at < ?').run(Date.now());
  ctx.db.prepare('INSERT INTO challenges VALUES(?,?,?,?,?)').run(id, kind, challenge, JSON.stringify(data), Date.now() + 5 * MINUTE);
  return id;
}

/** Reads and deletes in one step: every challenge works exactly once. */
function takeChallenge(ctx: Context, id: string, kind: string) {
  const row = ctx.db.prepare('DELETE FROM challenges WHERE id = ? AND kind = ? AND expires_at > ? RETURNING challenge, data')
    .get(id, kind, Date.now()) as { challenge: string; data: string } | undefined;
  if (!row) throw new ApiError(400, 'login_expired');
  return { challenge: row.challenge, data: JSON.parse(row.data) as Record<string, string> };
}

function startSession(ctx: Context, reply: FastifyReply, userId: string, passkeyId: string) {
  const token = randomToken(32);
  const now = Date.now();
  ctx.db.prepare('DELETE FROM sessions WHERE seen_at < ? OR auth_at < ?').run(now - SESSION_IDLE, now - SESSION_MAX);
  ctx.db.prepare('INSERT INTO sessions(token_hash, user_id, passkey_id, auth_at, seen_at) VALUES(?,?,?,?,?)').run(hashToken(token), userId, passkeyId, now, now);
  reply.setCookie(cookieName(ctx), token, { path: '/', httpOnly: true, secure: ctx.config.secure, sameSite: 'strict', maxAge: SESSION_MAX / 1000 });
}

export function deviceLabel(userAgent = ''): string {
  for (const [pattern, label] of [[/iPhone/, 'iPhone'], [/iPad/, 'iPad'], [/Android/, 'Android'], [/Macintosh/, 'Mac'], [/Windows/, 'Windows'], [/Linux/, 'Linux']] as const) {
    if (pattern.test(userAgent)) return label;
  }
  return 'Passkey';
}

/** Runs before every API route. Routes are closed unless they say `public: true`. */
export function guard(ctx: Context) {
  return async (request: FastifyRequest) => {
    // The matched route counts, not the raw address: "/%61pi/leads" reaches the same route.
    if (!request.routeOptions.url?.startsWith('/api/')) return;
    const options = request.routeOptions.config;
    if (request.method !== 'GET' && request.method !== 'HEAD' && request.headers.origin !== ctx.config.origin) throw new ApiError(403, 'bad_origin');
    if (options.public) return;

    const token = request.cookies[cookieName(ctx)];
    const now = Date.now();
    const row = token
      ? (ctx.db.prepare(
          `SELECT s.token_hash, s.auth_at, s.seen_at, s.passkey_id, u.id, u.name, u.email, u.role FROM sessions s JOIN users u ON u.id = s.user_id
           WHERE s.token_hash = ? AND u.blocked = 0 AND s.seen_at > ? AND s.auth_at > ?`,
        ).get(hashToken(token), now - SESSION_IDLE, now - SESSION_MAX) as
          | { token_hash: string; auth_at: number; seen_at: number; passkey_id: string; id: string; name: string; email: string; role: User['role'] }
          | undefined)
      : undefined;
    if (!row) throw new ApiError(401, 'login_required');
    if (options.admin && row.role !== 'admin') throw new ApiError(403, 'admin_only');
    if (options.fresh && row.auth_at < now - FRESH) throw new ApiError(403, 'reauth');
    if (row.seen_at < now - 5 * MINUTE) ctx.db.prepare('UPDATE sessions SET seen_at = ? WHERE token_hash = ?').run(now, row.token_hash);
    request.user = { id: row.id, name: row.name, email: row.email, role: row.role };
    request.session = { hash: row.token_hash, authAt: row.auth_at, passkeyId: row.passkey_id };
  };
}

const text = (max: number, min = 0) => ({ type: 'string', minLength: min, maxLength: max });
const body = (properties: Record<string, object>, required = Object.keys(properties)) => ({
  body: { type: 'object', required, properties, additionalProperties: false },
});

export function authRoutes(app: FastifyInstance, ctx: Context) {
  const { db, config } = ctx;
  const strict = { rateLimit: { max: 30, timeWindow: MINUTE } };

  const registrationOptions = async (user: { id: string; name: string; email: string }, exclude: { id: string }[]) =>
    generateRegistrationOptions({
      rpName: 'BadgeToLead', rpID: config.rpId, userID: new TextEncoder().encode(user.id), userName: user.email || user.name, userDisplayName: user.name,
      attestationType: 'none', excludeCredentials: exclude,
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
    });

  const verifyRegistration = async (response: RegistrationResponseJSON, challenge: string) => {
    const result = await verifyRegistrationResponse({
      response, expectedChallenge: challenge, expectedOrigin: config.origin, expectedRPID: config.rpId, requireUserVerification: true,
    }).catch(() => null);
    if (!result?.verified) throw new ApiError(400, 'passkey_failed');
    return result.registrationInfo.credential;
  };

  const savePasskey = (userId: string, credential: Awaited<ReturnType<typeof verifyRegistration>>, userAgent?: string) =>
    db.prepare('INSERT INTO passkeys(id, user_id, public_key, counter, transports, label, created_at) VALUES(?,?,?,?,?,?,?)')
      .run(credential.id, userId, credential.publicKey, credential.counter, JSON.stringify(credential.transports ?? []), deviceLabel(userAgent), Date.now());

  app.post('/api/auth/login/options', { config: { public: true, ...strict } }, async () => {
    const options = await generateAuthenticationOptions({ rpID: config.rpId, userVerification: 'required' });
    return { flow: putChallenge(ctx, 'login', options.challenge), options };
  });

  app.post('/api/auth/login/verify', { config: { public: true, ...strict }, schema: body({ flow: text(100), response: { type: 'object' } }) }, async (request, reply) => {
    const { flow, response } = request.body as { flow: string; response: AuthenticationResponseJSON };
    const { challenge } = takeChallenge(ctx, flow, 'login');
    const passkey = db.prepare('SELECT p.* FROM passkeys p JOIN users u ON u.id = p.user_id WHERE p.id = ? AND u.blocked = 0').get(String(response.id)) as PasskeyRow | undefined;
    if (!passkey) throw new ApiError(401, 'passkey_unknown');
    const result = await verifyAuthenticationResponse({
      response, expectedChallenge: challenge, expectedOrigin: config.origin, expectedRPID: config.rpId, requireUserVerification: true,
      credential: { id: passkey.id, publicKey: new Uint8Array(passkey.public_key), counter: passkey.counter, transports: JSON.parse(passkey.transports) },
    }).catch(() => null);
    if (!result?.verified) throw new ApiError(401, 'passkey_failed');
    db.prepare('UPDATE passkeys SET counter = ?, last_used_at = ? WHERE id = ?').run(result.authenticationInfo.newCounter, Date.now(), passkey.id);
    startSession(ctx, reply, passkey.user_id, passkey.id);
    return { ok: true };
  });

  app.post('/api/auth/logout', async (request, reply) => {
    db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(request.session.hash);
    reply.clearCookie(cookieName(ctx), { path: '/', secure: config.secure, httpOnly: true, sameSite: 'strict' });
    return { ok: true };
  });

  // ---- One-time links: first admin and invited users ----

  app.post('/api/auth/link', { config: { public: true, ...strict }, schema: body({ token: text(100) }) }, async (request) => {
    const link = findLink(ctx, (request.body as { token: string }).token);
    const user = link.user_id ? (db.prepare('SELECT name FROM users WHERE id = ?').get(link.user_id) as { name: string }) : null;
    return { kind: link.kind, name: user?.name ?? '' };
  });

  app.post('/api/auth/register/options', {
    config: { public: true, ...strict }, schema: body({ token: text(100), name: text(100), email: text(200) }, ['token']),
  }, async (request) => {
    const { token, name = '', email = '' } = request.body as { token: string; name?: string; email?: string };
    const link = findLink(ctx, token);
    let user: { id: string; name: string; email: string };
    if (link.user_id) {
      user = db.prepare('SELECT id, name, email FROM users WHERE id = ?').get(link.user_id) as typeof user;
    } else {
      if (!name.trim()) throw new ApiError(400, 'name_required');
      user = { id: randomUUID(), name: name.trim(), email: email.trim() };
    }
    const options = await registrationOptions(user, []);
    return { flow: putChallenge(ctx, 'register', options.challenge, { link: link.token_hash, ...user }), options };
  });

  app.post('/api/auth/register/verify', {
    config: { public: true, ...strict }, schema: body({ flow: text(100), token: text(100), response: { type: 'object' } }),
  }, async (request, reply) => {
    const { flow, token, response } = request.body as { flow: string; token: string; response: RegistrationResponseJSON };
    const { challenge, data } = takeChallenge(ctx, flow, 'register');
    const credential = await verifyRegistration(response, challenge);
    tx(db, () => {
      // Checked again inside the transaction, so two people cannot use the same link at once.
      const link = findLink(ctx, token);
      if (link.token_hash !== data.link) throw new ApiError(410, 'link_invalid');
      db.prepare('DELETE FROM links WHERE token_hash = ?').run(link.token_hash);
      if (link.kind === 'setup') {
        db.prepare("INSERT INTO users(id, name, email, role, created_at) VALUES(?,?,?,'admin',?)").run(data.id!, data.name!, data.email!, Date.now());
      } else {
        // A new link replaces lost devices: old passkeys and their sessions stop working.
        db.prepare('DELETE FROM passkeys WHERE user_id = ?').run(data.id!);
      }
      savePasskey(data.id!, credential, request.headers['user-agent']);
    });
    startSession(ctx, reply, data.id!, credential.id);
    ctx.bump();
    return { ok: true, kind: 'done' };
  });

  // ---- Own passkeys ----

  app.get('/api/me/passkeys', async (request) =>
    (db.prepare('SELECT id, label, created_at AS createdAt FROM passkeys WHERE user_id = ? ORDER BY created_at').all(request.user.id) as { id: string }[])
      .map((passkey) => ({ ...passkey, current: passkey.id === request.session.passkeyId })));

  app.post('/api/me/passkeys/options', { config: { fresh: true } }, async (request) => {
    const existing = db.prepare('SELECT id FROM passkeys WHERE user_id = ?').all(request.user.id) as { id: string }[];
    const options = await registrationOptions(request.user, existing);
    return { flow: putChallenge(ctx, 'add', options.challenge, { user: request.user.id }), options };
  });

  app.post('/api/me/passkeys/verify', { config: { fresh: true }, schema: body({ flow: text(100), response: { type: 'object' } }) }, async (request) => {
    const { flow, response } = request.body as { flow: string; response: RegistrationResponseJSON };
    const { challenge, data } = takeChallenge(ctx, flow, 'add');
    if (data.user !== request.user.id) throw new ApiError(400, 'login_expired');
    savePasskey(request.user.id, await verifyRegistration(response, challenge), request.headers['user-agent']);
    return { ok: true };
  });

  app.delete('/api/me/passkeys/:id', { config: { fresh: true } }, async (request) => {
    const { count } = db.prepare('SELECT count(*) AS count FROM passkeys WHERE user_id = ?').get(request.user.id) as { count: number };
    if (count < 2) throw new ApiError(409, 'last_passkey');
    db.prepare('DELETE FROM passkeys WHERE id = ? AND user_id = ?').run((request.params as { id: string }).id, request.user.id);
    return { ok: true };
  });
}

export function userRoutes(app: FastifyInstance, ctx: Context) {
  const { db } = ctx;
  const target = (request: FastifyRequest) => {
    const { id } = request.params as { id: string };
    if (id === request.user.id) throw new ApiError(409, 'not_yourself');
    if (!db.prepare('SELECT 1 FROM users WHERE id = ? AND deleted = 0').get(id)) throw new ApiError(404, 'not_found');
    return id;
  };

  app.get('/api/users', { config: { admin: true } }, async () =>
    db.prepare(
      `SELECT id, name, email, role, CASE WHEN blocked = 1 THEN 'off' WHEN EXISTS(SELECT 1 FROM passkeys p WHERE p.user_id = u.id) THEN 'on' ELSE 'open' END AS state
       FROM users u WHERE deleted = 0 ORDER BY created_at`,
    ).all());

  app.post('/api/users', {
    config: { admin: true, fresh: true }, schema: body({ name: text(100, 1), email: text(200), role: { enum: ['user', 'admin'] } }),
  }, async (request) => {
    const { name, email, role } = request.body as { name: string; email: string; role: string };
    if (!name.trim()) throw new ApiError(400, 'name_required');
    const id = randomUUID();
    db.prepare('INSERT INTO users(id, name, email, role, created_at) VALUES(?,?,?,?,?)').run(id, name.trim(), email.trim(), role, Date.now());
    return { id, link: createLink(ctx, 'invite', id) };
  });

  app.post('/api/users/:id/link', { config: { admin: true, fresh: true } }, async (request) => ({ link: createLink(ctx, 'invite', target(request)) }));

  app.post('/api/users/:id/blocked', { config: { admin: true }, schema: body({ blocked: { type: 'boolean' } }) }, async (request) => {
    const id = target(request);
    const { blocked } = request.body as { blocked: boolean };
    tx(db, () => {
      db.prepare('UPDATE users SET blocked = ? WHERE id = ?').run(blocked ? 1 : 0, id);
      if (blocked) {
        db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
        db.prepare('DELETE FROM links WHERE user_id = ?').run(id);
      }
    });
    return { ok: true };
  });

  /** Ends all access at once. Leads belong to the team and stay, with the name of the person who captured them. */
  app.delete('/api/users/:id', { config: { admin: true, fresh: true } }, async (request) => {
    const id = target(request);
    tx(db, () => {
      for (const table of ['sessions', 'links', 'passkeys']) db.prepare(`DELETE FROM ${table} WHERE user_id = ?`).run(id);
      if (db.prepare('SELECT 1 FROM leads WHERE user_id = ? LIMIT 1').get(id)) {
        db.prepare("UPDATE users SET deleted = 1, blocked = 1, role = 'user', email = '' WHERE id = ?").run(id);
      } else db.prepare('DELETE FROM users WHERE id = ?').run(id);
    });
    return { ok: true };
  });
}
