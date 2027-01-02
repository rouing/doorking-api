/**
 * @module src/oauth-alexa
 *
 * PostgreSQL-backed OAuth 2.0 store for Alexa Smart Home v3 Account Linking (`oauth_consents`,
 * `oauth_auth_codes`, `oauth_grants`, and child `sessions` rows). Pure `src/` module with zero `web/` imports.
 */
import crypto from 'node:crypto';
import { one, run, transaction, type Store } from './db.ts';
import { userKey } from './text.ts';
import {
  lockOAuthOwner,
  readSessionStepUp,
  sanitizeMcpGrant,
  type McpGrant,
  type SessionAuthClass,
} from './users.ts';

export const ALEXA_CONSENT_TTL_MS = 10 * 60_000;
export const ALEXA_AUTH_CODE_TTL_MS = 10 * 60_000;
export const ALEXA_ACCESS_TOKEN_TTL_SECONDS = 3600;
export const ALEXA_ACCESS_TOKEN_TTL_MS = ALEXA_ACCESS_TOKEN_TTL_SECONDS * 1000;
export const ALEXA_REFRESH_TOKEN_TTL_DAYS = 365;
export const ALEXA_REFRESH_TOKEN_TTL_MS = ALEXA_REFRESH_TOKEN_TTL_DAYS * 86_400_000;
export const ALEXA_ACCESS_TOKEN_PREFIX = 'dks_';
export const ALEXA_REFRESH_TOKEN_PREFIX = 'dkr_';

const CONSENT_ID_RE = /^[0-9a-f]{32}$/;
const GRANT_ID_RE = /^[0-9a-f]{16}$/;
const PKCE_VERIFIER_RE = /^[A-Za-z0-9\-._~]{43,128}$/;
const PKCE_CHALLENGE_RE = /^[A-Za-z0-9\-_]{43}$/;

export interface OAuthConsent {
  id: string;
  browserHash: string;
  clientId: string;
  redirectUri: string;
  state: string;
  scope: string;
  codeChallenge: string;
  username: string | null;
  sessionHash: string | null;
  createdAt: string;
  expiresAt: string;
}

export interface AlexaGrant {
  id: string;
  username: string;
  clientId: string;
  clientName: string;
  clientType: 'alexa';
  authClass: SessionAuthClass;
  strongAt: string | null;
  grantData: McpGrant;
  createdAt: string;
  lastSeen: string;
  expiresAt: string;
}

export interface AlexaTokenResponse {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  scope: string;
}

export type AlexaExchangeResult =
  | { ok: true; token: AlexaTokenResponse }
  | { ok: false; error: 'invalid_grant'; replayed?: boolean };

export type AlexaRefreshResult =
  { ok: true; token: AlexaTokenResponse } | { ok: false; error: 'invalid_grant' };

interface OAuthConsentRow {
  id: string;
  browser_hash: string;
  client_id: string;
  redirect_uri: string;
  state: string;
  scope: string;
  code_challenge: string;
  username: string | null;
  session_hash: string | null;
  created_at: string;
  expires_at: string;
}

interface OAuthGrantRow {
  id: string;
  username: string;
  client_id: string;
  client_name: string;
  client_type: string;
  auth_class: string;
  strong_at: string | Date | null;
  grant_data: unknown;
  created_at: string;
  last_seen: string;
  expires_at: string;
}

interface OAuthAuthCodeRow {
  code_hash: string;
  username: string;
  client_id: string;
  redirect_uri: string;
  code_challenge: string;
  auth_class: string;
  strong_at: string | Date | null;
  grant_data: unknown;
  grant_id: string | null;
  expires_at: string;
  consumed_at: string | null;
}

const toAuthClass = (raw: string | null | undefined): SessionAuthClass =>
  raw === 'social_resident' ? 'social_resident' : 'full';

const toIsoOrNull = (raw: string | Date | null | undefined): string | null =>
  raw ? new Date(raw).toISOString() : null;

const consentFromRow = (row: OAuthConsentRow): OAuthConsent => ({
  id: row.id,
  browserHash: row.browser_hash,
  clientId: row.client_id,
  redirectUri: row.redirect_uri,
  state: row.state,
  scope: row.scope,
  codeChallenge: row.code_challenge,
  username: row.username,
  sessionHash: row.session_hash,
  createdAt: new Date(row.created_at).toISOString(),
  expiresAt: new Date(row.expires_at).toISOString(),
});

