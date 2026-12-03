import Fastify from "fastify";
import { EventEmitter } from "node:events";
import puppeteer, { type Browser } from "puppeteer-core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getExtensionPaths } from "../utils/extensions.js";
import { SessionService } from "../services/session.service.js";
import { ShutdownReason } from "../services/cdp/plugins/core/base-plugin.js";
import browserInstancePlugin from "./browser.js";
import browserWebSocket from "./browser-socket/browser-socket.js";

const timezone = vi.hoisted(() => ({
  getTimezone: vi.fn(),
  getTimezoneResult: vi.fn(),
}));

vi.mock("puppeteer-core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("puppeteer-core")>();
  return { ...actual, default: { launch: vi.fn() } };
});

vi.mock("../services/file.service.js", () => ({
  FileService: {
    getInstance: () => ({
      cleanupFiles: vi.fn().mockResolvedValue(undefined),
      getBaseFilesPath: () => "/fixture/downloads",
    }),
  },
}));

vi.mock("../services/timezone-fetcher.service.js", () => ({
  TimezoneFetcher: class {
    getTimezone = timezone.getTimezone;
    getTimezoneResult = timezone.getTimezoneResult;
  },
}));

vi.mock("../utils/extensions.js", () => ({
  getExtensionPaths: vi.fn().mockResolvedValue([]),
}));

vi.mock("../services/cdp/instrumentation/target-manager.js", () => ({
  TargetInstrumentationManager: class {
    attach = vi.fn().mockResolvedValue(undefined);
    detach = vi.fn();
  },
}));

function fakeBrowser(): Browser {
  const cdp = { send: vi.fn().mockResolvedValue({}), detach: vi.fn().mockResolvedValue(undefined) };
  const target = {
    type: () => "browser",
    createCDPSession: vi.fn().mockResolvedValue(cdp),
  };
  const page = {
    target: () => target,
    createCDPSession: vi.fn().mockResolvedValue(cdp),
    close: vi.fn().mockResolvedValue(undefined),
    isClosed: () => false,
    setExtraHTTPHeaders: vi.fn().mockResolvedValue(undefined),
  };
  return Object.assign(new EventEmitter(), {
    close: vi.fn().mockResolvedValue(undefined),
    process: () => ({ kill: vi.fn() }),
    pages: vi.fn().mockResolvedValue([page]),
    newPage: vi.fn().mockResolvedValue(page),
    target: () => target,
    targets: () => [],
    wsEndpoint: () => "ws://fixture/browser",
  }) as unknown as Browser;
}

const launchOptions = () => vi.mocked(puppeteer.launch).mock.lastCall![0]!;
const launchedArgs = () => launchOptions().args!;
const launchedTz = () => (launchOptions().env as Record<string, string>).TZ;

async function boot(fastify: ReturnType<typeof Fastify>, options?: { defaultProxyUrl: string }) {
  fastify.register(browserInstancePlugin, options);
  fastify.register(browserWebSocket);
  await fastify.ready();
  await fastify.listen({ port: 0 });
  // The onListen hook launches after the server starts listening.
  await vi.waitFor(() => expect(fastify.cdpService.getBrowserInstance()).toBeTruthy(), {
    timeout: 5000,
  });
}

