import crypto from 'node:crypto';

const ARGON2_MEMORY_KIB = 65536;
const ARGON2_PASSES = 3;
const ARGON2_PARALLELISM = 1;
const ARGON2_TAG_LENGTH = 32;

const SCRYPT_KEY_LENGTH = 32;

interface Argon2Params {
  message: string | Buffer;
  nonce: Buffer;
  parallelism: number;
  tagLength: number;
  memory: number;
  passes: number;
}

type CryptoWithArgon2 = typeof crypto & {
  argon2?: (
    algorithm: 'argon2id' | 'argon2i' | 'argon2d',
    params: Argon2Params,
    callback: (err: Error | null, derivedKey: Buffer) => void
  ) => void;
  argon2Sync?: (algorithm: 'argon2id' | 'argon2i' | 'argon2d', params: Argon2Params) => Buffer;
};

const cryptoApi = crypto as CryptoWithArgon2;

function hasNativeAsyncArgon2(): boolean {
  return typeof cryptoApi.argon2 === 'function';
}

function deriveArgon2Async(params: Argon2Params): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    if (!cryptoApi.argon2) {
      reject(new Error('Native async argon2 unavailable'));
      return;
    }
    cryptoApi.argon2('argon2id', params, (err, key) => {
      if (err) reject(err);
      else resolve(key);
    });
  });
}

function deriveScryptAsync(
  plainPassword: string,
  salt: Buffer,
  keyLength: number
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    crypto.scrypt(plainPassword, salt, keyLength, (err, key) => {
      if (err) reject(err);
      else resolve(key);
    });
  });
}

/**
 * Hashes a password asynchronously off the main Node.js event loop.
 * Uses Argon2id on Node 24.7+ (or async scrypt on older Node 22 runtimes).
 */
export async function hashPassword(plainPassword: string): Promise<string> {
  const salt = crypto.randomBytes(16);

  if (hasNativeAsyncArgon2()) {
    const derived = await deriveArgon2Async({
      message: plainPassword,
      nonce: salt,
      parallelism: ARGON2_PARALLELISM,
      tagLength: ARGON2_TAG_LENGTH,
      memory: ARGON2_MEMORY_KIB,
      passes: ARGON2_PASSES,
    });
    const saltB64 = salt.toString('base64').replace(/=+$/, '');
    const hashB64 = derived.toString('base64').replace(/=+$/, '');
    return `$argon2id$v=19$m=${ARGON2_MEMORY_KIB},t=${ARGON2_PASSES},p=${ARGON2_PARALLELISM}$${saltB64}$${hashB64}`;
  }

  const derived = await deriveScryptAsync(plainPassword, salt, SCRYPT_KEY_LENGTH);
  return `$scrypt$n=16384,r=8,p=1$${salt.toString('base64url')}$${derived.toString('base64url')}`;
}

/**
 * Verifies a password asynchronously off the main Node.js event loop.
 */
export async function verifyPassword(
  plainPassword: string,
  encodedHash: string
): Promise<boolean> {
  if (encodedHash.startsWith('$argon2id$')) {
    if (!hasNativeAsyncArgon2()) {
      return false;
    }
    const parts = encodedHash.split('$');
    if (parts.length !== 6) return false;
    const paramsPart = parts[3];
    const saltB64 = parts[4];
    const expectedB64 = parts[5];

    const paramPairs = new Map<string, number>();
    for (const seg of paramsPart.split(',')) {
      const [k, v] = seg.split('=');
      if (k && v) paramPairs.set(k, Number(v));
    }
    const memory = paramPairs.get('m') ?? ARGON2_MEMORY_KIB;
    const passes = paramPairs.get('t') ?? ARGON2_PASSES;
    const parallelism = paramPairs.get('p') ?? ARGON2_PARALLELISM;

    const salt = Buffer.from(saltB64, 'base64');
    const expected = Buffer.from(expectedB64, 'base64');
    const actual = await deriveArgon2Async({
      message: plainPassword,
      nonce: salt,
      parallelism,
      tagLength: expected.length,
      memory,
      passes,
    });
    if (actual.length !== expected.length) return false;
    return crypto.timingSafeEqual(actual, expected);
  }

  if (encodedHash.startsWith('$scrypt$')) {
    const parts = encodedHash.split('$');
    if (parts.length !== 5) return false;
    const salt = Buffer.from(parts[3], 'base64url');
    const expected = Buffer.from(parts[4], 'base64url');
    const actual = await deriveScryptAsync(plainPassword, salt, expected.length);
    if (actual.length !== expected.length) return false;
    return crypto.timingSafeEqual(actual, expected);
  }

  return false;
}

let cachedDummyHashPromise: Promise<string> | null = null;

/**
 * Returns a valid dummy hash generated once at runtime so login runs the same
 * KDF work whether or not an email exists (prevents timing email enumeration).
 */
export function getDummyPasswordHash(): Promise<string> {
  if (!cachedDummyHashPromise) {
    cachedDummyHashPromise = hashPassword(crypto.randomBytes(24).toString('hex'));
  }
  return cachedDummyHashPromise;
}

export function generateSessionToken(): string {
  return crypto.randomBytes(32).toString('base64url');
}

export function hashSessionToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken).digest('hex');
}
