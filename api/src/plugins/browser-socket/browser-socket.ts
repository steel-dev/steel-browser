import { type FastifyInstance, type FastifyPluginAsync } from "fastify";
import fp from "fastify-plugin";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer } from "ws";
import { WebSocketRegistryService } from "../../services/websocket-registry.service.js";
import { WebSocketHandler, WebSocketHandlerContext } from "../../types/websocket.js";
import { defaultHandlers } from "./handlers/index.js";

export interface BrowserSocketOptions {
  customHandlers?: WebSocketHandler[];
  verifyUpgrade?: (request: IncomingMessage) => boolean;
}

// WebSocket server instance
const wss = new WebSocketServer({ noServer: true });

// The Host header and request-target are client-controlled, so never let them throw here.
export function parseUpgradeParams(url: string): Record<string, string> | null {
  try {
    return Object.fromEntries(new URL(url || "", "http://localhost").searchParams.entries());
  } catch {
    return null;
  }
}

function rejectUpgrade(socket: Duplex, status: string) {
  if (socket.destroyed || !socket.writable) {
    socket.destroy();
    return;
  }
  try {
    socket.end(`HTTP/1.1 ${status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`, () =>
      socket.destroy(),
    );
    // Ensure the socket cannot linger if the peer never reads the response.
    setTimeout(() => socket.destroy(), 1000).unref();
  } catch {
    socket.destroy();
  }
}

const browserWebSocket: FastifyPluginAsync<BrowserSocketOptions> = async (
  fastify: FastifyInstance,
  options: BrowserSocketOptions,
) => {
  if (!fastify.cdpService.isRunning()) {
    fastify.log.info("Launching browser...");
    await fastify.cdpService.launch();
    fastify.log.info("Browser launched successfully");
  }

  const registry = new WebSocketRegistryService();

  defaultHandlers.forEach((handler) => {
    registry.registerHandler(handler);
  });

  if (options.customHandlers) {
    options.customHandlers.forEach((handler) => {
      registry.registerHandler(handler);
    });
  }

  fastify.decorate("webSocketRegistry", registry);

  fastify.server.on("upgrade", async (request, socket, head) => {
    socket.on("error", (err) => fastify.log.debug({ err }, "Upgrade socket error"));
    try {
      const url = request.url ?? "";
      const params = parseUpgradeParams(url);
      if (!params) {
        fastify.log.warn(
          { path: url.split("?", 1)[0].slice(0, 200) },
          "Rejecting invalid upgrade target",
        );
        rejectUpgrade(socket, "400 Bad Request");
        return;
      }
      if (options.verifyUpgrade && !options.verifyUpgrade(request)) {
        fastify.log.warn(
          { host: request.headers.host, origin: request.headers.origin },
          "Rejecting upgrade from a disallowed host or origin",
        );
        rejectUpgrade(socket, "403 Forbidden");
        return;
      }
      fastify.log.info("Upgrading browser socket...");

      const context: WebSocketHandlerContext = {
        fastify,
        wss,
        params,
      };

      const handler = registry.matchHandler(url);

      if (handler) {
        try {
          await handler.handler(request, socket, head, context);
        } catch (err) {
          fastify.log.error({ err }, `WebSocket handler error for ${url}`);
          socket.destroy();
        }
      } else {
        fastify.log.info("Connecting to CDP...");
        try {
          await fastify.cdpService.proxyWebSocket(request, socket, head);
        } catch (err) {
          fastify.log.error({ err }, "CDP WebSocket error");
          socket.destroy();
        }
      }
    } catch (err) {
      fastify.log.error({ err }, "Unexpected upgrade handler error");
      // Never socket.end here: a 101 may already be half-written, so destroy only.
      if (!socket.destroyed) {
        try {
          socket.destroy();
        } catch (destroyErr) {
          fastify.log.debug({ err: destroyErr }, "Failed to destroy upgrade socket");
        }
      }
    }
  });
};

export default fp(browserWebSocket, { name: "browser-websocket" });
