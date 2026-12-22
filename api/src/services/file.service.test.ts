import { randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { inflateRawSync } from "node:zlib";
import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";

import filesRoutes from "../modules/files/files.routes.js";
import schemas from "../plugins/schemas.js";
import { FileService } from "./file.service.js";

function unzipFiles(buffer: Buffer, includeDirectories = false): Map<string, string> {
  let endOfCentralDirectory = -1;

  for (let offset = buffer.length - 22; offset >= 0; offset -= 1) {
    if (buffer.readUInt32LE(offset) === 0x06054b50) {
      endOfCentralDirectory = offset;
      break;
    }
  }

  if (endOfCentralDirectory === -1) {
    throw new Error("ZIP end of central directory record not found");
  }

  const entryCount = buffer.readUInt16LE(endOfCentralDirectory + 10);
  let centralDirectoryOffset = buffer.readUInt32LE(endOfCentralDirectory + 16);
  const files = new Map<string, string>();

  for (let index = 0; index < entryCount; index += 1) {
    if (buffer.readUInt32LE(centralDirectoryOffset) !== 0x02014b50) {
      throw new Error(`Invalid ZIP central directory entry at ${centralDirectoryOffset}`);
    }

    const compressionMethod = buffer.readUInt16LE(centralDirectoryOffset + 10);
    const compressedSize = buffer.readUInt32LE(centralDirectoryOffset + 20);
    const fileNameLength = buffer.readUInt16LE(centralDirectoryOffset + 28);
    const extraLength = buffer.readUInt16LE(centralDirectoryOffset + 30);
    const commentLength = buffer.readUInt16LE(centralDirectoryOffset + 32);
    const localHeaderOffset = buffer.readUInt32LE(centralDirectoryOffset + 42);
    const fileName = buffer
      .subarray(centralDirectoryOffset + 46, centralDirectoryOffset + 46 + fileNameLength)
      .toString("utf8");

    if (includeDirectories || !fileName.endsWith("/")) {
      const localFileNameLength = buffer.readUInt16LE(localHeaderOffset + 26);
      const localExtraLength = buffer.readUInt16LE(localHeaderOffset + 28);
      const dataStart = localHeaderOffset + 30 + localFileNameLength + localExtraLength;
      const compressed = buffer.subarray(dataStart, dataStart + compressedSize);

      if (compressionMethod !== 0 && compressionMethod !== 8) {
        throw new Error(`Unsupported ZIP compression method ${compressionMethod}`);
      }

      const content = compressionMethod === 0 ? compressed : inflateRawSync(compressed);
      files.set(fileName, content.toString("utf8"));
    }

    centralDirectoryOffset += 46 + fileNameLength + extraLength + commentLength;
  }

  return files;
}

describe("FileService session archives", () => {
  const url = "/sessions/test/files.zip";
  let testDirectory: string;
  let server: ReturnType<typeof Fastify>;

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await server.close();
    await fs.promises.rm(testDirectory, { recursive: true, force: true });
  });

  async function setup() {
    testDirectory = await fs.promises.mkdtemp(path.join(os.tmpdir(), "steel-files-archive-"));
    const service = new FileService({ baseFilesPath: path.join(testDirectory, "files") });
    server = Fastify();
    server.decorate("fileService", service);
    server.decorate("sessionService", { activeSession: { id: "test", status: "live" } } as never);
    server.decorate("steelBrowserConfig", { apiReference: false });
    await server.register(schemas);
    await server.register(filesRoutes);
    await server.ready();
    return { service, root: service.getBaseFilesPath() };
  }

  it("streams a ZIP without staging writes and only serves the live session", async () => {
    const { service, root } = await setup();
    const dir = vi.spyOn(fs.promises, "opendir");
    await service.saveFile({ filePath: "nested/file.txt", stream: Readable.from("content") });
    await fs.promises.mkdir(path.join(root, "empty"));
    await fs.promises.writeFile(path.join(root, ".hidden"), "hidden");
    await fs.promises.symlink("nested/file.txt", path.join(root, "link"));
    await fs.promises.symlink("../outside.txt", path.join(root, "outside"));
    await fs.promises.writeFile(path.join(testDirectory, "outside.txt"), "private");

    const open = vi.spyOn(fs.promises, "open");
    const head = await server.inject({ method: "HEAD", url });
    expect(head.statusCode).toBe(405);
    expect(head.headers.allow).toBe("GET");
    expect((await server.inject("/sessions/wrong/files.zip")).statusCode).toBe(404);
    server.sessionService.activeSession.status = "idle";
    expect((await server.inject(url)).statusCode).toBe(404);
    server.sessionService.activeSession.status = "live";
    expect(dir).not.toHaveBeenCalled();

    const response = await server.inject(url);
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toBe("application/zip");
    expect(response.headers["content-disposition"]).toBe('attachment; filename="files.zip"');
    expect(response.headers["content-length"]).toBeUndefined();
    expect(unzipFiles(response.rawPayload, true)).toEqual(
      new Map([
        ["nested/", ""],
        ["nested/file.txt", "content"],
        ["empty/", ""],
        [".hidden", "hidden"],
        ["link", "nested/file.txt"],
        ["steel-archive-skipped.json", '{"skippedEntries":1}'],
      ]),
    );
    const canonicalRoot = await fs.promises.realpath(root);
    expect(open.mock.calls.map(([file]) => file).sort()).toEqual([
      path.join(canonicalRoot, ".hidden"),
      path.join(canonicalRoot, "nested/file.txt"),
    ]);
    expect(await fs.promises.readdir(testDirectory)).toEqual(["files", "outside.txt"]);
  });

  it("archives a browser download only after its final rename", async () => {
    const { root } = await setup();
    const partial = path.join(root, "report.csv.crdownload");
    const complete = path.join(root, "report.csv");
    await fs.promises.writeFile(partial, "part");
    const pending = await server.inject(url);
    expect(pending.statusCode).toBe(200);
    expect(unzipFiles(pending.rawPayload)).toEqual(new Map());

    await fs.promises.appendFile(partial, " two");
    await fs.promises.rename(partial, complete);
    expect(unzipFiles((await server.inject(url)).rawPayload)).toEqual(
      new Map([["report.csv", "part two"]]),
    );
  });

  it("keeps an explicit .crdownload upload but not a later browser file at the same path", async () => {
    const { service, root } = await setup();
    const filePath = "nested/archive.crdownload";
    await service.saveFile({ filePath, stream: Readable.from("uploaded") });
    expect(unzipFiles((await server.inject(url)).rawPayload).get(filePath)).toBe("uploaded");

    const replacement = path.join(root, "replacement");
    await fs.promises.writeFile(replacement, "partial!");
    await fs.promises.rename(replacement, path.join(root, filePath));
    expect(unzipFiles((await server.inject(url)).rawPayload).has(filePath)).toBe(false);
  });

  it("returns a generic 500 for an early read failure and can retry", async () => {
    const { root } = await setup();
    const file = path.join(root, "input.txt");
    await fs.promises.writeFile(file, "content");
    vi.spyOn(fs.promises, "open").mockRejectedValueOnce(
      Object.assign(new Error(file), { code: "EIO" }),
    );
    const failed = await server.inject(url);
    expect(failed.statusCode).toBe(500);
    expect(failed.json()).toEqual({
      code: "ARCHIVE_FAILED",
      message: "Failed to build file archive",
    });
    expect(unzipFiles((await server.inject(url)).rawPayload)).toEqual(
      new Map([["input.txt", "content"]]),
    );
  });

  it("rejects an over-limit archive before opening any data files", async () => {
    const { root } = await setup();
    const file = path.join(root, "large.bin");
    await fs.promises.writeFile(file, "");
    const stats = await fs.promises.lstat(file);
    stats.size = 20 * 1024 ** 3 + 1;
    vi.spyOn(fs.promises, "lstat").mockResolvedValueOnce(stats);
    const open = vi.spyOn(fs.promises, "open");
    const response = await server.inject(url);
    expect(response.statusCode).toBe(413);
    expect(response.json().code).toBe("ARCHIVE_BYTE_LIMIT");
    expect(open).not.toHaveBeenCalled();
  });

  it("admits three requests, rejects a fourth and reports inactivity before headers", async () => {
    await setup();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { promise: unblock, resolve } = Promise.withResolvers<void>();
    const openDir = fs.promises.opendir;
    const opendir = vi.spyOn(fs.promises, "opendir").mockImplementation(async (...args) => {
      await unblock;
      return openDir(...args);
    });
    const requests = Array.from({ length: 3 }, () =>
      server.inject(url).then((response) => response),
    );
    try {
      for (let attempt = 0; opendir.mock.calls.length < 3 && attempt < 50; attempt++) {
        await new Promise<void>((done) => setImmediate(done));
      }
      expect(opendir).toHaveBeenCalledTimes(3);
      const busy = await server.inject(url);
      expect(busy.statusCode).toBe(503);
      expect(busy.json().code).toBe("ARCHIVE_BUSY");
      expect(busy.headers["retry-after"]).toBe("1");
      await vi.advanceTimersByTimeAsync(15_001);
      const results = await Promise.all(requests);
      for (const result of results) {
        expect(result.statusCode).toBe(503);
        expect(result.json().code).toBe("ARCHIVE_IDLE_TIMEOUT");
      }
    } finally {
      opendir.mockRestore();
      resolve();
      await Promise.allSettled(requests);
    }
  });

  it("closes an active input when the HTTP client disconnects", async () => {
    const { root } = await setup();
    const address = await server.listen({ port: 0, host: "127.0.0.1" });
    const file = path.join(root, "large.bin");
    await fs.promises.writeFile(file, randomBytes(16 * 1024 * 1024));
    const open = fs.promises.open;
    const closed = vi.fn();
    vi.spyOn(fs.promises, "open").mockImplementation(async (...args) => {
      const handle = await open(...args);
      const read = handle.createReadStream.bind(handle);
      vi.spyOn(handle, "createReadStream").mockImplementation((options) => {
        const stream = read(options);
        stream.once("close", closed);
        return stream;
      });
      return handle;
    });

    const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
      http.get(address + url, resolve).once("error", reject);
    });
    expect(response.statusCode).toBe(200);
    response.destroy();
    await vi.waitFor(() => expect(closed).toHaveBeenCalledOnce());
    expect(await fs.promises.stat(file)).toMatchObject({ size: 16 * 1024 * 1024 });
  });

  it("ends the HTTP response as incomplete after a mid-stream read error", async () => {
    const { root } = await setup();
    const address = await server.listen({ port: 0, host: "127.0.0.1" });
    await fs.promises.writeFile(path.join(root, "one.txt"), "one");
    await fs.promises.writeFile(path.join(root, "two.txt"), "two");
    const { promise: responseStarted, resolve } = Promise.withResolvers<void>();
    const open = fs.promises.open;
    vi.spyOn(fs.promises, "open")
      .mockImplementationOnce(open)
      .mockImplementationOnce(async () => {
        await responseStarted;
        throw Object.assign(new Error("disk read failed"), { code: "EIO" });
      });

    const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
      http.get(address + url, resolve).once("error", reject);
    });
    const closed = new Promise<void>((done) => response.once("close", done));
    response.on("error", () => {});
    response.resume();
    resolve();
    await closed;
    expect(response.statusCode).toBe(200);
    expect(response.complete).toBe(false);
  });

  it("bounds a growing file to the size observed on its open handle", async () => {
    const { root } = await setup();
    const file = path.join(root, "growing.txt");
    await fs.promises.writeFile(file, "original");
    const open = fs.promises.open;
    vi.spyOn(fs.promises, "open").mockImplementationOnce(async (...args) => {
      const handle = await open(...args);
      fs.appendFileSync(file, " appended");
      return handle;
    });
    const response = await server.inject(url);
    expect(response.statusCode).toBe(200);
    expect(unzipFiles(response.rawPayload)).toEqual(new Map([["growing.txt", "original"]]));
    expect(await fs.promises.readFile(file, "utf8")).toBe("original appended");
  });

  it("rejects an over-limit entry count before sending response bytes", async () => {
    await setup();
    vi.spyOn(fs.promises, "opendir").mockResolvedValueOnce({
      async *[Symbol.asyncIterator]() {
        for (let index = 0; index <= 50_000; index++) yield { name: "skipped\\name" };
      },
    } as fs.Dir);
    const response = await server.inject(url);
    expect(response.statusCode).toBe(413);
    expect(response.json().code).toBe("ARCHIVE_ENTRY_LIMIT");
  });

  it("releases the archive slot even when error logging throws", async () => {
    const { service, root } = await setup();
    await fs.promises.writeFile(path.join(root, "input.txt"), "content");
    vi.spyOn(fs.promises, "open").mockRejectedValueOnce(new Error("cannot open file"));
    const logger = {
      warn: vi.fn(),
      error: vi.fn(() => {
        throw new Error("log transport failed");
      }),
    };
    const archive = service.streamArchive(logger)!;
    if ("code" in archive) throw new Error("Archive was not admitted");
    await expect(archive.ready).rejects.toThrow("File archive failed");
    await vi.waitFor(() => expect(logger.error).toHaveBeenCalledOnce());
    await service.cleanupFiles();
    expect((await server.inject(url)).statusCode).toBe(200);
  });

  it("counts disappearing files, directories and unsafe names in the ZIP", async () => {
    const { root } = await setup();
    for (const name of [
      "keep.txt",
      "vanished.txt",
      "odd\\name.txt",
      "steel-archive-skipped.json",
    ]) {
      await fs.promises.writeFile(path.join(root, name), "content");
    }
    await fs.promises.mkdir(path.join(root, "vanished-dir"));
    const lstat = fs.promises.lstat;
    vi.spyOn(fs.promises, "lstat").mockImplementation(async (file, ...options) => {
      if (String(file).endsWith("/vanished.txt")) {
        throw Object.assign(new Error(), { code: "ENOENT" });
      }
      return Reflect.apply(lstat, fs.promises, [file, ...options]);
    });
    const opendir = fs.promises.opendir;
    vi.spyOn(fs.promises, "opendir").mockImplementation(async (dir, options) => {
      if (String(dir).endsWith("/vanished-dir")) {
        throw Object.assign(new Error(), { code: "ENOTDIR" });
      }
      return opendir(dir, options);
    });

    const result = await server.inject(url);
    expect(result.statusCode).toBe(200);
    expect(unzipFiles(result.rawPayload)).toEqual(
      new Map([
        ["keep.txt", "content"],
        ["steel-archive-skipped.json", "content"],
        ["steel-archive-skipped-1.json", '{"skippedEntries":3}'],
      ]),
    );
  });

  it("returns 500 when every candidate was skipped", async () => {
    const { root } = await setup();
    await fs.promises.writeFile(path.join(root, "gone.txt"), "content");
    vi.spyOn(fs.promises, "open").mockRejectedValueOnce(
      Object.assign(new Error(), { code: "ENOENT" }),
    );
    expect((await server.inject(url)).statusCode).toBe(500);
  });

  it("reports rate limits separately from busy responses", async () => {
    await setup();
    for (let index = 0; index < 12; index++) {
      expect((await server.inject(url)).statusCode).toBe(200);
    }
    const response = await server.inject(url);
    expect(response.statusCode).toBe(429);
    expect(response.json().code).toBe("ARCHIVE_RATE_LIMIT");
    expect(Number(response.headers["retry-after"])).toBeGreaterThan(0);
  });

  it("counts scan progress across the idle timeout", async () => {
    const { root } = await setup();
    await fs.promises.writeFile(path.join(root, "keep.txt"), "content");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.spyOn(fs.promises, "opendir").mockResolvedValueOnce({
      async *[Symbol.asyncIterator]() {
        for (let index = 0; index < 3; index++) {
          await vi.advanceTimersByTimeAsync(8_000);
          yield { name: "skipped\\name" };
        }
        yield { name: "keep.txt" };
      },
    } as fs.Dir);
    const response = await server.inject(url);
    expect(response.statusCode).toBe(200);
    expect(unzipFiles(response.rawPayload).get("keep.txt")).toBe("content");
  });

  it("returns 500 on failed cleanup and allows cleanup to be retried", async () => {
    const { root } = await setup();
    const file = path.join(root, "input.txt");
    await fs.promises.writeFile(file, "content");
    vi.spyOn(fs.promises, "rm").mockRejectedValueOnce(
      Object.assign(new Error(file), { code: "EACCES" }),
    );
    const request = { method: "DELETE", url: "/sessions/test/files" } as const;
    const failed = await server.inject(request);
    expect(failed.statusCode).toBe(500);
    expect(failed.json()).toEqual({ message: "Failed to clear session files" });
    expect(await fs.promises.readdir(root)).toEqual(["input.txt"]);
    expect((await server.inject(request)).statusCode).toBe(204);
    expect(await fs.promises.readdir(root)).toEqual([]);
  });
});

