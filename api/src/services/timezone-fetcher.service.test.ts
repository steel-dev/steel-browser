import type { FastifyBaseLogger } from "fastify";
import axios from "axios";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TimezoneFetcher } from "./timezone-fetcher.service.js";

vi.mock("../env.js", () => ({ env: {} }));

vi.mock("axios", async (importOriginal) => {
  const actual = await importOriginal<typeof import("axios")>();
  return { ...actual, default: { get: vi.fn() } };
});

const logger = { info: vi.fn(), warn: vi.fn() } as unknown as FastifyBaseLogger;
const proxyUrl = "http://127.0.0.1:9000";

beforeEach(() => {
  vi.mocked(axios.get).mockReset();
});

describe("TimezoneFetcher proxy lookups", () => {
  it("shares an in-flight lookup for the same proxy URL by default", async () => {
    let resolveFirst: (value: unknown) => void = () => {};
    vi.mocked(axios.get).mockReturnValueOnce(
      new Promise((resolve) => {
        resolveFirst = resolve;
      }) as never,
    );
    const fetcher = new TimezoneFetcher(logger);

    const first = fetcher.getTimezone(proxyUrl, "UTC");
    const second = fetcher.getTimezone(proxyUrl, "UTC");

    expect(axios.get).toHaveBeenCalledTimes(1);

    resolveFirst({ data: { timezone: "Europe/Berlin" } });
    await expect(first).resolves.toBe("Europe/Berlin");
    await expect(second).resolves.toBe("Europe/Berlin");
  });

  it("doesn't share an in-flight lookup when a fresh lookup is requested", async () => {
    let resolveStale: (value: unknown) => void = () => {};
    vi.mocked(axios.get)
      .mockReturnValueOnce(
        new Promise((resolve) => {
          resolveStale = resolve;
        }) as never,
      )
      .mockResolvedValueOnce({ data: { timezone: "Europe/Berlin" } } as never);
    const fetcher = new TimezoneFetcher(logger);

    const stale = fetcher.getTimezone(proxyUrl, "UTC", { fresh: true });
    const current = fetcher.getTimezone(proxyUrl, "UTC", { fresh: true });

    await expect(current).resolves.toBe("Europe/Berlin");

    resolveStale({ data: { timezone: "America/New_York" } });
    await expect(stale).resolves.toBe("America/New_York");
    expect(axios.get).toHaveBeenCalledTimes(2);
  });

  it("doesn't cache a lookup once it settles", async () => {
    vi.mocked(axios.get).mockResolvedValue({ data: { timezone: "Europe/Berlin" } } as never);
    const fetcher = new TimezoneFetcher(logger);

    await expect(fetcher.getTimezone(proxyUrl, "UTC")).resolves.toBe("Europe/Berlin");
    await expect(fetcher.getTimezone(proxyUrl, "UTC")).resolves.toBe("Europe/Berlin");

    expect(axios.get).toHaveBeenCalledTimes(2);
  });

  it("reports a failed lookup instead of applying the fallback", async () => {
    vi.mocked(axios.get).mockRejectedValue(new Error("Request failed with status code 429"));
    const fetcher = new TimezoneFetcher(logger);

    const result = await fetcher.getTimezoneResult(proxyUrl, { fresh: true });

    expect(result.timezone).toBeNull();
    expect(result.error).toContain("429");
  });
});
