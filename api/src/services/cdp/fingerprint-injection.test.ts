import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { isFingerprintReinjectionRace, loadFingerprintScript } from "../../scripts/index.js";
import { CDPService } from "./cdp.service.js";

const prototype = CDPService.prototype as unknown as {
  injectFingerprintSafely(this: unknown, page: unknown, data: unknown): Promise<void>;
};

function inject(evaluateError: Error) {
  const state = {
    launchConfig: { runtimeSettingsApplied: true },
    logger: { debug: vi.fn(), error: vi.fn() },
    buildUserAgentOverride: () => ({ isMobile: false, override: { userAgent: "ua" } }),
    withEmulationSession: async () => {},
  };
  const page = {
    setUserAgent: async () => {},
    evaluateOnNewDocument: async () => {},
    evaluate: async () => {
      throw evaluateError;
    },
  };
  const data = { headers: {}, fingerprint: { navigator: { userAgentData: {} } } };
  return prototype.injectFingerprintSafely.call(state, page, data);
}

describe("CDPService fingerprint injection on a reused browser", () => {
  it.each([
    "SyntaxError: Identifier 'FIXED_VENDOR' has already been declared",
    "Execution context was destroyed, most likely because of a navigation.",
  ])("keeps the page when a navigation wins the race: %s", async (message) => {
    await expect(inject(new Error(message))).resolves.toBeUndefined();
  });

  it("still fails on other injection errors", async () => {
    await expect(inject(new Error("Protocol error: boom"))).rejects.toThrow("boom");
  });

  it("recognizes the error from running the real script twice", () => {
    const script = loadFingerprintScript({
      fixedVendor: undefined,
      fixedRenderer: undefined,
      fixedHardwareConcurrency: 8,
      fixedDeviceMemory: 8,
      fixedBrands: [],
    });
    const context = vm.createContext({});
    const run = () => {
      try {
        vm.runInContext(script, context);
      } catch (error) {
        return error;
      }
    };
    run();
    expect(isFingerprintReinjectionRace(run())).toBe(true);
  });
});
