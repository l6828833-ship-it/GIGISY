/**
 * API entry point.
 */

import { buildServer } from './server.ts';

const port = Number(process.env.API_PORT ?? 4000);
const host = process.env.API_HOST ?? '0.0.0.0';

const app = await buildServer();

try {
  await app.listen({ port, host });
  app.log.info(
    { port, host, metrics: `http://localhost:${port}/metrics` },
    'Artisan Forge API listening.',
  );
} catch (err) {
  app.log.error(err, 'Failed to start the API.');
  process.exit(1);
}

// Graceful shutdown so in-flight SSE connections and the Prisma pool close cleanly.
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    app.log.info({ signal }, 'Shutting down the API.');
    void app.close().then(() => process.exit(0));
  });
}
