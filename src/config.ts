export type AuthStoreMode = 'memory' | 'prisma';

export interface AppConfig {
  port: number;
  host: string;
  corsOrigins: string[];
  trustProxy: boolean | string | string[];
  authStore: AuthStoreMode;
  databaseUrl: string;
  sessionCookieName: string;
  sessionTtlHours: number;
  sessionSecret: string;
  cookieSecure: boolean;
  seedAdminEmail: string;
  seedAdminPassword: string;
  seedOperatorEmail: string;
  seedOperatorPassword: string;
  seedCustomerEmail: string;
  seedCustomerPassword: string;
  disableDevSeed: boolean;
}

function parseBool(value: string | undefined, fallback: boolean): boolean {
  if (!value) return fallback;
  return value.toLowerCase() === 'true' || value === '1';
}

function parseTrustProxy(value: string | undefined): boolean | string | string[] {
  const trimmed = value?.trim();
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();
  if (lower === 'true') return true;
  if (lower === 'false') return false;
  if (trimmed.includes(',')) {
    return trimmed
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return trimmed;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const databaseUrl = env.DATABASE_URL?.trim() ?? '';
  const rawStore = env.AUTH_STORE?.trim().toLowerCase();
  const authStore: AuthStoreMode =
    rawStore === 'prisma'
      ? 'prisma'
      : rawStore === 'memory'
        ? 'memory'
        : databaseUrl.length > 0
          ? 'prisma'
          : 'memory';

  const corsRaw = env.CORS_ORIGIN?.trim() || 'http://localhost:5173';
  const corsOrigins = corsRaw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const explicitSecret = env.SESSION_SECRET?.trim() ?? '';
  const sessionSecret =
    explicitSecret ||
    (authStore === 'memory'
      ? `zhmy-mem-v1:${env.SEED_ADMIN_PASSWORD ?? 'dev-default-key'}`
      : '');

  return {
    port: Number(env.PORT) || 4000,
    host: env.HOST?.trim() || '127.0.0.1',
    corsOrigins,
    trustProxy: parseTrustProxy(env.TRUST_PROXY),
    authStore,
    databaseUrl,
    sessionCookieName: env.SESSION_COOKIE_NAME?.trim() || 'zmi_session',
    sessionTtlHours: Math.max(1, Number(env.SESSION_TTL_HOURS) || 168),
    sessionSecret,
    cookieSecure: parseBool(env.COOKIE_SECURE, false),
    seedAdminEmail: env.SEED_ADMIN_EMAIL?.trim() ?? '',
    seedAdminPassword: env.SEED_ADMIN_PASSWORD ?? '',
    seedOperatorEmail: env.SEED_OPERATOR_EMAIL?.trim() ?? '',
    seedOperatorPassword: env.SEED_OPERATOR_PASSWORD ?? '',
    seedCustomerEmail: env.SEED_CUSTOMER_EMAIL?.trim() ?? '',
    seedCustomerPassword: env.SEED_CUSTOMER_PASSWORD ?? '',
    disableDevSeed: parseBool(env.DISABLE_DEV_SEED, false),
  };
}
