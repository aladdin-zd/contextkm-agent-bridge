import { BRAND_CSS, BRAND_MARK, FAVICON_LINK, MAKER_LINK } from "./brand.js";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { Response } from "express";
import type { OAuthRegisteredClientsStore } from "@modelcontextprotocol/sdk/server/auth/clients.js";
import type { AuthorizationParams, OAuthServerProvider } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import { InvalidGrantError, InvalidRequestError, InvalidTokenError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { OAuthClientInformationFull, OAuthTokenRevocationRequest, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { checkResourceAllowed, resourceUrlFromServerUrl } from "@modelcontextprotocol/sdk/shared/auth-utils.js";
import type { AppConfig } from "./config.js";
import type { BridgeDeviceRecord, OAuthTokenKind, OAuthTokenRecord } from "./types.js";

const CODE_TTL_MS = 5 * 60 * 1000;

/** Redirect hosts used by Gemini custom apps (Google Connected Apps OAuth). */
export const GOOGLE_OAUTH_REDIRECT_HOSTS = [
  "oauth-redirect.googleusercontent.com",
  "oauth-redirect-sandbox.googleusercontent.com",
  "oauth-redirect-test.googleusercontent.com",
] as const;

export function isGoogleClient(client: Pick<OAuthClientInformationFull, "redirect_uris"> | undefined): boolean {
  if (!client) return false;
  return client.redirect_uris.some((uri) => {
    const host = urlHost(String(uri));
    return host !== undefined && (GOOGLE_OAUTH_REDIRECT_HOSTS as readonly string[]).includes(host);
  });
}

type CodeRecord = {
  clientId: string;
  params: AuthorizationParams;
  expiresAtMs: number;
  userId?: string;
  deviceId?: string;
};

type OAuthTokenPersistence = {
  saveOAuthToken(kind: OAuthTokenKind, tokenHash: string, token: OAuthTokenRecord): void;
  getOAuthToken(kind: OAuthTokenKind, tokenHash: string): OAuthTokenRecord | undefined;
  deleteOAuthToken(tokenHash: string): void;
  deleteExpiredOAuthTokens(nowSeconds: number): void;
};

/** Used when no store is given; tokens then live only as long as the process. */
class InMemoryTokenStore implements OAuthTokenPersistence {
  private readonly tokens = new Map<string, OAuthTokenRecord>();

  saveOAuthToken(kind: OAuthTokenKind, tokenHash: string, token: OAuthTokenRecord): void {
    this.tokens.set(`${kind}:${tokenHash}`, token);
  }

  getOAuthToken(kind: OAuthTokenKind, tokenHash: string): OAuthTokenRecord | undefined {
    return this.tokens.get(`${kind}:${tokenHash}`);
  }

  deleteOAuthToken(tokenHash: string): void {
    this.tokens.delete(`access:${tokenHash}`);
    this.tokens.delete(`refresh:${tokenHash}`);
  }

  deleteExpiredOAuthTokens(nowSeconds: number): void {
    for (const [key, token] of this.tokens) if (token.expiresAt < nowSeconds) this.tokens.delete(key);
  }
}

type OAuthClientPersistence = Partial<OAuthTokenPersistence> & {
  getOAuthClient(clientId: string): OAuthClientInformationFull | undefined;
  saveOAuthClient(client: OAuthClientInformationFull): void;
  markOAuthClientApproved?(clientId: string): void;
  completeDevicePairing?(codeHash: string): BridgeDeviceRecord;
  getDevice?(id: string): BridgeDeviceRecord | undefined;
  addAuditEvent?(input: { userId?: string | null; deviceId?: string | null; event: string; payload: unknown }): void;
};

type AuthLogger = (event: string, fields: Record<string, unknown>) => void;

const MAX_CACHED_CLIENTS = 1000;
const MAX_CLIENT_BYTES = 4096;

export class InMemoryClientStore implements OAuthRegisteredClientsStore {
  private readonly clients = new Map<string, OAuthClientInformationFull>();

  constructor(
    private readonly allowedRedirectHosts: string[],
    private readonly persistence?: OAuthClientPersistence,
    private readonly log: AuthLogger = () => undefined,
  ) {}

  getClient(clientId: string): OAuthClientInformationFull | undefined {
    const cached = this.clients.get(clientId);
    if (cached) {
      this.log("oauth_client_lookup", { clientId, found: true, source: "memory" });
      return cached;
    }
    const persisted = this.persistence?.getOAuthClient(clientId);
    if (persisted) {
      this.remember(persisted);
      this.log("oauth_client_lookup", { clientId, found: true, source: "sqlite" });
      return persisted;
    }
    this.log("oauth_client_lookup", { clientId, found: false });
    return undefined;
  }

  private remember(client: OAuthClientInformationFull): void {
    this.clients.set(client.client_id, client);
    // Saved clients can be read again, so the cache may forget the oldest ones.
    const oldest = this.clients.keys().next().value;
    if (this.persistence && this.clients.size > MAX_CACHED_CLIENTS && oldest) this.clients.delete(oldest);
  }

  trustLegacyClient(clientId: string, redirectUri: string): OAuthClientInformationFull | undefined {
    if (!/^codexbridge-[0-9a-f-]{36}$/i.test(clientId) || redirectUri.length > 512) return undefined;
    if (!redirectHostAllowed(redirectUri, this.allowedRedirectHosts)) return undefined;
    const existing = this.getClient(clientId);
    if (existing) return existing;
    const now = Math.floor(Date.now() / 1000);
    const client: OAuthClientInformationFull = {
      client_id: clientId,
      client_id_issued_at: now,
      client_name: "ChatGPT",
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    };
    this.remember(client);
    this.persistence?.saveOAuthClient(client);
    this.log("oauth_legacy_client_trusted", {
      clientId: client.client_id,
      redirectHost: urlHost(redirectUri),
    });
    return client;
  }

  registerClient(client: Omit<OAuthClientInformationFull, "client_id" | "client_id_issued_at">): OAuthClientInformationFull {
    if (!client.redirect_uris.every((uri) => redirectHostAllowed(uri, this.allowedRedirectHosts))) {
      throw new InvalidRequestError("Client redirect_uri is not allowed for this MCP server");
    }
    // Anyone may register, so what one registration can store is limited.
    if (Buffer.byteLength(JSON.stringify(client)) > MAX_CLIENT_BYTES) {
      throw new InvalidRequestError("Client registration is too large");
    }
    const now = Math.floor(Date.now() / 1000);
    const registered: OAuthClientInformationFull = {
      ...client,
      client_id: `codexbridge-${randomUUID()}`,
      client_id_issued_at: now,
      token_endpoint_auth_method: client.token_endpoint_auth_method ?? "none",
      grant_types: client.grant_types ?? ["authorization_code", "refresh_token"],
      response_types: client.response_types ?? ["code"],
    };
    this.remember(registered);
    this.persistence?.saveOAuthClient(registered);
    this.log("oauth_client_registered", {
      clientId: registered.client_id,
      clientName: registered.client_name,
      redirectHosts: registered.redirect_uris.map(urlHost).filter(Boolean),
      tokenEndpointAuthMethod: registered.token_endpoint_auth_method,
    });
    return registered;
  }
}

export class SingleUserOAuthProvider implements OAuthServerProvider {
  readonly clientsStore: InMemoryClientStore;
  private readonly codes = new Map<string, CodeRecord>();
  private readonly tokens: OAuthTokenPersistence;
  private readonly resourceServerUrl: URL;
  private readonly resourceAliases: URL[];

  constructor(
    private readonly config: AppConfig,
    mcpUrl: URL,
    private readonly persistence?: OAuthClientPersistence,
  ) {
    this.tokens = hasTokenPersistence(persistence) ? persistence : new InMemoryTokenStore();
    this.resourceServerUrl = resourceUrlFromServerUrl(mcpUrl);
    this.resourceAliases = config.oauthResourceAliases.map((url) => resourceUrlFromServerUrl(new URL(url)));
    const googleHosts: readonly string[] = GOOGLE_OAUTH_REDIRECT_HOSTS;
    const allowedRedirectHosts =
      (config.googleClients ?? "create") === "off"
        ? config.allowedRedirectHosts.filter((host) => !googleHosts.includes(host))
        : Array.from(new Set([...config.allowedRedirectHosts, ...googleHosts]));
    this.clientsStore = new InMemoryClientStore(allowedRedirectHosts, persistence, (event, fields) =>
      this.logEvent(event, fields),
    );
  }

  /** True when MCP sessions opened with this client's tokens get the limited tool set. */
  isReadOnlyClient(clientId: string | undefined): boolean {
    const mode = this.config.googleClients ?? "create";
    if ((mode !== "read-only" && mode !== "create") || !clientId) return false;
    return isGoogleClient(this.clientsStore.getClient(clientId));
  }

  /** True when this limited client may also use create_file (new .md/.txt files only). */
  canCreateFiles(clientId: string | undefined): boolean {
    return (this.config.googleClients ?? "create") === "create" && this.isReadOnlyClient(clientId);
  }

  async authorize(client: OAuthClientInformationFull, requestParams: AuthorizationParams, res: Response): Promise<void> {
    // RFC 8707 `resource` is optional. Some clients (e.g. Gemini custom apps) do not send it;
    // this server has exactly one protected resource, so bind the grant to it.
    const resourceDefaulted = !requestParams.resource;
    const params: AuthorizationParams = resourceDefaulted
      ? { ...requestParams, resource: this.resourceServerUrl }
      : requestParams;
    const resourceAllowed = this.isResourceAllowed(params.resource);
    this.logEvent("oauth_authorize_request", {
      method: res.req.method,
      clientId: client.client_id,
      clientName: client.client_name,
      redirectHost: urlHost(params.redirectUri),
      resource: params.resource?.href,
      resourceDefaulted,
      scopes: params.scopes ?? [],
      resourceAllowed,
    });
    if (!params.resource || !resourceAllowed) {
      throw new InvalidRequestError("Invalid or missing OAuth resource");
    }
    if (!requestedScopesAllowed(params.scopes ?? [], this.config.scopes)) {
      throw new InvalidRequestError("Requested scope is not supported");
    }
    if (res.req.method !== "POST") {
      this.logEvent("oauth_authorize_prompt", { clientId: client.client_id, resource: params.resource.href });
      res.status(200).type("html").send(approvalHtml({ appName: this.config.appName, client, params }));
      return;
    }
    const body = res.req.body as Record<string, unknown> | undefined;
    const ownerToken = String(body?.owner_token ?? "");
    const pairingCode = normalizePairingCode(String(body?.pairing_code ?? ""));
    let principal: { userId: string; deviceId: string } | undefined;
    let pairingError: string | undefined;
    let pairingErrorReason: string | undefined;
    const ownerApproved = Boolean(this.config.ownerToken) && safeEquals(ownerToken, this.config.ownerToken ?? "");
    if (ownerApproved) {
      this.logEvent("oauth_authorize_owner_approved", { clientId: client.client_id });
    } else if (pairingCode && this.persistence?.completeDevicePairing) {
      try {
        const device = this.persistence.completeDevicePairing(hashToken(pairingCode));
        principal = { userId: device.userId, deviceId: device.id };
      } catch (error) {
        pairingError = error instanceof Error ? error.message : "Pairing code was not accepted";
        pairingErrorReason = pairingDenialReason(pairingError);
        principal = undefined;
      }
    }
    if (!principal && !ownerApproved) {
      this.logEvent("oauth_authorize_denied", {
        clientId: client.client_id,
        reason: pairingErrorReason ?? "approval_secret",
      });
      res
        .status(401)
        .type("html")
        .send(approvalHtml({
          appName: this.config.appName,
          client,
          params,
          error: pairingError
            ? `${pairingError}. Codes expire quickly and can be used once. Create a fresh code from the local agent for this exact Resource URL. If you already authorized once, close this page and return to your AI app (ChatGPT or Gemini).`
            : "The owner password or pairing code was not accepted.",
        }));
      return;
    }
    this.persistence?.markOAuthClientApproved?.(client.client_id);
    for (const [key, record] of this.codes) if (record.expiresAtMs < Date.now()) this.codes.delete(key);
    const code = `code-${randomUUID()}`;
    this.codes.set(code, {
      clientId: client.client_id,
      params,
      expiresAtMs: Date.now() + CODE_TTL_MS,
      userId: principal?.userId,
      deviceId: principal?.deviceId,
    });
    const redirectUrl = new URL(params.redirectUri);
    redirectUrl.searchParams.set("code", code);
    if (params.state !== undefined) redirectUrl.searchParams.set("state", params.state);
    this.persistence?.addAuditEvent?.({
      userId: principal?.userId,
      deviceId: principal?.deviceId,
      event: "oauth_authorized",
      payload: { clientId: client.client_id, redirectHost: urlHost(redirectUrl.href) },
    });
    this.logEvent("oauth_authorize_approved", {
      clientId: client.client_id,
      redirectHost: urlHost(redirectUrl.href),
      userId: principal?.userId,
      deviceId: principal?.deviceId,
    });
    res.redirect(302, redirectUrl.href);
  }

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, authorizationCode: string): Promise<string> {
    return this.validCode(client, authorizationCode).params.codeChallenge;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
    _codeVerifier?: string,
    redirectUri?: string,
    resource?: URL,
  ): Promise<OAuthTokens> {
    const record = this.validCode(client, authorizationCode);
    if (redirectUri && redirectUri !== record.params.redirectUri) {
      throw new InvalidGrantError("redirect_uri does not match authorization request");
    }
    const resourceAllowed = !resource || this.isResourceAllowed(resource);
    this.logEvent("oauth_token_exchange", {
      grantType: "authorization_code",
      clientId: client.client_id,
      redirectHost: redirectUri ? urlHost(redirectUri) : undefined,
      resource: resource?.href,
      resourceAllowed,
    });
    if (resource && !resourceAllowed) {
      throw new InvalidGrantError("Invalid resource");
    }
    this.codes.delete(authorizationCode);
    // A client that omits `scope` (e.g. Gemini custom apps) gets the server's default scopes.
    const scopes = record.params.scopes?.length ? record.params.scopes : this.config.scopes;
    return this.issueTokens(
      client.client_id,
      scopes,
      resource ?? record.params.resource,
      record,
    );
  }

  async exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refreshToken: string,
    scopes?: string[],
    resource?: URL,
  ): Promise<OAuthTokens> {
    const record = this.tokens.getOAuthToken("refresh", hashToken(refreshToken));
    if (!record || record.clientId !== client.client_id || record.expiresAt < nowSeconds() || this.deviceRevoked(record)) {
      throw new InvalidGrantError("Invalid refresh token");
    }
    const nextScopes = scopes ?? record.scopes;
    if (!nextScopes.every((scope) => record.scopes.includes(scope))) {
      throw new InvalidGrantError("Refresh token cannot grant requested scopes");
    }
    const resourceAllowed = !resource || this.isResourceAllowed(resource);
    this.logEvent("oauth_token_exchange", {
      grantType: "refresh_token",
      clientId: client.client_id,
      resource: resource?.href,
      resourceAllowed,
    });
    if (resource && !resourceAllowed) {
      throw new InvalidGrantError("Invalid resource");
    }
    this.tokens.deleteOAuthToken(hashToken(refreshToken));
    const recordResource = record.resource ? new URL(record.resource) : undefined;
    return this.issueTokens(client.client_id, nextScopes, resource ?? recordResource, record);
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const record = this.tokens.getOAuthToken("access", hashToken(token));
    if (!record || record.expiresAt < nowSeconds() || this.deviceRevoked(record)) {
      throw new InvalidTokenError("Invalid or expired access token");
    }
    return {
      token,
      clientId: record.clientId,
      scopes: record.scopes,
      expiresAt: record.expiresAt,
      resource: record.resource ? new URL(record.resource) : undefined,
      extra: {
        userId: record.userId,
        deviceId: record.deviceId,
      },
    };
  }

  async revokeToken(_client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
    this.tokens.deleteOAuthToken(hashToken(request.token));
  }

  trustLegacyClient(clientId: string, redirectUri: string): OAuthClientInformationFull | undefined {
    return this.clientsStore.trustLegacyClient(clientId, redirectUri);
  }

  /** Tokens outlive restarts, so a revoked device must also end its AI connections. */
  private deviceRevoked(record: OAuthTokenRecord): boolean {
    if (!record.deviceId || !this.persistence?.getDevice) return false;
    const device = this.persistence.getDevice(record.deviceId);
    return !device || device.status === "revoked";
  }

  private isResourceAllowed(resource: URL | undefined): boolean {
    if (!resource) return false;
    return [this.resourceServerUrl, ...this.resourceAliases].some((configuredResource) =>
      checkResourceAllowed({ requestedResource: resource, configuredResource }),
    );
  }

  private validCode(client: OAuthClientInformationFull, authorizationCode: string): CodeRecord {
    const record = this.codes.get(authorizationCode);
    if (!record || record.clientId !== client.client_id || record.expiresAtMs < Date.now()) {
      throw new InvalidGrantError("Invalid authorization code");
    }
    return record;
  }

  private issueTokens(
    clientId: string,
    scopes: string[],
    resource?: URL,
    principal?: { userId?: string; deviceId?: string },
  ): OAuthTokens {
    const accessToken = randomToken();
    const refreshToken = randomToken();
    const accessExpiresAt = nowSeconds() + this.config.accessTokenTtlSeconds;
    const refreshExpiresAt = nowSeconds() + this.config.refreshTokenTtlSeconds;
    const grant = {
      clientId,
      scopes,
      resource: resource?.href,
      userId: principal?.userId,
      deviceId: principal?.deviceId,
    };
    this.tokens.deleteExpiredOAuthTokens(nowSeconds());
    this.tokens.saveOAuthToken("access", hashToken(accessToken), { ...grant, expiresAt: accessExpiresAt });
    this.tokens.saveOAuthToken("refresh", hashToken(refreshToken), { ...grant, expiresAt: refreshExpiresAt });
    this.logEvent("oauth_tokens_issued", {
      clientId,
      scopes,
      resource: resource?.href,
      userId: principal?.userId,
      deviceId: principal?.deviceId,
      expiresAt: accessExpiresAt,
    });
    return {
      access_token: accessToken,
      token_type: "bearer",
      expires_in: this.config.accessTokenTtlSeconds,
      refresh_token: refreshToken,
      scope: scopes.join(" "),
    };
  }

  private logEvent(event: string, fields: Record<string, unknown>): void {
    if (!this.config.logRequests) return;
    console.log(JSON.stringify({ event, ...fields }));
  }
}

