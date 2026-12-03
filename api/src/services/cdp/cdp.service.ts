import { AsyncLocalStorage } from "async_hooks";
import { EventEmitter } from "events";
import { FastifyBaseLogger } from "fastify";
import {
  BrowserFingerprintWithHeaders,
  FingerprintGenerator,
  FingerprintGeneratorOptions,
  VideoCard,
} from "fingerprint-generator";
import { FingerprintInjector } from "fingerprint-injector";
import fs from "fs";
import { IncomingMessage } from "http";
import httpProxy from "http-proxy";
import os from "os";
import path from "path";
import puppeteer, {
  Browser,
  BrowserContext,
  CDPSession,
  Page,
  Protocol,
  Target,
  TargetType,
} from "puppeteer-core";
import { Duplex } from "stream";
import { env } from "../../env.js";
import { loadFingerprintScript } from "../../scripts/index.js";
import { traceable, tracer } from "../../telemetry/tracer.js";
import { BrowserEventType, BrowserLauncherOptions, EmitEvent } from "../../types/index.js";
import type { LaunchOutcome, SessionReusePolicy } from "../../types/browser.js";
import {
  tryParseUrl,
  isAdRequest,
  isHeavyMediaRequest,
  isHostBlocked,
  isUrlMatchingPatterns,
  compileUrlPatterns,
  normalizeHosts,
  isImageRequest,
} from "../../utils/requests.js";
import { filterHeaders, getChromeExecutablePath, installMouseHelper } from "../../utils/browser.js";
import {
  deepMerge,
  extractStorageForPageWithTimeout,
  getProfilePath,
  groupSessionStorageByOrigin,
  handleFrameNavigated,
  injectStorageOnNewDocument,
  safePageUrl,
} from "../../utils/context.js";
import { getExtensionPaths } from "../../utils/extensions.js";
import { RetryManager, RetryOptions } from "../../utils/retry.js";
import { isTargetClosedError } from "../../utils/target-closed.js";
import { publicHost } from "../../utils/url.js";
import { ChromeContextService } from "../context/chrome-context.service.js";
import { SessionData } from "../context/types.js";
import { FileService } from "../file.service.js";
import {
  BaseLaunchError,
  BrowserProcessError,
  BrowserProcessState,
  CleanupError,
  CleanupType,
  ConfigurationError,
  FingerprintError,
  FingerprintStage,
  LaunchTimeoutError,
  NetworkError,
  NetworkOperation,
  PluginError,
  PluginName,
  PluginOperation,
  ResourceError,
  ResourceType,
  SessionContextError,
  SessionContextType,
  categorizeError,
} from "./errors/launch-errors.js";
import { BasePlugin, ShutdownReason } from "./plugins/core/base-plugin.js";
import { PluginManager } from "./plugins/core/plugin-manager.js";
import {
  getReuseConfigMismatches,
  isSimilarConfig,
  validateLaunchConfig,
  validateTimezone,
} from "./utils/validation.js";
import { TargetInstrumentationManager } from "./instrumentation/target-manager.js";
import {
  createBrowserLogger as createInstrumentationLogger,
  BrowserLogger,
} from "./instrumentation/browser-logger.js";
import { executeBestEffort, executeCritical, executeOptional } from "./utils/error-handlers.js";
import { ProfileInUseError, releaseStaleProfileLock } from "./utils/profile-lock.js";
import { collectSessionData, mergePageStorage, type PagesStorage } from "./utils/session-data.js";
import { TimezoneFetcher } from "../timezone-fetcher.service.js";

const LAUNCH_TIMEOUT_MS = 60_000;

interface LaunchSnapshot {
  instance: Browser | null;
  config?: BrowserLauncherOptions;
  timezone?: string;
}

export class CDPService extends EventEmitter {
  private logger: FastifyBaseLogger;
  private keepAlive: boolean;

  private browserInstance: Browser | null;
  private ownBrowserPid?: number;
  private wsEndpoint: string | null;
  private fingerprintData: BrowserFingerprintWithHeaders | null;
  private sessionContext: SessionData | null;
  private chromeExecPath: string;
  private wsProxyServer: httpProxy;
  private primaryPage: Page | null;
  private downloadSettings: CDPSession | null = null;
  private launchConfig?: BrowserLauncherOptions;
  private defaultLaunchConfig: BrowserLauncherOptions;
  private defaultProxyUrl?: string;
  private currentSessionConfig: BrowserLauncherOptions | null;
  private shuttingDown: boolean;
  private defaultTimezone: string;
  private pluginManager: PluginManager;
  private trackedOrigins: Set<string> = new Set<string>();
  private crashedPages: WeakSet<Page> = new WeakSet<Page>();
  private emulationSessions: WeakMap<Page, Promise<CDPSession>> = new WeakMap();
  private chromeSessionService: ChromeContextService;
  private retryManager: RetryManager;
  private targetInstrumentationManager: TargetInstrumentationManager;
  private instrumentationLogger: BrowserLogger;
  private timezoneFetcher: TimezoneFetcher;
  private coldStartTimezone: Promise<string>;

  private blockedHosts: string[] = [];
  private compiledUrlPatterns: RegExp[] = [];
  private pageSetups = new Map<string, Promise<void>>();
  private launchQueue: Promise<unknown> = Promise.resolve();
  private reusePolicy?: SessionReusePolicy;
  private lastLaunchOutcome: LaunchOutcome | null = null;
  private browserTimezone?: string;
  private sessionPageSettings = new WeakMap<Page, Promise<void>>();
  private readonly preparationContext = new AsyncLocalStorage<AbortSignal>();
  private readonly browsersRequiringRelaunch = new WeakSet<Browser>();
  private loadedExtensionPaths = new Set<string>();
  private launchMutators: ((config: BrowserLauncherOptions) => Promise<void> | void)[] = [];
  private shutdownMutators: ((config: BrowserLauncherOptions | null) => Promise<void> | void)[] =
    [];
  private proxyWebSocketHandler:
    | ((req: IncomingMessage, socket: Duplex, head: Buffer) => Promise<void>)
    | null = null;
  private disconnectHandler: () => Promise<void> = () => this.endSession();

  constructor(
    config: { keepAlive?: boolean },
    logger: FastifyBaseLogger,
    storage?: any,
    enableConsoleLogging?: boolean,
  ) {
    super();
    this.logger = logger.child({ component: "CDPService" });
    const { keepAlive = true } = config;

    this.keepAlive = keepAlive;
    this.browserInstance = null;
    this.wsEndpoint = null;
    this.fingerprintData = null;
    this.sessionContext = null;
    this.chromeExecPath = getChromeExecutablePath();
    this.defaultTimezone = env.DEFAULT_TIMEZONE || Intl.DateTimeFormat().resolvedOptions().timeZone;
    this.trackedOrigins = new Set<string>();
    this.chromeSessionService = new ChromeContextService(logger);
    this.retryManager = new RetryManager(logger);

    this.wsProxyServer = httpProxy.createProxyServer();

    this.wsProxyServer.on("error", (err) => {
      this.logger.error(`Proxy server error: ${err}`);
    });

    this.primaryPage = null;
    this.currentSessionConfig = null;
    this.shuttingDown = false;

    // Initialize timezone fetcher for cold start
    this.timezoneFetcher = new TimezoneFetcher(logger);
    this.coldStartTimezone = this.timezoneFetcher.getTimezone(undefined, this.defaultTimezone);

    this.defaultLaunchConfig = {
      options: {
        headless: env.CHROME_HEADLESS,
        args: [],
        ignoreDefaultArgs: ["--enable-automation"],
      },
      blockAds: true,
      extensions: [],
      userDataDir: env.CHROME_USER_DATA_DIR || path.join(os.tmpdir(), "steel-chrome"),
      timezone: this.coldStartTimezone,
      userPreferences: {
        plugins: {
          always_open_pdf_externally: true,
          plugins_disabled: ["Chrome PDF Viewer"],
        },
      },
      deviceConfig: { device: "desktop" },
    };

    this.pluginManager = new PluginManager(this, logger);

    this.instrumentationLogger = createInstrumentationLogger({
      baseLogger: this.logger,
      initialContext: {},
      storage: storage || null,
      enableConsoleLogging: enableConsoleLogging ?? true,
    });
    this.targetInstrumentationManager = new TargetInstrumentationManager(
      this.instrumentationLogger,
      this.logger,
      undefined,
      this.pluginManager.onTargetSession.bind(this.pluginManager),
    );
    this.instrumentationLogger?.on?.(EmitEvent.Log, (event, context) => {
      this.emit(EmitEvent.Log, event);
    });
    this.logger.info("[CDPService] Target instrumentation enabled");
  }

  public getInstrumentationLogger(): BrowserLogger {
    return this.instrumentationLogger;
  }

  public getLogger(name: string) {
    return this.logger.child({ component: name });
  }

  public setChromeExecPath(execPath: string): void {
    this.chromeExecPath = execPath;
  }

  /** Proxy served for launches that don't set their own proxy URL. */
  public setDefaultProxyUrl(proxyUrl?: string): void {
    // Recorded separately from the launch config, which launch hooks may mutate.
    this.defaultProxyUrl = proxyUrl;
    // Replace rather than mutate: the launch config may be the one describing
    // the browser that is already running.
    this.defaultLaunchConfig = {
      ...this.defaultLaunchConfig,
      options: { ...this.defaultLaunchConfig.options, proxyUrl },
      // The idle browser's timezone has to follow the same egress as its
      // traffic; launches that don't re-resolve it reuse this promise.
      timezone: proxyUrl
        ? this.timezoneFetcher.getTimezone(proxyUrl, this.defaultTimezone, { fresh: true })
        : this.coldStartTimezone,
    };
  }

