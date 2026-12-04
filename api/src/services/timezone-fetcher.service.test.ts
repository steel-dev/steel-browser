import { beforeEach, describe, expect, it, vi } from "vitest";

const get = vi.hoisted(() => vi.fn());

vi.mock("axios", () => ({
  default: { get },
  AxiosError: class AxiosError extends Error {},
}));
vi.mock("../env.js", () => ({ env: {} }));

import { TimezoneFetcher } from "./timezone-fetcher.service.js";

const logger = { info: vi.fn(), warn: vi.fn() } as any;

// A request that only ends when its abort signal fires, like a proxy that never finishes connecting.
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
    expect(get.mock.calls[0][1]).toMatchObject({ timeout: 50 });
  });

  it("still returns a plain timezone from getTimezone", async () => {
    get.mockRejectedValue(new Error("socket hang up"));

    await expect(new TimezoneFetcher(logger).getTimezone(undefined, "Europe/Berlin")).resolves.toBe(
      "Europe/Berlin",
    );
  });
});
