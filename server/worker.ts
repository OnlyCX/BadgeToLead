import { readFile, rm } from 'node:fs/promises';
import type { Context } from './context.ts';
import { getSetting, tx } from './db.ts';
import { transcribe, audioType } from './ai/speech.ts';
import { extract, research } from './ai/tasks.ts';
import { AiError } from './ai/types.ts';
import type { Fetcher } from './ai/website.ts';
import { audioPath, photoPath, startResearch, type LeadRow } from './leads.ts';
import { activeLlm, activeStt } from './providers.ts';

type Job = { lead_id: string; kind: 'extract' | 'research' | 'transcribe'; attempts: number; run: number };

/** Waiting time before the 2nd, 3rd and 4th try. */
const RETRY = [10_000, 60_000, 300_000];
const PARALLEL = 3;
const HOUR = 3_600_000;

export function startWorker(ctx: Context, options: { retry?: number[]; fetcher?: Fetcher } = {}) {
  const { db } = ctx;
  const retry = options.retry ?? RETRY;
  const busy = new Set<Promise<void>>();
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;

  // Jobs that were running when the server stopped start again.
  db.exec('UPDATE jobs SET running = 0');

  const lead = (id: string) => db.prepare('SELECT * FROM leads WHERE id = ?').get(id) as LeadRow | undefined;

  function tick() {
    if (stopped) return;
    clearTimeout(timer);
    while (busy.size < PARALLEL) {
      const job = db.prepare(
        'UPDATE jobs SET running = 1, attempts = attempts + 1 WHERE rowid = (SELECT rowid FROM jobs WHERE running = 0 AND run_at <= ? ORDER BY run_at LIMIT 1) RETURNING lead_id, kind, attempts, run',
      ).get(Date.now()) as Job | undefined;
      if (!job) break;
      const run = perform(job).finally(() => {
        busy.delete(run);
        tick();
      });
      busy.add(run);
    }
    const next = db.prepare('SELECT min(run_at) AS at FROM jobs WHERE running = 0').get() as { at: number | null };
    if (next.at !== null && busy.size < PARALLEL) timer = setTimeout(tick, Math.max(50, Math.min(next.at - Date.now(), HOUR)));
  }

  /** A job is only finished if nobody restarted it in the meantime. */
  const finish = (job: Job) => db.prepare('DELETE FROM jobs WHERE lead_id = ? AND kind = ? AND run = ?').run(job.lead_id, job.kind, job.run);

  async function perform(job: Job): Promise<void> {
    try {
      if (job.kind === 'extract') await doExtract(job);
      else if (job.kind === 'research') await doResearch(job);
      else await doTranscribe(job);
    } catch (error) {
      if (stopped) return;
      const known = error instanceof AiError ? error : new AiError('busy', false, error instanceof Error ? error.message : '');
      // Never logs names, notes or photos, only what went wrong.
      ctx.log('job failed', { kind: job.kind, code: known.code, attempt: job.attempts, detail: error instanceof AiError ? undefined : known.detail });
      const wait = known.retry ? retry[job.attempts - 1] : undefined;
      if (wait !== undefined) {
        db.prepare('UPDATE jobs SET running = 0, run_at = ? WHERE lead_id = ? AND kind = ? AND run = ?').run(Date.now() + wait, job.lead_id, job.kind, job.run);
        return;
      }
      if (finish(job).changes) {
        if (job.kind === 'transcribe') db.prepare('UPDATE leads SET audio_error = ? WHERE id = ?').run(known.code, job.lead_id);
        else db.prepare("UPDATE leads SET state = 'err', error = ? WHERE id = ?").run(known.code, job.lead_id);
      }
    }
    ctx.bump();
  }

  async function doExtract(job: Job) {
    const before = lead(job.lead_id);
    if (!before) return;
    if (!before.photo) throw new AiError('no_photo', false);
    const { llm } = activeLlm(ctx);
    const contact = await extract(llm, getSetting(db, 'prompt'), await readFile(photoPath(ctx, before.photo)));
    if (stopped) return;
    const go = tx(db, () => {
      if (!finish(job).changes) return false;
      const now = lead(job.lead_id)!;
      const manual = JSON.parse(now.manual) as string[];
      const pick = (key: 'first' | 'last' | 'company' | 'position' | 'email' | 'phone') => (manual.includes(key) ? now[key] : contact[key]);
      db.prepare("UPDATE leads SET first = ?, last = ?, company = ?, position = ?, email = ?, phone = ?, site = ?, photo_read = 1, state = 'ok', error = '' WHERE id = ?")
        .run(pick('first'), pick('last'), pick('company'), pick('position'), pick('email'), pick('phone'), contact.website, now.id);
      return !!pick('company');
    });
    if (go) startResearch(ctx, job.lead_id);
  }

  async function doResearch(job: Job) {
    const before = lead(job.lead_id);
    if (!before) return;
    const fields = db.prepare('SELECT key, label FROM fields WHERE enabled = 1 ORDER BY position').all() as { key: string; label: string }[];
    const { llm, research: mode } = activeLlm(ctx);
    const facts = before.company && fields.length
      ? await research(llm, mode, getSetting(db, 'prompt'), { company: before.company, email: before.email, website: before.site }, fields, options.fetcher)
      : {};
    if (stopped) return;
    tx(db, () => {
      // The company was corrected while this was running: throw the outdated answer away.
      if (lead(job.lead_id)?.research_run !== before.research_run || !finish(job).changes) return;
      const insert = db.prepare('INSERT OR IGNORE INTO facts(lead_id, field_key, value, source, url) SELECT ?, key, ?, ?, ? FROM fields WHERE key = ?');
      for (const [key, fact] of Object.entries(facts)) insert.run(job.lead_id, fact.value, fact.source, fact.url, key);
      db.prepare("UPDATE leads SET state = 'ok', error = '' WHERE id = ?").run(job.lead_id);
    });
  }

  async function doTranscribe(job: Job) {
    const before = lead(job.lead_id);
    if (!before?.audio) return void finish(job);
    const provider = activeStt(ctx);
    if (!provider) throw new AiError('no_provider', false);
    const text = await transcribe(provider, await readFile(audioPath(ctx, before.audio)), audioType(before.audio.split('.').at(-1)!));
    if (stopped) return;
    const done = tx(db, () => {
      if (!finish(job).changes) return false;
      db.prepare("UPDATE leads SET note = trim(note || ' ' || ?), audio = NULL, audio_error = '' WHERE id = ?").run(text, job.lead_id);
      return true;
    });
    // The recording is only needed until its text exists.
    if (done) await rm(audioPath(ctx, before.audio), { force: true });
  }

  async function cleanUp() {
    const now = Date.now();
    db.prepare('DELETE FROM links WHERE expires_at < ?').run(now);
    db.prepare('DELETE FROM challenges WHERE expires_at < ?').run(now);
    db.prepare('DELETE FROM deleted_leads WHERE deleted_at < ?').run(now - 180 * 24 * HOUR);
    const days = Number(getSetting(db, 'keep_days'));
    if (!days) return;
    const old = db.prepare('SELECT id, photo FROM leads WHERE photo IS NOT NULL AND captured_at < ?').all(now - days * 24 * HOUR) as { id: string; photo: string }[];
    for (const { id, photo } of old) {
      await rm(photoPath(ctx, photo), { force: true });
      db.prepare('UPDATE leads SET photo = NULL WHERE id = ?').run(id);
    }
    if (old.length) ctx.bump();
  }

  const safeCleanUp = () => cleanUp().catch((error) => ctx.log('clean-up failed', { detail: String(error) }));
  const hourly = setInterval(safeCleanUp, HOUR);
  void safeCleanUp();
  ctx.wake = () => setImmediate(tick);
  ctx.wake();

  return {
    cleanUp,
    /** Resolves when no job is running or due. */
    async idle() {
      while (busy.size || db.prepare('SELECT 1 FROM jobs LIMIT 1').get()) await new Promise((resolve) => setTimeout(resolve, 10));
    },
    async stop() {
      stopped = true;
      clearTimeout(timer);
      clearInterval(hourly);
      await Promise.race([Promise.allSettled(busy), new Promise((resolve) => setTimeout(resolve, 3000).unref())]);
    },
  };
}
