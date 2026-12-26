import * as mupdf from "mupdf";
import { describe, expect, it } from "vitest";
import { buildHtmlLikeMetadataFromPdf, convertPdfWithMupdf } from "../pdfToHtml.js";

function pdfWithDates(creationDate: string, modDate: string): Buffer {
  const doc = new mupdf.PDFDocument();
  try {
    doc.insertPage(-1, doc.addPage([0, 0, 200, 200], 0, {}, ""));
    doc.setMetaData("info:CreationDate", creationDate);
    doc.setMetaData("info:ModDate", modDate);
    return Buffer.from(doc.saveToBuffer().asUint8Array());
  } finally {
    doc.destroy();
  }
}

function pdfDates(creationDate: string, modDate = creationDate) {
  const { meta } = convertPdfWithMupdf(pdfWithDates(creationDate, modDate));
  const { publishedTime, modifiedTime } = buildHtmlLikeMetadataFromPdf(meta, {});
  return { publishedTime, modifiedTime };
}

describe("buildHtmlLikeMetadataFromPdf dates", () => {
  it.each([
    ["D:20230512143022Z", "2023-05-12T14:30:22.000Z"],
    ["D:20230512143022+02'00'", "2023-05-12T12:30:22.000Z"],
    ["D:20230512143022-08'00", "2023-05-12T22:30:22.000Z"],
    ["D:20230512", "2023-05-12T00:00:00.000Z"],
  ])("parses %s", (date, expected) => {
    expect(pdfDates(date)).toEqual({ publishedTime: expected, modifiedTime: expected });
  });

  it("parses a UTC date with a zero offset after the Z", () => {
    // macOS (Quartz) writes dates like this.
    expect(pdfDates("D:20230512143022Z00'00'", "D:20240102030405Z00'00'")).toEqual({
      publishedTime: "2023-05-12T14:30:22.000Z",
      modifiedTime: "2024-01-02T03:04:05.000Z",
    });
  });

  it("parses an offset without minutes", () => {
    expect(pdfDates("D:20230512143022+05'", "D:20230512143022-03")).toEqual({
      publishedTime: "2023-05-12T09:30:22.000Z",
      modifiedTime: "2023-05-12T17:30:22.000Z",
    });
  });

  it("returns null for a date it cannot read", () => {
    expect(pdfDates("yesterday")).toEqual({ publishedTime: null, modifiedTime: null });
  });
});
