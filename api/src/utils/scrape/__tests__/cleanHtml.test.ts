import { describe, expect, it } from "vitest";
import { cleanHtml } from "../cleanHtml.js";

describe("cleanHtml", () => {
  it("returns an empty string for an empty document", async () => {
    await expect(cleanHtml("")).resolves.toBe("");
  });

  it("removes inline event handler attributes", async () => {
    await expect(
      cleanHtml('<button onclick="steal()" onmouseover="track()">go</button>'),
    ).resolves.toBe("<html><body><button>go</button></body></html>");
  });

  it("keeps an element that has text", async () => {
    await expect(cleanHtml('<p style="color: red">hello</p>')).resolves.toBe(
      "<html><body><p>hello</p></body></html>",
    );
  });
});
