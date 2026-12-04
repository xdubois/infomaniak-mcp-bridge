import {createRequire} from "node:module";
import express from "express";
import {mcpAuthRouter} from "@modelcontextprotocol/sdk/server/auth/router.js";
import {landingPage} from "./auth/html.js";
import {BridgeAuthProvider} from "./auth/provider.js";
import {AUTH_SECURITY_HEADERS, authRoutes} from "./auth/routes.js";
import {loadConfig} from "./config.js";
import {loadDotEnv} from "./env.js";
import {errorMessage} from "./infomaniak/api.js";
import {InfomaniakOidc} from "./infomaniak/oidc.js";
import {MCP_PATH, mcpRouter} from "./mcp.js";
import {ProcessPool} from "./services/pool.js";
import {resolveServices, upstreamVersion} from "./services/registry.js";
import {createStore} from "./store/index.js";
import {Repo} from "./store/repo.js";

const require = createRequire(import.meta.url);
const {version} = require("../package.json") as {version: string};

async function main(): Promise<void> {
    loadDotEnv();
    const cfg = loadConfig();
    if (cfg.publicUrl.protocol === "https:" && cfg.TRUST_PROXY === false) {
        console.warn("[bridge] PUBLIC_URL is https but TRUST_PROXY=false: behind a reverse proxy / ingress every request shares one client IP, so the OAuth rate limits apply to everyone together. Set TRUST_PROXY=true.");
    }
    const services = resolveServices(cfg.ENABLED_SERVICES);
    const store = await createStore(cfg);
    const repo = new Repo(store);
    const oidc = new InfomaniakOidc(cfg.INFOMANIAK_CLIENT_ID, cfg.INFOMANIAK_CLIENT_SECRET, new URL("/auth/infomaniak/callback", cfg.publicUrl).href);
    const mcpUrl = new URL(MCP_PATH, cfg.publicUrl);
    const provider = new BridgeAuthProvider(repo, oidc, cfg, mcpUrl);
    const pool = new ProcessPool({idleTtlSec: cfg.PROCESS_IDLE_TTL, max: cfg.MAX_PROCESSES, version});

    const app = express();
    app.disable("x-powered-by");
    if (cfg.TRUST_PROXY !== false) app.set("trust proxy", cfg.TRUST_PROXY);
    app.use(express.json({limit: "8mb"}));
    app.use(express.urlencoded({extended: false}));

    // /authorize, /token, /register, /revoke + /.well-known/{oauth-authorization-server,oauth-protected-resource/mcp}
    app.use(
        mcpAuthRouter({
            provider,
            issuerUrl: cfg.publicUrl,
            resourceServerUrl: mcpUrl,
            resourceName: "Infomaniak MCP Bridge",
            serviceDocumentationUrl: cfg.publicUrl,
            clientRegistrationOptions: {clientSecretExpirySeconds: 0},
        }),
    );
    app.use(authRoutes({cfg, repo, oidc, provider, services, onUserEvict: (userId) => pool.evictUser(userId)}));
    app.use(mcpRouter({cfg, repo, provider, services, pool, version}));

    app.get("/healthz", async (_req, res) => {
        try {
            await store.ping();
            res.json({ok: true});
        } catch (e) {
            console.error("[healthz] store unhealthy:", errorMessage(e));
            res.status(503).json({ok: false});
        }
    });
    app.get("/", (_req, res) => {
        res.set(AUTH_SECURITY_HEADERS).type("html").send(landingPage({mcpUrl: mcpUrl.href, services}));
    });

    const httpServer = app.listen(cfg.PORT, () => {
        console.info(`[bridge] v${version} listening on :${cfg.PORT}, public ${cfg.publicUrl.href}, MCP ${mcpUrl.href}`);
        console.info(`[bridge] services: ${services.map((s) => `${s.name} (${s.pkg}@${upstreamVersion(s)})`).join(", ")}; store: ${cfg.STORE}`);
        console.info(`[bridge] Infomaniak app redirect URI must include ${new URL("/auth/infomaniak/callback", cfg.publicUrl).href}`);
    });

    let shuttingDown = false;
    const shutdown = (signal: string) => {
        if (shuttingDown) return;
        shuttingDown = true;
        console.info(`[bridge] ${signal}, shutting down`);
        httpServer.close(() => {
            void Promise.all([pool.closeAll(), store.close()]).then(() => process.exit(0));
        });
        // Close idle keep-alive sockets (e.g. from Traefik/nginx ingress) so close() completes cleanly.
        httpServer.closeIdleConnections();
        setTimeout(() => {
            void Promise.all([pool.closeAll(), store.close()]).finally(() => process.exit(1));
        }, 10_000).unref();
    };
    process.on("SIGTERM", () => shutdown("SIGTERM"));
    process.on("SIGINT", () => shutdown("SIGINT"));
}

main().catch((e) => {
    console.error("[bridge] fatal:", e instanceof Error ? e.message : e);
    process.exit(1);
});
