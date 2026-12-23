import type { FastifyReply } from "fastify";
import * as mupdf from "mupdf";
import puppeteer, { type Browser } from "puppeteer-core";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { CDPService } from "../../services/cdp/cdp.service.js";
import type { SessionService } from "../../services/session.service.js";
import {
  handlePDF,
  handleScrape,
  handleSearch,
  handleScreenshot,
  PAGE_LOAD_TIMEOUT_MS,
  PAGE_SETUP_TIMEOUT_MS,
  PRIMARY_PAGE_RESET_TIMEOUT_MS,
  pageLoadTimeLeft,
  resetPrimaryPage,
  waitForPageSetup,
} from "./actions.controller.js";
import { ScrapeFormat } from "../../types/index.js";
import { fetchPdf } from "../../utils/scrape/fetchPdf.js";
import { safeGoto } from "../../utils/scrape/safeGoTo.js";

vi.mock("../../utils/scrape/safeGoTo.js", () => ({
  safeGoto: vi.fn().mockResolvedValue({ response: null, isPdf: true, pdfResponse: null }),
}));
vi.mock("../../utils/scrape/fetchPdf.js", () => ({ fetchPdf: vi.fn() }));

function fakePage() {
  return { close: vi.fn().mockResolvedValue(undefined), isClosed: () => false };
}

function pending() {
  const step: { finish: () => void; promise: Promise<void> } = {
    finish: () => {},
    promise: Promise.resolve(),
  };
  step.promise = new Promise<void>((resolve) => {
    step.finish = resolve;
  });
  return step;
}

function browserWithPrimaryPage(
  primaryPage: ReturnType<typeof fakePage>,
  createPage: () => Promise<unknown>,
) {
  const state = {
    primaryPage,
    createPage,
    pluginManager: { onBeforePageClose: vi.fn().mockResolvedValue(undefined) },
  };
  const browserService = {
    refreshPrimaryPage: (signal?: AbortSignal) =>
      CDPService.prototype.refreshPrimaryPage.call(state as never, signal),
  };
  return { state, browserService };
}

function browserWithSlowPageCreation(primaryPage: ReturnType<typeof fakePage>) {
  const creation: { finish?: (page: unknown) => void } = {};
  const { state, browserService } = browserWithPrimaryPage(
    primaryPage,
    () =>
      new Promise((resolve) => {
        creation.finish = resolve;
      }),
  );
  return { state, browserService, creation };
}

