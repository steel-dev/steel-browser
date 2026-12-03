import { describe, it, expect } from "vitest";
import { getReuseConfigMismatches, isSimilarConfig } from "./validation.js";
import type { BrowserLauncherOptions, BrowserServerOptions } from "../../../types/browser.js";

// Minimal valid config — only required field is `options`
const base: BrowserLauncherOptions = { options: {} };

const withCerts = (certs: string[]): BrowserLauncherOptions => ({
  ...base,
  caCertificates: certs,
});

describe("getReuseConfigMismatches", () => {
  it("reports no mismatches for identical configurations", () => {
    expect(getReuseConfigMismatches(base, { ...base })).toEqual([]);
  });

  it("does not resolve or report the timezone", () => {
    const current: BrowserLauncherOptions = {
      options: {},
      timezone: Promise.resolve("UTC"),
    };
    const next: BrowserLauncherOptions = {
      options: {},
      timezone: Promise.resolve("Asia/Tokyo"),
    };
    expect(getReuseConfigMismatches(current, next)).toEqual([]);
  });

  it("names a proxy-only mismatch", () => {
    const current: BrowserLauncherOptions = { options: { proxyUrl: "http://proxy-a:3128" } };
    const next: BrowserLauncherOptions = { options: { proxyUrl: "http://proxy-b:3128" } };
    expect(getReuseConfigMismatches(current, next)).toEqual(["proxyUrl"]);
  });

  it("treats unserialisable values as mismatches instead of throwing", () => {
    const current: BrowserLauncherOptions = { options: {} };
    const next: BrowserLauncherOptions = { options: {}, extra: { counter: 1n } };
    expect(getReuseConfigMismatches(current, next)).toEqual(["extra"]);
  });

  it("reports every synchronous mismatched field", () => {
    const current: BrowserLauncherOptions = {
      options: { proxyUrl: "http://proxy-a:3128" },
      userAgent: "current-agent",
      dimensions: { width: 1280, height: 720 },
    };
    const next: BrowserLauncherOptions = {
      options: { proxyUrl: "http://proxy-b:3128" },
      userAgent: "next-agent",
      dimensions: { width: 1920, height: 1080 },
    };
    expect(getReuseConfigMismatches(current, next)).toEqual([
      "proxyUrl",
      "userAgent",
      "dimensions",
    ]);
  });
});

