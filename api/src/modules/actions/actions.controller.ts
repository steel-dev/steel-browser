import { FastifyReply } from "fastify";
import { BrowserContext, Page, HTTPResponse } from "puppeteer-core";
import { CDPService } from "../../services/cdp/cdp.service.js";
import { SessionService } from "../../services/session.service.js";
import { ScrapeFormat } from "../../types/index.js";
import { getErrors } from "../../utils/errors.js";
import { updateLog } from "../../utils/logging.js";
import { IProxyServer } from "../../utils/proxy.js";
import {
  cleanHtml,
  getDefuddleContent,
  isJsonContentType,
  jsonToMarkdown,
  stripBase64Images,
} from "../../utils/scrape/index.js";
import { normalizeUrl } from "../../utils/url.js";
import { PDFRequest, ScrapeRequest, ScreenshotRequest, SearchRequest } from "./actions.schema.js";
import { DefuddleResponse } from "defuddle";
import { fetchPdf } from "../../utils/scrape/fetchPdf.js";
import type { PdfConversion } from "../../utils/scrape/pdfToHtml.js";
import { safeGoto } from "../../utils/scrape/safeGoTo.js";

export const PRIMARY_PAGE_RESET_TIMEOUT_MS = 5_000;
export const PAGE_SETUP_TIMEOUT_MS = 3_000;
export const PAGE_LOAD_TIMEOUT_MS = 30_000;

async function closeEphemeralContext(context: BrowserContext | null): Promise<void> {
  if (!context) return;
  await context.close().catch(() => {});
}

function pageProxyUrl(
  sessionService: SessionService,
  proxy: IProxyServer | null,
  browserService: CDPService,
): string | undefined {
  return (
    proxy?.url ??
    sessionService.activeSession?.proxyServer?.url ??
    browserService.getLaunchConfig()?.options?.proxyUrl
  );
}

export function pageLoadTimeLeft(navigationMs: number): number {
  return Math.max(1, PAGE_LOAD_TIMEOUT_MS - navigationMs);
}

async function settleWithin(
  work: Promise<unknown>,
  timeoutMs: number,
  onTimeout?: () => void,
): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      onTimeout?.();
      resolve();
    }, timeoutMs);
  });
  await Promise.race([work.then(noop, noop), timeout]);
  clearTimeout(timer);
}

function noop() {}

export async function resetPrimaryPage(browserService: CDPService): Promise<void> {
  const abandon = new AbortController();
  await settleWithin(
    browserService.refreshPrimaryPage(abandon.signal),
    PRIMARY_PAGE_RESET_TIMEOUT_MS,
    () => abandon.abort(),
  );
}

export async function waitForPageSetup(browserService: CDPService, page: Page): Promise<void> {
  const requiresSetup = browserService.getLaunchConfig()?.runtimeSettingsApplied;
  const setup = browserService.waitForPageSetup(page);
  let timedOut = false;
  await settleWithin(setup, PAGE_SETUP_TIMEOUT_MS, () => {
    timedOut = true;
  });
  if (requiresSetup) {
    if (timedOut) throw new Error("Timed out configuring the session page");
    await setup;
  }
}

