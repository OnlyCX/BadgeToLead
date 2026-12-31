import Fastify, { type FastifyError } from 'fastify';
import cookie from '@fastify/cookie';
import helmet from '@fastify/helmet';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import serveStatic from '@fastify/static';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { authRoutes, guard, userRoutes } from './auth.ts';
import { ApiError, type Context } from './context.ts';
import { leadRoutes } from './leads.ts';
import { manageRoutes } from './manage.ts';
import { providerRoutes } from './providers.ts';

const MB = 1024 * 1024;

export async function buildApp(ctx: Context) {
  const app = Fastify({ logger: false, // Exactly one proxy (Caddy) sits in front.
    trustProxy: ctx.config.trustProxy ? (_address, hop) => hop === 0 : false, bodyLimit: MB, requestTimeout: 120_000 });

  app.setErrorHandler((error: FastifyError | ApiError, request, reply) => {
    const status = error.statusCode ?? 500;
    if (status >= 500 && !(error instanceof ApiError)) ctx.log('request failed', { method: request.method, route: request.routeOptions.url, error: error.message });
    const code = error instanceof ApiError ? error.code : status === 429 ? 'too_many' : status === 413 ? 'too_large' : status < 500 ? 'bad_request' : 'server';
    return reply.code(status).send({ error: code });
  });

  await app.register(helmet, {
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'none'"], scriptSrc: ["'self'"], styleSrc: ["'self'"], imgSrc: ["'self'", 'blob:', 'data:'], fontSrc: ["'self'"], mediaSrc: ["'self'", 'blob:'],
        connectSrc: ["'self'"], manifestSrc: ["'self'"], workerSrc: ["'self'"], baseUri: ["'none'"], formAction: ["'none'"], frameAncestors: ["'none'"],
      },
    },
    strictTransportSecurity: ctx.config.secure ? { maxAge: 31_536_000, includeSubDomains: false } : false,
    referrerPolicy: { policy: 'no-referrer' },
  });
  app.addHook('onRequest', async (request, reply) => {
    reply.header('permissions-policy', 'camera=(self), microphone=(self), geolocation=(), publickey-credentials-get=(self), publickey-credentials-create=(self)');
    if (request.routeOptions.url?.startsWith('/api/')) reply.header('cache-control', 'no-store');
  });
  await app.register(cookie);
  await app.register(rateLimit, { global: true, max: 600, timeWindow: 60_000,
    // A whole team can sit behind one address at a fair, so signed-in people are counted one by one.
    keyGenerator: (request) => request.user?.id ?? request.ip });
  await app.register(multipart, { limits: { fileSize: 15 * MB, files: 2, fields: 16, fieldSize: 50_000, parts: 20 } });
  app.addHook('onRequest', guard(ctx));

  app.get('/api/health', { config: { public: true } }, async () => {
    ctx.db.prepare('SELECT 1').get();
    return { ok: true };
  });
  authRoutes(app, ctx);
  userRoutes(app, ctx);
  leadRoutes(app, ctx);
  manageRoutes(app, ctx);
  providerRoutes(app, ctx);
  app.all('/api/*', async () => {
    throw new ApiError(404, 'not_found');
  });

  const root = fileURLToPath(new URL('../dist', import.meta.url));
  if (existsSync(root)) {
    await app.register(serveStatic, {
      root, cacheControl: false,
      setHeaders: (reply, path) => {
        reply.header('cache-control', path.includes('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache');
      },
    });
    app.setNotFoundHandler((request, reply) => {
      if (request.method !== 'GET' || /\.\w+$/.test(request.url.split('?')[0]!)) return reply.code(404).send({ error: 'not_found' });
      return reply.sendFile('index.html');
    });
  }
  return app;
}