describe("comparator field coverage", () => {
  type FieldSpec =
    | { kind: "compared"; next: BrowserLauncherOptions; mismatches: string[] }
    | { kind: "ignored"; next: BrowserLauncherOptions }
    | { kind: "outcome-only"; next: BrowserLauncherOptions };

  // Compile-time exhaustive: a new field on either type fails to satisfy these
  // records until it is classified.
  const launcherFields = {
    options: { kind: "nested" as const },
    req: { kind: "ignored" as const, next: { ...base, req: {} as Request } },
    stealth: { kind: "ignored" as const, next: { ...base, stealth: true } },
    sessionContext: {
      kind: "ignored" as const,
      next: { ...base, sessionContext: { cookies: [] } },
    },
    userAgent: {
      kind: "compared" as const,
      next: { ...base, userAgent: "agent-b" },
      mismatches: ["userAgent"],
    },
    extensions: {
      kind: "compared" as const,
      next: { ...base, extensions: ["/extensions/b"] },
      mismatches: ["extensions"],
    },
    logSinkUrl: { kind: "ignored" as const, next: { ...base, logSinkUrl: "http://sink" } },
    blockAds: {
      kind: "compared" as const,
      next: { ...base, blockAds: false },
      mismatches: ["blockAds"],
    },
    fingerprint: {
      kind: "ignored" as const,
      next: { ...base, fingerprint: {} as BrowserLauncherOptions["fingerprint"] },
    },
    optimizeBandwidth: { kind: "ignored" as const, next: { ...base, optimizeBandwidth: true } },
    customHeaders: {
      kind: "ignored" as const,
      next: { ...base, customHeaders: { "X-A": "1" } },
    },
    // timezone is compared by the launch outcome against the resolved value,
    // so it is absent from the mismatch list by design.
    timezone: {
      kind: "outcome-only" as const,
      next: { ...base, timezone: Promise.resolve("Asia/Tokyo") },
    },
    dimensions: {
      kind: "compared" as const,
      next: { ...base, dimensions: { width: 1280, height: 720 } },
      mismatches: ["dimensions"],
    },
    userDataDir: {
      kind: "compared" as const,
      next: { ...base, userDataDir: "/data/b" },
      mismatches: ["userDataDir"],
    },
    userPreferences: {
      kind: "compared" as const,
      next: { ...base, userPreferences: { a: 1 } },
      mismatches: ["userPreferences"],
    },
    extra: { kind: "compared" as const, next: { ...base, extra: { a: 1 } }, mismatches: ["extra"] },
    credentials: { kind: "ignored" as const, next: { ...base, credentials: {} } },
    skipFingerprintInjection: {
      kind: "compared" as const,
      next: { ...base, skipFingerprintInjection: true },
      mismatches: ["fingerprint"],
    },
    deviceConfig: {
      kind: "compared" as const,
      next: { ...base, deviceConfig: { device: "mobile" } },
      mismatches: ["deviceConfig"],
    },
    fullscreen: { kind: "ignored" as const, next: { ...base, fullscreen: true } },
    dangerouslyLogRequestDetails: {
      kind: "ignored" as const,
      next: { ...base, dangerouslyLogRequestDetails: true },
    },
    captureWorkerNetwork: {
      kind: "ignored" as const,
      next: { ...base, captureWorkerNetwork: true },
    },
    caCertificates: {
      kind: "compared" as const,
      next: { ...base, caCertificates: ["cert-b"] },
      mismatches: ["caCertificates"],
    },
    runtimeSettingsApplied: {
      kind: "ignored" as const,
      next: { ...base, runtimeSettingsApplied: true },
    },
  } satisfies Record<keyof BrowserLauncherOptions, FieldSpec | { kind: "nested" }>;

  const optionFields = {
    args: { kind: "compared" as const, next: { options: { args: ["--a"] } }, mismatches: ["args"] },
    disableFeatures: {
      kind: "compared" as const,
      next: { options: { disableFeatures: ["A"] } },
      mismatches: ["disableFeatures"],
    },
    runtimeExtensions: {
      kind: "compared" as const,
      next: { options: { runtimeExtensions: true } },
      mismatches: ["runtimeExtensions"],
    },
    chromiumSandbox: { kind: "ignored" as const, next: { options: { chromiumSandbox: true } } },
    devtools: { kind: "ignored" as const, next: { options: { devtools: true } } },
    downloadsPath: { kind: "ignored" as const, next: { options: { downloadsPath: "/tmp/x" } } },
    headless: {
      kind: "compared" as const,
      next: { options: { headless: false } },
      mismatches: ["headless"],
    },
    ignoreDefaultArgs: {
      kind: "ignored" as const,
      next: { options: { ignoreDefaultArgs: true } },
    },
    proxyUrl: {
      kind: "compared" as const,
      next: { options: { proxyUrl: "http://proxy:3128" } },
      mismatches: ["proxyUrl"],
    },
    timeout: { kind: "ignored" as const, next: { options: { timeout: 1 } } },
    tracesDir: { kind: "ignored" as const, next: { options: { tracesDir: "/tmp/traces" } } },
  } satisfies Record<keyof BrowserServerOptions, FieldSpec>;

  async function assertField(spec: FieldSpec) {
    if (spec.kind === "compared") {
      expect(getReuseConfigMismatches(base, spec.next)).toEqual(spec.mismatches);
      expect(await isSimilarConfig(base, spec.next)).toBe(false);
    } else if (spec.kind === "outcome-only") {
      expect(getReuseConfigMismatches(base, spec.next)).toEqual([]);
      expect(await isSimilarConfig(base, spec.next)).toBe(false);
    } else {
      expect(getReuseConfigMismatches(base, spec.next)).toEqual([]);
      expect(await isSimilarConfig(base, spec.next)).toBe(true);
    }
    expect(getReuseConfigMismatches(base, { ...base })).toEqual([]);
    expect(await isSimilarConfig(base, { ...base })).toBe(true);
  }

  it.each(Object.entries(launcherFields).filter(([, spec]) => spec.kind !== "nested"))(
    "both comparators agree on a %s change",
    async (_field, spec) => {
      await assertField(spec as FieldSpec);
    },
  );

  it.each(Object.entries(optionFields))(
    "both comparators agree on an options.%s change",
    async (_field, spec) => {
      await assertField(spec);
    },
  );
});

