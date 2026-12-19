import { FastifyBaseLogger } from "fastify";
import { mkdir } from "fs/promises";
import os from "os";
import path, { dirname } from "path";
import { fileURLToPath } from "url";
import { v4 as uuidv4 } from "uuid";
import { env } from "../env.js";
import { BrowserFingerprintWithHeaders } from "fingerprint-generator";
import {
  CredentialsOptions,
  NetworkUsage,
  SessionDetails,
} from "../modules/sessions/sessions.schema.js";
import {
  BrowserLaunchExtra,
  BrowserLauncherOptions,
  OptimizeBandwidthOptions,
} from "../types/index.js";
import { IProxyServer, ProxyServer } from "../utils/proxy.js";
import { getBaseUrl, getUrl } from "../utils/url.js";
import { CDPService } from "./cdp/cdp.service.js";
import { ShutdownReason } from "./cdp/plugins/core/base-plugin.js";
import { CookieData } from "./context/types.js";
import { FileService } from "./file.service.js";
import { SeleniumService } from "./selenium.service.js";
import { TimezoneFetcher } from "./timezone-fetcher.service.js";
import { deepMerge } from "../utils/context.js";
import { createEmptyNetworkUsage } from "./cdp/instrumentation/network-usage.js";

type Session = SessionDetails & {
  completion: Promise<void>;
  complete: (value: void) => void;
  proxyServer: IProxyServer | undefined;
};

const createSessionStats = (): Pick<
  SessionDetails,
  | "duration"
  | "eventCount"
  | "timeout"
  | "creditsUsed"
  | "proxyTxBytes"
  | "proxyRxBytes"
  | "networkUsage"
> => ({
  duration: 0,
  eventCount: 0,
  timeout: 0,
  creditsUsed: 0,
  proxyTxBytes: 0,
  proxyRxBytes: 0,
  networkUsage: createEmptyNetworkUsage(),
});

const defaultSession = {
  status: "idle" as SessionDetails["status"],
  websocketUrl: getBaseUrl("ws"),
  debugUrl: getUrl("v1/sessions/debug"),
  debuggerUrl: getUrl("v1/devtools/inspector.html"),
  sessionViewerUrl: getBaseUrl(),
  dimensions: { width: 1920, height: 1080 },
  userAgent: "",
  isSelenium: false,
  proxy: "",
  solveCaptcha: false,
};

export type ProxyFactory = (
  proxyUrl: string,
  options?: OptimizeBandwidthOptions,
) => Promise<IProxyServer> | IProxyServer;

export class SessionService {
  private logger: FastifyBaseLogger;
  private cdpService: CDPService;
  private seleniumService: SeleniumService;
  private fileService: FileService;
  private timezoneFetcher: TimezoneFetcher;
  public proxyFactory: ProxyFactory = (proxyUrl) => new ProxyServer(proxyUrl);

  public pastSessions: Session[] = [];
  public activeSession: Session;

  constructor(config: {
    cdpService: CDPService;
    seleniumService: SeleniumService;
    fileService: FileService;
    logger: FastifyBaseLogger;
  }) {
    this.cdpService = config.cdpService;
    this.seleniumService = config.seleniumService;
    this.fileService = config.fileService;
    this.logger = config.logger;
    this.timezoneFetcher = new TimezoneFetcher(config.logger);
    this.activeSession = {
      id: uuidv4(),
      createdAt: new Date().toISOString(),
      ...defaultSession,
      ...createSessionStats(),
      userAgent: this.cdpService.getUserAgent() ?? "",
      dimensions: this.cdpService.getDimensions(),
      completion: Promise.resolve(),
      complete: () => {},
      proxyServer: undefined,
    };
  }