describe("FileService list and download", () => {
  let testDirectory: string;
  let server: ReturnType<typeof Fastify>;

  afterEach(async () => {
    await server.close();
    await fs.promises.rm(testDirectory, { recursive: true, force: true });
  });

  async function setup() {
    testDirectory = await fs.promises.mkdtemp(path.join(os.tmpdir(), "steel-files-list-"));
    const service = new FileService({ baseFilesPath: path.join(testDirectory, "files") });
    server = Fastify();
    server.decorate("fileService", service);
    server.decorate("sessionService", { activeSession: { id: "test", status: "live" } } as never);
    server.decorate("steelBrowserConfig", { apiReference: false });
    await server.register(schemas);
    await server.register(filesRoutes);
    await server.ready();
    return { service, root: service.getBaseFilesPath() };
  }

  const listed = async () =>
    (await server.inject("/sessions/test/files"))
      .json()
      .data.map((file: { path: string }) => path.basename(file.path));

  it("lists a browser download only after its final rename, and an explicit .crdownload upload", async () => {
    const { service, root } = await setup();
    await service.saveFile({ filePath: "uploaded.crdownload", stream: Readable.from("uploaded") });
    const partial = path.join(root, "report.csv.crdownload");
    await fs.promises.writeFile(partial, "part");
    expect(await listed()).toEqual(["uploaded.crdownload"]);

    await fs.promises.rename(partial, path.join(root, "report.csv"));
    expect((await listed()).sort()).toEqual(["report.csv", "uploaded.crdownload"]);
  });

  it("returns 404 for a file that is gone", async () => {
    await setup();
    expect((await server.inject("/sessions/test/files/missing.csv")).statusCode).toBe(404);
    expect(
      (await server.inject({ method: "HEAD", url: "/sessions/test/files/missing.csv" })).statusCode,
    ).toBe(404);
  });
});
