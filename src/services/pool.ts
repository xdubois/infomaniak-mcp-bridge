import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {getDefaultEnvironment, StdioClientTransport} from "@modelcontextprotocol/sdk/client/stdio.js";
import type {Tool} from "@modelcontextprotocol/sdk/types.js";
import {sha256} from "../crypto.js";
import {serverEntrypoint, serviceEnv, type Service} from "./registry.js";

export interface PooledServer {
    key: string;
    service: Service;
    userId: string;
    client: Client;
    lastUsed: number;
    tools?: Promise<Tool[]>;
    toolsCachedAt?: number;
}

interface PoolRecord {
    key: string;
    userId: string;
    promise: Promise<PooledServer>;
    server?: PooledServer;
    lastUsed: number;
}

const TOOLS_CACHE_MS = 5 * 60 * 1000;
const DEFAULT_CONNECT_TIMEOUT_MS = 30_000;

export interface ProcessPoolOptions {
    idleTtlSec: number;
    max: number;
    version: string;
    connectTimeoutMs?: number;
    /** Optional factory override for unit tests; defaults to spawning the official stdio package. */
    createClient?: (service: Service, userId: string, apiToken: string) => Promise<Client>;
}

/**
 * Keeps one official MCP server process per (user, service, token) alive while it is being
 * used, and reaps it after `idleTtlSec`. Purely a per-replica cache: the HTTP side is
 * stateless, so any replica can spawn its own copy on demand.
 */
export class ProcessPool {
    private readonly entries = new Map<string, PoolRecord>();
    private readonly reaper: NodeJS.Timeout;
    private readonly connectTimeoutMs: number;

    constructor(private readonly opts: ProcessPoolOptions) {
        this.connectTimeoutMs = opts.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
        this.reaper = setInterval(() => void this.reap(), 30_000);
        this.reaper.unref();
    }

    get size(): number {
        return this.entries.size;
    }

    async acquire(service: Service, userId: string, apiToken: string): Promise<PooledServer> {
        const key = `${userId}:${service.name}:${sha256(apiToken).slice(0, 16)}`;
        let record = this.entries.get(key);
        if (!record) {
            // Evict synchronously before inserting so concurrent acquires for the same key
            // share one spawn and parallel spawns never overshoot opts.max.
            while (this.entries.size >= this.opts.max) {
                if (!this.evictOldestSync()) break;
            }
            const created: PoolRecord = {key, userId, lastUsed: Date.now(), promise: undefined as unknown as Promise<PooledServer>};
            created.promise = this.spawn(created, service, userId, apiToken);
            this.entries.set(key, created);
            created.promise.catch(() => {
                if (this.entries.get(key) === created) this.entries.delete(key);
            });
            record = created;
        }
        record.lastUsed = Date.now();
        const entry = await record.promise;
        record.lastUsed = Date.now();
        entry.lastUsed = record.lastUsed;
        return entry;
    }

    /** tools/list of the upstream server, cached per process for a few minutes. */
    listTools(entry: PooledServer): Promise<Tool[]> {
        const now = Date.now();
        if (!entry.tools || !entry.toolsCachedAt || now - entry.toolsCachedAt >= TOOLS_CACHE_MS) {
            const p = entry.client.listTools().then((r) => r.tools);
            entry.tools = p;
            entry.toolsCachedAt = now;
            p.catch(() => {
                if (entry.tools === p) {
                    entry.tools = undefined;
                    entry.toolsCachedAt = undefined;
                }
            });
        }
        return entry.tools;
    }

    /** Evicts and closes a single pooled entry (e.g. after a tool timeout or transport error). */
    async evict(key: string): Promise<void> {
        const record = this.entries.get(key);
        if (!record) return;
        this.entries.delete(key);
        await this.closeRecord(record);
    }

    /** Evicts and closes every pooled process belonging to a user (e.g. on /auth/forget or token rotation). */
    async evictUser(userId: string): Promise<void> {
        const victims: PoolRecord[] = [];
        for (const [key, record] of this.entries) {
            if (record.userId === userId) {
                this.entries.delete(key);
                victims.push(record);
            }
        }
        await Promise.all(victims.map((r) => this.closeRecord(r)));
    }

    private async connectDefault(service: Service, userId: string, apiToken: string): Promise<Client> {
        const transport = new StdioClientTransport({
            command: process.execPath,
            args: [serverEntrypoint(service)],
            // Only a sanitised base environment, the service's deployment settings (team, drive id)
            // and the one token: never the bridge's own secrets.
            env: {...getDefaultEnvironment(), ...serviceEnv(service), [service.tokenEnv]: apiToken},
            stderr: "pipe",
        });
        transport.stderr?.on("data", (chunk: Buffer) => {
            for (const line of chunk.toString().split("\n")) {
                if (line.trim()) console.warn(`[upstream ${service.name} user=${userId}] ${line}`);
            }
        });
        const client = new Client({name: "infomaniak-mcp-bridge", version: this.opts.version});
        try {
            await client.connect(transport, {timeout: this.connectTimeoutMs});
        } catch (e) {
            await transport.close().catch(() => undefined);
            throw e;
        }
        return client;
    }

    private async spawn(record: PoolRecord, service: Service, userId: string, apiToken: string): Promise<PooledServer> {
        const started = Date.now();
        const client = this.opts.createClient
            ? await this.opts.createClient(service, userId, apiToken)
            : await this.connectDefault(service, userId, apiToken);
        if (this.entries.get(record.key) !== record) {
            // Evicted or closed while starting up: tear down immediately instead of leaking the process.
            await client.close().catch(() => undefined);
            throw new Error(`Upstream ${service.name} was evicted before startup finished`);
        }
        const entry: PooledServer = {key: record.key, service, userId, client, lastUsed: record.lastUsed};
        record.server = entry;
        client.onclose = () => {
            if (this.entries.get(record.key) === record) this.entries.delete(record.key);
        };
        client.onerror = (e) => console.error(`[upstream ${service.name} user=${userId}] ${e.message}`);
        console.info(`[pool] spawned ${service.pkg} for user ${userId} in ${Date.now() - started}ms (pool size ${this.entries.size})`);
        return entry;
    }

    private async reap(): Promise<void> {
        const cutoff = Date.now() - this.opts.idleTtlSec * 1000;
        const expired: PoolRecord[] = [];
        for (const [key, record] of this.entries) {
            if (record.server && record.lastUsed < cutoff) {
                this.entries.delete(key);
                expired.push(record);
            }
        }
        await Promise.all(expired.map((r) => this.closeRecord(r)));
    }

    /** Picks the least-recently-used entry (preferring settled ones), removes it immediately, and closes asynchronously. */
    private evictOldestSync(): boolean {
        let oldestSettled: PoolRecord | undefined;
        let oldestAny: PoolRecord | undefined;
        for (const record of this.entries.values()) {
            if (!oldestAny || record.lastUsed < oldestAny.lastUsed) oldestAny = record;
            if (record.server && (!oldestSettled || record.lastUsed < oldestSettled.lastUsed)) oldestSettled = record;
        }
        const victim = oldestSettled ?? oldestAny;
        if (!victim) return false;
        this.entries.delete(victim.key);
        void this.closeRecord(victim);
        return true;
    }

    private async closeRecord(record: PoolRecord): Promise<void> {
        const server = record.server ?? (await record.promise.catch(() => undefined));
        if (server) await server.client.close().catch(() => undefined);
    }

    async closeAll(): Promise<void> {
        clearInterval(this.reaper);
        const all = [...this.entries.values()];
        this.entries.clear();
        await Promise.all(all.map((r) => this.closeRecord(r)));
    }
}
