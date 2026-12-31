import type { FastifyInstance } from 'fastify';
import { createReadStream } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';
import { ApiError, type Context } from './context.ts';
import { tx } from './db.ts';
import { AUDIO_TYPES, audioType, transcribe } from './ai/speech.ts';
import { AiError } from './ai/types.ts';
import { activeStt } from './providers.ts';

export type LeadRow = {
  id: string; event_id: string; user_id: string; status: string; first: string; last: string; company: string; position: string; email: string; phone: string;
  site: string; note: string; manual: string; state: 'read' | 'find' | 'ok' | 'err'; error: string; photo: string | null; audio: string | null; audio_error: string;
  research_run: number; photo_read: number; from_note: string; captured_at: number; created_at: number;
};
type FactRow = { lead_id: string; field_key: string; value: string; source: string; url: string };

const UUID = { type: 'string', pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' };
const CONTACT = ['first', 'last', 'company', 'position', 'email', 'phone'] as const;

export const photoPath = (ctx: Context, name: string) => join(ctx.config.dataDir, 'photos', name);
export const audioPath = (ctx: Context, name: string) => join(ctx.config.dataDir, 'audio', name);

export function addJob(ctx: Context, leadId: string, kind: 'extract' | 'research' | 'transcribe') {
  ctx.db.prepare('INSERT OR REPLACE INTO jobs(lead_id, kind, run_at) VALUES(?,?,?)').run(leadId, kind, Date.now());
  ctx.wake();
}

/** Starts the company research again. Values someone typed in by hand stay. */
export function startResearch(ctx: Context, leadId: string) {
  ctx.db.prepare("DELETE FROM facts WHERE lead_id = ? AND source <> 'manual'").run(leadId);
  ctx.db.prepare("UPDATE leads SET state = 'find', error = '', research_run = research_run + 1 WHERE id = ?").run(leadId);
  addJob(ctx, leadId, 'research');
}

/** The note only goes to the AI when the photo and the person typing left the name or the company open. */
export function needsNote(lead: Pick<LeadRow, 'first' | 'last' | 'company' | 'note' | 'manual'>): boolean {
  const manual = JSON.parse(lead.manual) as string[];
  const open = (...keys: ('first' | 'last' | 'company')[]) => keys.every((key) => !lead[key] && !manual.includes(key));
  return !!lead.note.trim() && (open('company') || open('first', 'last'));
}

/** Repeats the step that failed. */
export function restart(ctx: Context, lead: LeadRow) {
  if ((lead.photo && !lead.photo_read) || (!lead.company && needsNote(lead))) {
    ctx.db.prepare("UPDATE leads SET state = 'read', error = '' WHERE id = ?").run(lead.id);
    addJob(ctx, lead.id, 'extract');
  } else if (lead.company) startResearch(ctx, lead.id);
}

export async function removeFiles(ctx: Context, lead: Pick<LeadRow, 'photo' | 'audio'>) {
  if (lead.photo) await rm(photoPath(ctx, lead.photo), { force: true });
  if (lead.audio) await rm(audioPath(ctx, lead.audio), { force: true });
}

/** Protects Excel users: a printed name like "=HYPERLINK(...)" must not become a formula. */
export function csvCell(value: string): string {
  const risky = /^[\s]*[=+\-@\t\r]/.test(value) && !/^\+[\d ]+$/.test(value);
  return `"${(risky ? `'${value}` : value).replaceAll('"', '""')}"`;
}

export function leadRoutes(app: FastifyInstance, ctx: Context) {
  const { db } = ctx;
  const find = (id: string) => {
    const lead = db.prepare('SELECT * FROM leads WHERE id = ?').get(id) as LeadRow | undefined;
    if (!lead) throw new ApiError(404, 'not_found');
    return lead;
  };
  const idOf = (request: { params: unknown }) => (request.params as { id: string }).id;

  const events = () => db.prepare('SELECT id, name, date_from AS "from", date_to AS "to", archived FROM events ORDER BY archived, date_from, created_at').all()
    .map((event) => ({ ...event, archived: !!event.archived })) as { id: string; name: string; from: string; to: string; archived: boolean }[];
  const fields = () => db.prepare('SELECT key, label, builtin, enabled FROM fields ORDER BY position').all()
    .map((field) => ({ ...field, builtin: !!field.builtin, enabled: !!field.enabled })) as { key: string; label: string; builtin: boolean; enabled: boolean }[];

  function leads() {
    const facts = new Map<string, Record<string, object>>();
    for (const fact of db.prepare('SELECT * FROM facts').all() as FactRow[]) {
      const own = facts.get(fact.lead_id) ?? {};
      own[fact.field_key] = { value: fact.value, source: fact.source, url: fact.url };
      facts.set(fact.lead_id, own);
    }
    return (db.prepare('SELECT l.*, u.name AS by_name FROM leads l JOIN users u ON u.id = l.user_id ORDER BY captured_at DESC').all() as (LeadRow & { by_name: string })[]).map((lead) => ({
      id: lead.id, eventId: lead.event_id, status: lead.status, first: lead.first, last: lead.last, company: lead.company, position: lead.position,
      email: lead.email, phone: lead.phone, note: lead.note, manual: JSON.parse(lead.manual) as string[], fromNote: JSON.parse(lead.from_note) as string[], state: lead.state, error: lead.error,
      hasPhoto: !!lead.photo, unread: !!lead.photo && !lead.photo_read, voice: lead.audio ? (lead.audio_error ? 'failed' : 'pending') : '', by: lead.by_name, capturedAt: lead.captured_at, facts: facts.get(lead.id) ?? {},
    }));
  }

  /** Everything the app shows. Without changes since `rev`, only a tiny answer goes back. */
  app.get('/api/sync', { schema: { querystring: { type: 'object', properties: { rev: { type: 'string', maxLength: 60 } } } } }, async (request) => {
    const rev = `${ctx.rev()}.${request.user.id}`;
    if ((request.query as { rev?: string }).rev === rev) return { rev };
    return { rev, user: request.user, events: events(), fields: fields(), stt: !!activeStt(ctx), leads: leads() };
  });

  app.post('/api/leads', async (request, reply) => {
    const form: Record<string, string> = {};
    let photo: Buffer | null = null;
    let audio: { data: Buffer; ext: string } | null = null;
    for await (const part of request.parts()) {
      if (part.type === 'field') form[part.fieldname] = String(part.value);
      else if (part.fieldname === 'photo') photo = await part.toBuffer();
      else if (part.fieldname === 'audio') {
        const ext = AUDIO_TYPES[part.mimetype.split(';')[0]!.trim()];
        if (!ext) throw new ApiError(415, 'bad_audio');
        audio = { data: await part.toBuffer(), ext };
      } else await part.toBuffer();
    }
    const id = form.id ?? '';
    if (!new RegExp(UUID.pattern).test(id)) throw new ApiError(400, 'bad_request');
    // Two people can share a phone. A waiting lead is only accepted from the one who captured it.
    if (form.userId && form.userId !== request.user.id) throw new ApiError(409, 'wrong_user');
    // The phone repeats an upload when the answer got lost. The second one must not create a second lead.
    const known = () => !!db.prepare('SELECT 1 FROM leads WHERE id = ? UNION SELECT 1 FROM deleted_leads WHERE id = ?').get(id, id);
    if (known()) return { ok: true, duplicate: true };
    // Typed in on the phone. It counts as corrected by hand, so reading the photo only fills the gaps.
    const typed = CONTACT.map((key) => (form[key] ?? '').trim().slice(0, 300));
    const manual = CONTACT.filter((_, i) => typed[i]);
    const note = (form.note ?? '').slice(0, 10_000);
    if (!photo && !manual.length && !note.trim() && !audio) throw new ApiError(400, 'photo_required');

    // An event can be archived or deleted while a phone is offline. The lead is kept either way.
    const event = (db.prepare('SELECT id FROM events WHERE id = ?').get(form.eventId ?? '') ??
      db.prepare('SELECT id FROM events ORDER BY archived, created_at DESC LIMIT 1').get()) as { id: string } | undefined;
    if (!event) throw new ApiError(409, 'no_event');

    const clean = photo && (await cleanPhoto(photo));
    const now = Date.now();
    const captured = Number(form.capturedAt);
    const capturedAt = captured > now - 60 * 86_400_000 && captured <= now + 60_000 ? Math.round(captured) : now;
    const photoName = clean ? `${id}.jpg` : null;
    const audioName = audio ? `${id}.${audio.ext}` : null;
    if (clean) await writeFile(photoPath(ctx, photoName!), clean);
    if (audio) await writeFile(audioPath(ctx, audioName!), audio.data);
    const read = !!clean || needsNote({ first: typed[0]!, last: typed[1]!, company: typed[2]!, note, manual: JSON.stringify(manual) });
    const created = tx(db, () => {
      if (known()) return false;
      db.prepare('INSERT INTO leads(id, event_id, user_id, note, photo, audio, captured_at, created_at, first, last, company, position, email, phone, manual, state) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(id, event.id, request.user.id, note, photoName, audioName, capturedAt, now, ...typed, JSON.stringify(manual), read ? 'read' : 'ok');
      return true;
    });
    if (created) {
      if (read) addJob(ctx, id, 'extract');
      else if (manual.includes('company')) startResearch(ctx, id);
      if (audio) addJob(ctx, id, 'transcribe');
      ctx.bump();
    }
    return reply.code(created ? 201 : 200).send({ ok: true });
  });

  const value = { type: 'string', maxLength: 300 };
  app.patch('/api/leads/:id', {
    schema: {
      body: {
        type: 'object', additionalProperties: false, minProperties: 1,
        properties: {
          ...Object.fromEntries(CONTACT.map((key) => [key, value])), note: { type: 'string', maxLength: 10_000 }, noteBase: { type: 'string', maxLength: 10_000 }, status: { enum: ['new', 'done', 'meet'] },
          eventId: { type: 'string', maxLength: 60 }, facts: { type: 'object', additionalProperties: value, maxProperties: 60 },
        },
      },
    },
  }, async (request) => {
    const lead = find(idOf(request));
    const input = request.body as Partial<Record<(typeof CONTACT)[number], string>> & { note?: string; noteBase?: string; status?: string; eventId?: string; facts?: Record<string, string> };
    // The text of a recording was added while someone was typing: keep both.
    let note = input.note;
    if (note !== undefined && input.noteBase !== undefined && lead.note !== input.noteBase && lead.note.startsWith(input.noteBase)) {
      note = `${note.trimEnd()} ${lead.note.slice(input.noteBase.length).trim()}`.trim().slice(0, 10_000);
    }
    tx(db, () => {
      const manual = new Set(JSON.parse(lead.manual) as string[]);
      for (const key of CONTACT) {
        const next = input[key]?.trim();
        if (next === undefined || next === lead[key]) continue;
        db.prepare(`UPDATE leads SET ${key} = ? WHERE id = ?`).run(next, lead.id);
        manual.add(key);
      }
      db.prepare('UPDATE leads SET manual = ?, note = ?, status = ? WHERE id = ?').run(JSON.stringify([...manual]), note ?? lead.note, input.status ?? lead.status, lead.id);
      if (input.eventId && input.eventId !== lead.event_id) {
        const event = db.prepare('SELECT archived FROM events WHERE id = ?').get(input.eventId) as { archived: number } | undefined;
        if (!event || event.archived) throw new ApiError(409, 'event_closed');
        db.prepare('UPDATE leads SET event_id = ? WHERE id = ?').run(input.eventId, lead.id);
      }
      for (const [key, raw] of Object.entries(input.facts ?? {})) {
        if (!db.prepare('SELECT 1 FROM fields WHERE key = ?').get(key)) continue;
        const next = raw.trim();
        const old = db.prepare('SELECT value FROM facts WHERE lead_id = ? AND field_key = ?').get(lead.id, key) as { value: string } | undefined;
        if (next === (old?.value ?? '')) continue;
        if (next) db.prepare("INSERT OR REPLACE INTO facts(lead_id, field_key, value, source) VALUES(?,?,?,'manual')").run(lead.id, key, next);
        else db.prepare('DELETE FROM facts WHERE lead_id = ? AND field_key = ?').run(lead.id, key);
      }
    });
    // A corrected company name makes the old research worthless.
    const company = input.company?.trim();
    if (company !== undefined && company !== lead.company) {
      if (company) startResearch(ctx, lead.id);
      else tx(db, () => {
        db.prepare("DELETE FROM facts WHERE lead_id = ? AND source <> 'manual'").run(lead.id);
        db.prepare("DELETE FROM jobs WHERE lead_id = ? AND kind = 'research'").run(lead.id);
        db.prepare("UPDATE leads SET research_run = research_run + 1, state = CASE state WHEN 'find' THEN 'ok' ELSE state END WHERE id = ?").run(lead.id);
      });
    }
    ctx.bump();
    return { ok: true };
  });

  app.post('/api/leads/:id/retry', async (request) => {
    const lead = find(idOf(request));
    if (lead.audio && lead.audio_error) {
      db.prepare("UPDATE leads SET audio_error = '' WHERE id = ?").run(lead.id);
      addJob(ctx, lead.id, 'transcribe');
    }
    if (lead.state === 'err') restart(ctx, lead);
    ctx.bump();
    return { ok: true };
  });

  app.delete('/api/leads/:id', async (request) => {
    const lead = find(idOf(request));
    tx(db, () => {
      db.prepare('DELETE FROM leads WHERE id = ?').run(lead.id);
      db.prepare('INSERT OR REPLACE INTO deleted_leads VALUES(?,?)').run(lead.id, Date.now());
    });
    await removeFiles(ctx, lead);
    ctx.bump();
    return { ok: true };
  });

  app.get('/api/leads/:id/photo', async (request, reply) => {
    const { photo } = find(idOf(request));
    if (!photo) throw new ApiError(404, 'not_found');
    return reply.type('image/jpeg').send(createReadStream(photoPath(ctx, photo)));
  });

  app.get('/api/leads/:id/audio', async (request, reply) => {
    const { audio } = find(idOf(request));
    if (!audio) throw new ApiError(404, 'not_found');
    // Sent whole, because Safari only plays audio when it can ask for byte ranges.
    const data = await readFile(audioPath(ctx, audio));
    const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range ?? '');
    reply.type(audioType(audio.split('.').at(-1)!)).header('accept-ranges', 'bytes');
    if (!range) return reply.send(data);
    const start = Number(range[1]);
    const end = Math.min(range[2] ? Number(range[2]) : data.length - 1, data.length - 1);
    if (start > end) return reply.code(416).header('content-range', `bytes */${data.length}`).send();
    return reply.code(206).header('content-range', `bytes ${start}-${end}/${data.length}`).send(data.subarray(start, end + 1));
  });

  /** Turns a recording into text right away, while the note is still being written. Nothing is stored. */
  app.post('/api/transcribe', { config: { rateLimit: { max: 30, timeWindow: 60_000 } } }, async (request) => {
    const provider = activeStt(ctx);
    if (!provider) throw new ApiError(409, 'no_stt');
    const file = await request.file();
    const type = file?.mimetype.split(';')[0]!.trim() ?? '';
    if (!file || !AUDIO_TYPES[type]) throw new ApiError(415, 'bad_audio');
    try {
      return { text: await transcribe(provider, await file.toBuffer(), type) };
    } catch (error) {
      if (error instanceof AiError) throw new ApiError(502, 'stt_failed');
      throw error;
    }
  });

  app.get('/api/leads.csv', { schema: { querystring: { type: 'object', properties: { event: { type: 'string', maxLength: 60 }, lang: { enum: ['de', 'en'] } } } } }, async (request, reply) => {
    const { event = '', lang = 'de' } = request.query as { event?: string; lang?: 'de' | 'en' };
    const de = lang === 'de';
    const names = new Map(events().map((entry) => [entry.id, entry.name]));
    const shown = fields().filter((field) => field.enabled);
    const status: Record<string, string> = de ? { new: 'Neu', done: 'Nachgefasst', meet: 'Termin' } : { new: 'New', done: 'Followed up', meet: 'Meeting' };
    const source: Record<string, string> = de
      ? { website: 'Website', imprint: 'Impressum', search: 'Websuche', estimated: 'Geschätzt', manual: 'Von Hand' }
      : { website: 'Website', imprint: 'Imprint', search: 'Web search', estimated: 'Estimated', manual: 'Manual' };
    const head = de
      ? ['Messe', 'Erfasst am', 'Erfasst von', 'Status', 'Vorname', 'Nachname', 'Firma', 'Position', 'E-Mail', 'Telefon', 'Notiz']
      : ['Event', 'Captured on', 'Captured by', 'Status', 'First name', 'Last name', 'Company', 'Job title', 'Email', 'Phone', 'Note'];
    const word = de ? 'Quelle' : 'Source';
    const when = new Intl.DateTimeFormat(de ? 'de-DE' : 'en-GB', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Europe/Berlin' });
    const rows = [[...head, ...shown.flatMap((field) => [field.label, `${word} ${field.label}`])]];
    for (const lead of leads().filter((entry) => !event || entry.eventId === event)) {
      const facts = lead.facts as Record<string, { value: string; source: string; url: string }>;
      rows.push([
        names.get(lead.eventId) ?? '', when.format(lead.capturedAt), lead.by, status[lead.status]!, lead.first, lead.last, lead.company, lead.position, lead.email, lead.phone, lead.note,
        ...shown.flatMap(({ key }) => (facts[key] ? [facts[key].value, facts[key].url || source[facts[key].source]!] : ['', ''])),
      ]);
    }
    // Byte order mark and semicolons: that is what a double click in German Excel expects.
    return reply.type('text/csv; charset=utf-8').header('content-disposition', 'attachment; filename="leads.csv"')
      .send(`\uFEFF${rows.map((row) => row.map(csvCell).join(';')).join('\r\n')}\r\n`);
  });
}

/** Re-encodes the picture. That removes location and camera data and anything hidden in the file. */
async function cleanPhoto(input: Buffer): Promise<Buffer> {
  try {
    const image = sharp(input, { limitInputPixels: 60_000_000, failOn: 'error' });
    const { format } = await image.metadata();
    if (!['jpeg', 'png', 'webp'].includes(format)) throw new Error('format');
    return await image.rotate().resize({ width: 1800, height: 1800, fit: 'inside', withoutEnlargement: true }).flatten({ background: '#fff' }).jpeg({ quality: 84 }).toBuffer();
  } catch {
    throw new ApiError(415, 'bad_photo');
  }
}