function hasTokenPersistence(
  persistence: OAuthClientPersistence | undefined,
): persistence is OAuthClientPersistence & OAuthTokenPersistence {
  return Boolean(
    persistence?.saveOAuthToken &&
      persistence.getOAuthToken &&
      persistence.deleteOAuthToken &&
      persistence.deleteExpiredOAuthTokens,
  );
}

function requestedScopesAllowed(requested: string[], supported: string[]): boolean {
  return requested.every((scope) => supported.includes(scope));
}

function redirectHostAllowed(redirectUri: string, allowedHosts: string[]): boolean {
  try {
    const parsed = new URL(redirectUri);
    if (["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname)) return true;
    return allowedHosts.includes(parsed.hostname);
  } catch {
    return false;
  }
}

function urlHost(value: string): string | undefined {
  try {
    return new URL(value).hostname;
  } catch {
    return undefined;
  }
}

function approvalHtml(input: {
  appName: string;
  client: OAuthClientInformationFull;
  params: AuthorizationParams;
  error?: string;
}): string {
  const relayOrigin = input.params.resource ? input.params.resource.origin : undefined;
  const hidden = {
    response_type: "code",
    client_id: input.client.client_id,
    redirect_uri: input.params.redirectUri,
    code_challenge: input.params.codeChallenge,
    code_challenge_method: "S256",
    scope: input.params.scopes?.join(" "),
    state: input.params.state,
    resource: input.params.resource?.href,
  };
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    ${FAVICON_LINK}
    <title>Connect ${escapeHtml(input.appName)}</title>
    <style>${BRAND_CSS}
      main { width: min(500px, calc(100% - 32px)); margin: 7vh auto; padding: 28px; border: 1px solid var(--line); border-radius: 14px; background: var(--card); }
      h1 { margin: 24px 0 8px; font-size: 27px; line-height: 1.15; }
      p { margin: 0 0 14px; }
      dl { margin: 18px 0; padding: 14px 16px; border-radius: 8px; background: var(--soft); }
      dt { color: var(--muted); font-size: 13px; }
      dd { margin: 0 0 10px; color: var(--ink); font-weight: 600; overflow-wrap: anywhere; }
      dd:last-child { margin: 0; }
      label { display: block; margin: 18px 0 6px; color: var(--ink); font-weight: 600; }
      input { width: 100%; padding: 11px 12px; font: inherit; border: 1px solid var(--line-strong); border-radius: 6px; background: var(--card); color: var(--ink); }
      #pairing_code { font: 700 24px/1.3 "Cascadia Mono", Consolas, monospace; letter-spacing: .12em; text-transform: uppercase; }
      button { width: 100%; margin-top: 18px; padding: 12px; font: inherit; font-weight: 700; border: 0; border-radius: 6px; background: var(--btn); color: var(--btn-ink); cursor: pointer; }
      button:hover { filter: brightness(1.1); }
      details { margin-top: 18px; padding-top: 14px; border-top: 1px solid var(--line); font-size: 14px; }
      summary { cursor: pointer; color: var(--muted); }
      .error { padding: 10px 14px; border-radius: 8px; background: var(--bad-bg); color: var(--bad); }
      .small { margin-top: 8px; color: var(--muted); font-size: 14px; }
      footer { margin: -4vh 0 32px; text-align: center; color: var(--muted); font-size: 13px; }
    </style>
  </head>
  <body>
    <main>
      ${BRAND_MARK}
      <h1>Connect ${escapeHtml(input.appName)}</h1>
      <p>Approve only if you started this connection yourself. The AI app below will be able to use the folders you allowed on your PC.</p>
      ${input.error ? `<p class="error" role="alert">${escapeHtml(input.error)}</p>` : ""}
      <dl>
        <dt>AI app (name it gave itself)</dt><dd>${escapeHtml(input.client.client_name ?? input.client.client_id)}</dd>
        <dt>Connects to</dt><dd>${escapeHtml(input.params.resource?.href ?? `${input.appName} MCP`)}</dd>
      </dl>
      <form method="post">
        ${Object.entries(hidden)
          .filter((entry): entry is [string, string] => entry[1] !== undefined)
          .map(([name, value]) => `<input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(value)}" />`)
          .join("\n        ")}
        <label for="pairing_code">Pairing code</label>
        <input id="pairing_code" name="pairing_code" type="text" autocapitalize="characters" spellcheck="false" autocomplete="one-time-code" autofocus />
        <p class="small">Open the control panel on your PC and press <strong>Create pairing code</strong>. A code works once, for 10 minutes. Never enter a code that someone else sent you, and never share yours.</p>
        <button type="submit">Authorize</button>
        <details>
          <summary>No control panel, or you run this relay?</summary>
          ${relayOrigin ? `<p class="small"><code>codexbridge agent --relay-url ${escapeHtml(relayOrigin)}</code> prints a code in the terminal.</p>` : ""}
          <label for="owner_token">Owner password (server admin only)</label>
          <input id="owner_token" name="owner_token" type="password" autocomplete="current-password" />
          <p class="small">On a self-hosted relay, <code>codexbridge owner show</code> prints it. Everyone else leaves it empty.</p>
        </details>
      </form>
    </main>
    <footer>Made by ${MAKER_LINK}</footer>
  </body>
</html>`;
}

function randomToken(): string {
  return randomBytes(32).toString("base64url");
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("base64url");
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function safeEquals(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  if (a.byteLength !== b.byteLength) return false;
  return timingSafeEqual(a, b);
}

function normalizePairingCode(value: string): string {
  return value.replace(/\s+/g, "").trim().toUpperCase();
}

function pairingDenialReason(message: string): string {
  const normalized = message.toLowerCase();
  if (normalized.includes("already used")) return "already_used";
  if (normalized.includes("expired")) return "expired";
  if (normalized.includes("invalid")) return "invalid";
  return "pairing_rejected";
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}
