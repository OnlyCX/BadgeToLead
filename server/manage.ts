import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { ApiError, type Context } from './context.ts';
import { getSetting, setSetting } from './db.ts';

/** Events, prompt, fields and retention. Only admins can change them. */
export function manageRoutes(app: FastifyInstance, ctx: Context) {
  const { db } = ctx;
  const admin = { admin: true };
  const idOf = (request: { params: unknown }) => (request.params as { id: string }).id;
  const date = { type: 'string', pattern: '^(\\d{4}-\\d{2}-\\d{2})?$' };
  const eventBody = {
    body: {
      type: 'object', additionalProperties: false, required: ['name'],
      properties: { name: { type: 'string', maxLength: 100 }, from: date, to: date, archived: { type: 'boolean' } },
    },
  };
  type EventInput = { name: string; from?: string; to?: string; archived?: boolean };
  const read = (input: EventInput) => {
    const name = input.name.trim();
    if (!name) throw new ApiError(400, 'event_name');
    const from = input.from ?? '';
    const to = input.to && input.to >= from ? input.to : from;
    return { name, from, to };
  };
  const otherActive = (id: string) => !!db.prepare('SELECT 1 FROM events WHERE id <> ? AND archived = 0').get(id);
  const exists = (id: string) => {
    if (!db.prepare('SELECT 1 FROM events WHERE id = ?').get(id)) throw new ApiError(404, 'not_found');
  };

  app.post('/api/events', { config: admin, schema: eventBody }, async (request) => {
    const { name, from, to } = read(request.body as EventInput);
    const id = randomUUID();
    db.prepare('INSERT INTO events(id, name, date_from, date_to, created_at) VALUES(?,?,?,?,?)').run(id, name, from, to, Date.now());
    ctx.bump();
    return { id };
  });

  app.put('/api/events/:id', { config: admin, schema: eventBody }, async (request) => {
    const id = idOf(request);
    exists(id);
    const input = request.body as EventInput;
    const { name, from, to } = read(input);
    if (input.archived && !otherActive(id)) throw new ApiError(409, 'must_event');
    db.prepare('UPDATE events SET name = ?, date_from = ?, date_to = ?, archived = ? WHERE id = ?').run(name, from, to, input.archived ? 1 : 0, id);
    ctx.bump();
    return { ok: true };
  });

  app.delete('/api/events/:id', { config: admin }, async (request) => {
    const id = idOf(request);
    exists(id);
    if (db.prepare('SELECT 1 FROM leads WHERE event_id = ? LIMIT 1').get(id)) throw new ApiError(409, 'event_not_empty');
    if (!otherActive(id)) throw new ApiError(409, 'must_event');
    db.prepare('DELETE FROM events WHERE id = ?').run(id);
    ctx.bump();
    return { ok: true };
  });

  app.get('/api/settings', { config: admin }, async () => ({ prompt: getSetting(db, 'prompt'), keepDays: Number(getSetting(db, 'keep_days')) }));

  app.put('/api/settings', {
    config: admin,
    schema: { body: { type: 'object', additionalProperties: false, properties: { prompt: { type: 'string', minLength: 1, maxLength: 8000 }, keepDays: { enum: [0, 30, 90] } } } },
  }, async (request) => {
    const input = request.body as { prompt?: string; keepDays?: number };
    if (input.prompt?.trim()) setSetting(db, 'prompt', input.prompt.trim());
    if (input.keepDays !== undefined) setSetting(db, 'keep_days', String(input.keepDays));
    return { ok: true };
  });

  app.post('/api/fields', {
    config: admin, schema: { body: { type: 'object', additionalProperties: false, required: ['label'], properties: { label: { type: 'string', maxLength: 60 } } } },
  }, async (request) => {
    const label = (request.body as { label: string }).label.trim();
    if (!label) throw new ApiError(400, 'field_name');
    const { count } = db.prepare('SELECT count(*) AS count FROM fields').get() as { count: number };
    if (count >= 20) throw new ApiError(409, 'too_many_fields');
    if (db.prepare('SELECT 1 FROM fields WHERE lower(label) = lower(?)').get(label)) throw new ApiError(409, 'field_exists');
    const key = `f_${randomUUID().slice(0, 8)}`;
    db.prepare('INSERT INTO fields(key, label, position) VALUES(?,?,?)').run(key, label, count);
    ctx.bump();
    return { key };
  });

  app.put('/api/fields/:id', {
    config: admin, schema: { body: { type: 'object', additionalProperties: false, required: ['enabled'], properties: { enabled: { type: 'boolean' } } } },
  }, async (request) => {
    db.prepare('UPDATE fields SET enabled = ? WHERE key = ?').run((request.body as { enabled: boolean }).enabled ? 1 : 0, idOf(request));
    ctx.bump();
    return { ok: true };
  });

  app.delete('/api/fields/:id', { config: admin }, async (request) => {
    db.prepare('DELETE FROM fields WHERE key = ? AND builtin = 0').run(idOf(request));
    ctx.bump();
    return { ok: true };
  });
}
