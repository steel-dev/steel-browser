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
  let defaultProxyUrl: string | undefined;
  const cdpService = {
    getUserAgent: () => "test-agent",
    getDimensions: () => ({ width: 1920, height: 1080 }),
    endSession: vi.fn().mockResolvedValue(undefined),
    startNewSession: vi.fn().mockResolvedValue(undefined),
    setDefaultProxyUrl: vi.fn((proxyUrl?: string) => {
      defaultProxyUrl = proxyUrl;
    }),
    getDefaultProxyUrl: () => defaultProxyUrl,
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

describe("SessionService default proxy", () => {
  type CdpMock = ReturnType<typeof createService>["cdpService"];
  const startConfig = (cdpService: CdpMock) =>
    (cdpService.startNewSession as ReturnType<typeof vi.fn>).mock.calls[0][0];

  it("uses the default for a session without a proxy and creates no proxy server", async () => {
    const { service, cdpService } = createService();
    const proxyFactory = vi.fn();
    service.setProxyFactory(proxyFactory as never);
    service.setDefaultProxyUrl("http://default-proxy:8000");

    await service.startSession({ timezone: "UTC", credentials: {} } as never);

    expect(cdpService.setDefaultProxyUrl).toHaveBeenCalledWith("http://default-proxy:8000");
    expect(proxyFactory).not.toHaveBeenCalled();
    expect(startConfig(cdpService).options.proxyUrl).toBe("http://default-proxy:8000");

    const released = await service.endSession();
    expect(released.proxyTxBytes).toBe(0);
    expect(released.proxyRxBytes).toBe(0);
  });

  it("looks the timezone up through the default proxy without reusing a lookup", async () => {
    const { service, cdpService } = createService();
    const getTimezoneResult = vi.fn().mockResolvedValue({ timezone: "Europe/Berlin" });
    const getTimezone = vi.fn().mockResolvedValue("UTC");
    (service as unknown as { timezoneFetcher: unknown }).timezoneFetcher = {
      getTimezoneResult,
      getTimezone,
    };
    service.setDefaultProxyUrl("http://default-proxy:8000");

    await service.startSession({ credentials: {} } as never);

    expect(getTimezoneResult).toHaveBeenCalledWith("http://default-proxy:8000", { fresh: true });
    // The direct lookup runs alongside so a fallback won't wait for it twice.
    expect(getTimezone).toHaveBeenCalledWith(undefined, expect.any(String));
    expect(startConfig(cdpService).options.proxyUrl).toBe("http://default-proxy:8000");
    await expect(startConfig(cdpService).timezone).resolves.toBe("Europe/Berlin");
  });

  it("launches direct when the default proxy's timezone lookup fails", async () => {
    const { service, cdpService } = createService();
    const getTimezoneResult = vi.fn().mockResolvedValue({ timezone: null, error: "HTTP 429" });
    const getTimezone = vi.fn().mockResolvedValue("Europe/Berlin");
    (service as unknown as { timezoneFetcher: unknown }).timezoneFetcher = {
      getTimezoneResult,
      getTimezone,
    };
    service.setDefaultProxyUrl("http://default-proxy:8000");

    await service.startSession({ credentials: {} } as never);

    expect(getTimezone).toHaveBeenCalledWith(undefined, expect.any(String));
    expect(startConfig(cdpService).options.proxyUrl).toBeUndefined();
    await expect(startConfig(cdpService).timezone).resolves.toBe("Europe/Berlin");
  });

  it("looks the timezone up directly when no default proxy is set", async () => {
    const { service } = createService();
    const getTimezone = vi.fn().mockResolvedValue("UTC");
    (service as unknown as { timezoneFetcher: unknown }).timezoneFetcher = { getTimezone };

    await service.startSession({ credentials: {} } as never);

    expect(getTimezone).toHaveBeenCalledWith(undefined, expect.any(String));
  });

  it("looks the timezone up through a session's own proxy as before", async () => {
    const { service } = createService();
    const proxy = createProxyServer();
    service.setProxyFactory(vi.fn(async () => proxy));
    const getTimezone = vi.fn().mockResolvedValue("UTC");
    (service as unknown as { timezoneFetcher: unknown }).timezoneFetcher = { getTimezone };
    service.setDefaultProxyUrl("http://default-proxy:8000");

    await service.startSession({
      proxyUrl: "http://session-proxy:3128",
      credentials: {} as never,
    });

    expect(getTimezone).toHaveBeenCalledWith("http://session-proxy:3128", expect.any(String));
  });

  it("serves a session's own proxy URL instead of the default", async () => {
    const { service, cdpService } = createService();
    const proxy = createProxyServer();
    const proxyFactory = vi.fn(async () => proxy);
    service.setProxyFactory(proxyFactory);
    service.setDefaultProxyUrl("http://default-proxy:8000");

    await service.startSession({
      proxyUrl: "http://session-proxy:3128",
      timezone: "UTC",
      credentials: {} as never,
    });

    expect(proxyFactory).toHaveBeenCalledWith("http://session-proxy:3128", undefined);
    expect(proxy.listen).toHaveBeenCalled();
    expect(startConfig(cdpService).options.proxyUrl).toBe(proxy.url);
  });
});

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
