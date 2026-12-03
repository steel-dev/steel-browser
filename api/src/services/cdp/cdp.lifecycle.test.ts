import { EventEmitter } from "node:events";
import type { FastifyBaseLogger } from "fastify";
import puppeteer, { type Browser } from "puppeteer-core";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import type { BrowserLauncherOptions, SessionReusePolicy } from "../../types/browser.js";
import { getExtensionPaths } from "../../utils/extensions.js";
import { CDPService } from "./cdp.service.js";
import { LaunchTimeoutError, ResourceError } from "./errors/launch-errors.js";
import { BasePlugin, ShutdownReason } from "./plugins/core/base-plugin.js";
import { ProfileInUseError, releaseStaleProfileLock } from "./utils/profile-lock.js";
import type { CommandEngine } from "../commands/engine.js";
import { CommandsPlugin } from "../commands/plugin.js";

vi.mock("puppeteer-core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("puppeteer-core")>();
  return { ...actual, default: { launch: vi.fn() } };
});

vi.mock("../file.service.js", () => ({
  FileService: {
    getInstance: () => ({
      cleanupFiles: vi.fn().mockResolvedValue(undefined),
      getBaseFilesPath: () => "/fixture/downloads",
    }),
  },
}));

vi.mock("../timezone-fetcher.service.js", () => ({
  TimezoneFetcher: class {
    getTimezone() {
      return Promise.resolve("UTC");
    }

    getTimezoneResult() {
      return Promise.resolve({ timezone: "UTC" });
    }
  },
}));

vi.mock("../../utils/extensions.js", () => ({
  getExtensionPaths: vi.fn().mockResolvedValue([]),
}));

vi.mock("./instrumentation/target-manager.js", () => ({
  TargetInstrumentationManager: class {
    attach = vi.fn().mockResolvedValue(undefined);
    detach = vi.fn();
  },
}));

vi.mock("./utils/profile-lock.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./utils/profile-lock.js")>()),
  releaseStaleProfileLock: vi.fn(async () => ({ status: "free" })),
}));

const logger = {
  child: () => logger,
  debug: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
};

function sessionConfig(id: string, fixtureTag: string): BrowserLauncherOptions {
  return {
    options: { headless: false },
    userDataDir: "/fixture/browser-data",
    userAgent: "FixtureBrowser/1.0",
    skipFingerprintInjection: true,
    extra: { session: { id }, fixtureTag },
  };
}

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

function lifecycleFixture() {
  const service = new CDPService({}, logger as unknown as FastifyBaseLogger);
  vi.spyOn(service, "getBrowserState").mockResolvedValue({});
  const events: Array<{
    phase: "launch" | "shutdown";
    config: BrowserLauncherOptions | null;
  }> = [];

  // Hook metadata is opaque to CDPService. Exercise the real lifecycle with
  // a mocked browser, without modelling any particular hook implementation.
  service.registerLaunchHook((config) => {
    events.push({ phase: "launch", config });
  });
  service.registerShutdownHook((config) => {
    events.push({ phase: "shutdown", config });
  });

  return { service, events };
}

const forSessions = (prepare: SessionReusePolicy["prepare"]): SessionReusePolicy => ({
  canReuse: (_current, next) => Boolean(next.extra?.session),
  prepare,
});

