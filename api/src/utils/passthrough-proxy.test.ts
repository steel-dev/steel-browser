import http from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { makePassthrough } from "./passthrough-proxy.js";

describe("makePassthrough", () => {
  const servers: http.Server[] = [];

  afterEach(async () => {
    for (const server of servers.splice(0)) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("strips hop-by-hop headers from the returned response headers", async () => {
    const upstream = http.createServer((_req, res) => {
      res.sendDate = false;
      res.writeHead(200, {
        "content-type": "application/json",
        "x-custom": "preserved",
        connection: "keep-alive",
        "keep-alive": "timeout=5",
        "proxy-authenticate": 'Basic realm="test"',
        "proxy-authorization": "Basic secret",
        te: "trailers",
        trailer: "Expires",
        upgrade: "h2c",
      });
      res.end('{"ok":true}');
    });
    servers.push(upstream);
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const { port } = upstream.address() as AddressInfo;

    const clientReq = Readable.from([]) as unknown as http.IncomingMessage;
    clientReq.method = "GET";
    clientReq.url = "/status";
    clientReq.headers = {
      host: `127.0.0.1:${port}`,
      "proxy-authorization": "Basic secret",
    };

    const customResponse = makePassthrough({
      request: clientReq,
      hostname: "127.0.0.1",
      port: String(port),
      isSsl: false,
    } as any);

    const result = await customResponse();

    expect(result.statusCode).toBe(200);
    expect(result.body?.toString()).toBe('{"ok":true}');
    expect(result.headers).toEqual({
      "content-type": "application/json",
      "x-custom": "preserved",
    });
  });

  it("preserves chunked response bodies while stripping transfer-encoding", async () => {
    const upstream = http.createServer((_req, res) => {
      res.writeHead(200, {
        "content-type": "text/plain",
        "transfer-encoding": "chunked",
      });
      res.write("hello ");
      res.end("world");
    });
    servers.push(upstream);
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const { port } = upstream.address() as AddressInfo;

    const clientReq = Readable.from([]) as unknown as http.IncomingMessage;
    clientReq.method = "GET";
    clientReq.url = "/chunked";
    clientReq.headers = { host: `127.0.0.1:${port}` };

    const customResponse = makePassthrough({
      request: clientReq,
      hostname: "127.0.0.1",
      port: String(port),
      isSsl: false,
    } as any);

    const result = await customResponse();

    expect(result.statusCode).toBe(200);
    expect(result.body?.toString()).toBe("hello world");
    expect(result.headers).not.toHaveProperty("transfer-encoding");
    expect(result.headers?.["content-type"]).toBe("text/plain");
  });
});
