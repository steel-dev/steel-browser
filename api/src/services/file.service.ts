import archiver from "archiver";
import type { FastifyBaseLogger } from "fastify";
import { once } from "node:events";
import fs from "node:fs";
import { finished } from "node:stream/promises";
import { tmpdir } from "os";
import path, { resolve } from "path";
import { addAbortSignal, Readable, Transform } from "node:stream";
import { env } from "../env.js";

export function getArchiveErrorCode(error: unknown): string | undefined {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" && /^[A-Z][A-Z0-9_]{0,39}$/.test(code) ? code : undefined;
}

const ARCHIVE_IDLE_TIMEOUT_MS = 15_000;
const ARCHIVE_CONCURRENCY = 3;
const ARCHIVE_REQUESTS_PER_MINUTE = 12;
const ARCHIVE_ENTRY_LIMIT = 50_000;
const ARCHIVE_BYTE_LIMIT = 20 * 1024 ** 3;

type ArchiveEntry = {
  filePath: string;
  metadata: archiver.EntryData;
  stats: fs.Stats;
};

function archiveError(code: string) {
  return Object.assign(new Error("File archive failed"), { code });
}

interface File {
  size: number;
  lastModified: Date;
}

export interface FileServiceOptions {
  baseFilesPath?: string;
}

export class FileService {
  private baseFilesPath: string;
  private static instance: FileService | null = null;
  private activeUploads = new Map<AbortController, Promise<File & { path: string }>>();
  private activeArchives = new Map<Transform, Promise<void>>();
  private archiveStarts: number[] = [];
  private filesCleanup: Promise<void> | undefined;

  public constructor(options: FileServiceOptions = {}) {
    this.baseFilesPath =
      options.baseFilesPath ??
      (env.NODE_ENV === "development" ? path.join(tmpdir(), "files") : "/files");

    fs.mkdirSync(this.baseFilesPath, { recursive: true });
  }

  public static getInstance() {
    if (!FileService.instance) {
      FileService.instance = new FileService();
    }
    return FileService.instance;
  }

  private getSafeFilePath(relativePath: string) {
    const resolvedPath = resolve(this.baseFilesPath, relativePath);
    if (
      !resolvedPath.startsWith(this.baseFilesPath + path.sep) &&
      resolvedPath !== this.baseFilesPath
    ) {
      throw new Error("Invalid path");
    }
    return resolvedPath;
  }

  private async exists(filePath: string): Promise<boolean> {
    try {
      await fs.promises.stat(filePath);

      return true;
    } catch (err: any) {
      if (err.code === "ENOENT") return false;
      throw err;
    }
  }

  public async saveFile({ filePath, stream }: { filePath: string; stream: Readable }) {
    if (this.filesCleanup) {
      stream.destroy();
      throw new Error("File cleanup in progress");
    }

    const abort = new AbortController();
    addAbortSignal(abort.signal, stream);
    void finished(stream).catch(() => {});
    const upload = this.writeFile(filePath, stream, abort.signal);
    this.activeUploads.set(abort, upload);
    try {
      return await upload;
    } finally {
      this.activeUploads.delete(abort);
    }
  }

  private async writeFile(
    filePath: string,
    stream: Readable,
    signal: AbortSignal,
  ): Promise<File & { path: string }> {
    await fs.promises.mkdir(this.baseFilesPath, { recursive: true });

    const safeFilePath = this.getSafeFilePath(filePath);
    const parentDir = path.dirname(safeFilePath);
    await fs.promises.mkdir(parentDir, { recursive: true });

    try {
      await fs.promises.writeFile(safeFilePath, stream, { signal });
      const stats = await fs.promises.stat(safeFilePath);
      const file: File = {
        size: stats.size,
        lastModified: stats.mtime,
      };
      console.log(`File saved: ${safeFilePath}, Size: ${file.size}`);
      return { ...file, path: safeFilePath };
    } catch (error) {
      console.error(`[FileService] Error saving file ${safeFilePath}:`, error);

      try {
        if (await this.exists(safeFilePath)) {
          await fs.promises.unlink(safeFilePath);
        }
      } catch (cleanupErr) {
        console.error(
          `[FileService] Failed to cleanup file ${safeFilePath} after save error:`,
          cleanupErr,
        );
      }
      throw error;
    }
  }

