import assert from "node:assert/strict";
import {randomBytes} from "node:crypto";
import type {AddressInfo} from "node:net";
import {after, before, describe, it} from "node:test";
import express from "express";
import type {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {BridgeAuthProvider} from "../src/auth/provider.js";
import {loadConfig} from "../src/config.js";
import {encrypt, randomToken, sha256} from "../src/crypto.js";
import {InfomaniakOidc} from "../src/infomaniak/oidc.js";
import {mcpRouter} from "../src/mcp.js";
import {ProcessPool} from "../src/services/pool.js";
import {ALL_SERVICES} from "../src/services/registry.js";
import {Repo} from "../src/store/repo.js";
import {SqliteStore} from "../src/store/sqlite.js";

const KEY = randomBytes(32).toString("base64");
const cfg = loadConfig({
    PUBLIC_URL: "http://localhost:3000",
    INFOMANIAK_CLIENT_ID: "cid",
    INFOMANIAK_CLIENT_SECRET: "csecret",
    BRIDGE_ENCRYPTION_KEY: KEY,
});

describe("mcpRouter", () => {
    let store: SqliteStore;
    let pool: ProcessPool;
    let server: import("node:http").Server;
    let baseUrl: string;
    let accessToken: string;
    let failListTools = false;
    let failCallTool = false;
    let spawnCount = 0;

    before(async () => {
        store = new SqliteStore(":memory:");
        const repo = new Repo(store);
        const oidc = new InfomaniakOidc("cid", "csecret", "http://localhost:3000/auth/infomaniak/callback");
        const provider = new BridgeAuthProvider(repo, oidc, cfg);
        const epoch = randomToken(16);
        await repo.putUser({id: "u1", apiTokenEnc: encrypt("tok", cfg.encryptionKey), enrolledAt: Date.now(), epoch});
        accessToken = randomToken(32);
        await repo.putToken(
            sha256(accessToken),
            {kind: "access", clientId: "c1", userId: "u1", userEpoch: epoch, scopes: [], expiresAt: Math.floor(Date.now() / 1000) + 3600},
            3600,
        );

        pool = new ProcessPool({
            idleTtlSec: 60,
            max: 5,
            version: "test",
            createClient: async () => {
                spawnCount++;
                return {
                    onclose: undefined,
                    onerror: undefined,
                    listTools: async () => {
                        if (failListTools) throw new Error("upstream down");
                        return {tools: [{name: "mail_list", inputSchema: {type: "object", properties: {attachments: {type: "array"}}}}]};
                    },
                    callTool: async () => {
                        if (failCallTool) throw new Error("timed out");
                        return {content: [{type: "text", text: "ok"}]};
                    },
                    close: async () => undefined,
                } as unknown as Client;
            },
        });

        const app = express();
        app.use(express.json());
        app.use(mcpRouter({cfg, repo, provider, services: [ALL_SERVICES.mail], pool, version: "test"}));
        server = app.listen(0);
        baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    after(async () => {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await pool.closeAll();
        await store.close();
    });

    const rpc = (method: string, params: Record<string, unknown> = {}) =>
        fetch(`${baseUrl}/mcp`, {
            method: "POST",
            headers: {
                Authorization: `Bearer ${accessToken}`,
                "Content-Type": "application/json",
                Accept: "application/json, text/event-stream",
            },
            body: JSON.stringify({jsonrpc: "2.0", id: 1, method, params}),
        });

    it("returns 405 with Allow: POST for GET and DELETE /mcp", async () => {
        for (const method of ["GET", "DELETE"]) {
            const res = await fetch(`${baseUrl}/mcp`, {method});
            assert.equal(res.status, 405);
            assert.equal(res.headers.get("allow"), "POST");
        }
    });

    it("returns a JSON-RPC error instead of an empty list when every upstream service fails", async () => {
        failListTools = true;
        const res = await rpc("tools/list");
        const body = (await res.json()) as {error?: {message?: string}};
        assert.ok(body.error, "Expected JSON-RPC error when all upstream services fail");
        failListTools = false;
    });

    it("evicts a wedged upstream process after a tool call error so the next call respawns cleanly", async () => {
        await pool.evictUser("u1");
        const beforeSpawns = spawnCount;

        failCallTool = true;
        const failedRes = await rpc("tools/call", {name: "mail_list", arguments: {}});
        const failedBody = (await failedRes.json()) as {error?: unknown};
        assert.ok(failedBody.error);
        assert.equal(spawnCount, beforeSpawns + 1);
        assert.equal(pool.size, 0);

        failCallTool = false;
        const okRes = await rpc("tools/call", {name: "mail_list", arguments: {}});
        const okBody = (await okRes.json()) as {result?: {content?: Array<{text?: string}>}};
        assert.equal(okBody.result?.content?.[0]?.text, "ok");
        assert.equal(spawnCount, beforeSpawns + 2);
    });
});
