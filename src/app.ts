import compress from '@fastify/compress';
import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import Fastify, { type FastifyInstance } from 'fastify';
import { MemoryAuthRepository } from './auth/memoryRepository.js';
import { createSessionHook } from './auth/middleware.js';
import type { AuthRepository } from './auth/repository.js';
import { loadConfig, type AppConfig } from './config.js';
import { MemoryOrderRepository } from './orders/memoryRepository.js';
import type { OrderRepository } from './orders/repository.js';
import { registerAuthRoutes } from './routes/auth.js';
import { registerMapRoutes } from './routes/maps.js';
import { registerOrderRoutes } from './routes/orders.js';

export interface BuildAppOptions {
  config?: Partial<AppConfig>;
  authRepo?: AuthRepository;
  orderRepo?: OrderRepository;
  offlineMapFallback?: boolean;
  loginRateLimitMax?: number;
  registerRateLimitMax?: number;
  previewRateLimitMax?: number;
  searchRateLimitMax?: number;
  globalRateLimitMax?: number;
  sessionCleanupIntervalMs?: number;
  logger?: boolean;
}

export async function buildApp(options: BuildAppOptions = {}): Promise<FastifyInstance> {
  const baseConfig = loadConfig();
  const config: AppConfig = { ...baseConfig, ...options.config };
  const authRepo: AuthRepository = options.authRepo ?? new MemoryAuthRepository();
  const orderRepo: OrderRepository = options.orderRepo ?? new MemoryOrderRepository();

  const app = Fastify({
    logger: options.logger ?? false,
    trustProxy: config.trustProxy,
    bodyLimit: 1024 * 1024, // 1 MB
  });

  await app.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'none'"],
        frameAncestors: ["'none'"],
      },
    },
    crossOriginResourcePolicy: { policy: 'same-origin' },
  });

  await app.register(compress, {
    global: true,
    threshold: 1024,
  });

  await app.register(cors, {
    origin: config.corsOrigins,
    credentials: true,
  });

  await app.register(cookie);

  await app.register(rateLimit, {
    global: true,
    max: options.globalRateLimitMax ?? 120,
    timeWindow: '1 minute',
  });

  app.addHook('onSend', async (request, reply, payload) => {
    if (request.url.startsWith('/api/') && !reply.getHeader('cache-control')) {
      reply.header('Cache-Control', 'private, no-store');
    }
    return payload;
  });

  const revokedTokenHashes = new Set<string>();
  app.addHook(
    'preHandler',
    createSessionHook(
      authRepo,
      config.sessionCookieName,
      config.sessionSecret,
      revokedTokenHashes
    )
  );

  // Periodically prune expired sessions (SIG-036)
  const cleanupMs = options.sessionCleanupIntervalMs ?? 15 * 60 * 1000;
  const cleanupTimer =
    cleanupMs > 0
      ? globalThis.setInterval(() => {
          void authRepo.deleteExpiredSessions(new Date()).catch(() => undefined);
          if (revokedTokenHashes.size > 10000) {
            revokedTokenHashes.clear();
          }
        }, cleanupMs)
      : null;
  cleanupTimer?.unref();

  const buildHealthPayload = () => ({
    status: 'ok',
    service: 'zhmy-be',
    store: config.authStore,
    modules: ['auth', 'maps', 'orders'],
  });

  app.get('/health', async () => buildHealthPayload());
  app.get('/api/v1/health', async () => buildHealthPayload());

  await registerAuthRoutes(app, {
    authRepo,
    cookieName: config.sessionCookieName,
    cookieSecure: config.cookieSecure,
    sessionTtlHours: config.sessionTtlHours,
    loginRateLimitMax: options.loginRateLimitMax ?? 10,
    registerRateLimitMax: options.registerRateLimitMax ?? 10,
    statelessSecret: config.sessionSecret,
    revokedTokenHashes,
  });

  await registerMapRoutes(app, {
    previewRateLimitMax: options.previewRateLimitMax ?? 60,
    searchRateLimitMax: options.searchRateLimitMax ?? 20,
    offlineMapFallback: options.offlineMapFallback ?? false,
  });

  await registerOrderRoutes(app, {
    orderRepo,
    storeName: config.authStore,
  });

  app.addHook('onClose', async () => {
    if (cleanupTimer) globalThis.clearInterval(cleanupTimer);
    if (authRepo.close) {
      await authRepo.close();
    }
    if (orderRepo.close) {
      await orderRepo.close();
    }
  });

  return app;
}