describe("CDPService lifecycle hook ownership", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(puppeteer.launch).mockImplementation(async () => fakeBrowser());
    vi.mocked(getExtensionPaths).mockResolvedValue([]);
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  test("fails the launch without restarting Chrome or running cleanup hooks when the policy refuses", async () => {
    const { service, events } = lifecycleFixture();
    const prepare = vi.fn();
    service.setReusePolicy({
      canReuse: () => {
        throw new Error("this browser cannot serve the session");
      },
      prepare,
    });
    const browser = await service.launch();
    const next = { ...service.getLaunchConfig()!, extra: { session: { id: "session" } } };
    await expect(service.startNewSession(next)).rejects.toThrow("cannot serve the session");
    expect(prepare).not.toHaveBeenCalled();
    expect(puppeteer.launch).toHaveBeenCalledTimes(1);
    expect(browser.close).not.toHaveBeenCalled();
    expect(events.map((event) => event.phase)).toEqual(["launch"]);
    await service.shutdown(ShutdownReason.SESSION_END);
  });

  test("relaunches as usual when the policy declines a config that differs", async () => {
    const { service } = lifecycleFixture();
    const prepare = vi.fn();
    service.setReusePolicy({ canReuse: () => false, prepare });
    const browser = await service.launch();
    await service.startNewSession({
      ...service.getLaunchConfig()!,
      userPreferences: { startup: "only" },
      extra: { session: { id: "session" } },
    });
    expect(prepare).not.toHaveBeenCalled();
    expect(puppeteer.launch).toHaveBeenCalledTimes(2);
    expect(service.getBrowserInstance()).not.toBe(browser);
    expect(service.getLaunchConfig()?.runtimeSettingsApplied).toBeUndefined();
    await service.shutdown(ShutdownReason.SESSION_END);
  });

  test("relaunches when the policy declines a browser an earlier session configured", async () => {
    const { service } = lifecycleFixture();
    const canReuse = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
    service.setReusePolicy({ canReuse, prepare: vi.fn() });
    const browser = await service.launch();
    const idle = service.getLaunchConfig()!;
    const session = () => ({ ...idle, extra: { session: { id: "session" } } });
    await service.startNewSession(session());
    expect(service.getBrowserInstance()).toBe(browser);
    await service.startNewSession(session());
    expect(service.getBrowserInstance()).not.toBe(browser);
    await service.shutdown(ShutdownReason.SESSION_END);
  });

  test("closes tabs left open by the previous session when reusing the browser", async () => {
    const { service } = lifecycleFixture();
    service.setReusePolicy(forSessions(vi.fn()));
    const browser = await service.launch();
    const tab = { close: vi.fn().mockResolvedValue(undefined), isClosed: () => false };
    vi.mocked(browser.pages).mockResolvedValue([await service.getPrimaryPage(), tab as never]);
    await service.startNewSession({
      ...service.getLaunchConfig()!,
      extra: { session: { id: "session" } },
    });
    expect(service.getBrowserInstance()).toBe(browser);
    expect(tab.close).toHaveBeenCalledOnce();
    await service.shutdown(ShutdownReason.SESSION_END);
  });

  test("replaces the browser on the next session after a partial extension load", async () => {
    const { service, events } = lifecycleFixture();
    const configure = vi.fn((next: BrowserLauncherOptions) => service.loadSessionExtensions(next));
    service.setReusePolicy({ canReuse: () => true, prepare: configure });
    const browser = await service.launch();
    const cdp = await browser.target().createCDPSession();
    vi.mocked(cdp.send)
      .mockResolvedValueOnce({ id: "first" })
      .mockRejectedValueOnce(new Error("extension failed"));
    await expect(
      service.startNewSession({
        ...service.getLaunchConfig()!,
        extra: { orgExtensions: { paths: ["/first", "/second"] } },
      }),
    ).rejects.toThrow("extension failed");
    expect(configure).toHaveBeenCalledTimes(1);
    expect(puppeteer.launch).toHaveBeenCalledTimes(1);
    expect(browser.close).not.toHaveBeenCalled();
    expect(events.map((event) => event.phase)).toEqual(["launch"]);
    expect(service.getLaunchConfig()?.runtimeSettingsApplied).toBeUndefined();
    expect(await service.startNewSession({ ...service.getLaunchConfig()! })).not.toBe(browser);
    await service.shutdown(ShutdownReason.SESSION_END);
  });

  test("applies runtime settings for a prepared session and clears them for a fresh browser", async () => {
    const { service } = lifecycleFixture();
    const preparePage = vi.fn().mockResolvedValue(undefined);
    service.setReusePolicy({ ...forSessions(vi.fn()), preparePage });
    const browser = await service.launch({
      options: { headless: false },
      skipFingerprintInjection: true,
      timezone: Promise.resolve("UTC"),
      runtimeSettingsApplied: true,
    });
    expect(service.getLaunchConfig()?.runtimeSettingsApplied).toBeUndefined();

    await service.startNewSession({
      ...service.getLaunchConfig()!,
      timezone: Promise.resolve("Asia/Tokyo"),
      customHeaders: { "X-Session": "restored" },
      extra: { session: { id: "restored" } },
    });

    const page = await service.getPrimaryPage();
    expect(service.getBrowserInstance()).toBe(browser);
    expect(puppeteer.launch).toHaveBeenCalledOnce();
    expect(preparePage).toHaveBeenCalledExactlyOnceWith(page, service.getLaunchConfig());
    expect(await service.getLaunchConfig()!.timezone).toBe("Asia/Tokyo");
    expect(page.setExtraHTTPHeaders).toHaveBeenCalledWith(
      expect.objectContaining({ "X-Session": "restored" }),
    );
    expect(service.getLaunchConfig()?.runtimeSettingsApplied).toBe(true);

    await service.endSession();

    expect(puppeteer.launch).toHaveBeenCalledTimes(2);
    expect(service.getBrowserInstance()).not.toBe(browser);
    expect(service.getLaunchConfig()?.runtimeSettingsApplied).toBeUndefined();
    expect(preparePage).toHaveBeenCalledOnce();
    await service.shutdown(ShutdownReason.SESSION_END);
  });

  test("compares the next launch against the timezone a reuse policy applied", async () => {
    const { service } = lifecycleFixture();
    service.setReusePolicy({ canReuse: () => true, prepare: vi.fn() });
    const browser = await service.launch({
      options: { headless: false },
      timezone: Promise.resolve("UTC"),
    });

    await service.startNewSession({
      ...service.getLaunchConfig()!,
      timezone: Promise.resolve("Asia/Tokyo"),
      extra: { session: { id: "reused" } },
    });
    expect(service.getBrowserInstance()).toBe(browser);

    service.setReusePolicy({ canReuse: () => false, prepare: vi.fn() });
    await service.startNewSession({
      ...service.getLaunchConfig()!,
      extra: { session: { id: "relaunch" } },
    });

    expect(service.getBrowserInstance()).not.toBe(browser);
    expect(service.getLastLaunchOutcome()).toEqual({ reused: false, mismatches: ["unknown"] });
    await service.shutdown(ShutdownReason.SESSION_END);
  });

  test("reuses the idle browser when a launch hook adds metadata", async () => {
    const { service } = lifecycleFixture();
    service.registerLaunchHook((config) => {
      config.extra = { ...config.extra, idle: { tag: "metadata" } };
    });
    const browser = await service.launch();

    await expect(service.launch()).resolves.toBe(browser);

    expect(puppeteer.launch).toHaveBeenCalledOnce();
    await service.shutdown(ShutdownReason.SESSION_END);
  });

  test("loads session extensions into the running browser when the policy asks", async () => {
    const { service } = lifecycleFixture();
    service.setReusePolicy(
      forSessions(async (config) => {
        config.extra = { ...config.extra, orgExtensions: { paths: ["/session/org-extension"] } };
        await service.loadSessionExtensions(config);
      }),
    );
    const browser = await service.launch();
    vi.mocked(getExtensionPaths).mockResolvedValue(["/extensions/secret-manager"]);
    await service.startNewSession({
      ...service.getLaunchConfig()!,
      extensions: ["secret-manager"],
      extra: { session: { id: "session" } },
    });

    const cdp = await browser.target().createCDPSession();
    const sent = vi.mocked(cdp.send).mock.calls;
    expect(sent.filter(([method]) => method === "Extensions.loadUnpacked")).toEqual([
      ["Extensions.loadUnpacked", { path: "/extensions/secret-manager" }],
      ["Extensions.loadUnpacked", { path: "/session/org-extension" }],
    ]);
    expect(service.getBrowserInstance()).toBe(browser);
    expect(puppeteer.launch).toHaveBeenCalledOnce();

    await service.loadSessionExtensions(service.getLaunchConfig()!);
    expect(sent.filter(([method]) => method === "Extensions.loadUnpacked")).toHaveLength(2);

    await service.loadSessionExtensions({ options: { headless: true } });
    expect(vi.mocked(getExtensionPaths)).toHaveBeenLastCalledWith(["recorder"]);
    await service.shutdown(ShutdownReason.SESSION_END);
  });

  test("launches with extra disabled features and without an extension allow-list on request", async () => {
    const launched = () => vi.mocked(puppeteer.launch).mock.lastCall![0]!;
    const plain = lifecycleFixture();
    vi.mocked(getExtensionPaths).mockResolvedValue(["/extensions/recorder"]);
    await plain.service.launch();
    expect(launched().args).toContain("--disable-extensions-except=/extensions/recorder");
    expect(launched().args!.join(" ")).not.toContain("SpareRendererForSitePerProcess");
    expect(launched().ignoreDefaultArgs).toEqual(["--enable-automation"]);
    await plain.service.shutdown(ShutdownReason.SESSION_END);

    const reusable = lifecycleFixture();
    await reusable.service.launch({
      options: {
        runtimeExtensions: true,
        disableFeatures: ["SpareRendererForSitePerProcess", "UseBoringSSLForRandBytes"],
      },
    });
    const features = launched().args!.find((arg) => arg.startsWith("--disable-features="));
    expect(features).toMatch(/,SpareRendererForSitePerProcess,UseBoringSSLForRandBytes$/);
    expect(launched().args).toContain("--load-extension=/extensions/recorder");
    expect(launched().args!.join(" ")).not.toContain("--disable-extensions-except");
    expect(launched().ignoreDefaultArgs).toContain("--disable-extensions");
    expect(launched()).not.toHaveProperty("runtimeExtensions");
    expect(launched()).not.toHaveProperty("disableFeatures");
    await reusable.service.shutdown(ShutdownReason.SESSION_END);
  });

  test("keeps pool fingerprint headers off sessions that skip fingerprint injection", async () => {
    const { service } = lifecycleFixture();
    service.setReusePolicy(
      forSessions(async (config) => {
        config.fingerprint = {
          fingerprint: { navigator: { userAgent: "Pool/1" } },
          headers: { "user-agent": "Pool/1", "sec-ch-ua": '"Pool";v="1"' },
        } as never;
        config.skipFingerprintInjection = true;
      }),
    );
    await service.launch({ options: { headless: false }, skipFingerprintInjection: true });
    await service.startNewSession({
      ...service.getLaunchConfig()!,
      customHeaders: { "X-Session": "native" },
      extra: { session: { id: "native" } },
    });

    const page = await service.getPrimaryPage();
    expect(page.setExtraHTTPHeaders).toHaveBeenCalledWith({ "X-Session": "native" });
    await service.shutdown(ShutdownReason.SESSION_END);
  });

  test("tears down the idle browser before running incoming launch hooks", async () => {
    const { service, events } = lifecycleFixture();
    await service.launch();
    const idleConfig = service.getLaunchConfig();
    const incoming = sessionConfig("incoming", "incoming-metadata");
    events.length = 0;

    await service.startNewSession(incoming);

    expect(events.map((event) => event.phase)).toEqual(["shutdown", "launch"]);
    expect(events[0].config?.extra).toEqual(idleConfig?.extra);
    expect(events[1].config).toBe(incoming);
    await service.shutdown(ShutdownReason.SESSION_END);
  });

  test("passes outgoing metadata to shutdown hooks during relaunch", async () => {
    const { service, events } = lifecycleFixture();
    const outgoing = sessionConfig("outgoing", "outgoing-metadata");
    const incoming = sessionConfig("incoming", "incoming-metadata");
    await service.startNewSession(outgoing);
    events.length = 0;

    await service.startNewSession(incoming);

    expect(events.map((event) => event.phase)).toEqual(["shutdown", "launch"]);
    expect(events[0].config?.extra).toBe(outgoing.extra);
    expect(events[1].config).toBe(incoming);
    await service.shutdown(ShutdownReason.SESSION_END);
    expect(events.at(-1)?.config?.extra).toBe(incoming.extra);
  });

  test("updates shutdown ownership when reusing the browser", async () => {
    const { service, events } = lifecycleFixture();
    await service.startNewSession(sessionConfig("first", "shared-metadata"));
    const browser = service.getBrowserInstance();
    const second = sessionConfig("second", "shared-metadata");
    events.length = 0;

    await service.startNewSession(second);

    expect(service.getBrowserInstance()).toBe(browser);
    expect(puppeteer.launch).toHaveBeenCalledOnce();
    expect(events).toEqual([]);
    await service.shutdown(ShutdownReason.SESSION_END);
    expect(events).toEqual([{ phase: "shutdown", config: second }]);
    expect(events[0].config).toBe(second);
  });

  test("reuses the browser when the primary page is already closed", async () => {
    const { service } = lifecycleFixture();
    await service.startNewSession(sessionConfig("first", "shared-metadata"));
    const closed = {
      isClosed: () => true,
      close: vi.fn().mockRejectedValue(new Error("Protocol error: Connection closed.")),
    };
    Object.assign(service as unknown as Record<string, unknown>, { primaryPage: closed });

    await service.startNewSession(sessionConfig("second", "shared-metadata"));

    expect(closed.close).not.toHaveBeenCalled();
    expect(await service.getPrimaryPage()).not.toBe(closed);
    await service.shutdown(ShutdownReason.SESSION_END);
  });

  test("leaves no rejection behind when a page closes during setup", async () => {
    const { service } = lifecycleFixture();
    await service.startNewSession({
      ...sessionConfig("first", "first-metadata"),
      options: { headless: true },
    });
    let closed = false;
    const page = {
      isClosed: () => closed,
      url: () => "about:blank",
      on: vi.fn(),
      evaluateOnNewDocument: vi.fn(async () => {
        closed = true;
        throw new Error("Protocol error (Page.addScriptToEvaluateOnNewDocument): Target closed");
      }),
    };
    const target = { _targetId: "closing", type: () => "page", page: async () => page };

    await (
      service as unknown as { handleNewTarget: (target: unknown) => Promise<void> }
    ).handleNewTarget(target);
    await vi.advanceTimersByTimeAsync(0);

    expect(page.evaluateOnNewDocument).toHaveBeenCalledOnce();
    await service.shutdown(ShutdownReason.SESSION_END);
  });

  test("retains hook ownership across session end and the next idle-browser relaunch", async () => {
    const { service, events } = lifecycleFixture();
    const first = sessionConfig("first", "first-metadata");
    const second = sessionConfig("second", "second-metadata");
    await service.startNewSession(first);
    events.length = 0;

    await service.endSession();

    expect(events.map((event) => event.phase)).toEqual(["shutdown", "launch"]);
    expect(events[0].config?.extra).toBe(first.extra);
    expect(events[1].config?.extra).toBeUndefined();
    events.length = 0;

    await service.startNewSession(second);

    expect(events.map((event) => event.phase)).toEqual(["shutdown", "launch"]);
    expect(events[0].config?.extra).toBeUndefined();
    expect(events[1].config).toBe(second);
    await service.shutdown(ShutdownReason.SESSION_END);
  });

  test("does not pass incoming metadata to cleanup when a launch hook fails", async () => {
    const { service, events } = lifecycleFixture();
    await service.launch();
    const incoming = sessionConfig("incoming", "incoming-metadata");
    events.length = 0;
    service.registerLaunchHook(() => {
      throw new Error("Fixture launch hook failed");
    });
    const launch = service.launch.bind(service);
    vi.spyOn(service, "launch").mockImplementation((config) => launch(config, { maxAttempts: 1 }));

    await expect(service.startNewSession(incoming)).rejects.toThrow("Fixture launch hook failed");

    expect(events.map((event) => event.phase)).toEqual(["shutdown", "launch", "shutdown"]);
    expect(events[0].config?.extra).toBeUndefined();
    expect(events[1].config).toBe(incoming);
    expect(events[2].config).toBeNull();
  });

  function commandEngineCalls() {
    const browsers: Browser[] = [];
    vi.mocked(puppeteer.launch).mockImplementation(async () => {
      const browser = fakeBrowser();
      browsers.push(browser);
      return browser;
    });
    const { service } = lifecycleFixture();
    const calls: string[] = [];
    const engine = {
      prepare: (id: string) => calls.push(`prepare ${id}`),
      browserLaunched: (browser: Browser) => calls.push(`launched ${browsers.indexOf(browser)}`),
      browserReady: () => calls.push("ready"),
      browserClosed: (browser: Browser) => calls.push(`closed ${browsers.indexOf(browser)}`),
      sessionEnded: () => calls.push("ended"),
    };
    const session = { id: "first" };
    service.registerPlugin(
      new CommandsPlugin(engine as unknown as CommandEngine, { id: () => session.id }),
    );
    return { service, browsers, calls, session };
  }

  test("ends the command session before the browser closes", async () => {
    const { service, calls, session } = commandEngineCalls();

    await service.launch();
    await service.startNewSession(sessionConfig("first", "first-metadata"));
    await service.endSession(ShutdownReason.SECURITY_VIOLATION);
    session.id = "second";
    await service.startNewSession(sessionConfig("second", "second-metadata"));
    await service.endSession();

    expect(calls).toEqual([
      "launched 0",
      "ready",
      "prepare first",
      "closed 0",
      "launched 1",
      "ready",
      "ended",
      "closed 1",
      "launched 2",
      "ready",
      "prepare second",
      "closed 2",
      "launched 3",
      "ready",
      "ended",
      "closed 3",
      "launched 4",
      "ready",
    ]);
    await service.shutdown(ShutdownReason.SESSION_END);
  });

  test("ends the command session when the browser crashes", async () => {
    const { service, browsers, calls } = commandEngineCalls();

    await service.launch();
    await service.startNewSession(sessionConfig("first", "first-metadata"));
    (browsers[1] as unknown as EventEmitter).emit("disconnected");
    await vi.waitFor(() => expect(calls).toContain("launched 2"));

    expect(calls.slice(0, 9)).toEqual([
      "launched 0",
      "ready",
      "prepare first",
      "closed 0",
      "launched 1",
      "ready",
      "ended",
      "closed 1",
      "launched 2",
    ]);
    await service.shutdown(ShutdownReason.SESSION_END);
  });
});