  public async startSession(options: {
    sessionId?: string;
    proxyUrl?: string;
    userAgent?: string;
    sessionContext?: {
      cookies?: CookieData[];
      localStorage?: Record<string, Record<string, any>>;
    };
    isSelenium?: boolean;
    fingerprint?: BrowserFingerprintWithHeaders;
    logSinkUrl?: string;
    userDataDir?: string;
    persist?: boolean;
    blockAds?: boolean;
    optimizeBandwidth?: boolean | OptimizeBandwidthOptions;
    extensions?: string[];
    timezone?: string;
    timezoneLookupTimeoutMs?: number;
    dimensions?: { width: number; height: number };
    extra?: BrowserLaunchExtra;
    credentials: CredentialsOptions;
    skipFingerprintInjection?: boolean;
    userPreferences?: Record<string, any>;
    deviceConfig?: { device: "desktop" | "mobile" };
    fullscreen?: boolean;
    headless?: boolean;
    dangerouslyLogRequestDetails?: boolean;
    captureWorkerNetwork?: boolean;
    caCertificates?: string[];
  }): Promise<SessionDetails> {
    const {
      sessionId,
      proxyUrl,
      userAgent,
      sessionContext,
      extensions,
      logSinkUrl,
      dimensions,
      fingerprint,
      isSelenium,
      blockAds,
      optimizeBandwidth,
      extra,
      credentials,
      skipFingerprintInjection,
      userPreferences,
      deviceConfig,
      fullscreen,
      headless,
      dangerouslyLogRequestDetails,
      captureWorkerNetwork,
      caCertificates,
    } = options;

    // start fetching timezone as early as possible
    const timezoneLookup = options.timezone
      ? Promise.resolve({ timezone: options.timezone, fellBack: false })
      : this.timezoneFetcher.resolveTimezone(
          proxyUrl,
          env.DEFAULT_TIMEZONE || Intl.DateTimeFormat().resolvedOptions().timeZone,
          options.timezoneLookupTimeoutMs,
        );

    // If dimensions not provided, get from CDP service
    const MIN_MOBILE_WIDTH = 508;
    const MIN_MOBILE_HEIGHT = 1074;
    const isMobileDevice = deviceConfig?.device === "mobile";
    const resolvedDimensions = dimensions || this.cdpService.getDimensions();
    const finalDimensions =
      isMobileDevice && resolvedDimensions
        ? {
            width: Math.max(resolvedDimensions.width, MIN_MOBILE_WIDTH),
            height: Math.max(resolvedDimensions.height, MIN_MOBILE_HEIGHT),
          }
        : resolvedDimensions;

    const session = await this.resetSessionInfo({
      id: sessionId || uuidv4(),
      status: "idle",
      proxy: proxyUrl,
      solveCaptcha: false,
      dimensions: finalDimensions,
      isSelenium,
      deviceConfig,
    });

    const userDataDir =
      options.userDataDir || options.persist === true
        ? path.join(dirname(fileURLToPath(import.meta.url)), "..", "..", "user-data-dir")
        : env.CHROME_USER_DATA_DIR || path.join(os.tmpdir(), "steel-chrome");
    await mkdir(userDataDir, { recursive: true });

    const defaultUserPreferences = {
      plugins: {
        always_open_pdf_externally: true,
        plugins_disabled: ["Chrome PDF Viewer"],
      },
    };

    const mergedUserPreferences = userPreferences
      ? deepMerge(defaultUserPreferences, userPreferences)
      : defaultUserPreferences;

    // Normalize optimizeBandwidth: true => enable all flags (except lists)
    const normalizeOptimizeBandwidth = (
      value: boolean | OptimizeBandwidthOptions | undefined,
    ): OptimizeBandwidthOptions | undefined => {
      if (value === true) {
        return { blockImages: true, blockMedia: true, blockStylesheets: true };
      }
      if (value && typeof value === "object") {
        return { ...value };
      }
      return undefined;
    };

    const normalizedOptimize = normalizeOptimizeBandwidth(optimizeBandwidth);

    if (proxyUrl) {
      session.proxyServer = await this.proxyFactory(proxyUrl, normalizedOptimize);
      await session.proxyServer.listen();
    }

    const browserLauncherOptions: BrowserLauncherOptions = {
      options: {
        headless: headless ?? env.CHROME_HEADLESS,
        proxyUrl: session.proxyServer?.url,
      },
      sessionContext,
      userAgent,
      blockAds,
      fingerprint,
      optimizeBandwidth: normalizedOptimize,
      extensions: extensions || [],
      logSinkUrl,
      timezone: timezoneLookup.then(({ timezone }) => timezone),
      timezoneFellBack: timezoneLookup.then(({ fellBack }) => fellBack),
      dimensions: finalDimensions,
      userDataDir,
      userPreferences: mergedUserPreferences,
      extra,
      credentials,
      skipFingerprintInjection,
      deviceConfig,
      fullscreen,
      dangerouslyLogRequestDetails,
      captureWorkerNetwork,
      caCertificates,
    };

    if (isSelenium) {
      await this.cdpService.shutdown(ShutdownReason.MODE_SWITCH);
      await this.fileService.cleanupFiles();
      await this.seleniumService.launch(browserLauncherOptions);

      Object.assign(session, {
        websocketUrl: "",
        debugUrl: "",
        sessionViewerUrl: "",
        userAgent:
          userAgent ||
          "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
        dimensions: this.cdpService.getDimensions(),
        deviceConfig,
      });
    } else {
      await this.cdpService.startNewSession(browserLauncherOptions);

      Object.assign(session, {
        websocketUrl: getBaseUrl("ws"),
        debugUrl: getUrl("v1/sessions/debug"),
        debuggerUrl: getUrl("v1/devtools/inspector.html"),
        sessionViewerUrl: getBaseUrl(),
        userAgent:
          this.cdpService.getUserAgent() ||
          "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
        dimensions: this.cdpService.getDimensions(),
        deviceConfig,
      });
    }

    if (this.activeSession !== session || session.status !== "idle") {
      throw new Error("Session changed during launch");
    }
    session.status = "live";
    return session;
  }

