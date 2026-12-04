import Fastify from "fastify";
import { EventEmitter } from "node:events";
import puppeteer, { type Browser } from "puppeteer-core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getExtensionPaths } from "../utils/extensions.js";
import browserInstancePlugin from "./browser.js";
import browserWebSocket from "./browser-socket/browser-socket.js";

const timezone = vi.hoisted(() => ({ getTimezone: vi.fn() }));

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
  await vi.waitFor(() => expect(fastify.cdpService.getBrowserInstance()).toBeTruthy());
}

beforeEach(() => {
  vi.mocked(puppeteer.launch).mockImplementation(async () => fakeBrowser());
  vi.mocked(getExtensionPaths).mockResolvedValue([]);
  timezone.getTimezone.mockResolvedValue("UTC");
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it("applies the configured default proxy to the boot launch", async () => {
  timezone.getTimezone.mockResolvedValue("Asia/Tokyo");
  const fastify = Fastify();

  await boot(fastify, { defaultProxyUrl: "http://default-proxy:8000" });

  expect(puppeteer.launch).toHaveBeenCalledTimes(1);
  expect(launchedArgs()).toContain("--proxy-server=http://default-proxy:8000");
  // The reuse check compares against the stored timezone, so Chrome must launch
  // with that same value rather than the fallback.
  expect(await fastify.cdpService.getLaunchConfig()!.timezone).toBe("Asia/Tokyo");
  expect(launchedTz()).toBe("Asia/Tokyo");

  await fastify.close();
});

it("leaves the boot launch unchanged when no default proxy is configured", async () => {
  timezone.getTimezone.mockResolvedValue("Pacific/Kiritimati");
  const fastify = Fastify();

  await boot(fastify);

  expect(puppeteer.launch).toHaveBeenCalledTimes(1);
  expect(Object.hasOwn(fastify.cdpService.getLaunchConfig()!.options, "proxyUrl")).toBe(false);
  expect(launchedArgs().some((arg) => arg.startsWith("--proxy-server="))).toBe(false);
  expect(await fastify.cdpService.getLaunchConfig()!.timezone).toBe("Pacific/Kiritimati");
  expect(launchedTz()).toBe("Pacific/Kiritimati");

  await fastify.close();
});
