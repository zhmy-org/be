import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { requireAuth } from '../auth/middleware.js';
import {
  generateSessionToken,
  getDummyPasswordHash,
  hashPassword,
  hashSessionToken,
  verifyPassword,
} from '../auth/password.js';
import {
  type AuthRepository,
  type UserRole,
  toPublicUser,
} from '../auth/repository.js';
import { signStatelessSessionToken } from '../auth/statelessToken.js';

const registerSchema = z.object({
  email: z.string().trim().email().max(254),
  password: z.string().min(8).max(128),
  name: z.string().trim().min(1).max(100),
});

const loginSchema = z.object({
  email: z.string().trim().email().max(254),
  password: z.string().min(1).max(128),
});

export interface AuthRoutesOptions {
  authRepo: AuthRepository;
  cookieName: string;
  cookieSecure: boolean;
  sessionTtlHours: number;
  loginRateLimitMax: number;
  registerRateLimitMax: number;
  statelessSecret?: string;
  revokedTokenHashes?: Set<string>;
}

function setSessionCookie(
  reply: FastifyReply,
  cookieName: string,
  rawToken: string,
  ttlHours: number,
  secure: boolean
): void {
  reply.setCookie(cookieName, rawToken, {
    httpOnly: true,
    sameSite: 'lax',
    secure,
    path: '/',
    maxAge: ttlHours * 3600,
  });
}

export async function seedBootstrapUsers(
  authRepo: AuthRepository,
  seeds: Array<{ email: string; password: string; name: string; role: UserRole }>
): Promise<void> {
  for (const seed of seeds) {
    if (!seed.email || !seed.password) continue;
    const existing = await authRepo.findUserByEmail(seed.email);
    if (existing) continue;
    await authRepo.createUser({
      email: seed.email,
      name: seed.name,
      passwordHash: await hashPassword(seed.password),
      role: seed.role,
    });
  }
}

export async function registerAuthRoutes(
  app: FastifyInstance,
  opts: AuthRoutesOptions
): Promise<void> {
  const { authRepo, cookieName, cookieSecure, sessionTtlHours } = opts;

  app.post(
    '/api/v1/auth/register',
    {
      config: {
        rateLimit: {
          max: opts.registerRateLimitMax,
          timeWindow: '1 minute',
        },
      },
    },
    async (request, reply) => {
      const parsed = registerSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: 'Invalid registration payload',
          details: z.flattenError(parsed.error),
        });
      }

      const { email, password, name } = parsed.data;
      let user;
      try {
        user = await authRepo.createUser({
          email,
          name,
          passwordHash: await hashPassword(password),
          role: 'CUSTOMER',
        });
      } catch (err: unknown) {
        if (
          typeof err === 'object' &&
          err !== null &&
          'code' in err &&
          (err as { code?: string }).code === 'EMAIL_EXISTS'
        ) {
          return reply.code(409).send({ error: 'Email already registered' });
        }
        throw err;
      }

      const expiresAt = new Date(Date.now() + sessionTtlHours * 3600 * 1000);
      const rawToken = opts.statelessSecret
        ? signStatelessSessionToken(toPublicUser(user), expiresAt, opts.statelessSecret)
        : generateSessionToken();
      await authRepo.createSession({
        tokenHash: hashSessionToken(rawToken),
        userId: user.id,
        expiresAt,
      });

      setSessionCookie(reply, cookieName, rawToken, sessionTtlHours, cookieSecure);
      return reply.code(201).send({ user: toPublicUser(user) });
    }
  );

  app.post(
    '/api/v1/auth/login',
    {
      config: {
        rateLimit: {
          max: opts.loginRateLimitMax,
          timeWindow: '1 minute',
        },
      },
    },
    async (request, reply) => {
      const parsed = loginSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: 'Invalid login payload',
          details: z.flattenError(parsed.error),
        });
      }

      const { email, password } = parsed.data;
      const user = await authRepo.findUserByEmail(email);
      // Always execute KDF verification (using a dummy hash when user is missing)
      // to eliminate timing side-channel email enumeration (SIG-036).
      const hashToCheck = user ? user.passwordHash : await getDummyPasswordHash();
      const passwordValid = await verifyPassword(password, hashToCheck);

      if (!user || !passwordValid) {
        return reply.code(401).send({ error: 'Invalid credentials' });
      }

      const expiresAt = new Date(Date.now() + sessionTtlHours * 3600 * 1000);
      const rawToken = opts.statelessSecret
        ? signStatelessSessionToken(toPublicUser(user), expiresAt, opts.statelessSecret)
        : generateSessionToken();
      await authRepo.createSession({
        tokenHash: hashSessionToken(rawToken),
        userId: user.id,
        expiresAt,
      });

      setSessionCookie(reply, cookieName, rawToken, sessionTtlHours, cookieSecure);
      return reply.code(200).send({ user: toPublicUser(user) });
    }
  );

  app.post('/api/v1/auth/logout', async (request, reply) => {
    if (request.authSessionTokenHash) {
      await authRepo.deleteSessionByTokenHash(request.authSessionTokenHash);
      opts.revokedTokenHashes?.add(request.authSessionTokenHash);
    }
    reply.clearCookie(cookieName, {
      httpOnly: true,
      sameSite: 'lax',
      secure: cookieSecure,
      path: '/',
    });
    return reply.code(204).send();
  });

  app.get(
    '/api/v1/auth/me',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      return reply.code(200).send({ user: request.authUser });
    }
  );
}
