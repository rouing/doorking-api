/**
 * @module src/oauth-mcp
 *
 * PostgreSQL-backed OAuth 2.1 store for MCP Dynamic Client Registration (RFC 7591), Authorization Code +
 * mandatory PKCE (S256), RFC 8707 resource binding, rotating refresh tokens, revocation (RFC 7009),
 * and internal token verification. Pure `src/` module with zero `web/` imports.
 */
import crypto from 'node:crypto';
import { one, run, transaction, type Store } from './db.ts';
import {
  hashOAuthToken,
  isValidCodeChallenge,
  timingSafeEqualString,
  verifyPkceS256,
} from './oauth-alexa.ts';
import { userKey } from './text.ts';
import { sanitizeMcpGrant, type McpGrant, type SessionAuthClass } from './users.ts';

export { hashOAuthToken, isValidCodeChallenge, timingSafeEqualString, verifyPkceS256 };

export const MCP_CONSENT_TTL_MS = 10 * 60_000;
export const MCP_AUTH_CODE_TTL_MS = 5 * 60_000;
export const MCP_ACCESS_TOKEN_TTL_SECONDS = 3600;
export const MCP_ACCESS_TOKEN_TTL_MS = MCP_ACCESS_TOKEN_TTL_SECONDS * 1000;
export const MCP_REFRESH_TOKEN_TTL_DAYS = 365;
export const MCP_REFRESH_TOKEN_TTL_MS = MCP_REFRESH_TOKEN_TTL_DAYS * 86_400_000;
export const MCP_ACCESS_TOKEN_PREFIX = 'dkm_';
export const MCP_REFRESH_TOKEN_PREFIX = 'dkr_';
export const MAX_OAUTH_CLIENTS = 200;
export const OAUTH_CLIENT_STALE_DAYS = 90;

const CONSENT_ID_RE = /^[0-9a-f]{32}$/;
const CLIENT_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const MCP_ACCESS_TOKEN_RE = /^dkm_([0-9a-f]{64})$/;
const MCP_REFRESH_TOKEN_RE = /^dkr_([0-9a-f-]{16,36})_([0-9a-f]{64})_([0-9a-f]{64})$/;
const REFRESH_TOKEN_REPLAY_GRACE_MS = 30_000;

function refreshTokenMac(store: Store, grantId: string, secret: string): string {
  const key = crypto.createHmac('sha256', store.key).update('mcp-oauth-refresh-token-mac').digest();
  return crypto.createHmac('sha256', key).update(`dkr:${grantId}:${secret}`).digest('hex');
}

function issueRefreshToken(store: Store, grantId: string): string {
  const secret = crypto.randomBytes(32).toString('hex');
  return `${MCP_REFRESH_TOKEN_PREFIX}${grantId}_${secret}_${refreshTokenMac(store, grantId, secret)}`;
}

function parseAndVerifyRefreshToken(store: Store, token: string): { grantId: string } | null {
  const match = MCP_REFRESH_TOKEN_RE.exec(token);
  if (!match) return null;
  const [, grantId, secret, mac] = match;
  if (!grantId || !secret || !mac) return null;
  const expected = refreshTokenMac(store, grantId, secret);
  return timingSafeEqualString(mac, expected) ? { grantId } : null;
}
function hasControlOrWhitespace(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return /\s/.test(value);
}
const REVERSE_DNS_SCHEME_RE = /^[a-z][a-z0-9+.-]*\.[a-z0-9+.-]+:/i;
const LOOPBACK_HOSTNAMES: Record<string, true> = {
  localhost: true,
  '127.0.0.1': true,
  '[::1]': true,
};
const ALLOWED_GRANT_TYPES: Record<string, true> = {
  authorization_code: true,
  refresh_token: true,
};
const MAX_REDIRECT_URIS = 10;
const MAX_REDIRECT_URI_LEN = 2048;
const MAX_CLIENT_NAME_LEN = 80;
const DEFAULT_CLIENT_NAME = 'MCP Client';

export interface OAuthClient {
  clientId: string;
  clientName: string;
  redirectUris: string[];
  tokenEndpointAuthMethod: 'none';
  grantTypes: string[];
  responseTypes: string[];
  scope: string | null;
  registeredOrigin: string;
  createdAt: string;
  lastUsedAt: string | null;
}

export interface McpOAuthConsent {
  id: string;
  browserHash: string;
  clientId: string;
  redirectUri: string;
  state: string | null;
  scope: string;
  codeChallenge: string;
  resource: string | null;
  origin: string | null;
  username: string | null;
  sessionHash: string | null;
  createdAt: string;
  expiresAt: string;
}

export interface McpTokenResponse {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  scope: string;
}

export type RegisterOAuthClientResult =
  | { ok: true; client: OAuthClient }
  | {
      ok: false;
      error: 'invalid_client_metadata' | 'too_many_clients';
      errorDescription: string;
    };

export type McpExchangeResult =
  | { ok: true; token: McpTokenResponse }
  | { ok: false; error: 'invalid_grant' | 'invalid_target'; replayed?: boolean };