describe("resetPrimaryPage", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("refreshes the primary page", async () => {
    const browserService = { refreshPrimaryPage: vi.fn().mockResolvedValue(undefined) };

    await resetPrimaryPage(browserService as never);

    expect(browserService.refreshPrimaryPage).toHaveBeenCalledOnce();
    expect(browserService.refreshPrimaryPage.mock.calls[0][0].aborted).toBe(false);
  });

  it("stops waiting on a refresh that never finishes and abandons it", async () => {
    vi.useFakeTimers();
    const browserService = {
      refreshPrimaryPage: vi.fn((_signal: AbortSignal) => new Promise<void>(() => {})),
    };

    const reset = resetPrimaryPage(browserService as never);
    await vi.advanceTimersByTimeAsync(PRIMARY_PAGE_RESET_TIMEOUT_MS);

    await expect(reset).resolves.toBeUndefined();
    expect(browserService.refreshPrimaryPage.mock.calls[0][0].aborted).toBe(true);
  });

  it("does not let a failed refresh replace the original error", async () => {
    const browserService = {
      refreshPrimaryPage: vi.fn().mockRejectedValue(new Error("Browser instance not initialized")),
    };

    await expect(resetPrimaryPage(browserService as never)).resolves.toBeUndefined();
  });

  it("keeps a refresh that finishes late from closing the page the next action uses", async () => {
    vi.useFakeTimers();
    const current = fakePage();
    const late = fakePage();
    const { state, browserService, creation } = browserWithSlowPageCreation(current);

    const reset = resetPrimaryPage(browserService as never);
    await vi.advanceTimersByTimeAsync(PRIMARY_PAGE_RESET_TIMEOUT_MS);
    await reset;

    creation.finish?.(late);
    await vi.advanceTimersByTimeAsync(0);

    expect(state.primaryPage).toBe(current);
    expect(current.close).not.toHaveBeenCalled();
    expect(state.pluginManager.onBeforePageClose).not.toHaveBeenCalled();
    expect(late.close).toHaveBeenCalledOnce();
  });

  it("keeps the old page for the next action when plugin cleanup outlasts the reset", async () => {
    vi.useFakeTimers();
    const current = fakePage();
    const fresh = fakePage();
    const cleanup = pending();
    const { state, browserService } = browserWithPrimaryPage(current, async () => fresh);
    state.pluginManager.onBeforePageClose.mockImplementation(() => cleanup.promise);

    const reset = resetPrimaryPage(browserService as never);
    await vi.advanceTimersByTimeAsync(PRIMARY_PAGE_RESET_TIMEOUT_MS);
    await reset;
    const nextActionPage = state.primaryPage;

    cleanup.finish();
    await vi.advanceTimersByTimeAsync(0);

    expect(nextActionPage).toBe(current);
    expect(state.primaryPage).toBe(current);
    expect(current.close).not.toHaveBeenCalled();
    expect(fresh.close).toHaveBeenCalledOnce();
  });

  it("gives the next action the new page when closing the old one outlasts the reset", async () => {
    vi.useFakeTimers();
    const current = fakePage();
    const fresh = fakePage();
    const closing = pending();
    current.close.mockImplementation(() => closing.promise);
    const { state, browserService } = browserWithPrimaryPage(current, async () => fresh);

    const reset = resetPrimaryPage(browserService as never);
    await vi.advanceTimersByTimeAsync(PRIMARY_PAGE_RESET_TIMEOUT_MS);
    await reset;
    const nextActionPage = state.primaryPage;

    closing.finish();
    await vi.advanceTimersByTimeAsync(0);

    expect(nextActionPage).toBe(fresh);
    expect(state.primaryPage).toBe(fresh);
    expect(fresh.close).not.toHaveBeenCalled();
  });
});

describe("waitForPageSetup", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("waits for the page to finish its setup", async () => {
    let finish: () => void = () => {};
    const browserService = {
      getLaunchConfig: () => undefined,
      waitForPageSetup: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            finish = resolve;
          }),
      ),
    };
    const page = {};
    let ready = false;

    const waiting = waitForPageSetup(browserService as never, page as never).then(() => {
      ready = true;
    });
    await Promise.resolve();
    expect(ready).toBe(false);

    finish();
    await waiting;

    expect(ready).toBe(true);
    expect(browserService.waitForPageSetup).toHaveBeenCalledWith(page);
  });

  it.each([false, true])("times out during page setup (required=%s)", async (requiresSetup) => {
    vi.useFakeTimers();
    const browserService = {
      getLaunchConfig: () => ({ runtimeSettingsApplied: requiresSetup }),
      waitForPageSetup: () => new Promise<void>(() => {}),
    };
    const waiting = expect(waitForPageSetup(browserService as never, {} as never));
    const result = requiresSetup
      ? waiting.rejects.toThrow("Timed out")
      : waiting.resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(PAGE_SETUP_TIMEOUT_MS);
    await result;
  });
});

describe("pageLoadTimeLeft", () => {
  it("leaves the PDF download whatever the navigation did not use", () => {
    expect(pageLoadTimeLeft(1_200)).toBe(PAGE_LOAD_TIMEOUT_MS - 1_200);
  });

  it("never hands out a non-positive timeout", () => {
    expect(pageLoadTimeLeft(PAGE_LOAD_TIMEOUT_MS)).toBe(1);
    expect(pageLoadTimeLeft(PAGE_LOAD_TIMEOUT_MS + 5_000)).toBe(1);
  });
});

function fixture() {
  const browserService = {
    isRunning: () => true,
    getPrimaryPage: vi.fn().mockRejectedValue(new Error("Primary page failed")),
    refreshPrimaryPage: vi.fn().mockResolvedValue(undefined),
  };
  const proxy = {
    listen: vi.fn().mockRejectedValue(new Error("Proxy failed")),
    close: vi.fn().mockResolvedValue(undefined),
  };
  const sessionService = { proxyFactory: vi.fn().mockResolvedValue(proxy) };
  const reply = { code: vi.fn(), send: vi.fn() };
  reply.code.mockReturnValue(reply);
  return {
    browserService: browserService as unknown as CDPService,
    refresh: browserService.refreshPrimaryPage,
    sessionService: sessionService as unknown as SessionService,
    reply: reply as unknown as FastifyReply,
    status: reply.code,
  };
}