export const handleScrape = async (
  sessionService: SessionService,
  browserService: CDPService,
  request: ScrapeRequest,
  reply: FastifyReply,
) => {
  const startTime = Date.now();
  let times: Record<string, number> = {};
  const { url, format, screenshot, pdf, proxyUrl, logUrl, delay, removeBase64Images } =
    request.body;

  let proxy: IProxyServer | null = null;
  let context: BrowserContext | null = null;

  try {
    if (proxyUrl) {
      proxy = await sessionService.proxyFactory(proxyUrl);
      await proxy.listen();
    }
    times.proxyTime = Date.now() - startTime;

    let page: Page;
    let response: HTTPResponse | null = null;
    let pdfResponse: HTTPResponse | null = null;

    if (!browserService.isRunning()) {
      await browserService.launch();
    }

    if (proxy) {
      context = await browserService.createBrowserContext(proxy.url);
      page = await context.newPage();
      times.proxyPageTime = Date.now() - startTime - times.proxyTime;
    } else {
      page = await browserService.getPrimaryPage();
      times.pageTime = Date.now() - startTime - times.proxyTime;
    }
    await waitForPageSetup(browserService, page);

    // PDF retrieval will use node fetch with session cookies; removed CDP tracking

    let normalizedUrl: string | null = null;
    if (url) {
      normalizedUrl = normalizeUrl(url);
      if (!normalizedUrl) {
        throw new Error(`Invalid URL: ${url}`);
      }
    }

    const navigationStart = Date.now();
    const safeResponse = normalizedUrl
      ? await safeGoto(page, normalizedUrl, {
          timeout: PAGE_LOAD_TIMEOUT_MS,
          waitUntil: "domcontentloaded",
        })
      : { response: null, isPdf: false, pdfResponse: null };
    const navigationMs = Date.now() - navigationStart;

    response = safeResponse.response !== null ? safeResponse.response : safeResponse.pdfResponse;
    pdfResponse = safeResponse.pdfResponse;
    const isPdf = safeResponse.isPdf;

    if (delay) {
      await new Promise((resolve) => setTimeout(resolve, delay));
    }

    const contentType = response?.headers()["content-type"]?.toLowerCase() || "";
    const isJson = isJsonContentType(contentType);

    let scrapeResponse: Record<string, any> = {};
    let htmlContent = "";
    let cleanedHtml: string;
    let readabilityContent: DefuddleResponse;

    if (isPdf || contentType.includes("application/pdf")) {
      const targetUrl = normalizedUrl || url!;
      const downloadStart = Date.now();
      const download = await fetchPdf(page, (pdfResponse ?? response)?.url() || targetUrl, {
        proxyUrl: pageProxyUrl(sessionService, proxy, browserService),
        timeoutMs: pageLoadTimeLeft(navigationMs),
      });
      times.pdfDownloadTime = Date.now() - downloadStart;
      const pdfBuffer = download.buffer;

      const { buildHtmlLikeMetadataFromPdf, convertPdfWithMupdf } = await import(
        "../../utils/scrape/pdfToHtml.js"
      );
      const convertStart = Date.now();
      let conversion: PdfConversion | undefined;
      try {
        conversion = convertPdfWithMupdf(pdfBuffer);
      } finally {
        times.pdfHtmlConvertTime = Date.now() - convertStart;
        request.log.info(
          {
            pdfDownloadMs: times.pdfDownloadTime,
            pdfConversionMs: times.pdfHtmlConvertTime,
            pdfBytes: pdfBuffer.length,
            pdfConverted: conversion !== undefined,
            statusCode: download.status,
            contentType: download.contentType,
          },
          "Scrape PDF phases",
        );
      }
      const { html, links, meta } = conversion;
      htmlContent = html;

      const htmlMeta = buildHtmlLikeMetadataFromPdf(meta, {
        urlSource: targetUrl,
        statusCode: download.status,
        htmlForFallback: htmlContent,
      });

      const htmlLinks = links;

      scrapeResponse = {
        content: {},
        metadata: {
          ...htmlMeta,
          statusCode: download.status,
          headers: download.headers,
          originalContentType: download.contentType,
          pdfAcquisition: "node-fetch-with-cookies",
        },
        links: htmlLinks,
      };

      if (pdf) {
        scrapeResponse.pdf = pdfBuffer.toString("base64");
      }
    } else if (isJson) {
      let rawJson = "";
      try {
        rawJson = (await response?.text()) ?? "";
      } catch {
        rawJson = "";
      }
      htmlContent = rawJson;

      const [base64Screenshot, pdfBuffer] = await Promise.all([
        screenshot ? page.screenshot({ encoding: "base64", type: "jpeg", quality: 100 }) : null,
        pdf ? page.pdf() : null,
      ]);

      scrapeResponse = {
        content: {},
        metadata: {
          urlSource: normalizedUrl || url,
          timestamp: new Date().toISOString(),
          originalContentType: contentType,
          statusCode: response?.status() ?? 200,
        },
        links: [],
      };

      if (base64Screenshot) {
        scrapeResponse.screenshot = base64Screenshot;
      }
      if (pdfBuffer) {
        scrapeResponse.pdf = Buffer.from(pdfBuffer).toString("base64");
      }
    } else {
      // Regular HTML flow
      await page.evaluate(() => {
        (window as any).__name = (func: Function) => func;
      });

      const [{ html, metadata, links }, base64Screenshot, pdfBuffer] = await Promise.all([
        page.evaluate(() => {
          const getMetaContent = (selector: string) => {
            const element = document.querySelector(selector);
            return element ? element.getAttribute("content") : null;
          };
          const getMetaByName = (name: string) => getMetaContent(`meta[name="${name}"]`);
          const getMetaByProperty = (property: string) =>
            getMetaContent(`meta[property="${property}"]`);

          const extractJsonLd = () => {
            const scripts = document.querySelectorAll('script[type="application/ld+json"]');
            const jsonLdData: any[] = [];
            scripts.forEach((script) => {
              try {
                const data = JSON.parse(script.textContent || "");
                jsonLdData.push(data);
              } catch (e) {
                console.error(e);
              }
            });
            return jsonLdData;
          };

          return {
            html: document.documentElement?.outerHTML ?? "",
            links: [...document.links].map((l) => ({
              url: l.href,
              text: l.textContent?.trim() || "",
            })),
            metadata: {
              title: document.title,
              language: document.documentElement?.lang,
              urlSource: window.location.href,
              timestamp: new Date().toISOString(),

              description: getMetaByName("description"),
              keywords: getMetaByName("keywords"),
              author: getMetaByName("author"),

              ogTitle: getMetaByProperty("og:title"),
              ogDescription: getMetaByProperty("og:description"),
              ogImage: getMetaByProperty("og:image"),
              ogUrl: getMetaByProperty("og:url"),
              ogSiteName: getMetaByProperty("og:site_name"),

              articleAuthor: getMetaByProperty("article:author"),
              publishedTime: getMetaByProperty("article:published_time"),
              modifiedTime: getMetaByProperty("article:modified_time"),

              canonical: document.querySelector('link[rel="canonical"]')?.getAttribute("href"),
              favicon: document.querySelector('link[rel="icon"]')?.getAttribute("href"),

              jsonLd: extractJsonLd(),
              statusCode: 200,
            },
          };
        }),
        screenshot ? page.screenshot({ encoding: "base64", type: "jpeg", quality: 100 }) : null,
        pdf ? page.pdf() : null,
      ]);

      htmlContent = html;
      times.extractionTime = Date.now() - startTime - (times.pageLoadTime || 0);

      scrapeResponse = { content: {}, metadata, links };

      if (base64Screenshot) {
        scrapeResponse.screenshot = base64Screenshot;
      }
      if (pdfBuffer) {
        scrapeResponse.pdf = Buffer.from(pdfBuffer).toString("base64");
      }
    }

    // Format handling (works for both PDF converted HTML and normal HTML)
    if (format && format.length > 0) {
      if (format.includes(ScrapeFormat.HTML)) {
        scrapeResponse.content.html = htmlContent;
      }

      const needsCleanedHtml = format.includes(ScrapeFormat.CLEANED_HTML);
      const needsReadability =
        format.includes(ScrapeFormat.READABILITY) || format.includes(ScrapeFormat.MARKDOWN);

      if (needsCleanedHtml && !isJson) {
        const cleanHtmlStart = Date.now();
        cleanedHtml = await cleanHtml(htmlContent);
        times.cleanedHtmlTime = Date.now() - cleanHtmlStart;

        if (format.includes(ScrapeFormat.CLEANED_HTML)) {
          scrapeResponse.content.cleaned_html = cleanedHtml;
        }
      }

      if (needsReadability && !isJson) {
        const readabilityStart = Date.now();
        readabilityContent = await getDefuddleContent(htmlContent, normalizedUrl || url);
        times.readabilityTime = Date.now() - readabilityStart;

        scrapeResponse.metadata.author =
          scrapeResponse.metadata.author || readabilityContent.author || null;
        scrapeResponse.metadata.publishedTime =
          scrapeResponse.metadata.publishedTime || readabilityContent.published || null;
        scrapeResponse.metadata.wordCount = readabilityContent.wordCount;

        if (format.includes(ScrapeFormat.READABILITY)) {
          scrapeResponse.content.readability = readabilityContent.content;
        }
      }

      if (format.includes(ScrapeFormat.MARKDOWN)) {
        const markdownStart = Date.now();
        if (isJson) {
          scrapeResponse.content.markdown = jsonToMarkdown(htmlContent);
        } else {
          let markdown = readabilityContent!.contentMarkdown ?? "";
          if (removeBase64Images) {
            markdown = stripBase64Images(markdown);
          }
          scrapeResponse.content.markdown = markdown;
        }
        times.markdownTime = Date.now() - markdownStart;
      }
    } else {
      scrapeResponse.content.html = htmlContent;
    }

    times.totalInstanceTime = Date.now() - startTime;

    if (logUrl) {
      await updateLog(logUrl, { times });
    }

    return reply.send(scrapeResponse);
  } catch (e: unknown) {
    const error = getErrors(e);

    if (logUrl) {
      await updateLog(logUrl, { times, response: { browserError: error } });
    }

    if (url && !proxyUrl) {
      await resetPrimaryPage(browserService);
    }
    return reply.code(500).send({ message: error });
  } finally {
    await closeEphemeralContext(context);
    if (proxy) {
      await proxy.close(true).catch(() => {});
    }
  }
};

