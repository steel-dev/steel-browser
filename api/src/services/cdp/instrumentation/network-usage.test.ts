import { EventEmitter } from "node:events";
import type { CDPSession } from "puppeteer-core";
import { TargetType } from "puppeteer-core";
import { describe, expect, it } from "vitest";

import type { BrowserLogger } from "./browser-logger.js";
import { attachNetworkEvents } from "./network-events.js";
import { createEmptyNetworkUsage, NetworkUsageTracker } from "./network-usage.js";

function createSession() {
  const emitter = new EventEmitter();
  return { emitter, session: emitter as unknown as CDPSession };
}

const logger = { record: () => {} } as unknown as BrowserLogger;

function attach(emitter: EventEmitter, tracker: NetworkUsageTracker) {
  attachNetworkEvents(emitter as unknown as CDPSession, logger, "page-1", TargetType.PAGE, {
    networkUsageTracker: tracker,
  });
}

describe("NetworkUsageTracker", () => {
  it("counts the requests, responses, bytes and failures of one session", () => {
    const { emitter, session } = createSession();
    const usage = new NetworkUsageTracker();
    attachNetworkEvents(session, logger, "page-1", TargetType.PAGE, {
      networkUsageTracker: usage,
    });

    emitter.emit("Network.requestWillBeSent", {
      requestId: "document",
      request: { method: "GET", url: "https://example.com/", headers: {} },
      type: "Document",
    });
    emitter.emit("Network.requestWillBeSent", {
      requestId: "upload",
      request: {
        method: "POST",
        url: "https://example.com/api",
        postData: "hello",
        headers: {},
      },
      type: "XHR",
    });
    emitter.emit("Network.responseReceived", {
      requestId: "document",
      response: { status: 200, url: "https://example.com/", headers: {} },
      type: "Document",
    });
    emitter.emit("Network.responseReceived", {
      requestId: "upload",
      response: { status: 500, url: "https://example.com/api", headers: {} },
      type: "XHR",
    });
    emitter.emit("Network.loadingFinished", { requestId: "document", encodedDataLength: 1024 });
    emitter.emit("Network.loadingFinished", { requestId: "upload", encodedDataLength: 256 });
    emitter.emit("Network.loadingFailed", {
      requestId: "missing",
      errorText: "net::ERR_FAILED",
      type: "XHR",
    });

    expect(usage.snapshot()).toEqual({
      requestCount: 2,
      responseCount: 2,
      bytesSent: 5,
      bytesReceived: 1280,
      downloadBytes: 0,
      failedRequests: 1,
    });
  });

  it("counts each download byte once even when progress repeats", () => {
    const usage = new NetworkUsageTracker();

    usage.recordDownloadProgress("download-1", 100);
    usage.recordDownloadProgress("download-1", 100);
    usage.recordDownloadProgress("download-1", 275);
    usage.recordDownloadProgress("download-2", 25);
    usage.recordDownloadProgress("download-1", 100);

    expect(usage.snapshot().downloadBytes).toBe(300);
  });

  it("keeps two concurrent sessions isolated", () => {
    const first = createSession();
    const second = createSession();
    const firstUsage = new NetworkUsageTracker();
    const secondUsage = new NetworkUsageTracker();
    attach(first.emitter, firstUsage);
    attach(second.emitter, secondUsage);

    first.emitter.emit("Network.requestWillBeSent", {
      requestId: "first-1",
      request: { method: "GET", url: "https://first.example/", headers: {} },
      type: "Document",
    });
    second.emitter.emit("Network.requestWillBeSent", {
      requestId: "second-1",
      request: {
        method: "POST",
        url: "https://second.example/",
        postData: "second",
        headers: {},
      },
      type: "XHR",
    });
    second.emitter.emit("Network.responseReceived", {
      requestId: "second-1",
      response: { status: 201, url: "https://second.example/", headers: {} },
      type: "XHR",
    });
    first.emitter.emit("Network.loadingFinished", {
      requestId: "first-1",
      encodedDataLength: 4096,
    });
    second.emitter.emit("Network.loadingFailed", {
      requestId: "second-2",
      errorText: "net::ERR_ABORTED",
      type: "XHR",
    });
    first.emitter.emit("Network.responseReceived", {
      requestId: "first-2",
      response: { status: 404, url: "https://first.example/missing", headers: {} },
      type: "XHR",
    });

    expect(firstUsage.snapshot()).toEqual({
      requestCount: 1,
      responseCount: 1,
      bytesSent: 0,
      bytesReceived: 4096,
      downloadBytes: 0,
      failedRequests: 0,
    });
    expect(secondUsage.snapshot()).toEqual({
      requestCount: 1,
      responseCount: 1,
      bytesSent: 6,
      bytesReceived: 0,
      downloadBytes: 0,
      failedRequests: 1,
    });
  });

  it("reports zeros before a session sends any traffic", () => {
    const { emitter } = createSession();
    const usage = new NetworkUsageTracker();
    attach(emitter, usage);

    expect(usage.snapshot()).toEqual(createEmptyNetworkUsage());
  });
});