describe("CDPService default proxy", () => {
  const launchedArgs = () => vi.mocked(puppeteer.launch).mock.lastCall![0]!.args!;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(puppeteer.launch).mockImplementation(async () => fakeBrowser());
    vi.mocked(getExtensionPaths).mockResolvedValue([]);
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  test("launches the idle browser and its post-session relaunch with the default proxy", async () => {
    const { service } = lifecycleFixture();
    service.setDefaultProxyUrl("http://default-proxy:8000");

    await service.launch();
    expect(launchedArgs()).toContain("--proxy-server=http://default-proxy:8000");

    await service.endSession();
    expect(puppeteer.launch).toHaveBeenCalledTimes(2);
    expect(launchedArgs()).toContain("--proxy-server=http://default-proxy:8000");
  });

  test("reuses the idle browser for a session that doesn't set a proxy", async () => {
    const { service } = lifecycleFixture();
    service.setDefaultProxyUrl("http://default-proxy:8000");
    const browser = await service.launch();

    await service.startNewSession({
      ...service.getLaunchConfig()!,
      extra: { session: { id: "session" } },
    });

    expect(service.getBrowserInstance()).toBe(browser);
    expect(puppeteer.launch).toHaveBeenCalledOnce();
  });

  test("keeps a session's own proxy URL instead of the default", async () => {
    const { service } = lifecycleFixture();
    service.setDefaultProxyUrl("http://default-proxy:8000");

    await service.launch({ options: { headless: false, proxyUrl: "http://session-proxy:3128" } });

    expect(launchedArgs()).toContain("--proxy-server=http://session-proxy:3128");
    expect(launchedArgs()).not.toContain("--proxy-server=http://default-proxy:8000");
  });

  test("launches without a proxy when no default is set", async () => {
    const { service } = lifecycleFixture();

    await service.launch();

    expect(launchedArgs().some((arg) => arg.startsWith("--proxy-server="))).toBe(false);
  });

  test("takes the reuse snapshot before a default proxy set in the next microtask", async () => {
    const { service } = lifecycleFixture();

    const launching = service.launch();
    void Promise.resolve().then(() => service.setDefaultProxyUrl("http://default-proxy:8000"));
    await launching;

    expect(service.getDefaultProxyUrl()).toBe("http://default-proxy:8000");
    expect(launchedArgs().some((arg) => arg.startsWith("--proxy-server="))).toBe(false);
  });

  test("keeps a launch hook's proxy across the post-session relaunch without a default", async () => {
    const { service } = lifecycleFixture();
    service.registerLaunchHook((config) => {
      config.options.proxyUrl = "http://hook-proxy:8000";
    });

    await service.launch();
    expect(launchedArgs()).toContain("--proxy-server=http://hook-proxy:8000");

    await service.endSession();
    expect(puppeteer.launch).toHaveBeenCalledTimes(2);
    expect(launchedArgs()).toContain("--proxy-server=http://hook-proxy:8000");
  });

  test("keeps a first-launch hook's proxy when the lookup fails and no default is set", async () => {
    const { service } = lifecycleFixture();
    let firstLaunch = true;
    service.registerLaunchHook((config) => {
      if (firstLaunch) {
        firstLaunch = false;
        config.options.proxyUrl = "http://hook-proxy:8000";
      }
    });
    const getTimezoneResult = vi
      .spyOn(
        (
          service as unknown as {
            timezoneFetcher: { getTimezoneResult: () => Promise<unknown> };
          }
        ).timezoneFetcher,
        "getTimezoneResult",
      )
      .mockResolvedValue({ timezone: null, error: "unavailable" });

    await service.launch();
    await service.endSession();

    expect(puppeteer.launch).toHaveBeenCalledTimes(2);
    expect(launchedArgs()).toContain("--proxy-server=http://hook-proxy:8000");
    expect(getTimezoneResult).not.toHaveBeenCalled();
  });

  test("lets a session that starts during the boot launch lookup keep its browser", async () => {
    const { service } = lifecycleFixture();
    service.setDefaultProxyUrl("http://default-proxy:8000");
    const fetcher = (
      service as unknown as {
        timezoneFetcher: {
          getTimezoneResult: (...args: unknown[]) => Promise<{ timezone: string | null }>;
        };
      }
    ).timezoneFetcher;
    const lookup = Promise.withResolvers<{ timezone: string | null }>();
    const started = Promise.withResolvers<void>();
    vi.spyOn(fetcher, "getTimezoneResult").mockImplementationOnce(() => {
      started.resolve();
      return lookup.promise;
    });

    const idle = service.launchIdleBrowser();
    await started.promise;
    const session = service.startNewSession({
      options: {},
      extra: { session: { id: "during-boot" } },
    });
    lookup.resolve({ timezone: "UTC" });
    const [, sessionBrowser] = await Promise.all([idle, session]);

    expect(service.getBrowserInstance()).toBe(sessionBrowser);
    expect(sessionBrowser.close).not.toHaveBeenCalled();
    await service.shutdown(ShutdownReason.SESSION_END);
  });

  test("lets a session that starts during the endSession lookup keep its browser", async () => {
    const { service } = lifecycleFixture();
    service.setDefaultProxyUrl("http://default-proxy:8000");
    await service.launch();
    await service.startNewSession({
      options: {},
      timezone: Promise.resolve("UTC"),
      extra: { session: { id: "before-end" } },
    });

    const fetcher = (
      service as unknown as {
        timezoneFetcher: {
          getTimezoneResult: (...args: unknown[]) => Promise<{ timezone: string | null }>;
        };
      }
    ).timezoneFetcher;
    const lookup = Promise.withResolvers<{ timezone: string | null }>();
    const started = Promise.withResolvers<void>();
    vi.spyOn(fetcher, "getTimezoneResult").mockImplementationOnce(() => {
      started.resolve();
      return lookup.promise;
    });

    const ending = service.endSession();
    await started.promise;
    const session = service.startNewSession({
      options: {},
      timezone: Promise.resolve("UTC"),
      extra: { session: { id: "during-end" } },
    });
    lookup.resolve({ timezone: "UTC" });
    const sessionBrowser = await session;
    await ending;

    expect(service.getBrowserInstance()).toBe(sessionBrowser);
    expect(sessionBrowser.close).not.toHaveBeenCalled();
    await service.shutdown(ShutdownReason.SESSION_END);
  });

  test("relaunches an already-running browser when the default proxy is set", async () => {
    const { service } = lifecycleFixture();
    await service.launch();
    expect(launchedArgs().some((arg) => arg.startsWith("--proxy-server="))).toBe(false);

    service.setDefaultProxyUrl("http://default-proxy:8000");
    await service.launch();

    expect(puppeteer.launch).toHaveBeenCalledTimes(2);
    expect(launchedArgs()).toContain("--proxy-server=http://default-proxy:8000");
  });
});