describe("isSimilarConfig", () => {
  it("names a timezone mismatch through the boolean result", async () => {
    const current: BrowserLauncherOptions = {
      options: {},
      timezone: Promise.resolve("UTC"),
    };
    const next: BrowserLauncherOptions = {
      options: {},
      timezone: Promise.resolve("Asia/Tokyo"),
    };
    expect(await isSimilarConfig(current, next)).toBe(false);
  });

  it("short-circuits before an unserialisable field when an earlier field differs", async () => {
    const current: BrowserLauncherOptions = { options: { proxyUrl: "http://proxy-a:3128" } };
    const next: BrowserLauncherOptions = {
      options: { proxyUrl: "http://proxy-b:3128" },
      extra: { counter: 1n },
    };
    expect(await isSimilarConfig(current, next)).toBe(false);
  });

  describe("missing configs", () => {
    it("returns false when both configs are undefined", async () => {
      expect(await isSimilarConfig(undefined, undefined)).toBe(false);
    });

    it("returns false when current is undefined", async () => {
      expect(await isSimilarConfig(undefined, base)).toBe(false);
    });

    it("returns false when next is undefined", async () => {
      expect(await isSimilarConfig(base, undefined)).toBe(false);
    });
  });

  describe("caCertificates", () => {
    const certA = "-----BEGIN CERTIFICATE-----\nMIIBcert-a\n-----END CERTIFICATE-----";
    const certB = "-----BEGIN CERTIFICATE-----\nMIIBcert-b\n-----END CERTIFICATE-----";

    it("treats both undefined as similar", async () => {
      expect(await isSimilarConfig(base, base)).toBe(true);
    });

    it("treats both empty arrays as similar", async () => {
      expect(await isSimilarConfig(withCerts([]), withCerts([]))).toBe(true);
    });

    it("treats undefined and empty array as similar", async () => {
      expect(await isSimilarConfig(base, withCerts([]))).toBe(true);
      expect(await isSimilarConfig(withCerts([]), base)).toBe(true);
    });

    it("treats identical cert arrays as similar", async () => {
      expect(await isSimilarConfig(withCerts([certA]), withCerts([certA]))).toBe(true);
    });

    it("treats same certs in different order as similar", async () => {
      expect(await isSimilarConfig(withCerts([certA, certB]), withCerts([certB, certA]))).toBe(
        true,
      );
    });

    it("treats different certs as not similar", async () => {
      expect(await isSimilarConfig(withCerts([certA]), withCerts([certB]))).toBe(false);
    });

    it("treats a cert being added as not similar", async () => {
      expect(await isSimilarConfig(base, withCerts([certA]))).toBe(false);
      expect(await isSimilarConfig(withCerts([certA]), base)).toBe(false);
    });

    it("treats a cert being removed as not similar", async () => {
      expect(await isSimilarConfig(withCerts([certA, certB]), withCerts([certA]))).toBe(false);
    });

    it("treats a subset of certs as not similar", async () => {
      expect(await isSimilarConfig(withCerts([certA]), withCerts([certA, certB]))).toBe(false);
    });
  });

  it.each([{ runtimeExtensions: true }, { disableFeatures: ["Translate"] }])(
    "returns false when startup flags change to %j",
    async (options) => {
      expect(await isSimilarConfig(base, { ...base, options })).toBe(false);
    },
  );

  describe("existing fields are unaffected", () => {
    it("headless mismatch is not similar", async () => {
      const headless: BrowserLauncherOptions = { options: { headless: true } };
      const headful: BrowserLauncherOptions = { options: { headless: false } };
      expect(await isSimilarConfig(headless, headful)).toBe(false);
    });

    it("proxy mismatch is not similar", async () => {
      const a: BrowserLauncherOptions = { options: { proxyUrl: "http://proxy-a:3128" } };
      const b: BrowserLauncherOptions = { options: { proxyUrl: "http://proxy-b:3128" } };
      expect(await isSimilarConfig(a, b)).toBe(false);
    });

    it("userAgent mismatch is not similar", async () => {
      const a: BrowserLauncherOptions = { ...base, userAgent: "Mozilla/5.0 (agent-a)" };
      const b: BrowserLauncherOptions = { ...base, userAgent: "Mozilla/5.0 (agent-b)" };
      expect(await isSimilarConfig(a, b)).toBe(false);
    });

    it("matching full config with caCertificates is similar", async () => {
      const certA = "-----BEGIN CERTIFICATE-----\nMIIBcert-a\n-----END CERTIFICATE-----";
      const config: BrowserLauncherOptions = {
        options: { headless: true, proxyUrl: "http://proxy:3128" },
        userAgent: "Mozilla/5.0",
        blockAds: true,
        caCertificates: [certA],
      };
      expect(await isSimilarConfig(config, { ...config })).toBe(true);
    });
  });
});
