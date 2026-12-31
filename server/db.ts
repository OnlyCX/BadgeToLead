import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import type { Config } from './config.ts';

export type Db = DatabaseSync;

export const DEFAULT_PROMPT =
  'Lies Name, Firma, Position, E-Mail und Telefon vom Foto ab. Suche die Firma im Web, zuerst auf ihrer Website und im Impressum. ' +
  'Fülle die Felder unten aus und nenne zu jedem die Quelle. Findest du nichts, schätze und markiere es als geschätzt.';

// Each entry is one schema version. Never edit an old entry, only append.
const MIGRATIONS = [
  `
  CREATE TABLE users(
    id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL DEFAULT '',
    role TEXT NOT NULL CHECK(role IN ('user','admin')), blocked INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE passkeys(
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    public_key BLOB NOT NULL, counter INTEGER NOT NULL, transports TEXT NOT NULL DEFAULT '[]',
    label TEXT NOT NULL, created_at INTEGER NOT NULL, last_used_at INTEGER
  ) STRICT;
  CREATE TABLE sessions(
    token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    passkey_id TEXT NOT NULL REFERENCES passkeys(id) ON DELETE CASCADE,
    auth_at INTEGER NOT NULL, seen_at INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE links(
    token_hash TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('setup','invite')),
    user_id TEXT REFERENCES users(id) ON DELETE CASCADE, expires_at INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE challenges(
    id TEXT PRIMARY KEY, kind TEXT NOT NULL, challenge TEXT NOT NULL, data TEXT NOT NULL DEFAULT '{}', expires_at INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE events(
    id TEXT PRIMARY KEY, name TEXT NOT NULL, date_from TEXT NOT NULL DEFAULT '', date_to TEXT NOT NULL DEFAULT '',
    archived INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE leads(
    id TEXT PRIMARY KEY, event_id TEXT NOT NULL REFERENCES events(id), user_id TEXT NOT NULL REFERENCES users(id),
    status TEXT NOT NULL DEFAULT 'new' CHECK(status IN ('new','done','meet')),
    first TEXT NOT NULL DEFAULT '', last TEXT NOT NULL DEFAULT '', company TEXT NOT NULL DEFAULT '',
    position TEXT NOT NULL DEFAULT '', email TEXT NOT NULL DEFAULT '', phone TEXT NOT NULL DEFAULT '',
    site TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '', manual TEXT NOT NULL DEFAULT '[]',
    state TEXT NOT NULL DEFAULT 'read' CHECK(state IN ('read','find','ok','err')), error TEXT NOT NULL DEFAULT '',
    photo TEXT, audio TEXT, audio_error TEXT NOT NULL DEFAULT '', research_run INTEGER NOT NULL DEFAULT 0,
    captured_at INTEGER NOT NULL, created_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX leads_event ON leads(event_id, captured_at);
  CREATE TABLE deleted_leads(id TEXT PRIMARY KEY, deleted_at INTEGER NOT NULL) STRICT;
  CREATE TABLE fields(
    key TEXT PRIMARY KEY, label TEXT NOT NULL, builtin INTEGER NOT NULL DEFAULT 0,
    enabled INTEGER NOT NULL DEFAULT 1, position INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE facts(
    lead_id TEXT NOT NULL REFERENCES leads(id) ON DELETE CASCADE, field_key TEXT NOT NULL REFERENCES fields(key) ON DELETE CASCADE,
    value TEXT NOT NULL, source TEXT NOT NULL CHECK(source IN ('website','imprint','search','estimated','manual')),
    url TEXT NOT NULL DEFAULT '', PRIMARY KEY(lead_id, field_key)
  ) STRICT;
  CREATE TABLE providers(
    id TEXT PRIMARY KEY, task TEXT NOT NULL CHECK(task IN ('llm','stt')), name TEXT NOT NULL, base_url TEXT NOT NULL,
    model TEXT NOT NULL DEFAULT '', research TEXT NOT NULL DEFAULT '' CHECK(research IN ('','search','site')),
    key_enc TEXT, active INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  CREATE UNIQUE INDEX one_active_provider ON providers(task) WHERE active = 1;
  CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
  CREATE TABLE jobs(
    lead_id TEXT NOT NULL REFERENCES leads(id) ON DELETE CASCADE, kind TEXT NOT NULL CHECK(kind IN ('extract','research','transcribe')),
    run_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, running INTEGER NOT NULL DEFAULT 0,
    run INTEGER NOT NULL DEFAULT (abs(random() % 9007199254740991)), PRIMARY KEY(lead_id, kind)
  ) STRICT;
  `,
  // Leads can start with typed-in details, so "has a company" no longer tells whether the photo was read.
  `
  ALTER TABLE leads ADD COLUMN photo_read INTEGER NOT NULL DEFAULT 0;
  UPDATE leads SET photo_read = 1 WHERE state IN ('ok','find') OR company <> '';
  `,
  // Deleted people keep an empty row with their name, because their leads say who captured them.
  'ALTER TABLE users ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0;',
  // Which contact details were taken from the note instead of the photo.
  "ALTER TABLE leads ADD COLUMN from_note TEXT NOT NULL DEFAULT '[]';",
];

