import { buildApp } from './app.js';
import { MemoryAuthRepository } from './auth/memoryRepository.js';
import { PrismaAuthRepository } from './auth/prismaRepository.js';
import { loadConfig } from './config.js';
import { MemoryOrderRepository } from './orders/memoryRepository.js';
import { PrismaOrderRepository } from './orders/prismaRepository.js';
import { seedBootstrapUsers } from './routes/auth.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const authRepo =
    config.authStore === 'prisma'
      ? new PrismaAuthRepository(config.databaseUrl)
      : new MemoryAuthRepository();
  const orderRepo =
    config.authStore === 'prisma'
      ? new PrismaOrderRepository(config.databaseUrl)
      : new MemoryOrderRepository();

  await seedBootstrapUsers(authRepo, [
    {
      email: config.seedAdminEmail,
      password: config.seedAdminPassword,
      name: 'Workshop Admin',
      role: 'ADMIN',
    },
    {
      email: config.seedOperatorEmail,
      password: config.seedOperatorPassword,
      name: 'Workshop Operator',
      role: 'OPERATOR',
    },
  ]);

  const app = await buildApp({
    config,
    authRepo,
    orderRepo,
    logger: true,
  });

  await app.listen({ port: config.port, host: config.host });
}

main().catch((err) => {
  console.error('Failed to start zhmy-be:', err);
  process.exit(1);
});
