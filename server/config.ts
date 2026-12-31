import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

export type Config = {
  origin: string;
  rpId: string;
  secure: boolean;
  dataDir: string;
  host: string;
  port: number;
  secretKey: Buffer;
  trustProxy: boolean;
  whisperUrl: string;
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const origin = new URL(env.BADGETOLEAD_ORIGIN ?? 'http://localhost:3000');
  // Passkeys and secure cookies need HTTPS. Plain HTTP is only for local development.
  if (origin.protocol !== 'https:' && origin.hostname !== 'localhost') {
    throw new Error('BADGETOLEAD_ORIGIN must start with https:// (http is only allowed for localhost)');
  }
  const secretKey = Buffer.from(env.BADGETOLEAD_SECRET_KEY ?? '', 'base64');
  if (secretKey.length !== 32) {
    throw new Error('BADGETOLEAD_SECRET_KEY must be 32 random bytes in base64: openssl rand -base64 32');
  }
  const dataDir = resolve(env.BADGETOLEAD_DATA ?? './data');
  process.umask(0o077);
  for (const dir of ['photos', 'audio']) mkdirSync(join(dataDir, dir), { recursive: true });
  return {
    origin: origin.origin,
    rpId: origin.hostname,
    secure: origin.protocol === 'https:',
    dataDir,
    host: env.HOST ?? '127.0.0.1',
    port: Number(env.PORT ?? 3000),
    secretKey,
    trustProxy: env.BADGETOLEAD_TRUST_PROXY === '1',
    whisperUrl: env.BADGETOLEAD_WHISPER_URL ?? '',
  };
}
