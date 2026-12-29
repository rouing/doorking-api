/**
 * @module web/routes/oauth-mcp
 *
 * OAuth 2.1 Authorization Server routes for MCP clients: RFC 8414 metadata, RFC 7591 dynamic client
 * registration, Authorization Code + mandatory PKCE (S256), RFC 8707 resource binding, rotating
 * refresh tokens, RFC 7009 revocation, and internal token verification (`/internal/mcp/verify-token`).
 */
import crypto from 'node:crypto';
import type { CookieSerializeOptions } from '@fastify/cookie';
import type { FastifyReply, FastifyRequest } from 'fastify';
import * as dk from '../../index.ts';
import { logger } from '../../src/logging.ts';
import {
  MCP_ACCESS_TOKEN_PREFIX,
  MCP_CONSENT_TTL_MS,
  bindMcpConsentSession,
  consumeMcpConsentAndIssueCode,
  createMcpConsent,
  deleteMcpConsent,
  exchangeMcpAuthCode,
  findMcpConsent,
  findOAuthClient,
  hashOAuthToken,
  isValidCodeChallenge,
  mcpResourcesMatch,
  redirectUriMatches,
  refreshMcpGrant,
  registerOAuthClient,
  revokeMcpToken,
  timingSafeEqualString,
  verifyMcpAccessToken,
} from '../../src/oauth-mcp.ts';
import { requestHost } from '../auth.ts';
import type { Session } from '../context.ts';
import type { Modules } from '../modules.ts';
import { route, type Route } from '../routing.ts';
import {
  mcpOAuthCsp,
  renderMcpConsentPage,
  renderMcpErrorPage,
  renderMcpSameSiteHop,
  renderMcpSignInPage,
  type McpConsentGateOption,
  type McpConsentScopeOption,
  type McpStepUpMode,
} from './oauth-mcp-html.ts';

const CONSENT_COOKIE_NAME = 'dk_mcp_consent';
const CONSENT_COOKIE_RE = /^[0-9a-f]{64}$/;
const CONSENT_ID_RE = /^[0-9a-f]{32}$/;
const MAX_STATE_LEN = 512;
const ALL_SCOPES = [
  'doorking:read',
  'doorking:portal',
  'doorking:stage',
  'doorking:physical',
] as const;
type McpScope = (typeof ALL_SCOPES)[number];

const SCOPE_META: Record<McpScope, { label: string; description: string; requires?: McpScope }> = {
  'doorking:read': {
    label: 'Read gate data',
    description: 'View gate settings, directory entries, schedules, and logs.',
  },
  'doorking:portal': {
    label: 'Resident portal',
    description: 'View resident portal status and momentarily open the entrances selected below.',
  },
  'doorking:stage': {
    label: 'Stage changes',
    description:
      'Pull gates and stage directory or settings edits in the working copy. Requires Read gate data.',
    requires: 'doorking:read',
  },
  'doorking:physical': {
    label: 'Physical control',
    description:
      'Push staged changes to hardware and trigger or hold relays. Requires Read gate data.',
    requires: 'doorking:read',
  },
};

const API_KEY_READ_SCOPES: Partial<Record<dk.ApiKeyScope, true>> = {
  'gate:read': true,
  'directory:read': true,
  'transactions:read': true,
  'insights:read': true,
  'history:read': true,
  'settings:read': true,
  'relays:read': true,
  'schedules:read': true,
  'cameras:read': true,
};
const API_KEY_STAGE_SCOPES: Partial<Record<dk.ApiKeyScope, true>> = {
  'gate:pull': true,
  'directory:write': true,
  'settings:write': true,
};
const API_KEY_PHYSICAL_SCOPES: Partial<Record<dk.ApiKeyScope, true>> = {
  'gate:send': true,
  'relays:trigger': true,
};

function setNoStoreHeaders(reply: FastifyReply): void {
  reply.header('Cache-Control', 'no-store');
  reply.header('Pragma', 'no-cache');
  reply.header('X-Frame-Options', 'DENY');
}

function sendHtml(reply: FastifyReply, status: number, html: string, nonce: string): FastifyReply {
  setNoStoreHeaders(reply);
  return reply
    .code(status)
    .header('Content-Security-Policy', mcpOAuthCsp(nonce))
    .type('text/html; charset=utf-8')
    .send(html);
}

function parseUniqueQuery(rawUrl: string): URLSearchParams | null {
  const qIndex = rawUrl.indexOf('?');
  const params = new URLSearchParams(qIndex === -1 ? '' : rawUrl.slice(qIndex + 1));
  const seen = new Set<string>();
  for (const [k] of params.entries()) {
    if (seen.has(k)) return null;
    seen.add(k);
  }
  return params;
}