const handlers = [
  ["scrape", handleScrape],
  ["screenshot", handleScreenshot],
  ["pdf", handlePDF],
] as const;

describe("quick action failures", () => {
  it.each(handlers)("%s keeps the primary page when it ran with a proxy", async (_, handle) => {
    const { browserService, refresh, sessionService, reply, status } = fixture();
    const request = { body: { url: "https://example.com", proxyUrl: "http://proxy.test:8080" } };

    await handle(sessionService, browserService, request as never, reply);

    expect(status).toHaveBeenCalledWith(500);
    expect(refresh).not.toHaveBeenCalled();
  });

  it.each(handlers)("%s replaces the primary page that failed", async (_, handle) => {
    const { browserService, refresh, sessionService, reply, status } = fixture();
    const request = { body: { url: "https://example.com" } };

    await handle(sessionService, browserService, request as never, reply);

    expect(status).toHaveBeenCalledWith(500);
    expect(refresh).toHaveBeenCalledOnce();
  });

  it("makes search wait for page setup before using the page", async () => {
    const page = { evaluate: vi.fn(), goto: vi.fn() };
    const browserService = {
      isRunning: () => true,
      getPrimaryPage: vi.fn().mockResolvedValue(page),
      getLaunchConfig: () => ({ runtimeSettingsApplied: true }),
      waitForPageSetup: vi.fn().mockRejectedValue(new Error("setup failed")),
      refreshPrimaryPage: vi.fn().mockResolvedValue(undefined),
    };
    const reply = { code: vi.fn().mockReturnThis(), send: vi.fn() };

    await handleSearch(
      {} as never,
      browserService as never,
      { body: { query: "steel" } } as never,
      reply as never,
    );

    expect(browserService.waitForPageSetup).toHaveBeenCalledWith(page);
    expect(page.evaluate).not.toHaveBeenCalled();
    expect(page.goto).not.toHaveBeenCalled();
  });
});

const chrome = process.env.CHROME_EXECUTABLE_PATH;

describe.skipIf(!chrome)("scrape extraction", () => {
  let browser: Browser;

  beforeAll(async () => {
    browser = await puppeteer.launch({
      executablePath: chrome,
      headless: true,
      args: ["--no-sandbox"],
    });
  });

  afterAll(async () => {
    await browser?.close();
  });

  it("returns empty content when the page has no root element", async () => {
    const page = await browser.newPage();
    await page.setContent("<title>Gone</title><p>hello</p>");
    await page.evaluate(() => document.documentElement.remove());
    const browserService = {
      isRunning: () => true,
      getPrimaryPage: vi.fn().mockResolvedValue(page),
      getLaunchConfig: () => undefined,
      waitForPageSetup: vi.fn().mockResolvedValue(undefined),
      refreshPrimaryPage: vi.fn().mockResolvedValue(undefined),
    };
    const reply = { code: vi.fn().mockReturnThis(), send: vi.fn() };
    const format = [ScrapeFormat.HTML, ScrapeFormat.CLEANED_HTML, ScrapeFormat.MARKDOWN];

    await handleScrape(
      {} as never,
      browserService as never,
      { body: { format } } as never,
      reply as never,
    );

    expect(reply.code).not.toHaveBeenCalled();
    const result = reply.send.mock.calls[0][0];
    expect(result.content.html).toBe("");
    expect(result.content.cleaned_html).toBe("");
    expect(result.content.markdown).toBe("");
    expect(result.metadata.statusCode).toBe(200);
    expect(result.links).toEqual([]);
    await page.close();
  });
});

function onePagePdf() {
  const doc = new mupdf.PDFDocument();
  try {
    const page = doc.addPage([0, 0, 612, 792], 0, {}, "");
    doc.insertPage(-1, page);
    return Buffer.from(doc.saveToBuffer("").asUint8Array());
  } finally {
    doc.destroy();
  }
}

