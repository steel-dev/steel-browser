import { MultipartFile } from "@fastify/multipart";
import { randomUUID } from "crypto";
import { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import * as fs from "fs";
import http from "http";
import https from "https";
import mime from "mime-types";
import { tmpdir } from "os";
import path from "path";
import { Readable } from "stream";
import { pipeline } from "node:stream/promises";
import { v4 as uuidv4 } from "uuid";
import {
  FileNotFoundError,
  FileService,
  getArchiveErrorCode,
} from "../../services/file.service.js";
import { attachmentContentDisposition } from "../../utils/content-disposition.js";
import { getErrors } from "../../utils/errors.js";

export class FilesController {
  constructor(private fileService: FileService) {}

  private validatePath(filePath: string): boolean {
    if (path.isAbsolute(filePath)) {
      return false;
    }

    if (filePath.includes("..")) {
      return false;
    }

    if (filePath.includes("\0")) {
      return false;
    }

    const normalized = path.normalize(filePath);
    if (normalized.startsWith("..")) {
      return false;
    }

    return true;
  }

  async handleFileUpload(
    server: FastifyInstance,
    request: FastifyRequest<{ Params: { sessionId: string } }>,
    reply: FastifyReply,
  ) {
    let tempFilePath: string | null = null;
    const session = server.sessionService.activeSession;
    const canWrite = () =>
      server.sessionService.activeSession === session && session.status === "live";

    try {
      if (!request.isMultipart()) {
        return reply.code(400).send({
          success: false,
          message: "Request must be multipart/form-data",
        });
      }

      let filePath: string | null = null;
      let fileUrl: string | null = null;
      let fileProvided: boolean = false;
      let saveFileResult: Awaited<ReturnType<typeof this.fileService.saveFile>> | null = null;

      for await (const part of request.parts()) {
        if (part.fieldname === "file") {
          if (part.type === "file") {
            const file = part as MultipartFile;
            fileProvided = true;

            tempFilePath = path.join(tmpdir(), `upload_${uuidv4()}`);

            const writeStream = fs.createWriteStream(tempFilePath);
            await pipeline(file.file, writeStream);
          } else if (part.type === "field" && typeof part.value === "string") {
            fileUrl = part.value;
          }
        } else if (
          part.fieldname === "path" &&
          part.type === "field" &&
          typeof part.value === "string"
        ) {
          filePath = part.value;
        }
      }

      if (!fileProvided && !fileUrl) {
        return reply.code(400).send({
          success: false,
          message:
            "No file provided in the multipart request. The 'file' field must contain either a file or a URL string.",
        });
      }

      let finalPath: string;

      if (fileProvided && tempFilePath) {
        if (!filePath) {
          finalPath = randomUUID();
        } else {
          if (!this.validatePath(filePath)) {
            await fs.promises.unlink(tempFilePath).catch(() => {});
            return reply.code(400).send({
              success: false,
              message: "Invalid path provided",
            });
          }
          finalPath = filePath;
        }

        if (!canWrite()) {
          await fs.promises.unlink(tempFilePath).catch(() => {});
          return reply.code(404).send({ message: "Session not found" });
        }
        const readStream = fs.createReadStream(tempFilePath);
        saveFileResult = await this.fileService.saveFile({
          filePath: finalPath,
          stream: readStream,
        });

        await fs.promises.unlink(tempFilePath).catch(() => {});
        tempFilePath = null;
      } else if (fileUrl) {
        if (!filePath) {
          const urlPath = new URL(fileUrl).pathname;
          const filename = urlPath.split("/").pop() || randomUUID();
          const sanitizedFilename = filename.replace(/[^a-zA-Z0-9._-]/g, "_");
          finalPath = sanitizedFilename;
        } else {
          if (!this.validatePath(filePath)) {
            return reply.code(400).send({
              success: false,
              message: "Invalid path provided",
            });
          }
          finalPath = filePath;
        }

        const { stream } = await this.createStreamFromUrl(fileUrl);
        if (!canWrite()) {
          stream.destroy();
          return reply.code(404).send({ message: "Session not found" });
        }
        saveFileResult = await this.fileService.saveFile({
          filePath: finalPath,
          stream,
        });
      }

      if (!saveFileResult) {
        return reply.code(500).send({
          success: false,
          message: "Failed to save file",
        });
      }

      return reply.send({
        path: saveFileResult.path,
        size: saveFileResult.size,
        lastModified: saveFileResult.lastModified,
      });
    } catch (e: unknown) {
      if (tempFilePath) {
        await fs.promises.unlink(tempFilePath).catch(() => {});
      }
      const error = getErrors(e);
      return reply.code(500).send({ success: false, message: error });
    }
  }

  private async createStreamFromUrl(
    url: string,
  ): Promise<{ stream: Readable; contentType?: string; name: string }> {
    return new Promise((resolve, reject) => {
      const protocol = url.startsWith("https") ? https : http;

      protocol
        .get(url, (response) => {
          if (response.statusCode !== 200) {
            return reject(new Error(`Failed to fetch file: ${response.statusCode}`));
          }

          const contentType = response.headers["content-type"];
          const disposition = response.headers["content-disposition"] || "";
          let name: string | null = null;

          const nameMatch = disposition.match(/filename="(.+)"/i);

          if (nameMatch && nameMatch[1]) {
            name = nameMatch[1];
          } else {
            name = url.split("/").pop() || "downloaded-file";
          }

          resolve({
            stream: response,
            contentType,
            name,
          });
        })
        .on("error", reject);
    });
  }

  async handleFileDownload(
    server: FastifyInstance,
    request: FastifyRequest<{ Params: { sessionId: string; "*": string } }>,
    reply: FastifyReply,
  ) {
    try {
      const { stream, size, lastModified } = await this.fileService.downloadFile({
        filePath: request.params["*"],
      });

      const name = request.params["*"].split("/").pop() || "downloaded-file";

      reply
        .header("Content-Type", mime.lookup(request.params["*"]) || "application/octet-stream")
        .header("Content-Length", size)
        .header("Content-Disposition", attachmentContentDisposition(name))
        .header("Last-Modified", lastModified.toISOString());

      return reply.send(stream);
    } catch (e: unknown) {
      const error = getErrors(e);
      return reply
        .code(e instanceof FileNotFoundError ? 404 : 500)
        .send({ success: false, message: error });
    }
  }

  async handleFileHead(
    server: FastifyInstance,
    request: FastifyRequest<{ Params: { sessionId: string; "*": string } }>,
    reply: FastifyReply,
  ) {
    const file = await this.fileService
      .getFile({ filePath: request.params["*"] })
      .catch((e: unknown) => {
        if (e instanceof FileNotFoundError) return undefined;
        throw e;
      });
    if (!file) return reply.code(404).send();
    const { size, lastModified } = file;

    const name = request.params["*"].split("/").pop() || "downloaded-file";

    reply
      .header("Content-Length", size)
      .header("Last-Modified", lastModified.toISOString())
      .header("Content-Type", mime.lookup(request.params["*"]) || "application/octet-stream")
      .header("Content-Disposition", attachmentContentDisposition(name));

    return reply.code(200).send();
  }

  async handleFileList(
    server: FastifyInstance,
    request: FastifyRequest<{
      Params: { sessionId: string };
    }>,
    reply: FastifyReply,
  ) {
    try {
      const files = await this.fileService.listFiles();

      return reply.send({
        data: files.map((file) => ({
          path: file.path,
          size: file.size,
          lastModified: file.lastModified,
        })),
      });
    } catch (e: unknown) {
      const error = getErrors(e);
      return reply.code(500).send({ success: false, message: error });
    }
  }

  async handleFileDelete(
    server: FastifyInstance,
    request: FastifyRequest<{ Params: { sessionId: string; "*": string } }>,
    reply: FastifyReply,
  ) {
    try {
      await this.fileService.deleteFile({
        filePath: request.params["*"],
      });
      return reply.code(204).send();
    } catch (e: unknown) {
      const error = getErrors(e);
      return reply.code(500).send({ success: false, message: error });
    }
  }

  async handleFileDeleteAll(
    _server: FastifyInstance,
    request: FastifyRequest<{ Params: { sessionId: string } }>,
    reply: FastifyReply,
  ) {
    try {
      await this.fileService.cleanupFiles();
      return reply.code(204).send();
    } catch (error: unknown) {
      request.log.error({ code: getArchiveErrorCode(error) }, "File cleanup failed");
      return reply
        .header("x-steel-file-error", "FILES_CLEANUP_FAILED")
        .code(500)
        .send({ message: "Failed to clear session files" });
    }
  }

  async handleDownloadArchive(
    request: FastifyRequest<{ Params: { sessionId: string } }>,
    reply: FastifyReply,
  ) {
    if (request.method === "HEAD") {
      return reply.header("Allow", "GET").code(405).send();
    }

    const archive = this.fileService.streamArchive(request.log);
    if ("code" in archive) {
      return reply
        .header("x-steel-file-error", archive.code)
        .header("Retry-After", archive.retryAfter)
        .code(archive.status)
        .send({
          code: archive.code,
          message:
            archive.status === 429 ? "File archive rate limit exceeded" : "File archive is busy",
        });
    }

    const cancel = () => archive.stream.destroy();
    reply.raw.once("close", cancel);
    archive.stream.once("close", () => reply.raw.removeListener("close", cancel));

    try {
      await archive.ready;
      if (archive.stream.errored) throw archive.stream.errored;
    } catch (error) {
      if (reply.raw.destroyed) return reply;
      const code = getArchiveErrorCode(error);
      if (code === "ARCHIVE_ENTRY_LIMIT" || code === "ARCHIVE_BYTE_LIMIT") {
        return reply
          .header("x-steel-file-error", code)
          .code(413)
          .send({ code, message: "Session files exceed the ZIP archive limit" });
      }
      if (code === "ARCHIVE_IDLE_TIMEOUT") {
        return reply
          .header("x-steel-file-error", code)
          .header("Retry-After", 1)
          .code(503)
          .send({ code, message: "File archive timed out" });
      }
      return reply
        .header("x-steel-file-error", "ARCHIVE_FAILED")
        .code(500)
        .send({ code: "ARCHIVE_FAILED", message: "Failed to build file archive" });
    }

    reply.type("application/zip");
    reply.header("Content-Disposition", 'attachment; filename="files.zip"');
    return reply.send(archive.stream);
  }
}