  public async downloadFile({
    filePath,
  }: {
    filePath: string;
  }): Promise<{ stream: Readable } & File> {
    await fs.promises.mkdir(this.baseFilesPath, { recursive: true });
    const safeFilePath = this.getSafeFilePath(filePath);

    try {
      const stats = await fs.promises.stat(safeFilePath);
      if (!stats.isFile()) {
        throw new Error(`Requested path is not a file: ${safeFilePath}`);
      }
      const file: File = {
        size: stats.size,
        lastModified: stats.mtime,
      };
      const stream = fs.createReadStream(safeFilePath);
      return {
        stream,
        ...file,
      };
    } catch (error: any) {
      if (error.code === "ENOENT") {
        throw new Error(`File not found: ${safeFilePath}`);
      }
      console.error(`[FileService] Error accessing file ${safeFilePath} for download:`, error);
      throw new Error(`File not found or inaccessible: ${safeFilePath}`);
    }
  }

  public async getFile({ filePath }: { filePath: string }): Promise<File> {
    await fs.promises.mkdir(this.baseFilesPath, { recursive: true });
    const safeFilePath = this.getSafeFilePath(filePath);

    try {
      const stats = await fs.promises.stat(safeFilePath);
      if (!stats.isFile()) {
        throw new Error(`Requested path is not a file: ${safeFilePath}`);
      }
      const file: File = {
        size: stats.size,
        lastModified: stats.mtime,
      };
      return file;
    } catch (error: any) {
      if (error.code === "ENOENT") {
        throw new Error(`File not found: ${safeFilePath}`);
      }
      console.error(`[FileService] Error accessing file ${safeFilePath} for getFile:`, error);
      throw new Error(`File not found or inaccessible: ${safeFilePath}`);
    }
  }

  public async listFiles(): Promise<Array<{ path: string } & File>> {
    await fs.promises.mkdir(this.baseFilesPath, { recursive: true });

    const allFiles: Array<{ path: string } & File> = [];

    const collectFilesRecursively = async (currentDir: string) => {
      try {
        const entries = await fs.promises.readdir(currentDir, { withFileTypes: true });
        for (const entry of entries) {
          const entryPath = path.join(currentDir, entry.name);
          if (entry.isFile()) {
            try {
              const stats = await fs.promises.stat(entryPath);
              allFiles.push({
                path: entryPath,
                size: stats.size,
                lastModified: stats.mtime,
              });
            } catch (statError) {
              console.error(
                `[FileService] Error getting stats for file ${entryPath} during listFiles:`,
                statError,
              );
            }
          } else if (entry.isDirectory()) {
            await collectFilesRecursively(entryPath);
          }
        }
      } catch (readDirError) {
        console.error(
          `[FileService] Error reading directory ${currentDir} during listFiles:`,
          readDirError,
        );
      }
    };

    try {
      await collectFilesRecursively(this.baseFilesPath);
      allFiles.sort((a, b) => b.lastModified.getTime() - a.lastModified.getTime());
      return allFiles;
    } catch (error) {
      console.error(
        `[FileService] Error listing files recursively from ${this.baseFilesPath}:`,
        error,
      );
      return [];
    }
  }

