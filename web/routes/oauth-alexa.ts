/**
 * @module web/routes/oauth-alexa
 *
 * First-class OAuth 2.0 Authorization Code + mandatory PKCE (S256) + stable sliding refresh token
 * routes for Amazon Alexa Smart Home v3 Account Linking (`/api/oauth/alexa/*`).
 */
import crypto from 'node:crypto';
import type { CookieSerializeOptions } from '@fastify/cookie';
import type { FastifyReply, FastifyRequest } from 'fastify';
import * as dk from '../../index.ts';
import {
  ALEXA_CONSENT_TTL_MS,
  bindOAuthConsentSession,
  consumeOAuthConsentAndIssueCode,
  createOAuthConsent,
  deleteOAuthConsent,
  exchangeAlexaAuthCode,
  findOAuthConsent,
  hashOAuthToken,
  isValidCodeChallenge,
  refreshAlexaGrant,
  revokeAlexaToken,
  timingSafeEqualString,
} from '../../src/oauth-alexa.ts';
import { logger } from '../../src/logging.ts';
import type { AlexaGateAuthorization, Session } from '../context.ts';
import type { Modules } from '../modules.ts';
import { route, type Route } from '../routing.ts';
import {
  alexaOAuthCsp,
  renderAlexaConsentPage,
  renderAlexaErrorPage,
  renderAlexaSameSiteHop,
  renderAlexaSignInPage,
} from './oauth-alexa-html.ts';

const CONSENT_COOKIE_NAME = 'dk_alexa_consent';
const CONSENT_COOKIE_RE = /^[0-9a-f]{64}$/;
const CONSENT_ID_RE = /^[0-9a-f]{32}$/;
const ALLOWED_SCOPES: Record<string, true> = {
  'doorking:portal': true,
  'doorking:physical': true,
};
const DEFAULT_SCOPE = 'doorking:portal';
const FAILED_CLIENT_AUTH_LIMIT = 20;

function setNoStoreHeaders(reply: FastifyReply): void {
  reply.header('Cache-Control', 'no-store');
  reply.header('Pragma', 'no-cache');
  reply.header('X-Frame-Options', 'DENY');
}

function sendHtml(reply: FastifyReply, status: number, html: string, nonce: string): FastifyReply {
  setNoStoreHeaders(reply);
  return reply
    .code(status)
    .header('Content-Security-Policy', alexaOAuthCsp(nonce))
    .type('text/html; charset=utf-8')
    .send(html);
}

function parseUniqueQuery(rawUrl: string): URLSearchParams | null {
  const qIndex = rawUrl.indexOf('?');
  const rawQuery = qIndex === -1 ? '' : rawUrl.slice(qIndex + 1);
  const params = new URLSearchParams(rawQuery);
  const seen = new Set<string>();
  for (const [k] of params.entries()) {
    if (seen.has(k)) return null;
    seen.add(k);
  }
  return params;
}

function parseRequestedScopes(raw: string): string[] | null {
  const trimmed = raw.trim();
  if (!trimmed) return [DEFAULT_SCOPE];
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  const out: string[] = [];
  for (const t of tokens) {
    if (Object.hasOwn(ALLOWED_SCOPES, t) && !out.includes(t)) out.push(t);
  }
  return out.length ? out : null;
}

