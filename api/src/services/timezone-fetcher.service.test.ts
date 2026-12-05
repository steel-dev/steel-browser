import { beforeEach, describe, expect, it, vi } from "vitest";

const get = vi.hoisted(() => vi.fn());

vi.mock("axios", () => ({
  default: { get },
  AxiosError: class AxiosError extends Error {},
}));
vi.mock("../env.js", () => ({ env: {} }));

import { TimezoneFetcher } from "./timezone-fetcher.service.js";

const logger = { info: vi.fn(), warn: vi.fn() } as any;
const proxy = "http://user:pass@proxy.example:8000";

const hangUntilAborted = (_url: string, config: { signal: AbortSignal }) =>
  new Promise((_, reject) => {
    config.signal.addEventListener("abort", () => reject(new Error("canceled")));
  });

describe("TimezoneFetcher", () => {
  beforeEach(() => {
    get.mockReset();
  });

  it("reports a looked-up timezone", async () => {
    get.mockResolvedValue({ data: { timezone: "Asia/Tokyo" } });

    const result = await new TimezoneFetcher(logger).resolveTimezone(undefined, "UTC");

    expect(result).toEqual({ timezone: "Asia/Tokyo", fellBack: false });
  });

  it("falls back when the service has no answer", async () => {
    get.mockRejectedValue(new Error("Request failed with status code 407"));

    const result = await new TimezoneFetcher(logger).resolveTimezone(
      "http://proxy.example:8080",
      "UTC",
    );

    expect(result).toEqual({ timezone: "UTC", fellBack: true });
  });

  it("gives up on a request that outlasts the deadline", async () => {
    get.mockImplementation(hangUntilAborted);
    const started = Date.now();

    const result = await new TimezoneFetcher(logger).resolveTimezone(
      "http://proxy.example:8080",
      "UTC",
      50,
    );

    expect(result).toEqual({ timezone: "UTC", fellBack: true });
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(get.mock.calls[0][1]).toMatchObject({ timeout: 25 });
  });

  it("still returns a plain timezone from getTimezone", async () => {
    get.mockRejectedValue(new Error("socket hang up"));

    await expect(new TimezoneFetcher(logger).getTimezone(undefined, "Europe/Berlin")).resolves.toBe(
      "Europe/Berlin",
    );
  });

  it("retries a proxied lookup that timed out instead of falling back", async () => {
    let round = 0;
    get.mockImplementation(async (url: string) => {
      if (url.includes("ipinfo")) round++;
      if (round < 2) throw new Error("timeout of 5000ms exceeded");
      return { data: url.includes("ipinfo") ? { timezone: "America/Chicago" } : {} };
    });
    expect(await new TimezoneFetcher(logger).getTimezone(proxy, "UTC")).toBe("America/Chicago");
  });

  it("leaves a second proxied attempt time after the first one hangs", async () => {
    let round = 0;
    get.mockImplementation(async (url: string, config: { signal: AbortSignal }) => {
      if (url.includes("ipinfo")) round++;
      if (round < 2) return hangUntilAborted(url, config);
      return { data: url.includes("ipinfo") ? { timezone: "America/Chicago" } : {} };
    });

    const result = await new TimezoneFetcher(logger).resolveTimezone(proxy, "UTC", 200);

    expect(result).toEqual({ timezone: "America/Chicago", fellBack: false });
    expect(get.mock.calls[0][1]).toMatchObject({ timeout: 100 });
  });

  it("takes the zone from the second service when the first fails", async () => {
    get.mockImplementation(async (url: string) => {
      if (!url.includes("ipwho.is")) throw new Error("timeout of 5000ms exceeded");
      return { data: { success: true, timezone: { id: "America/Denver" } } };
    });
    expect(await new TimezoneFetcher(logger).getTimezone(proxy, "UTC")).toBe("America/Denver");
  });

  it("falls back after one round on a direct connection", async () => {
    get.mockImplementation(async () => {
      throw new Error("timeout of 2000ms exceeded");
    });
    expect(await new TimezoneFetcher(logger).getTimezone(undefined, "UTC")).toBe("UTC");
    expect(get).toHaveBeenCalledTimes(2);
  });

  it("falls back after every proxied attempt failed", async () => {
    get.mockImplementation(async () => {
      throw new Error("timeout of 5000ms exceeded");
    });
    expect(await new TimezoneFetcher(logger).getTimezone(proxy, "UTC")).toBe("UTC");
    expect(get).toHaveBeenCalledTimes(4);
  });
});