  public async deleteFile({ filePath }: { filePath: string }): Promise<void> {
    await fs.promises.mkdir(this.baseFilesPath, { recursive: true });
    const safeFilePath = this.getSafeFilePath(filePath);

    if (!(await this.exists(safeFilePath))) {
      console.log(
        `[FileService] File ${safeFilePath} not found on disk during delete operation. Skipping.`,
      );
      return;
    }

    try {
      const stats = await fs.promises.stat(safeFilePath);
      if (!stats.isFile()) {
        console.warn(`[FileService] Path ${safeFilePath} is not a file. Skipping delete.`);
        return;
      }
      await fs.promises.unlink(safeFilePath);
      console.log(`[FileService] File deleted: ${safeFilePath}`);
    } catch (unlinkError) {
      console.error(`Error unlinking file ${safeFilePath}:`, unlinkError);
      throw unlinkError;
    }

    return;
  }

  public cleanupFiles(): Promise<void> {
    this.filesCleanup ??= this.clearFiles().finally(() => {
      this.filesCleanup = undefined;
    });
    return this.filesCleanup;
  }

  private async clearFiles(): Promise<void> {
    for (const stream of this.activeArchives.keys()) stream.destroy();
    for (const upload of this.activeUploads.keys()) upload.abort();
    await Promise.allSettled([...this.activeArchives.values(), ...this.activeUploads.values()]);

    await fs.promises.mkdir(this.baseFilesPath, { recursive: true });
    for (const file of await fs.promises.readdir(this.baseFilesPath)) {
      await fs.promises.rm(path.join(this.baseFilesPath, file), { recursive: true, force: true });
    }
    if ((await fs.promises.readdir(this.baseFilesPath)).length > 0) {
      throw archiveError("FILES_CLEANUP_INCOMPLETE");
    }
  }

  public getBaseFilesPath(): string {
    return this.baseFilesPath;
  }

  public streamArchive(logger: Pick<FastifyBaseLogger, "error">) {
    const now = performance.now();
    this.archiveStarts = this.archiveStarts.filter((start) => now - start < 60_000);
    if (
      this.filesCleanup ||
      this.activeArchives.size >= ARCHIVE_CONCURRENCY ||
      this.archiveStarts.length >= ARCHIVE_REQUESTS_PER_MINUTE
    ) {
      return undefined;
    }
    this.archiveStarts.push(now);

    const stream = new Transform({
      transform(chunk, _encoding, callback) {
        timeout.refresh();
        callback(null, chunk);
      },
    });
    const timeout = setTimeout(() => {
      stream.destroy(archiveError("ARCHIVE_IDLE_TIMEOUT"));
    }, ARCHIVE_IDLE_TIMEOUT_MS);
    timeout.unref();

    const ready = Promise.race([once(stream, "readable"), finished(stream)]).then(() => undefined);
    void ready.catch(() => {});

    const done = this.writeArchive(stream)
      .catch((error: unknown) => {
        const code = getArchiveErrorCode(error) ?? "UNKNOWN";
        if (code === "ERR_STREAM_PREMATURE_CLOSE") return;
        try {
          logger.error({ code }, "File archive stream failed");
        } catch {
          // A broken log transport must not reject the background stream task.
        }
      })
      .finally(() => {
        clearTimeout(timeout);
        this.activeArchives.delete(stream);
      });
    this.activeArchives.set(stream, done);
    return { stream, ready };
  }

  private async writeArchive(output: Transform): Promise<void> {
    const abort = new AbortController();
    const archive = archiver("zip", { zlib: { level: 1 } });
    const delivering = finished(output);
    const writing = finished(archive);
    archive.pipe(output);

    const entries = this.writeArchiveEntries(archive, abort.signal);
    const finalizing = entries.then(() => archive.finalize());

    try {
      await Promise.all([writing, finalizing, delivering]);
    } catch (error) {
      abort.abort();
      try {
        archive.abort();
      } catch {
        // Preserve the original stream failure if archiver abort also fails.
      }
      archive.destroy();
      output.destroy(archiveError(getArchiveErrorCode(error) ?? "ARCHIVE_FAILED"));
      // Archiver may leave finalize() pending after abort. Its rejection is already observed.
      await Promise.allSettled([entries, writing, delivering]);
      throw error;
    }
  }

