import { backup } from 'node:sqlite';
import { join } from 'node:path';
import { createLink, hasAdmin } from './auth.ts';
import { loadConfig } from './config.ts';
import { createContext } from './context.ts';
import { openDb } from './db.ts';

/** Commands for the server's own administrator. Whoever can run them already controls the machine. */
const [command, argument = ''] = process.argv.slice(2);
const config = loadConfig();
const db = openDb(config);
const ctx = createContext(config, db);

if (command === 'setup-link') {
  if (hasAdmin(db)) {
    console.error('There is already an admin. For a lost passkey use: admin-link');
    process.exitCode = 2;
  } else console.log(createLink(ctx, 'setup', null));
} else if (command === 'admin-link') {
  const admins = db.prepare("SELECT id, name, email FROM users WHERE role = 'admin' ORDER BY created_at").all() as { id: string; name: string; email: string }[];
  const admin = argument ? admins.find((user) => user.email === argument || user.name === argument) : admins.length === 1 ? admins[0] : undefined;
  if (admin) {
    db.prepare('UPDATE users SET blocked = 0 WHERE id = ?').run(admin.id);
    console.log(createLink(ctx, 'invite', admin.id));
  } else {
    console.error(admins.length ? `Which admin? Add the name or email: ${admins.map((user) => user.name).join(', ')}` : 'There is no admin yet. Use: setup-link');
    process.exitCode = 2;
  }
} else if (command === 'backup') {
  // A consistent copy, even while the app is running.
  const file = join(config.dataDir, 'backup.db');
  await backup(db, file);
  console.log(file);
} else {
  console.error('Commands: setup-link | admin-link [name or email] | backup');
  process.exitCode = 1;
}
db.close();