function parseRequestedScopes(raw: string): McpScope[] | null {
  const trimmed = raw.trim();
  if (!trimmed) return ['doorking:read', 'doorking:portal'];
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  const out: McpScope[] = [];
  for (const t of tokens) {
    if (!Object.hasOwn(SCOPE_META, t)) continue;
    const scope = t as McpScope;
    const req = SCOPE_META[scope].requires;
    if (req && !out.includes(req)) out.push(req);
    if (!out.includes(scope)) out.push(scope);
  }
  return out.length ? out : null;
}

function formText(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function mapApiKeyScopes(role: dk.GateRole, scopes: dk.ApiKeyScope[] | null): string[] {
  const canWrite = role === 'admin' || role === 'editor';
  if (scopes === null) {
    return canWrite ? ['doorking:read', 'doorking:stage', 'doorking:physical'] : ['doorking:read'];
  }
  const out: string[] = [];
  if (scopes.some((s) => Object.hasOwn(API_KEY_READ_SCOPES, s))) out.push('doorking:read');
  if (canWrite && scopes.some((s) => Object.hasOwn(API_KEY_STAGE_SCOPES, s)))
    out.push('doorking:stage');
  if (canWrite && scopes.some((s) => Object.hasOwn(API_KEY_PHYSICAL_SCOPES, s)))
    out.push('doorking:physical');
  return out;
}

interface ConsentOptions {
  availableScopes: Set<string>;
  gates: McpConsentGateOption[];
  hasStrongAdminGate: boolean;
}

export function oauthMcpRoutes(modules: Modules): Route[] {
  const {
    defaults,
    effectiveRelayLabels,
    openableRelaysFor,
    permittedRelaysForUser,
    prefsOf,
    store,
    SIGN_IN_WINDOW_MS,
  } = modules.context;
  const {
    clientIp,
    hasStrongStepUp,
    hostGatePhone,
    isInternalRequest,
    isPublic,
    loginSsoList,
    originForAllowedHost,
    socialProviders,
    stepUpUntil,
  } = modules.auth;

  const windowSec = Math.max(1, Math.ceil(SIGN_IN_WINDOW_MS / 1000));
  const limiter = (prefix: string, points: number) =>
    dk.createPgRateLimiter(store.pool, {
      keyPrefix: prefix,
      points,
      duration: windowSec,
      failClosed: true,
      schemaName: store.schema,
    });

  const registerLimiter = limiter('mcp_oauth_register', 20);
  const authorizeLimiter = limiter('mcp_oauth_authorize', 60);
  const tokenLimiter = limiter('mcp_oauth_token', 60);
  const revokeLimiter = limiter('mcp_oauth_revoke', 60);
  const approveLimiter = limiter('mcp_oauth_approve', 30);

  const ipKey = (req: FastifyRequest): string => dk.normalizeRateLimitIp(clientIp(req));

  const mcpOriginFor = (req: FastifyRequest): string | null =>
    originForAllowedHost(requestHost(req));

  const consentCookieOpts = (req: FastifyRequest): CookieSerializeOptions => ({
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    secure: isPublic(req),
    maxAge: Math.floor(MCP_CONSENT_TTL_MS / 1000),
  });

  const csrfTokenFor = (consentId: string, browserHash: string, sessionHash: string): string => {
    const key = crypto.createHmac('sha256', store.key).update('mcp-oauth-consent-csrf').digest();
    return crypto
      .createHmac('sha256', key)
      .update(`${consentId}:${browserHash}:${sessionHash}`)
      .digest('hex');
  };

  async function loadConsentOptions(
    session: Session,
    requestedScopes: McpScope[],
    submittedRelays?: ReadonlySet<string>,
  ): Promise<ConsentOptions> {
    const [userGates, userRec] = await Promise.all([
      dk.userGates(store, session.user),
      dk.getUser(store, session.user),
    ]);
    const availableScopes = new Set<string>();
    const gates: McpConsentGateOption[] = [];
    let hasStrongAdminGate = false;

    for (const g of userGates) {
      const prefs = await prefsOf(g.phoneNumber);
      const isSocial = session.authClass === 'social_resident';
      const portal = dk.normalizeResidentPortalPrefs(prefs.residentPortal, g.systemFamily);

      if (isSocial) {
        if (g.role !== 'resident' || !portal.enabled || portal.allowSocialLogin === false) {
          continue;
        }
      }

      const requiresStrongAdmin = g.role === 'admin' && prefs.requireStrongAdmin === true;
      if (requiresStrongAdmin) {
        hasStrongAdminGate = true;
      }

      let relayIds: number[] = [];
      if (isSocial || g.role === 'resident') {
        const unit = await dk.resolveRealOwnedPortalUnit(store, g.phoneNumber, session.user);
        if (unit) {
          if (portal.enabled && (!isSocial || portal.allowSocialLogin !== false)) {
            availableScopes.add('doorking:portal');
          }
          relayIds = await permittedRelaysForUser(g, 'resident', session.user, {
            prefs,
            requireBuzzEnabled: true,
            owned: [dk.noteKey(unit.directoryCode)],
          });
        } else if (isSocial) {
          continue;
        }
      } else {
        availableScopes.add('doorking:read');
        if (g.role === 'admin' || g.role === 'editor') {
          availableScopes.add('doorking:stage');
          availableScopes.add('doorking:physical');
          relayIds = await openableRelaysFor(g, prefs);
        }
        if (g.role === 'admin') {
          availableScopes.add('doorking:portal');
        } else if (portal.enabled) {
          const owned = await dk.ownedPortalUnits(store, g.phoneNumber, session.user);
          if (owned.length > 0) availableScopes.add('doorking:portal');
          if (owned.length > 0 && g.role === 'readonly') {
            relayIds = await permittedRelaysForUser(g, 'readonly', session.user, {
              prefs,
              requireBuzzEnabled: true,
              owned,
            });
          }
        }
      }

      const labels = await effectiveRelayLabels(
        { phoneNumber: g.phoneNumber, systemFamily: g.systemFamily },
        { systemFamily: g.systemFamily, prefs },
      );
      const hiddenSet = new Set(userRec?.hiddenRelays?.[g.phoneNumber.replace(/\D/g, '')] ?? []);
      gates.push({
        phone: g.phoneNumber,
        siteName: (prefs.gateConfig || {}).siteName || g.phoneNumber,
        role: g.role,
        requireStrongAdmin: requiresStrongAdmin,
        relays: relayIds.map((relay) => ({
          relay,
          label: labels[String(relay)] || `Relay ${relay}`,
          checked: submittedRelays
            ? submittedRelays.has(`${g.phoneNumber}:${relay}`)
            : !hiddenSet.has(relay),
        })),
      });
    }

    // Filter available scopes down to those allowed for this authClass.
    if (session.authClass === 'social_resident') {
      for (const s of [...availableScopes]) {
        if (s !== 'doorking:portal') availableScopes.delete(s);
      }
    }

    // Keep only scopes that were both requested and allowed for this user.
    const filtered = new Set<string>();
    for (const s of requestedScopes) {
      if (availableScopes.has(s)) filtered.add(s);
    }

    return {
      availableScopes: filtered,
      gates,
      hasStrongAdminGate,
    };
  }

  function computeStepUpMode(
    session: Session,
    options: ConsentOptions,
    scopes: Iterable<string>,
  ): McpStepUpMode {
    const scopeSet = scopes instanceof Set ? scopes : new Set(scopes);
    if (!scopeSet.has('doorking:stage') && !scopeSet.has('doorking:physical')) return 'none';
    if (options.hasStrongAdminGate) {
      return hasStrongStepUp(session) ? 'none' : 'strong';
    }
    return stepUpUntil(session) !== null ? 'none' : 'standard';
  }

  function buildScopeOptions(
    requestedScopes: string[],
    availableScopes: Set<string>,
    selected?: Set<string>,
  ): McpConsentScopeOption[] {
    return ALL_SCOPES.filter((s) => availableScopes.has(s) && requestedScopes.includes(s)).map(
      (s) => ({
        scope: s,
        label: SCOPE_META[s].label,
        description: SCOPE_META[s].description,
        checked: selected ? selected.has(s) : true,
      }),
    );
  }

  const handleRegister = async ({
    body,
    req,
    reply,
  }: {
    body: Record<string, unknown>;
    req: FastifyRequest;
    reply: FastifyReply;
  }) => {
    setNoStoreHeaders(reply);
    if (!(await registerLimiter.consume(ipKey(req))).allowed) {
      return reply.code(429).send({
        error: 'temporarily_unavailable',
        error_description: 'Too many client registration attempts. Try again later.',
      });
    }
    const origin = mcpOriginFor(req);
    if (!origin) {
      return reply.code(400).send({
        error: 'invalid_request',
        error_description: 'Forbidden host.',
      });
    }
    const result = await registerOAuthClient(store, body, origin);
    if (!result.ok) {
      const status = result.error === 'too_many_clients' ? 429 : 400;
      const error = result.error === 'too_many_clients' ? 'temporarily_unavailable' : result.error;
      return reply.code(status).send({
        error,
        error_description: result.errorDescription,
      });
    }
    const c = result.client;
    return reply.code(201).send({
      client_id: c.clientId,
      client_name: c.clientName,
      redirect_uris: c.redirectUris,
      token_endpoint_auth_method: c.tokenEndpointAuthMethod,
      grant_types: c.grantTypes,
      response_types: c.responseTypes,
      ...(c.scope ? { scope: c.scope } : {}),
      client_id_issued_at: Math.floor(new Date(c.createdAt).getTime() / 1000),
    });
  };

  const handleAuthorize = async ({ req, reply }: { req: FastifyRequest; reply: FastifyReply }) => {
    const nonce = crypto.randomBytes(16).toString('base64');
    if (!(await authorizeLimiter.consume(ipKey(req))).allowed) {
      return sendHtml(
        reply,
        429,
        renderMcpErrorPage('Too many authorization attempts. Please try again shortly.'),
        nonce,
      );
    }
    const origin = mcpOriginFor(req);
    if (!origin) {
      return sendHtml(reply, 400, renderMcpErrorPage('Forbidden host.'), nonce);
    }
    const query = parseUniqueQuery(req.url);
    if (!query) {
      return sendHtml(
        reply,
        400,
        renderMcpErrorPage('Duplicate OAuth query parameters are not allowed.'),
        nonce,
      );
    }

    const clientId = query.get('client_id') ?? '';
    const redirectUri = query.get('redirect_uri') ?? '';
    const responseType = query.get('response_type') ?? '';
    const stateRaw = query.get('state');
    const codeChallenge = query.get('code_challenge') ?? '';
    const codeChallengeMethod = query.get('code_challenge_method') ?? '';
    const scopeRaw = query.get('scope') ?? '';
    const resourceRaw = query.get('resource') ?? '';

    const client = await findOAuthClient(store, clientId);
    if (!client || client.registeredOrigin !== origin.toLowerCase()) {
      return sendHtml(reply, 400, renderMcpErrorPage('Unknown OAuth client.'), nonce);
    }
    if (!redirectUri || !client.redirectUris.some((reg) => redirectUriMatches(redirectUri, reg))) {
      return sendHtml(
        reply,
        400,
        renderMcpErrorPage('The redirect_uri is not registered for this client.'),
        nonce,
      );
    }
    if (responseType !== 'code') {
      return sendHtml(
        reply,
        400,
        renderMcpErrorPage('Unsupported response_type. Expected "code".'),
        nonce,
      );
    }
    if (stateRaw !== null && stateRaw.length > MAX_STATE_LEN) {
      return sendHtml(reply, 400, renderMcpErrorPage('The state parameter is too long.'), nonce);
    }
    if (codeChallengeMethod !== 'S256' || !isValidCodeChallenge(codeChallenge)) {
      return sendHtml(
        reply,
        400,
        renderMcpErrorPage('PKCE with code_challenge_method=S256 is required.', 'PKCE Required'),
        nonce,
      );
    }

    const expectedResource = `${origin}/mcp`;
    if (resourceRaw && !mcpResourcesMatch(resourceRaw, expectedResource)) {
      return sendHtml(
        reply,
        400,
        renderMcpErrorPage('The requested resource URI does not match this server.'),
        nonce,
      );
    }

    const scopes = parseRequestedScopes(scopeRaw);
    if (!scopes) {
      return sendHtml(
        reply,
        400,
        renderMcpErrorPage('No supported DoorKing scope was requested.'),
        nonce,
      );
    }

    const existingCookie = req.cookies?.[CONSENT_COOKIE_NAME];
    const browserSecret =
      existingCookie && CONSENT_COOKIE_RE.test(existingCookie)
        ? existingCookie
        : crypto.randomBytes(32).toString('hex');
    reply.setCookie(CONSENT_COOKIE_NAME, browserSecret, consentCookieOpts(req));

    const consent = await createMcpConsent(store, {
      browserHash: hashOAuthToken(browserSecret),
      clientId: client.clientId,
      redirectUri,
      state: stateRaw,
      scope: scopes.join(' '),
      codeChallenge,
      resource: expectedResource,
      origin,
    });

    setNoStoreHeaders(reply);
    return reply.redirect(`/oauth/consent/${consent.id}`, 302);
  };

  const handleToken = async ({
    body,
    req,
    reply,
  }: {
    body: Record<string, unknown>;
    req: FastifyRequest;
    reply: FastifyReply;
  }) => {
    setNoStoreHeaders(reply);
    if (!(await tokenLimiter.consume(ipKey(req))).allowed) {
      return reply.code(429).send({
        error: 'temporarily_unavailable',
        error_description: 'Too many token requests. Try again later.',
      });
    }

    const grantType = formText(body.grant_type);
    const clientId = formText(body.client_id);
    const resource = formText(body.resource) || undefined;
    if (!clientId) {
      return reply.code(400).send({
        error: 'invalid_request',
        error_description: 'client_id is required.',
      });
    }

    if (grantType === 'authorization_code') {
      const code = formText(body.code);
      const redirectUri = formText(body.redirect_uri);
      const codeVerifier = formText(body.code_verifier);
      if (!code || !redirectUri || !codeVerifier) {
        return reply.code(400).send({
          error: 'invalid_request',
          error_description: 'code, redirect_uri, and code_verifier are required.',
        });
      }
      try {
        const result = await exchangeMcpAuthCode(store, {
          code,
          clientId,
          redirectUri,
          codeVerifier,
          resource,
        });
        if (!result.ok) {
          return reply.code(400).send({
            error: result.error,
            error_description: result.replayed
              ? 'Authorization code was already used.'
              : result.error === 'invalid_target'
                ? 'Resource does not match the authorized target.'
                : 'Invalid or expired authorization code.',
          });
        }
        return reply.code(200).send({
          access_token: result.token.accessToken,
          token_type: 'Bearer',
          expires_in: result.token.expiresIn,
          refresh_token: result.token.refreshToken,
          scope: result.token.scope,
        });
      } catch (err) {
        logger('session').error`MCP token exchange failed: ${(err as Error).message}`;
        return reply.code(500).send({
          error: 'server_error',
          error_description: 'Temporary server error. Please retry.',
        });
      }
    }

    if (grantType === 'refresh_token') {
      const refreshToken = formText(body.refresh_token);
      if (!refreshToken) {
        return reply.code(400).send({
          error: 'invalid_request',
          error_description: 'refresh_token is required.',
        });
      }
      try {
        const result = await refreshMcpGrant(store, { refreshToken, clientId, resource });
        if (!result.ok) {
          return reply.code(400).send({
            error: result.error,
            error_description:
              result.error === 'invalid_target'
                ? 'Resource does not match the authorized target.'
                : 'Invalid or expired refresh token.',
          });
        }
        return reply.code(200).send({
          access_token: result.token.accessToken,
          token_type: 'Bearer',
          expires_in: result.token.expiresIn,
          refresh_token: result.token.refreshToken,
          scope: result.token.scope,
        });
      } catch (err) {
        logger('session').error`MCP token refresh failed: ${(err as Error).message}`;
        return reply.code(500).send({
          error: 'server_error',
          error_description: 'Temporary server error. Please retry.',
        });
      }
    }

    return reply.code(400).send({
      error: 'unsupported_grant_type',
      error_description: 'Supported grant types are authorization_code and refresh_token.',
    });
  };

  const handleRevoke = async ({
    body,
    req,
    reply,
  }: {
    body: Record<string, unknown>;
    req: FastifyRequest;
    reply: FastifyReply;
  }) => {
    setNoStoreHeaders(reply);
    if (!(await revokeLimiter.consume(ipKey(req))).allowed) {
      return reply.code(429).send({
        error: 'temporarily_unavailable',
        error_description: 'Too many revocation requests. Try again later.',
      });
    }
    const token = formText(body.token);
    const clientId = formText(body.client_id) || undefined;
    if (!token) {
      return reply.code(400).send({
        error: 'invalid_request',
        error_description: 'token is required.',
      });
    }
    try {
      await revokeMcpToken(store, token, clientId);
    } catch (err) {
      logger('session').error`MCP token revocation failed: ${(err as Error).message}`;
      return reply.code(500).send({
        error: 'server_error',
        error_description: 'Temporary server error. Please retry.',
      });
    }
    return reply.code(200).send({});
  };

  return [
    route('GET', '/.well-known/oauth-authorization-server', 'public', async ({ req, reply }) => {
      const origin = mcpOriginFor(req);
      if (!origin) {
        return reply.code(400).send({
          error: 'invalid_request',
          error_description: 'Forbidden host.',
        });
      }
      reply.header('Cache-Control', 'public, max-age=300');
      return reply.code(200).send({
        issuer: origin,
        authorization_endpoint: `${origin}/authorize`,
        token_endpoint: `${origin}/token`,
        registration_endpoint: `${origin}/register`,
        revocation_endpoint: `${origin}/revoke`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
        revocation_endpoint_auth_methods_supported: ['none'],
        scopes_supported: [...ALL_SCOPES],
      });
    }),

    route('POST', '/register', 'public', handleRegister),
    route('POST', '/oauth/register', 'public', handleRegister),
    route('GET', '/authorize', 'public', handleAuthorize),
    route('GET', '/oauth/authorize', 'public', handleAuthorize),

    route('GET', '/oauth/consent/:id', 'public', async ({ session, params, req, reply }) => {
      const nonce = crypto.randomBytes(16).toString('base64');
      if (req.headers.authorization !== undefined) {
        return sendHtml(
          reply,
          403,
          renderMcpErrorPage('Authorization headers are not allowed on consent pages.'),
          nonce,
        );
      }
      const consentId = params.id.trim().toLowerCase();
      if (!CONSENT_ID_RE.test(consentId)) {
        return sendHtml(reply, 400, renderMcpErrorPage('Invalid authorization request.'), nonce);
      }
      const browserSecret = req.cookies?.[CONSENT_COOKIE_NAME] ?? '';
      if (!CONSENT_COOKIE_RE.test(browserSecret)) {
        return sendHtml(
          reply,
          400,
          renderMcpErrorPage('This authorization session has expired. Restart from your client.'),
          nonce,
        );
      }
      const origin = mcpOriginFor(req);
      const browserHash = hashOAuthToken(browserSecret);
      const consent = await findMcpConsent(store, consentId);
      if (
        !consent ||
        !origin ||
        consent.origin !== origin.toLowerCase() ||
        !timingSafeEqualString(consent.browserHash, browserHash)
      ) {
        return sendHtml(
          reply,
          400,
          renderMcpErrorPage(
            'This authorization session is invalid or has expired. Restart from your client.',
          ),
          nonce,
        );
      }
      const client = await findOAuthClient(store, consent.clientId);
      if (!client) {
        return sendHtml(reply, 400, renderMcpErrorPage('Unknown OAuth client.'), nonce);
      }

      const query = new URLSearchParams(
        req.url.includes('?') ? req.url.slice(req.url.indexOf('?') + 1) : '',
      );
      if (!session) {
        if (query.get('s') !== '1') {
          return sendHtml(reply, 200, renderMcpSameSiteHop(consentId, nonce), nonce);
        }
        const boundPhone = hostGatePhone(req);
        const ssoProviders = loginSsoList(boundPhone, { hostBound: Boolean(boundPhone) }).map(
          (p) => ({ id: p.id, name: p.name }),
        );
        const socProviders = socialProviders().map((p) => ({ id: p.id, name: p.name }));
        return sendHtml(
          reply,
          200,
          renderMcpSignInPage({
            consentId,
            nonce,
            clientName: client.clientName,
            redirectUri: consent.redirectUri,
            siteName: defaults.siteName,
            ssoProviders,
            socialProviders: socProviders,
          }),
          nonce,
        );
      }

      const bound = await bindMcpConsentSession(store, {
        consentId,
        browserHash,
        username: session.user,
        sessionHash: session.tokenHash,
      });
      if (!bound) {
        return sendHtml(
          reply,
          400,
          renderMcpErrorPage('This authorization session expired. Restart from your client.'),
          nonce,
        );
      }

      const requestedScopes = parseRequestedScopes(consent.scope) ?? ['doorking:read'];
      const options = await loadConsentOptions(session, requestedScopes);
      const stepUpMode = computeStepUpMode(session, options, options.availableScopes);

      return sendHtml(
        reply,
        200,
        renderMcpConsentPage({
          consentId,
          nonce,
          clientName: client.clientName,
          redirectUri: consent.redirectUri,
          siteName: defaults.siteName,
          signedInUser: session.user,
          mustChangePassword: session.mustChangePassword,
          csrfToken: csrfTokenFor(consentId, browserHash, session.tokenHash),
          scopes: buildScopeOptions(requestedScopes, options.availableScopes),
          gates: options.gates,
          allowActivity: false,
          stepUpMode,
        }),
        nonce,
      );
    }),

    route('POST', '/oauth/approve', 'public', async ({ session, body, req, reply }) => {
      const nonce = crypto.randomBytes(16).toString('base64');
      setNoStoreHeaders(reply);
      if (!(await approveLimiter.consume(ipKey(req))).allowed) {
        return sendHtml(
          reply,
          429,
          renderMcpErrorPage('Too many approval attempts. Please try again shortly.'),
          nonce,
        );
      }
      if (req.headers.authorization !== undefined) {
        return sendHtml(
          reply,
          403,
          renderMcpErrorPage('Authorization headers are not allowed on consent submissions.'),
          nonce,
        );
      }
      if (!req.headers.origin) {
        return sendHtml(reply, 403, renderMcpErrorPage('Missing Origin header.'), nonce);
      }

      const consentId = formText(body.consentId).trim().toLowerCase();
      const decision = formText(body.decision);
      const csrf = formText(body.csrf);
      if (!CONSENT_ID_RE.test(consentId) || (decision !== 'approve' && decision !== 'deny')) {
        return sendHtml(reply, 400, renderMcpErrorPage('Invalid consent submission.'), nonce);
      }
      const browserSecret = req.cookies?.[CONSENT_COOKIE_NAME] ?? '';
      if (!CONSENT_COOKIE_RE.test(browserSecret)) {
        return sendHtml(
          reply,
          400,
          renderMcpErrorPage('Authorization cookie missing or expired.'),
          nonce,
        );
      }
      const origin = mcpOriginFor(req);
      const browserHash = hashOAuthToken(browserSecret);
      const consent = await findMcpConsent(store, consentId);
      if (
        !consent ||
        !origin ||
        consent.origin !== origin.toLowerCase() ||
        !timingSafeEqualString(consent.browserHash, browserHash)
      ) {
        return sendHtml(
          reply,
          400,
          renderMcpErrorPage('This authorization request has expired or is invalid.'),
          nonce,
        );
      }
      if (
        !session ||
        !consent.username ||
        !consent.sessionHash ||
        consent.username !== session.user ||
        !timingSafeEqualString(consent.sessionHash, session.tokenHash)
      ) {
        return sendHtml(
          reply,
          403,
          renderMcpErrorPage('Your sign-in session changed. Restart authorization.'),
          nonce,
        );
      }
      const expectedCsrf = csrfTokenFor(consentId, browserHash, session.tokenHash);
      if (!csrf || !timingSafeEqualString(csrf, expectedCsrf)) {
        return sendHtml(
          reply,
          403,
          renderMcpErrorPage('Security check failed. Reload the consent page and try again.'),
          nonce,
        );
      }

      if (decision === 'deny') {
        const deleted = await deleteMcpConsent(store, consentId, browserHash);
        if (!deleted) {
          return sendHtml(
            reply,
            400,
            renderMcpErrorPage('This authorization request was already used or expired.'),
            nonce,
          );
        }
        const target = new URL(deleted.redirectUri);
        target.searchParams.set('error', 'access_denied');
        if (deleted.state !== null) target.searchParams.set('state', deleted.state);
        return reply.redirect(target.toString(), 302);
      }

      if (session.mustChangePassword) {
        return sendHtml(
          reply,
          403,
          renderMcpErrorPage(
            'Choose a new password in DoorKing Gate Manager before authorizing this client.',
          ),
          nonce,
        );
      }

      const client = await findOAuthClient(store, consent.clientId);
      if (!client) {
        return sendHtml(reply, 400, renderMcpErrorPage('Unknown OAuth client.'), nonce);
      }

      const requestedScopes = parseRequestedScopes(consent.scope) ?? ['doorking:read'];
      const rawRelays = Array.isArray(body.relay)
        ? body.relay
        : typeof body.relay === 'string'
          ? [body.relay]
          : [];
      const submittedRelays = new Set(rawRelays.filter((r): r is string => typeof r === 'string'));
      const options = await loadConsentOptions(session, requestedScopes, submittedRelays);
      const rawScopes = Array.isArray(body.scope)
        ? body.scope
        : typeof body.scope === 'string'
          ? [body.scope]
          : [];
      const selectedScopes = [
        ...new Set(
          rawScopes
            .filter((s): s is McpScope => typeof s === 'string' && Object.hasOwn(SCOPE_META, s))
            .filter((s) => options.availableScopes.has(s)),
        ),
      ];
      if (session.authClass === 'social_resident') {
        const portalOnly = selectedScopes.filter((s) => s === 'doorking:portal');
        selectedScopes.length = 0;
        selectedScopes.push(...portalOnly);
      }

      const allowActivity = formText(body.allowActivity) === '1';
      const strongActive = hasStrongStepUp(session);
      const stepUpActive = stepUpUntil(session) !== null;
      const approvesElevated =
        selectedScopes.includes('doorking:stage') || selectedScopes.includes('doorking:physical');

      const reRenderError = (status: number, error: string, errorCode?: string) =>
        sendHtml(
          reply,
          status,
          renderMcpConsentPage({
            consentId,
            nonce,
            clientName: client.clientName,
            redirectUri: consent.redirectUri,
            siteName: defaults.siteName,
            signedInUser: session.user,
            mustChangePassword: session.mustChangePassword,
            csrfToken: expectedCsrf,
            scopes: buildScopeOptions(
              requestedScopes,
              options.availableScopes,
              new Set(selectedScopes),
            ),
            gates: options.gates,
            allowActivity,
            stepUpMode: computeStepUpMode(session, options, selectedScopes),
            error,
            errorCode,
          }),
          nonce,
        );

      for (const s of selectedScopes) {
        const reqScope = SCOPE_META[s].requires;
        if (reqScope && !selectedScopes.includes(reqScope)) {
          return reRenderError(
            400,
            `${SCOPE_META[s].label} requires ${SCOPE_META[reqScope].label}.`,
            'SCOPE_DEPENDENCY',
          );
        }
      }
      if (allowActivity && !selectedScopes.includes('doorking:portal')) {
        return reRenderError(
          400,
          'View gate activity requires Resident portal.',
          'SCOPE_DEPENDENCY',
        );
      }

      if (!selectedScopes.length) {
        return reRenderError(400, 'Select at least one permission to authorize this client.');
      }

      const grantedRelays: Record<string, number[]> = {};
      for (const gate of options.gates) {
        const checked = gate.relays.filter((r) => r.checked).map((r) => r.relay);
        if (checked.length) grantedRelays[gate.phone] = checked;
      }

      if (approvesElevated) {
        if (options.hasStrongAdminGate && !strongActive) {
          return reRenderError(
            403,
            'Strong authentication (passkey or MFA SSO) is required before approving stage or physical control.',
            'STRONG_AUTH_REQUIRED',
          );
        }
        if (!options.hasStrongAdminGate && !stepUpActive) {
          return reRenderError(
            403,
            "Confirm it's you (passkey or password) before approving stage or physical control.",
            'STEP_UP_REQUIRED',
          );
        }
      }

      if (
        selectedScopes.includes('doorking:portal') &&
        !Object.keys(grantedRelays).length &&
        !allowActivity
      ) {
        return reRenderError(400, 'Select at least one entrance or allow activity history.');
      }

      const issued = await consumeMcpConsentAndIssueCode(store, {
        consentId,
        browserHash,
        username: session.user,
        sessionHash: session.tokenHash,
        authClass: session.authClass,
        strongAt:
          strongActive && session.strongAt !== null
            ? new Date(session.strongAt).toISOString()
            : null,
        grantData: {
          clientName: client.clientName,
          scopes: selectedScopes,
          relays: grantedRelays,
          allowActivity,
          origin,
        },
      });
      if (!issued) {
        return sendHtml(
          reply,
          400,
          renderMcpErrorPage('This authorization request was already used or expired.'),
          nonce,
        );
      }

      const target = new URL(issued.redirectUri);
      target.searchParams.set('code', issued.code);
      if (issued.state !== null) target.searchParams.set('state', issued.state);
      return reply.redirect(target.toString(), 302);
    }),

    route('POST', '/token', 'public', handleToken),
    route('POST', '/oauth/token', 'public', handleToken),
    route('POST', '/revoke', 'public', handleRevoke),
    route('POST', '/oauth/revoke', 'public', handleRevoke),

    route('POST', '/internal/mcp/verify-token', 'public', async ({ body, req }) => {
      if (!isInternalRequest(req)) return [404, { error: 'Not found' }];
      const token = formText(body.token);
      const origin = formText(body.origin);
      const resource = formText(body.resource);
      if (!token || !origin || !resource) return [200, { active: false }];

      if (token.startsWith(MCP_ACCESS_TOKEN_PREFIX)) {
        const result = await verifyMcpAccessToken(store, { token, origin, resource });
        if (!result.active) return [200, result];
        const isResidentOnly = await dk.isResidentOnlyUser(store, result.user);
        return [
          200,
          {
            ...result,
            extra: {
              ...result.extra,
              isResidentOnly,
            },
          },
        ];
      }

      if (token.startsWith('dkg_')) {
        const key = await dk.findApiKey(store, token);
        if (!key) return [200, { active: false }];
        const scopes = mapApiKeyScopes(key.role, key.scopes);
        const user = `api:${key.name}`;
        return [
          200,
          {
            active: true,
            tokenType: 'api_key',
            clientId: `api-key:${key.id}`,
            scopes,
            expiresAt: Math.floor(Date.now() / 1000) + 1800,
            resource,
            user,
            authClass: 'full',
            extra: {
              user,
              authClass: 'full',
              origin,
              isResidentOnly: false,
              apiKey: {
                id: key.id,
                name: key.name,
                phone: key.phone,
                role: key.role,
                scopes: key.scopes,
              },
            },
          },
        ];
      }

      return [200, { active: false }];
    }),
  ];
}
