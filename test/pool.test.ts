import assert from "node:assert/strict";
import {describe, it} from "node:test";
import type {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {ProcessPool} from "../src/services/pool.js";
import {ALL_SERVICES} from "../src/services/registry.js";
import {SqliteStore} from "../src/store/sqlite.js";

function makeFakeClient(opts: {onClose?: () => void; listTools?: () => Promise<{tools: Array<{name: string; inputSchema: {type: "object"}}>} >} = {}) {
    let closed = false;
    const client = {
        onclose: undefined as (() => void) | undefined,
        onerror: undefined as ((e: Error) => void) | undefined,
        listTools: opts.listTools ?? (async () => ({tools: [{name: "mail_test", inputSchema: {type: "object" as const}}]})),
        close: async () => {
            if (closed) return;
            closed = true;
            opts.onClose?.();
            client.onclose?.();
        },
    };
    return {client: client as unknown as Client, isClosed: () => closed};
}

describe("ProcessPool", () => {
    it("deduplicates concurrent acquires for the same key at capacity and never overshoots max", async () => {
        let spawns = 0;
        let closedCount = 0;
        const pool = new ProcessPool({
            idleTtlSec: 60,
            max: 1,
            version: "test",
            createClient: async () => {
                spawns++;
                await new Promise((r) => setTimeout(r, 25));
                return makeFakeClient({onClose: () => closedCount++}).client;
            },
        });

        // Two simultaneous acquires for the same (user, service, token) share one spawn
        const [a, b] = await Promise.all([
            pool.acquire(ALL_SERVICES.mail, "u1", "tok1"),
            pool.acquire(ALL_SERVICES.mail, "u1", "tok1"),
        ]);
        assert.equal(a, b);
        assert.equal(spawns, 1);
        assert.equal(pool.size, 1);

        // Acquiring another user evicts u1 synchronously so pool stays at max=1
        const c = await pool.acquire(ALL_SERVICES.mail, "u2", "tok2");
        assert.equal(c.userId, "u2");
        assert.equal(pool.size, 1);
        assert.equal(closedCount, 1);

        await pool.closeAll();
        assert.equal(pool.size, 0);
        assert.equal(closedCount, 2);
    });

    it("does not let an evicted process's late onclose delete its replacement entry", async () => {
        const created: Array<{client: Client; triggerClose: () => void}> = [];
        const pool = new ProcessPool({
            idleTtlSec: 60,
            max: 5,
            version: "test",
            createClient: async () => {
                let onclose: (() => void) | undefined;
                const client = {
                    get onclose() {
                        return onclose;
                    },
                    set onclose(fn: (() => void) | undefined) {
                        onclose = fn;
                    },
                    onerror: undefined,
                    // Simulate delayed close callback firing after a replacement is already inserted
                    close: async () => undefined,
                } as unknown as Client;
                created.push({client, triggerClose: () => onclose?.()});
                return client;
            },
        });

        const first = await pool.acquire(ALL_SERVICES.mail, "u1", "tok1");
        await pool.evict(first.key);
        const second = await pool.acquire(ALL_SERVICES.mail, "u1", "tok1");
        assert.notEqual(first, second);
        assert.equal(pool.size, 1);

        // Late onclose from the evicted first process must NOT remove the live second entry
        created[0].triggerClose();
        assert.equal(pool.size, 1);
        const again = await pool.acquire(ALL_SERVICES.mail, "u1", "tok1");
        assert.equal(again, second);

        await pool.closeAll();
    });

    it("evicts all processes for a user and handles rejected spawns in closeAll", async () => {
        let closed = 0;
        let shouldFail = false;
        const pool = new ProcessPool({
            idleTtlSec: 60,
            max: 5,
            version: "test",
            createClient: async () => {
                if (shouldFail) {
                    await new Promise((r) => setTimeout(r, 20));
                    throw new Error("boom");
                }
                return makeFakeClient({onClose: () => closed++}).client;
            },
        });

        await pool.acquire(ALL_SERVICES.mail, "u1", "tok1");
        await pool.acquire(ALL_SERVICES.calendar, "u1", "tok1");
        await pool.acquire(ALL_SERVICES.mail, "u2", "tok2");
        assert.equal(pool.size, 3);

        await pool.evictUser("u1");
        assert.equal(closed, 2);
        assert.equal(pool.size, 1);

        // Start a failing spawn and call closeAll concurrently — must not throw
        shouldFail = true;
        const failing = pool.acquire(ALL_SERVICES.contact, "u3", "tok3").catch(() => undefined);
        await pool.closeAll();
        await failing;
        assert.equal(pool.size, 0);
        assert.equal(closed, 3);
    });
});

describe("SqliteStore", () => {
    it("supports atomic take(), ping(), and zero-TTL deletion", async () => {
        const store = new SqliteStore(":memory:");
        await store.ping();
        await store.set("code", "k1", {ok: true}, 60);
        assert.deepEqual(await store.take("code", "k1"), {ok: true});
        assert.equal(await store.take("code", "k1"), undefined);

        await store.set("token", "k2", {x: 1}, 60);
        await store.set("token", "k2", {x: 1}, 0);
        assert.equal(await store.get("token", "k2"), undefined);
        await store.close();
    });
});