describe("CDPService profile lock", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(puppeteer.launch).mockImplementation(async () => fakeBrowser());
    vi.mocked(getExtensionPaths).mockResolvedValue([]);
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  test("releases a stale lock before each launch and names its own Chrome", async () => {
    const { service } = lifecycleFixture();
    const first = Object.assign(fakeBrowser(), {
      process: () => ({ pid: 4321, kill: vi.fn() }),
    }) as unknown as Browser;
    vi.mocked(puppeteer.launch).mockResolvedValueOnce(first);

    await service.startNewSession(sessionConfig("first", "first-metadata"));
    await service.startNewSession(sessionConfig("second", "second-metadata"));

    expect(vi.mocked(releaseStaleProfileLock).mock.calls).toEqual([
      ["/fixture/browser-data", undefined],
      ["/fixture/browser-data", 4321],
    ]);
    await service.shutdown(ShutdownReason.SESSION_END);
  });

  test("fails without retrying when another process owns the profile", async () => {
    const { service } = lifecycleFixture();
    vi.mocked(releaseStaleProfileLock).mockRejectedValueOnce(
      new ProfileInUseError("/fixture/browser-data", 4105, 3210),
    );

    const attempt = service.launch(sessionConfig("blocked", "blocked-metadata"));

    await expect(attempt).rejects.toBeInstanceOf(ResourceError);
    await expect(attempt).rejects.toThrow(/in use by PID 4105 \(parent 3210\)/);
    expect(releaseStaleProfileLock).toHaveBeenCalledOnce();
    expect(puppeteer.launch).not.toHaveBeenCalled();
  });
});

