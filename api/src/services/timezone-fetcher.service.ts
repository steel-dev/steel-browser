import { FastifyBaseLogger } from "fastify";
import axios, { AxiosError } from "axios";
import { HttpsProxyAgent } from "https-proxy-agent";
import { SocksProxyAgent } from "socks-proxy-agent";
import { env } from "../env.js";

export interface TimezoneResolution {
  timezone: string;
  fellBack: boolean;
}

export interface TimezoneFetchResult {
  timezone: string | null;
  error?: string;
  service?: string;
}

interface TimezoneService {
  name: string;
  url: string;
  parseTimezone: (data: any) => string | null;
}

export class TimezoneFetcher {
  private logger: FastifyBaseLogger;
  private fetchPromises: Map<string, Promise<TimezoneFetchResult>> = new Map();
  private readonly FETCH_TIMEOUT = 2000;
  private readonly PROXY_FETCH_TIMEOUT = 5000;
  private readonly PROXY_ATTEMPTS = 2;
  private readonly services: TimezoneService[];

  constructor(logger: FastifyBaseLogger) {
    this.logger = logger;

    const serviceUrl = env.TIMEZONE_SERVICE_URL || "https://ipinfo.io/json";

    this.services = [
      {
        name: new URL(serviceUrl).hostname,
        url: serviceUrl,
        parseTimezone: (data) => data?.timezone || null,
      },
    ];
    if (!env.TIMEZONE_SERVICE_URL) {
      this.services.push({
        name: "ipwho.is",
        url: "https://ipwho.is/",
        parseTimezone: (data) => (data?.success === false ? null : data?.timezone?.id || null),
      });
    }
  }

  private startFetch(
    proxyUrl: string | undefined,
    timeoutMs: number,
  ): Promise<TimezoneFetchResult> {
    const cacheKey = proxyUrl || "direct";
    const existing = this.fetchPromises.get(cacheKey);
    if (existing) {
      return existing;
    }

    const fetchPromise = this.fetchTimezoneInternal(proxyUrl, timeoutMs);

    this.fetchPromises.set(cacheKey, fetchPromise);

    fetchPromise.finally(() => {
      this.fetchPromises.delete(cacheKey);
    });

    return fetchPromise;
  }

  public async getTimezone(proxyUrl?: string, fallback?: string): Promise<string> {
    return (await this.resolveTimezone(proxyUrl, fallback)).timezone;
  }

  public async resolveTimezone(
    proxyUrl?: string,
    fallback?: string,
    timeoutMs = proxyUrl ? this.PROXY_FETCH_TIMEOUT : this.FETCH_TIMEOUT,
  ): Promise<TimezoneResolution> {
    const startTime = Date.now();
    try {
      const result = await this.startFetch(proxyUrl, timeoutMs);
      if (result.timezone) {
        const duration = Date.now() - startTime;
        this.logger.info(
          {
            timezone: result.timezone,
            service: result.service,
            duration_ms: duration,
            has_proxy: !!proxyUrl,
          },
          `[TimezoneFetcher] Successfully fetched timezone`,
        );
        return { timezone: result.timezone, fellBack: false };
      }
    } catch (error) {
      const duration = Date.now() - startTime;
      this.logger.warn(
        {
          duration_ms: duration,
          has_proxy: !!proxyUrl,
        },
        `[TimezoneFetcher] Failed to fetch timezone: ${error}`,
      );
    }

    const fallbackTimezone = fallback || Intl.DateTimeFormat().resolvedOptions().timeZone;
    this.logger.info(`[TimezoneFetcher] Using fallback timezone: ${fallbackTimezone}`);
    return { timezone: fallbackTimezone, fellBack: true };
  }

  private async fetchTimezoneInternal(
    proxyUrl: string | undefined,
    timeoutMs: number,
  ): Promise<TimezoneFetchResult> {
    const deadline = Date.now() + timeoutMs;
    const attempts = proxyUrl ? this.PROXY_ATTEMPTS : 1;
    let result: TimezoneFetchResult = { timezone: null };
    for (let attempt = 1; attempt <= attempts && !result.timezone; attempt++) {
      const left = deadline - Date.now();
      if (left <= 0) break;
      const slice = attempt < attempts ? Math.min(left, timeoutMs / attempts) : left;
      result = await this.fetchTimezoneOnce(proxyUrl, slice);
    }
    return result;
  }

  private async fetchTimezoneOnce(
    proxyUrl: string | undefined,
    timeoutMs: number,
  ): Promise<TimezoneFetchResult> {
    const agent = proxyUrl
      ? proxyUrl.startsWith("socks")
        ? new SocksProxyAgent(proxyUrl)
        : new HttpsProxyAgent(proxyUrl)
      : undefined;

    const servicePromises = this.services.map(async (service) => {
      try {
        const response = await axios.get(service.url, {
          httpAgent: agent,
          httpsAgent: agent,
          timeout: timeoutMs,
          signal: AbortSignal.timeout(timeoutMs),
        });

        const timezone = service.parseTimezone(response.data);

        if (timezone) {
          return {
            timezone,
            service: service.name,
          };
        } else {
          throw new Error(`No timezone found in response from ${service.name}`);
        }
      } catch (error: unknown) {
        const errorMessage = error instanceof AxiosError ? error.message : String(error);
        this.logger.warn(`[TimezoneFetcher] ${service.name} failed: ${errorMessage}`);
        throw new Error(`${service.name}: ${errorMessage}`);
      }
    });

    try {
      const result = await Promise.any(servicePromises);
      return result;
    } catch (error: unknown) {
      const errorMessage =
        error instanceof AggregateError
          ? `All services failed: ${error.errors.map((e) => e.message).join(", ")}`
          : error instanceof Error
          ? error.message
          : String(error);

      const context = proxyUrl ? `with proxy` : "with direct connection";
      this.logger.warn(`[TimezoneFetcher] All services failed ${context}: ${errorMessage}`);

      return {
        timezone: null,
        error: errorMessage,
      };
    }
  }
}