export type McpRefreshResult =
  { ok: true; token: McpTokenResponse } | { ok: false; error: 'invalid_grant' | 'invalid_target' };

export type McpVerifyTokenResult =
  | { active: false }
  | {
      active: true;
      tokenType: 'oauth_mcp';
      clientId: string;
      scopes: string[];
      expiresAt: number;
      resource: string;
      user: string;
      authClass: SessionAuthClass;
      extra: {
        user: string;
        authClass: SessionAuthClass;
        origin: string;
        mcpGrant: McpGrant;
      };
    };

interface OAuthClientRow {
  client_id: string;
  client_name: string;
  redirect_uris: unknown;
  token_endpoint_auth_method: string;
  grant_types: unknown;
  response_types: unknown;
  scope: string | null;
  registered_origin: string;
  created_at: string | Date;
  last_used_at: string | Date | null;
}

interface McpConsentRow {
  id: string;
  browser_hash: string;
  client_id: string;
  redirect_uri: string;
  state: string | null;
  scope: string;
  code_challenge: string;
  resource: string | null;
  origin: string | null;
  username: string | null;
  session_hash: string | null;
  created_at: string | Date;
  expires_at: string | Date;
}

interface McpAuthCodeRow {
  code_hash: string;
  username: string;
  client_id: string;
  redirect_uri: string;
  code_challenge: string;
  auth_class: string;
  strong_at: string | Date | null;
  grant_data: unknown;
  grant_id: string | null;
  resource: string | null;
  origin: string | null;
  expires_at: string | Date;
  consumed_at: string | Date | null;
}

const toAuthClass = (raw: string | null | undefined): SessionAuthClass =>
  raw === 'social_resident' ? 'social_resident' : 'full';

const toIsoOrNull = (raw: string | Date | null | undefined): string | null =>
  raw ? new Date(raw).toISOString() : null;

const toStringArray = (raw: unknown): string[] =>
  Array.isArray(raw) ? raw.filter((v): v is string => typeof v === 'string') : [];

const clientFromRow = (row: OAuthClientRow): OAuthClient => ({
  clientId: row.client_id,
  clientName: row.client_name,
  redirectUris: toStringArray(row.redirect_uris),
  tokenEndpointAuthMethod: 'none',
  grantTypes: toStringArray(row.grant_types),
  responseTypes: toStringArray(row.response_types),
  scope: row.scope ?? null,
  registeredOrigin: row.registered_origin,
  createdAt: new Date(row.created_at).toISOString(),
  lastUsedAt: toIsoOrNull(row.last_used_at),
});

const consentFromRow = (row: McpConsentRow): McpOAuthConsent => ({
  id: row.id,
  browserHash: row.browser_hash,
  clientId: row.client_id,
  redirectUri: row.redirect_uri,
  state: row.state ?? null,
  scope: row.scope,
  codeChallenge: row.code_challenge,
  resource: row.resource ?? null,
  origin: row.origin ?? null,
  username: row.username,
  sessionHash: row.session_hash,
  createdAt: new Date(row.created_at).toISOString(),
  expiresAt: new Date(row.expires_at).toISOString(),
});

/**
 * Validates an OAuth redirect URI for MCP public clients:
 * `https:` (non-empty host, no credentials/fragment), loopback `http:` (`localhost`, `127.0.0.1`, `[::1]`),
 * or RFC 8252 reverse-DNS custom scheme (`com.example.app:...`).
 */
export function validateRedirectUri(uri: string): boolean {
  if (
    typeof uri !== 'string' ||
    !uri ||
    uri.length > MAX_REDIRECT_URI_LEN ||
    uri.includes('#') ||
    hasControlOrWhitespace(uri)
  ) {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    return false;
  }
  if (parsed.username || parsed.password || parsed.hash) return false;
  if (parsed.protocol === 'https:') {
    return Boolean(parsed.hostname);
  }
  if (parsed.protocol === 'http:') {
    return Object.hasOwn(LOOPBACK_HOSTNAMES, parsed.hostname.toLowerCase());
  }
  return REVERSE_DNS_SCHEME_RE.test(uri);
}

/**
 * True when `requested` matches `registered` exactly, or differs only in port for loopback HTTP (RFC 8252).
 */
export function redirectUriMatches(requested: string, registered: string): boolean {
  if (requested === registered) return true;
  let reqUrl: URL;
  let regUrl: URL;
  try {
    reqUrl = new URL(requested);
    regUrl = new URL(registered);
  } catch {
    return false;
  }
  if (reqUrl.protocol !== 'http:' || regUrl.protocol !== 'http:') return false;
  if (reqUrl.username || reqUrl.password || reqUrl.hash) return false;
  const reqHost = reqUrl.hostname.toLowerCase();
  const regHost = regUrl.hostname.toLowerCase();
  if (!Object.hasOwn(LOOPBACK_HOSTNAMES, reqHost) || reqHost !== regHost) return false;
  return reqUrl.pathname === regUrl.pathname && reqUrl.search === regUrl.search;
}

