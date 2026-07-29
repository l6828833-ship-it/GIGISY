/**
 * Prisma client singleton.
 *
 * The global cache is not a style preference: Next.js dev-mode hot reload
 * re-evaluates modules on every edit, and a fresh PrismaClient per reload
 * exhausts Postgres connections within a few minutes of normal work.
 */

import { PrismaClient } from '../generated/client/index.js';

declare global {
  // eslint-disable-next-line no-var
  var __artisanForgePrisma: PrismaClient | undefined;
}

export function createPrismaClient(): PrismaClient {
  return new PrismaClient({
    log:
      process.env.NODE_ENV === 'development'
        ? ['warn', 'error']
        : ['error'],
  });
}

export const prisma: PrismaClient =
  globalThis.__artisanForgePrisma ?? createPrismaClient();

if (process.env.NODE_ENV !== 'production') {
  globalThis.__artisanForgePrisma = prisma;
}

export type { PrismaClient };
export * from '../generated/client/index.js';
