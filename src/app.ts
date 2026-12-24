import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import Fastify, { type FastifyInstance } from 'fastify';
import { MemoryAuthRepository } from './auth/memoryRepository.js';
import { createSessionHook } from './auth/middleware.js';
import type { AuthRepository } from './auth/repository.js';
import { loadConfig, type AppConfig } from './config.js';
import { registerAuthRoutes } from './routes/auth.js';
import { registerMapRoutes } from './routes/maps.js';

export interface BuildAppOptions {
  config?: Partial<AppConfig>;
  authRepo?: AuthRepository;
  offlineMapFallback?: boolean;
  loginRateLimitMax?: number;
  registerRateLimitMax?: number;
  previewRateLimitMax?: number;
  logger?: boolean;
}

export async function buildApp(options: BuildAppOptions = {}): Promise<FastifyInstance> {
  const baseConfig = loadConfig();
  const config: AppConfig = { ...baseConfig, ...options.config };
  const authRepo: AuthRepository = options.authRepo ?? new MemoryAuthRepository();

  const app = Fastify({
    logger: options.logger ?? false,
    bodyLimit: 1024 * 1024, // 1 MB
  });

  await app.register(cors, {
    origin: config.corsOrigins,
    credentials: true,
  });

  await app.register(cookie);

  await app.register(rateLimit, {
    global: false,
  });

  app.addHook('preHandler', createSessionHook(authRepo, config.sessionCookieName));

  app.get('/health', async () => ({
    status: 'ok',
    service: 'zhmy-be',
    store: config.authStore,
  }));

  await registerAuthRoutes(app, {
    authRepo,
    cookieName: config.sessionCookieName,
    cookieSecure: config.cookieSecure,
    sessionTtlHours: config.sessionTtlHours,
    loginRateLimitMax: options.loginRateLimitMax ?? 10,
    registerRateLimitMax: options.registerRateLimitMax ?? 10,
  });

  await registerMapRoutes(app, {
    previewRateLimitMax: options.previewRateLimitMax ?? 30,
    offlineMapFallback: options.offlineMapFallback ?? false,
  });

  app.addHook('onClose', async () => {
    if (authRepo.close) {
      await authRepo.close();
    }
  });

  return app;
}
