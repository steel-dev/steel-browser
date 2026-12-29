import fastifyCors from "@fastify/cors";
import type { FastifyPluginAsync } from "fastify";
import fp from "fastify-plugin";
import type { IncomingHttpHeaders } from "node:http";
import { isIP } from "node:net";
import { hostMatches, normalizeHost, tryParseUrl } from "../utils/requests.js";

export type AllowList = string[] | "*";

export interface RequestGuardOptions {
  corsOrigins: AllowList;
  allowedHosts: AllowList;
}

export interface RequestGuardEnv {
  CORS_ORIGINS?: string;
  ALLOWED_HOSTS?: string;
  HOST?: string;
  DOMAIN?: string;
  CDP_DOMAIN?: string;
}

export type GuardResult = "ok" | "host" | "origin";
export type RequestChecker = (headers: IncomingHttpHeaders) => GuardResult;

const HOST_HEADER = /^(?:[a-z0-9_-]+(?:\.[a-z0-9_-]+)*\.?|\[[0-9a-f:.]+\])(?::\d{1,5})?$/i;

export function parseAllowList(value: string | undefined): AllowList {
  const entries = (value ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  return entries.includes("*") ? "*" : entries;
}

function normalizeHostname(hostname: string): string {
  return normalizeHost(hostname.replace(/^\[|\]$/g, ""));
}

function hostnameFromHostHeader(host: string): string | null {
  if (!HOST_HEADER.test(host)) return null;
  const url = tryParseUrl(`http://${host}`);
  return url ? normalizeHostname(url.hostname) : null;
}

function hostnameFromSetting(value: string): string | null {
  const host = value
    .trim()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//i, "")
    .split("/", 1)[0];
  return host ? hostnameFromHostHeader(host) : null;
}

function parseOrigin(value: string): URL | null {
  const url = tryParseUrl(value);
  return url && (url.protocol === "http:" || url.protocol === "https:") ? url : null;
}

function isLoopbackHostname(hostname: string): boolean {
  if (hostname === "localhost" || hostname.endsWith(".localhost")) return true;
  if (hostname === "::1") return true;
  return isIP(hostname) === 4 && hostname.startsWith("127.");
}

export function requestGuardOptionsFromEnv(source: RequestGuardEnv): RequestGuardOptions {
  const corsOrigins = parseAllowList(source.CORS_ORIGINS);
  const allowedHosts = parseAllowList(source.ALLOWED_HOSTS);
  if (allowedHosts === "*") return { corsOrigins, allowedHosts };

  const published = [source.HOST, source.DOMAIN, source.CDP_DOMAIN].filter(
    (value): value is string => Boolean(value),
  );
  return { corsOrigins, allowedHosts: [...allowedHosts, ...published] };
}

export function createRequestChecker({
  corsOrigins,
  allowedHosts,
}: RequestGuardOptions): RequestChecker {
  const exactHosts = new Set<string>();
  const hostSuffixes: string[] = [];
  for (const entry of allowedHosts === "*" ? [] : allowedHosts) {
    if (entry.startsWith(".")) {
      hostSuffixes.push(normalizeHostname(entry.slice(1)));
    } else {
      const hostname = hostnameFromSetting(entry);
      if (hostname) exactHosts.add(hostname);
    }
  }
  const origins = new Set(
    corsOrigins === "*" ? [] : corsOrigins.map((entry) => parseOrigin(entry)?.origin ?? entry),
  );

  // DNS rebinding needs a resolvable multi-label name, so IP literals and single labels are safe.
  const isAllowedHostname = (hostname: string) =>
    isLoopbackHostname(hostname) ||
    isIP(hostname) !== 0 ||
    !hostname.includes(".") ||
    exactHosts.has(hostname) ||
    hostSuffixes.some((suffix) => hostMatches(hostname, suffix));

  return ({ host, origin }) => {
    const hostname = host === undefined ? null : hostnameFromHostHeader(host);
    if (allowedHosts !== "*" && host !== undefined && !(hostname && isAllowedHostname(hostname))) {
      return "host";
    }
    if (origin === undefined || corsOrigins === "*") return "ok";

    const url = parseOrigin(origin);
    if (!url) return origins.has(origin) ? "ok" : "origin";
    const originHostname = normalizeHostname(url.hostname);
    // Same-host pages (like the bundled UI behind a proxy) may differ in port only.
    const allowed =
      origins.has(url.origin) || isLoopbackHostname(originHostname) || originHostname === hostname;
    return allowed ? "ok" : "origin";
  };
}

const requestGuard: FastifyPluginAsync<{ checkRequest: RequestChecker }> = async (
  fastify,
  { checkRequest },
) => {
  fastify.addHook("onRequest", async (request, reply) => {
    const result = checkRequest(request.raw.headers);
    if (result === "ok") return;
    request.log.warn(
      { host: request.headers.host, origin: request.headers.origin },
      "Rejected request",
    );
    return reply.code(403).send({
      error: "Forbidden",
      message:
        result === "host"
          ? "Host header is not allowed. Add it to ALLOWED_HOSTS."
          : "Origin is not allowed. Add it to CORS_ORIGINS.",
    });
  });

  // The hook above already refused disallowed origins, so CORS can reflect what reaches it.
  await fastify.register(fastifyCors, { origin: true });
};

export default fp(requestGuard, { name: "request-guard", fastify: "5.x" });
