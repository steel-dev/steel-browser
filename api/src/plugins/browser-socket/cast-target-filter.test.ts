import { describe, expect, it } from "vitest";
import puppeteer, { type ConnectionTransport, type Target } from "puppeteer-core";
import { castTargetFilter } from "./casting.handler.js";

const tab = {
  targetId: "TAB",
  type: "tab",
  title: "Basket",
  url: "https://shop.test/basket",
  attached: true,
  canAccessOpener: false,
  browserContextId: "CTX",
};
const page = { ...tab, targetId: "PAGE", type: "page" };
const captchaFrame = {
  ...page,
  targetId: "CAPTCHA",
  type: "iframe",
  title: "",
  url: "https://captcha.test/anchor",
  parentId: "PAGE",
};
// Chrome reports this frame, but it never auto-attaches it to a new client.
const urlLessFrame = { ...captchaFrame, targetId: "STUCK", url: "", attached: false };

/**
 * A browser with one tab whose page holds an iframe that Chrome lists but never
 * auto-attaches, modelled on a CDP trace of a stalled cast socket.
 */
function browserWithUrlLessFrame(): ConnectionTransport {
  const transport: ConnectionTransport = {
    send(raw) {
      const { id, method, sessionId } = JSON.parse(raw);
      const emit = (event: string, params: object, onSession?: string) =>
        transport.onmessage?.(JSON.stringify({ method: event, params, sessionId: onSession }));
      const attach = (targetInfo: object, childSession: string, onSession?: string) =>
        emit(
          "Target.attachedToTarget",
          { sessionId: childSession, targetInfo, waitingForDebugger: false },
          onSession,
        );
      let result: object = {};
      if (method === "Browser.getVersion") {
        result = {
          protocolVersion: "1.3",
          product: "Chrome/156.0.0.0",
          userAgent: "",
          jsVersion: "",
        };
      } else if (method === "Target.getBrowserContexts") {
        result = { browserContextIds: [], defaultBrowserContextId: "CTX" };
      } else if (method === "Target.setDiscoverTargets") {
        for (const targetInfo of [tab, page, captchaFrame, urlLessFrame]) {
          emit("Target.targetCreated", { targetInfo });
        }
      } else if (method === "Target.setAutoAttach") {
        if (!sessionId) attach(tab, "TAB-SESSION");
        if (sessionId === "TAB-SESSION") attach(page, "PAGE-SESSION", sessionId);
        if (sessionId === "PAGE-SESSION") attach(captchaFrame, "CAPTCHA-SESSION", sessionId);
      }
      transport.onmessage?.(JSON.stringify({ id, result, sessionId }));
    },
    close() {
      transport.onclose?.();
    },
  };
  return transport;
}

const target = (type: string, url: string) => ({ type: () => type, url: () => url }) as Target;

describe("castTargetFilter", () => {
  it("lets puppeteer.connect() finish when Chrome never attaches a URL-less iframe", async () => {
    const unfilteredTransport = browserWithUrlLessFrame();
    const unfiltered = puppeteer.connect({ transport: unfilteredTransport }).then(
      () => "connected",
      () => "failed",
    );
    const timedOut = new Promise((resolve) => setTimeout(() => resolve("still waiting"), 500));
    expect(await Promise.race([unfiltered, timedOut])).toBe("still waiting");
    unfilteredTransport.close();

    const browser = await puppeteer.connect({
      transport: browserWithUrlLessFrame(),
      targetFilter: castTargetFilter,
    });
    const pageTargets = browser.targets().filter((t) => t.type() === "page");
    expect(pageTargets.map((t) => t.url())).toEqual(["https://shop.test/basket"]);
    await browser.disconnect();
  });

  it("keeps tabs, pages and frames that have a URL", () => {
    expect(castTargetFilter(target("tab", "https://shop.test/basket"))).toBe(true);
    expect(castTargetFilter(target("page", "about:blank"))).toBe(true);
    expect(castTargetFilter(target("other", "https://captcha.test/anchor"))).toBe(true);
    expect(castTargetFilter(target("service_worker", ""))).toBe(true);
  });

  it("skips URL-less targets that puppeteer reports as other", () => {
    expect(castTargetFilter(target("other", ""))).toBe(false);
  });
});
