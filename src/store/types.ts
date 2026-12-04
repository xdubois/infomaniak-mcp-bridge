/**
 * Namespaced key-value store with optional TTL. Deliberately tiny so a Redis
 * implementation is `SET ns:id json EX ttl` / `GET` / `GETDEL` / `DEL` (see src/store/index.ts).
 */
export interface Store {
    get<T>(ns: string, id: string): Promise<T | undefined>;
    /** Atomically fetches and deletes the value (used for single-use authorization codes). */
    take<T>(ns: string, id: string): Promise<T | undefined>;
    set<T>(ns: string, id: string, value: T, ttlSeconds?: number): Promise<void>;
    del(ns: string, id: string): Promise<void>;
    /** Throws if the backing store is unreachable or unhealthy. */
    ping(): Promise<void>;
    close(): Promise<void>;
}