  public getDefaultProxyUrl(): string | undefined {
    return this.defaultProxyUrl ?? this.defaultLaunchConfig.options.proxyUrl;
  }

  // Re-resolve the idle browser's egress timezone on its launch: a failed lookup
  // must not leave Chrome proxied, and a changed upstream must be picked up.
  private async resolveIdleLaunchConfig(
    defaults: BrowserLauncherOptions,
    proxyUrl: string,
  ): Promise<BrowserLauncherOptions> {
    // Run the direct lookup alongside the proxy lookup, as a session does.
    const directTimezone = this.timezoneFetcher.getTimezone(undefined, this.defaultTimezone);
    const lookup = await this.timezoneFetcher.getTimezoneResult(proxyUrl, { fresh: true });
    if (lookup.timezone) {
      return {
        ...defaults,
        options: { ...defaults.options, proxyUrl },
        timezone: Promise.resolve(lookup.timezone),
      };
    }
    return {
      ...defaults,
      options: { ...defaults.options, proxyUrl: undefined },
      timezone: directTimezone,
    };
  }

  /** Launches the idle browser, re-resolving its egress timezone while a default proxy is set. */
  public launchIdleBrowser(directConfig?: BrowserLauncherOptions): Promise<Browser> {
    // Only a proxy set through the setter triggers the fresh lookup; a launch
    // hook's proxy keeps the plain launch path.
    const proxyUrl = this.defaultProxyUrl;
    if (!proxyUrl) {
      return this.launch(directConfig);
    }
    // Snapshot once so a default changed during the lookup cannot pair the new
    // proxy with the old proxy's timezone.
    const defaults = this.defaultLaunchConfig;
    return this.launchQueued(() => this.resolveIdleLaunchConfig(defaults, proxyUrl));
  }

  public setProxyWebSocketHandler(
    handler: ((req: IncomingMessage, socket: Duplex, head: Buffer) => Promise<void>) | null,
  ): void {
    this.proxyWebSocketHandler = handler;
  }

  public setDisconnectHandler(handler: () => Promise<void>): void {
    this.disconnectHandler = handler;
  }

  public getBrowserInstance(): Browser | null {
    return this.browserInstance;
  }

  /** What the most recent launch actually did, or null when there has been none. */
  public getLastLaunchOutcome(): LaunchOutcome | null {
    return this.lastLaunchOutcome
      ? {
          reused: this.lastLaunchOutcome.reused,
          mismatches: [...this.lastLaunchOutcome.mismatches],
        }
      : null;
  }

  private publishLaunchOutcome(snapshot: LaunchSnapshot): void {
    if (!snapshot.instance) {
      this.lastLaunchOutcome = { reused: false, mismatches: ["no-instance"] };
      return;
    }
    if (this.browserInstance === snapshot.instance) {
      this.lastLaunchOutcome = { reused: true, mismatches: [] };
      return;
    }
    const mismatches = getReuseConfigMismatches(snapshot.config, this.launchConfig);
    if (snapshot.timezone !== this.browserTimezone) {
      mismatches.push("timezone");
    }
    if (mismatches.length === 0) {
      mismatches.push("unknown");
    }
    this.lastLaunchOutcome = { reused: false, mismatches };
  }

  public getLaunchConfig(): BrowserLauncherOptions | undefined {
    return this.launchConfig;
  }

  public getSessionContext(): SessionData | null {
    return this.sessionContext;
  }

  public registerLaunchHook(fn: (config: BrowserLauncherOptions) => Promise<void> | void) {
    this.launchMutators.push(fn);
  }

  /**
   * If canReuse returns false, launch falls back to its usual configuration comparison.
   * If canReuse throws or outlasts the launch timeout, the launch fails without that fallback.
   */
  public setReusePolicy(policy: SessionReusePolicy): void {
    this.reusePolicy = policy;
  }

  /** Loads requested extensions that are missing from the running browser. */
  public async loadSessionExtensions(config: BrowserLauncherOptions): Promise<void> {
    this.preparationContext.getStore()?.throwIfAborted();
    const browser = this.browserInstance;
    if (!browser || this.shuttingDown) {
      throw new Error("There is no running browser to load extensions into");
    }
    const loadedPaths = this.loadedExtensionPaths;
    const requested = [
      ...(await getExtensionPaths([
        ...(config.options?.headless ? ["recorder"] : []),
        ...(config.extensions ?? []),
      ])),
      ...(config.extra?.orgExtensions?.paths ?? []),
    ];
    const paths = [...new Set(requested)].filter((path) => !loadedPaths.has(path));
    if (paths.length === 0) return;
    const session = await browser.target().createCDPSession();
    try {
      for (const path of paths) {
        this.preparationContext.getStore()?.throwIfAborted();
        await session.send("Extensions.loadUnpacked", { path });
        loadedPaths.add(path);
      }
    } finally {
      await session.detach().catch(() => {});
    }
  }

  public registerShutdownHook(fn: (config: BrowserLauncherOptions | null) => Promise<void> | void) {
    this.shutdownMutators.push(fn);
  }

  private removeAllHandlers() {
    this.browserInstance?.removeAllListeners();
    this.removeAllListeners();
  }

  public isRunning(): boolean {
    return this.browserInstance?.process() !== null;
  }

  public getTargetId(page: Page) {
    //@ts-ignore
    return page.target()._targetId;
  }

  public async getPrimaryPage(): Promise<Page> {
    if (!this.primaryPage || !this.browserInstance) {
      throw new Error("CDPService has not been launched yet!");
    }
    if (this.primaryPage.isClosed()) {
      this.primaryPage = await this.browserInstance.newPage();
    }
    return this.primaryPage;
  }

  private getDebuggerBase(): { baseUrl: string; protocol: string; wsProtocol: string } {
    const baseUrl =
      env.CDP_DOMAIN ?? env.DOMAIN ?? `${publicHost(env.HOST)}:${env.CDP_REDIRECT_PORT}`;
    const protocol = env.USE_SSL ? "https" : "http";
    const wsProtocol = env.USE_SSL ? "wss" : "ws";
    return { baseUrl, protocol, wsProtocol };
  }

  public getDebuggerUrl() {
    const { baseUrl, protocol } = this.getDebuggerBase();
    return `${protocol}://${baseUrl}/devtools/devtools_app.html`;
  }

  public getDebuggerWsUrl(pageId?: string) {
    const { baseUrl, wsProtocol } = this.getDebuggerBase();
    return `${wsProtocol}://${baseUrl}/devtools/page/${
      pageId ?? this.getTargetId(this.primaryPage!)
    }`;
  }

  public async refreshPrimaryPage(signal?: AbortSignal) {
    const previous = this.primaryPage;
    const isCurrent = () => !signal?.aborted && this.primaryPage === previous;
    const newPage = await this.createPage();
    if (isCurrent() && this.launchConfig?.runtimeSettingsApplied) {
      try {
        await this.applySessionSettings(newPage);
        await this.waitForPageSetup(newPage);
      } catch (error) {
        await newPage.close().catch(() => {});
        throw error;
      }
    }
    if (isCurrent() && previous && !previous.isClosed()) {
      // Notify plugins before page close
      await this.pluginManager.onBeforePageClose(previous);
    }
    if (!isCurrent()) {
      await newPage.close().catch(() => {});
      return;
    }
    this.primaryPage = newPage;
    if (previous && !previous.isClosed()) {
      await previous.close();
    }
  }

  private async closeRetainedPages(pages: Page[]): Promise<void> {
    for (const page of pages) {
      if (page === this.primaryPage || page.isClosed()) continue;
      await this.pluginManager.onBeforePageClose(page);
      await page.close().catch((error) => {
        if (!page.isClosed()) throw error;
      });
    }
  }

  public registerPlugin(plugin: BasePlugin) {
    return this.pluginManager.register(plugin);
  }

  public unregisterPlugin(pluginName: string) {
    return this.pluginManager.unregister(pluginName);
  }

  private async handleTargetChange(target: Target) {
    if (target.type() !== "page") return;

    const page = await target.page().catch((e) => {
      this.logger.error(`Error handling target change in CDPService: ${e}`);
      return null;
    });

    if (page) {
      this.pluginManager.onPageNavigate(page);

      //@ts-ignore
      const pageId = page.target()._targetId;

      // Track the origin of the page
      try {
        const url = page.url();
        if (url && url.startsWith("http")) {
          const origin = new URL(url).origin;
          this.trackedOrigins.add(origin);
          this.logger.debug(`[CDPService] Tracking new origin: ${origin}`);
        }
      } catch (err) {
        this.logger.error(`[CDPService] Error tracking origin: ${err}`);
      }

      this.emit(EmitEvent.PageId, { pageId });
    }
  }

