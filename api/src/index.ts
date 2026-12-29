import fastify from "fastify";
import fastifySensible from "@fastify/sensible";
import steelBrowserPlugin from "./steel-browser-plugin.js";
import uiPlugin from "./plugins/ui-plugin.js";
import requestGuard, {
  createRequestChecker,
  requestGuardOptionsFromEnv,
} from "./plugins/request-guard.js";
import { env } from "./env.js";
import { ShutdownReason } from "./services/cdp/plugins/core/base-plugin.js";
import { loggingConfig } from "./config.js";
import { MB } from "./utils/size.js";
import path from "node:path";
import type { Duplex } from "node:stream";

const HOST = process.env.HOST ?? "0.0.0.0";
const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 3000;
const SHUTDOWN_TIMEOUT_MS = 10_000;

export const server = fastify({
  logger: loggingConfig[process.env.NODE_ENV ?? "development"] ?? true,
  trustProxy: true,
  bodyLimit: 100 * MB,
  disableRequestLogging: true,
});

const checkRequest = createRequestChecker(requestGuardOptionsFromEnv(env));

const setupServer = async () => {
  await server.register(requestGuard, { checkRequest });
  await server.register(fastifySensible);

  // Register UI plugin only in production (when we have built UI files)
  if (process.env.NODE_ENV === "production") {
    await server.register(uiPlugin, {
      uiDistPath: path.join(process.cwd(), "ui/dist"),
      uiPrefix: "/ui",
    });
  }

  await server.register(steelBrowserPlugin, {
    verifyUpgrade: (request) => checkRequest(request.headers) === "ok",
    fileStorage: {
      maxSizePerSession: 100 * MB,
    },
    recording: {
      maxBytes: 64 * MB,
    },
  });

  const upgradedSockets = new Set<Duplex>();
  server.server.on("upgrade", (_request, socket) => {
    upgradedSockets.add(socket);
    socket.once("close", () => upgradedSockets.delete(socket));
  });

  server.addHook("preClose", async () => {
    try {
      await server.cdpService.shutdown(ShutdownReason.SESSION_END);
    } finally {
      for (const socket of upgradedSockets) socket.destroy();
    }
  });
};

const startServer = async () => {
  try {
    await setupServer();
    await server.listen({ port: PORT, host: HOST });
  } catch (err) {
    server.log.error(err);
    process.exit(1);
  }
};

let shuttingDown = false;

const shutdown = async (signal: NodeJS.Signals) => {
  if (shuttingDown) return;
  shuttingDown = true;
  server.log.info(`${signal} received, shutting down`);
  setTimeout(() => {
    server.log.error(`Shutdown took longer than ${SHUTDOWN_TIMEOUT_MS}ms, exiting`);
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS).unref();
  try {
    await server.close();
  } catch (err) {
    server.log.error(err);
  }
  process.exit(0);
};

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.on(signal, () => void shutdown(signal));
}

startServer();