/**
 * Normalizes an RFC 8707 resource URI for comparison, ignoring fragment and a single trailing slash.
 * Returns `null` when invalid.
 */
export function normalizeMcpResourceUri(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_REDIRECT_URI_LEN || hasControlOrWhitespace(trimmed)) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password) return null;
  if (
    parsed.protocol === 'http:' &&
    !Object.hasOwn(LOOPBACK_HOSTNAMES, parsed.hostname.toLowerCase())
  ) {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  const pathname = parsed.pathname.endsWith('/') ? parsed.pathname.slice(0, -1) : parsed.pathname;
  return `${parsed.origin.toLowerCase()}${pathname}${parsed.search}`;
}

/** True when two RFC 8707 resource URIs match ignoring fragment and a single trailing slash. */
export function mcpResourcesMatch(
  a: string | null | undefined,
  b: string | null | undefined,
): boolean {
  if (!a || !b) return false;
  const na = normalizeMcpResourceUri(a);
  const nb = normalizeMcpResourceUri(b);
  return na !== null && nb !== null && na === nb;
}

/**
 * Registers a public PKCE-only MCP OAuth client (RFC 7591), capped at `MAX_OAUTH_CLIENTS`.
 * Prunes oldest unreferenced clients when full; rejects with `too_many_clients` if all are active.
 */
export async function registerOAuthClient(
  store: Store,
  metadata: Record<string, unknown>,
  origin: string,
): Promise<RegisterOAuthClientResult> {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    return {
      ok: false,
      error: 'invalid_client_metadata',
      errorDescription: 'Client metadata must be a JSON object.',
    };
  }

  // Explicitly ignore asymmetric/software-statement metadata; MCP clients are public PKCE-only.
  const {
    jwks: _jwks,
    jwks_uri: _jwksUri,
    software_statement: _softwareStatement,
    ...rest
  } = metadata;
  void _jwks;
  void _jwksUri;
  void _softwareStatement;

  const authMethod = rest.token_endpoint_auth_method;
  if (authMethod !== undefined && authMethod !== null && authMethod !== 'none') {
    return {
      ok: false,
      error: 'invalid_client_metadata',
      errorDescription: 'Only token_endpoint_auth_method "none" is supported.',
    };
  }

  const rawRedirects = rest.redirect_uris;
  if (
    !Array.isArray(rawRedirects) ||
    rawRedirects.length < 1 ||
    rawRedirects.length > MAX_REDIRECT_URIS
  ) {
    return {
      ok: false,
      error: 'invalid_client_metadata',
      errorDescription: `redirect_uris must be an array of 1 to ${MAX_REDIRECT_URIS} valid URIs.`,
    };
  }
  const redirectUris: string[] = [];
  for (const item of rawRedirects) {
    if (typeof item !== 'string' || !validateRedirectUri(item)) {
      return {
        ok: false,
        error: 'invalid_client_metadata',
        errorDescription: 'One or more redirect_uris are invalid or not allowed.',
      };
    }
    if (!redirectUris.includes(item)) redirectUris.push(item);
  }

  let clientName = DEFAULT_CLIENT_NAME;
  if (rest.client_name !== undefined && rest.client_name !== null) {
    if (typeof rest.client_name !== 'string') {
      return {
        ok: false,
        error: 'invalid_client_metadata',
        errorDescription: 'client_name must be a string.',
      };
    }
    const trimmed = rest.client_name.trim();
    if (trimmed.length < 1 || trimmed.length > MAX_CLIENT_NAME_LEN) {
      return {
        ok: false,
        error: 'invalid_client_metadata',
        errorDescription: `client_name must be 1 to ${MAX_CLIENT_NAME_LEN} characters.`,
      };
    }
    clientName = trimmed;
  }

  let grantTypes = ['authorization_code', 'refresh_token'];
  if (rest.grant_types !== undefined && rest.grant_types !== null) {
    if (!Array.isArray(rest.grant_types) || rest.grant_types.length < 1) {
      return {
        ok: false,
        error: 'invalid_client_metadata',
        errorDescription: 'grant_types must be a non-empty array.',
      };
    }
    const parsed: string[] = [];
    for (const g of rest.grant_types) {
      if (typeof g !== 'string' || !Object.hasOwn(ALLOWED_GRANT_TYPES, g)) {
        return {
          ok: false,
          error: 'invalid_client_metadata',
          errorDescription: 'Only authorization_code and refresh_token grant_types are supported.',
        };
      }
      if (!parsed.includes(g)) parsed.push(g);
    }
    if (!parsed.includes('authorization_code')) {
      return {
        ok: false,
        error: 'invalid_client_metadata',
        errorDescription: 'grant_types must include authorization_code.',
      };
    }
    grantTypes = parsed;
  }

  if (rest.response_types !== undefined && rest.response_types !== null) {
    if (
      !Array.isArray(rest.response_types) ||
      rest.response_types.length < 1 ||
      rest.response_types.some((r) => r !== 'code')
    ) {
      return {
        ok: false,
        error: 'invalid_client_metadata',
        errorDescription: 'Only response_type "code" is supported.',
      };
    }
  }

  let scope: string | null = null;
  if (rest.scope !== undefined && rest.scope !== null) {
    if (typeof rest.scope !== 'string') {
      return {
        ok: false,
        error: 'invalid_client_metadata',
        errorDescription: 'scope must be a string.',
      };
    }
    const trimmed = rest.scope.trim();
    if (trimmed.length > 256) {
      return {
        ok: false,
        error: 'invalid_client_metadata',
        errorDescription: 'scope is too long.',
      };
    }
    scope = trimmed || null;
  }

  const normalizedOrigin = origin.trim().toLowerCase();
  const clientId = `dkc_${crypto.randomBytes(16).toString('hex')}`;

  return transaction(store, async (tx) => {
    await one(tx, "SELECT pg_advisory_xact_lock(hashtext(current_schema() || ':oauth_clients'))");
    const countRow = await one<{ n: number }>(tx, 'SELECT COUNT(*)::int AS n FROM oauth_clients');
    let count = Number(countRow?.n ?? 0);
    if (count >= MAX_OAUTH_CLIENTS) {
      const toDelete = count - MAX_OAUTH_CLIENTS + 1;
      await run(
        tx,
        `DELETE FROM oauth_clients
         WHERE client_id IN (
           SELECT c.client_id
           FROM oauth_clients c
           WHERE NOT EXISTS (SELECT 1 FROM oauth_grants WHERE client_id = c.client_id)
             AND NOT EXISTS (SELECT 1 FROM oauth_consents WHERE client_id = c.client_id)
             AND NOT EXISTS (SELECT 1 FROM oauth_auth_codes WHERE client_id = c.client_id)
           ORDER BY COALESCE(c.last_used_at, c.created_at) ASC, c.created_at ASC
           LIMIT $1
         )`,
        [toDelete],
      );
      const afterRow = await one<{ n: number }>(tx, 'SELECT COUNT(*)::int AS n FROM oauth_clients');
      count = Number(afterRow?.n ?? 0);
      if (count >= MAX_OAUTH_CLIENTS) {
        return {
          ok: false,
          error: 'too_many_clients',
          errorDescription: 'Maximum number of active OAuth clients reached.',
        };
      }
    }

    const row = await one<OAuthClientRow>(
      tx,
      `INSERT INTO oauth_clients
         (client_id, client_name, redirect_uris, token_endpoint_auth_method, grant_types, response_types, scope, registered_origin, created_at)
       VALUES ($1, $2, $3::jsonb, 'none', $4::jsonb, '["code"]'::jsonb, $5, $6, now())
       RETURNING *`,
      [
        clientId,
        clientName,
        JSON.stringify(redirectUris),
        JSON.stringify(grantTypes),
        scope,
        normalizedOrigin,
      ],
    );
    if (!row) throw new Error('Failed to insert oauth_clients row');
    return { ok: true, client: clientFromRow(row) };
  });
}

