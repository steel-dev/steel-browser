import { describe, expect, it, vi } from "vitest";

vi.mock("../env.js", () => ({ env: {} }));
vi.mock("./timezone-fetcher.service.js", () => ({
  TimezoneFetcher: class {},
}));

import { IProxyServer } from "../utils/proxy.js";
import { SessionService } from "./session.service.js";

/**
 * A proxy whose byte counters settle when it closes, mirroring proxy-chain: a
 * connection is credited on `connectionClosed`, and a long-lived tunnel stays
 * open until the browser goes away.
 */
function createProxyServer() {
  const proxy: IProxyServer & { close: ReturnType<typeof vi.fn> } = {
    url: "http://127.0.0.1:0",
    upstreamProxyUrl: "",
    txBytes: 1_000,
    rxBytes: 2_000,
    listen: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockImplementation(async () => {
      Object.assign(proxy, { txBytes: 3_000, rxBytes: 400_000 });
    }),
  };
  return proxy;
}

function createService({ withProxy = false } = {}) {
  const cdpService = {
    getUserAgent: () => "test-agent",
    getDimensions: () => ({ width: 1920, height: 1080 }),
    endSession: vi.fn().mockResolvedValue(undefined),
    startNewSession: vi.fn().mockResolvedValue(undefined),
  };
  const service = new SessionService({
    cdpService: cdpService as never,
    seleniumService: { close: vi.fn() } as never,
    fileService: {} as never,
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never,
  });

  const proxy = withProxy ? createProxyServer() : undefined;
  if (proxy) service.activeSession.proxyServer = proxy;

  return { service, cdpService, proxy };
}

describe("SessionService.endSession proxy accounting", () => {
  it("reports the counters the proxy settles on close", async () => {
    const { service, proxy } = createService({ withProxy: true });

    const released = await service.endSession();

    expect(proxy!.close).toHaveBeenCalledTimes(1);
    expect(proxy!.close).toHaveBeenCalledWith(true);
    expect(released.proxyRxBytes).toBe(400_000);
    expect(released.proxyTxBytes).toBe(3_000);
  });

  it("closes the proxy only after the browser is torn down", async () => {
    const order: string[] = [];
    const { service, cdpService, proxy } = createService({ withProxy: true });
    cdpService.endSession.mockImplementation(async () => {
      order.push("cdp");
    });
    proxy!.close.mockImplementation(async () => {
      order.push("proxy");
    });

    await service.endSession();

    expect(order).toEqual(["cdp", "proxy"]);
  });

  it("leaves the counters at zero when the session had no proxy", async () => {
    const { service } = createService();

    const released = await service.endSession();

    expect(released.proxyRxBytes).toBe(0);
    expect(released.proxyTxBytes).toBe(0);
  });
});

it("keeps an incoming session unavailable when browser launch cannot clear the files", async () => {
  const { service, cdpService } = createService();
  const { promise, reject } = Promise.withResolvers<void>();
  cdpService.startNewSession.mockReturnValueOnce(promise);
  const launch = service.startSession({
    sessionId: "next",
    timezone: "UTC",
    credentials: undefined,
  });
  const outcome = expect(launch).rejects.toThrow("files cleanup failed");
  await vi.waitFor(() => expect(cdpService.startNewSession).toHaveBeenCalledOnce());
  expect(service.activeSession).toMatchObject({ id: "next", status: "idle" });
  reject(new Error("files cleanup failed"));
  await outcome;
  expect(service.activeSession.status).toBe("idle");
});

describe("SessionService session timeout", () => {
  const start = (service: SessionService, timeout?: number) =>
    service.startSession({ timezone: "UTC", credentials: undefined, timeout });

  it("releases the session once its timeout runs out", async () => {
    vi.useFakeTimers();
    try {
      const { service, cdpService } = createService();
      const session = await start(service, 60_000);
      expect(session).toMatchObject({ status: "live", timeout: 60_000 });

      await vi.advanceTimersByTimeAsync(59_999);
      expect(service.activeSession.id).toBe(session.id);
      expect(cdpService.endSession).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      expect(cdpService.endSession).toHaveBeenCalledOnce();
      expect(session.status).toBe("released");
      expect(service.pastSessions).toContain(session);
      expect(service.activeSession.id).not.toBe(session.id);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not release a later session when an earlier one is released by hand", async () => {
    vi.useFakeTimers();
    try {
      const { service, cdpService } = createService();
      await start(service, 60_000);
      await service.endSession();
      const next = await start(service);

      await vi.advanceTimersByTimeAsync(120_000);
      expect(cdpService.endSession).toHaveBeenCalledOnce();
      expect(service.activeSession).toBe(next);
      expect(next).toMatchObject({ status: "live", timeout: 0 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("never releases a session started without a timeout", async () => {
    vi.useFakeTimers();
    try {
      const { service, cdpService } = createService();
      const session = await start(service);

      await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);
      expect(cdpService.endSession).not.toHaveBeenCalled();
      expect(session).toMatchObject({ status: "live", timeout: 0 });
    } finally {
      vi.useRealTimers();
    }
  });
});
