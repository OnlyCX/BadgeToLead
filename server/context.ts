import type { Config } from './config.ts';
import type { Db } from './db.ts';
import { randomToken } from './crypto.ts';

/** Everything the routes and the worker share. */
export type Context = {
  config: Config;
  db: Db;
  /** Changes whenever visible data changes, so clients can poll cheaply. */
  rev: () => string;
  bump: () => void;
  /** Tells the worker that a job may be due. */
  wake: () => void;
  log: (message: string, extra?: Record<string, unknown>) => void;
};

export function createContext(config: Config, db: Db, log: Context['log'] = () => {}): Context {
  const epoch = randomToken(6);
  let counter = 0;
  return { config, db, log, rev: () => `${epoch}.${counter}`, bump: () => void counter++, wake: () => {} };
}

/** An error the client may see. `code` is translated in the browser. */
export class ApiError extends Error {
  statusCode: number;
  code: string;
  detail: string;
  constructor(statusCode: number, code: string, detail = '') {
    super(code);
    this.statusCode = statusCode;
    this.code = code;
    this.detail = detail;
  }
}