/** Loads a dynamically registered MCP OAuth client by ID. */
export async function findOAuthClient(store: Store, clientId: string): Promise<OAuthClient | null> {
  if (!CLIENT_ID_RE.test(clientId)) return null;
  const row = await one<OAuthClientRow>(store, 'SELECT * FROM oauth_clients WHERE client_id = $1', [
    clientId,
  ]);
  return row ? clientFromRow(row) : null;
}

/** Updates `oauth_clients.last_used_at` when stale by more than 1 minute. */
export async function touchOAuthClient(store: Store, clientId: string): Promise<void> {
  if (!CLIENT_ID_RE.test(clientId)) return;
  await run(
    store,
    `UPDATE oauth_clients
     SET last_used_at = now()
     WHERE client_id = $1
       AND (last_used_at IS NULL OR last_used_at < now() - INTERVAL '1 minute')`,
    [clientId],
  );
}

/** Creates a 10-minute MCP `oauth_consents` row scoped to `client_type = 'mcp'`. */
export async function createMcpConsent(
  store: Store,
  input: {
    browserHash: string;
    clientId: string;
    redirectUri: string;
    state: string | null;
    scope: string;
    codeChallenge: string;
    resource: string;
    origin: string;
  },
): Promise<McpOAuthConsent> {
  const id = crypto.randomBytes(16).toString('hex');
  const nowMs = Date.now();
  const expiresAt = new Date(nowMs + MCP_CONSENT_TTL_MS).toISOString();
  const row = await one<McpConsentRow>(
    store,
    `INSERT INTO oauth_consents
       (id, browser_hash, client_id, client_type, redirect_uri, state, scope, code_challenge, resource, origin, created_at, expires_at)
     VALUES ($1, $2, $3, 'mcp', $4, $5, $6, $7, $8, $9, $10, $11)
     RETURNING *`,
    [
      id,
      input.browserHash,
      input.clientId,
      input.redirectUri,
      input.state,
      input.scope,
      input.codeChallenge,
      input.resource,
      input.origin.toLowerCase(),
      new Date(nowMs).toISOString(),
      expiresAt,
    ],
  );
  if (!row) throw new Error('Failed to insert MCP oauth_consents row');
  return consentFromRow(row);
}

