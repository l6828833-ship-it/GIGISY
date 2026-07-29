/**
 * API entry point.
 */

import { buildServer } from './server.ts';

/**
 * Port resolution, in precedence order.
 *
 * `PORT` comes first because that is what Railway, Render, Fly, Heroku and most
 * other hosts inject, and they route external traffic to it. Reading only
 * `API_PORT` meant the service bound 4000 while the host forwarded to something
 * else — the process starts, the log looks healthy, and every healthcheck fails.
 * That is a worse failure than not starting at all, because nothing in the output
 * says what is wrong.
 */
const port = Number(process.env.PORT ?? process.env.API_PORT ?? 4000);
// 0.0.0.0 rather than localhost: a container-internal bind is unreachable from
// the host's proxy.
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
