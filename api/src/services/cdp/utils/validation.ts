import { FastifyBaseLogger } from "fastify";
import { BrowserLauncherOptions } from "../../../types/index.js";
import { ConfigurationError, ConfigurationField } from "../errors/launch-errors.js";

/**
 * Compares two Promise values by resolving them and checking if their serialized
 * representations are equal.
 * @param current - Current value or Promise<value>
 * @param next - Next value or Promise<value>
 * @returns Promise<boolean> - True if serialized values are equal
 */
export async function comparePromiseValues<T>(
  current: T | Promise<T>,
  next: T | Promise<T>,
): Promise<boolean> {
  try {
    const [currentValue, nextValue] = await Promise.all([
      Promise.resolve(current),
      Promise.resolve(next),
    ]);
    return JSON.stringify(currentValue) === JSON.stringify(nextValue);
  } catch (error) {
    // If either promise rejects, consider them not equal
    return false;
  }
}

/**
 * Validates a given launch configuration (not conclusive)
 */
export function validateLaunchConfig(config: BrowserLauncherOptions): void {
  // Validate dimensions
  if (config.dimensions) {
    if (config.dimensions.width <= 0 || config.dimensions.height <= 0) {
      throw new ConfigurationError(
        "Dimensions must be positive numbers",
        ConfigurationField.DIMENSIONS,
        config.dimensions,
      );
    }
    if (config.dimensions.width > 7680 || config.dimensions.height > 4320) {
      throw new ConfigurationError(
        "Dimensions are unreasonably large (max 7680x4320)",
        ConfigurationField.DIMENSIONS,
        config.dimensions,
      );
    }
  }

  // Validates proxy URL format
  if (config.options.proxyUrl) {
    try {
      new URL(config.options.proxyUrl);
    } catch {
      throw new ConfigurationError(
        `Invalid proxy URL format: ${config.options.proxyUrl}`,
        ConfigurationField.PROXY_URL,
        config.options.proxyUrl,
      );
    }
  }
}

/**
 * Validates and resolves the timezone configuration
 * @param logger - Fastify logger instance for warning messages
 * @param timezonePromise - Promise resolving to the timezone string
 * @param timeoutMs - Maximum time to wait for timezone resolution (default: 10000ms)
 * @returns Resolved and validated timezone string
 * @throws ConfigurationError if the timezone is invalid or cannot be resolved
 */
export async function validateTimezone(
  logger: FastifyBaseLogger,
  timezonePromise: Promise<string>,
  timeoutMs: number = 10000,
): Promise<string> {
  try {
    const timeoutPromise = new Promise<never>((_, reject) => {
      setTimeout(() => {
        reject(new Error(`Timezone validation timeout after ${timeoutMs}ms`));
      }, timeoutMs);
    });

    const timezone = await Promise.race([timezonePromise, timeoutPromise]);
    try {
      Intl.DateTimeFormat(undefined, { timeZone: timezone });
      return timezone;
    } catch (timezoneError) {
      throw new ConfigurationError(
        `Invalid timezone resolved: ${timezone}`,
        ConfigurationField.TIMEZONE,
        timezone,
      );
    }
  } catch (error) {
    if (error instanceof ConfigurationError) {
      throw error;
    }
    throw new ConfigurationError(
      `Failed to resolve timezone: ${error}`,
      ConfigurationField.TIMEZONE,
      undefined,
    );
  }
}

/**
 * Checks if two launch configurations are reusable
 * @param current - The current launch configuration
 * @param next - The next launch configuration
 * @returns True if the configurations are reusable, false otherwise
 */

