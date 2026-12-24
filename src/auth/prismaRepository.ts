import { PrismaClient } from '@prisma/client';
import type {
  AuthRepository,
  CreateSessionInput,
  CreateUserInput,
  SessionRecord,
  UserRecord,
  UserRole,
} from './repository.js';

export class PrismaAuthRepository implements AuthRepository {
  private readonly prisma: PrismaClient;

  constructor(databaseUrl?: string) {
    this.prisma = new PrismaClient(
      databaseUrl ? { datasources: { db: { url: databaseUrl } } } : undefined
    );
  }

  async findUserByEmail(email: string): Promise<UserRecord | null> {
    const row = await this.prisma.user.findUnique({
      where: { email: email.toLowerCase() },
    });
    if (!row) return null;
    return {
      ...row,
      role: row.role as UserRole,
    };
  }

  async findUserById(id: string): Promise<UserRecord | null> {
    const row = await this.prisma.user.findUnique({ where: { id } });
    if (!row) return null;
    return {
      ...row,
      role: row.role as UserRole,
    };
  }

  async createUser(input: CreateUserInput): Promise<UserRecord> {
    const normalizedEmail = input.email.toLowerCase();
    try {
      const row = await this.prisma.user.create({
        data: {
          email: normalizedEmail,
          name: input.name,
          passwordHash: input.passwordHash,
          role: input.role,
        },
      });
      return {
        ...row,
        role: row.role as UserRole,
      };
    } catch (err: unknown) {
      if (
        typeof err === 'object' &&
        err !== null &&
        'code' in err &&
        (err as { code?: string }).code === 'P2002'
      ) {
        const dup = new Error('Email already registered') as Error & { code?: string };
        dup.code = 'EMAIL_EXISTS';
        throw dup;
      }
      throw err;
    }
  }

  async createSession(input: CreateSessionInput): Promise<SessionRecord> {
    return this.prisma.session.create({
      data: {
        tokenHash: input.tokenHash,
        userId: input.userId,
        expiresAt: input.expiresAt,
      },
    });
  }

  async findSessionByTokenHash(tokenHash: string): Promise<SessionRecord | null> {
    return this.prisma.session.findUnique({ where: { tokenHash } });
  }

  async deleteSessionByTokenHash(tokenHash: string): Promise<void> {
    await this.prisma.session.deleteMany({ where: { tokenHash } });
  }

  async deleteExpiredSessions(now: Date): Promise<void> {
    await this.prisma.session.deleteMany({
      where: { expiresAt: { lte: now } },
    });
  }

  async close(): Promise<void> {
    await this.prisma.$disconnect();
  }
}