beforeEach(() => {
  vi.mocked(puppeteer.launch).mockImplementation(async () => fakeBrowser());
  vi.mocked(getExtensionPaths).mockResolvedValue([]);
  timezone.getTimezone.mockResolvedValue("UTC");
  timezone.getTimezoneResult.mockResolvedValue({ timezone: "UTC" });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it("applies the configured default proxy to the boot launch", async () => {
  timezone.getTimezone.mockImplementation(async (proxyUrl?: string) =>
    proxyUrl ? "Asia/Tokyo" : "Pacific/Kiritimati",
  );
  timezone.getTimezoneResult.mockResolvedValue({ timezone: "Asia/Tokyo" });
  const fastify = Fastify();

  await boot(fastify, { defaultProxyUrl: "http://default-proxy:8000" });

  expect(timezone.getTimezone).toHaveBeenCalledWith(
    "http://default-proxy:8000",
    expect.any(String),
    {
      fresh: true,
    },
  );
  expect(timezone.getTimezoneResult).toHaveBeenCalledWith("http://default-proxy:8000", {
    fresh: true,
  });
  expect(puppeteer.launch).toHaveBeenCalledTimes(1);
  expect(launchedArgs()).toContain("--proxy-server=http://default-proxy:8000");
  // The timezone Chrome launches with must be the one the configuration stores,
  // which is the timezone resolved through the default proxy.
  expect(await fastify.cdpService.getLaunchConfig()!.timezone).toBe("Asia/Tokyo");
  expect(launchedTz()).toBe("Asia/Tokyo");

  await fastify.close();
});

it("boots direct with the direct timezone when the default proxy lookup fails", async () => {
  timezone.getTimezone.mockImplementation(async (proxyUrl?: string) =>
    proxyUrl ? "Asia/Tokyo" : "America/New_York",
  );
  timezone.getTimezoneResult.mockResolvedValue({ timezone: null, error: "unavailable" });
  const fastify = Fastify();

  await boot(fastify, { defaultProxyUrl: "http://default-proxy:8000" });

  expect(puppeteer.launch).toHaveBeenCalledTimes(1);
  expect(launchedArgs().some((arg) => arg.startsWith("--proxy-server="))).toBe(false);
  expect(launchedTz()).toBe("America/New_York");
  expect(fastify.cdpService.getLaunchConfig()?.options.proxyUrl).toBeUndefined();
  expect(fastify.cdpService.getDefaultProxyUrl()).toBe("http://default-proxy:8000");

  await fastify.close();
});

it("leaves the boot launch unchanged when no default proxy is configured", async () => {
  timezone.getTimezone.mockResolvedValue("Pacific/Kiritimati");
  const fastify = Fastify();

  await boot(fastify);

  expect(puppeteer.launch).toHaveBeenCalledTimes(1);
  expect(launchedArgs().some((arg) => arg.startsWith("--proxy-server="))).toBe(false);
  expect(await fastify.cdpService.getLaunchConfig()!.timezone).toBe("Pacific/Kiritimati");
  expect(launchedTz()).toBe("Pacific/Kiritimati");
  expect(timezone.getTimezoneResult).not.toHaveBeenCalled();

  await fastify.close();
});

const sessionServiceFor = (fastify: ReturnType<typeof Fastify>) =>
  new SessionService({
    cdpService: fastify.cdpService,
    seleniumService: { close: vi.fn() } as never,
    fileService: {} as never,
    logger: fastify.log,
  });

it("reports reuse for a session that runs through the default proxy", async () => {
  const fastify = Fastify();
  await boot(fastify, { defaultProxyUrl: "http://default-proxy:8000" });
  const sessionService = sessionServiceFor(fastify);

  await sessionService.startSession({
    credentials: {},
    deviceConfig: { device: "desktop" },
    dimensions: { width: 1920, height: 1080 },
  } as never);

  expect(puppeteer.launch).toHaveBeenCalledTimes(1);
  expect(fastify.cdpService.getLastLaunchOutcome()).toEqual({ reused: true, mismatches: [] });

  await fastify.close();
});

it("reports the proxy and timezone fields when a failed lookup relaunches direct", async () => {
  timezone.getTimezone.mockImplementation(async (proxyUrl?: string) =>
    proxyUrl ? "Asia/Tokyo" : "America/New_York",
  );
  const fastify = Fastify();
  await boot(fastify, { defaultProxyUrl: "http://default-proxy:8000" });
  const sessionService = sessionServiceFor(fastify);
  timezone.getTimezoneResult.mockResolvedValue({ timezone: null, error: "unavailable" });

  await sessionService.startSession({
    credentials: {},
    deviceConfig: { device: "desktop" },
    dimensions: { width: 1920, height: 1080 },
  } as never);

  expect(puppeteer.launch).toHaveBeenCalledTimes(2);
  expect(launchedArgs().some((arg) => arg.startsWith("--proxy-server="))).toBe(false);
  expect(fastify.cdpService.getLastLaunchOutcome()).toEqual({
    reused: false,
    mismatches: ["proxyUrl", "timezone"],
  });

  await fastify.close();
});

it("relaunches the idle browser direct when the lookup fails at session end", async () => {
  timezone.getTimezone.mockImplementation(async (proxyUrl?: string) =>
    proxyUrl ? "Asia/Tokyo" : "America/New_York",
  );
  const fastify = Fastify();
  await boot(fastify, { defaultProxyUrl: "http://default-proxy:8000" });
  const sessionService = sessionServiceFor(fastify);

  await sessionService.startSession({
    credentials: {},
    timezone: "UTC",
    deviceConfig: { device: "desktop" },
    dimensions: { width: 1920, height: 1080 },
  } as never);
  expect(puppeteer.launch).toHaveBeenCalledTimes(1);

  timezone.getTimezoneResult.mockResolvedValue({ timezone: null, error: "unavailable" });
  await sessionService.endSession();

  expect(puppeteer.launch).toHaveBeenCalledTimes(2);
  expect(launchedArgs().some((arg) => arg.startsWith("--proxy-server="))).toBe(false);
  expect(launchedTz()).toBe("America/New_York");
  expect(fastify.cdpService.getDefaultProxyUrl()).toBe("http://default-proxy:8000");

  await fastify.close();
});

it("uses a changed upstream timezone for the idle browser's relaunch", async () => {
  const fastify = Fastify();
  await boot(fastify, { defaultProxyUrl: "http://default-proxy:8000" });
  const sessionService = sessionServiceFor(fastify);

  await sessionService.startSession({
    credentials: {},
    timezone: "UTC",
    deviceConfig: { device: "desktop" },
    dimensions: { width: 1920, height: 1080 },
  } as never);
  expect(puppeteer.launch).toHaveBeenCalledTimes(1);

  timezone.getTimezoneResult.mockResolvedValue({ timezone: "Europe/Berlin" });
  await sessionService.endSession();

  expect(puppeteer.launch).toHaveBeenCalledTimes(2);
  expect(launchedArgs()).toContain("--proxy-server=http://default-proxy:8000");
  expect(launchedTz()).toBe("Europe/Berlin");
  expect(await fastify.cdpService.getLaunchConfig()!.timezone).toBe("Europe/Berlin");

  await fastify.close();
});

it("pairs the launched proxy with its own timezone when the default changes mid-lookup", async () => {
  const fastify = Fastify();
  await boot(fastify, { defaultProxyUrl: "http://default-proxy:8000" });
  await fastify.cdpService.shutdown(ShutdownReason.SESSION_END);
  vi.mocked(puppeteer.launch).mockClear();

  let releaseLookup!: (result: { timezone: string }) => void;
  let startLookup!: () => void;
  const started = new Promise<void>((resolve) => {
    startLookup = resolve;
  });
  const lookup = new Promise<{ timezone: string }>((resolve) => {
    releaseLookup = resolve;
  });
  timezone.getTimezoneResult.mockImplementation((proxyUrl?: string) => {
    if (proxyUrl === "http://default-proxy:8000") {
      startLookup();
      return lookup;
    }
    return Promise.resolve({ timezone: "Europe/Berlin" });
  });

  const pending = fastify.cdpService.launchIdleBrowser();
  await started;
  fastify.cdpService.setDefaultProxyUrl("http://new-default-proxy:8000");
  releaseLookup({ timezone: "Asia/Tokyo" });
  await pending;

  expect(launchedArgs()).toContain("--proxy-server=http://default-proxy:8000");
  expect(launchedTz()).toBe("Asia/Tokyo");
  expect(fastify.cdpService.getDefaultProxyUrl()).toBe("http://new-default-proxy:8000");

  await fastify.close();
});
