import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import type { FastifyBaseLogger } from "fastify";
import puppeteer, { type Browser, type Page } from "puppeteer-core";
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import type { BrowserLauncherOptions } from "../../types/browser.js";
import { CDPService } from "./cdp.service.js";
import { ShutdownReason } from "./plugins/core/base-plugin.js";

vi.mock("../file.service.js", () => ({
  FileService: {
    getInstance: () => ({
      cleanupFiles: vi.fn().mockResolvedValue(undefined),
      getBaseFilesPath: () => os.tmpdir(),
    }),
  },
}));

vi.mock("../timezone-fetcher.service.js", () => ({
  TimezoneFetcher: class {
    getTimezone() {
      return Promise.resolve("UTC");
    }
  },
}));

vi.mock("../../utils/extensions.js", () => ({
  getExtensionPaths: vi.fn().mockResolvedValue([]),
}));

const logger = {
  child: () => logger,
  debug: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
};

const prototype = CDPService.prototype as unknown as {
  requiresRequestInterception(this: {
    launchConfig?: Partial<BrowserLauncherOptions>;
    compiledUrlPatterns: RegExp[];
  }): boolean;
};

function requiresRequestInterception(
  launchConfig?: Partial<BrowserLauncherOptions>,
  compiledUrlPatterns: RegExp[] = [],
) {
  return prototype.requiresRequestInterception.call({ launchConfig, compiledUrlPatterns });
}

describe("CDPService request interception", () => {
  test("leaves interception disabled without blocking features", () => {
    expect(requiresRequestInterception()).toBe(false);
    expect(requiresRequestInterception({ blockAds: false })).toBe(false);
    expect(requiresRequestInterception({ optimizeBandwidth: false })).toBe(false);
    expect(requiresRequestInterception({ optimizeBandwidth: {} })).toBe(false);
  });

  test("enables interception for ad and URL blocking", () => {
    expect(requiresRequestInterception({ blockAds: true })).toBe(true);
    expect(requiresRequestInterception({}, [/ads/])).toBe(true);
  });

  test.each([
    ["blockImages", { blockImages: true }],
    ["blockMedia", { blockMedia: true }],
    ["blockStylesheets", { blockStylesheets: true }],
    ["blockHosts", { blockHosts: ["example.com"] }],
    ["blockUrlPatterns", { blockUrlPatterns: ["**/tracking/**"] }],
  ])("enables interception for optimizeBandwidth %s", (_, optimizeBandwidth) => {
    expect(requiresRequestInterception({ optimizeBandwidth })).toBe(true);
  });
});

