import type { FastifyReply, FastifyRequest } from 'fastify';
import { hashSessionToken } from './password.js';
import {
  type AuthRepository,
  type PublicUser,
  type UserRole,
  toPublicUser,
} from './repository.js';

declare module 'fastify' {
  interface FastifyRequest {
    authUser: PublicUser | null;
    authSessionTokenHash: string | null;
  }
}

export function createSessionHook(authRepo: AuthRepository, cookieName: string) {
  return async function attachSessionUser(request: FastifyRequest): Promise<void> {
    request.authUser = null;
    request.authSessionTokenHash = null;

    const rawToken = request.cookies?.[cookieName];
    if (!rawToken || rawToken.length < 16) return;

    const tokenHash = hashSessionToken(rawToken);
    const session = await authRepo.findSessionByTokenHash(tokenHash);
    if (!session) return;

    if (session.expiresAt.getTime() <= Date.now()) {
      await authRepo.deleteSessionByTokenHash(tokenHash);
      return;
    }

    const user = await authRepo.findUserById(session.userId);
    if (!user) return;

    request.authUser = toPublicUser(user);
    request.authSessionTokenHash = tokenHash;
  };
}

export async function requireAuth(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<void> {
  if (!request.authUser) {
    await reply.code(401).send({ error: 'Authentication required' });
  }
}

export function requireRole(allowedRoles: UserRole[]) {
  return async function enforceRole(
    request: FastifyRequest,
    reply: FastifyReply
  ): Promise<void> {
    if (!request.authUser) {
      await reply.code(401).send({ error: 'Authentication required' });
      return;
    }
    if (!allowedRoles.includes(request.authUser.role)) {
      await reply.code(403).send({ error: 'Insufficient permissions' });
    }
  };
}
