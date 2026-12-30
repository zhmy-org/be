import { createHmac, timingSafeEqual } from 'node:crypto';
import type { PublicUser, UserRole } from './repository.js';

const VALID_ROLES = new Set<UserRole>(['CUSTOMER', 'OPERATOR', 'ADMIN']);

export function signStatelessSessionToken(
  user: PublicUser,
  expiresAt: Date,
  secret: string
): string {
  const payload = {
    sub: user.id,
    email: user.email,
    name: user.name,
    role: user.role,
    createdAt: user.createdAt,
    exp: expiresAt.getTime(),
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = createHmac('sha256', secret)
    .update(`v1.${payloadB64}`)
    .digest('base64url');
  return `v1.${payloadB64}.${sig}`;
}

export function verifyStatelessSessionToken(
  rawToken: string,
  secret: string
): { user: PublicUser; expiresAt: Date } | null {
  if (!secret || !rawToken) return null;
  const parts = rawToken.split('.');
  if (parts.length !== 3 || parts[0] !== 'v1') return null;

  const payloadB64 = parts[1];
  const sig = parts[2];
  if (!payloadB64 || !sig) return null;

  const expectedSig = createHmac('sha256', secret)
    .update(`v1.${payloadB64}`)
    .digest('base64url');

  const sigBuf = Buffer.from(sig, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  if (sigBuf.length !== expectedBuf.length || !timingSafeEqual(sigBuf, expectedBuf)) {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch {
    return null;
  }

  if (typeof parsed !== 'object' || parsed === null) return null;
  const obj = parsed as Record<string, unknown>;
  const sub = obj.sub;
  const email = obj.email;
  const name = obj.name;
  const role = obj.role;
  const createdAt = obj.createdAt;
  const exp = obj.exp;

  if (typeof sub !== 'string' || sub.length === 0) return null;
  if (typeof email !== 'string' || email.length === 0) return null;
  if (typeof name !== 'string') return null;
  if (typeof role !== 'string' || !VALID_ROLES.has(role as UserRole)) return null;
  if (typeof createdAt !== 'string' || createdAt.length === 0) return null;
  if (typeof exp !== 'number' || !Number.isFinite(exp) || exp <= Date.now()) return null;

  return {
    user: {
      id: sub,
      email,
      name,
      role: role as UserRole,
      createdAt,
    },
    expiresAt: new Date(exp),
  };
}