  private setUpTarget(target: Target): Promise<void> {
    const targetId = (target as any)._targetId as string;
    const setup = this.handleNewTarget(target);
    const handledSetup: Promise<void> = setup
      .catch((error) => {
        if (isTargetClosedError(error)) {
          this.logger.debug(
            { err: error },
            "[CDPService] Target closed while handling targetcreated",
          );
          return;
        }
        this.logger.error({ err: error }, "[CDPService] Unhandled error in handleNewTarget");
      })
      .finally(() => {
        if (this.pageSetups.get(targetId) === pendingSetup) {
          this.pageSetups.delete(targetId);
        }
      });
    const pendingSetup = this.launchConfig?.runtimeSettingsApplied ? setup : handledSetup;
    this.pageSetups.set(targetId, pendingSetup);
    return handledSetup;
  }

  public async waitForPageSetup(page: Page): Promise<void> {
    await this.pageSetups.get(this.getTargetId(page));
    if (this.launchConfig?.runtimeSettingsApplied) {
      await this.sessionPageSettings.get(page);
      if (page.isClosed()) throw new Error("The session page closed during configuration");
    }
  }

  private async handleNewTarget(target: Target) {
    if (target.type() === TargetType.PAGE) {
      this.queueMobileEmulation(target);
    }

    try {
      await this.targetInstrumentationManager.attach(target, target.type() as TargetType);
    } catch (error) {
      if (isTargetClosedError(error)) {
        this.logger.debug(
          { err: error },
          "[CDPService] Target closed while attaching instrumentation",
        );
        return;
      }
      this.logger.error({ err: error }, `[CDPService] Error attaching target instrumentation`);
    }

    if (target.type() === TargetType.PAGE) {
      const page = await target.page().catch((e) => {
        if (isTargetClosedError(e)) {
          this.logger.debug({ err: e }, "[CDPService] Target closed before page handle was ready");
          return null;
        }
        this.logger.error(`Error handling new target in CDPService: ${e}`);
        return null;
      });

      if (!page || page.isClosed()) {
        return;
      }

      // Puppeteer emits "error" when the renderer for this page crashes. The browser
      // process survives, so CDP calls against the page hang instead of rejecting.
      page.on("error", (err) => {
        this.crashedPages.add(page);
        this.logger.error({ err, url: safePageUrl(page) }, "[CDPService] Page renderer crashed");
      });

      try {
        try {
          const url = page.url();
          if (url && url.startsWith("http")) {
            const origin = new URL(url).origin;
            this.trackedOrigins.add(origin);
            this.logger.debug(`[CDPService] Tracking new origin: ${origin}`);
          }
        } catch (err) {
          this.logger.error(`[CDPService] Error tracking origin: ${err}`);
        }

        // Notify plugins about the new page
        await this.pluginManager.onPageCreated(page);

        if (page.isClosed()) {
          return;
        }

        // Only install mouse helper in headless mode
        if (this.launchConfig?.options?.headless) {
          try {
            await installMouseHelper(page, this.launchConfig?.deviceConfig?.device || "desktop");
          } catch (error) {
            if (isTargetClosedError(error) || page.isClosed()) throw error;
            this.logger.warn({ err: error }, "[CDPService] Could not install the mouse helper");
          }
        }

        if (!this.launchConfig?.runtimeSettingsApplied && this.launchConfig?.customHeaders) {
          await page.setExtraHTTPHeaders({
            ...env.DEFAULT_HEADERS,
            ...this.launchConfig.customHeaders,
          });
        } else if (!this.launchConfig?.runtimeSettingsApplied && env.DEFAULT_HEADERS) {
          await page.setExtraHTTPHeaders(env.DEFAULT_HEADERS);
        }

        if (this.launchConfig?.runtimeSettingsApplied) {
          await this.applySessionSettings(page);
        } else {
          await this.applyDeviceMetricsOverride(page);
        }

        // Inject fingerprint only if it's not skipped
        if (
          !this.launchConfig?.runtimeSettingsApplied &&
          !env.SKIP_FINGERPRINT_INJECTION &&
          !this.launchConfig?.skipFingerprintInjection
        ) {
          // Use our safer fingerprint injection method instead of FingerprintInjector
          await this.injectFingerprintSafely(page, this.fingerprintData);
          this.logger.debug("[CDPService] Injected fingerprint into page");
        } else {
          this.logger.info(
            "[CDPService] Fingerprint injection skipped due to 'SKIP_FINGERPRINT_INJECTION' setting",
          );
        }

        if (page.isClosed()) {
          return;
        }

        await this.installRequestFilter(page);

        page.on("response", (response) => {
          if (response.url().startsWith("file://")) {
            this.logger.error(
              `[CDPService] Blocked response from file protocol: ${response.url()}`,
            );
            page.close().catch(() => {});
            this.endSession(ShutdownReason.SECURITY_VIOLATION);
          }
        });
      } catch (error) {
        if (this.launchConfig?.runtimeSettingsApplied) {
          if (!page.isClosed()) await page.close().catch(() => {});
          throw error;
        }
        if (isTargetClosedError(error) || page.isClosed()) {
          this.logger.debug(
            { err: error },
            "[CDPService] Target closed while configuring a new page",
          );
          return;
        }
        this.logger.error({ err: error }, "[CDPService] Error configuring new page");
      }
    } else if (target.type() === TargetType.BACKGROUND_PAGE) {
      this.logger.info(`[CDPService] Background page created: ${target.url()}`);
    }
  }

  private async installRequestFilter(page: Page) {
    const filterAllRequests = this.requiresRequestInterception();
    const session = await page.createCDPSession();
    session.on("Fetch.requestPaused", async ({ requestId, request, resourceType }) => {
      try {
        if (request.url.startsWith("file://")) {
          this.logger.error(`[CDPService] Blocked request to file protocol: ${request.url}`);
          await session
            .send("Fetch.failRequest", { requestId, errorReason: "AccessDenied" })
            .catch(() => {});
          page.close().catch(() => {});
          await this.endSession(ShutdownReason.SECURITY_VIOLATION);
        } else if (filterAllRequests && this.shouldBlockRequest(request.url, resourceType)) {
          await session.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" });
        } else {
          await session.send("Fetch.continueRequest", { requestId });
        }
      } catch (error) {
        if (!isTargetClosedError(error) && !page.isClosed()) {
          this.logger.error({ err: error }, "[CDPService] Failed to handle paused request");
        }
      }
    });
    try {
      // Puppeteer's setRequestInterception also claims auth challenges. Leave those to the client.
      await session.send("Fetch.enable", {
        handleAuthRequests: false,
        patterns: [{ urlPattern: filterAllRequests ? "*" : "file://*", requestStage: "Request" }],
      });
    } catch (error) {
      await session.detach().catch(() => {});
      throw error;
    }
  }

  private requiresRequestInterception(): boolean {
    if (this.launchConfig?.blockAds || this.compiledUrlPatterns.length > 0) {
      return true;
    }

    const optimize = this.launchConfig?.optimizeBandwidth;
    if (!optimize || typeof optimize === "boolean") {
      return optimize === true;
    }

    return Boolean(
      optimize.blockImages ||
        optimize.blockMedia ||
        optimize.blockStylesheets ||
        optimize.blockHosts?.length ||
        optimize.blockUrlPatterns?.length,
    );
  }

  private shouldBlockRequest(url: string, resourceType: Protocol.Network.ResourceType): boolean {
    const parsed = tryParseUrl(url);

    const optimize = this.launchConfig?.optimizeBandwidth;
    const isOptimizeObject = typeof optimize === "object";

    if (parsed && this.launchConfig?.blockAds && isAdRequest(parsed)) {
      this.logger.debug(`[CDPService] Blocked request to ad related resource: ${url}`);
      return true;
    }

    if (
      (parsed && isHostBlocked(parsed, this.blockedHosts)) ||
      isUrlMatchingPatterns(url, this.compiledUrlPatterns)
    ) {
      this.logger.debug(`[CDPService] Blocked request to blocked host or pattern: ${url}`);
      return true;
    }

    // Block resources via optimizeBandwidth
    const blockImages = isOptimizeObject ? !!optimize.blockImages : false;
    const blockMedia = isOptimizeObject ? !!optimize.blockMedia : false;
    const blockStylesheets = isOptimizeObject ? !!optimize.blockStylesheets : false;

    if (parsed && (blockImages || blockMedia || blockStylesheets)) {
      if (
        (blockImages && (resourceType === "Image" || isImageRequest(parsed))) ||
        (blockMedia && (resourceType === "Media" || isHeavyMediaRequest(parsed))) ||
        (blockStylesheets && resourceType === "Stylesheet")
      ) {
        this.logger.debug(
          `[CDPService] Blocked ${resourceType} resource due to optimizeBandwidth (${
            blockImages ? "blockImages" : ""
          }${blockMedia ? "blockMedia" : ""}${blockStylesheets ? "blockStylesheets" : ""}): ${url}`,
        );
        return true;
      }
    }

    return false;
  }

  public async createPage(): Promise<Page> {
    if (!this.browserInstance) {
      throw new Error("Browser instance not initialized");
    }
    return this.browserInstance.newPage();
  }

  private async shutdownHook() {
    for (const mutator of this.shutdownMutators) {
      await mutator(this.currentSessionConfig);
    }
  }

