import crypto from 'node:crypto';
import type {
  AuthRepository,
  CreateSessionInput,
  CreateUserInput,
  SessionRecord,
  UserRecord,
} from './repository.js';

export class MemoryAuthRepository implements AuthRepository {
  private readonly usersById = new Map<string, UserRecord>();
  private readonly userIdByEmail = new Map<string, string>();
  private readonly sessionsByHash = new Map<string, SessionRecord>();

  async findUserByEmail(email: string): Promise<UserRecord | null> {
    const id = this.userIdByEmail.get(email.toLowerCase());
    if (!id) return null;
    return this.usersById.get(id) ?? null;
  }

  async findUserById(id: string): Promise<UserRecord | null> {
    return this.usersById.get(id) ?? null;
  }

  async createUser(input: CreateUserInput): Promise<UserRecord> {
    const normalizedEmail = input.email.toLowerCase();
    if (this.userIdByEmail.has(normalizedEmail)) {
      const err = new Error('Email already registered') as Error & { code?: string };
      err.code = 'EMAIL_EXISTS';
      throw err;
    }
    const now = new Date();
    const record: UserRecord = {
      id: crypto.randomUUID(),
      email: normalizedEmail,
      name: input.name,
      passwordHash: input.passwordHash,
      role: input.role,
      createdAt: now,
      updatedAt: now,
    };
    this.usersById.set(record.id, record);
    this.userIdByEmail.set(normalizedEmail, record.id);
    return record;
  }

  async createSession(input: CreateSessionInput): Promise<SessionRecord> {
    const record: SessionRecord = {
      id: crypto.randomUUID(),
      tokenHash: input.tokenHash,
      userId: input.userId,
      expiresAt: input.expiresAt,
      createdAt: new Date(),
    };
    this.sessionsByHash.set(record.tokenHash, record);
    return record;
  }

  async findSessionByTokenHash(tokenHash: string): Promise<SessionRecord | null> {
    return this.sessionsByHash.get(tokenHash) ?? null;
  }

  async deleteSessionByTokenHash(tokenHash: string): Promise<void> {
    this.sessionsByHash.delete(tokenHash);
  }

  async deleteExpiredSessions(now: Date): Promise<void> {
    for (const [hash, session] of this.sessionsByHash.entries()) {
      if (session.expiresAt.getTime() <= now.getTime()) {
        this.sessionsByHash.delete(hash);
      }
    }
  }
}
