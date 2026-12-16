import type { CDPSession } from "puppeteer-core";
import { BrowserEventType } from "../../../types/index.js";
import { BrowserLogger } from "./browser-logger.js";
import { BROWSER_INTERACTION_BINDING } from "./browser-interaction-events.js";

/**
 * Attaches protocol tracing to a CDP session.
 * Logs only protocol commands / notifications so you can diff automation flow between runs.
 */
export function attachCDPEvents(
  session: CDPSession,
  logger: BrowserLogger,
  { traceCommands = true }: { traceCommands?: boolean } = {},
): void {
  const ts = () => new Date().toISOString();
  if (traceCommands) traceSentCommands(session, logger, ts);

  const ignore = new Set([
    "Runtime.consoleAPICalled",
    "Log.entryAdded",
    // Network events are handled by page-events.ts via typed Request/Response events.
    // Suppress here to avoid duplicate logging.
    "Network.requestWillBeSent",
    "Network.responseReceived",
    "Network.dataReceived",
    "Network.loadingFinished",
    "Network.loadingFailed",
    "Network.requestServedFromCache",
    "Network.requestWillBeSentExtraInfo",
    "Network.responseReceivedExtraInfo",
  ]);
  session.on("event", (event: any) => {
    const { method, params } = event;
    if (ignore.has(method)) return;
    if (method === "Runtime.bindingCalled" && params?.name === BROWSER_INTERACTION_BINDING) return;
    logger.record({
      type: BrowserEventType.CDPEvent,
      timestamp: ts(),
      cdp: { name: method, params },
    });
  });
}

function traceSentCommands(session: CDPSession, logger: BrowserLogger, ts: () => string): void {
  const sessionId = session.id?.() ?? "unknown";
  const originalSend = session.send.bind(session);
  type Method = Parameters<typeof session.send>[0];

  session.send = async function (method: Method, params?: object) {
    const start = performance.now();

    logger.record({
      type: BrowserEventType.CDPCommand,
      timestamp: ts(),
      cdp: { command: method, params, sessionId },
    });

    try {
      const result = await originalSend(method, params);
      logger.record({
        type: BrowserEventType.CDPCommandResult,
        timestamp: ts(),
        cdp: {
          command: method,
          duration: performance.now() - start,
          sessionId,
          success: true,
        },
      });
      return result;
    } catch (err) {
      logger.record({
        type: BrowserEventType.CDPCommandResult,
        timestamp: ts(),
        cdp: {
          command: method,
          duration: performance.now() - start,
          sessionId,
          success: false,
          error: (err as Error).message,
        },
      });
      throw err;
    }
  } as typeof session.send;
}