export const handleSearch = async (
  sessionService: SessionService,
  browserService: CDPService,
  request: SearchRequest,
  reply: FastifyReply,
) => {
  const startTime = Date.now();
  let times: Record<string, number> = {};
  const { query, proxyUrl, logUrl } = request.body;

  let proxy: IProxyServer | null = null;
  let context: BrowserContext | null = null;

  try {
    if (proxyUrl) {
      proxy = await sessionService.proxyFactory(proxyUrl);
      await proxy.listen();
    }
    times.proxyTime = Date.now() - startTime;

    let page: Page;

    if (!browserService.isRunning()) {
      await browserService.launch();
    }

    if (proxy) {
      // If a proxy is used, we proceed with browser navigation; implementing proxy-aware Node fetch
      // would require an HTTP agent and is outside current scope.
      context = await browserService.createBrowserContext(proxy.url);
      page = await context.newPage();
      times.proxyPageTime = Date.now() - startTime - times.proxyTime;
    } else {
      page = await browserService.getPrimaryPage();
      times.pageTime = Date.now() - startTime - times.proxyTime;
    }
    await waitForPageSetup(browserService, page);

    await page.evaluate(() => {
      (window as any).__name = (func: Function) => func;
    });

    // Go to Brave
    await page.goto(`https://search.brave.com/search?q=${encodeURIComponent(query)}`, {
      waitUntil: "networkidle2",
    });

    // Wait for results to load
    await page.waitForSelector("#results");

    // Scrape results
    const results = await page.evaluate(() => {
      const items = document.querySelectorAll("div.snippet");

      return Array.from(items)
        .map((item) => {
          if (
            [
              "llm-snippet",
              "faq",
              "pagination-snippet",
              "search-elsewhere",
              "infoblox-snippet",
              "discussions",
            ].includes(item.id)
          ) {
            return;
          }
          const urlEl = item.querySelector("div.result-content a");
          const descEl = item.querySelector("div.generic-snippet");
          const titleEl = item.querySelector("div.result-content a div.title");

          return {
            title: titleEl?.textContent?.trim() || null,
            url: urlEl?.getAttribute("href") || null,
            description: descEl?.textContent?.split("-")[1]?.trim() || null,
          };
        })
        .filter(
          (item) =>
            item &&
            typeof item === "object" &&
            "title" in item &&
            "url" in item &&
            "description" in item &&
            item.title !== null &&
            item.url !== null,
        );
    });
    times.totalInstanceTime = Date.now() - startTime;

    if (logUrl) {
      await updateLog(logUrl, { times });
    }

    return reply.send({ results });
  } catch (e: unknown) {
    const error = getErrors(e);

    if (logUrl) {
      await updateLog(logUrl, { times, response: { browserError: error } });
    }

    return reply.code(500).send({ message: error });
  } finally {
    await closeEphemeralContext(context);
    if (proxy) {
      await proxy.close(true).catch(() => {});
    }
  }
};

