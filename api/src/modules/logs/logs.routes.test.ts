import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import { schemas } from "../../plugins/schemas.js";
import type {
  LogQuery,
  LogStorage,
} from "../../services/cdp/instrumentation/storage/log-storage.interface.js";
import logsRoutes from "./logs.routes.js";

async function buildApp(storage: Partial<LogStorage>) {
  const app = Fastify();
  for (const schema of schemas) {
    app.addSchema(schema);
  }
  app.decorate("cdpService", {
    getInstrumentationLogger: () => ({
      getStorage: () => storage,
    }),
  } as any);
  await app.register(logsRoutes);
  return app;
}

describe("logs routes", () => {
  it("normalizes querystring filters before exporting Parquet logs", async () => {
    const exportToParquet = vi.fn(async (filePath: string, query?: LogQuery) => {
      // Mirror DuckDBStorage.exportToParquet expectations on LogQuery fields
      const startIso = query?.startTime?.toISOString();
      const endIso = query?.endTime?.toISOString();
      const types = query?.eventTypes?.map((type) => type.toUpperCase());
      expect(startIso).toBe("2026-01-01T00:00:00.000Z");
      expect(endIso).toBe("2026-01-01T01:00:00.000Z");
      expect(types).toEqual(["CONSOLE", "REQUEST"]);
      return filePath;
    });

    const app = await buildApp({ exportToParquet });
    try {
      const response = await app.inject({
        method: "POST",
        url: "/export?startTime=2026-01-01T00:00:00.000Z&endTime=2026-01-01T01:00:00.000Z&eventTypes=Console,Request&pageId=page-1&targetType=page",
      });

      expect(response.statusCode).toBe(200);
      expect(exportToParquet).toHaveBeenCalledWith(
        expect.stringMatching(/^\/tmp\/steel-browser-exports\/steel-browser-logs-.*\.parquet$/),
        {
          startTime: new Date("2026-01-01T00:00:00.000Z"),
          endTime: new Date("2026-01-01T01:00:00.000Z"),
          eventTypes: ["Console", "Request"],
          pageId: "page-1",
          targetType: "page",
          limit: 100,
          offset: 0,
        },
      );
      expect(response.json()).toMatchObject({
        message: "Logs exported successfully",
      });
    } finally {
      await app.close();
    }
  });

  it("exports without filters when no query parameters are provided", async () => {
    const exportToParquet = vi.fn(async (filePath: string) => filePath);
    const app = await buildApp({ exportToParquet });
    try {
      const response = await app.inject({
        method: "POST",
        url: "/export",
      });

      expect(response.statusCode).toBe(200);
      expect(exportToParquet).toHaveBeenCalledWith(
        expect.stringMatching(/^\/tmp\/steel-browser-exports\/steel-browser-logs-.*\.parquet$/),
        {
          startTime: undefined,
          endTime: undefined,
          eventTypes: undefined,
          pageId: undefined,
          targetType: undefined,
          limit: 100,
          offset: 0,
        },
      );
    } finally {
      await app.close();
    }
  });
});
