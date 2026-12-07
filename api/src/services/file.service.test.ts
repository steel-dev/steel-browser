import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { inflateRawSync } from "node:zlib";
import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";

import { FilesController } from "../modules/files/files.controller.js";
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
  let testDirectory: string | undefined;

  afterEach(async () => {
    vi.restoreAllMocks();
    if (testDirectory) await fs.promises.rm(testDirectory, { recursive: true, force: true });
  });

  async function createFileService() {
    testDirectory = await fs.promises.mkdtemp(path.join(os.tmpdir(), "steel-files-archive-"));
    return new FileService({ baseFilesPath: path.join(testDirectory, "files") });
  }

  it("streams current entries through the archive route without staging a ZIP", async () => {
    const service = await createFileService();
    const root = service.getBaseFilesPath();
    const createWriteStream = vi.spyOn(fs, "createWriteStream");
    const createReadStream = vi.spyOn(fs.promises, "open");
    const dir = vi.spyOn(fs.promises, "opendir");
    await service.saveFile({ filePath: "nested/file.txt", stream: Readable.from("content") });
    await fs.promises.mkdir(path.join(root, "empty"));
    await fs.promises.writeFile(path.join(root, ".hidden"), "hidden");
    await fs.promises.symlink("nested/file.txt", path.join(root, "link"));
    createWriteStream.mockClear();
    expect(dir).not.toHaveBeenCalled();

    const server = Fastify();
    const controller = new FilesController(service);
    server.get<{ Params: { sessionId: string } }>(
      "/sessions/:sessionId/files.zip",
      (request, reply) => controller.handleDownloadArchive(request, reply),
    );

    try {
      const url = "/sessions/test/files.zip";
      const head = await server.inject({ method: "HEAD", url });
      expect(head.statusCode).toBe(200);
      expect(dir).not.toHaveBeenCalled();
      const response = await server.inject(url);
      expect(response.statusCode).toBe(200);
      expect(response.headers["content-type"]).toBe("application/zip");
      expect(response.headers["content-disposition"]).toBe('attachment; filename="files.zip"');
      expect(unzipFiles(response.rawPayload, true)).toEqual(
        new Map([
          ["nested/", ""],
          ["nested/file.txt", "content"],
          ["empty/", ""],
          [".hidden", "hidden"],
          ["link", "nested/file.txt"],
        ]),
      );
      expect(createWriteStream).not.toHaveBeenCalled();
      expect(createReadStream).toHaveBeenCalledTimes(2);
    } finally {
      await server.close();
    }
  });

  it("cancels a backpressured archive on disconnect or cleanup and releases the slot", async () => {
    const service = await createFileService();
    const file = path.join(service.getBaseFilesPath(), "large.bin");
    await fs.promises.writeFile(file, randomBytes(4 * 1024 * 1024));
    const original = fs.promises.open;
    let inputClosed: Promise<unknown> | undefined;
    vi.spyOn(fs.promises, "open").mockImplementation(async (...args) => {
      const handle = await original(...args);
      const createReadStream = handle.createReadStream.bind(handle);
      vi.spyOn(handle, "createReadStream").mockImplementation((options) => {
        const input = createReadStream(options);
        inputClosed = new Promise<void>((resolve) => input.once("close", resolve));
        return input;
      });
      return handle;
    });

    const onError = vi.fn();
    const first = service.streamArchive(onError)!;
    await vi.waitFor(() => expect(inputClosed).toBeDefined());
    expect(service.streamArchive(onError)).toBeUndefined();
    first.destroy();
    await inputClosed;
    expect(await fs.promises.stat(file)).toMatchObject({ size: 4 * 1024 * 1024 });
    expect(onError).not.toHaveBeenCalled();

    let second: ReturnType<FileService["streamArchive"]>;
    await vi.waitFor(() => {
      second = service.streamArchive(onError);
      expect(second).toBeDefined();
    });
    await service.cleanupFiles();
    expect(second?.destroyed).toBe(true);
    expect(unzipFiles(await buffer(service.streamArchive(onError)!))).toEqual(new Map());
  });

  it("reports an input failure by code, hides its path and lets a later request retry", async () => {
    const service = await createFileService();
    const file = path.join(service.getBaseFilesPath(), "input.txt");
    await fs.promises.writeFile(file, "content");
    const failure = Object.assign(new Error(file), { code: "EIO" });
    const open = vi.spyOn(fs.promises, "open").mockRejectedValueOnce(failure);
    const onError = vi.fn();
    await expect(buffer(service.streamArchive(onError)!)).rejects.toThrow(/^File archive failed$/);
    await vi.waitFor(() => expect(onError).toHaveBeenCalledWith("EIO"));
    open.mockRestore();
    expect(unzipFiles(await buffer(service.streamArchive(onError)!))).toEqual(
      new Map([["input.txt", "content"]]),
    );
  });
});
