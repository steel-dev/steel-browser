import { describe, expect, it } from "vitest";
import { cleanHtml } from "../cleanHtml.js";

describe("cleanHtml", () => {
  it("returns an empty string for an empty document", async () => {
    await expect(cleanHtml("")).resolves.toBe("");
  });

  it("keeps an element that has text", async () => {
    await expect(cleanHtml('<p style="color: red">hello</p>')).resolves.toBe(
      "<html><body><p>hello</p></body></html>",
    );
  });

  it("keeps empty table cells so later cells stay in their columns", async () => {
    await expect(
      cleanHtml("<table><tr><td>Acme</td><td></td><td>42</td></tr></table>"),
    ).resolves.toBe(
      "<html><body><table><tbody><tr><td>Acme</td><td></td><td>42</td></tr></tbody></table></body></html>",
    );
  });
});
