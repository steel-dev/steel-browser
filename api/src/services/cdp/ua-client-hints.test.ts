import fs from "node:fs";
import http, { type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import type { FastifyBaseLogger } from "fastify";
import type { Page } from "puppeteer-core";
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

const chrome = process.env.CHROME_EXECUTABLE_PATH;

const DESKTOP_UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36";
const BRANDS = [
  { brand: "Chromium", version: "145" },
  { brand: "Google Chrome", version: "145" },
  { brand: "Not?A_Brand", version: "24" },
];

const desktopFingerprint = {
  fingerprint: {
    navigator: {
      userAgent: DESKTOP_UA,
      platform: "Linux x86_64",
      maxTouchPoints: 0,
      hardwareConcurrency: 8,
      deviceMemory: 8,
      userAgentData: {
        brands: BRANDS,
        fullVersionList: BRANDS.map((b) => ({ ...b, version: `${b.version}.0.7632.0` })),
        uaFullVersion: "145.0.7632.0",
        platform: "Linux",
        platformVersion: "6.8.0",
        architecture: "x86",
        bitness: "64",
        model: "",
        mobile: false,
      },
    },
    screen: { width: 1920, height: 1080, devicePixelRatio: 1 },
    videoCard: {
      vendor: "Google Inc. (Intel)",
      renderer: "ANGLE (Intel, Mesa Intel(R) UHD Graphics 620, OpenGL 4.6)",
    },
  },
  // Not the host's own locale, so the test can tell the override from Chrome's default.
  headers: { "accept-language": "de-DE,de;q=0.9" },
} as unknown as BrowserLauncherOptions["fingerprint"];

function readIdentity(page: Page) {
  return page.evaluate(async () => {
    const uaData = (navigator as any).userAgentData;
    const high = await uaData?.getHighEntropyValues(["platformVersion", "uaFullVersion"]);
    return {
      navigatorPlatform: navigator.platform,
      languages: [...navigator.languages],
      brands: uaData?.brands.map(
        (b: { brand: string; version: string }) => `${b.brand} ${b.version}`,
      ),
      platform: uaData?.platform,
      mobile: uaData?.mobile,
      platformVersion: high?.platformVersion,
      uaFullVersion: high?.uaFullVersion,
    };
  });
}

describe.skipIf(!chrome)("CDPService desktop User-Agent overrides", () => {
  let server: http.Server;
  let origin: string;
  let dataDir: string;
  let service: CDPService | undefined;
  const requests: IncomingHttpHeaders[] = [];

  beforeAll(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "steel-ua-ch-"));
    server = http.createServer((req, res) => {
      requests.push(req.headers);
      res.writeHead(200, { "content-type": "text/html" }).end("<p>ok</p>");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    // 127.0.0.1 is a secure context, so navigator.userAgentData is exposed.
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await service?.shutdown(ShutdownReason.SESSION_END).catch(() => {});
    service = undefined;
    requests.length = 0;
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  async function start() {
    service = new CDPService({}, logger as unknown as FastifyBaseLogger, undefined, false);
    return service.startNewSession({
      options: {
        headless: true,
        args: ["--no-sandbox", "--remote-debugging-address=127.0.0.1", "--remote-debugging-port=0"],
      },
      fingerprint: desktopFingerprint,
      userDataDir: fs.mkdtempSync(path.join(dataDir, "profile-")),
    });
  }

  const expected = {
    navigatorPlatform: "Linux x86_64",
    languages: ["de-DE", "de"],
    brands: ["Chromium 145", "Google Chrome 145", "Not?A_Brand 24"],
    platform: "Linux",
    mobile: false,
    platformVersion: "6.8.0",
    uaFullVersion: "145.0.7632.0",
  };

  test("exposes the fingerprint's identity on the primary page", async () => {
    await start();
    const page = await service!.getPrimaryPage();
    await page.goto(origin);

    expect(await page.evaluate(() => navigator.userAgent)).toBe(DESKTOP_UA);
    expect(await readIdentity(page)).toEqual(expected);
    expect(requests.at(-1)?.["accept-language"]).toMatch(/^de-DE,de/);
    expect(requests.at(-1)?.["sec-ch-ua-platform"]).toBe('"Linux"');
    expect(requests.at(-1)?.["sec-ch-ua"]).toContain('"Google Chrome";v="145"');
  });

  test("exposes the same identity in a tab opened later", async () => {
    const browser = await start();
    const tab = await browser.newPage();
    await service!.waitForPageSetup(tab);
    await tab.goto(origin);

    expect(await readIdentity(tab)).toEqual(expected);
  });

  test("keeps the identity across navigations", async () => {
    await start();
    const page = await service!.getPrimaryPage();
    await page.goto(origin);
    await page.goto(`${origin}/second`);

    expect(await readIdentity(page)).toEqual(expected);
  });
});