export async function isSimilarConfig(
  current?: BrowserLauncherOptions,
  next?: BrowserLauncherOptions,
): Promise<boolean> {
  if (!current || !next) {
    return false;
  }

  // Start timezone comparison immediately (don't await yet)
  // This allows the Promise to resolve in parallel with our synchronous checks
  const timezoneComparisonPromise = comparePromiseValues(
    current.timezone || Promise.resolve(""),
    next.timezone || Promise.resolve(""),
  );

  const normalizeArgs = (args?: string[]) => (args || []).filter(Boolean).slice().sort();
  const normalizeExt = (ext?: string[]) => (ext || []).slice().sort();

  const currentHeadless = current.options?.headless ?? true;
  const nextHeadless = next.options?.headless ?? true;

  const currentProxy = current.options?.proxyUrl || "";
  const nextProxy = next.options?.proxyUrl || "";

  const currentArgs = normalizeArgs(current.options?.args);
  const nextArgs = normalizeArgs(next.options?.args);

  const currentDisabledFeatures = [...new Set(current.options?.disableFeatures)].sort();
  const nextDisabledFeatures = [...new Set(next.options?.disableFeatures)].sort();

  const currentExt = normalizeExt(current.extensions);
  const nextExt = normalizeExt(next.extensions);

  const currentBlockAds = current.blockAds ?? true;
  const nextBlockAds = next.blockAds ?? true;

  const currentUserAgent = current.userAgent || "";
  const nextUserAgent = next.userAgent || "";

  const currentUserDataDir = current.userDataDir || "";
  const nextUserDataDir = next.userDataDir || "";

  const currentSkipFingerprint = current.skipFingerprintInjection ?? false;
  const nextSkipFingerprint = next.skipFingerprintInjection ?? false;

  const currentWidth = current.dimensions?.width ?? 1920;
  const nextWidth = next.dimensions?.width ?? 1920;

  const currentHeight = current.dimensions?.height ?? 1080;
  const nextHeight = next.dimensions?.height ?? 1080;

  const {
    session: _s1,
    streaming: _w1,
    ...currentExtra
  } = (current.extra ?? {}) as Record<string, unknown>;
  const {
    session: _s2,
    streaming: _w2,
    ...nextExtra
  } = (next.extra ?? {}) as Record<string, unknown>;

  return (
    currentHeadless === nextHeadless &&
    Boolean(current.options?.runtimeExtensions) === Boolean(next.options?.runtimeExtensions) &&
    currentProxy === nextProxy &&
    currentUserAgent === nextUserAgent &&
    currentUserDataDir === nextUserDataDir &&
    currentSkipFingerprint === nextSkipFingerprint &&
    currentWidth === nextWidth &&
    currentHeight === nextHeight &&
    currentBlockAds === nextBlockAds &&
    JSON.stringify(currentArgs) === JSON.stringify(nextArgs) &&
    JSON.stringify(currentDisabledFeatures) === JSON.stringify(nextDisabledFeatures) &&
    JSON.stringify(currentExt) === JSON.stringify(nextExt) &&
    JSON.stringify(currentExtra) === JSON.stringify(nextExtra) &&
    JSON.stringify(current.userPreferences) === JSON.stringify(next.userPreferences) &&
    JSON.stringify(current.deviceConfig) === JSON.stringify(next.deviceConfig) &&
    JSON.stringify((current.caCertificates ?? []).slice().sort()) ===
      JSON.stringify((next.caCertificates ?? []).slice().sort()) &&
    (await timezoneComparisonPromise)
  );
}

/** Names the launch fields that differ, treating unserialisable values as mismatches. */
export function getReuseConfigMismatches(
  current?: BrowserLauncherOptions,
  next?: BrowserLauncherOptions,
): string[] {
  if (!current || !next) {
    return [];
  }

  const normalizeArgs = (args?: string[]) => (args || []).filter(Boolean).slice().sort();
  const normalizeExt = (ext?: string[]) => (ext || []).slice().sort();
  const {
    session: _s1,
    streaming: _w1,
    ...currentExtra
  } = (current.extra ?? {}) as Record<string, unknown>;
  const {
    session: _s2,
    streaming: _w2,
    ...nextExtra
  } = (next.extra ?? {}) as Record<string, unknown>;

  const mismatches: string[] = [];
  const compare = (field: string, differs: () => boolean) => {
    try {
      if (differs()) mismatches.push(field);
    } catch {
      mismatches.push(field);
    }
  };

  compare(
    "headless",
    () => (current.options?.headless ?? true) !== (next.options?.headless ?? true),
  );
  compare(
    "runtimeExtensions",
    () => Boolean(current.options?.runtimeExtensions) !== Boolean(next.options?.runtimeExtensions),
  );
  compare("proxyUrl", () => (current.options?.proxyUrl || "") !== (next.options?.proxyUrl || ""));
  compare("userAgent", () => (current.userAgent || "") !== (next.userAgent || ""));
  compare("userDataDir", () => (current.userDataDir || "") !== (next.userDataDir || ""));
  compare(
    "fingerprint",
    () => (current.skipFingerprintInjection ?? false) !== (next.skipFingerprintInjection ?? false),
  );
  compare(
    "dimensions",
    () =>
      (current.dimensions?.width ?? 1920) !== (next.dimensions?.width ?? 1920) ||
      (current.dimensions?.height ?? 1080) !== (next.dimensions?.height ?? 1080),
  );
  compare("blockAds", () => (current.blockAds ?? true) !== (next.blockAds ?? true));
  compare(
    "args",
    () =>
      JSON.stringify(normalizeArgs(current.options?.args)) !==
      JSON.stringify(normalizeArgs(next.options?.args)),
  );
  compare(
    "disableFeatures",
    () =>
      JSON.stringify([...new Set(current.options?.disableFeatures)].sort()) !==
      JSON.stringify([...new Set(next.options?.disableFeatures)].sort()),
  );
  compare(
    "extensions",
    () =>
      JSON.stringify(normalizeExt(current.extensions)) !==
      JSON.stringify(normalizeExt(next.extensions)),
  );
  compare("extra", () => JSON.stringify(currentExtra) !== JSON.stringify(nextExtra));
  compare(
    "userPreferences",
    () => JSON.stringify(current.userPreferences) !== JSON.stringify(next.userPreferences),
  );
  compare(
    "deviceConfig",
    () => JSON.stringify(current.deviceConfig) !== JSON.stringify(next.deviceConfig),
  );
  compare(
    "caCertificates",
    () =>
      JSON.stringify((current.caCertificates ?? []).slice().sort()) !==
      JSON.stringify((next.caCertificates ?? []).slice().sort()),
  );

  return mismatches;
}
