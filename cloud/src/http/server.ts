import fastifyStatic from '@fastify/static';
import Fastify, { LogController, type FastifyInstance } from 'fastify';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { config } from '../config.js';
import { ApiError } from '../rooms.js';
import { CommandError, HostKeyChangedError } from '../ssh.js';
import { adminRoutes } from './admin.js';
import { HttpError, identify } from './auth.js';
import { publicRoutes } from './public.js';

const uiDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../ui');

export async function buildServer(opts: { logger?: boolean } = {}): Promise<FastifyInstance> {
  const app = Fastify({
    logger: opts.logger === false ? false : { level: config.logLevel, redact: ['req.headers.authorization', 'req.headers.cookie', 'req.headers["x-api-key"]'] },
    trustProxy: config.trustProxy,
    bodyLimit: 1024 * 1024,
    logController: new LogController({ disableRequestLogging: true }),
  });

  // JSON: keep the raw text too (webhook signatures are over the exact bytes).
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    (req as typeof req & { rawBody?: string }).rawBody = body as string;
    if (!body) return done(null, {});
    try {
      done(null, JSON.parse(body as string));
    } catch {
      done(new HttpError(400, 'Body is not valid JSON'), undefined);
    }
  });
  // Release archives stream straight to disk.
  app.addContentTypeParser(['application/gzip', 'application/x-gzip', 'application/octet-stream'], (_req, payload, done) => done(null, payload));

  app.addHook('onRequest', async (req, reply) => {
    identify(req);
    reply.header('x-content-type-options', 'nosniff');
    reply.header('referrer-policy', 'no-referrer');
    reply.header('x-frame-options', 'DENY');
    if (!req.url.startsWith('/v1/') && !req.url.startsWith('/hooks/')) {
      reply.header('content-security-policy', "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    }
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof ApiError) return reply.code(err.status).send({ error: err.code, message: err.message });
    if (err instanceof HttpError) return reply.code(err.status).send({ error: err.message });
    if (err instanceof z.ZodError) {
      const message = err.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ');
      return reply.code(400).send(req.url.startsWith('/v1/') ? { error: 'bad_request', message } : { error: message });
    }
    if (err instanceof HostKeyChangedError || err instanceof CommandError) return reply.code(502).send({ error: err.message });
    const status = (err as { statusCode?: number }).statusCode ?? 500;
    if (status >= 500) {
      req.log.error(err);
      // Operational errors from jobs/integrations carry a readable message; show it to signed-in staff.
      return reply.code(500).send({ error: req.principal ? (err as Error).message : 'Something went wrong' });
    }
    return reply.code(status).send({ error: (err as Error).message });
  });

  app.get('/healthz', async () => ({ ok: true }));

  publicRoutes(app);
  adminRoutes(app);

  await app.register(fastifyStatic, { root: uiDir, prefix: '/', index: ['index.html'], wildcard: false, cacheControl: false, setHeaders: (res, file) => {
    // Revalidate every time (ETag): after an update nobody runs an old UI against a new API.
    res.setHeader('cache-control', 'no-cache');
  } });

  app.setNotFoundHandler((req, reply) => {
    if (req.url.startsWith('/api/') || req.url.startsWith('/v1/') || req.url.startsWith('/hooks/')) return reply.code(404).send({ error: 'Not found' });
    return reply.sendFile('index.html');
  });

  return app;
}