describe("CDPService overlapping launches", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(puppeteer.launch).mockImplementation(async () => fakeBrowser());
    vi.mocked(getExtensionPaths).mockResolvedValue([]);
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  test("starts a launch only after the previous launch has finished", async () => {
    const { service } = lifecycleFixture();
    const order: string[] = [];
    let launches = 0;
    vi.mocked(puppeteer.launch).mockImplementation(async () => {
      const id = ++launches;
      order.push(`launch ${id}`);
      if (id === 1) {
        await new Promise((resolve) => setTimeout(resolve, 1_000));
      }
      const browser = fakeBrowser();
      vi.mocked(browser.close).mockImplementation(async () => {
        order.push(`close ${id}`);
      });
      order.push(`ready ${id}`);
      return browser;
    });

    const idle = service.launch(sessionConfig("idle", "idle-metadata"));
    await vi.waitFor(() => expect(order).toEqual(["launch 1"]));
    const session = service.startNewSession(sessionConfig("session", "session-metadata"));
    await vi.advanceTimersByTimeAsync(1_000);
    const [, browser] = await Promise.all([idle, session]);

    expect(order).toEqual(["launch 1", "ready 1", "close 1", "launch 2", "ready 2"]);
    expect(service.getBrowserInstance()).toBe(browser);
    await service.shutdown(ShutdownReason.SESSION_END);
  });

  test.each(["canReuse", "prepare"])(
    "releases the launch queue when %s times out",
    async (hook) => {
      const { service } = lifecycleFixture();
      const options = sessionConfig("idle", "shared");
      await service.launch(options);
      const stalled = Promise.withResolvers<void>();
      const canReuse = vi.fn().mockReturnValue(true);
      const prepare = vi.fn().mockResolvedValue(undefined);
      if (hook === "canReuse") {
        canReuse.mockReturnValueOnce(stalled.promise.then(() => true));
      } else {
        prepare.mockImplementationOnce(async (next) => {
          await stalled.promise;
          await service.loadSessionExtensions(next);
        });
      }
      service.setReusePolicy({ canReuse, prepare });

      const expired = { ...options, extra: { orgExtensions: { paths: ["/expired"] } } };
      const timeout = expect(service.startNewSession(expired)).rejects.toThrow(LaunchTimeoutError);
      const queued = service.startNewSession({ ...options });
      await vi.advanceTimersByTimeAsync(60_000);
      await timeout;
      const browser = await queued;
      stalled.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(expired.runtimeSettingsApplied).toBeUndefined();
      const cdp = await browser.target().createCDPSession();
      expect(cdp.send).not.toHaveBeenCalledWith("Extensions.loadUnpacked", { path: "/expired" });
      await service.shutdown(ShutdownReason.SESSION_END);
    },
  );

  test("closes a browser that starts after its launch attempt timed out", async () => {
    const { service } = lifecycleFixture();
    const late = fakeBrowser();
    vi.mocked(puppeteer.launch).mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 61_000));
      return late;
    });

    const timedOut = expect(
      service.launch(sessionConfig("first", "first-metadata")),
    ).rejects.toThrow(LaunchTimeoutError);
    await vi.advanceTimersByTimeAsync(60_000);
    await timedOut;
    const current = await service.launch(sessionConfig("second", "second-metadata"));
    await vi.advanceTimersByTimeAsync(1_000);

    expect(late.close).toHaveBeenCalledOnce();
    expect(service.getBrowserInstance()).toBe(current);
    await service.shutdown(ShutdownReason.SESSION_END);
  });

  test("does not launch a browser once its launch attempt timed out", async () => {
    const { service } = lifecycleFixture();
    let stalled = false;
    service.registerLaunchHook(async () => {
      if (!stalled) {
        stalled = true;
        await new Promise((resolve) => setTimeout(resolve, 61_000));
      }
    });

    const timedOut = expect(
      service.launch(sessionConfig("first", "first-metadata")),
    ).rejects.toThrow(LaunchTimeoutError);
    await vi.advanceTimersByTimeAsync(60_000);
    await timedOut;
    const current = await service.launch(sessionConfig("second", "second-metadata"));
    await vi.advanceTimersByTimeAsync(1_000);

    expect(puppeteer.launch).toHaveBeenCalledOnce();
    expect(service.getBrowserInstance()).toBe(current);
    await service.shutdown(ShutdownReason.SESSION_END);
  });
});