  public async endSession({
    relaunch = true,
  }: { relaunch?: boolean } = {}): Promise<SessionDetails> {
    this.activeSession.complete();
    this.activeSession.status = "released";
    this.activeSession.duration =
      new Date().getTime() - new Date(this.activeSession.createdAt).getTime();

    if (this.activeSession.isSelenium) {
      this.seleniumService.close();
      if (relaunch) await this.cdpService.launch();
    } else {
      await this.cdpService.endSession(undefined, { relaunch });
    }

    const releasedSession = this.activeSession;
    releasedSession.networkUsage = this.getNetworkUsage(releasedSession);
    // resetSessionInfo closes the proxy and clears the field, so hold the
    // reference to read from afterwards.
    const proxyServer = releasedSession.proxyServer;

    await this.resetSessionInfo({
      id: uuidv4(),
      status: "idle",
    });

    // A connection is credited on `connectionClosed`, and long-lived tunnels stay
    // open until the browser goes away, so take the counters once the proxy has
    // closed to get the settled totals.
    if (proxyServer) {
      releasedSession.proxyTxBytes = proxyServer.txBytes;
      releasedSession.proxyRxBytes = proxyServer.rxBytes;
    }

    this.pastSessions.push(releasedSession);

    return releasedSession;
  }

  public getNetworkUsage(
    session: Pick<SessionDetails, "isSelenium"> = this.activeSession,
  ): NetworkUsage {
    if (session.isSelenium) {
      return createEmptyNetworkUsage();
    }

    // Older embedders can construct SessionService with a CDPService-shaped
    // test double that predates network accounting.
    return this.cdpService.getNetworkUsage?.() ?? createEmptyNetworkUsage();
  }

  private async resetSessionInfo(overrides?: Partial<SessionDetails>): Promise<Session> {
    this.activeSession.complete();

    await this.activeSession.proxyServer?.close(true);
    this.activeSession.proxyServer = undefined;

    const { promise, resolve } = Promise.withResolvers<void>();
    this.activeSession = {
      id: uuidv4(),
      ...defaultSession,
      ...overrides,
      ...createSessionStats(),
      userAgent: this.cdpService.getUserAgent() ?? "",
      createdAt: new Date().toISOString(),
      completion: promise,
      complete: resolve,
      proxyServer: undefined,
    };

    return this.activeSession;
  }

  public browserEmulatesDevice(): boolean {
    return this.cdpService.browserEmulatesDevice();
  }

  public setProxyFactory(factory: ProxyFactory) {
    this.proxyFactory = factory;
  }
}