describe("CDPService browser requests", () => {
  let dataDir: string;
  let server: http.Server;
  let origin: string;
  let service: CDPService | undefined;
  let client: Browser | undefined;

  beforeAll(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "steel-interception-"));
    server = http.createServer((req, res) => {
      if (req.url === "/basic-auth") {
        if (req.headers.authorization !== `Basic ${Buffer.from("demo:demo").toString("base64")}`) {
          res.writeHead(401, { "WWW-Authenticate": 'Basic realm="test"' }).end("Unauthorized");
          return;
        }
        res.writeHead(200, { "content-type": "text/html" }).end('<img src="/blocked.png">');
        return;
      }
      if (req.url === "/app.js") {
        res.writeHead(200, { "content-type": "application/javascript" });
        res.end(
          `window.external_ = [localStorage.getItem("token"), sessionStorage.getItem("tab")];`,
        );
        return;
      }
      res.writeHead(200, { "content-type": "text/html" });
      res.end(
        `<script>window.inline_ = [localStorage.getItem("token"), sessionStorage.getItem("tab")];</script><script src="/app.js"></script>`,
      );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await client?.disconnect().catch(() => {});
    await service?.shutdown(ShutdownReason.SESSION_END).catch(() => {});
    client = undefined;
    service = undefined;
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  async function start(config: Partial<BrowserLauncherOptions> = {}) {
    service = new CDPService({}, logger as unknown as FastifyBaseLogger, undefined, false);
    await service.startNewSession({
      options: {
        headless: true,
        args: ["--no-sandbox", "--remote-debugging-address=127.0.0.1", "--remote-debugging-port=0"],
      },
      skipFingerprintInjection: true,
      userDataDir: fs.mkdtempSync(path.join(dataDir, "profile-")),
      ...config,
    });
    client = await puppeteer.connect({
      browserWSEndpoint: service.getBrowserInstance()!.wsEndpoint(),
      defaultViewport: null,
    });
    const [page] = await client.pages();
    return page;
  }

  test("closes a new tab when its session settings fail", async () => {
    await start();
    const setup = Promise.withResolvers<void>();
    const preparePage = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockImplementation(async () => {
        await setup.promise;
        throw new Error("setup failed");
      });
    service!.setReusePolicy({ canReuse: () => true, prepare: async () => {}, preparePage });
    const browser = await service!.startNewSession({ ...service!.getLaunchConfig()! });
    const tab = await browser.newPage();
    const result = expect(service!.waitForPageSetup(tab)).rejects.toThrow("setup failed");
    setup.resolve();
    await result;
    expect(tab.isClosed()).toBe(true);
  });

  test("keeps tracking the session page when its setup opens CDP sessions concurrently", async () => {
    await start();
    const preparePage = vi.fn(async (page: Page) => {
      const session = await page.createCDPSession();
      await session.send("Browser.getWindowForTarget");
      await session.detach();
    });
    service!.setReusePolicy({ canReuse: () => true, prepare: async () => {}, preparePage });
    const browser = await service!.startNewSession({
      ...service!.getLaunchConfig()!,
      fingerprint: {
        fingerprint: {
          screen: { width: 1280, height: 720, devicePixelRatio: 1 },
          navigator: { userAgent: "Mozilla/5.0 (X11; Linux x86_64)" },
        },
        headers: {},
      } as unknown as BrowserLauncherOptions["fingerprint"],
    });
    const page = await service!.getPrimaryPage();
    const navigated = vi.fn();
    browser.on("targetchanged", (target) => navigated(target.url()));

    await page.goto(origin);

    expect(preparePage).toHaveBeenCalledOnce();
    expect(await browser.pages()).toContain(page);
    await vi.waitFor(() => expect(navigated).toHaveBeenCalledWith(`${origin}/`));
  });

  test("blocks file:// navigations before the file loads", async () => {
    const secret = path.join(dataDir, "secret.txt");
    fs.writeFileSync(secret, "file-guard-secret");
    const page = await start();
    const endSession = vi.spyOn(service!, "endSession").mockResolvedValue(undefined);
    const session = await page.createCDPSession();

    session.send("Page.navigate", { url: `file://${secret}` }).catch(() => {});
    const seen: string[] = [];
    const deadline = Date.now() + 1500;
    while (Date.now() < deadline) {
      const result = await session
        .send("Runtime.evaluate", {
          expression: "document.documentElement ? document.documentElement.innerText : ''",
          returnByValue: true,
        })
        .catch(() => undefined);
      seen.push(String(result?.result.value ?? ""));
    }

    expect(seen.join("\n")).not.toContain("file-guard-secret");
    expect(endSession).toHaveBeenCalledWith(ShutdownReason.SECURITY_VIOLATION);
  }, 30000);

  test("restores session storage before the page's first script runs", async () => {
    const page = await start({
      sessionContext: {
        localStorage: { [origin]: { token: "session-token" } },
        sessionStorage: { [origin]: { tab: "session-tab" } },
      },
    });

    await page.goto(origin);

    expect(await page.evaluate(() => [(window as any).inline_, (window as any).external_])).toEqual(
      [
        ["session-token", "session-tab"],
        ["session-token", "session-tab"],
      ],
    );
  }, 30000);

  test("lets a connected Puppeteer client answer Basic Auth while filtering requests", async () => {
    const page = await start({ blockAds: true, optimizeBandwidth: { blockImages: true } });
    await page.authenticate({ username: "demo", password: "demo" });
    const failedRequests = vi.fn();
    page.on("requestfailed", (request) =>
      failedRequests(request.url(), request.failure()?.errorText),
    );

    const response = await page.goto(`${origin}/basic-auth`);

    expect(response?.status()).toBe(200);
    expect(failedRequests).toHaveBeenCalledWith(
      `${origin}/blocked.png`,
      expect.stringMatching(/^net::ERR_BLOCKED_BY_CLIENT/),
    );
  }, 30000);
});
