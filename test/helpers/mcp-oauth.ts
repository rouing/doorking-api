import crypto from 'node:crypto';
import * as dk from '../../index.ts';
import {
  MCP_ACCESS_TOKEN_PREFIX,
  MCP_ACCESS_TOKEN_TTL_MS,
  MCP_REFRESH_TOKEN_PREFIX,
  MCP_REFRESH_TOKEN_TTL_MS,
  hashOAuthToken,
} from '../../src/oauth-mcp.ts';
import type { McpGrant, SessionAuthClass } from '../../src/users.ts';

export interface SeedMcpOAuthOptions {
  username: string;
  mcpGrant: McpGrant;
  origin?: string | null;
  resource?: string | null;
  strongAt?: string | Date | number | null;
  clientId?: string;
  authClass?: SessionAuthClass;
}

export interface SeededMcpOAuthSession {
  token: string;
  grantId: string;
  rawToken: string;
}

/**
 * Seeds a real `oauth_clients` + `oauth_grants` (`client_type = 'mcp'`) + `sessions` (`dkm_*`) row
 * with `sessions.mcp_grant = NULL` and a 1-hour explicit `expires_at`.
 */
export async function seedMcpOAuthSession(
  store: dk.Store,
  opts: SeedMcpOAuthOptions,
): Promise<SeededMcpOAuthSession> {
  const authClass: SessionAuthClass = opts.authClass ?? 'full';
  const sanitized = dk.sanitizeMcpGrant(opts.mcpGrant) ?? {
    clientName: opts.mcpGrant.clientName || 'MCP Test',
    scopes: opts.mcpGrant.scopes,
    relays: opts.mcpGrant.relays,
    allowActivity: Boolean(opts.mcpGrant.allowActivity),
  };
  const clientId = opts.clientId ?? 'test-mcp-client';
  const grantId = crypto.randomBytes(8).toString('hex');
  const rawToken = crypto.randomBytes(32).toString('hex');
  const refreshSecret = crypto.randomBytes(32).toString('hex');
  const refreshTokenHash = hashOAuthToken(`${MCP_REFRESH_TOKEN_PREFIX}${grantId}_${refreshSecret}`);
  const origin = opts.origin ?? null;
  const resource = opts.resource ?? null;
  const strongAt =
    authClass === 'social_resident' || opts.strongAt === null || opts.strongAt === undefined
      ? null
      : new Date(opts.strongAt).toISOString();
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const accessExpiresAt = new Date(nowMs + MCP_ACCESS_TOKEN_TTL_MS).toISOString();
  const refreshExpiresAt = new Date(nowMs + MCP_REFRESH_TOKEN_TTL_MS).toISOString();

  await dk.run(
    store,
    `INSERT INTO oauth_clients
       (client_id, client_name, redirect_uris, token_endpoint_auth_method, grant_types, response_types, registered_origin)
     VALUES ($1, $2, $3::jsonb, 'none', '["authorization_code","refresh_token"]'::jsonb, '["code"]'::jsonb, $4)
     ON CONFLICT (client_id) DO NOTHING`,
    [
      clientId,
      sanitized.clientName,
      JSON.stringify(['https://mcp.example.com/cb']),
      origin ?? 'https://hub.example.com',
    ],
  );

  await dk.run(
    store,
    `INSERT INTO oauth_grants
       (id, username, client_id, client_name, client_type, auth_class, strong_at, grant_data, refresh_token_hash, resource, origin, created_at, last_seen, expires_at)
     VALUES ($1, $2, $3, $4, 'mcp', $5, $6, $7::jsonb, $8, $9, $10, $11, $11, $12)`,
    [
      grantId,
      opts.username,
      clientId,
      sanitized.clientName,
      authClass,
      strongAt,
      JSON.stringify(sanitized),
      refreshTokenHash,
      resource,
      origin,
      nowIso,
      refreshExpiresAt,
    ],
  );

  await dk.run(
    store,
    `INSERT INTO sessions
       (token_hash, username, created_at, signed_in_at, last_seen, strong_at, client, mcp_grant, gate, auth_class, oauth_grant_id, expires_at)
     VALUES ($1, $2, $3, $3, $3, $4, 'mcp', NULL, NULL, $5, $6, $7)`,
    [
      hashOAuthToken(rawToken),
      opts.username,
      nowIso,
      strongAt,
      authClass,
      grantId,
      accessExpiresAt,
    ],
  );

  return {
    token: `${MCP_ACCESS_TOKEN_PREFIX}${rawToken}`,
    grantId,
    rawToken,
  };
}
