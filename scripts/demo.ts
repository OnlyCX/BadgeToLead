/** Local demo with made-up leads and a simulated AI: npm run build && npm run demo */
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { buildApp } from '../server/app.ts';
import { createLink } from '../server/auth.ts';
import { loadConfig } from '../server/config.ts';
import { createContext } from '../server/context.ts';
import { openDb } from '../server/db.ts';
import { startWorker } from '../server/worker.ts';
import { fakeAi } from '../test/helpers.ts';

const port = Number(process.env.PORT ?? 3000);
const ai = await fakeAi(async () => void (await new Promise((resolve) => setTimeout(resolve, 1500))));
const config = loadConfig({
  BADGETOLEAD_ORIGIN: `http://localhost:${port}`, BADGETOLEAD_SECRET_KEY: randomBytes(32).toString('base64'),
  BADGETOLEAD_DATA: process.env.DEMO_DATA ?? mkdtempSync(join(tmpdir(), 'badgetolead-demo-')), BADGETOLEAD_WHISPER_URL: ai.url,
});
const db = openDb(config);
const ctx = createContext(config, db, (message, extra) => console.log(message, extra ?? ''));

// The simulated AI is ready to use, so the demo works without a key.
db.prepare("UPDATE providers SET active = 0 WHERE task = 'llm'").run();
db.prepare("UPDATE providers SET base_url = ?, model = 'demo', active = 1 WHERE id = 'openai'").run(ai.url);

if (!process.argv.includes('--empty') && !db.prepare('SELECT 1 FROM events').get()) {
  const now = Date.now();
  const day = 86_400_000;
  const team = randomUUID();
  db.prepare("INSERT INTO users(id, name, email, role, created_at) VALUES(?,'Demo-Team','team@example.com','user',?)").run(team, now);
  const events = ([['CCW 2027', '2027-02-23', '2027-02-25', 0], ['Servicetag Leipzig', '2027-04-15', '2027-04-15', 0], ['Herbstforum Hamburg', '2026-10-06', '2026-10-07', 1]] as const).map(([name, from, to, archived]) => {
    const id = randomUUID();
    db.prepare('INSERT INTO events VALUES(?,?,?,?,?,?)').run(id, name, from, to, archived, now);
    return id;
  });
  // Coined names: a web search found no real people or companies behind them. Keep it that way.
  const leads = [
    [0, 'new', 'Jana', 'Feldquist', 'Voltquist Energie AG', '', 'j.feldquist@example.com', '', 'Will weg von der alten Telefonanlage. Rund 80 Plätze. Im Januar anrufen.', 1, 'Energieversorgung', 'Kiel', 'ca. 400'],
    [0, 'new', 'Murat', 'Selvadan', 'Funkmoor Telecom GmbH', 'Teamleiter Service', 'm.selvadan@example.com', '+49 221 0000000', 'Fragt nach Sprachbot für Störungen', 2, 'Telekommunikation', 'Köln', 'ca. 250'],
    [0, 'new', 'Carla', 'Domvik', 'Kofferwind Reisen', '', '', '', 'Saisonspitzen im Sommer', 3, 'Touristik', 'Rostock', 'ca. 90'],
    [0, 'done', 'Henrik', 'Paulsbrook', 'Paketmoor Versand KG', 'Einkauf', 'h.paulsbrook@example.com', '', 'Unterlagen geschickt', 26, 'Versandhandel', 'Bielefeld', 'ca. 180'],
    [0, 'meet', 'Timo', 'Brandquist', 'Kesselquist Logistik', 'Geschäftsführer', 't.brandquist@example.com', '', 'Demo am Donnerstag, 10 Uhr', 27, 'Logistik', 'Kassel', 'ca. 320'],
    [2, 'done', 'Ines', 'Falkvist', 'Rosenmoor Kliniken', 'Leitung Patientenservice', 'i.falkvist@example.com', '', 'Terminhotline überlastet', 2000, 'Gesundheit', 'Lübeck', 'ca. 700'],
  ] as const;
  for (const [event, status, first, last, company, position, email, phone, note, hours, ind, loc, size] of leads) {
    const id = randomUUID();
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="800"><rect width="1200" height="800" fill="#D5CBE5"/><g transform="rotate(-2 600 400)"><rect x="200" y="140" width="800" height="520" rx="30" fill="#fff"/><path d="M200 170a30 30 0 0 1 30-30h740a30 30 0 0 1 30 30v90H200z" fill="#2456B8"/><g font-family="Helvetica"><text x="260" y="400" font-size="90" font-weight="700">${first} ${last}</text><text x="260" y="480" font-size="46">${company.replace('&', '&amp;')}</text><text x="260" y="550" font-size="40" fill="#5E566E">${position}</text></g></g></svg>`;
    await writeFile(join(config.dataDir, 'photos', `${id}.jpg`), await sharp(Buffer.from(svg)).jpeg().toBuffer());
    db.prepare("INSERT INTO leads(id,event_id,user_id,status,first,last,company,position,email,phone,note,photo,photo_read,state,captured_at,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,1,'ok',?,?)")
      .run(id, events[event]!, team, status, first, last, company, position, email, phone, note, `${id}.jpg`, now - hours * 3_600_000, now - day);
    const site = `https://${company.split(' ')[0]!.toLowerCase()}.example/`;
    const fact = db.prepare('INSERT INTO facts VALUES(?,?,?,?,?)');
    fact.run(id, 'ind', ind, 'website', site);
    fact.run(id, 'loc', loc, 'imprint', `${site}impressum`);
    fact.run(id, 'size', size, 'estimated', '');
    fact.run(id, 'web', new URL(site).hostname, 'website', site);
  }
}

const app = await buildApp(ctx);
startWorker(ctx);
await app.listen({ host: '127.0.0.1', port });
console.log(`Open: ${createLink(ctx, 'setup', null)}`);
