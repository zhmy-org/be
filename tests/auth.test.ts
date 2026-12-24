import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { MemoryAuthRepository } from '../src/auth/memoryRepository.js';

function extractCookie(setCookieHeader: string | string[] | undefined): string {
  const raw = Array.isArray(setCookieHeader) ? setCookieHeader[0] : setCookieHeader;
  if (!raw) return '';
  return raw.split(';')[0];
}

describe('Auth & RBAC routes', () => {
  it('returns healthy status from /health', async () => {
    const app = await buildApp({ authRepo: new MemoryAuthRepository() });
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'ok', service: 'zhmy-be' });
    await app.close();
  });

  it('registers CUSTOMER with Argon2id hash, enforces HttpOnly cookie, /me, duplicate 409, and logout', async () => {
    const repo = new MemoryAuthRepository();
    const app = await buildApp({ authRepo: repo });

    const unauthMe = await app.inject({ method: 'GET', url: '/api/v1/auth/me' });
    expect(unauthMe.statusCode).toBe(401);

    const reg = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        email: 'buyer@example.com',
        password: 'StrongPassword123!',
        name: 'Ana Kupac',
      },
    });
    expect(reg.statusCode).toBe(201);
    const body = reg.json() as { user: { email: string; role: string; name: string } };
    expect(body.user.email).toBe('buyer@example.com');
    expect(body.user.role).toBe('CUSTOMER');
    expect(body.user.name).toBe('Ana Kupac');

    const rawSetCookie = String(reg.headers['set-cookie']);
    expect(rawSetCookie.toLowerCase()).toContain('httponly');
    expect(rawSetCookie.toLowerCase()).toContain('samesite=lax');
    const cookie = extractCookie(reg.headers['set-cookie']);
    expect(cookie.startsWith('zmi_session=')).toBe(true);

    // Stored hash must use Argon2id (never plaintext)
    const stored = await repo.findUserByEmail('buyer@example.com');
    expect(stored).not.toBeNull();
    expect(stored!.passwordHash.startsWith('$argon2id$')).toBe(true);
    expect(stored!.passwordHash).not.toContain('StrongPassword123!');

    // Duplicate registration returns 409
    const dup = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        email: 'buyer@example.com',
        password: 'AnotherPassword123!',
        name: 'Duplicate',
      },
    });
    expect(dup.statusCode).toBe(409);

    // /me succeeds with session cookie
    const me = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { cookie },
    });
    expect(me.statusCode).toBe(200);
    expect((me.json() as { user: { email: string } }).user.email).toBe('buyer@example.com');

    // Logout revokes session
    const logout = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/logout',
      headers: { cookie },
    });
    expect(logout.statusCode).toBe(204);

    const meAfterLogout = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { cookie },
    });
    expect(meAfterLogout.statusCode).toBe(401);

    await app.close();
  });

  it('rate-limits brute-force login attempts with 429', async () => {
    const app = await buildApp({
      authRepo: new MemoryAuthRepository(),
      loginRateLimitMax: 3,
    });

    for (let i = 0; i < 3; i++) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { email: 'nope@example.com', password: 'wrong' },
      });
      expect(res.statusCode).toBe(401);
    }

    const blocked = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'nope@example.com', password: 'wrong' },
    });
    expect(blocked.statusCode).toBe(429);

    await app.close();
  });
});
