import { buildApp } from './app.ts';
import { loadConfig } from './config.ts';
import { createContext } from './context.ts';
import { openDb } from './db.ts';
import { startWorker } from './worker.ts';

const config = loadConfig();
const db = openDb(config);
const ctx = createContext(config, db, (message, extra) => console.log(JSON.stringify({ time: new Date().toISOString(), message, ...extra })));
const app = await buildApp(ctx);
const worker = startWorker(ctx);
await app.listen({ host: config.host, port: config.port });
ctx.log('BadgeToLead is running', { origin: config.origin });

let stopping = false;
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, async () => {
    if (stopping) return;
    stopping = true;
    await app.close();
    await worker.stop();
    db.close();
    process.exit(0);
  });
}
