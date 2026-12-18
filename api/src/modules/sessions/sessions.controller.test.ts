import { describe, expect, it, vi } from "vitest";
import type { FastifyInstance, FastifyReply } from "fastify";
import { handleLaunchBrowserSession } from "./sessions.controller.js";
import type { CreateSessionRequest } from "./sessions.schema.js";

describe("handleLaunchBrowserSession", () => {
  it("forwards the fullscreen option to the session service", async () => {
    const startSession = vi.fn().mockResolvedValue({ id: "s1" });
    const server = { sessionService: { startSession }, log: { error: vi.fn() } };

    await handleLaunchBrowserSession(
      server as unknown as FastifyInstance,
      { body: { fullscreen: true } } as unknown as CreateSessionRequest,
      {} as FastifyReply,
    );

    expect(startSession).toHaveBeenCalledWith(expect.objectContaining({ fullscreen: true }));
  });
});
