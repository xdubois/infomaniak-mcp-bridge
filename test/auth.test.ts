import assert from "node:assert/strict";
import {randomBytes} from "node:crypto";
import type {AddressInfo} from "node:net";
import {after, before, describe, it} from "node:test";
import express from "express";
import type {OAuthClientInformationFull} from "@modelcontextprotocol/sdk/shared/auth.js";
import {joinList} from "../src/auth/html.js";
import {BridgeAuthProvider} from "../src/auth/provider.js";
import {authRoutes} from "../src/auth/routes.js";
import {loadConfig} from "../src/config.js";
import {encrypt, randomToken} from "../src/crypto.js";
import {InfomaniakOidc} from "../src/infomaniak/oidc.js";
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

const CLIENT: OAuthClientInformationFull = {
    client_id: "client-a",
    redirect_uris: ["http://localhost:8000/callback"],
    client_name: "Test Client",
};

describe("BridgeAuthProvider", () => {
    it("invalidates prior access & refresh tokens after /auth/forget even if the user later re-enrols", async () => {
        const store = new SqliteStore(":memory:");
        const repo = new Repo(store);
        const oidc = new InfomaniakOidc("cid", "csecret", "http://localhost:3000/auth/infomaniak/callback");
        const provider = new BridgeAuthProvider(repo, oidc, cfg);
        await repo.putClient(CLIENT, 3600);

        const epoch1 = randomToken(16);
        await repo.putUser({id: "u1", email: "u1@example.com", apiTokenEnc: encrypt("tok-1", cfg.encryptionKey), enrolledAt: Date.now(), epoch: epoch1});
        const redirect = await provider.completeAuthorization(
            {
                id: "p1",
                clientId: CLIENT.client_id,
                redirectUri: CLIENT.redirect_uris[0],
                codeChallenge: "ch",
                scopes: [],
                oidcVerifier: "v",
                createdAt: Date.now(),
            },
            "u1",
            epoch1,
        );
        const code = new URL(redirect).searchParams.get("code")!;
        const tokensA = await provider.exchangeAuthorizationCode(CLIENT, code, undefined, CLIENT.redirect_uris[0]);

        // Works while enrolled
        const verified = await provider.verifyAccessToken(tokensA.access_token);
        assert.equal(verified.extra?.userId, "u1");

        // User visits /auth/forget
        await repo.delUser("u1");
        await assert.rejects(() => provider.verifyAccessToken(tokensA.access_token), /No Infomaniak API token enrolled/);

        // User later re-enrols on another client with a new epoch
        const epoch2 = randomToken(16);
        await repo.putUser({id: "u1", email: "u1@example.com", apiTokenEnc: encrypt("tok-2", cfg.encryptionKey), enrolledAt: Date.now(), epoch: epoch2});

        // Client A's old access token and 30-day refresh token MUST STILL fail
        await assert.rejects(() => provider.verifyAccessToken(tokensA.access_token), /No Infomaniak API token enrolled/);
        await assert.rejects(() => provider.exchangeRefreshToken(CLIENT, tokensA.refresh_token!), /revoked/);

        // A freshly authorized client under epoch2 succeeds
        const redirect2 = await provider.completeAuthorization(
            {
                id: "p2",
                clientId: CLIENT.client_id,
                redirectUri: CLIENT.redirect_uris[0],
                codeChallenge: "ch",
                scopes: [],
                oidcVerifier: "v",
                createdAt: Date.now(),
            },
            "u1",
            epoch2,
        );
        const code2 = new URL(redirect2).searchParams.get("code")!;
        const tokensB = await provider.exchangeAuthorizationCode(CLIENT, code2, undefined, CLIENT.redirect_uris[0]);
        assert.equal((await provider.verifyAccessToken(tokensB.access_token)).extra?.userId, "u1");

        await store.close();
    });

    it("consumes authorization codes atomically so concurrent exchanges cannot both succeed", async () => {
        const store = new SqliteStore(":memory:");
        const repo = new Repo(store);
        const oidc = new InfomaniakOidc("cid", "csecret", "http://localhost:3000/auth/infomaniak/callback");
        const provider = new BridgeAuthProvider(repo, oidc, cfg);
        await repo.putClient(CLIENT, 3600);
        const epoch = randomToken(16);
        await repo.putUser({id: "u2", apiTokenEnc: encrypt("tok", cfg.encryptionKey), enrolledAt: Date.now(), epoch});

        const redirect = await provider.completeAuthorization(
            {
                id: "p-atomic",
                clientId: CLIENT.client_id,
                redirectUri: CLIENT.redirect_uris[0],
                codeChallenge: "ch",
                scopes: [],
                oidcVerifier: "v",
                createdAt: Date.now(),
            },
            "u2",
            epoch,
        );
        const code = new URL(redirect).searchParams.get("code")!;
        const results = await Promise.allSettled([
            provider.exchangeAuthorizationCode(CLIENT, code, undefined, CLIENT.redirect_uris[0]),
            provider.exchangeAuthorizationCode(CLIENT, code, undefined, CLIENT.redirect_uris[0]),
        ]);
        assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
        assert.equal(results.filter((r) => r.status === "rejected").length, 1);
        await store.close();
    });

    it("validates RFC 8707 resource indicators against the bridge /mcp URL", async () => {
        const store = new SqliteStore(":memory:");
        const repo = new Repo(store);
        const oidc = new InfomaniakOidc("cid", "csecret", "http://localhost:3000/auth/infomaniak/callback");
        const provider = new BridgeAuthProvider(repo, oidc, cfg);

        let redirected = "";
        const fakeRes = {redirect: (_code: number, url: string) => (redirected = url)} as unknown as import("express").Response;
        await assert.rejects(
            () =>
                provider.authorize(
                    CLIENT,
                    {
                        redirectUri: CLIENT.redirect_uris[0],
                        codeChallenge: "ch",
                        resource: new URL("https://evil.example.com/mcp"),
                    },
                    fakeRes,
                ),
            /Unsupported resource/,
        );

        await provider.authorize(
            CLIENT,
            {
                redirectUri: CLIENT.redirect_uris[0],
                codeChallenge: "ch",
                resource: new URL("http://localhost:3000/mcp"),
            },
            fakeRes,
        );
        assert.ok(redirected.startsWith("https://login.infomaniak.com/authorize?"));
        await store.close();
    });
});