/** Loads an unexpired MCP `oauth_consents` row by its 32-hex ID. */
export async function findMcpConsent(
  store: Store,
  consentId: string,
): Promise<McpOAuthConsent | null> {
  const id = consentId.trim().toLowerCase();
  if (!CONSENT_ID_RE.test(id)) return null;
  const row = await one<McpConsentRow>(
    store,
    "SELECT * FROM oauth_consents WHERE id = $1 AND client_type = 'mcp' AND expires_at > now()",
    [id],
  );
  return row ? consentFromRow(row) : null;
}

/** Binds the authenticated user and cookie session hash to an active MCP consent row matching `browserHash`. */
export async function bindMcpConsentSession(
  store: Store,
  params: { consentId: string; browserHash: string; username: string; sessionHash: string },
): Promise<boolean> {
  const id = params.consentId.trim().toLowerCase();
  if (!CONSENT_ID_RE.test(id)) return false;
  return (
    (await run(
      store,
      `UPDATE oauth_consents
       SET username = $3, session_hash = $4
       WHERE id = $1 AND browser_hash = $2 AND client_type = 'mcp' AND expires_at > now()`,
      [id, params.browserHash, userKey(params.username), params.sessionHash],
    )) > 0
  );
}

/** Deletes an MCP `oauth_consents` row scoped to `browserHash` and returns it if deleted. */
export async function deleteMcpConsent(
  store: Store,
  consentId: string,
  browserHash: string,
): Promise<McpOAuthConsent | null> {
  const id = consentId.trim().toLowerCase();
  if (!CONSENT_ID_RE.test(id)) return null;
  const row = await one<McpConsentRow>(
    store,
    "DELETE FROM oauth_consents WHERE id = $1 AND browser_hash = $2 AND client_type = 'mcp' RETURNING *",
    [id, browserHash],
  );
  return row ? consentFromRow(row) : null;
}

/**
 * Atomically deletes the bound MCP consent row and inserts a single-use 5-minute authorization code
 * (`client_type = 'mcp'`) preserving `resource`, `origin`, `strong_at`, `auth_class`, and `grant_data`.
 */
export async function consumeMcpConsentAndIssueCode(
  store: Store,
  params: {
    consentId: string;
    browserHash: string;
    username: string;
    sessionHash: string;
    authClass: SessionAuthClass;
    strongAt?: string | null;
    grantData: McpGrant;
  },
): Promise<{ code: string; redirectUri: string; state: string | null } | null> {
  const id = params.consentId.trim().toLowerCase();
  if (!CONSENT_ID_RE.test(id)) return null;
  const sanitizedGrant = sanitizeMcpGrant(params.grantData);
  if (!sanitizedGrant) return null;
  const user = userKey(params.username);
  const authClass: SessionAuthClass =
    params.authClass === 'social_resident' ? 'social_resident' : 'full';
  const effectiveStrongAt = authClass === 'social_resident' ? null : (params.strongAt ?? null);

  return transaction(store, async (tx) => {
    const consent = await one<McpConsentRow>(
      tx,
      `DELETE FROM oauth_consents
       WHERE id = $1
         AND browser_hash = $2
         AND username = $3
         AND session_hash = $4
         AND client_type = 'mcp'
         AND expires_at > now()
       RETURNING *`,
      [id, params.browserHash, user, params.sessionHash],
    );
    if (!consent) return null;

    const code = crypto.randomBytes(32).toString('hex');
    const nowMs = Date.now();
    const expiresAt = new Date(nowMs + MCP_AUTH_CODE_TTL_MS).toISOString();
    await run(
      tx,
      `INSERT INTO oauth_auth_codes
         (code_hash, username, client_id, client_type, redirect_uri, code_challenge, auth_class, strong_at, grant_data, grant_id, resource, origin, created_at, expires_at, consumed_at)
       VALUES ($1, $2, $3, 'mcp', $4, $5, $6, $7, $8::jsonb, NULL, $9, $10, $11, $12, NULL)`,
      [
        hashOAuthToken(code),
        user,
        consent.client_id,
        consent.redirect_uri,
        consent.code_challenge,
        authClass,
        effectiveStrongAt,
        JSON.stringify({
          ...sanitizedGrant,
          ...(consent.origin ? { origin: consent.origin } : {}),
        }),
        consent.resource,
        consent.origin,
        new Date(nowMs).toISOString(),
        expiresAt,
      ],
    );
    return {
      code,
      redirectUri: consent.redirect_uri,
      state: consent.state ?? null,
    };
  });
}

