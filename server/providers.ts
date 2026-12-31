import type { FastifyInstance } from 'fastify';
import { readFileSync } from 'node:fs';
import { ApiError, type Context } from './context.ts';
import { decrypt, encrypt } from './crypto.ts';
import { tx } from './db.ts';
import { anthropic } from './ai/anthropic.ts';
import { openai } from './ai/openai.ts';
import { silence, transcribe } from './ai/speech.ts';
import { AiError, type Llm, type ProviderConfig } from './ai/types.ts';

type Row = { id: string; task: 'llm' | 'stt'; name: string; base_url: string; model: string; research: string; key_enc: string | null; active: number };

const toConfig = (ctx: Context, row: Row): ProviderConfig => ({
  id: row.id, baseUrl: row.base_url, model: row.model, research: row.research === 'site' ? 'site' : 'search',
  key: row.key_enc ? decrypt(ctx.config.secretKey, row.key_enc, `provider:${row.id}`) : '',
});

const active = (ctx: Context, task: 'llm' | 'stt') => ctx.db.prepare('SELECT * FROM providers WHERE task = ? AND active = 1').get(task) as Row | undefined;

const createLlm = (config: ProviderConfig): Llm => (config.id === 'anthropic' ? anthropic(config) : openai(config));

export function activeLlm(ctx: Context): { llm: Llm; research: 'search' | 'site' } {
  const row = active(ctx, 'llm');
  if (!row || !ready(row)) throw new AiError('no_provider', false);
  const config = toConfig(ctx, row);
  return { llm: createLlm(config), research: config.research };
}

export function activeStt(ctx: Context): ProviderConfig | null {
  const row = active(ctx, 'stt');
  return row && ready(row) ? toConfig(ctx, row) : null;
}

/** Self-hosted servers often need no key. Anthropic and Deepgram always do. */
const needsKey = (id: string) => id === 'anthropic' || id === 'deepgram';
const ready = (row: Row) => !!row.model && (!!row.key_enc || !needsKey(row.id));

const publicView = (row: Row) => ({
  id: row.id, task: row.task, name: row.name, baseUrl: row.base_url, model: row.model, research: row.research,
  active: !!row.active, hasKey: !!row.key_enc, ready: ready(row),
});

export function providerRoutes(app: FastifyInstance, ctx: Context) {
  const { db } = ctx;
  const find = (id: string) => {
    const row = db.prepare('SELECT * FROM providers WHERE id = ?').get(id) as Row | undefined;
    if (!row) throw new ApiError(404, 'not_found');
    return row;
  };

  app.get('/api/providers', { config: { admin: true } }, async () => (db.prepare('SELECT * FROM providers ORDER BY rowid').all() as Row[]).map(publicView));

  app.put('/api/providers/:id', {
    config: { admin: true },
    schema: {
      body: {
        type: 'object', additionalProperties: false, required: ['name', 'baseUrl', 'model', 'active'],
        properties: {
          name: { type: 'string', minLength: 1, maxLength: 60 }, baseUrl: { type: 'string', maxLength: 300 }, model: { type: 'string', maxLength: 120 },
          research: { enum: ['', 'search', 'site'] }, active: { type: 'boolean' }, key: { type: 'string', maxLength: 500 },
        },
      },
    },
  }, async (request) => {
    const row = find((request.params as { id: string }).id);
    const input = request.body as { name: string; baseUrl: string; model: string; research?: string; active: boolean; key?: string };
    let url: URL;
    try {
      url = new URL(input.baseUrl.trim());
    } catch {
      throw new ApiError(400, 'bad_url');
    }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.search || url.hash) throw new ApiError(400, 'bad_url');
    // A stored key only ever goes to the server it was entered for. Otherwise a changed address could be used to steal it.
    const moved = url.origin !== new URL(row.base_url).origin;
    const key = input.key?.trim();
    const keyEnc = key ? encrypt(ctx.config.secretKey, key, `provider:${row.id}`) : moved ? null : row.key_enc;
    // Plain HTTP is fine inside the server (127.0.0.1 or a container name), but not across a network.
    if (keyEnc && url.protocol === 'http:' && url.hostname.includes('.') && !url.hostname.startsWith('127.')) throw new ApiError(400, 'key_needs_https');

    const next: Row = {
      ...row, name: input.name.trim() || row.name, base_url: url.href.replace(/\/+$/, ''), model: input.model.trim(),
      research: row.task === 'llm' ? input.research || row.research : '', key_enc: keyEnc, active: input.active ? 1 : 0,
    };
    if (row.active && !next.active && row.task === 'llm') throw new ApiError(409, 'must_llm');
    if (next.active && !next.model) throw new ApiError(400, 'model_required');
    if (next.active && !row.active && !ready(next)) throw new ApiError(400, 'key_required');
    tx(db, () => {
      if (next.active) db.prepare('UPDATE providers SET active = 0 WHERE task = ?').run(row.task);
      db.prepare('UPDATE providers SET name = ?, base_url = ?, model = ?, research = ?, key_enc = ?, active = ? WHERE id = ?')
        .run(next.name, next.base_url, next.model, next.research, next.key_enc, next.active, row.id);
      // Leads that failed only because no working provider was set up get another try.
      if (next.active && row.task === 'llm' && ready(next)) {
        const waiting = db.prepare("SELECT id, photo, first, last, company FROM leads WHERE state = 'err' AND error IN ('no_provider','auth','model')").all() as { id: string; photo: string | null; first: string; last: string; company: string }[];
        for (const lead of waiting) {
          const kind = lead.company || lead.last ? 'research' : 'extract';
          if (kind === 'extract' && !lead.photo) continue;
          db.prepare('INSERT OR REPLACE INTO jobs(lead_id, kind, run_at) VALUES(?,?,?)').run(lead.id, kind, Date.now());
          db.prepare("UPDATE leads SET state = ?, error = '' WHERE id = ?").run(kind === 'extract' ? 'read' : 'find', lead.id);
        }
      }
    });
    ctx.bump();
    ctx.wake();
    return { ...publicView(next), keyDropped: moved && !key && !!row.key_enc };
  });

  app.post('/api/providers/:id/test', { config: { admin: true, rateLimit: { max: 10, timeWindow: 60_000 } } }, async (request) => {
    const row = find((request.params as { id: string }).id);
    if (!row.model) throw new ApiError(400, 'model_required');
    if (!ready(row)) throw new ApiError(400, 'key_required');
    const config = toConfig(ctx, row);
    try {
      if (row.task === 'stt') {
        await transcribe(config, silence(), 'audio/wav');
        return { ok: true };
      }
      const llm = createLlm(config);
      const schema = { type: 'object' as const, additionalProperties: false as const, required: ['text'], properties: { text: { type: 'string' } } };
      const photo = await llm.json({
        system: 'You read text in images.', user: 'Return the text in this image.', schema,
        image: { data: readFileSync(new URL('./assets/test.png', import.meta.url)), type: 'image/png' },
      });
      if (!/fair\s*42/i.test(String((photo.data as { text?: unknown })?.text))) return { ok: false, code: 'no_vision' };
      if (config.research === 'search') {
        const found = await llm.json({ system: 'You search the web.', user: 'Search the web for the official website of CCW Berlin, the call center trade fair. Return its address.', schema, search: true });
        if (!found.urls.length) return { ok: false, code: 'no_search' };
      }
      return { ok: true };
    } catch (error) {
      if (!(error instanceof AiError)) throw error;
      // The provider's own message helps the admin, but must never repeat the key.
      return { ok: false, code: error.code, detail: config.key ? error.detail.replaceAll(config.key, '…') : error.detail };
    }
  });
}