const grantFromRow = (row: OAuthGrantRow): AlexaGrant | null => {
  const grantData = sanitizeMcpGrant(row.grant_data);
  if (!grantData) return null;
  return {
    id: row.id,
    username: row.username,
    clientId: row.client_id,
    clientName: row.client_name,
    clientType: 'alexa',
    authClass: toAuthClass(row.auth_class),
    strongAt: toIsoOrNull(row.strong_at),
    grantData,
    createdAt: new Date(row.created_at).toISOString(),
    lastSeen: new Date(row.last_seen).toISOString(),
    expiresAt: new Date(row.expires_at).toISOString(),
  };
};

/** SHA-256 hex digest for OAuth secrets, cookies, authorization codes, and refresh tokens. */
export function hashOAuthToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

/** Length-safe constant-time string comparison via SHA-256 digest equality. */
export function timingSafeEqualString(a: string, b: string): boolean {
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

/** True when `challenge` is a 43-character base64url-encoded SHA-256 PKCE S256 challenge. */
export function isValidCodeChallenge(challenge: string): boolean {
  return PKCE_CHALLENGE_RE.test(challenge);
}

/** Verifies an RFC 7636 PKCE `S256` verifier against the stored code challenge. */
export function verifyPkceS256(codeVerifier: string, codeChallenge: string): boolean {
  if (!PKCE_VERIFIER_RE.test(codeVerifier) || !PKCE_CHALLENGE_RE.test(codeChallenge)) {
    return false;
  }
  const computed = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
  return timingSafeEqualString(computed, codeChallenge);
}

/** Creates a 10-minute `oauth_consents` row binding the OAuth transaction to the browser cookie hash. */
export async function createOAuthConsent(
  store: Store,
  input: {
    browserHash: string;
    clientId: string;
    redirectUri: string;
    state: string;
    scope: string;
    codeChallenge: string;
  },
): Promise<OAuthConsent> {
  const id = crypto.randomBytes(16).toString('hex');
  const nowMs = Date.now();
  const expiresAt = new Date(nowMs + ALEXA_CONSENT_TTL_MS).toISOString();
  const row = await one<OAuthConsentRow>(
    store,
    `INSERT INTO oauth_consents
       (id, browser_hash, client_id, client_type, redirect_uri, state, scope, code_challenge, created_at, expires_at)
     VALUES ($1, $2, $3, 'alexa', $4, $5, $6, $7, $8, $9)
     RETURNING *`,
    [
      id,
      input.browserHash,
      input.clientId,
      input.redirectUri,
      input.state,
      input.scope,
      input.codeChallenge,
      new Date(nowMs).toISOString(),
      expiresAt,
    ],
  );
  if (!row) throw new Error('Failed to insert oauth_consents row');
  return consentFromRow(row);
}

/** Loads an unexpired `oauth_consents` row by its 32-hex ID. */
export async function findOAuthConsent(
  store: Store,
  consentId: string,
): Promise<OAuthConsent | null> {
  const id = consentId.trim().toLowerCase();
  if (!CONSENT_ID_RE.test(id)) return null;
  const row = await one<OAuthConsentRow>(
    store,
    "SELECT * FROM oauth_consents WHERE id = $1 AND client_type = 'alexa' AND expires_at > now()",
    [id],
  );
  return row ? consentFromRow(row) : null;
}

/** Binds the authenticated user and cookie session hash to an active consent row matching `browserHash`. */
export async function bindOAuthConsentSession(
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
       WHERE id = $1 AND browser_hash = $2 AND client_type = 'alexa' AND expires_at > now()`,
      [id, params.browserHash, userKey(params.username), params.sessionHash],
    )) > 0
  );
}

/** Deletes an `oauth_consents` row scoped to `browserHash` and returns it if deleted. */
export async function deleteOAuthConsent(
  store: Store,
  consentId: string,
  browserHash: string,
): Promise<OAuthConsent | null> {
  const id = consentId.trim().toLowerCase();
  if (!CONSENT_ID_RE.test(id)) return null;
  const row = await one<OAuthConsentRow>(
    store,
    "DELETE FROM oauth_consents WHERE id = $1 AND browser_hash = $2 AND client_type = 'alexa' RETURNING *",
    [id, browserHash],
  );
  return row ? consentFromRow(row) : null;
}

/**
 * Atomically deletes the bound consent row (`RETURNING`) and inserts a single-use authorization code
 * in one transaction. Returns `null` if no matching unexpired consent row existed.
 */
export async function consumeOAuthConsentAndIssueCode(
  store: Store,
  params: {
    consentId: string;
    browserHash: string;
    username: string;
    sessionHash: string;
    authClass: SessionAuthClass;
    stepUpMs: number;
    grantData: McpGrant;
  },
): Promise<{ code: string; redirectUri: string; state: string } | null> {
  const id = params.consentId.trim().toLowerCase();
  if (!CONSENT_ID_RE.test(id)) return null;
  const sanitizedGrant = sanitizeMcpGrant({ ...params.grantData, allowActivity: false });
  if (!sanitizedGrant) return null;
  const user = userKey(params.username);
  const authClass: SessionAuthClass =
    params.authClass === 'social_resident' ? 'social_resident' : 'full';

  return transaction(store, async (tx) => {
    if (!(await lockOAuthOwner(tx, user))) return null;
    const nowMs = Date.now();
    const proof = await readSessionStepUp(tx, {
      username: user,
      sessionHash: params.sessionHash,
      authClass,
      stepUpMs: params.stepUpMs,
      nowMs,
    });
    if (!proof) return null;
    const { strongAt } = proof;

    const consent = await one<OAuthConsentRow>(
      tx,
      `DELETE FROM oauth_consents
       WHERE id = $1
         AND browser_hash = $2
         AND username = $3
         AND session_hash = $4
         AND client_type = 'alexa'
         AND expires_at > $5
       RETURNING *`,
      [id, params.browserHash, user, params.sessionHash, new Date(nowMs).toISOString()],
    );
    if (!consent) return null;

    const code = crypto.randomBytes(32).toString('hex');
    const expiresAt = new Date(nowMs + ALEXA_AUTH_CODE_TTL_MS).toISOString();
    await run(
      tx,
      `INSERT INTO oauth_auth_codes
         (code_hash, username, client_id, client_type, redirect_uri, code_challenge, auth_class, strong_at, grant_data, grant_id, created_at, expires_at, consumed_at)
       VALUES ($1, $2, $3, 'alexa', $4, $5, $6, $7, $8::jsonb, NULL, $9, $10, NULL)`,
      [
        hashOAuthToken(code),
        user,
        consent.client_id,
        consent.redirect_uri,
        consent.code_challenge,
        authClass,
        strongAt,
        JSON.stringify(sanitizedGrant),
        new Date(nowMs).toISOString(),
        expiresAt,
      ],
    );
    return {
      code,
      redirectUri: consent.redirect_uri,
      state: consent.state,
    };
  });
}

/**
 * Atomically consumes a single-use authorization code, verifies client/redirect/PKCE S256,
 * and creates `oauth_grants` + 1-hour `sessions` rows in one transaction.
 * Replaying a consumed code commits deletion of the issued `oauth_grants` row (RFC 6749 §10.5).
 */
export async function exchangeAlexaAuthCode(
  store: Store,
  params: {
    code: string;
    clientId: string;
    redirectUri: string;
    codeVerifier: string;
  },
): Promise<AlexaExchangeResult> {
  if (!params.code) return { ok: false, error: 'invalid_grant' };
  const codeHash = hashOAuthToken(params.code);

  return transaction(store, async (tx) => {
    const prelim = await one<{ username: string }>(
      tx,
      "SELECT username FROM oauth_auth_codes WHERE code_hash = $1 AND client_type = 'alexa'",
      [codeHash],
    );
    if (!prelim || !(await lockOAuthOwner(tx, prelim.username))) {
      return { ok: false, error: 'invalid_grant' };
    }
    const claimed = await one<OAuthAuthCodeRow>(
      tx,
      `UPDATE oauth_auth_codes
       SET consumed_at = now()
       WHERE code_hash = $1 AND client_type = 'alexa' AND consumed_at IS NULL
       RETURNING *`,
      [codeHash],
    );

    if (!claimed) {
      const existing = await one<{ grant_id: string | null; consumed_at: string | null }>(
        tx,
        "SELECT grant_id, consumed_at FROM oauth_auth_codes WHERE code_hash = $1 AND client_type = 'alexa'",
        [codeHash],
      );
      if (existing?.consumed_at) {
        if (existing.grant_id) {
          // Commit replay revocation by returning rather than throwing.
          await run(tx, "DELETE FROM oauth_grants WHERE id = $1 AND client_type = 'alexa'", [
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

    const grantData = sanitizeMcpGrant(claimed.grant_data);
    if (!grantData) return { ok: false, error: 'invalid_grant' };
    const normalizedGrantData: McpGrant = { ...grantData, allowActivity: false };
    const clientName = normalizedGrantData.clientName;
    const authClass = toAuthClass(claimed.auth_class);
    const grantId = crypto.randomBytes(8).toString('hex');
    const refreshToken = `${ALEXA_REFRESH_TOKEN_PREFIX}${crypto.randomBytes(32).toString('hex')}`;
    const rawAccessToken = crypto.randomBytes(32).toString('hex');
    const nowIso = new Date(nowMs).toISOString();
    const accessExpiresAt = new Date(nowMs + ALEXA_ACCESS_TOKEN_TTL_MS).toISOString();
    const refreshExpiresAt = new Date(nowMs + ALEXA_REFRESH_TOKEN_TTL_MS).toISOString();

    const strongAt = toIsoOrNull(claimed.strong_at);

    await run(
      tx,
      `INSERT INTO oauth_grants
         (id, username, client_id, client_name, client_type, auth_class, strong_at, grant_data, refresh_token_hash, created_at, last_seen, expires_at)
       VALUES ($1, $2, $3, $4, 'alexa', $5, $6, $7::jsonb, $8, $9, $9, $10)`,
      [
        grantId,
        claimed.username,
        claimed.client_id,
        clientName,
        authClass,
        strongAt,
        JSON.stringify(normalizedGrantData),
        hashOAuthToken(refreshToken),
        nowIso,
        refreshExpiresAt,
      ],
    );

    // sessions.token_hash stores SHA-256 of the raw 64-hex token (without the dks_ wire prefix).
    await run(
      tx,
      `INSERT INTO sessions
         (token_hash, username, created_at, last_seen, strong_at, client, mcp_grant, gate, auth_class, oauth_grant_id, expires_at)
       VALUES ($1, $2, $3, $3, $4, 'web', NULL, NULL, $5, $6, $7)`,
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
      "UPDATE oauth_auth_codes SET grant_id = $2 WHERE code_hash = $1 AND client_type = 'alexa'",
      [codeHash, grantId],
    );

    return {
      ok: true,
      token: {
        accessToken: `${ALEXA_ACCESS_TOKEN_PREFIX}${rawAccessToken}`,
        refreshToken,
        expiresIn: ALEXA_ACCESS_TOKEN_TTL_SECONDS,
        scope: normalizedGrantData.scopes.join(' '),
      },
    };
  });
}

/**
 * Exchanges a stable sliding 365-day `dkr_*` refresh token for a fresh 1-hour `dks_*` access token,
 * extending `expires_at` and returning the same `refreshToken` without invalidating concurrent tokens.
 */
export async function refreshAlexaGrant(
  store: Store,
  params: { refreshToken: string; clientId: string },
): Promise<AlexaRefreshResult> {
  if (!params.refreshToken.startsWith(ALEXA_REFRESH_TOKEN_PREFIX)) {
    return { ok: false, error: 'invalid_grant' };
  }
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const accessExpiresAt = new Date(nowMs + ALEXA_ACCESS_TOKEN_TTL_MS).toISOString();
  const refreshExpiresAt = new Date(nowMs + ALEXA_REFRESH_TOKEN_TTL_MS).toISOString();
  const refreshHash = hashOAuthToken(params.refreshToken);

  return transaction(store, async (tx) => {
    const prelim = await one<{ username: string }>(
      tx,
      `SELECT username FROM oauth_grants
       WHERE refresh_token_hash = $1 AND client_id = $2 AND client_type = 'alexa'`,
      [refreshHash, params.clientId],
    );
    if (!prelim || !(await lockOAuthOwner(tx, prelim.username))) {
      return { ok: false, error: 'invalid_grant' };
    }
    // Keep plain UPDATE without FOR UPDATE or refresh_token_hash change so Alexa event enqueue never skips this grant.
    const grant = await one<{
      id: string;
      username: string;
      auth_class: string;
      strong_at: string | Date | null;
      grant_data: unknown;
    }>(
      tx,
      `UPDATE oauth_grants
       SET expires_at = GREATEST(expires_at, $3),
           last_seen = CASE WHEN last_seen < now() - INTERVAL '1 minute' THEN now() ELSE last_seen END
       WHERE refresh_token_hash = $1
         AND client_id = $2
         AND client_type = 'alexa'
         AND expires_at > now()
       RETURNING id, username, auth_class, strong_at, grant_data`,
      [refreshHash, params.clientId, refreshExpiresAt],
    );
    if (!grant) return { ok: false, error: 'invalid_grant' };

    const grantData = sanitizeMcpGrant(grant.grant_data);
    if (!grantData) return { ok: false, error: 'invalid_grant' };

    const rawAccessToken = crypto.randomBytes(32).toString('hex');
    await run(
      tx,
      `INSERT INTO sessions
         (token_hash, username, created_at, last_seen, strong_at, client, mcp_grant, gate, auth_class, oauth_grant_id, expires_at)
       VALUES ($1, $2, $3, $3, $4, 'web', NULL, NULL, $5, $6, $7)`,
      [
        hashOAuthToken(rawAccessToken),
        grant.username,
        nowIso,
        toIsoOrNull(grant.strong_at),
        toAuthClass(grant.auth_class),
        grant.id,
        accessExpiresAt,
      ],
    );

    return {
      ok: true,
      token: {
        accessToken: `${ALEXA_ACCESS_TOKEN_PREFIX}${rawAccessToken}`,
        refreshToken: params.refreshToken,
        expiresIn: ALEXA_ACCESS_TOKEN_TTL_SECONDS,
        scope: grantData.scopes.join(' '),
      },
    };
  });
}

/**
 * RFC 7009 revocation: deletes only the `oauth_grants` row matching a `dkr_*` refresh token
 * or a `dks_*` access token (cascading that grant's child sessions and event grant).
 */
export async function revokeAlexaToken(store: Store, token: string): Promise<boolean> {
  if (!token) return false;
  if (token.startsWith(ALEXA_REFRESH_TOKEN_PREFIX)) {
    return (
      (await run(
        store,
        "DELETE FROM oauth_grants WHERE refresh_token_hash = $1 AND client_type = 'alexa'",
        [hashOAuthToken(token)],
      )) > 0
    );
  }
  if (token.startsWith(ALEXA_ACCESS_TOKEN_PREFIX)) {
    const raw = token.slice(ALEXA_ACCESS_TOKEN_PREFIX.length);
    if (!raw) return false;
    return (
      (await run(
        store,
        `DELETE FROM oauth_grants
         WHERE client_type = 'alexa'
           AND id = (
             SELECT oauth_grant_id FROM sessions WHERE token_hash = $1 AND oauth_grant_id IS NOT NULL
           )`,
        [hashOAuthToken(raw)],
      )) > 0
    );
  }
  return false;
}

/** Loads a live (unexpired) Alexa OAuth grant by its 16-hex ID. */
export async function findAlexaGrant(store: Store, grantId: string): Promise<AlexaGrant | null> {
  if (!GRANT_ID_RE.test(grantId)) return null;
  const row = await one<OAuthGrantRow>(
    store,
    "SELECT * FROM oauth_grants WHERE id = $1 AND client_type = 'alexa' AND expires_at > now()",
    [grantId],
  );
  return row ? grantFromRow(row) : null;
}

/** Prunes expired `oauth_consents`, `oauth_auth_codes`, and `oauth_grants` rows. */
export async function sweepAlexaOAuth(
  store: Store,
): Promise<{ consents: number; authCodes: number; grants: number }> {
  const consents = await run(
    store,
    `DELETE FROM oauth_consents
     WHERE id IN (
       SELECT id FROM oauth_consents
       WHERE client_type = 'alexa' AND expires_at <= now()
       FOR UPDATE SKIP LOCKED
     )`,
  );
  const authCodes = await run(
    store,
    `DELETE FROM oauth_auth_codes
     WHERE code_hash IN (
       SELECT code_hash FROM oauth_auth_codes
       WHERE client_type = 'alexa' AND expires_at <= now()
       FOR UPDATE SKIP LOCKED
     )`,
  );
  const grants = await run(
    store,
    `DELETE FROM oauth_grants
     WHERE id IN (
       SELECT id FROM oauth_grants
       WHERE client_type = 'alexa' AND expires_at <= now()
       FOR UPDATE SKIP LOCKED
     )`,
  );
  return { consents, authCodes, grants };
}