/**
 * Atomically consumes a single-use MCP authorization code, verifies client/redirect/PKCE S256/RFC 8707 resource,
 * and creates `oauth_grants` + 1-hour `sessions` rows (`dkm_` wire prefix, `sessions.token_hash` stores SHA-256 of raw 64-hex).
 * Replaying a consumed code commits deletion of the issued `oauth_grants` row (RFC 6749 §10.5).
 */
export async function exchangeMcpAuthCode(
  store: Store,
  params: {
    code: string;
    clientId: string;
    redirectUri: string;
    codeVerifier: string;
    resource?: string;
  },
): Promise<McpExchangeResult> {
  if (!params.code) return { ok: false, error: 'invalid_grant' };
  const codeHash = hashOAuthToken(params.code);

  return transaction(store, async (tx) => {
    const claimed = await one<McpAuthCodeRow>(
      tx,
      `UPDATE oauth_auth_codes
       SET consumed_at = now()
       WHERE code_hash = $1 AND client_type = 'mcp' AND consumed_at IS NULL
       RETURNING *`,
      [codeHash],
    );

    if (!claimed) {
      const existing = await one<{ grant_id: string | null; consumed_at: string | null }>(
        tx,
        "SELECT grant_id, consumed_at FROM oauth_auth_codes WHERE code_hash = $1 AND client_type = 'mcp'",
        [codeHash],
      );
      if (existing?.consumed_at) {
        if (existing.grant_id) {
          // Commit replay revocation by returning rather than throwing.
          await run(tx, "DELETE FROM oauth_grants WHERE id = $1 AND client_type = 'mcp'", [
            existing.grant_id,
          ]);
        }
        return { ok: false, error: 'invalid_grant', replayed: true };
      }
      return { ok: false, error: 'invalid_grant' };
    }

    const nowMs = Date.now();
    if (new Date(claimed.expires_at).getTime() <= nowMs) {
      return { ok: false, error: 'invalid_grant' };
    }
    if (!timingSafeEqualString(claimed.client_id, params.clientId)) {
      return { ok: false, error: 'invalid_grant' };
    }
    if (claimed.redirect_uri !== params.redirectUri) {
      return { ok: false, error: 'invalid_grant' };
    }
    if (!verifyPkceS256(params.codeVerifier, claimed.code_challenge)) {
      return { ok: false, error: 'invalid_grant' };
    }
    if (params.resource && !mcpResourcesMatch(claimed.resource, params.resource)) {
      return { ok: false, error: 'invalid_target' };
    }

    const grantData = sanitizeMcpGrant(claimed.grant_data);
    if (!grantData) return { ok: false, error: 'invalid_grant' };
    const authClass = toAuthClass(claimed.auth_class);
    const strongAt = authClass === 'social_resident' ? null : toIsoOrNull(claimed.strong_at);
    const grantId = crypto.randomBytes(8).toString('hex');
    const refreshToken = issueRefreshToken(store, grantId);
    const rawAccessToken = crypto.randomBytes(32).toString('hex');
    const nowIso = new Date(nowMs).toISOString();
    const accessExpiresAt = new Date(nowMs + MCP_ACCESS_TOKEN_TTL_MS).toISOString();
    const refreshExpiresAt = new Date(nowMs + MCP_REFRESH_TOKEN_TTL_MS).toISOString();

    await run(
      tx,
      `INSERT INTO oauth_grants
         (id, username, client_id, client_name, client_type, auth_class, strong_at, grant_data, refresh_token_hash, resource, origin, created_at, last_seen, expires_at)
       VALUES ($1, $2, $3, $4, 'mcp', $5, $6, $7::jsonb, $8, $9, $10, $11, $11, $12)`,
      [
        grantId,
        claimed.username,
        claimed.client_id,
        grantData.clientName,
        authClass,
        strongAt,
        JSON.stringify(grantData),
        hashOAuthToken(refreshToken),
        claimed.resource,
        claimed.origin,
        nowIso,
        refreshExpiresAt,
      ],
    );

    // sessions.token_hash stores SHA-256 of the raw 64-hex token (without the dkm_ wire prefix).
    await run(
      tx,
      `INSERT INTO sessions
         (token_hash, username, created_at, signed_in_at, last_seen, strong_at, client, mcp_grant, gate, auth_class, oauth_grant_id, expires_at)
       VALUES ($1, $2, $3, $3, $3, $4, 'mcp', NULL, NULL, $5, $6, $7)`,
      [
        hashOAuthToken(rawAccessToken),
        claimed.username,
        nowIso,
        strongAt,
        authClass,
        grantId,
        accessExpiresAt,
      ],
    );

    await run(
      tx,
      "UPDATE oauth_auth_codes SET grant_id = $2 WHERE code_hash = $1 AND client_type = 'mcp'",
      [codeHash, grantId],
    );
    await touchOAuthClient(tx, claimed.client_id);

    return {
      ok: true,
      token: {
        accessToken: `${MCP_ACCESS_TOKEN_PREFIX}${rawAccessToken}`,
        refreshToken,
        expiresIn: MCP_ACCESS_TOKEN_TTL_SECONDS,
        scope: grantData.scopes.join(' '),
      },
    };
  });
}

