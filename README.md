# Infomaniak MCP Bridge

[![Docker image](https://github.com/xdubois/infomaniak-mcp-bridge/actions/workflows/docker.yml/badge.svg)](https://github.com/xdubois/infomaniak-mcp-bridge/actions/workflows/docker.yml)

Connect your Infomaniak **kSuite** (Mail, Calendar, Contacts, kChat, and kDrive) to **claude.ai**, **Claude Code**, and any other remote [MCP](https://modelcontextprotocol.io/) client — powered by Infomaniak's own official MCP servers.

> [!NOTE]
> This is an unofficial community project and is not affiliated with Infomaniak.
> **Self-host it, or only connect to an instance run by someone you trust:** the server operator holds the key used to decrypt enrolled users' API tokens (see [Security & privacy](#security--privacy)).

---

## What it does

Infomaniak already ships official MCP servers for kSuite, which work nicely on your own computer with apps like Claude Desktop. If you want to use them from **claude.ai** on the web (or share one setup with your team), though, you need a hosted HTTPS server with OAuth login — and Infomaniak's OAuth only handles sign-in, not API access (details in [NOTES.md](NOTES.md)).

This bridge runs Infomaniak's official servers untouched and puts Infomaniak sign-in, a one-time API token screen, and a hosted MCP endpoint in front of them — no fork, no custom patches.

---

## Supported kSuite services

Enable as many or as few products as you like with `ENABLED_SERVICES`:

| Service | Official package | Tools | Extra setting |
|---|---|---|---|
| **Mail (`mail`)** | [`@infomaniak/mcp-server-mail`](https://github.com/Infomaniak/mcp-server-mail) | 20 `mail_*` tools | — |
| **Calendar (`calendar`)** | [`@infomaniak/mcp-server-calendar`](https://github.com/Infomaniak/mcp-server-calendar) | 6 `calendar_*` tools | — |
| **Contacts (`contact`)** | [`@infomaniak/mcp-server-contact`](https://github.com/Infomaniak/mcp-server-contact) | 2 `contact_*` tools | — |
| **kChat (`kchat`)** | [`@infomaniak/mcp-server-kchat`](https://github.com/Infomaniak/mcp-server-kchat) | 9 `kchat_*` tools | `KCHAT_TEAM_NAME` |
| **kDrive (`kdrive`)** | [`@infomaniak/mcp-server-kdrive`](https://github.com/Infomaniak/mcp-server-kdrive) | 14 `kdrive_*` tools | `KDRIVE_ID` |

**Mail formatting** — Set `body_format` to `"html"` for sanitized HTML or `"text"` for plain text when sending an email, creating a draft, or updating a draft. If omitted, Mail treats bodies starting with `<!DOCTYPE html>` or `<html>` as HTML and other bodies as plain text.

Mail, Calendar, and Contacts include tool annotations so MCP clients can identify read-only operations and flag destructive actions.

Adding another official Infomaniak server later is a single entry in [`src/services/registry.ts`](src/services/registry.ts). Arguments that aren't safe on a shared host (such as Mail's local file-path `attachments`) are stripped and blocked by proxy policy instead of patching upstream code.

---

## How it works

When someone connects their AI client to your bridge, four quick steps happen behind the scenes:

1. **Client registration & OAuth:** The client (e.g. claude.ai) registers automatically via Dynamic Client Registration with PKCE and receives random bridge tokens (stored as SHA-256 hashes and rotated on refresh).
2. **Infomaniak sign-in:** The user signs in with their Infomaniak account (OpenID Connect) to prove who they are. You can restrict your OAuth app to your own Infomaniak organisation.
3. **One-time API token setup:** On first sign-in, the bridge guides the user to paste a personal Infomaniak API token with the scopes needed for your enabled services. The bridge checks that the token belongs to the signed-in account and works against every enabled service, then stores it encrypted with AES-256-GCM.
4. **Per-client approval:** Before finishing, the user sees the requesting app's name and callback URL and explicitly clicks **Allow** (or **Deny**). After that, each MCP request runs against pooled instances of Infomaniak's official servers spawned with that user's token.

![One-time Infomaniak API token setup and per-client approval screens](docs/oauth-flow.png)

---

## Quick start

### 1. Create an Infomaniak OAuth application

In the Infomaniak Manager, go to **Manager › Applications** and create a new app of type **Application** (used for sign-in identity only).

Add this redirect URI:

```text
<PUBLIC_URL>/auth/infomaniak/callback
```

For local testing, that's `http://localhost:3000/auth/infomaniak/callback`. Copy the **Client ID** and **Client Secret**.

### 2. Start the bridge

Pre-built multi-arch (`linux/amd64`, `linux/arm64`) images are published on GitHub Container Registry at **`ghcr.io/xdubois/infomaniak-mcp-bridge`**.

For cloud clients such as claude.ai, use Compose or Helm with a public HTTPS hostname.

For a local client that can launch Docker packages over Streamable HTTP, the
[MCP Registry configuration](server.json) exposes `http://localhost:3000/mcp` on loopback.
Register the localhost callback above and supply `INFOMANIAK_CLIENT_ID`,
`INFOMANIAK_CLIENT_SECRET` and `BRIDGE_ENCRYPTION_KEY` when prompted.
Generate the key once with `openssl rand -base64 32` and reuse it whenever
you use the same `infomaniak-mcp-bridge-local` Docker volume.

If you're upgrading an existing installation, read the [migration guide](deploy/README.md#migrating-existing-installations) first.

#### Option A — Docker Compose on one server

[Compose](deploy/compose.yaml) uses the published image and stores SQLite data in a named volume. For a new installation, copy [`.env.example`](.env.example) to `.env`. Fill in the public HTTPS URL, OAuth client ID and secret, and a new encryption key generated with `openssl rand -base64 32`.

Set `TRUST_PROXY=1` if you have one trusted reverse proxy. Start the bridge from the repository root.

```sh
docker compose --env-file .env -f deploy/compose.yaml up -d --wait
```

Forward the entire HTTPS hostname to `127.0.0.1:3000` from your host's reverse proxy. The [deployment guide](deploy/README.md#docker-compose) covers upgrades and includes an optional Caddy example for a new server.

#### Option B — Kubernetes with Helm

The [Helm chart](https://xdubois.github.io/infomaniak-mcp-bridge/) runs one replica with persistent SQLite by default. [Create the namespace and Secret](deploy/README.md#kubernetes-with-helm) first, then install with your public hostname.

```sh
helm repo add xdubois https://xdubois.github.io/infomaniak-mcp-bridge/
helm install infomaniak-mcp-bridge xdubois/infomaniak-mcp-bridge \
  --namespace infomaniak-mcp-bridge --set host=mcp.example.com --wait
```

Route HTTPS traffic for that host to Service `infomaniak-mcp-bridge` on port 80, or enable the chart's optional TLS Ingress. For multiple replicas, [configure external Redis](deploy/README.md#external-redis). See the [chart values reference](deploy/helm/README.md#values) for all settings and defaults.

#### Option C: Local development (Node.js ≥ 24.24.0)

```sh
cp .env.example .env
# Fill in INFOMANIAK_CLIENT_ID, INFOMANIAK_CLIENT_SECRET, and BRIDGE_ENCRYPTION_KEY

npm install && npm run dev
```

### 3. Connect your AI client

Your MCP endpoint is **`<PUBLIC_URL>/mcp`**.

- **claude.ai:** Open **Settings › Connectors › Add custom connector**, paste `<PUBLIC_URL>/mcp`, and leave the OAuth client ID/secret fields empty (the bridge handles dynamic registration automatically).
- **Claude Code:** Run:
  ```sh
  claude mcp add --transport http infomaniak <PUBLIC_URL>/mcp
  ```
  Then run `/mcp` inside Claude Code to sign in.
- **Any other remote MCP client:** Point it at `<PUBLIC_URL>/mcp` using Streamable HTTP + OAuth.

The first time you connect, your browser will open to sign in with Infomaniak, ask you to paste a personal Infomaniak API token once, and confirm you want to allow the client. After that, you're all set!

---

## Configuration

Everything is configured through environment variables — see [`.env.example`](.env.example) for a commented template.

### Required settings

| Variable | Purpose |
|---|---|
| `INFOMANIAK_CLIENT_ID` | Client ID from your Infomaniak OAuth application |
| `INFOMANIAK_CLIENT_SECRET` | Client secret from your Infomaniak OAuth application |
| `BRIDGE_ENCRYPTION_KEY` | 32 random bytes, base64-encoded (`openssl rand -base64 32`), used to encrypt stored API tokens |

### Optional & deployment settings

| Variable | Default | Purpose |
|---|---|---|
| `PUBLIC_URL` | `http://localhost:3000` | Public base URL clients reach; MCP endpoint is `<PUBLIC_URL>/mcp` |
| `PORT` | `3000` | Local HTTP port |
| `ENABLED_SERVICES` | `mail,calendar` | Comma-separated list of `mail`, `calendar`, `contact`, `kchat`, `kdrive` |
| `KCHAT_TEAM_NAME` | — | Required when `kchat` is enabled (subdomain of `https://<team>.kchat.infomaniak.com`; one team per deployment) |
| `KDRIVE_ID` | — | Required when `kdrive` is enabled (numeric ID from your kDrive URL; one drive per deployment) |
| `STORE` | `sqlite` | `sqlite` (single replica, `SQLITE_PATH`) or `redis` (shared across replicas, `REDIS_URL`) |
| `TRUST_PROXY` | `false` *(Docker: `true`)* | Reverse-proxy hops setting `X-Forwarded-*`: `true` (1 hop), a number like `2`, or CIDRs / Express keywords (`loopback`, `uniquelocal`) |
| `ALLOWED_EMAIL_DOMAINS` | — | Optional comma-separated list of email domains allowed to sign in |
| `MAX_PROCESSES` / `PROCESS_IDLE_TTL` | `20` / `600` | Max pooled upstream processes per replica, and idle timeout in seconds |
| `ACCESS_TOKEN_TTL` / `REFRESH_TOKEN_TTL` / `CLIENT_TTL` | `3600` / `2592000` / `7776000` | Lifetimes in seconds (1 h / 30 d / 90 d) for bridge tokens and registered clients |

### How much memory do I need?

While a user is active (and for `PROCESS_IDLE_TTL` seconds afterwards), the bridge keeps one Node process per enabled service: roughly **75 MB** each for Mail, Calendar, and kDrive, and **60 MB** each for Contacts and kChat — about **335 MB** per active user with all five enabled.

- The defaults (**20 processes, 2 GB RAM**) comfortably serve about **10 simultaneously active users** on Mail + Calendar, or **4** with all five services enabled.
- Above `MAX_PROCESSES`, the least-recently-used process is closed and respawned automatically on the next call (in under 100 ms), so idle users cost nothing.
- For multiple replicas, use shared Redis. Changing stores does not migrate existing users or tokens.

---

## Security & privacy

### For users

- **Your API token stays yours:** Create a scoped token in Infomaniak Manager and revoke it whenever you like. The bridge only passes it to Infomaniak's official server processes, which only talk to Infomaniak's APIs.
- **Trust the operator:** Anyone running a bridge instance has access to its encryption key and can use enrolled API tokens. Only connect to a bridge you host yourself or whose operator you trust.
- **Consent on every connection:** Every authorisation ends on an approval screen showing the client's name and redirect URL, and the sign-in session is re-keyed after Infomaniak login so third-party links cannot hijack your grant.
- **Forget me:** Visit `<PUBLIC_URL>/auth/forget` at any time to delete your stored API token from the bridge (connected clients will then ask you to reconnect). Remember to also revoke the token itself in the Infomaniak Manager if you no longer want it active.

### For operators

- **Restrict who can sign in:** Restrict your Infomaniak OAuth app to your organisation in the Infomaniak Manager, and set `ALLOWED_EMAIL_DOMAINS` as an extra safeguard.
- **Always use TLS in production** and configure `TRUST_PROXY` to match your ingress/load balancer so per-IP rate limiting works properly.
- **Isolate your store:** Give the bridge its own Redis instance (or restricted ACL/volume) — anyone who can write to the store can impersonate users.
- **Clean child environments & audit logs:** Upstream processes receive only a minimal environment plus the calling user's API token (never the bridge's own secrets). Every `tools/call` emits a single `[audit]` log line with user, client, tool name, outcome, and duration — never tool arguments or message contents.
- **Hashed, rotating tokens:** Bridge access and refresh tokens are random, stored only as SHA-256 hashes, and rotated on refresh (with scope narrowing allowed, never widening). Idle client registrations expire automatically.

---

## License

MIT — see [`LICENSE`](LICENSE). Infomaniak's upstream MCP servers are also MIT-licensed.
