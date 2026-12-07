import archiver from "archiver";
import { once } from "node:events";
import fs from "node:fs";
import { finished, pipeline } from "node:stream/promises";
import { tmpdir } from "os";
import path, { resolve } from "path";
import { PassThrough, Readable } from "node:stream";
import { env } from "../env.js";

function getArchiveErrorCode(error: unknown): string | undefined {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" && /^[A-Z][A-Z0-9_]{0,39}$/.test(code) ? code : undefined;
}

const ARCHIVE_TIMEOUT_MS = 5 * 60_000;
const ARCHIVE_ENTRY_LIMIT = 50_000;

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
  private activeArchive: { output: PassThrough; done: Promise<void> } | undefined;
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

  public async saveFile({
    filePath,
    stream,
  }: {
    filePath: string;
    stream: Readable;
  }): Promise<File & { path: string }> {
    await fs.promises.mkdir(this.baseFilesPath, { recursive: true });

    const safeFilePath = this.getSafeFilePath(filePath);
    const parentDir = path.dirname(safeFilePath);
    await fs.promises.mkdir(parentDir, { recursive: true });

    try {
      await fs.promises.writeFile(safeFilePath, stream);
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
    const activeArchive = this.activeArchive;
    if (activeArchive) {
      activeArchive.output.destroy();
      await activeArchive.done;
    }

    try {
      const files = await fs.promises.readdir(this.baseFilesPath);
      for (const file of files) {
        await fs.promises.rm(path.join(this.baseFilesPath, file), {
          recursive: true,
          force: true,
        });
      }
      console.log(
        `[FileService cleanupFiles] Cleared contents of directory: ${this.baseFilesPath}`,
      );
    } catch (err: any) {
      if (err.code !== "ENOENT") {
        console.error(
          `[FileService cleanupFiles] Error cleaning directory ${this.baseFilesPath}:`,
          err,
        );
      }
    }
  }

  public getBaseFilesPath(): string {
    return this.baseFilesPath;
  }

  public streamArchive(onError: (code: string) => void): Readable | undefined {
    if (this.activeArchive || this.filesCleanup) return undefined;

    const archive = archiver("zip");
    const output = new PassThrough();
    const timeout = setTimeout(() => {
      output.destroy(
        Object.assign(new Error("File archive timed out"), { code: "ARCHIVE_TIMEOUT" }),
      );
    }, ARCHIVE_TIMEOUT_MS);
    timeout.unref();
    const done = this.writeArchive(archive, output)
      .catch((error: unknown) => {
        const code = getArchiveErrorCode(error) ?? "UNKNOWN";
        if (code !== "ERR_STREAM_PREMATURE_CLOSE") onError(code);
      })
      .finally(() => {
        clearTimeout(timeout);
        this.activeArchive = undefined;
      });
    this.activeArchive = { output, done };
    return output;
  }

  private async writeArchive(archive: archiver.Archiver, output: PassThrough): Promise<void> {
    const abort = new AbortController();
    const writing = finished(archive);
    archive.pipe(output);
    const delivering = finished(output);
    const entries = this.appendArchiveDirectory(archive, this.baseFilesPath, abort.signal, {
      count: 0,
    });
    const finalizing = entries.then(() => archive.finalize());

    try {
      await Promise.all([writing, finalizing, delivering]);
    } catch (error) {
      abort.abort();
      try {
        archive.abort();
      } catch (abortError) {
        console.warn("[FileService] Archive abort failed", {
          code: getArchiveErrorCode(abortError),
        });
      }
      archive.destroy();
      output.destroy(new Error("File archive failed"));

      // Archiver may leave finalize() pending after abort. Its rejection is already observed.
      await Promise.allSettled([entries, writing, delivering]);
      throw error;
    }
  }

  private async appendArchiveDirectory(
    archive: archiver.Archiver,
    directory: string,
    signal: AbortSignal,
    entries: { count: number },
  ): Promise<void> {
    let entriesOnDisk: fs.Dir;
    try {
      entriesOnDisk = await fs.promises.opendir(directory);
    } catch (error) {
      const code = getArchiveErrorCode(error);
      if (code === "ENOENT" || code === "ENOTDIR") return;
      throw error;
    }

    for await (const entry of entriesOnDisk) {
      signal.throwIfAborted();
      entries.count += 1;
      if (entries.count > ARCHIVE_ENTRY_LIMIT) {
        throw Object.assign(new Error("File archive entry limit exceeded"), {
          code: "ARCHIVE_ENTRY_LIMIT",
        });
      }
      const filePath = path.join(directory, entry.name);
      const stats = await fs.promises.lstat(filePath).catch((error: unknown) => {
        if (getArchiveErrorCode(error) === "ENOENT") return undefined;
        throw error;
      });
      if (!stats) continue;

      const metadata = { name: path.relative(this.baseFilesPath, filePath), stats };
      if (stats.isFile()) {
        await this.appendArchiveFile(archive, filePath, metadata, signal);
      } else if (stats.isDirectory()) {
        await this.appendArchiveEntry(archive, { ...metadata, name: metadata.name + "/" }, signal);
        await this.appendArchiveDirectory(archive, filePath, signal, entries);
      } else if (stats.isSymbolicLink()) {
        const target = await fs.promises.readlink(filePath);
        const link = {
          ...metadata,
          type: "symlink",
          linkname: path.relative(directory, path.resolve(directory, target)),
        };
        await this.appendArchiveEntry(archive, link, signal);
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
    filePath: string,
    metadata: archiver.EntryData,
    signal: AbortSignal,
  ): Promise<void> {
    signal.throwIfAborted();
    const file = await fs.promises.open(
      filePath,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
    );
    const input = file.createReadStream({ signal });
    const closed = new Promise<void>((resolve) => input.once("close", resolve));

    try {
      await Promise.all([
        once(archive, "entry", { signal }),
        finished(input),
        Promise.resolve().then(() => archive.append(input, metadata)),
      ]);
    } finally {
      input.destroy();
      await closed;
    }
  }
}
