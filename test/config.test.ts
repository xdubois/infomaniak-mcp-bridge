import assert from "node:assert/strict";
import {randomBytes} from "node:crypto";
import {describe, it} from "node:test";
import {loadConfig} from "../src/config.js";
import {apiProbe} from "../src/infomaniak/api.js";
import {resolveServices} from "../src/services/registry.js";

const VALID_KEY = randomBytes(32).toString("base64");
const BASE_ENV: NodeJS.ProcessEnv = {
    INFOMANIAK_CLIENT_ID: "cid",
    INFOMANIAK_CLIENT_SECRET: "csecret",
    BRIDGE_ENCRYPTION_KEY: VALID_KEY,
};

describe("loadConfig", () => {
    it("defaults TRUST_PROXY to false when unset", () => {
        const cfg = loadConfig({...BASE_ENV});
        assert.equal(cfg.TRUST_PROXY, false);
        assert.equal(cfg.publicUrl.href, "http://localhost:3000/");
    });

    it("parses TRUST_PROXY booleans, hop counts, CIDRs, IPv6, and comma-separated lists", () => {
        assert.equal(loadConfig({...BASE_ENV, TRUST_PROXY: "true"}).TRUST_PROXY, 1);
        assert.equal(loadConfig({...BASE_ENV, TRUST_PROXY: "false"}).TRUST_PROXY, false);
        assert.equal(loadConfig({...BASE_ENV, TRUST_PROXY: "2"}).TRUST_PROXY, 2);
        assert.equal(loadConfig({...BASE_ENV, TRUST_PROXY: "loopback"}).TRUST_PROXY, "loopback");
        assert.equal(
            loadConfig({...BASE_ENV, TRUST_PROXY: "10.0.0.0/8, 172.16.0.0/12, fd00::/8, loopback"}).TRUST_PROXY,
            "10.0.0.0/8, 172.16.0.0/12, fd00::/8, loopback",
        );
    });

    it("rejects invalid TRUST_PROXY values (including fake Express keywords) via aggregated Zod issues", () => {
        for (const bad of ["on", "uniquelocalv4", "uniquelocalv6", "999.0.0.1/8", "10.0.0.0/33", "fd00::/129", "10.0.0.1/abc"]) {
            assert.throws(
                () => loadConfig({...BASE_ENV, TRUST_PROXY: bad}),
                (err: unknown) => err instanceof Error && err.message.includes("Invalid configuration:") && err.message.includes("TRUST_PROXY"),
                `Expected TRUST_PROXY=${bad} to fail`,
            );
        }
        // Multiple issues reported together (not short-circuited by an uncaught throw inside transform)
        assert.throws(
            () => loadConfig({TRUST_PROXY: "on", BRIDGE_ENCRYPTION_KEY: VALID_KEY}),
            (err: unknown) =>
                err instanceof Error &&
                err.message.includes("TRUST_PROXY") &&
                err.message.includes("INFOMANIAK_CLIENT_ID") &&
                err.message.includes("INFOMANIAK_CLIENT_SECRET"),
        );
    });

    it("rejects non-http(s) PUBLIC_URL and malformed BRIDGE_ENCRYPTION_KEY", () => {
        assert.throws(() => loadConfig({...BASE_ENV, PUBLIC_URL: "ftp://bridge.example.com"}), /http:\/\/ or https:\/\//);
        assert.throws(() => loadConfig({...BASE_ENV, BRIDGE_ENCRYPTION_KEY: `${VALID_KEY}!!!`}), /32 bytes/);
    });
});

describe("resolveServices", () => {
    it("deduplicates repeated service names", () => {
        const services = resolveServices(["mail", "calendar", "mail"]);
        assert.deepEqual(
            services.map((s) => s.name),
            ["mail", "calendar"],
        );
    });
});

describe("apiProbe", () => {
    it("rejects HTTP 200 responses that are not valid JSON (e.g. HTML login pages)", async () => {
        const origFetch = globalThis.fetch;
        globalThis.fetch = (async () => new Response("<html>login</html>", {status: 200, headers: {"Content-Type": "text/html"}})) as typeof fetch;
        try {
            await assert.rejects(() => apiProbe("https://example.invalid/probe", "tok"), /unexpected non-JSON response/);
        } finally {
            globalThis.fetch = origFetch;
        }
    });
});