export function openDb(config: Pick<Config, 'dataDir' | 'whisperUrl'>): Db {
  const db = new DatabaseSync(join(config.dataDir, 'badgetolead.db'));
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA secure_delete = ON;');
  const { user_version: version } = db.prepare('PRAGMA user_version').get() as { user_version: number };
  if (version > MIGRATIONS.length) throw new Error('This database was created by a newer BadgeToLead version.');
  for (let i = version; i < MIGRATIONS.length; i++) {
    tx(db, () => {
      db.exec(MIGRATIONS[i]!);
      if (i === 0) seed(db, config.whisperUrl);
      db.exec(`PRAGMA user_version = ${i + 1}`);
    });
  }
  followWhisper(db, config.whisperUrl);
  return db;
}

/** The installer can add or remove Whisper later. Only a real change is applied, so a choice made in the app stays. */
function followWhisper(db: Db, url: string) {
  const before = (db.prepare("SELECT value FROM settings WHERE key = 'whisper_url'").get() as { value: string } | undefined)?.value;
  if (before === url) return;
  if (url) {
    db.prepare("UPDATE providers SET base_url = ? WHERE id = 'whisper'").run(url);
    db.prepare("UPDATE providers SET active = 1 WHERE id = 'whisper' AND NOT EXISTS (SELECT 1 FROM providers WHERE task = 'stt' AND active = 1)").run();
  } else if (before) db.prepare("UPDATE providers SET active = 0 WHERE id = 'whisper' AND base_url = ?").run(before);
  setSetting(db, 'whisper_url', url);
}

function seed(db: Db, whisperUrl: string) {
  const provider = db.prepare('INSERT INTO providers(id, task, name, base_url, model, research, active) VALUES(?,?,?,?,?,?,?)');
  provider.run('anthropic', 'llm', 'Anthropic', 'https://api.anthropic.com/v1', 'claude-haiku-5-5', 'search', 1);
  provider.run('openai', 'llm', 'OpenAI-kompatibel', 'https://api.openai.com/v1', '', 'search', 0);
  provider.run('whisper', 'stt', 'Whisper', whisperUrl || 'http://whisper:8000/v1', 'small', '', whisperUrl ? 1 : 0);
  provider.run('deepgram', 'stt', 'Deepgram', 'https://api.eu.deepgram.com/v1', 'nova-3', '', 0);
  const field = db.prepare('INSERT INTO fields(key, label, builtin, enabled, position) VALUES(?,?,1,?,?)');
  [['ind', 'Branche', 1], ['size', 'Unternehmensgröße', 1], ['loc', 'Standort', 1], ['web', 'Website', 1], ['rev', 'Umsatz', 0]].forEach(
    ([key, label, on], i) => field.run(key!, label!, on!, i),
  );
  setSetting(db, 'prompt', DEFAULT_PROMPT);
  setSetting(db, 'keep_days', '90');
}

export function tx<T>(db: Db, work: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export const getSetting = (db: Db, key: string) =>
  (db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined)?.value ?? '';

export const setSetting = (db: Db, key: string, value: string) =>
  db.prepare('INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
