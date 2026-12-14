import archiver from "archiver";
import type { FastifyBaseLogger } from "fastify";
import { once } from "node:events";
import fs from "node:fs";
import { finished } from "node:stream/promises";
import { tmpdir } from "os";
import path, { resolve } from "path";
import { addAbortSignal, Readable, Transform } from "node:stream";
import { env } from "../env.js";
import { SessionFilesCleanupError } from "./cdp/errors/launch-errors.js";

export function getArchiveErrorCode(error: unknown): string | undefined {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" && /^[A-Z][A-Z0-9_]{0,39}$/.test(code) ? code : undefined;
}

const ARCHIVE_IDLE_TIMEOUT_MS = 15_000;
const ARCHIVE_CONCURRENCY = 3;
const ARCHIVE_REQUESTS_PER_MINUTE = 12;
const ARCHIVE_ENTRY_LIMIT = 50_000;
const ARCHIVE_BYTE_LIMIT = 20 * 1024 ** 3;
const DOWNLOAD_SUFFIX = ".crdownload";

type ArchiveEntry = {
  metadata: archiver.EntryData;
  file?: { path: string; size: number; dev: number; ino: number };
};

type ArchiveScan = {
  entries: ArchiveEntry[];
  count: number;
  bytes: number;
  skipped: number;
};

