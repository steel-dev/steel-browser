import Fastify from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import requestGuard, {
  createRequestChecker,
  parseAllowList,
  requestGuardOptionsFromEnv,
  type RequestGuardOptions,
} from "./request-guard.js";

const defaults = requestGuardOptionsFromEnv({});
const hostAllowed = (host: string, options = defaults) =>
  createRequestChecker(options)({ host }) === "ok";
let app: ReturnType<typeof Fastify> | undefined;

async function build(options: RequestGuardOptions = defaults) {
  app = Fastify();
  await app.register(requestGuard, { checkRequest: createRequestChecker(options) });
  app.get("/v1/health", async () => ({ ok: true }));
  app.post("/v1/sessions", async () => ({ id: "s1" }));
  return app;
}

afterEach(async () => {
  await app?.close();
  app = undefined;
});

const preflight = (origin: string, host = "localhost:3000") => ({
  method: "OPTIONS" as const,
  url: "/v1/sessions",
  headers: {
    host,
    origin,
    "access-control-request-method": "POST",
    "access-control-request-headers": "content-type",
  },
});

describe("request guard: CORS", () => {
  it("refuses a cross-origin preflight from an untrusted site", async () => {
    const server = await build();
    const res = await server.inject(preflight("https://evil.example"));
    expect(res.statusCode).toBe(403);
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("refuses a simple cross-origin POST from an untrusted site before the handler runs", async () => {
    const server = await build();
    const res = await server.inject({
      method: "POST",
      url: "/v1/sessions",
      headers: {
        host: "localhost:3000",
        origin: "https://evil.example",
        "content-type": "text/plain",
      },
      payload: "{}",
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().message).toContain("CORS_ORIGINS");
  });

  it.each([
    "http://localhost:5173",
    "http://127.0.0.1:8080",
    "https://[::1]:3000",
    "http://app.localhost:3000",
  ])("allows the loopback origin %s", async (origin) => {
    const server = await build();
    const res = await server.inject(preflight(origin));
    expect(res.statusCode).toBe(204);
    expect(res.headers["access-control-allow-origin"]).toBe(origin);
  });

  it("allows requests without an Origin header", async () => {
    const server = await build();
    const res = await server.inject({
      method: "POST",
      url: "/v1/sessions",
      headers: { host: "localhost:3000" },
    });
    expect(res.statusCode).toBe(200);
  });

  it("allows a same-host page that reaches the API through a proxy on another port", async () => {
    const server = await build();
    const res = await server.inject({
      method: "POST",
      url: "/v1/sessions",
      headers: { host: "192.168.1.20", origin: "http://192.168.1.20:5173" },
    });
    expect(res.statusCode).toBe(200);
  });

  it("refuses the opaque null origin", async () => {
    const server = await build();
    const res = await server.inject(preflight("null"));
    expect(res.statusCode).toBe(403);
  });

  it("allows origins listed in CORS_ORIGINS", async () => {
    const server = await build(
      requestGuardOptionsFromEnv({
        CORS_ORIGINS: "https://dash.example.com, https://ops.example.com/",
      }),
    );
    const allowed = await server.inject(preflight("https://ops.example.com"));
    expect(allowed.statusCode).toBe(204);
    expect(allowed.headers["access-control-allow-origin"]).toBe("https://ops.example.com");
    const denied = await server.inject(preflight("https://evil.example"));
    expect(denied.statusCode).toBe(403);
  });

  it("allows any origin when CORS_ORIGINS is *", async () => {
    const server = await build(requestGuardOptionsFromEnv({ CORS_ORIGINS: "*" }));
    const res = await server.inject(preflight("https://evil.example"));
    expect(res.statusCode).toBe(204);
    expect(res.headers["access-control-allow-origin"]).toBe("https://evil.example");
  });
});

describe("request guard: Host", () => {
  it("rejects a rebound hostname even when the request looks same-origin", async () => {
    const server = await build();
    const res = await server.inject({
      method: "POST",
      url: "/v1/sessions",
      headers: { host: "rebind.evil.example:3000", origin: "http://rebind.evil.example:3000" },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().message).toContain("ALLOWED_HOSTS");
  });

  it("ignores X-Forwarded-Host when checking the Host header", async () => {
    const server = await build();
    const res = await server.inject({
      method: "GET",
      url: "/v1/health",
      headers: { host: "rebind.evil.example", "x-forwarded-host": "localhost" },
    });
    expect(res.statusCode).toBe(403);
  });

  it.each([
    "localhost",
    "localhost:3000",
    "127.0.0.1:3000",
    "[::1]:3000",
    "10.0.0.5:3000",
    "192.168.1.20",
    "[fd00::1]",
    "api:3000",
    "LOCALHOST.",
  ])("allows the Host %s", async (host) => {
    const server = await build();
    const res = await server.inject({ method: "GET", url: "/v1/health", headers: { host } });
    expect(res.statusCode).toBe(200);
  });

  it.each(["evil.example@127.0.0.1", "bad host", "127.0.0.1/x"])(
    "rejects the malformed Host %s",
    (host) => {
      expect(hostAllowed(host)).toBe(false);
    },
  );

  it("allows the hosts named in DOMAIN and CDP_DOMAIN", () => {
    const options = requestGuardOptionsFromEnv({
      DOMAIN: "steel.example.com",
      CDP_DOMAIN: "https://cdp.example.com:9223",
    });
    expect(hostAllowed("steel.example.com", options)).toBe(true);
    expect(hostAllowed("cdp.example.com:9223", options)).toBe(true);
    expect(hostAllowed("other.example.com", options)).toBe(false);
  });

  it("allows ALLOWED_HOSTS entries, including leading-dot suffixes", async () => {
    const options = requestGuardOptionsFromEnv({
      ALLOWED_HOSTS: "browser.internal.example, .svc.cluster.local",
    });
    expect(hostAllowed("browser.internal.example:3000", options)).toBe(true);
    expect(hostAllowed("steel.default.svc.cluster.local", options)).toBe(true);
    expect(hostAllowed("svc.cluster.local", options)).toBe(true);
    expect(hostAllowed("cluster.local.evil.example", options)).toBe(false);

    const server = await build(options);
    const res = await server.inject({
      method: "GET",
      url: "/v1/health",
      headers: { host: "steel.default.svc.cluster.local:3000" },
    });
    expect(res.statusCode).toBe(200);
  });

  it("allows any Host when ALLOWED_HOSTS is *", async () => {
    const server = await build(requestGuardOptionsFromEnv({ ALLOWED_HOSTS: "*" }));
    const res = await server.inject({
      method: "GET",
      url: "/v1/health",
      headers: { host: "anything.example" },
    });
    expect(res.statusCode).toBe(200);
  });
});

describe("request guard helpers", () => {
  it("parses comma-separated allow lists", () => {
    expect(parseAllowList(undefined)).toEqual([]);
    expect(parseAllowList(" a.example , ,b.example ")).toEqual(["a.example", "b.example"]);
    expect(parseAllowList("a.example,*")).toBe("*");
  });

  it("reports which header failed", () => {
    const check = createRequestChecker(defaults);
    expect(check({ host: "localhost:3000" })).toBe("ok");
    expect(check({ host: "localhost:3000", origin: "https://evil.example" })).toBe("origin");
    expect(check({ host: "rebind.evil.example:3000" })).toBe("host");
  });

  it("allows a hostname HOST is bound to", () => {
    expect(
      hostAllowed("box.lan.example:3000", requestGuardOptionsFromEnv({ HOST: "box.lan.example" })),
    ).toBe(true);
  });

  it("does not treat a different hostname as same-host", () => {
    const check = createRequestChecker(defaults);
    expect(check({ host: "192.168.1.20", origin: "http://192.168.1.21" })).toBe("origin");
  });
});