/**
 * Exchanges a `dkr_*` MCP refresh token for a fresh 1-hour `dkm_*` access token, rotating the refresh token
 * and preserving `strong_at`, `grant_data`, `auth_class`, `resource`, `origin`, and `signed_in_at`.
 */
export async function refreshMcpGrant(
  store: Store,
  params: { refreshToken: string; clientId: string; resource?: string },
): Promise<McpRefreshResult> {
  const parsed = parseAndVerifyRefreshToken(store, params.refreshToken);
  if (!parsed) return { ok: false, error: 'invalid_grant' };
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const accessExpiresAt = new Date(nowMs + MCP_ACCESS_TOKEN_TTL_MS).toISOString();
  const refreshExpiresAt = new Date(nowMs + MCP_REFRESH_TOKEN_TTL_MS).toISOString();
  const oldHash = hashOAuthToken(params.refreshToken);

  return transaction(store, async (tx) => {
    const grant = await one<{
      id: string;
      username: string;
      client_id: string;
      auth_class: string;
      strong_at: string | Date | null;
      grant_data: unknown;
      resource: string | null;
      origin: string | null;
      created_at: string | Date;
      refresh_token_hash: string;
    }>(
      tx,
      `SELECT id, username, client_id, auth_class, strong_at, grant_data, resource, origin, created_at, refresh_token_hash
       FROM oauth_grants
       WHERE id = $1
         AND client_id = $2
         AND client_type = 'mcp'
         AND expires_at > now()
       FOR UPDATE`,
      [parsed.grantId, params.clientId],
    );
    if (!grant) return { ok: false, error: 'invalid_grant' };

    if (!timingSafeEqualString(grant.refresh_token_hash, oldHash)) {
      const newest = await one<{ created_at: string | Date }>(
        tx,
        'SELECT created_at FROM sessions WHERE oauth_grant_id = $1 ORDER BY created_at DESC LIMIT 1',
        [grant.id],
      );
      const newestMs = newest ? new Date(newest.created_at).getTime() : 0;
      if (newest && Date.now() - newestMs < REFRESH_TOKEN_REPLAY_GRACE_MS) {
        return { ok: false, error: 'invalid_grant' };
      }
      // Commit replay revocation (RFC 9700 §4.14.2) by returning rather than throwing.
      await run(tx, "DELETE FROM oauth_grants WHERE id = $1 AND client_type = 'mcp'", [grant.id]);
      return { ok: false, error: 'invalid_grant' };
    }

    if (params.resource && !mcpResourcesMatch(grant.resource, params.resource)) {
      return { ok: false, error: 'invalid_target' };
    }

    const grantData = sanitizeMcpGrant(grant.grant_data);
    if (!grantData) return { ok: false, error: 'invalid_grant' };
    const authClass = toAuthClass(grant.auth_class);
    const strongAt = authClass === 'social_resident' ? null : toIsoOrNull(grant.strong_at);
    const newRefreshToken = issueRefreshToken(store, grant.id);
    const rawAccessToken = crypto.randomBytes(32).toString('hex');

    await run(
      tx,
      `UPDATE oauth_grants
       SET refresh_token_hash = $2,
           expires_at = GREATEST(expires_at, $3),
           last_seen = CASE WHEN last_seen < now() - INTERVAL '1 minute' THEN now() ELSE last_seen END
       WHERE id = $1 AND client_type = 'mcp'`,
      [grant.id, hashOAuthToken(newRefreshToken), refreshExpiresAt],
    );

    await run(
      tx,
      `INSERT INTO sessions
         (token_hash, username, created_at, signed_in_at, last_seen, strong_at, client, mcp_grant, gate, auth_class, oauth_grant_id, expires_at)
       VALUES ($1, $2, $3, $4, $3, $5, 'mcp', NULL, NULL, $6, $7, $8)`,
      [
        hashOAuthToken(rawAccessToken),
        grant.username,
        nowIso,
        new Date(grant.created_at).toISOString(),
        strongAt,
        authClass,
        grant.id,
        accessExpiresAt,
      ],
    );

    await touchOAuthClient(tx, grant.client_id);

    return {
      ok: true,
      token: {
        accessToken: `${MCP_ACCESS_TOKEN_PREFIX}${rawAccessToken}`,
        refreshToken: newRefreshToken,
        expiresIn: MCP_ACCESS_TOKEN_TTL_SECONDS,
        scope: grantData.scopes.join(' '),
      },
    };
  });
}

/**
 * RFC 7009 revocation for MCP OAuth tokens: deletes the `oauth_grants` row (`client_type = 'mcp'`)
 * matching either a `dkr_*` refresh token or a `dkm_*` access token (cascading child sessions).
 */