function canSkipArchiveEntry(error: unknown) {
  const code = getArchiveErrorCode(error);
  return (
    code === "ENOENT" ||
    code === "ENOTDIR" ||
    code === "EACCES" ||
    code === "EPERM" ||
    code === "ELOOP"
  );
}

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
  // A caller may deliberately upload a file with Chromium's temporary suffix.
  // Only exempt that upload, not a future download that reuses its name.
  private completedSuffixUploads = new Map<string, Pick<fs.Stats, "dev" | "ino" | "ctimeMs">>();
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

    this.completedSuffixUploads.delete(safeFilePath);
    try {
      await fs.promises.writeFile(safeFilePath, stream, { signal });
      const stats = await fs.promises.stat(safeFilePath);
      if (safeFilePath.endsWith(DOWNLOAD_SUFFIX)) {
        const { dev, ino, ctimeMs } = stats;
        this.completedSuffixUploads.set(safeFilePath, { dev, ino, ctimeMs });
      }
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
      this.completedSuffixUploads.delete(safeFilePath);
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
    this.completedSuffixUploads.clear();

    try {
      await fs.promises.mkdir(this.baseFilesPath, { recursive: true });
      let failure: unknown;
      for (const file of await fs.promises.readdir(this.baseFilesPath)) {
        try {
          await fs.promises.rm(path.join(this.baseFilesPath, file), {
            recursive: true,
            force: true,
            maxRetries: 2,
            retryDelay: 100,
          });
        } catch (error) {
          failure ??= error;
        }
      }
      if ((await fs.promises.readdir(this.baseFilesPath)).length > 0) {
        throw new SessionFilesCleanupError(failure);
      }
    } catch (error) {
      if (error instanceof SessionFilesCleanupError) throw error;
      throw new SessionFilesCleanupError(error);
    }
  }

  public getBaseFilesPath(): string {
    return this.baseFilesPath;
  }

  public streamArchive(
    logger: Pick<FastifyBaseLogger, "error" | "warn">,
  ):
    | { stream: Transform; ready: Promise<void> }
    | { code: "ARCHIVE_BUSY" | "ARCHIVE_RATE_LIMIT"; status: 503 | 429; retryAfter: number } {
    const now = performance.now();
    this.archiveStarts = this.archiveStarts.filter((start) => now - start < 60_000);
    if (this.filesCleanup || this.activeArchives.size >= ARCHIVE_CONCURRENCY) {
      return { code: "ARCHIVE_BUSY", status: 503, retryAfter: 1 } as const;
    }
    if (this.archiveStarts.length >= ARCHIVE_REQUESTS_PER_MINUTE) {
      return {
        code: "ARCHIVE_RATE_LIMIT",
        status: 429,
        retryAfter: Math.ceil((60_000 - (now - this.archiveStarts[0])) / 1000),
      } as const;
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

    const done = this.writeArchive(
      stream,
      () => timeout.refresh(),
      (skipped) => {
        try {
          logger.warn({ skipped }, "File archive omitted entries");
        } catch {}
      },
    )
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

  private async writeArchive(
    output: Transform,
    progress: () => void,
    reportSkipped: (skipped: number) => void,
  ): Promise<void> {
    const abort = new AbortController();
    const archive = archiver("zip", { zlib: { level: 1 } });
    const delivering = finished(output);
    const writing = finished(archive);
    archive.pipe(output);

    const entries = this.writeArchiveEntries(archive, abort.signal, progress, reportSkipped);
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

  private async writeArchiveEntries(
    archive: archiver.Archiver,
    signal: AbortSignal,
    progress: () => void,
    reportSkipped: (skipped: number) => void,
  ) {
    const scan: ArchiveScan = { entries: [], count: 0, bytes: 0, skipped: 0 };
    const root = await fs.promises.realpath(this.baseFilesPath);
    await this.inspectArchiveDirectory(root, root, scan, signal, progress);

    let written = 0;
    try {
      for (const entry of scan.entries) {
        signal.throwIfAborted();
        if (entry.file) {
          if (!(await this.appendArchiveFile(archive, entry.metadata, entry.file, signal))) {
            scan.skipped++;
            continue;
          }
        } else {
          await this.appendArchiveEntry(archive, entry.metadata, signal);
        }
        written++;
      }

      if (!scan.skipped) return;
      if (!written) throw archiveError("ARCHIVE_ALL_ENTRIES_SKIPPED");

      const names = new Set(
        scan.entries.map(({ metadata }) =>
          metadata.name.replace(/\/$/, "").split("/")[0].toLowerCase(),
        ),
      );
      let name = "steel-archive-skipped.json";
      for (let index = 1; names.has(name); index++) {
        name = `steel-archive-skipped-${index}.json`;
      }
      await this.appendArchiveEntry(
        archive,
        { name },
        signal,
        Buffer.from(JSON.stringify({ skippedEntries: scan.skipped })),
      );
    } finally {
      if (scan.skipped) reportSkipped(scan.skipped);
    }
  }

  private async inspectArchiveDirectory(
    root: string,
    directory: string,
    scan: ArchiveScan,
    signal: AbortSignal,
    progress: () => void,
    metadata?: archiver.EntryData,
  ): Promise<void> {
    signal.throwIfAborted();
    const directoryEntries = await fs.promises.opendir(directory).catch((error: unknown) => {
      if (metadata && canSkipArchiveEntry(error)) return undefined;
      throw error;
    });
    if (!directoryEntries) {
      scan.skipped++;
      return;
    }
    if (metadata) scan.entries.push({ metadata });
    for await (const entry of directoryEntries) {
      signal.throwIfAborted();
      progress();
      if (++scan.count > ARCHIVE_ENTRY_LIMIT) throw archiveError("ARCHIVE_ENTRY_LIMIT");
      if (entry.name.includes("\\")) {
        scan.skipped++;
        continue;
      }

      const filePath = path.join(directory, entry.name);
      const stats = await fs.promises.lstat(filePath).catch((error: unknown) => {
        if (canSkipArchiveEntry(error)) return undefined;
        throw error;
      });
      if (!stats) {
        scan.skipped++;
        continue;
      }
      const name = path.relative(root, filePath);
      const entryMetadata = { name, date: stats.mtime, mode: stats.mode };

      if (stats.isFile()) {
        // A download is not an archive candidate until Chromium renames it.
        if (name.endsWith(DOWNLOAD_SUFFIX)) {
          const upload = this.completedSuffixUploads.get(resolve(this.baseFilesPath, name));
          if (
            !upload ||
            upload.dev !== stats.dev ||
            upload.ino !== stats.ino ||
            upload.ctimeMs !== stats.ctimeMs
          ) {
            continue;
          }
        }
        scan.bytes += stats.size;
        if (scan.bytes > ARCHIVE_BYTE_LIMIT) throw archiveError("ARCHIVE_BYTE_LIMIT");
        const { size, dev, ino } = stats;
        scan.entries.push({ metadata: entryMetadata, file: { path: filePath, size, dev, ino } });
      } else if (stats.isDirectory()) {
        await this.inspectArchiveDirectory(root, filePath, scan, signal, progress, {
          ...entryMetadata,
          name: name + "/",
        });
      } else if (stats.isSymbolicLink()) {
        const target = await fs.promises.realpath(filePath).catch((error: unknown) => {
          if (canSkipArchiveEntry(error)) return undefined;
          throw error;
        });
        if (!target?.startsWith(root + path.sep) || target.includes("\\")) {
          scan.skipped++;
          continue;
        }
        const link = {
          ...entryMetadata,
          type: "symlink",
          linkname: path.relative(directory, target),
        };
        scan.entries.push({ metadata: link });
      } else {
        scan.skipped++;
      }
    }
  }

  private async appendArchiveEntry(
    archive: archiver.Archiver,
    metadata: archiver.EntryData,
    signal: AbortSignal,
    content = Buffer.alloc(0),
  ): Promise<void> {
    signal.throwIfAborted();
    await Promise.all([
      once(archive, "entry", { signal }),
      Promise.resolve().then(() => archive.append(content, metadata)),
    ]);
  }

  private async appendArchiveFile(
    archive: archiver.Archiver,
    metadata: archiver.EntryData,
    entry: NonNullable<ArchiveEntry["file"]>,
    signal: AbortSignal,
  ): Promise<boolean> {
    const file = await fs.promises
      .open(entry.path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
      .catch((error: unknown) => {
        if (canSkipArchiveEntry(error)) return undefined;
        throw error;
      });
    if (!file) return false;
    try {
      const stats = await file.stat();
      signal.throwIfAborted();
      if (!stats.isFile() || stats.dev !== entry.dev || stats.ino !== entry.ino) return false;

      const size = Math.min(stats.size, entry.size);
      const fileMetadata = { ...metadata, date: stats.mtime, mode: stats.mode };
      if (!size) {
        await this.appendArchiveEntry(archive, fileMetadata, signal);
        return true;
      }

      const input = file.createReadStream({ signal, start: 0, end: size - 1 });
      const closed = new Promise<void>((resolve) => input.once("close", resolve));
      try {
        await Promise.all([
          once(archive, "entry", { signal }),
          finished(input),
          Promise.resolve().then(() => archive.append(input, fileMetadata)),
        ]);
        if (input.bytesRead !== size) throw archiveError("ARCHIVE_FILE_CHANGED");
        return true;
      } finally {
        input.destroy();
        await closed;
      }
    } finally {
      await file.close();
    }
  }
}
