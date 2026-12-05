import { describe, expect, it } from "vitest";
import { categorizeError, FingerprintError, LaunchTimeoutError } from "./launch-errors.js";

class RequestError extends Error {}

describe("categorizeError", () => {
  it("keeps the error it categorized as the cause", () => {
    const original = new RequestError("no fingerprint desktop:999999");
    const categorized = categorizeError(original, "browser launch");
    expect(categorized).toBeInstanceOf(FingerprintError);
    expect(categorized.cause).toBe(original);
  });

  it("keeps the cause for a category built without one", () => {
    const original = new Error("navigation timed out");
    const categorized = categorizeError(original);
    expect(categorized).toBeInstanceOf(LaunchTimeoutError);
    expect(categorized.cause).toBe(original);
  });
});