  @traceable
  public async shutdown(reason: ShutdownReason): Promise<void> {
    this.shuttingDown = true;
    // A mode switch hands the browser to Selenium, which has no CDP reuse decision.
    if (reason === ShutdownReason.MODE_SWITCH) {
      this.lastLaunchOutcome = null;
    }
    this.logger.info(`[CDPService] Shutting down and cleaning up resources (reason: ${reason})`);
    this.chromeSessionService.invalidate();

    try {
      if (this.browserInstance) {
        await this.pluginManager.onBrowserClose(this.browserInstance);
      }

      await this.pluginManager.onShutdown(reason);

      this.removeAllHandlers();
      await this.browserInstance?.close();
      await this.browserInstance?.process()?.kill();
      await this.shutdownHook();

      this.logger.info("[CDPService] Cleaning up files during shutdown");
      try {
        await FileService.getInstance().cleanupFiles();
        this.logger.info("[CDPService] Files cleaned successfully");
      } catch (error) {
        this.logger.error(`[CDPService] Error cleaning files during shutdown: ${error}`);
      }

      this.fingerprintData = null;
      delete this.launchConfig?.runtimeSettingsApplied;
      this.sessionPageSettings = new WeakMap();
      this.loadedExtensionPaths = new Set();
      this.currentSessionConfig = null;
      this.browserInstance = null;
      this.wsEndpoint = null;
      this.emit("close");
      this.shuttingDown = false;
    } catch (error) {
      this.logger.error(`[CDPService] Error during shutdown: ${error}`);
      // Ensure we complete the shutdown even if plugins throw errors
      await this.browserInstance?.close();
      await this.browserInstance?.process()?.kill();
      await this.shutdownHook();

      try {
        await FileService.getInstance().cleanupFiles();
      } catch (cleanupError) {
        this.logger.error(
          `[CDPService] Error cleaning files during error recovery: ${cleanupError}`,
        );
      }

      this.browserInstance = null;
      this.shuttingDown = false;
    }
  }

  public getBrowserProcess() {
    return this.browserInstance?.process() || null;
  }

  public async createBrowserContext(proxyUrl: string): Promise<BrowserContext> {
    if (!this.browserInstance) {
      throw new Error("Browser instance not initialized");
    }
    return this.browserInstance.createBrowserContext({ proxyServer: proxyUrl });
  }

  @traceable
  public async launch(
    config?: BrowserLauncherOptions,
    retryOptions?: Partial<RetryOptions>,
  ): Promise<Browser> {
    return this.launchQueued(config, retryOptions);
  }

  private launchQueued(
    configOrResolve:
      | BrowserLauncherOptions
      | undefined
      | (() => BrowserLauncherOptions | undefined | Promise<BrowserLauncherOptions | undefined>),
    retryOptions?: Partial<RetryOptions>,
  ): Promise<Browser> {
    const operation = async (config?: BrowserLauncherOptions) => {
      try {
        return await this.launchInternal(config);
      } catch (error) {
        try {
          await this.pluginManager.onShutdown(ShutdownReason.LAUNCH_FAILURE);
          await this.shutdownHook();
        } catch (e) {
          this.logger.warn(
            `[CDPService] Error during retry cleanup (onShutdown/shutdownHook): ${e}`,
          );
        }
        throw error;
      }
    };

    const launched = this.launchQueue.then(async () => {
      // Only the idle path resolves its config. An ordinary launch must reach
      // the reuse snapshot in the same turn, without waiting on a lookup.
      const config =
        typeof configOrResolve === "function" ? await configOrResolve() : configOrResolve;
      const snapshot: LaunchSnapshot = {
        instance: this.browserInstance,
        config: this.launchConfig,
        timezone: this.browserTimezone,
      };
      try {
        if (
          this.browserInstance &&
          this.reusePolicy &&
          this.isReadyForReuse(this.browserInstance)
        ) {
          const reused = await this.launchInternal(config, this.reusePolicy);
          if (reused) {
            this.publishLaunchOutcome(snapshot);
            return reused;
          }
        }
        const result = await this.retryManager.executeWithRetry(
          () => operation(config),
          "Browser Launch",
          retryOptions,
        );
        this.publishLaunchOutcome(snapshot);
        return result.result;
      } catch (error) {
        this.lastLaunchOutcome = null;
        throw error;
      }
    });
    this.launchQueue = launched.catch(() => undefined);
    return launched;
  }

  private isReadyForReuse(browser: Browser): boolean {
    return (
      browser === this.browserInstance &&
      !this.shuttingDown &&
      !this.browsersRequiringRelaunch.has(browser)
    );
  }