async function scrapePdf(buffer: ReturnType<typeof onePagePdf>) {
  vi.mocked(fetchPdf).mockResolvedValue({
    buffer,
    status: 200,
    headers: { "set-cookie": "token=secret" },
    contentType: "application/pdf",
  });
  const browserService = {
    isRunning: () => true,
    getPrimaryPage: vi.fn().mockResolvedValue({}),
    getLaunchConfig: () => undefined,
    waitForPageSetup: vi.fn().mockResolvedValue(undefined),
    refreshPrimaryPage: vi.fn().mockResolvedValue(undefined),
  };
  const sessionService = { activeSession: { proxyServer: { url: "http://user:pass@proxy.test" } } };
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const reply = { code: vi.fn().mockReturnThis(), send: vi.fn() };
  const request = { body: { url: "https://docs.test/report.pdf?token=secret" }, log };

  await handleScrape(
    sessionService as never,
    browserService as never,
    request as never,
    reply as never,
  );

  return { log, reply };
}

describe("scrape PDF phase log", () => {
  it("logs download time, conversion time and size", async () => {
    const pdf = onePagePdf();
    const { log, reply } = await scrapePdf(pdf);

    expect(reply.code).not.toHaveBeenCalled();
    expect(log.info).toHaveBeenCalledOnce();
    expect(log.info).toHaveBeenCalledWith(
      {
        pdfDownloadMs: expect.any(Number),
        pdfConversionMs: expect.any(Number),
        pdfBytes: pdf.length,
        pdfConverted: true,
        statusCode: 200,
        contentType: "application/pdf",
      },
      "Scrape PDF phases",
    );
  });

  it("logs the phases when conversion fails", async () => {
    const { log, reply } = await scrapePdf(Buffer.from("not a pdf"));

    expect(reply.code).toHaveBeenCalledWith(500);
    expect(log.info).toHaveBeenCalledWith(
      expect.objectContaining({
        pdfDownloadMs: expect.any(Number),
        pdfConversionMs: expect.any(Number),
        pdfBytes: 9,
        pdfConverted: false,
      }),
      "Scrape PDF phases",
    );
  });

  it("keeps the URL, headers and proxy out of the log", async () => {
    const { log } = await scrapePdf(onePagePdf());

    const logged = JSON.stringify([log.info.mock.calls, log.warn.mock.calls, log.error.mock.calls]);
    expect(logged).not.toContain("docs.test");
    expect(logged).not.toContain("secret");
    expect(logged).not.toContain("proxy.test");
  });
});

describe("scrape HTML status code", () => {
  async function scrapeHtml(status: number | null) {
    const response =
      status === null
        ? null
        : {
            status: () => status,
            headers: () => ({ "content-type": "text/html" }),
            url: () => "https://example.test/missing",
          };
    vi.mocked(safeGoto).mockResolvedValueOnce({
      response: response as never,
      isPdf: false,
      pdfResponse: null,
    });
    const page = {
      evaluate: vi
        .fn()
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce({
          html: "<html><body>Not found</body></html>",
          links: [],
          metadata: { title: "", statusCode: 200 },
        }),
    };
    const browserService = {
      isRunning: () => true,
      getPrimaryPage: vi.fn().mockResolvedValue(page),
      getLaunchConfig: () => undefined,
      waitForPageSetup: vi.fn().mockResolvedValue(undefined),
      refreshPrimaryPage: vi.fn().mockResolvedValue(undefined),
    };
    const reply = { code: vi.fn().mockReturnThis(), send: vi.fn() };

    await handleScrape(
      {} as never,
      browserService as never,
      { body: { url: "https://example.test/missing" } } as never,
      reply as never,
    );

    expect(reply.code).not.toHaveBeenCalled();
    return reply.send.mock.calls[0][0];
  }

  it("reports the status of the navigation response", async () => {
    expect((await scrapeHtml(404)).metadata.statusCode).toBe(404);
  });

  it("falls back to 200 when there was no navigation", async () => {
    expect((await scrapeHtml(null)).metadata.statusCode).toBe(200);
  });
});
