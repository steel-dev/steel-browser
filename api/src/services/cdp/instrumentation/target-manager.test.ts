import { EventEmitter } from "node:events";
import type { CDPSession, Target } from "puppeteer-core";
import { TargetType } from "puppeteer-core";
import { describe, expect, it, vi } from "vitest";

import { BrowserEventType } from "../../../types/index.js";
import { NetworkUsageTracker } from "./network-usage.js";
import { TargetInstrumentationManager } from "./target-manager.js";

describe("TargetInstrumentationManager", () => {
  it("installs interaction logging once while the checkpoint page is still opening", async () => {
    const send = vi.fn().mockResolvedValue({});
    const session = Object.assign(new EventEmitter(), { send, id: () => "early" });
    let ready!: () => void;
    const opening = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const target = {
      _targetId: "blank",
      _session: () => session,
      url: () => "about:blank",
      page: async () => {
        await opening;
        return Object.assign(new EventEmitter(), {
          _client: () => session,
          target: () => target,
          url: () => "about:blank",
        });
      },
    } as unknown as Target;
    const manager = new TargetInstrumentationManager(
      { record: vi.fn(), getContext: () => ({}) } as any,
      { error: vi.fn(), warn: vi.fn() } as any,
    );
    const attached = manager.attach(target, TargetType.PAGE, true);
    expect(send).toHaveBeenCalledWith("Runtime.addBinding", expect.anything());
    ready();
    await attached;
    expect(send.mock.calls.map(([method]) => method)).toEqual([
      "Runtime.addBinding",
      "Page.addScriptToEvaluateOnNewDocument",
    ]);
  });

  it("instruments a page on Puppeteer's own session instead of opening another", async () => {
    const send = vi.fn<(...args: any[]) => Promise<any>>().mockResolvedValue({});
    const session = new EventEmitter() as EventEmitter & {
      send: typeof send;
      detach: ReturnType<typeof vi.fn>;
      id: () => string;
    };
    session.send = send;
    session.detach = vi.fn().mockResolvedValue(undefined);
    session.id = () => "puppeteer-page-session";
    const page = Object.assign(new EventEmitter(), {
      _client: () => session,
      url: () => "https://example.com/",
      target: () => target,
    });
    const target = {
      _targetId: "page-target",
      url: () => "https://example.com/",
      page: vi.fn().mockResolvedValue(page),
      createCDPSession: vi.fn(),
    } as unknown as Target;
    const logger = {
      record: vi.fn(),
      resetContext: vi.fn(),
      setContext: vi.fn(),
      getContext: vi.fn().mockReturnValue({}),
    };
    const manager = new TargetInstrumentationManager(logger, {
      error: vi.fn(),
      warn: vi.fn(),
    } as any);

    await manager.attach(target, TargetType.PAGE);
    await session.send("Page.reload");
    manager.detach("page-target");

    expect(target.createCDPSession).not.toHaveBeenCalled();
    expect(session.send).toBe(send);
    expect(send).not.toHaveBeenCalledWith("Runtime.enable");
    expect(send).not.toHaveBeenCalledWith("Network.enable");
    expect(send).toHaveBeenCalledWith("Runtime.addBinding", expect.anything());
    expect(session.detach).not.toHaveBeenCalled();
    expect(logger.record).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: BrowserEventType.CDPCommand }),
    );
  });

  it("captures network requests from dedicated worker targets", async () => {
    const session = new EventEmitter() as EventEmitter & {
      send: ReturnType<typeof vi.fn>;
      id: () => string;
    };
    const send = vi.fn().mockResolvedValue({});
    session.send = send;
    session.id = () => "cdp-session";

    const target = {
      _targetId: "worker-target",
      _getTargetInfo: () => ({ type: "worker" }),
      url: () => "blob:https://example.com/worker",
      createCDPSession: vi.fn().mockResolvedValue(session as unknown as CDPSession),
    } as unknown as Target;
    const logger = {
      record: vi.fn(),
      resetContext: vi.fn(),
      setContext: vi.fn(),
      getContext: vi.fn().mockReturnValue({}),
    };
    const appLogger = { error: vi.fn(), warn: vi.fn() } as any;
    const onTargetSession = vi.fn().mockResolvedValue(undefined);
    const networkUsage = new NetworkUsageTracker();
    const manager = new TargetInstrumentationManager(
      logger,
      appLogger,
      { captureWorkerNetwork: true, networkUsageTracker: networkUsage },
      onTargetSession,
    );

    await manager.attach(target, TargetType.OTHER);

    expect(send).toHaveBeenCalledWith("Network.enable");
    expect(appLogger.warn).toHaveBeenCalledWith(
      "[TargetManager] Puppeteer's paused dedicated-worker session was unavailable; falling back to createCDPSession(), which may miss initial worker activity",
    );
    expect(onTargetSession).toHaveBeenCalledWith(
      expect.objectContaining({
        target,
        session,
        isDedicatedWorker: true,
        isPuppeteerPaused: false,
      }),
    );

    session.emit("Network.requestWillBeSent", {
      requestId: "request-1",
      request: {
        method: "POST",
        url: "https://example.com/worker-request",
        headers: {},
      },
      type: "Fetch",
    });

    expect(logger.record).toHaveBeenCalledWith(
      expect.objectContaining({
        type: BrowserEventType.Request,
        pageId: "worker-target",
        targetType: TargetType.OTHER,
        request: expect.objectContaining({
          method: "POST",
          url: "https://example.com/worker-request",
        }),
      }),
    );
    expect(networkUsage.snapshot().requestCount).toBe(1);
  });

  it("enables network on Puppeteer's paused worker session", async () => {
    const session = new EventEmitter() as EventEmitter & {
      send: ReturnType<typeof vi.fn>;
      id: () => string;
    };
    const send = vi.fn().mockResolvedValue({});
    session.send = send;
    session.id = () => "cdp-session";

    const target = {
      _targetId: "worker-target",
      _getTargetInfo: () => ({ type: "worker" }),
      _session: () => session,
      url: () => "blob:https://example.com/worker",
      createCDPSession: vi.fn().mockRejectedValue(new Error("must reuse paused session")),
    } as unknown as Target;
    const logger = {
      record: vi.fn(),
      resetContext: vi.fn(),
      setContext: vi.fn(),
      getContext: vi.fn().mockReturnValue({}),
    };
    const onTargetSession = vi.fn().mockResolvedValue(undefined);
    const manager = new TargetInstrumentationManager(
      logger,
      { error: vi.fn() } as any,
      {
        captureWorkerNetwork: true,
      },
      onTargetSession,
    );

    await manager.attach(target, TargetType.OTHER);

    expect(target.createCDPSession).not.toHaveBeenCalled();
    expect(onTargetSession).toHaveBeenCalledWith(
      expect.objectContaining({
        target,
        session,
        isDedicatedWorker: true,
        isPuppeteerPaused: true,
      }),
    );
    expect(send.mock.calls[0]?.[0]).toBe("Network.enable");
    expect(session.send).toBe(send);
    expect(logger.record).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: BrowserEventType.CDPCommand }),
    );
  });

  it("queues network capture before a target-session hook resolves", async () => {
    const session = new EventEmitter() as EventEmitter & {
      send: ReturnType<typeof vi.fn>;
      id: () => string;
    };
    const send = vi.fn().mockResolvedValue({});
    session.send = send;
    session.id = () => "cdp-session";

    const target = {
      _targetId: "worker-target",
      _getTargetInfo: () => ({ type: "worker" }),
      _session: () => session,
      url: () => "blob:https://example.com/worker",
      createCDPSession: vi.fn(),
    } as unknown as Target;
    const logger = {
      record: vi.fn(),
      resetContext: vi.fn(),
      setContext: vi.fn(),
      getContext: vi.fn().mockReturnValue({}),
    };
    let resolveTargetSession!: () => void;
    const onTargetSession = vi.fn(
      () => new Promise<void>((resolve) => (resolveTargetSession = resolve)),
    );
    const manager = new TargetInstrumentationManager(
      logger,
      { error: vi.fn() } as any,
      { captureWorkerNetwork: true },
      onTargetSession,
    );

    const attachment = manager.attach(target, TargetType.OTHER);

    expect(onTargetSession).toHaveBeenCalledOnce();
    expect(send.mock.calls.some(([method]) => method === "Network.enable")).toBe(true);

    resolveTargetSession();
    await attachment;
  });
});
