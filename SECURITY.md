# Security Policy

## Reporting a vulnerability

Please don't report security vulnerabilities in public issues, pull requests, discussions, or Discord.

Email [security@steel.dev](mailto:security@steel.dev) instead. Include as much of this as you can:

- The version, image tag, or commit you tested
- How you deploy Steel Browser and how it is exposed on the network
- Steps to reproduce, with raw requests and responses
- The impact, and the boundary it crosses (see [Security model](#security-model))

We'll reply by email and keep you updated until the issue is resolved. Please don't disclose the issue publicly until a fix is released.

## Supported versions

Only the latest release gets security fixes. Fixes land on `main` and ship in the next release. Please check that the issue still reproduces on the latest release or on `main`.

## Security model

Steel Browser is a single-instance browser control service. Its API intentionally lets callers navigate to any URL, scrape pages, control sessions, and use the Chrome DevTools Protocol (CDP) directly. It does not implement its own authentication.

Anyone who can reach the API can make the browser send network requests and read the responses. These ports give that access:

- `3000`: the API. The single Docker image also serves the UI here, at `/ui`.
- `5173`: the UI in Docker Compose. It proxies the API at `/api/` and `/ws/`.
- `9223`: raw CDP. It forwards to Chrome's remote debugging port.

When you self-host Steel Browser:

- Don't expose these ports to the public internet or other untrusted networks. Publish them on `127.0.0.1` only, as shown below.
- Put your own authentication in front of it, such as a reverse proxy or a private network.
- Limit what the container can reach. For example, block cloud metadata endpoints such as `169.254.169.254`.

```bash
docker run -p 127.0.0.1:3000:3000 -p 127.0.0.1:9223:9223 ghcr.io/steel-dev/steel-browser
```

The bundled `docker-compose.yml` already writes each port this way, such as `"127.0.0.1:5173:80"`. Don't rely on a host firewall alone. Ports that Docker publishes bypass firewalls such as UFW. If you need to reach the ports from another machine, change the mapping on purpose (for example `"0.0.0.0:3000:3000"`) and put authentication in front.

### Network defaults

Binding to loopback keeps other machines out, but web pages open in your own browser can still send requests to `localhost`. The API on port `3000` therefore checks two headers on every HTTP request and WebSocket upgrade, and answers `403` when either check fails:

- `Origin`: requests with no `Origin` header (SDKs, curl, Puppeteer, Playwright) and same-host pages, like the bundled UI, are allowed. Other pages are allowed only from `localhost`, `*.localhost`, `127.0.0.0/8` or `[::1]` on any port, or from an origin listed in `CORS_ORIGINS`.
- `Host`: loopback names, IP literals, single-label names (such as the Compose service name `api`), the hosts in `HOST`, `DOMAIN` and `CDP_DOMAIN`, and the names in `ALLOWED_HOSTS` are allowed. Other names are refused, which blocks DNS rebinding. `X-Forwarded-Host` is ignored for this check.

| Variable        | Default | Meaning                                                                                                                                                         |
| --------------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CORS_ORIGINS`  | empty   | Comma-separated extra origins, such as `https://dashboard.example.com`. `*` allows any origin.                                                                  |
| `ALLOWED_HOSTS` | empty   | Comma-separated extra `Host` names, such as `steel.internal.example`. A leading dot (`.internal.example`) also allows every subdomain. `*` turns the check off. |

The `HOST` variable still defaults to `0.0.0.0` inside the container so that Docker can publish the ports. Port `9223` forwards to Chrome's remote debugging port, and Chrome applies its own `Host` check there. These checks run in the standalone server. If you embed `@steel-browser/api/plugin` in your own Fastify app, your app's CORS settings apply instead.

We assess reports against this model. A report that only shows what a direct API caller can already do through navigation, scraping, or CDP is not a vulnerability on its own. We still welcome hardening suggestions.

Steel Cloud is a separate deployment. Its API and gateway authenticate callers and route them to private browser instances. You can report Steel Cloud issues to the same address.