export async function revokeMcpToken(
  store: Store,
  token: string,
  clientId?: string,
): Promise<boolean> {
  if (!token) return false;
  if (token.startsWith(MCP_REFRESH_TOKEN_PREFIX)) {
    const parsed = parseAndVerifyRefreshToken(store, token);
    if (!parsed) return false;
    return clientId
      ? (await run(
          store,
          "DELETE FROM oauth_grants WHERE id = $1 AND refresh_token_hash = $2 AND client_id = $3 AND client_type = 'mcp'",
          [parsed.grantId, hashOAuthToken(token), clientId],
        )) > 0
      : (await run(
          store,
          "DELETE FROM oauth_grants WHERE id = $1 AND refresh_token_hash = $2 AND client_type = 'mcp'",
          [parsed.grantId, hashOAuthToken(token)],
        )) > 0;
  }
  const match = MCP_ACCESS_TOKEN_RE.exec(token);
  if (match?.[1]) {
    const tokenHash = hashOAuthToken(match[1]);
    return clientId
      ? (await run(
          store,
          `DELETE FROM oauth_grants
           WHERE client_type = 'mcp'
             AND client_id = $2
             AND id = (
               SELECT oauth_grant_id FROM sessions WHERE token_hash = $1 AND oauth_grant_id IS NOT NULL
             )`,
          [tokenHash, clientId],
        )) > 0
      : (await run(
          store,
          `DELETE FROM oauth_grants
           WHERE client_type = 'mcp'
             AND id = (
               SELECT oauth_grant_id FROM sessions WHERE token_hash = $1 AND oauth_grant_id IS NOT NULL
             )`,
          [tokenHash],
        )) > 0;
  }
  return false;
}

/**
 * Verifies a `dkm_*` MCP access token against active `sessions` + `oauth_grants` rows (`client_type = 'mcp'`),
 * enforcing exact `origin` and RFC 8707 `resource` binding (ignoring fragment and single trailing slash).
 */
export async function verifyMcpAccessToken(
  store: Store,
  input: { token: string; origin: string; resource: string },
): Promise<McpVerifyTokenResult> {
  const match = MCP_ACCESS_TOKEN_RE.exec(input.token);
  if (!match?.[1]) return { active: false };
  const row = await one<{
    username: string;
    expires_at: string | Date;
    auth_class: string | null;
    client_id: string;
    origin: string | null;
    resource: string | null;
    grant_data: unknown;
    grant_auth_class: string | null;
  }>(
    store,
    `SELECT s.username, s.expires_at, s.auth_class,
            g.client_id, g.origin, g.resource, g.grant_data, g.auth_class AS grant_auth_class
     FROM sessions s
     JOIN oauth_grants g ON g.id = s.oauth_grant_id
     WHERE s.token_hash = $1
       AND g.client_type = 'mcp'
       AND s.expires_at IS NOT NULL
       AND s.expires_at > now()
       AND g.expires_at > now()`,
    [hashOAuthToken(match[1])],
  );
  if (!row || !row.origin || !row.resource) return { active: false };
  if (row.origin.toLowerCase() !== input.origin.trim().toLowerCase()) return { active: false };
  if (!mcpResourcesMatch(row.resource, input.resource)) return { active: false };
  const mcpGrant = sanitizeMcpGrant(row.grant_data);
  if (!mcpGrant) return { active: false };
  const authClass = toAuthClass(row.auth_class ?? row.grant_auth_class);
  return {
    active: true,
    tokenType: 'oauth_mcp',
    clientId: row.client_id,
    scopes: mcpGrant.scopes,
    expiresAt: Math.floor(new Date(row.expires_at).getTime() / 1000),
    resource: row.resource,
    user: row.username,
    authClass,
    extra: {
      user: row.username,
      authClass,
      origin: row.origin,
      mcpGrant,
    },
  };
}

/** Prunes expired MCP OAuth rows and stale (>90d unused) unreferenced `oauth_clients` rows. */
export async function sweepMcpOAuth(
  store: Store,
): Promise<{ consents: number; authCodes: number; grants: number; clients: number }> {
  const consents = await run(
    store,
    "DELETE FROM oauth_consents WHERE client_type = 'mcp' AND expires_at <= now()",
  );
  const authCodes = await run(
    store,
    "DELETE FROM oauth_auth_codes WHERE client_type = 'mcp' AND expires_at <= now()",
  );
  const grants = await run(
    store,
    "DELETE FROM oauth_grants WHERE client_type = 'mcp' AND expires_at <= now()",
  );
  const clients = await run(
    store,
    `DELETE FROM oauth_clients c
     WHERE COALESCE(c.last_used_at, c.created_at) < now() - ($1::int * INTERVAL '1 day')
       AND NOT EXISTS (SELECT 1 FROM oauth_grants WHERE client_id = c.client_id)
       AND NOT EXISTS (SELECT 1 FROM oauth_consents WHERE client_id = c.client_id)
       AND NOT EXISTS (SELECT 1 FROM oauth_auth_codes WHERE client_id = c.client_id)`,
    [OAUTH_CLIENT_STALE_DAYS],
  );
  return { consents, authCodes, grants, clients };
}