describe("authRoutes & HTML", () => {
    let store: SqliteStore;
    let repo: Repo;
    let baseUrl: string;
    let server: import("node:http").Server;
    const evictedUsers: string[] = [];

    before(async () => {
        store = new SqliteStore(":memory:");
        repo = new Repo(store);
        const oidc = new InfomaniakOidc("cid", "csecret", "http://localhost:3000/auth/infomaniak/callback");
        const provider = new BridgeAuthProvider(repo, oidc, cfg);
        const app = express();
        app.use(express.urlencoded({extended: false}));
        app.use(
            authRoutes({
                cfg,
                repo,
                oidc,
                provider,
                services: [ALL_SERVICES.mail, ALL_SERVICES.calendar, ALL_SERVICES.contact],
                onUserEvict: async (uid) => {
                    evictedUsers.push(uid);
                },
            }),
        );
        server = app.listen(0);
        const {port} = server.address() as AddressInfo;
        baseUrl = `http://127.0.0.1:${port}`;
    });

    after(async () => {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await store.close();
    });

    it("renders confirmation page with security headers on GET /auth/forget and only starts OIDC on POST", async () => {
        const getRes = await fetch(`${baseUrl}/auth/forget`, {redirect: "manual"});
        assert.equal(getRes.status, 200);
        assert.equal(getRes.headers.get("x-frame-options"), "DENY");
        assert.equal(getRes.headers.get("cache-control"), "no-store");
        assert.equal(getRes.headers.get("referrer-policy"), "no-referrer");
        assert.equal(getRes.headers.get("x-content-type-options"), "nosniff");
        assert.match(getRes.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
        const html = await getRes.text();
        assert.match(html, /<form method="post" action="\/auth\/forget">/);

        const postRes = await fetch(`${baseUrl}/auth/forget`, {method: "POST", redirect: "manual"});
        assert.equal(postRes.status, 302);
        const loc = postRes.headers.get("location") ?? "";
        assert.ok(loc.startsWith("https://login.infomaniak.com/authorize?"));
        const state = new URL(loc).searchParams.get("state")!;
        const pending = await repo.getPending(state);
        assert.equal(pending?.action, "forget");
    });

    it("uses password input on /auth/enrol, formats 3+ services cleanly, and offers replace-token link on /auth/consent", async () => {
        assert.equal(joinList(["A", "B", "C"]), "A, B, and C");
        assert.equal(joinList(["A", "B"]), "A and B");

        await repo.putClient(CLIENT, 3600);
        await repo.putUser({id: "u3", email: "u3@example.com", apiTokenEnc: encrypt("tok", cfg.encryptionKey), epoch: "e1"});
        await repo.putPending(
            {
                id: "sess1",
                clientId: CLIENT.client_id,
                redirectUri: CLIENT.redirect_uris[0],
                codeChallenge: "ch",
                scopes: [],
                oidcVerifier: "v",
                userId: "u3",
                createdAt: Date.now(),
            },
            300,
        );

        const enrolRes = await fetch(`${baseUrl}/auth/enrol?p=sess1&reason=scopes`);
        assert.equal(enrolRes.status, 200);
        const enrolHtml = await enrolRes.text();
        assert.match(enrolHtml, /type="password"/);
        assert.match(enrolHtml, /Mail \(kMail\), Calendar, and Contacts/);
        assert.match(enrolHtml, /doesn&#39;t have access to all services/);

        const consentRes = await fetch(`${baseUrl}/auth/consent?p=sess1`);
        assert.equal(consentRes.status, 200);
        const consentHtml = await consentRes.text();
        assert.match(consentHtml, /\/auth\/enrol\?p=sess1&amp;reason=replace/);
        assert.match(consentHtml, /Mail \(kMail\), Calendar, and Contacts/);
    });
});
