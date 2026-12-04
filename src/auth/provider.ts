import type {Response} from "express";
import type {OAuthRegisteredClientsStore} from "@modelcontextprotocol/sdk/server/auth/clients.js";
import {InvalidGrantError, InvalidScopeError, InvalidTargetError, InvalidTokenError} from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type {AuthorizationParams, OAuthServerProvider} from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type {AuthInfo} from "@modelcontextprotocol/sdk/server/auth/types.js";
import type {OAuthClientInformationFull, OAuthTokenRevocationRequest, OAuthTokens} from "@modelcontextprotocol/sdk/shared/auth.js";
import type {Config} from "../config.js";
import {randomToken, s256Challenge, sha256} from "../crypto.js";
import type {InfomaniakOidc} from "../infomaniak/oidc.js";
import type {PendingAuthorize, Repo, User} from "../store/repo.js";

export const PENDING_TTL = 10 * 60; // user has 10 min to sign in + enrol
const CODE_TTL = 5 * 60;
/** RFC 6749 §10.4: tolerate a refresh replayed right after rotation (client retry after a network blip). */
const ROTATION_GRACE_SEC = 60;

const nowSec = () => Math.floor(Date.now() / 1000);

function normalizeResource(u: URL | string): string {
    const parsed = typeof u === "string" ? new URL(u) : u;
    return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}${parsed.search}`;
}

function resourceMatches(candidate: URL | string, expected: URL | string): boolean {
    try {
        return normalizeResource(candidate) === normalizeResource(expected);
    } catch {
        return false;
    }
}

/** True if the user is still enrolled and the token/code belongs to their current enrolment epoch. */
function isActiveSession(user: User | undefined, recordEpoch: string | undefined): user is User & {apiTokenEnc: string} {
    if (!user?.apiTokenEnc) return false;
    if (user.epoch && recordEpoch !== user.epoch) return false;
    return true;
}

/**
 * The bridge is the OAuth 2.1 authorization server that MCP clients (claude.ai) talk to.
 *
 * authorize()  -> park the request, send the user to Infomaniak OIDC (identity only)
 * callback     -> src/auth/routes.ts: identity -> (enrol API token if needed) -> completeAuthorization()
 * token        -> opaque access/refresh tokens, stored hashed, bound to an Infomaniak user + epoch
 * verify       -> AuthInfo.extra.userId lets the MCP endpoint load that user's API token
 */
export class BridgeAuthProvider implements OAuthServerProvider {
    private readonly mcpUrl: URL;

    constructor(
        private readonly repo: Repo,
        private readonly oidc: InfomaniakOidc,
        private readonly cfg: Config,
        mcpUrl?: URL,
    ) {
        this.mcpUrl = mcpUrl ?? new URL("/mcp", cfg.publicUrl);
    }

    get clientsStore(): OAuthRegisteredClientsStore {
        return {
            getClient: (clientId) => this.repo.getClient(clientId),
            // The SDK's registration handler generates client_id (+ secret) before calling us.
            registerClient: async (client) => {
                const full = client as OAuthClientInformationFull;
                await this.repo.putClient(full, this.clientTtl);
                return full;
            },
        };
    }

    /** Registrations expire unless they keep issuing tokens; never shorter than a refresh token's life. */
    private get clientTtl(): number {
        return Math.max(this.cfg.CLIENT_TTL, this.cfg.REFRESH_TOKEN_TTL);
    }

    async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
        if (params.resource && !resourceMatches(params.resource, this.mcpUrl)) {
            throw new InvalidTargetError(`Unsupported resource; expected ${this.mcpUrl.href}`);
        }
        const pending: PendingAuthorize = {
            id: randomToken(32),
            clientId: client.client_id,
            redirectUri: params.redirectUri,
            codeChallenge: params.codeChallenge,
            state: params.state,
            scopes: params.scopes ?? [],
            resource: params.resource?.href,
            oidcVerifier: randomToken(48),
            createdAt: Date.now(),
        };
        await this.repo.putPending(pending, PENDING_TTL);
        res.redirect(302, this.oidc.authorizeUrl({state: pending.id, codeChallenge: s256Challenge(pending.oidcVerifier)}));
    }

    /** Called by routes once the user is signed in AND has an API token on file. */
    async completeAuthorization(pending: PendingAuthorize, userId: string, userEpoch?: string): Promise<string> {
        const code = randomToken(32);
        await this.repo.putCode(
            sha256(code),
            {
                clientId: pending.clientId,
                userId,
                userEpoch,
                redirectUri: pending.redirectUri,
                codeChallenge: pending.codeChallenge,
                scopes: pending.scopes,
                resource: pending.resource,
            },
            CODE_TTL,
        );
        await this.repo.delPending(pending.id);
        const url = new URL(pending.redirectUri);
        url.searchParams.set("code", code);
        if (pending.state) url.searchParams.set("state", pending.state);
        return url.href;
    }

    async challengeForAuthorizationCode(client: OAuthClientInformationFull, authorizationCode: string): Promise<string> {
        const rec = await this.repo.getCode(sha256(authorizationCode));
        if (!rec || rec.clientId !== client.client_id) throw new InvalidGrantError("Unknown authorization code");
        return rec.codeChallenge;
    }

    async exchangeAuthorizationCode(
        client: OAuthClientInformationFull,
        authorizationCode: string,
        _codeVerifier?: string,
        redirectUri?: string,
        resource?: URL,
    ): Promise<OAuthTokens> {
        // Atomic get-and-delete (Redis GETDEL / synchronous SQLite) prevents concurrent replay of a single-use code.
        const rec = await this.repo.takeCode(sha256(authorizationCode));
        if (!rec || rec.clientId !== client.client_id) throw new InvalidGrantError("Unknown authorization code");
        if (redirectUri !== undefined && redirectUri !== rec.redirectUri) throw new InvalidGrantError("redirect_uri mismatch");
        if (resource && !resourceMatches(resource, rec.resource ?? this.mcpUrl)) throw new InvalidGrantError("resource mismatch");
        const user = await this.repo.getUser(rec.userId);
        if (!isActiveSession(user, rec.userEpoch)) throw new InvalidGrantError("User session was revoked");
        return this.issueTokens(rec.userId, client.client_id, rec.scopes, rec.resource, user.epoch ?? rec.userEpoch);
    }

    async exchangeRefreshToken(
        client: OAuthClientInformationFull,
        refreshToken: string,
        scopes?: string[],
        resource?: URL,
    ): Promise<OAuthTokens> {
        const hash = sha256(refreshToken);
        const rec = await this.repo.getToken(hash);
        if (!rec || (rec.kind !== "refresh" && rec.kind !== "rotated") || rec.clientId !== client.client_id || rec.expiresAt <= nowSec()) {
            throw new InvalidGrantError("Invalid refresh token");
        }
        // RFC 6749 §6: a refresh may narrow the grant, never widen it; the resource stays the same.
        if (scopes?.some((s) => !rec.scopes.includes(s))) throw new InvalidScopeError("Requested scope exceeds the original grant");
        if (resource && !resourceMatches(resource, rec.resource ?? this.mcpUrl)) throw new InvalidGrantError("resource mismatch");
        const user = await this.repo.getUser(rec.userId);
        if (!isActiveSession(user, rec.userEpoch)) {
            await this.repo.delToken(hash);
            if (rec.pairHash) await this.repo.delToken(rec.pairHash);
            throw new InvalidGrantError("User session was revoked; reconnect the connector");
        }
        if (rec.kind === "rotated") {
            // Replay of a token we already rotated, within the grace window: re-issue the same grant
            // instead of failing the client's retry. Outside the window the record has expired.
            return this.issueTokens(rec.userId, client.client_id, scopes ?? rec.scopes, rec.resource, user.epoch ?? rec.userEpoch);
        }
        // Rotate: the old refresh token becomes a short-lived replay marker and its access token dies.
        await this.repo.putToken(hash, {...rec, kind: "rotated", expiresAt: nowSec() + ROTATION_GRACE_SEC}, ROTATION_GRACE_SEC);
        if (rec.pairHash) await this.repo.delToken(rec.pairHash);
        return this.issueTokens(rec.userId, client.client_id, scopes ?? rec.scopes, rec.resource, user.epoch ?? rec.userEpoch);
    }

    async verifyAccessToken(token: string): Promise<AuthInfo> {
        const rec = await this.repo.getToken(sha256(token));
        if (!rec || rec.kind !== "access") throw new InvalidTokenError("Invalid access token");
        if (rec.expiresAt <= nowSec()) throw new InvalidTokenError("Access token expired");
        if (rec.resource && !resourceMatches(rec.resource, this.mcpUrl)) {
            throw new InvalidTokenError("Access token was issued for a different resource");
        }
        const user = await this.repo.getUser(rec.userId);
        if (!isActiveSession(user, rec.userEpoch)) {
            throw new InvalidTokenError("No Infomaniak API token enrolled; reconnect the connector");
        }
        return {
            token,
            clientId: rec.clientId,
            scopes: rec.scopes,
            expiresAt: rec.expiresAt,
            resource: rec.resource ? new URL(rec.resource) : undefined,
            extra: {userId: rec.userId},
        };
    }

    async revokeToken(client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
        const hash = sha256(request.token);
        const rec = await this.repo.getToken(hash);
        if (!rec || rec.clientId !== client.client_id) return;
        await this.repo.delToken(hash);
        if (rec.pairHash) await this.repo.delToken(rec.pairHash);
    }

    private async issueTokens(userId: string, clientId: string, scopes: string[], resource?: string, userEpoch?: string): Promise<OAuthTokens> {
        const access = randomToken(32);
        const refresh = randomToken(32);
        const accessHash = sha256(access);
        const now = nowSec();
        const base = {clientId, userId, userEpoch, scopes, resource};
        await this.repo.putToken(accessHash, {...base, kind: "access", expiresAt: now + this.cfg.ACCESS_TOKEN_TTL}, this.cfg.ACCESS_TOKEN_TTL);
        await this.repo.putToken(
            sha256(refresh),
            {...base, kind: "refresh", expiresAt: now + this.cfg.REFRESH_TOKEN_TTL, pairHash: accessHash},
            this.cfg.REFRESH_TOKEN_TTL,
        );
        await this.repo.touchClient(clientId, this.clientTtl);
        return {
            access_token: access,
            token_type: "bearer",
            expires_in: this.cfg.ACCESS_TOKEN_TTL,
            refresh_token: refresh,
            scope: scopes.length ? scopes.join(" ") : undefined,
        };
    }
}