export const handleScreenshot = async (
  sessionService: SessionService,
  browserService: CDPService,
  request: ScreenshotRequest,
  reply: FastifyReply,
) => {
  const startTime = Date.now();
  let times: Record<string, number> = {};
  const { url, logUrl, proxyUrl, delay, fullPage } = request.body;

  let proxy: IProxyServer | null = null;
  let context: BrowserContext | null = null;

  if (!browserService.isRunning()) {
    await browserService.launch();
  }

  try {
    if (proxyUrl) {
      proxy = await sessionService.proxyFactory(proxyUrl);
      await proxy.listen();
    }

    times.proxyTime = Date.now() - startTime;

    let page: Page;

    if (proxy) {
      context = await browserService.createBrowserContext(proxy.url);
      page = await context.newPage();
      times.proxyPageTime = Date.now() - startTime - times.proxyTime;
    } else {
      page = await browserService.getPrimaryPage();
      times.pageTime = Date.now() - startTime;
    }
    await waitForPageSetup(browserService, page);

    let pdfDocument: Buffer | null = null;

    if (url) {
      const normalizedUrl = normalizeUrl(url);
      if (!normalizedUrl) {
        throw new Error(`Invalid URL: ${url}`);
      }
      const navigationStart = Date.now();
      const navigation = await safeGoto(page, normalizedUrl, {
        timeout: PAGE_LOAD_TIMEOUT_MS,
        waitUntil: "domcontentloaded",
      });
      if (navigation.isPdf) {
        const download = await fetchPdf(page, navigation.pdfResponse?.url() || normalizedUrl, {
          proxyUrl: pageProxyUrl(sessionService, proxy, browserService),
          timeoutMs: pageLoadTimeLeft(Date.now() - navigationStart),
        });
        pdfDocument = download.buffer;
      }
      times.pageLoadTime = Date.now() - times.pageTime - times.proxyTime - startTime;
    }

    if (delay) {
      await new Promise((resolve) => setTimeout(resolve, delay));
    }

    const screenshot = pdfDocument
      ? (await import("../../utils/scrape/pdfToImage.js")).renderPdfFirstPageAsJpeg(pdfDocument)
      : await page.screenshot({ fullPage, type: "jpeg", quality: 100 });
    times.screenshotTime =
      Date.now() - times.pageLoadTime - times.pageTime - times.proxyTime - startTime;

    if (logUrl) {
      await updateLog(logUrl, { times });
    }

    return reply.send(screenshot);
  } catch (e: unknown) {
    const error = getErrors(e);

    if (logUrl) {
      await updateLog(logUrl, { times, response: { browserError: error } });
    }

    if (url && !proxyUrl) {
      await resetPrimaryPage(browserService);
    }

    return reply.code(500).send({ message: error });
  } finally {
    await closeEphemeralContext(context);
    if (proxy) {
      await proxy.close(true).catch(() => {});
    }
  }
};

