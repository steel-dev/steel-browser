import net from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../env.js", () => ({ env: {} }));

import type { FastifyBaseLogger } from "fastify";
import { env } from "../env.js";
import { SessionService } from "./session.service.js";
import { TimezoneFetcher } from "./timezone-fetcher.service.js";

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as FastifyBaseLogger;
const DEADLINE_MS = 5000;
// One 2s lookup plus slack; two serial lookups would land near 4s.
const ONE_DEADLINE_WITH_SLACK_MS = 3500;

const openServers: { close: () => Promise<void> }[] = [];

/** A server that accepts TCP connections but never answers. */
async function hangingServer() {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as net.AddressInfo;
  const hanging = {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
  openServers.push(hanging);
  return hanging;
}

function createSessionService(defaultProxyUrl: string) {
  const cdpService = {
    getUserAgent: () => "test-agent",
    getDimensions: () => ({ width: 1920, height: 1080 }),
    endSession: vi.fn().mockResolvedValue(undefined),
    startNewSession: vi.fn().mockResolvedValue(undefined),
    setDefaultProxyUrl: vi.fn(),
    getDefaultProxyUrl: () => defaultProxyUrl,
  };
  const service = new SessionService({
    cdpService: cdpService as never,
    seleniumService: { close: vi.fn() } as never,
    fileService: {} as never,
    logger,
  });
  return { service, cdpService };
}

afterEach(async () => {
  await Promise.all(openServers.splice(0).map((server) => server.close()));
});

describe("TimezoneFetcher deadlines", () => {
  it("rejects a lookup through a proxy that never answers CONNECT within the deadline", async () => {
    const proxy = await hangingServer();
    const fetcher = new TimezoneFetcher(logger);
    const started = Date.now();

    const result = await fetcher.getTimezoneResult(proxy.url, { fresh: true });

    expect(result.timezone).toBeNull();
    expect(Date.now() - started).toBeLessThan(DEADLINE_MS);
  });

  it("launches a default-proxy session direct when both lookups hang", async () => {
    const proxy = await hangingServer();
    const endpoint = await hangingServer();
    env.TIMEZONE_SERVICE_URL = `${endpoint.url}/json`;
    env.DEFAULT_TIMEZONE = "Europe/Berlin";
    try {
      const { service, cdpService } = createSessionService(proxy.url);

      const started = Date.now();
      await service.startSession({ credentials: {} } as never);

      const config = (cdpService.startNewSession as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(config.options.proxyUrl).toBeUndefined();
      // Both lookups start together, so the launch timezone lands in one deadline.
      await expect(config.timezone).resolves.toBe("Europe/Berlin");
      expect(Date.now() - started).toBeLessThan(ONE_DEADLINE_WITH_SLACK_MS);
    } finally {
      env.TIMEZONE_SERVICE_URL = undefined;
      env.DEFAULT_TIMEZONE = undefined;
    }
  });
});
