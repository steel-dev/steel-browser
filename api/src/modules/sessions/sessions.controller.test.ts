import type { FastifyInstance, FastifyReply } from "fastify";
import { describe, expect, it, vi } from "vitest";

import { createEmptyNetworkUsage } from "../../services/cdp/instrumentation/network-usage.js";
import { handleGetSessionDetails, handleGetSessions } from "./sessions.controller.js";

const usage = {
  requestCount: 7,
  responseCount: 6,
  bytesSent: 128,
  bytesReceived: 4096,
  downloadBytes: 256,
  failedRequests: 2,
};

function createServer() {
  const activeSession = {
    id: "11111111-1111-4111-8111-111111111111",
    createdAt: new Date().toISOString(),
    status: "live",
    networkUsage: createEmptyNetworkUsage(),
  };
  const server = {
    sessionService: {
      activeSession,
      pastSessions: [],
      getNetworkUsage: vi.fn().mockReturnValue(usage),
    },
  } as unknown as FastifyInstance;
  const reply = { send: vi.fn() } as unknown as FastifyReply;
  return { server, reply, activeSession };
}

describe("session network usage responses", () => {
  it("exposes live network usage on the session details endpoint", async () => {
    const { server, reply, activeSession } = createServer();

    await handleGetSessionDetails(
      server,
      { params: { sessionId: activeSession.id } } as never,
      reply,
    );

    expect(reply.send).toHaveBeenCalledWith(
      expect.objectContaining({
        id: activeSession.id,
        networkUsage: usage,
      }),
    );
  });

  it("exposes live network usage when listing sessions", async () => {
    const { server, reply } = createServer();

    await handleGetSessions(server, {} as never, reply);

    expect(reply.send).toHaveBeenCalledWith({
      sessions: [expect.objectContaining({ networkUsage: usage })],
    });
  });

  it("returns zeros for an unknown session", async () => {
    const { server, reply } = createServer();

    await handleGetSessionDetails(
      server,
      { params: { sessionId: "22222222-2222-4222-8222-222222222222" } } as never,
      reply,
    );

    expect(reply.send).toHaveBeenCalledWith(
      expect.objectContaining({ networkUsage: createEmptyNetworkUsage() }),
    );
  });
});
