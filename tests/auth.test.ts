import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { MemoryAuthRepository } from '../src/auth/memoryRepository.js';

function extractCookie(setCookieHeader: string | string[] | undefined): string {
  const raw = Array.isArray(setCookieHeader) ? setCookieHeader[0] : setCookieHeader;
  if (!raw) return '';
  return raw.split(';')[0];
}

describe('Auth, RBAC & security headers', () => {
  it('returns healthy status from /health with helmet security headers', async () => {
    const app = await buildApp({ authRepo: new MemoryAuthRepository() });
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'ok', service: 'zhmy-be' });
    // @fastify/helmet headers (SIG-032)
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['content-security-policy']).toContain("default-src 'none'");
    await app.close();
  });

  it('registers CUSTOMER with portable Argon2id/scrypt hash, HttpOnly cookie, /me, duplicate 409, and logout', async () => {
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

    // Portable assertion for Node 24+ ($argon2id$) and Node 22 fallback ($scrypt$) (SIG-033)
    const stored = await repo.findUserByEmail('buyer@example.com');
    expect(stored).not.toBeNull();
    expect(stored!.passwordHash).toMatch(/^\$(argon2id|scrypt)\$/);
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

  it('enforces global rate limit across unthrottled routes like /health', async () => {
    const app = await buildApp({
      authRepo: new MemoryAuthRepository(),
      globalRateLimitMax: 2,
    });

    expect((await app.inject({ method: 'GET', url: '/health' })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/health' })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/health' })).statusCode).toBe(429);

    await app.close();
  });

  it('avoids instant timing short-circuit when logging in with unknown email (SIG-036)', async () => {
    const repo = new MemoryAuthRepository();
    const app = await buildApp({ authRepo: repo });

    await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        email: 'real@example.com',
        password: 'RealPassword123!',
        name: 'Real User',
      },
    });

    // Warm dummy hash cache once so comparison measures KDF vs KDF
    await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'warm@example.com', password: 'wrong' },
    });

    const t0 = performance.now();
    const missingRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'unknown@example.com', password: 'wrong' },
    });
    const missingMs = performance.now() - t0;

    const t1 = performance.now();
    const realRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'real@example.com', password: 'wrong' },
    });
    const realMs = performance.now() - t1;

    expect(missingRes.statusCode).toBe(401);
    expect(realRes.statusCode).toBe(401);
    // Both paths should take roughly similar KDF time (not 300x faster!)
    expect(missingMs).toBeGreaterThan(20);
    expect(realMs / Math.max(1, missingMs)).toBeLessThan(5);

    await app.close();
  });

  it('exposes /api/v1/health with modules and private no-store cache headers', async () => {
    const app = await buildApp({
      config: { authStore: 'memory' },
    });

    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/health',
    });

    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(res.json()).toEqual({
      status: 'ok',
      service: 'zhmy-be',
      store: 'memory',
      modules: ['auth', 'maps', 'orders'],
    });

    await app.close();
  });

  it('supports Firebase Hosting __session cookie round-trip auth with private no-store', async () => {
    const app = await buildApp({
      config: {
        sessionCookieName: '__session',
        cookieSecure: false,
      },
    });

    const reg = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        email: 'firebase@example.com',
        password: 'StrongPassword123!',
        name: 'Firebase User',
      },
    });
    expect(reg.statusCode).toBe(201);
    expect(reg.headers['cache-control']).toBe('private, no-store');
    const setCookieHeader = reg.headers['set-cookie'];
    const rawCookie = Array.isArray(setCookieHeader) ? setCookieHeader[0] : String(setCookieHeader ?? '');
    expect(rawCookie.startsWith('__session=')).toBe(true);
    const cookiePair = rawCookie.split(';')[0];

    const me = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { cookie: cookiePair },
    });
    expect(me.statusCode).toBe(200);
    expect(me.headers['cache-control']).toBe('private, no-store');
    expect(me.json().user.email).toBe('firebase@example.com');

    const logout = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/logout',
      headers: { cookie: cookiePair },
    });
    expect(logout.statusCode).toBe(204);
    const logoutCookie = Array.isArray(logout.headers['set-cookie'])
      ? logout.headers['set-cookie'][0]
      : String(logout.headers['set-cookie'] ?? '');
    expect(logoutCookie.startsWith('__session=')).toBe(true);

    const meAfter = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { cookie: cookiePair },
    });
    expect(meAfter.statusCode).toBe(401);

    await app.close();
  });

  it('keeps sessions valid across fresh Cloud Run instances via HMAC-signed stateless tokens while rejecting tampering and logout replays', async () => {
    const sharedSecret = 'test-stateless-secret-value-123456';
    const app1 = await buildApp({
      authRepo: new MemoryAuthRepository(),
      config: {
        sessionCookieName: '__session',
        sessionSecret: sharedSecret,
        cookieSecure: false,
      },
    });
    const app2 = await buildApp({
      authRepo: new MemoryAuthRepository(),
      config: {
        sessionCookieName: '__session',
        sessionSecret: sharedSecret,
        cookieSecure: false,
      },
    });

    try {
      const reg = await app1.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: {
          email: 'multi@example.com',
          password: 'StrongPassword123!',
          name: 'Multi Instance User',
        },
      });
      expect(reg.statusCode).toBe(201);
      const cookiePair = extractCookie(reg.headers['set-cookie']);
      expect(cookiePair.startsWith('__session=v1.')).toBe(true);

      // Fresh empty instance accepts the signed cookie
      const meOnApp2 = await app2.inject({
        method: 'GET',
        url: '/api/v1/auth/me',
        headers: { cookie: cookiePair },
      });
      expect(meOnApp2.statusCode).toBe(200);
      expect(meOnApp2.json().user).toMatchObject({
        email: 'multi@example.com',
        name: 'Multi Instance User',
        role: 'CUSTOMER',
      });

      // Tampering with signature or payload is rejected with 401
      const lastChar = cookiePair[cookiePair.length - 1];
      const flipped = lastChar === 'A' ? 'B' : 'A';
      const tampered = cookiePair.slice(0, -1) + flipped;
      const tamperedRes = await app2.inject({
        method: 'GET',
        url: '/api/v1/auth/me',
        headers: { cookie: tampered },
      });
      expect(tamperedRes.statusCode).toBe(401);

      // Logout on app2 revokes token hash so replay on app2 returns 401
      const logoutRes = await app2.inject({
        method: 'POST',
        url: '/api/v1/auth/logout',
        headers: { cookie: cookiePair },
      });
      expect(logoutRes.statusCode).toBe(204);

      const replayRes = await app2.inject({
        method: 'GET',
        url: '/api/v1/auth/me',
        headers: { cookie: cookiePair },
      });
      expect(replayRes.statusCode).toBe(401);
    } finally {
      await app1.close();
      await app2.close();
    }
  });
});