  private async writeArchiveEntries(archive: archiver.Archiver, signal: AbortSignal) {
    const entries: ArchiveEntry[] = [];
    const budget = { count: 0, bytes: 0 };
    const root = await fs.promises.realpath(this.baseFilesPath);
    await this.inspectArchiveDirectory(root, root, entries, budget, signal);

    for (const entry of entries) {
      signal.throwIfAborted();
      if (entry.stats.isFile()) {
        await this.appendArchiveFile(archive, entry, signal);
      } else {
        await this.appendArchiveEntry(archive, entry.metadata, signal);
      }
    }
  }

  private async inspectArchiveDirectory(
    root: string,
    directory: string,
    entries: ArchiveEntry[],
    budget: { count: number; bytes: number },
    signal: AbortSignal,
  ): Promise<void> {
    signal.throwIfAborted();
    const directoryEntries = await fs.promises.opendir(directory);
    for await (const entry of directoryEntries) {
      signal.throwIfAborted();
      if (++budget.count > ARCHIVE_ENTRY_LIMIT) throw archiveError("ARCHIVE_ENTRY_LIMIT");
      if (entry.name.includes("\\")) continue;

      const filePath = path.join(directory, entry.name);
      const stats = await fs.promises.lstat(filePath);
      const name = path.relative(root, filePath);
      const metadata = { name, stats };

      if (stats.isFile()) {
        budget.bytes += stats.size;
        if (budget.bytes > ARCHIVE_BYTE_LIMIT) throw archiveError("ARCHIVE_BYTE_LIMIT");
        entries.push({ filePath, metadata, stats });
      } else if (stats.isDirectory()) {
        entries.push({ filePath, metadata: { ...metadata, name: name + "/" }, stats });
        await this.inspectArchiveDirectory(root, filePath, entries, budget, signal);
      } else if (stats.isSymbolicLink()) {
        const target = await fs.promises.realpath(filePath).catch((error: unknown) => {
          const code = getArchiveErrorCode(error);
          if (code === "ENOENT" || code === "ELOOP") return undefined;
          throw error;
        });
        if (!target?.startsWith(root + path.sep) || target.includes("\\")) continue;
        const link = {
          ...metadata,
          type: "symlink",
          linkname: path.relative(directory, target),
        };
        entries.push({ filePath, metadata: link, stats });
      }
    }
  }

  private async appendArchiveEntry(
    archive: archiver.Archiver,
    metadata: archiver.EntryData,
    signal: AbortSignal,
  ): Promise<void> {
    signal.throwIfAborted();
    await Promise.all([
      once(archive, "entry", { signal }),
      Promise.resolve().then(() => archive.append(Buffer.alloc(0), metadata)),
    ]);
  }

  private async appendArchiveFile(
    archive: archiver.Archiver,
    entry: ArchiveEntry,
    signal: AbortSignal,
  ): Promise<void> {
    const file = await fs.promises.open(
      entry.filePath,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
    );
    try {
      const stats = await file.stat();
      signal.throwIfAborted();
      if (
        !stats.isFile() ||
        stats.dev !== entry.stats.dev ||
        stats.ino !== entry.stats.ino ||
        stats.size > entry.stats.size
      ) {
        throw archiveError("ARCHIVE_FILE_CHANGED");
      }
      const metadata = { ...entry.metadata, stats };
      if (stats.size === 0) {
        await this.appendArchiveEntry(archive, metadata, signal);
        return;
      }

      const input = file.createReadStream({ signal, start: 0, end: stats.size - 1 });
      const closed = new Promise<void>((resolve) => input.once("close", resolve));
      try {
        await Promise.all([
          once(archive, "entry", { signal }),
          finished(input),
          Promise.resolve().then(() => archive.append(input, metadata)),
        ]);
        if (input.bytesRead !== stats.size) throw archiveError("ARCHIVE_FILE_CHANGED");
      } finally {
        input.destroy();
        await closed;
      }
    } finally {
      await file.close();
    }
  }
}