function formText(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function decodeFormComponent(value: string): string {
  try {
    return decodeURIComponent(value.replace(/\+/g, '%20'));
  } catch {
    return value;
  }
}

export function oauthAlexaRoutes(modules: Modules): Route[] {
  const { alexaEligibleGatesForUser, config, defaults, store, SIGN_IN_WINDOW_MS } = modules.context;
  const {
    clientIp,
    hasStrongStepUp,
    isPublic,
    loginSsoList,
    hostGatePhone,
    overLimit,
    PER_ADDRESS,
    socialProviders,
    stepUpUntil,
  } = modules.auth;

  const failedAuthLimiter = dk.createPgRateLimiter(store.pool, {
    keyPrefix: 'alexa_auth_fail',
    points: FAILED_CLIENT_AUTH_LIMIT,
    duration: Math.max(1, Math.ceil(SIGN_IN_WINDOW_MS / 1000)),
    failClosed: true,
    schemaName: store.schema,
  });

  const consentCookieOpts = (req: FastifyRequest): CookieSerializeOptions => ({
    httpOnly: true,
    sameSite: 'lax',
    path: '/api/oauth/alexa',
    secure: isPublic(req),
    maxAge: Math.floor(ALEXA_CONSENT_TTL_MS / 1000),
  });

  const sendConsentPage = (
    reply: FastifyReply,
    status: number,
    nonce: string,
    opts: {
      consentId: string;
      session: Session;
      csrfToken: string;
      hasPhysicalScope: boolean;
      stepUpActive: boolean;
      gates: AlexaGateAuthorization[];
      error?: string;
    },
  ): FastifyReply =>
    sendHtml(
      reply,
      status,
      renderAlexaConsentPage({
        consentId: opts.consentId,
        nonce,
        siteName: defaults.siteName,
        signedInUser: opts.session.user,
        mustChangePassword: opts.session.mustChangePassword,
        csrfToken: opts.csrfToken,
        hasPhysicalScope: opts.hasPhysicalScope,
        stepUpActive: opts.stepUpActive,
        gates: opts.gates,
        ...(opts.error !== undefined ? { error: opts.error } : {}),
      }),
      nonce,
    );

  const csrfTokenFor = (consentId: string, browserHash: string, sessionHash: string): string => {
    const key = crypto.createHmac('sha256', store.key).update('alexa-oauth-consent-csrf').digest();
    return crypto
      .createHmac('sha256', key)
      .update(`${consentId}:${browserHash}:${sessionHash}`)
      .digest('hex');
  };

  /**
   * Authenticates the confidential Alexa OAuth client via HTTP Basic OR form body (never both).
   * Rate-limits failed client-authentication attempts only so valid refreshes are never throttled.
   */
  async function authenticateClient(
    req: FastifyRequest,
    body: Record<string, unknown>,
    reply: FastifyReply,
  ): Promise<string | null> {
    const ip = dk.normalizeRateLimitIp(clientIp(req));
    async function failClientAuth(description: string): Promise<null> {
      const limited = !(await failedAuthLimiter.consume(ip)).allowed;
      if (limited) {
        reply.code(429).send({
          error: 'temporarily_unavailable',
          error_description: 'Too many failed authentication attempts. Try again later.',
        });
        return null;
      }
      reply.header('WWW-Authenticate', 'Basic realm="alexa-oauth"').code(401).send({
        error: 'invalid_client',
        error_description: description,
      });
      return null;
    }

    const authHeader = req.headers.authorization;
    const bodyClientId = body.client_id;
    const bodyClientSecret = body.client_secret;
    const hasBasicHeader = typeof authHeader === 'string' && authHeader.length > 0;
    const hasBodySecret = bodyClientSecret !== undefined;
    const hasBodyAuth = bodyClientId !== undefined || hasBodySecret;

    if (hasBasicHeader && hasBodySecret) {
      reply.code(400).send({
        error: 'invalid_request',
        error_description: 'Provide client credentials via HTTP Basic or request body, not both.',
      });
      return null;
    }

    let givenId: string;
    let givenSecret: string;
    if (hasBasicHeader) {
      const match = /^Basic\s+(\S+)$/i.exec(authHeader);
      if (!match?.[1]) return failClientAuth('Unsupported authorization scheme.');
      const decoded = Buffer.from(match[1], 'base64').toString('utf8');
      const sep = decoded.indexOf(':');
      if (sep === -1) return failClientAuth('Invalid Basic client credentials.');
      givenId = decodeFormComponent(decoded.slice(0, sep));
      givenSecret = decodeFormComponent(decoded.slice(sep + 1));
      if (
        bodyClientId !== undefined &&
        (typeof bodyClientId !== 'string' || !timingSafeEqualString(bodyClientId, givenId))
      ) {
        reply.code(400).send({
          error: 'invalid_request',
          error_description: 'Body client_id does not match HTTP Basic client credentials.',
        });
        return null;
      }
    } else if (hasBodyAuth) {
      givenId = formText(bodyClientId);
      givenSecret = formText(bodyClientSecret);
    } else {
      return failClientAuth('Missing client credentials.');
    }

    const expectedId = config.alexa?.clientId ?? '';
    const expectedSecret = config.alexa?.clientSecret ?? '';
    const idOk = Boolean(expectedId) && timingSafeEqualString(givenId, expectedId);
    const secretOk = Boolean(expectedSecret) && timingSafeEqualString(givenSecret, expectedSecret);
    if (!idOk || !secretOk) return failClientAuth('Invalid client credentials.');
    return expectedId;
  }

  return [
    route('GET', '/api/oauth/alexa/authorize', 'public', async ({ req, reply }) => {
      const nonce = crypto.randomBytes(16).toString('base64');
      if (await overLimit(dk.addressRateKey('alexa_auth_fail', clientIp(req)), PER_ADDRESS)) {
        return sendHtml(
          reply,
          429,
          renderAlexaErrorPage(
            'Too many authorization attempts. Please try again in a few minutes.',
          ),
          nonce,
        );
      }

      const query = parseUniqueQuery(req.url);
      if (!query) {
        return sendHtml(
          reply,
          400,
          renderAlexaErrorPage('Duplicate OAuth query parameters are not allowed.'),
          nonce,
        );
      }

      const clientId = query.get('client_id') ?? '';
      const redirectUri = query.get('redirect_uri') ?? '';
      const responseType = query.get('response_type') ?? '';
      const state = query.get('state') ?? '';
      const codeChallenge = query.get('code_challenge') ?? '';
      const codeChallengeMethod = query.get('code_challenge_method') ?? '';
      const scopeRaw = query.get('scope') ?? '';

      const expectedClientId = config.alexa?.clientId ?? '';
      if (!expectedClientId || !timingSafeEqualString(clientId, expectedClientId)) {
        return sendHtml(reply, 400, renderAlexaErrorPage('Unknown OAuth client.'), nonce);
      }

      const allowedRedirects = config.alexa?.redirectUris ?? [];
      if (!redirectUri || !allowedRedirects.includes(redirectUri)) {
        return sendHtml(
          reply,
          400,
          renderAlexaErrorPage(
            'The redirect_uri is not in this server’s allowed Alexa redirect URLs.',
          ),
          nonce,
        );
      }

      if (responseType !== 'code') {
        return sendHtml(
          reply,
          400,
          renderAlexaErrorPage('Unsupported response_type. Expected "code".'),
          nonce,
        );
      }

      if (!state) {
        return sendHtml(
          reply,
          400,
          renderAlexaErrorPage('Missing required OAuth state parameter.'),
          nonce,
        );
      }

      if (codeChallengeMethod !== 'S256' || !isValidCodeChallenge(codeChallenge)) {
        return sendHtml(
          reply,
          400,
          renderAlexaErrorPage(
            'PKCE (S256) is required. Enable PKCE (S256) in the Alexa Developer Console Account Linking settings to link this account.',
            'PKCE Required',
          ),
          nonce,
        );
      }

      const scopes = parseRequestedScopes(scopeRaw);
      if (!scopes) {
        return sendHtml(
          reply,
          400,
          renderAlexaErrorPage('No supported DoorKing Alexa scope was requested.'),
          nonce,
        );
      }

      const existingCookie = req.cookies?.[CONSENT_COOKIE_NAME];
      const browserSecret =
        existingCookie && CONSENT_COOKIE_RE.test(existingCookie)
          ? existingCookie
          : crypto.randomBytes(32).toString('hex');
      reply.setCookie(CONSENT_COOKIE_NAME, browserSecret, consentCookieOpts(req));

      const consent = await createOAuthConsent(store, {
        browserHash: hashOAuthToken(browserSecret),
        clientId: expectedClientId,
        redirectUri,
        state,
        scope: scopes.join(' '),
        codeChallenge,
      });

      setNoStoreHeaders(reply);
      return reply.redirect(`/api/oauth/alexa/consent/${consent.id}`, 302);
    }),

    route(
      'GET',
      '/api/oauth/alexa/consent/:consentId',
      'public',
      async ({ session, params, req, reply }) => {
        const nonce = crypto.randomBytes(16).toString('base64');
        if (req.headers.authorization !== undefined) {
          return sendHtml(
            reply,
            403,
            renderAlexaErrorPage('Authorization headers are not allowed on consent pages.'),
            nonce,
          );
        }
        const consentId = params.consentId.trim().toLowerCase();
        if (!CONSENT_ID_RE.test(consentId)) {
          return sendHtml(
            reply,
            400,
            renderAlexaErrorPage('Invalid authorization request.'),
            nonce,
          );
        }

        const browserSecret = req.cookies?.[CONSENT_COOKIE_NAME] ?? '';
        if (!CONSENT_COOKIE_RE.test(browserSecret)) {
          return sendHtml(
            reply,
            400,
            renderAlexaErrorPage(
              'This authorization session has expired. Restart account linking in the Alexa app.',
            ),
            nonce,
          );
        }
        const browserHash = hashOAuthToken(browserSecret);
        const consent = await findOAuthConsent(store, consentId);
        if (!consent || !timingSafeEqualString(consent.browserHash, browserHash)) {
          return sendHtml(
            reply,
            400,
            renderAlexaErrorPage(
              'This authorization session is invalid or has expired. Restart account linking in the Alexa app.',
            ),
            nonce,
          );
        }

        const query = new URLSearchParams(
          req.url.includes('?') ? req.url.slice(req.url.indexOf('?') + 1) : '',
        );
        const sameSiteChecked = query.get('s') === '1';

        if (!session) {
          if (!sameSiteChecked) {
            return sendHtml(reply, 200, renderAlexaSameSiteHop(consentId, nonce), nonce);
          }
          const boundPhone = hostGatePhone(req);
          const ssoProviders = loginSsoList(boundPhone, { hostBound: Boolean(boundPhone) }).map(
            (p) => ({ id: p.id, name: p.name }),
          );
          const socProviders = socialProviders().map((p) => ({
            id: p.id,
            name: p.name,
          }));
          return sendHtml(
            reply,
            200,
            renderAlexaSignInPage({
              consentId,
              nonce,
              siteName: defaults.siteName,
              ssoProviders,
              socialProviders: socProviders,
            }),
            nonce,
          );
        }

        const bound = await bindOAuthConsentSession(store, {
          consentId,
          browserHash,
          username: session.user,
          sessionHash: session.tokenHash,
        });
        if (!bound) {
          return sendHtml(
            reply,
            400,
            renderAlexaErrorPage(
              'This authorization session expired. Restart account linking in the Alexa app.',
            ),
            nonce,
          );
        }

        const requestedScopes = parseRequestedScopes(consent.scope) ?? [DEFAULT_SCOPE];
        const hasPhysicalScope =
          session.authClass !== 'social_resident' && requestedScopes.includes('doorking:physical');
        const stepUpActive = stepUpUntil(session) !== null;
        const gates = await alexaEligibleGatesForUser(session.user, {
          authClass: session.authClass,
          scopes: requestedScopes,
          includeDisabled: true,
          strongAuth: hasStrongStepUp(session),
        });

        return sendConsentPage(reply, 200, nonce, {
          consentId,
          session,
          csrfToken: csrfTokenFor(consentId, browserHash, session.tokenHash),
          hasPhysicalScope,
          stepUpActive,
          gates,
        });
      },
    ),

    route('POST', '/api/oauth/alexa/approve', 'public', async ({ session, body, req, reply }) => {
      const nonce = crypto.randomBytes(16).toString('base64');
      setNoStoreHeaders(reply);
      if (req.headers.authorization !== undefined) {
        return sendHtml(
          reply,
          403,
          renderAlexaErrorPage('Authorization headers are not allowed on consent submissions.'),
          nonce,
        );
      }
      if (!req.headers.origin) {
        return sendHtml(reply, 403, renderAlexaErrorPage('Missing Origin header.'), nonce);
      }

      const consentId = formText(body.consentId).trim().toLowerCase();
      const decision = formText(body.decision);
      const csrf = formText(body.csrf);
      if (!CONSENT_ID_RE.test(consentId) || (decision !== 'approve' && decision !== 'deny')) {
        return sendHtml(reply, 400, renderAlexaErrorPage('Invalid consent submission.'), nonce);
      }

      const browserSecret = req.cookies?.[CONSENT_COOKIE_NAME] ?? '';
      if (!CONSENT_COOKIE_RE.test(browserSecret)) {
        return sendHtml(
          reply,
          400,
          renderAlexaErrorPage('Authorization cookie missing or expired.'),
          nonce,
        );
      }
      const browserHash = hashOAuthToken(browserSecret);
      const consent = await findOAuthConsent(store, consentId);
      if (!consent || !timingSafeEqualString(consent.browserHash, browserHash)) {
        return sendHtml(
          reply,
          400,
          renderAlexaErrorPage('This authorization request has expired or is invalid.'),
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
          renderAlexaErrorPage(
            'Your sign-in session changed. Restart account linking in the Alexa app.',
          ),
          nonce,
        );
      }

      const expectedCsrf = csrfTokenFor(consentId, browserHash, session.tokenHash);
      if (!csrf || !timingSafeEqualString(csrf, expectedCsrf)) {
        return sendHtml(
          reply,
          403,
          renderAlexaErrorPage('Security check failed. Reload the consent page and try again.'),
          nonce,
        );
      }

      if (decision === 'deny') {
        const deleted = await deleteOAuthConsent(store, consentId, browserHash);
        if (!deleted) {
          return sendHtml(
            reply,
            400,
            renderAlexaErrorPage('This authorization request was already used or expired.'),
            nonce,
          );
        }
        const target = new URL(deleted.redirectUri);
        target.searchParams.set('error', 'access_denied');
        target.searchParams.set('state', deleted.state);
        return reply.redirect(target.toString(), 302);
      }

      if (session.mustChangePassword) {
        return sendHtml(
          reply,
          403,
          renderAlexaErrorPage(
            'Choose a new password in DoorKing Gate Manager before linking Alexa.',
          ),
          nonce,
        );
      }

      const requestedScopes = parseRequestedScopes(consent.scope) ?? [DEFAULT_SCOPE];
      const hasPhysicalScope =
        session.authClass !== 'social_resident' && requestedScopes.includes('doorking:physical');
      const stepUpActive = stepUpUntil(session) !== null;
      const strongActive = hasStrongStepUp(session);
      const rawRelays = Array.isArray(body.relay)
        ? body.relay
        : typeof body.relay === 'string'
          ? [body.relay]
          : [];

      const gates = await alexaEligibleGatesForUser(session.user, {
        authClass: session.authClass,
        scopes: requestedScopes,
        includeDisabled: true,
        strongAuth: strongActive,
      });
      const gateByPhone = new Map(gates.map((g) => [g.phone, g]));
      const allowStaffPhysical =
        hasPhysicalScope && formText(body.allowStaffPhysical) === '1' && stepUpActive;
      const grantedRelays: Record<string, number[]> = {};
      const usedScopes = new Set<string>();

      for (const entry of rawRelays) {
        if (typeof entry !== 'string') continue;
        const colon = entry.lastIndexOf(':');
        if (colon <= 0) continue;
        const phone = entry.slice(0, colon);
        const relayStr = entry.slice(colon + 1);
        if (!/^\d+$/.test(relayStr)) continue;
        const relayNum = Number(relayStr);
        const gate = gateByPhone.get(phone);
        if (!gate) continue;
        if (
          gate.actuationPath === 'staff' &&
          gate.prefs.requireStrongAdmin === true &&
          !strongActive
        ) {
          return sendConsentPage(reply, 403, nonce, {
            consentId,
            session,
            csrfToken: expectedCsrf,
            hasPhysicalScope,
            stepUpActive,
            gates,
            error:
              'Strong authentication (passkey or MFA SSO) is required for staff access to this gate.',
          });
        }
        if (gate.actuationPath === 'staff' && hasPhysicalScope && !stepUpActive) {
          return sendConsentPage(reply, 403, nonce, {
            consentId,
            session,
            csrfToken: expectedCsrf,
            hasPhysicalScope,
            stepUpActive: false,
            gates,
            error: 'Your staff confirmation expired. Review the entrances below and try again.',
          });
        }
        if (gate.actuationPath === 'staff' && !allowStaffPhysical) continue;
        if (!gate.eligibleRelays.includes(relayNum)) continue;
        const list = grantedRelays[phone] ?? [];
        list.push(relayNum);
        grantedRelays[phone] = list;
        usedScopes.add(gate.requiredScope);
      }

      if (!Object.keys(grantedRelays).length) {
        return sendConsentPage(reply, 400, nonce, {
          consentId,
          session,
          csrfToken: expectedCsrf,
          hasPhysicalScope,
          stepUpActive,
          gates,
          error: 'Select at least one eligible entrance to link with Amazon Alexa.',
        });
      }

      const issued = await consumeOAuthConsentAndIssueCode(store, {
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
          clientName: 'Amazon Alexa',
          scopes: [...usedScopes],
          relays: grantedRelays,
          allowActivity: false,
        },
      });
      if (!issued) {
        return sendHtml(
          reply,
          400,
          renderAlexaErrorPage('This authorization request was already used or expired.'),
          nonce,
        );
      }

      const target = new URL(issued.redirectUri);
      target.searchParams.set('code', issued.code);
      target.searchParams.set('state', issued.state);
      return reply.redirect(target.toString(), 302);
    }),

    route('POST', '/api/oauth/alexa/token', 'public', async ({ body, req, reply }) => {
      setNoStoreHeaders(reply);
      const clientId = await authenticateClient(req, body, reply);
      if (!clientId) return reply;

      const grantType = formText(body.grant_type);
      if (grantType === 'authorization_code') {
        const authCode = formText(body.code);
        const redirectUri = formText(body.redirect_uri);
        const codeVerifier = formText(body.code_verifier);
        if (!authCode || !redirectUri || !codeVerifier) {
          return reply.code(400).send({
            error: 'invalid_request',
            error_description: 'code, redirect_uri, and code_verifier are required.',
          });
        }
        try {
          const result = await exchangeAlexaAuthCode(store, {
            code: authCode,
            clientId,
            redirectUri,
            codeVerifier,
          });
          if (!result.ok) {
            return reply.code(400).send({
              error: result.error,
              error_description: result.replayed
                ? 'Authorization code was already used.'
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
          logger('session').error`Alexa token exchange failed: ${(err as Error).message}`;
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
          const result = await refreshAlexaGrant(store, { refreshToken, clientId });
          if (!result.ok) {
            return reply.code(400).send({
              error: result.error,
              error_description: 'Invalid or expired refresh token.',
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
          logger('session').error`Alexa token refresh failed: ${(err as Error).message}`;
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
    }),

    route('POST', '/api/oauth/alexa/revoke', 'public', async ({ body, req, reply }) => {
      setNoStoreHeaders(reply);
      const clientId = await authenticateClient(req, body, reply);
      if (!clientId) return reply;

      const token = formText(body.token);
      if (!token) {
        return reply.code(400).send({
          error: 'invalid_request',
          error_description: 'token is required.',
        });
      }
      try {
        await revokeAlexaToken(store, token);
      } catch (err) {
        logger('session').error`Alexa token revocation failed: ${(err as Error).message}`;
        return reply.code(500).send({
          error: 'server_error',
          error_description: 'Temporary server error. Please retry.',
        });
      }
      return reply.code(200).send({});
    }),
  ];
}