export const handlePDF = async (
  sessionService: SessionService,
  browserService: CDPService,
  request: PDFRequest,
  reply: FastifyReply,
) => {
  const startTime = Date.now();
  let times: Record<string, number> = {};
  const { url, logUrl, proxyUrl, delay } = request.body;

  let proxy: IProxyServer | null = null;
  let context: BrowserContext | null = null;

  if (!browserService.isRunning()) {
    await browserService.launch();
  }

  try {
    if (proxyUrl) {
      proxy = await sessionService.proxyFactory(proxyUrl);
      await proxy.listen();
    }

    times.proxyTime = Date.now() - startTime;

    let page: Page;

    if (proxy) {
      context = await browserService.createBrowserContext(proxy.url);
      page = await context.newPage();
      times.proxyPageTime = Date.now() - startTime - times.proxyTime;
    } else {
      page = await browserService.getPrimaryPage();
      times.pageTime = Date.now() - startTime;
    }
    await waitForPageSetup(browserService, page);

    let pdfDocument: Buffer | null = null;

    if (url) {
      const normalizedUrl = normalizeUrl(url);
      if (!normalizedUrl) {
        throw new Error(`Invalid URL: ${url}`);
      }
      const navigationStart = Date.now();
      const navigation = await safeGoto(page, normalizedUrl, {
        timeout: PAGE_LOAD_TIMEOUT_MS,
        waitUntil: "domcontentloaded",
      });
      if (navigation.isPdf) {
        const download = await fetchPdf(page, navigation.pdfResponse?.url() || normalizedUrl, {
          proxyUrl: pageProxyUrl(sessionService, proxy, browserService),
          timeoutMs: pageLoadTimeLeft(Date.now() - navigationStart),
        });
        pdfDocument = download.buffer;
      }
      times.pageLoadTime = Date.now() - times.pageTime - times.proxyTime - startTime;
    }

    if (delay) {
      await new Promise((resolve) => setTimeout(resolve, delay));
    }

    const pdf = pdfDocument ?? (await page.pdf());
    times.pdfTime = Date.now() - times.pageLoadTime - times.pageTime - times.proxyTime - startTime;

    if (logUrl) {
      await updateLog(logUrl, { times });
    }

    return reply.send(pdf);
  } catch (e: unknown) {
    const error = getErrors(e);

    if (logUrl) {
      await updateLog(logUrl, { times, response: { browserError: error } });
    }

    if (url && !proxyUrl) {
      await resetPrimaryPage(browserService);
    }

    return reply.code(500).send({ message: error });
  } finally {
    await closeEphemeralContext(context);
    if (proxy) {
      await proxy.close(true).catch(() => {});
    }
  }
};
