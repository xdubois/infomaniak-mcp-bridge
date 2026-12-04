import {isIPv4, isIPv6} from "node:net";
import {z} from "zod";

const csv = (s: string) => s.split(",").map((x) => x.trim()).filter(Boolean);
const EXPRESS_PROXY_KEYWORDS = new Set(["loopback", "linklocal", "uniquelocal"]);

/** Validates one Express `trust proxy` entry: a proxy-addr keyword, IPv4/IPv6 address, or CIDR. */
function isValidProxyEntry(token: string): boolean {
    if (EXPRESS_PROXY_KEYWORDS.has(token.toLowerCase())) return true;
    const parts = token.split("/");
    if (parts.length > 2) return false;
    const [ip, prefix] = parts;
    if (prefix === undefined) return isIPv4(ip) || isIPv6(ip);
    if (!/^\d+$/.test(prefix)) return false;
    const bits = Number(prefix);
    if (isIPv4(ip)) return bits >= 0 && bits <= 32;
    if (isIPv6(ip)) return bits >= 0 && bits <= 128;
    return false;
}

/** Express "trust proxy": false, a hop count (true = 1), or a comma list of IPs/CIDRs / Express keywords. */
const trustProxy = z
    .string()
    .default("false")
    .transform((s, ctx): false | number | string => {
        const raw = s.trim();
        const v = raw.toLowerCase();
        if (["", "0", "false", "no"].includes(v)) return false;
        if (["1", "true", "yes"].includes(v)) return 1;
        if (/^\d+$/.test(v)) return Number(v);
        const entries = csv(raw);
        if (entries.length > 0 && entries.every(isValidProxyEntry)) {
            return entries.join(", ");
        }
        ctx.addIssue({
            code: "custom",
            message: `"${raw}" is not a valid value; use true/false, a hop count, or comma-separated IPs/CIDRs / Express keywords (loopback, linklocal, uniquelocal)`,
        });
        return z.NEVER;
    });

const EnvSchema = z.object({
    /** Externally reachable base URL of this bridge (what MCP clients talk to). */
    PUBLIC_URL: z
        .url()
        .refine(
            (u) => {
                const {protocol} = new URL(u);
                return protocol === "http:" || protocol === "https:";
            },
            {message: "must use http:// or https://"},
        )
        .default("http://localhost:3000"),
    PORT: z.coerce.number().int().positive().default(3000),
    /**
     * Behind a reverse proxy / ingress: how many proxy hops set X-Forwarded-* (true = 1, e.g. Traefik alone;
     * 2 when an L7 load balancer in front of it also appends X-Forwarded-For), or CIDRs. Drives the
     * per-client-IP rate limits on the OAuth and auth endpoints.
     */
    TRUST_PROXY: trustProxy,

    /** Infomaniak OAuth application (Manager > Applications). SSO only. */
    INFOMANIAK_CLIENT_ID: z.string().min(1),
    INFOMANIAK_CLIENT_SECRET: z.string().min(1),

    /** 32 random bytes, base64 (`openssl rand -base64 32`). Encrypts stored Infomaniak API tokens. */
    BRIDGE_ENCRYPTION_KEY: z.string().min(1),

    STORE: z.enum(["sqlite", "redis"]).default("sqlite"),
    SQLITE_PATH: z.string().default("./data/bridge.sqlite"),
    REDIS_URL: z.string().optional(),

    /** Which Infomaniak products the bridge exposes as MCP tools (see src/services/registry.ts). */
    ENABLED_SERVICES: z.string().default("mail,calendar").transform(csv),
    /** Optional extra guard: only these email domains may sign in (the Infomaniak app can also restrict to your org). */
    ALLOWED_EMAIL_DOMAINS: z.string().default("").transform(csv),

    /** Idle seconds before a user's upstream server process is stopped; max processes per replica. */
    PROCESS_IDLE_TTL: z.coerce.number().int().positive().default(600),
    MAX_PROCESSES: z.coerce.number().int().positive().default(20),

    ACCESS_TOKEN_TTL: z.coerce.number().int().positive().default(3600),
    REFRESH_TOKEN_TTL: z.coerce.number().int().positive().default(30 * 24 * 3600),
    /** Dynamically registered clients expire after this long without issuing tokens (never below REFRESH_TOKEN_TTL). */
    CLIENT_TTL: z.coerce.number().int().positive().default(90 * 24 * 3600),
});

export type Config = z.infer<typeof EnvSchema> & {
    publicUrl: URL;
    encryptionKey: Buffer;
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
    const parsed = EnvSchema.safeParse(env);
    if (!parsed.success) {
        const issues = parsed.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`).join("\n");
        throw new Error(`Invalid configuration:\n${issues}\n(see .env.example)`);
    }
    const cfg = parsed.data;
    const trimmedKey = cfg.BRIDGE_ENCRYPTION_KEY.trim();
    const key = Buffer.from(trimmedKey, "base64");
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(trimmedKey) || key.length !== 32) {
        throw new Error("BRIDGE_ENCRYPTION_KEY must be 32 bytes, base64-encoded (openssl rand -base64 32)");
    }
    return {...cfg, publicUrl: new URL(cfg.PUBLIC_URL), encryptionKey: key};
}