  private launchInternal(config?: BrowserLauncherOptions): Promise<Browser>;
  private launchInternal(
    config: BrowserLauncherOptions | undefined,
    policy: SessionReusePolicy,
  ): Promise<Browser | null>;
  @traceable
  private async launchInternal(
    config?: BrowserLauncherOptions,
    policy?: SessionReusePolicy,
  ): Promise<Browser | null> {
    let preparingBrowser: Browser | undefined;
    const abandon = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    try {
      const launchTimeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          abandon.abort(new LaunchTimeoutError(LAUNCH_TIMEOUT_MS));
          reject(abandon.signal.reason);
        }, LAUNCH_TIMEOUT_MS);
      });

      const launchProcess = (async () => {
        const next = config || this.defaultLaunchConfig;
        const running = this.browserInstance;
        const current = this.launchConfig;
        const canReuseBrowser =
          running &&
          current &&
          (policy
            ? await policy.canReuse(current, next)
            : this.isReadyForReuse(running) &&
              !current.runtimeSettingsApplied &&
              (await isSimilarConfig(current, next)));
        abandon.signal.throwIfAborted();

        if (canReuseBrowser && this.isReadyForReuse(running)) {
          let outgoingPages: Page[] = [];
          if (policy) {
            validateLaunchConfig(next);
            next.timezone = validateTimezone(
              this.logger,
              next.timezone ?? Promise.resolve(this.defaultTimezone),
            );
            void next.timezone.catch(() => {});
            preparingBrowser = running;
            outgoingPages = await running.pages();
            abandon.signal.throwIfAborted();
            await this.preparationContext.run(abandon.signal, () => policy.prepare(next, running));
            abandon.signal.throwIfAborted();
            if (!this.isReadyForReuse(running)) {
              throw new Error("Browser preparation did not complete");
            }
            this.fingerprintData = next.fingerprint ?? null;
            next.runtimeSettingsApplied = true;
          }
          this.logger.info("[CDPService] Reusing existing browser instance.");
          this.launchConfig = config || this.defaultLaunchConfig;
          this.currentSessionConfig = this.launchConfig;

          const reuseOptimize = this.launchConfig.optimizeBandwidth;
          const reusePatterns =
            typeof reuseOptimize === "object" ? reuseOptimize.blockUrlPatterns : undefined;
          this.compiledUrlPatterns = reusePatterns?.length ? compileUrlPatterns(reusePatterns) : [];
          const reuseHosts =
            typeof reuseOptimize === "object" ? reuseOptimize.blockHosts : undefined;
          this.blockedHosts = reuseHosts?.length ? normalizeHosts(reuseHosts) : [];

          await executeCritical(
            async () => this.refreshPrimaryPage(policy ? abandon.signal : undefined),
            (error) =>
              error instanceof ConfigurationError
                ? error
                : new BrowserProcessError(
                    "Failed to refresh primary page when reusing browser instance",
                    BrowserProcessState.PAGE_REFRESH,
                    error,
                  ),
          );
          if (policy) {
            await this.closeRetainedPages(outgoingPages);
            this.browserTimezone = await this.launchConfig.timezone;
          }
          abandon.signal.throwIfAborted();

          // Session context injection - should throw error if it fails
          if (this.launchConfig?.sessionContext) {
            this.logger.debug(
              `[CDPService] Session created with session context, injecting session context`,
            );
            await executeCritical(
              async () =>
                this.injectSessionContext(this.primaryPage!, this.launchConfig!.sessionContext!),
              (error) => {
                const contextError = new SessionContextError(
                  error instanceof Error ? error.message : String(error),
                  SessionContextType.CONTEXT_INJECTION,
                  error,
                );
                this.logger.warn(`[CDPService] ${contextError.message} - throwing error`);
                return contextError;
              },
            );
          }
          abandon.signal.throwIfAborted();
          if (!this.shuttingDown && this.browserInstance) {
            await this.pluginManager.onBrowserReady(this.launchConfig);
          } else {
            this.logger.warn(
              `[CDPService] Skipping onBrowserReady: shuttingDown=${
                this.shuttingDown
              }, browserInstance=${!!this.browserInstance}`,
            );
          }
          abandon.signal.throwIfAborted();
          if (!this.isReadyForReuse(running)) {
            throw new Error("Browser configuration changed during reuse");
          }
          return running;
        } else if (policy) {
          return null;
        } else if (this.browserInstance) {
          this.logger.info(
            "[CDPService] Existing browser instance detected. Closing it before launching a new one.",
          );
          await executeBestEffort(
            this.logger,
            async () => this.shutdown(ShutdownReason.RELAUNCH),
            "Error during shutdown before launch",
          );
          abandon.signal.throwIfAborted();
        }

        this.launchConfig = config || this.defaultLaunchConfig;
        delete this.launchConfig.runtimeSettingsApplied;

        const optimize = this.launchConfig.optimizeBandwidth;
        const rawPatterns = typeof optimize === "object" ? optimize.blockUrlPatterns : undefined;
        this.compiledUrlPatterns = rawPatterns?.length ? compileUrlPatterns(rawPatterns) : [];
        const rawHosts = typeof optimize === "object" ? optimize.blockHosts : undefined;
        this.blockedHosts = rawHosts?.length ? normalizeHosts(rawHosts) : [];

        this.logger.info("[CDPService] Launching new browser instance.");

        // Validate configuration
        await executeCritical(
          async () => validateLaunchConfig(this.launchConfig!),
          (error) => categorizeError(error, "configuration validation"),
        );

        // File cleanup - non-critical, log errors but continue
        this.logger.info("[CDPService] Cleaning up files before browser launch");
        await executeOptional(
          this.logger,
          async () => {
            await FileService.getInstance().cleanupFiles();
            this.logger.info("[CDPService] Files cleaned successfully before launch");
          },
          (error) =>
            new CleanupError(
              error instanceof Error ? error.message : String(error),
              CleanupType.PRE_LAUNCH_FILE_CLEANUP,
              error,
            ),
        );

        const { options, userAgent, userDataDir, fingerprint } = this.launchConfig;
        this.fingerprintData = fingerprint ?? null;

        // Run launch mutators - plugin errors should be caught
        await executeCritical(
          async () => {
            for (const mutator of this.launchMutators) {
              await mutator(this.launchConfig!);
            }
          },
          (error) =>
            new PluginError(
              error instanceof Error ? error.message : String(error),
              PluginName.LAUNCH_MUTATOR,
              PluginOperation.PRE_LAUNCH_HOOK,
              true,
              error,
            ),
        );

        // Fingerprint generation - can fail gracefully
        if (
          !env.SKIP_FINGERPRINT_INJECTION &&
          !userAgent &&
          !this.launchConfig.skipFingerprintInjection &&
          !this.fingerprintData
        ) {
          await executeCritical(
            async () => {
              let fingerprintOptions: Partial<FingerprintGeneratorOptions> = {
                devices: ["desktop"],
                operatingSystems: ["linux"],
                browsers: [{ name: "chrome", minVersion: 146 }],
                locales: ["en-US", "en"],
                screen: {
                  minWidth: this.launchConfig!.dimensions?.width ?? 1920,
                  minHeight: this.launchConfig!.dimensions?.height ?? 1080,
                  maxWidth: this.launchConfig!.dimensions?.width ?? 1920,
                  maxHeight: this.launchConfig!.dimensions?.height ?? 1080,
                },
              };

              if (this.launchConfig!.deviceConfig?.device === "mobile") {
                fingerprintOptions = {
                  devices: ["mobile"],
                  locales: ["en-US", "en"],
                };
              }

              // fingerprint-generator's bundled dataset lags the latest Chrome
              // release, so a hardcoded newest-Chrome `minVersion` (and/or the
              // tight `screen` box) can leave zero matching samples and make
              // getFingerprint() throw deterministically. Prefer the strict
              // options for best stealth, but relax progressively rather than
              // hard-fail when the dataset cannot satisfy them.
              const fallbackOptions: Array<Partial<FingerprintGeneratorOptions>> = [
                fingerprintOptions,
                { ...fingerprintOptions, browsers: [{ name: "chrome" }] },
                { ...fingerprintOptions, browsers: [{ name: "chrome" }], screen: undefined },
              ];
              let fingerprintErr: unknown;
              for (const options of fallbackOptions) {
                try {
                  this.fingerprintData = new FingerprintGenerator(options).getFingerprint();
                  if (options !== fingerprintOptions) {
                    this.logger.warn(
                      { requested: fingerprintOptions, used: options },
                      "[CDPService] Strict fingerprint constraints unsatisfiable in the bundled dataset; generated with relaxed constraints",
                    );
                  }
                  break;
                } catch (err) {
                  fingerprintErr = err;
                }
              }
              if (!this.fingerprintData) {
                throw fingerprintErr;
              }
            },
            (error) => {
              this.logger.error({ err: error }, "[CDPService] Error generating fingerprint");
              return new FingerprintError(
                error instanceof Error ? error.message : String(error),
                FingerprintStage.GENERATION,
                error,
              );
            },
          );
        } else if (this.fingerprintData) {
          this.logger.info(
            `[CDPService] Using existing fingerprint with user agent: ${this.fingerprintData.fingerprint.navigator.userAgent}`,
          );
        }

        const isHeadless = !!this.launchConfig?.options?.headless;

        this.currentSessionConfig = {
          ...this.launchConfig,
          dimensions: this.launchConfig.dimensions || this.fingerprintData?.fingerprint.screen,
          userAgent:
            this.launchConfig.userAgent || this.fingerprintData?.fingerprint.navigator.userAgent,
        };

        const extensionPaths = await executeCritical(
          async () => {
            const defaultExtensions = isHeadless ? ["recorder"] : [];
            const customExtensions = this.launchConfig!.extensions
              ? [...this.launchConfig!.extensions]
              : [];

            // Get named extension paths
            const namedExtensionPaths = await getExtensionPaths([
              ...defaultExtensions,
              ...customExtensions,
            ]);

            // Check for session extensions passed from the API
            let sessionExtensionPaths: string[] = [];
            if (this.launchConfig!.extra?.orgExtensions?.paths) {
              sessionExtensionPaths = this.launchConfig!.extra.orgExtensions.paths;
              this.logger.info(
                `[CDPService] Found ${sessionExtensionPaths.length} session extension paths`,
              );
            }

            return [...namedExtensionPaths, ...sessionExtensionPaths];
          },
          (error) =>
            new ResourceError(
              `Failed to resolve extension paths: ${error}`,
              ResourceType.EXTENSIONS,
              false,
              error,
            ),
        );

        let timezone = this.defaultTimezone;
        // The config describing this browser (including the default config used
        // when none is passed) also supplies its timezone, so the launched and
        // stored values cannot disagree.
        if (this.launchConfig?.timezone) {
          const validatedTimezone = await executeOptional(
            this.logger,
            async () => {
              const tz = await validateTimezone(this.logger, this.launchConfig!.timezone!);
              this.logger.info(`Resolved and validated timezone: ${tz}`);
              return tz;
            },
            (error) => {
              this.logger.warn(`Timezone validation failed, using fallback`);
              return categorizeError(error, "timezone validation");
            },
            this.defaultTimezone,
          );
          timezone = validatedTimezone ?? this.defaultTimezone;
        }

        const extensionArgs = extensionPaths.length
          ? [
              `--load-extension=${extensionPaths.join(",")}`,
              ...(options.runtimeExtensions
                ? []
                : [`--disable-extensions-except=${extensionPaths.join(",")}`]),
            ]
          : [];
        this.loadedExtensionPaths = new Set(extensionPaths);

        const shouldDisableSandbox =
          env.DISABLE_CHROME_SANDBOX ||
          (typeof process.getuid === "function" && process.getuid() === 0);

        const staticDefaultArgs = [
          "--remote-allow-origins=*",
          "--disable-dev-shm-usage",
          "--disable-gpu",
          "--disable-features=TranslateUI,BlinkGenPropertyTrees,LinuxNonClientFrame,PermissionPromptSurvey,IsolateOrigins,site-per-process,TouchpadAndWheelScrollLatching,TrackingProtection3pcd,InterestFeedContentSuggestions,PrivacySandboxSettings4,AutofillServerCommunication,OptimizationHints,MediaRouter,DialMediaRouteProvider,CertificateTransparencyComponentUpdater,GlobalMediaControls,AudioServiceOutOfProcess,LazyFrameLoading,AvoidUnnecessaryBeforeUnloadCheckSync,DisableLoadExtensionCommandLineSwitch,DisableDisableExtensionsExceptCommandLineSwitch" +
            (options.disableFeatures ?? []).map((feature) => `,${feature}`).join(""),
          "--enable-features=Clipboard",
          "--no-default-browser-check",
          "--disable-sync",
          "--disable-translate",
          "--no-first-run",
          "--disable-search-engine-choice-screen",
          "--webrtc-ip-handling-policy=disable_non_proxied_udp",
          "--force-webrtc-ip-handling-policy",
          "--disable-touch-editing",
          "--disable-touch-drag-drop",
          "--disable-client-side-phishing-detection",
          "--disable-default-apps",
          "--disable-component-update",
          "--disable-infobars",
          "--disable-breakpad",
          "--disable-background-networking",
          "--disable-session-crashed-bubble",
          "--disable-ipc-flooding-protection",
          "--disable-popup-blocking",
          "--disable-prompt-on-repost",
          "--disable-domain-reliability",
          "--metrics-recording-only",
          "--no-pings",
          "--disable-backing-store-limit",
          "--password-store=basic",
          ...(shouldDisableSandbox
            ? ["--no-sandbox", "--disable-setuid-sandbox", "--no-zygote"]
            : []),
        ];

        const headfulArgs = [
          "--ozone-platform=x11",
          "--disable-renderer-backgrounding",
          "--disable-backgrounding-occluded-windows",
          "--use-gl=swiftshader",
          "--in-process-gpu",
          "--enable-crashpad",
          "--crash-dumps-dir=/tmp/chrome-dumps",
          "--noerrdialogs",
          "--force-device-scale-factor=1",
          "--disable-hang-monitor",
        ];

        const headlessArgs = [
          "--headless=new",
          "--hide-crash-restore-bubble",
          "--disable-blink-features=AutomationControlled",
          // can we just remove this outright?
          `--unsafely-treat-insecure-origin-as-secure=http://localhost:3000,http://${env.HOST}:${env.PORT}`,
        ];

        const dynamicArgs = [
          this.launchConfig.dimensions ? "" : "--start-maximized",
          `--remote-debugging-address=${env.HOST}`,
          "--remote-debugging-port=9222",
          `--window-size=${this.launchConfig.dimensions?.width ?? 1920},${
            this.launchConfig.dimensions?.height ?? 1080
          }`,
          userAgent ? `--user-agent=${userAgent}` : "",
          this.launchConfig.options.proxyUrl
            ? `--proxy-server=${this.launchConfig.options.proxyUrl}`
            : "",
          this.launchConfig.fullscreen === true ? "--kiosk" : "",
        ];

        const uniq = (xs: string[]) => Array.from(new Set(xs.filter(Boolean)));

        const launchArgs = uniq([
          ...staticDefaultArgs,
          ...(isHeadless ? headlessArgs : headfulArgs),
          ...dynamicArgs,
          ...extensionArgs,
          ...(options.args || []),
          ...(env.CHROME_ARGS || []),
        ]).filter((arg) => !env.FILTER_CHROME_ARGS.includes(arg));

        const { runtimeExtensions, disableFeatures: _disableFeatures, ...launchOptions } = options;
        const finalLaunchOptions = {
          ...launchOptions,
          defaultViewport: null,
          args: launchArgs,
          executablePath: this.chromeExecPath,
          ignoreDefaultArgs: [
            "--enable-automation",
            ...(runtimeExtensions ? ["--disable-extensions"] : []),
          ],
          timeout: LAUNCH_TIMEOUT_MS,
          env: {
            HOME: os.userInfo().homedir,
            TZ: timezone,
            ...(isHeadless ? {} : { DISPLAY: env.DISPLAY }),
          },
          userDataDir,
          dumpio: env.DEBUG_CHROME_PROCESS, // Enable Chrome process stdout and stderr
        };

        this.logger.info(`[CDPService] Launch Options:`);
        this.logger.info(JSON.stringify(finalLaunchOptions, null, 2));

        if (userDataDir) {
          await this.releaseProfileLock(userDataDir);
          abandon.signal.throwIfAborted();
        }

        if (userDataDir && this.launchConfig.userPreferences) {
          this.logger.info(`[CDPService] Setting up user preferences in ${userDataDir}`);
          await executeBestEffort(
            this.logger,
            async () => this.setupUserPreferences(userDataDir, this.launchConfig!.userPreferences!),
            "Failed to set up user preferences",
          );
        }

        abandon.signal.throwIfAborted();

        // Browser process launch - most critical step
        const browser = await executeCritical(
          async () =>
            (await tracer.startActiveSpan("CDPService.launchBrowser", async () => {
              return await puppeteer.launch(finalLaunchOptions);
            })) as unknown as Browser,
          (error) =>
            new BrowserProcessError(
              error instanceof Error ? error.message : String(error),
              BrowserProcessState.LAUNCH_FAILED,
              error,
            ),
        );
        if (abandon.signal.aborted) {
          this.logger.warn(
            "[CDPService] Closing browser launched after its launch attempt timed out",
          );
          await browser.close().catch(() => undefined);
          browser.process()?.kill();
          abandon.signal.throwIfAborted();
        }
        this.browserInstance = browser;
        this.browserTimezone = timezone;
        this.ownBrowserPid = browser.process()?.pid;

        // Plugin notifications - catch individual plugin errors
        await executeOptional(
          this.logger,
          async () => this.pluginManager.onBrowserLaunch(this.browserInstance!),
          (error) =>
            new PluginError(
              error instanceof Error ? error.message : String(error),
              PluginName.PLUGIN_MANAGER,
              PluginOperation.BROWSER_LAUNCH_NOTIFICATION,
              true,
              error,
            ),
        );

        this.browserInstance.on("error", (err) => {
          this.logger.error(`[CDPService] Browser error: ${err}`);
          const error = err as Error;
          this.instrumentationLogger.record({
            type: BrowserEventType.BrowserError,
            error: { message: error?.message, stack: error?.stack },
            timestamp: new Date().toISOString(),
          });
        });

        this.primaryPage = await executeCritical(
          async () => (await this.browserInstance!.pages())[0],
          (error) =>
            new BrowserProcessError(
              "Failed to get primary page from browser instance",
              BrowserProcessState.PAGE_ACCESS,
              error,
            ),
        );

        // Session context injection - should throw error if it fails
        if (this.launchConfig?.sessionContext) {
          this.logger.debug(
            `[CDPService] Session created with session context, injecting session context`,
          );
          await executeCritical(
            async () =>
              this.injectSessionContext(this.primaryPage!, this.launchConfig!.sessionContext!),
            (error) => {
              const contextError = new SessionContextError(
                error instanceof Error ? error.message : String(error),
                SessionContextType.CONTEXT_INJECTION,
                error,
              );
              this.logger.warn(`[CDPService] ${contextError.message} - throwing error`);
              return contextError;
            },
          );
        }

        // Configure browser download behavior
        await executeBestEffort(
          this.logger,
          async () => {
            const downloadPath = FileService.getInstance().getBaseFilesPath();
            const cdpSession = await this.browserInstance!.target().createCDPSession();
            await cdpSession.send("Browser.setDownloadBehavior", {
              behavior: "allow",
              downloadPath: downloadPath,
              eventsEnabled: true,
            });
            this.downloadSettings = cdpSession;
            this.logger.debug(
              `[CDPService] Download behavior configured with path: ${downloadPath}`,
            );
          },
          "Failed to configure download behavior",
        );

        this.browserInstance.on("targetcreated", (target) => {
          void this.setUpTarget(target);
        });
        this.browserInstance.on("targetchanged", this.handleTargetChange.bind(this));
        this.browserInstance.on("targetdestroyed", (target) => {
          const targetId = (target as any)._targetId;
          this.targetInstrumentationManager.detach(targetId);
        });
        this.browserInstance.on("disconnected", this.onDisconnect.bind(this));

        this.wsEndpoint = await executeCritical(
          async () => this.browserInstance!.wsEndpoint(),
          (error) =>
            new NetworkError(
              "Failed to get WebSocket endpoint from browser",
              NetworkOperation.WEBSOCKET_SETUP,
              error,
            ),
        );

        // Final setup steps
        await executeOptional(
          this.logger,
          async () => {
            await this.handleNewTarget(this.primaryPage!.target());
            await this.handleTargetChange(this.primaryPage!.target());
          },
          (error) =>
            new BrowserProcessError(
              error instanceof Error ? error.message : String(error),
              BrowserProcessState.TARGET_SETUP,
              error,
            ),
        );

        try {
          const existingTargets = await this.browserInstance.targets();
          for (const target of existingTargets) {
            if ((target as any)._targetId !== (this.primaryPage.target() as any)._targetId) {
              await this.targetInstrumentationManager.attach(target, target.type() as TargetType);
            }
          }
          this.logger.info(
            `[CDPService] Attached instrumentation to ${existingTargets.length} existing targets`,
          );
        } catch (error) {
          this.logger.error({ err: error }, `[CDPService] Error attaching to existing targets`);
        }

        if (!this.shuttingDown && this.browserInstance) {
          await this.pluginManager.onBrowserReady(this.launchConfig);
        } else {
          this.logger.warn(
            `[CDPService] Skipping onBrowserReady: shuttingDown=${
              this.shuttingDown
            }, browserInstance=${!!this.browserInstance}`,
          );
        }

        return this.browserInstance;
      })();

      return await Promise.race([launchProcess, launchTimeout]);
    } catch (error: unknown) {
      if (policy && !preparingBrowser) throw error;
      if (preparingBrowser) this.browsersRequiringRelaunch.add(preparingBrowser);
      const categorizedError =
        error instanceof BaseLaunchError ? error : categorizeError(error, "browser launch");

      this.logger.error(
        {
          error: {
            errorType: categorizedError.type,
            isRetryable: categorizedError.isRetryable,
            context: categorizedError.context,
          },
        },
        `[CDPService] LAUNCH ERROR (${categorizedError.type}): ${categorizedError.message}`,
      );

      throw categorizedError;
    } finally {
      clearTimeout(timer);
      if (policy) abandon.abort();
    }
  }

  @traceable
  public async proxyWebSocket(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    if (this.proxyWebSocketHandler) {
      this.logger.info("[CDPService] Using custom WebSocket proxy handler");
      await this.proxyWebSocketHandler(req, socket, head);
      return;
    }

    if (!this.wsEndpoint) {
      throw new Error(`WebSocket endpoint not available. Ensure the browser is launched first.`);
    }

    const cleanupListeners = () => {
      this.browserInstance?.off("close", cleanupListeners);
      if (this.browserInstance?.process()) {
        this.browserInstance.process()?.off("close", cleanupListeners);
      }
      this.browserInstance?.off("disconnected", cleanupListeners);
      socket.off("close", cleanupListeners);
      socket.off("error", cleanupListeners);
      this.logger.info("[CDPService] WebSocket connection listeners cleaned up");
    };

    this.browserInstance?.once("close", cleanupListeners);
    if (this.browserInstance?.process()) {
      this.browserInstance.process()?.once("close", cleanupListeners);
    }
    this.browserInstance?.once("disconnected", cleanupListeners);
    socket.once("close", cleanupListeners);
    socket.once("error", cleanupListeners);

    // Increase max listeners
    if (this.browserInstance?.process()) {
      this.browserInstance.process()!.setMaxListeners(60);
    }

    this.wsProxyServer.ws(
      req,
      socket,
      head,
      {
        target: this.wsEndpoint,
      },
      (error) => {
        if (error) {
          this.logger.error(`WebSocket proxy error: ${error}`);
          cleanupListeners(); // Clean up on error too
        }
      },
    );

    socket.on("error", (error) => {
      this.logger.error(`Socket error: ${error}`);
      // Try to end the socket properly on error
      try {
        socket.end();
      } catch (e) {
        this.logger.error(`Error ending socket: ${e}`);
      }
    });
  }

  public getUserAgent() {
    return (
      this.currentSessionConfig?.userAgent || this.fingerprintData?.fingerprint.navigator.userAgent
    );
  }

  public getDimensions() {
    return this.currentSessionConfig?.dimensions || { width: 1920, height: 1080 };
  }

  public getFingerprintData(): BrowserFingerprintWithHeaders | null {
    return this.fingerprintData;
  }

  public async getCookies(): Promise<Protocol.Network.Cookie[]> {
    if (!this.browserInstance) {
      throw new Error("Browser not initialized");
    }
    const session = await this.browserInstance.target().createCDPSession();
    try {
      const { cookies } = await session.send("Storage.getCookies");
      return cookies;
    } finally {
      await session.detach().catch(() => undefined);
    }
  }

  public async getBrowserState(): Promise<SessionData> {
    if (!this.browserInstance || !this.primaryPage) {
      throw new Error("Browser or primary page not initialized");
    }

    const userDataDir = this.launchConfig?.userDataDir;

    if (!userDataDir) {
      this.logger.warn("No userDataDir specified, returning empty session data");
      return {};
    }

    this.logger.info(`[CDPService] Dumping session data from userDataDir: ${userDataDir}`);

    return collectSessionData(
      {
        cookies: () => this.getCookies(),
        disk: () => this.chromeSessionService.getSessionData(userDataDir),
        pages: () => this.getExistingPageSessionData(),
      },
      this.logger,
    );
  }

  /**
   * Extract all storage data (localStorage, sessionStorage, IndexedDB) for all open pages
   */
  private async getExistingPageSessionData(): Promise<PagesStorage> {
    if (!this.browserInstance || !this.primaryPage) {
      return mergePageStorage([]);
    }

    const pages = await this.browserInstance.pages();

    let crashedCount = 0;
    const validPages = pages.filter((page) => {
      try {
        if (this.crashedPages.has(page)) {
          crashedCount++;
          return false;
        }
        const url = page.url();
        return url && url.startsWith("http");
      } catch (e) {
        return false;
      }
    });

    this.logger.info(
      `[CDPService] Processing ${validPages.length} valid pages out of ${pages.length} total for storage extraction` +
        (crashedCount > 0 ? ` (skipped ${crashedCount} crashed)` : ""),
    );

    const results = await Promise.all(
      validPages.map((page) => extractStorageForPageWithTimeout(page, this.logger)),
    );

    return mergePageStorage(results, crashedCount);
  }

  public async getAllPages() {
    return this.browserInstance?.pages() || [];
  }

  @traceable
  public async startNewSession(sessionConfig: BrowserLauncherOptions): Promise<Browser> {
    // Keep shutdown hooks bound to the outgoing browser. launchInternal assigns
    // the incoming config only after teardown (or when reusing the browser), so
    // incoming metadata cannot affect cleanup of the previous browser instance.
    this.trackedOrigins.clear(); // Clear tracked origins when starting a new session

    // Recreate target instrumentation manager with session-specific options
    this.targetInstrumentationManager = new TargetInstrumentationManager(
      this.instrumentationLogger,
      this.logger,
      {
        dangerouslyLogRequestDetails: sessionConfig.dangerouslyLogRequestDetails,
        captureWorkerNetwork: sessionConfig.captureWorkerNetwork,
      },
      this.pluginManager.onTargetSession.bind(this.pluginManager),
    );

    // Notify plugins that a session is starting, before any launch/reuse work begins.
    // This is the earliest point where session context (e.g. sessionId) is available.
    await this.pluginManager.onSessionStart(sessionConfig);

    try {
      return await this.launch(sessionConfig);
    } catch (error) {
      // If launch fails, ensure we still notify plugins about session end to allow for proper cleanup
      await this.pluginManager.onBeforeSessionEnd(sessionConfig);
      await this.pluginManager.onSessionEnd(sessionConfig);
      await this.pluginManager.onAfterSessionEnd(sessionConfig);
      throw error;
    }
  }

  @traceable
  public async endSession(reason: ShutdownReason = ShutdownReason.SESSION_END): Promise<void> {
    this.logger.info("Ending current session and resetting to default configuration.");
    const sessionConfig = this.currentSessionConfig!;

    this.sessionContext = await this.getBrowserState().catch(() => null);

    try {
      await this.pluginManager.onBeforeSessionEnd(sessionConfig);
      await this.shutdown(reason);
      await this.pluginManager.onSessionEnd(sessionConfig);
      this.currentSessionConfig = null;
      this.sessionContext = null;
      this.trackedOrigins.clear();

      this.instrumentationLogger.resetContext();

      // Reset target instrumentation manager to clear session-specific options
      // (e.g. dangerous logging flags) so they don't leak into the idle browser
      this.targetInstrumentationManager = new TargetInstrumentationManager(
        this.instrumentationLogger,
        this.logger,
        undefined,
        this.pluginManager.onTargetSession.bind(this.pluginManager),
      );
    } finally {
      await this.pluginManager.onAfterSessionEnd(sessionConfig);
    }

    // Relaunch the idle browser
    await this.launchIdleBrowser(this.defaultLaunchConfig);
  }

  private async onDisconnect(): Promise<void> {
    this.logger.info("Browser disconnected. Handling cleanup.");

    if (this.shuttingDown) {
      return;
    }

    await this.disconnectHandler();
  }

  @traceable
  private async injectSessionContext(
    page: Page,
    context?: BrowserLauncherOptions["sessionContext"],
  ) {
    if (!context) return;

    const storageByOrigin = groupSessionStorageByOrigin(context);

    for (const origin of storageByOrigin.keys()) {
      this.trackedOrigins.add(origin);
    }

    const client = await page.createCDPSession();
    try {
      if (context.cookies?.length) {
        await client.send("Network.setCookies", {
          cookies: context.cookies.map((cookie) => ({
            ...cookie,
            partitionKey: cookie.partitionKey as unknown as Protocol.Network.Cookie["partitionKey"],
          })),
        });
        this.logger.info(`[CDPService] Set ${context.cookies.length} cookies`);
      }
    } catch (error) {
      this.logger.error(`[CDPService] Error setting cookies: ${error}`);
    } finally {
      await client.detach().catch(() => {});
    }

    this.logger.info(
      `[CDPService] Registered frame navigation handler for ${storageByOrigin.size} origins`,
    );
    page.on("framenavigated", (frame) => handleFrameNavigated(frame, storageByOrigin, this.logger));
    await injectStorageOnNewDocument(page, storageByOrigin);

    page.browser().on("targetcreated", async (target) => {
      if (target.type() === "page") {
        try {
          const newPage = await target.page();
          if (newPage) {
            newPage.on("framenavigated", (frame) =>
              handleFrameNavigated(frame, storageByOrigin, this.logger),
            );
            await injectStorageOnNewDocument(newPage, storageByOrigin);
          }
        } catch (err) {
          this.logger.error(`[CDPService] Error adding framenavigated handler to new page: ${err}`);
        }
      }
    });

    this.logger.debug("[CDPService] Session context injection setup complete");
  }

  private applySessionSettings(page: Page): Promise<void> {
    const existing = this.sessionPageSettings.get(page);
    if (existing) return existing;
    const setup = (async () => {
      const injected =
        !env.SKIP_FINGERPRINT_INJECTION && !this.launchConfig?.skipFingerprintInjection;
      await Promise.all([
        this.fingerprintData ? this.applyDeviceMetricsOverride(page) : undefined,
        (async () => {
          if (injected) await this.injectFingerprintSafely(page, this.fingerprintData);
          await page.setExtraHTTPHeaders({
            ...(injected ? filterHeaders(this.fingerprintData?.headers ?? {}) : {}),
            ...env.DEFAULT_HEADERS,
            ...this.launchConfig?.customHeaders,
          });
        })(),
        this.reusePolicy?.preparePage?.(page, this.launchConfig!),
      ]);
      if (page.isClosed()) throw new Error("The session page closed during configuration");
    })();
    this.sessionPageSettings.set(page, setup);
    void setup.catch(() => {});
    return setup;
  }

  @traceable
  private async injectFingerprintSafely(
    page: Page,
    fingerprintData: BrowserFingerprintWithHeaders | null,
  ) {
    if (!fingerprintData) return;

    try {
      const { fingerprint, headers } = fingerprintData;
      const userAgentMetadata = fingerprint.navigator.userAgentData;
      const { isMobile, navigatorPlatform, uaPlatform, override } =
        this.buildUserAgentOverride(fingerprintData);

      if (isMobile) {
        await page.setUserAgent(override.userAgent, override.userAgentMetadata);
      } else {
        await page.setUserAgent(override.userAgent);
      }

      await this.withEmulationSession(
        page,
        this.launchConfig?.runtimeSettingsApplied || isMobile,
        async (session) => {
          await page.setExtraHTTPHeaders(filterHeaders(headers));
          await session.send("Emulation.setUserAgentOverride", override);
        },
      );

      const script = loadFingerprintScript({
        fixedPlatform: navigatorPlatform,
        fixedUaPlatform: uaPlatform,
        fixedMobile: Boolean(userAgentMetadata.mobile),
        fixedVendor: (fingerprint.videoCard as VideoCard | null)?.vendor,
        fixedRenderer: (fingerprint.videoCard as VideoCard | null)?.renderer,
        fixedDeviceMemory: fingerprint.navigator.deviceMemory || 8,
        fixedHardwareConcurrency: fingerprint.navigator.hardwareConcurrency || 8,
        fixedArchitecture: userAgentMetadata.architecture ?? "x86",
        fixedBitness: userAgentMetadata.bitness ?? "64",
        fixedModel: userAgentMetadata.model ?? "",
        fixedPlatformVersion: userAgentMetadata.platformVersion ?? "15.0.0",
        fixedUaFullVersion: userAgentMetadata.uaFullVersion || "131.0.6778.86",
        fixedBrands:
          userAgentMetadata.brands ||
          ([] as unknown as Array<{
            brand: string;
            version: string;
          }>),
      });
      await page.evaluateOnNewDocument(script);
      if (this.launchConfig?.runtimeSettingsApplied) await page.evaluate(script);
    } catch (error) {
      if (this.launchConfig?.runtimeSettingsApplied) throw error;
      if (isTargetClosedError(error) || page.isClosed()) {
        this.logger.debug({ err: error }, "[Fingerprint] Skipping injection; target closed");
        return;
      }
      this.logger.error({ error }, `[Fingerprint] Error injecting fingerprint safely`);
      const fingerprintInjector = new FingerprintInjector();
      // @ts-ignore - Ignore type mismatch between puppeteer versions
      await fingerprintInjector.attachFingerprintToPuppeteer(page, fingerprintData);
    }
  }

  @traceable
  private async applyDeviceMetricsOverride(page: Page): Promise<void> {
    const screen = this.fingerprintData?.fingerprint?.screen;
    if (!screen) {
      this.logger.warn(
        "[CDPService] No fingerprint screen data available, skipping Page.setDeviceMetricsOverride",
      );
      return;
    }

    const isMobile = this.isMobileUserAgent(this.getUserAgent());
    const { metrics, touch } = this.buildDeviceMetrics(screen, isMobile);
    const persist =
      this.launchConfig?.runtimeSettingsApplied ||
      (isMobile && this.isFingerprintInjectionEnabled());
    await this.withEmulationSession(page, persist, async (session) => {
      await session.send("Page.setDeviceMetricsOverride", metrics);
      if (touch) {
        await session.send("Emulation.setTouchEmulationEnabled", touch);
      }
    });
  }

  private queueMobileEmulation(target: Target): void {
    const fingerprintData = this.fingerprintData;
    const session = (target as any)._session?.() as CDPSession | undefined;
    if (!fingerprintData || !session) return;
    const { screen, navigator } = fingerprintData.fingerprint;
    if (!screen || !this.isMobileUserAgent(navigator.userAgent)) return;
    if (!this.isFingerprintInjectionEnabled()) return;

    const { metrics, touch } = this.buildDeviceMetrics(screen, true);
    const sent = [
      session.send("Page.setDeviceMetricsOverride", metrics),
      ...(touch ? [session.send("Emulation.setTouchEmulationEnabled", touch)] : []),
      ...(navigator.userAgentData
        ? [
            session.send(
              "Emulation.setUserAgentOverride",
              this.buildUserAgentOverride(fingerprintData).override,
            ),
          ]
        : []),
    ];
    void Promise.all(sent).catch((err) => {
      this.logger.debug({ err }, "[CDPService] Early mobile emulation did not apply");
    });
  }

  private buildUserAgentOverride(fingerprintData: BrowserFingerprintWithHeaders) {
    const { fingerprint, headers } = fingerprintData;
    const userAgent = fingerprint.navigator.userAgent;
    const userAgentMetadata = fingerprint.navigator.userAgentData;
    const isMobile = this.isMobileUserAgent(userAgent);
    const navigatorPlatform = fingerprint.navigator.platform || "Linux x86_64";
    const uaPlatform = userAgentMetadata.platform || navigatorPlatform;
    const acceptLanguage = headers["accept-language"]
      ?.split(",")
      .map((language) => language.split(";")[0].trim())
      .filter(Boolean)
      .join(",");
    const override: Protocol.Emulation.SetUserAgentOverrideRequest & {
      userAgentMetadata: Protocol.Emulation.UserAgentMetadata;
    } = {
      userAgent,
      acceptLanguage,
      platform: isMobile ? navigatorPlatform : uaPlatform,
      userAgentMetadata: {
        brands:
          userAgentMetadata.brands as unknown as Protocol.Emulation.UserAgentMetadata["brands"],
        fullVersionList:
          userAgentMetadata.fullVersionList as unknown as Protocol.Emulation.UserAgentMetadata["fullVersionList"],
        fullVersion: userAgentMetadata.uaFullVersion,
        platform: uaPlatform,
        platformVersion: userAgentMetadata.platformVersion ?? "",
        architecture: userAgentMetadata.architecture ?? "x86",
        model: userAgentMetadata.model ?? "",
        mobile: userAgentMetadata.mobile as unknown as boolean,
        bitness: userAgentMetadata.bitness ?? "64",
        wow64: false, // wow64 property doesn't exist on UserAgentData, defaulting to false
        ...(isMobile
          ? ({ formFactors: [userAgentMetadata.mobile ? "Mobile" : "Desktop"] } as object)
          : {}),
      },
    };
    return { isMobile, navigatorPlatform, uaPlatform, override };
  }

  private buildDeviceMetrics(
    screen: {
      width: number;
      height: number;
      devicePixelRatio: number;
      innerWidth?: number;
      innerHeight?: number;
    },
    isMobile: boolean,
  ): {
    metrics: Protocol.Page.SetDeviceMetricsOverrideRequest;
    touch: Protocol.Emulation.SetTouchEmulationEnabledRequest | null;
  } {
    const maxTouchPoints =
      (this.fingerprintData?.fingerprint.navigator as { maxTouchPoints?: number } | undefined)
        ?.maxTouchPoints ?? 1;
    return {
      metrics: {
        screenWidth: screen.width,
        screenHeight: screen.height,
        width: screen.innerWidth || screen.width,
        height: screen.innerHeight || screen.height,
        mobile: isMobile,
        screenOrientation:
          screen.height > screen.width
            ? { angle: 0, type: "portraitPrimary" }
            : { angle: 90, type: "landscapePrimary" },
        deviceScaleFactor: screen.devicePixelRatio,
      },
      touch: isMobile ? { enabled: true, maxTouchPoints } : null,
    };
  }

  private isFingerprintInjectionEnabled(): boolean {
    return !env.SKIP_FINGERPRINT_INJECTION && !this.launchConfig?.skipFingerprintInjection;
  }

  private isMobileUserAgent(userAgent: string | null | undefined): boolean {
    return /phone|android|mobile/i.test(userAgent ?? "");
  }

  private async withEmulationSession(
    page: Page,
    persist: boolean,
    apply: (session: CDPSession) => Promise<void>,
  ): Promise<void> {
    if (!persist) {
      const session = await page.createCDPSession();
      try {
        await apply(session);
      } finally {
        await session.detach().catch(() => {});
      }
      return;
    }

    let session = this.emulationSessions.get(page);
    if (!session) {
      session = page.createCDPSession();
      this.emulationSessions.set(page, session);
      session.catch(() => this.emulationSessions.delete(page));
    }
    await apply(await session);
  }

  private async releaseProfileLock(userDataDir: string) {
    try {
      const result = await releaseStaleProfileLock(userDataDir, this.ownBrowserPid);
      if (result.status === "cleared") {
        this.logger.info(
          `[CDPService] Removed stale profile lock left by PID ${result.pid} in ${userDataDir}`,
        );
      } else if (result.status === "stopped") {
        this.logger.warn(
          `[CDPService] Stopped Chrome PID ${result.pid} that was still holding ${userDataDir}`,
        );
      } else if (result.status === "skipped") {
        this.logger.info(
          `[CDPService] Left profile lock in ${userDataDir} as is: ${result.reason}`,
        );
      }
    } catch (error) {
      if (error instanceof ProfileInUseError) {
        throw new ResourceError(error.message, ResourceType.PROFILE, false, error);
      }
      this.logger.warn(`[CDPService] Could not release profile lock in ${userDataDir}: ${error}`);
    }
  }

  @traceable
  private async setupUserPreferences(userDataDir: string, userPreferences: Record<string, any>) {
    try {
      const preferencesPath = getProfilePath(userDataDir, "Preferences");
      const defaultProfileDir = path.dirname(preferencesPath);

      await fs.promises.mkdir(defaultProfileDir, { recursive: true });

      let existingPreferences = {};

      try {
        const existingContent = await fs.promises.readFile(preferencesPath, "utf8");
        existingPreferences = JSON.parse(existingContent);
      } catch (error) {
        this.logger.debug(`[CDPService] No existing preferences found, creating new: ${error}`);
      }

      const mergedPreferences = deepMerge(existingPreferences, userPreferences);

      await fs.promises.writeFile(preferencesPath, JSON.stringify(mergedPreferences, null, 2));

      this.logger.info(`[CDPService] User preferences written to ${preferencesPath}`);
    } catch (error) {
      this.logger.error(`[CDPService] Error setting up user preferences: ${error}`);
      throw error;
    }
  }
}