describe("CDPService downloads", () => {
  beforeEach(() => {
    vi.mocked(getExtensionPaths).mockResolvedValue([]);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  test("keeps the session that set the download folder open", async () => {
    const browser = fakeBrowser();
    vi.mocked(puppeteer.launch).mockImplementation(async () => browser);
    const service = new CDPService({}, logger as unknown as FastifyBaseLogger);
    await service.launch();
    const session = await browser.target().createCDPSession();
    expect(session.send).toHaveBeenCalledWith(
      "Browser.setDownloadBehavior",
      expect.objectContaining({ behavior: "allow", eventsEnabled: true }),
    );
    expect(session.detach).not.toHaveBeenCalled();
    await service.shutdown(ShutdownReason.SESSION_END);
  });
});

describe("CDPService cookies", () => {
  test("reads the default context cookies from the browser, not from a page", async () => {
    const service = new CDPService({}, logger as unknown as FastifyBaseLogger);
    const browser = {
      send: vi.fn().mockResolvedValue({ cookies: [{ name: "own" }] }),
      detach: vi.fn().mockResolvedValue(undefined),
    };
    const foreign = { send: vi.fn().mockResolvedValue({ cookies: [{ name: "foreign" }] }) };
    const main = {};
    Object.assign(service as unknown as Record<string, unknown>, {
      primaryPage: { isClosed: () => true },
      browserInstance: {
        defaultBrowserContext: () => main,
        target: () => ({ createCDPSession: async () => browser }),
        targets: () => [
          { type: () => "page", browserContext: () => main, _session: () => foreign },
        ],
      },
    });
    expect(await service.getCookies()).toEqual([{ name: "own" }]);
    expect(browser.send).toHaveBeenCalledWith("Storage.getCookies");
    expect(browser.detach).toHaveBeenCalled();
    expect(foreign.send).not.toHaveBeenCalled();
  });
});

describe("CDPService launch outcome", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(puppeteer.launch).mockImplementation(async () => fakeBrowser());
    vi.mocked(getExtensionPaths).mockResolvedValue([]);
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  test("is null before the first launch", () => {
    const { service } = lifecycleFixture();
    expect(service.getLastLaunchOutcome()).toBeNull();
  });

  test("marks the first launch as having no previous instance", async () => {
    const { service } = lifecycleFixture();
    await service.launch();

    expect(service.getLastLaunchOutcome()).toEqual({
      reused: false,
      mismatches: ["no-instance"],
    });

    await service.shutdown(ShutdownReason.SESSION_END);
  });

  test("records reuse with no mismatches", async () => {
    const { service } = lifecycleFixture();
    await service.launch();

    await service.startNewSession({ ...service.getLaunchConfig()! });

    expect(service.getLastLaunchOutcome()).toEqual({ reused: true, mismatches: [] });

    await service.shutdown(ShutdownReason.SESSION_END);
  });

  test("names every mismatched field when it relaunches", async () => {
    const { service } = lifecycleFixture();
    await service.launch();
    const idle = service.getLaunchConfig()!;

    await service.startNewSession({
      ...idle,
      options: { ...idle.options, proxyUrl: "http://proxy:3128" },
      timezone: Promise.resolve("Asia/Tokyo"),
    });

    expect(service.getLastLaunchOutcome()).toEqual({
      reused: false,
      mismatches: ["proxyUrl", "timezone"],
    });

    await service.shutdown(ShutdownReason.SESSION_END);
  });

  test("names a timezone-only relaunch", async () => {
    const { service } = lifecycleFixture();
    await service.launch();
    const idle = service.getLaunchConfig()!;

    await service.startNewSession({
      ...idle,
      timezone: Promise.resolve("Asia/Tokyo"),
    });

    expect(puppeteer.launch).toHaveBeenCalledTimes(2);
    expect(service.getLastLaunchOutcome()).toEqual({
      reused: false,
      mismatches: ["timezone"],
    });

    await service.shutdown(ShutdownReason.SESSION_END);
  });

  test("relaunches past an unserialisable extra without throwing", async () => {
    const { service } = lifecycleFixture();
    await service.launch();
    const idle = service.getLaunchConfig()!;

    await service.startNewSession({
      ...idle,
      options: { ...idle.options, proxyUrl: "http://proxy:3128" },
      extra: { counter: 1n },
    });

    expect(puppeteer.launch).toHaveBeenCalledTimes(2);
    expect(service.getLastLaunchOutcome()).toEqual({
      reused: false,
      mismatches: ["proxyUrl", "extra"],
    });

    await service.shutdown(ShutdownReason.SESSION_END);
  });

  test("keeps a timezone reason across a retry after a hook failure", async () => {
    vi.useRealTimers();
    const { service } = lifecycleFixture();
    await service.launch();
    const idle = service.getLaunchConfig()!;
    let failNext = true;
    service.registerLaunchHook(() => {
      if (failNext) {
        failNext = false;
        throw new Error("hook failed before validation");
      }
    });

    await service.startNewSession({
      ...idle,
      timezone: Promise.resolve("Asia/Tokyo"),
    });

    expect(puppeteer.launch).toHaveBeenCalledTimes(2);
    expect(service.getLastLaunchOutcome()).toEqual({ reused: false, mismatches: ["timezone"] });

    await service.shutdown(ShutdownReason.SESSION_END);
  });

  test("keeps the relaunch reason when a retry reuses the replacement browser", async () => {
    vi.useRealTimers();
    const { service } = lifecycleFixture();
    await service.launch();
    const idle = service.getLaunchConfig()!;
    const replacement = fakeBrowser();
    vi.mocked(puppeteer.launch).mockResolvedValueOnce(replacement);
    vi.mocked(replacement.pages).mockRejectedValueOnce(new Error("page access failed"));

    await service.startNewSession({
      ...idle,
      options: { ...idle.options, proxyUrl: "http://proxy:3128" },
      timezone: Promise.resolve("UTC"),
    });

    expect(puppeteer.launch).toHaveBeenCalledTimes(2);
    expect(service.getLastLaunchOutcome()).toEqual({
      reused: false,
      mismatches: ["proxyUrl"],
    });

    await service.shutdown(ShutdownReason.SESSION_END);
  });

  test("clears the outcome on terminal failure", async () => {
    const { service } = lifecycleFixture();
    await service.launch();
    const idle = service.getLaunchConfig()!;

    await expect(
      service.startNewSession({
        ...idle,
        dimensions: { width: 0, height: 0 },
      }),
    ).rejects.toThrow();

    expect(service.getLastLaunchOutcome()).toBeNull();
  });
});

describe("CDPService session data", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function stateFixture(cookieSend: () => Promise<unknown>) {
    const service = new CDPService({}, logger as unknown as FastifyBaseLogger);
    Object.assign(service as unknown as Record<string, unknown>, {
      launchConfig: { userDataDir: "/fixture/browser-data" },
      primaryPage: { isClosed: () => false },
      browserInstance: {
        pages: async () => [],
        target: () => ({
          createCDPSession: async () => ({ send: cookieSend, detach: async () => {} }),
        }),
      },
      chromeSessionService: {
        getSessionData: async () => ({
          localStorage: { "example.com": { saved: "1" } },
          sessionStorage: { "example.com": { step: "2" } },
        }),
      },
    });
    return service;
  }

  test("saves disk storage when the browser never answers the cookie read", async () => {
    vi.useFakeTimers();
    const service = stateFixture(() => new Promise(() => {}));

    const pending = service.getBrowserState();
    await vi.advanceTimersByTimeAsync(20_000);

    await expect(pending).resolves.toEqual({
      localStorage: { "example.com": { saved: "1" } },
      sessionStorage: { "example.com": { step: "2" } },
      indexedDB: {},
    });
  });

  test("saves disk storage when the cookie read fails", async () => {
    const service = stateFixture(async () => {
      throw new Error("Protocol error (Storage.getCookies): Target closed");
    });

    const state = await service.getBrowserState();

    expect(state.localStorage).toEqual({ "example.com": { saved: "1" } });
    expect(state.cookies).toBeUndefined();
  });
});
