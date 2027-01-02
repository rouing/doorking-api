/**
 * @module web/requests
 *
 * Headless Fastify REST API server: registers `@fastify/cookie`, `@fastify/helmet`, `@fastify/static` (for file
 * downloads/docs/snapshots via `reply.sendFile`), and the REST API routes (`web/routes/`), checking host, origin,
 * session or API key, role, granular API key scopes, and step-up on every request.
 */
import crypto from 'node:crypto';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import fastifyCookie from '@fastify/cookie';
import fastifyHelmet from '@fastify/helmet';
import fastifyStatic from '@fastify/static';
import * as dk from '../index.ts';
import { requestHost } from './auth.ts';
import type { Body, Gate, Reply, Session } from './context.ts';
import { G, type Route } from './routing.ts';
import type { Modules } from './modules.ts';
import {
  RESTARTING_TEXT,
  SERVER_RESTARTING_CODE,
  type AdmissionRequest,
} from './jobs/lock-manager.ts';
import { logger, withLogContext } from '../src/logging.ts';
import { MCP_ACCESS_TOKEN_PREFIX } from '../src/oauth-mcp.ts';

const P = '/api/portal/gates/:phone';
const SOCIAL_CALLBACK_PATH_RE = /^\/api\/social\/[a-z0-9][a-z0-9_-]{0,31}\/callback(?:\?|$)/;
const ALEXA_FORM_POST_ROUTES: Record<string, true> = {
  '/api/oauth/alexa/approve': true,
  '/api/oauth/alexa/token': true,
  '/api/oauth/alexa/revoke': true,
};
const MCP_FORM_POST_ROUTES: Record<string, true> = {
  '/token': true,
  '/oauth/token': true,
  '/revoke': true,
  '/oauth/revoke': true,
  '/oauth/approve': true,
  '/oauth/device_authorization': true,
  '/oauth/device': true,
};
const MCP_REGISTER_ROUTES: Record<string, true> = {
  '/register': true,
  '/oauth/register': true,
};
const MCP_PUBLIC_CORS_PATHS: Record<string, true> = {
  '/.well-known/oauth-authorization-server': true,
  '/register': true,
  '/oauth/register': true,
  '/token': true,
  '/oauth/token': true,
  '/revoke': true,
  '/oauth/revoke': true,
  '/oauth/device_authorization': true,
};
const MCP_REGISTER_BODY_LIMIT = 32 * 1024;
const pathnameOf = (url: string): string => (url || '/').split('?')[0] ?? '/';
const isInternalPath = (p: string): boolean => p === '/internal' || p.startsWith('/internal/');
const BRIDGE_OTA_RELEASE_PATH_RE =
  /^\/api\/(?:admin\/bridge-ota|gates\/[^/]+\/bridges\/ota)\/releases(?:\?|$)/;
const isAccountSecurityRoute = (method: string, pattern: string): boolean =>
  (method === 'DELETE' && pattern === '/api/me') ||
  pattern === '/api/me/password' ||
  pattern === '/api/me/mfa' ||
  pattern === '/api/me/passkeys' ||
  pattern.startsWith('/api/me/passkeys/') ||
  pattern === '/api/me/biometric-keys' ||
  pattern.startsWith('/api/me/biometric-keys/') ||
  pattern === '/api/me/ai-clients' ||
  pattern.startsWith('/api/me/ai-clients/');
const isCoredumpDownload = (route: Route, req: FastifyRequest): boolean =>
  route.method === 'GET' &&
  route.pattern === `${G}/bridges/:id/admin/coredump` &&
  (req.query as Record<string, unknown> | undefined)?.format !== 'json';
const isAlexaFormPost = (req: FastifyRequest): boolean =>
  req.method === 'POST' && Object.hasOwn(ALEXA_FORM_POST_ROUTES, req.routeOptions.url ?? '');
const isMcpOAuthPath = (url: string): boolean => {
  const pathname = pathnameOf(url);
  return (
    Object.hasOwn(MCP_PUBLIC_CORS_PATHS, pathname) ||
    pathname === '/authorize' ||
    pathname === '/oauth/authorize' ||
    pathname === '/oauth/approve' ||
    pathname === '/oauth/device' ||
    pathname.startsWith('/oauth/consent/')
  );
};
const isMcpOAuthFormPost = (req: FastifyRequest): boolean =>
  req.method === 'POST' && Object.hasOwn(MCP_FORM_POST_ROUTES, pathnameOf(req.url));
const isMcpOAuthPublicPost = (req: FastifyRequest): boolean =>
  isMcpOAuthFormPost(req) ||
  (req.method === 'POST' && Object.hasOwn(MCP_REGISTER_ROUTES, pathnameOf(req.url)));
const isAlexaOAuthPath = (routePattern: string): boolean =>
  routePattern === '/api/oauth/alexa' || routePattern.startsWith('/api/oauth/alexa/');
const isAlexaApiPath = (routePattern: string): boolean =>
  routePattern === '/api/alexa' || routePattern.startsWith('/api/alexa/');
const isAlexaBearerHeader = (header: string | undefined): string | null => {
  if (!header) return null;
  const match = /^Bearer\s+(dks_\S+)$/i.exec(header);
  return match?.[1] ?? null;
};
const LOCAL_SYNC_INFLIGHT_POST_RE =
  /^\/api\/gates\/([^/]+)\/local-sync\/(?:([^/]+)\/(?:heartbeat|complete)|(relay-event))$/;
const LOCAL_SYNC_INFLIGHT_DELETE_RE =
  /^\/api\/gates\/([^/]+)\/local-sync\/(?!begin$|relay-event$)([^/]+)$/;

function safeDecodeParam(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

/** Classifies an incoming HTTP request for the single lock-manager `canAdmit()` decision. */
function classifyHttpAdmission(method: string, pathname: string): AdmissionRequest {
  if (method === 'POST') {
    const match = LOCAL_SYNC_INFLIGHT_POST_RE.exec(pathname);
    if (match?.[1]) {
      const phone = safeDecodeParam(match[1]);
      if (phone === null) return { kind: 'http' };
      return match[3] === 'relay-event'
        ? { kind: 'usb_inflight', phone, isRelayEvent: true }
        : { kind: 'usb_inflight', phone, leaseId: match[2] };
    }
  } else if (method === 'DELETE') {
    const match = LOCAL_SYNC_INFLIGHT_DELETE_RE.exec(pathname);
    if (match?.[1] && match[2]) {
      const phone = safeDecodeParam(match[1]);
      if (phone === null) return { kind: 'http' };
      return { kind: 'usb_inflight', phone, leaseId: match[2] };
    }
  }
  return { kind: 'http' };
}
const MCP_ALWAYS_ALLOWED = new Set(['GET /api/session', 'DELETE /api/session', 'GET /api/gates']);
const MCP_SCOPE_ROUTES: Record<string, Set<string>> = {
  'doorking:read': new Set([
    `GET ${G}`,
    `GET ${G}/residents`,
    `GET ${G}/residents/suggest-code`,
    `GET ${G}/residents/:code`,
    `GET ${G}/residents/:code/history`,
    `GET ${G}/data`,
    `GET ${G}/job`,
    `GET ${G}/settings`,
    `GET ${G}/prefs`,
    `GET ${G}/audit`,
    `GET ${G}/history`,
    `GET ${G}/pull-archive`,
    `GET ${G}/schedules`,
    `GET ${G}/relays`,
    `GET ${G}/send`,
    `GET ${G}/working-copy`,
    `GET ${G}/snapshots`,
    `GET ${G}/snapshots/:minute/:file`,
    `GET ${G}/resident-requests`,
    `GET ${G}/bridges`,
  ]),
  'doorking:portal': new Set([
    `GET ${P}/me`,
    `GET ${P}/status`,
    `GET ${P}/activity`,
    `POST ${P}/buzz`,
  ]),
  'doorking:stage': new Set([
    `POST ${G}/pull`,
    `POST ${G}/residents`,
    `PUT ${G}/residents/:code`,
    `DELETE ${G}/residents/:code`,
    `DELETE ${G}/directory-codes/:code`,
    `PUT ${G}/residents/:code/note`,
    `PUT ${G}/settings`,
    `PUT ${G}/prefs`,
    `DELETE ${G}/working-copy`,
    `POST ${G}/working-copy/conflicts`,
    `POST ${G}/resident-requests/:id/review`,
  ]),
  'doorking:physical': new Set([
    `POST ${G}/send`,
    `PUT ${G}/relays`,
    `POST ${G}/relays/:relay/pulse`,
  ]),
};

/** Checks whether a delegated MCP session grant permits `method pattern`; returns an error message when refused. */
function mcpGrantRefusal(grant: dk.McpGrant, method: string, pattern: string): string | null {
  const key = `${method} ${pattern}`;
  if (MCP_ALWAYS_ALLOWED.has(key)) return null;
  for (const [scope, allowed] of Object.entries(MCP_SCOPE_ROUTES)) {
    if (!allowed.has(key)) continue;
    if (grant.scopes.includes(scope)) return null;
    return `This AI client (${grant.clientName}) does not have the required "${scope}" scope.`;
  }
  return `This AI client (${grant.clientName}) is not allowed to access this endpoint.`;
}

const SERVER_FAULT =
  'Something went wrong on the server. Try again; if it keeps happening, the server log has the details.';

/**
 * Routes requiring a recent passkey confirmation (`security.stepUpMinutes`) for browser sessions.
 * API keys are excluded because they are already scoped to one gate and role.
 */
const STEP_UP = [
  'POST /api/gates/local-serial',
  `POST ${G}/send`,
  `POST ${G}/local-sync/begin`,
  `POST ${G}/schedules`,
  `PUT ${G}/schedules/:id`,
  `DELETE ${G}/schedules/:id`,
  `POST ${G}/schedules/:id/run`,
  `PUT ${G}/login`,
  `POST ${G}/login/local-serial`,
  `POST ${G}/dk-cloud/discover`,
  `POST ${G}/cloud-snapshots/:id/restore`,
  `DELETE ${G}/relays/:relay/hold-record`,
  `POST ${G}/users`,
  `POST ${G}/users/:username/invite`,
  `POST ${G}/share`,
  `PUT ${G}/users/:username`,
  `POST ${G}/users/:username/force-password-reset`,
  `DELETE ${G}/users/:username/mfa`,
  `DELETE ${G}/users/:username`,
  `POST ${G}/api-keys`,
  `DELETE ${G}/api-keys/:id`,
  `POST ${G}/delete-data`,
  `PUT ${G}/logo`,
  `PUT ${G}/logo/settings`,
  `DELETE ${G}/logo`,
  `PUT ${G}/domain`,
  `POST ${G}/domain/verify`,
  `DELETE ${G}/domain`,
  `PUT ${G}/email`,
  `DELETE ${G}/email`,
  `POST ${G}/email/test`,
  `POST ${G}/sso`,
  `PUT ${G}/sso/:id`,
  `DELETE ${G}/sso/:id`,
  `POST ${G}/sso/:id/test`,
  `POST ${G}/sso/:id/apply-all`,
  `POST ${G}/webhooks`,
  `PUT ${G}/webhooks/:id`,
  `DELETE ${G}/webhooks/:id`,
  'POST /api/me/sso/start',
  'DELETE /api/me/sso/:provider/:subject',
  'POST /api/me/passkeys/approval',
  `POST ${G}/bridges`,
  `DELETE ${G}/bridges/:id`,
  `POST ${G}/bridges/:id/revoke`,
  `PUT ${G}/bridges/:id/config`,
  `POST ${G}/bridges/:id/restart`,
  `PUT ${G}/bridges/:id/radio`,
  `POST ${G}/bridges/:id/radio/at`,
  `POST ${G}/bridges/:id/radio/recover`,
  `PUT ${G}/bridges/:id/admin/e220`,
  `POST ${G}/bridges/:id/admin/ble`,
  `PUT ${G}/bridges/:id/admin/rtc`,
  `POST ${G}/bridges/:id/admin/loglevel`,
  `DELETE ${G}/bridges/:id/admin/coredump`,
  `POST ${G}/bridges/:id/local-auth-grant`,
  `POST ${G}/bridges/:id/local-user/reveal`,
  `POST ${G}/bridges/:id/ota/start`,
  'POST /api/bridge/console-auth/:code/approve',
  'POST /api/bridge/ota-releases/github-import',
  'POST /api/admin/bridge-ota/releases',
  'DELETE /api/admin/bridge-ota/releases/:id',
  `POST ${G}/bridges/ota/releases`,
  `DELETE ${G}/bridges/ota/releases/:id`,
  `PUT ${G}/cameras`,
  'DELETE /api/me',
];

/**
 * Marks the `STEP_UP` routes on the route table, throwing if a listed route is missing so renames cannot silently drop step-up checks.
 *
 * @param routes - Registered server routes.
 * @throws Error when any `STEP_UP` pattern is missing from `routes`.
 */
export function markStepUp(routes: Route[]): void {
  for (const key of STEP_UP) {
    const found = routes.find((route) => `${route.method} ${route.pattern}` === key);
    if (!found) throw new Error(`STEP_UP: no route ${key}`);
    found.stepUp = true;
  }
}

const isReply = (result: Session | Reply | FastifyReply | undefined | void): result is Reply =>
  Array.isArray(result);

/**
 * Registers Fastify plugins (`@fastify/cookie`, `@fastify/helmet`, `@fastify/static`) and the strict JSON-object body parser.
 *
 * @param fastify - Fastify instance.
 */
async function registerPlugins(fastify: FastifyInstance): Promise<void> {
  await fastify.register(fastifyCookie);
  await fastify.register(fastifyHelmet, {
    global: true,
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:'],
      },
    },
    frameguard: { action: 'deny' },
    referrerPolicy: { policy: 'same-origin' },
    hsts: false,
    crossOriginOpenerPolicy: false,
    originAgentCluster: false,
  });
  await fastify.register(fastifyStatic, { root: import.meta.dirname, serve: false });
  fastify.removeContentTypeParser('application/json');
  fastify.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    const text = typeof body === 'string' ? body : '';
    if (!text) return done(null, {});
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return done(dk.httpError('Bad JSON', 400));
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return done(dk.httpError('The body must be a JSON object', 400));
    }
    return done(null, parsed);
  });
  // Narrow exception for Sign in with Apple `response_mode=form_post`, Alexa OAuth, and MCP OAuth POST routes; rejected (415) elsewhere.
  fastify.addContentTypeParser(
    'application/x-www-form-urlencoded',
    { parseAs: 'string', bodyLimit: 16384 },
    (req, body, done) => {
      const isSocialForm = req.method === 'POST' && SOCIAL_CALLBACK_PATH_RE.test(req.url);
      const isAlexaForm = isAlexaFormPost(req);
      const isMcpForm = isMcpOAuthFormPost(req);
      if (!isSocialForm && !isAlexaForm && !isMcpForm) {
        return done(dk.httpError('JSON required', 415));
      }
      const params = new URLSearchParams(typeof body === 'string' ? body : '');
      if (!isAlexaForm && !isMcpForm) {
        const out: Record<string, string> = {};
        for (const [k, v] of params.entries()) {
          if (k !== '__proto__' && k !== 'constructor' && k !== 'prototype') out[k] = v;
        }
        return done(null, out);
      }
      const isAlexaApprove = req.routeOptions.url === '/api/oauth/alexa/approve';
      const isMcpApprove = isMcpForm && pathnameOf(req.url) === '/oauth/approve';
      const isApprove = isAlexaApprove || isMcpApprove;
      const out: Record<string, string | string[]> = {};
      const seen = new Set<string>();
      const relayValues: string[] = [];
      const scopeValues: string[] = [];
      for (const [k, v] of params.entries()) {
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
        if (isApprove && k === 'relay') {
          relayValues.push(v);
          out.relay = relayValues;
          continue;
        }
        if (isMcpApprove && k === 'scope') {
          scopeValues.push(v);
          out.scope = scopeValues;
          continue;
        }
        if (seen.has(k)) {
          return done(
            isApprove
              ? Object.assign(dk.httpError(`Duplicate form parameter: ${k}`, 400), {
                  code: 'INVALID_REQUEST',
                })
              : dk.httpError('invalid_request', 400),
          );
        }
        seen.add(k);
        out[k] = v;
      }
      return done(null, out);
    },
  );
  fastify.addContentTypeParser(
    'application/octet-stream',
    { parseAs: 'buffer', bodyLimit: dk.BRIDGE_OTA_MAX_BYTES },
    (req, body, done) => {
      if (req.method !== 'POST' || !BRIDGE_OTA_RELEASE_PATH_RE.test(req.url)) {
        return done(dk.httpError('JSON required', 415));
      }
      return done(null, { rawBinary: body });
    },
  );
}

/** Tracks active route handler executions (`dispatchRoute`) so shutdown waits for handler work, not slow downloads. */
export interface RequestTracker {
  enter: () => () => void;
}

/**
 * Registers global request guards (shutdown 503, allowed Host/Origin, JSON Content-Type on POST/PUT, default `no-store`),
 * releases handler tracking on `onSend` (before the body streams), and handles pre-route Fastify errors (413/400).
 *
 * @param fastify - Fastify instance.
 * @param options - Guard dependencies.
 * @param options.allowedHosts - Permitted `Host` header values (lowercased).
 * @param options.allowedOrigins - Permitted `Origin` header values (lowercased).
 * @param options.canAdmit - Predicate deciding whether a request may enter now, depending on the request and whether a critical browser USB send is running.
 * @param options.requestIds - Map associating each request with its correlation `requestId`.
 * @param options.requestFinishes - Map of active `dispatchRoute` release callbacks cleared on `onSend`.
 */
function registerGlobalHooks(
  fastify: FastifyInstance,
  {
    isAllowedHost,
    isAllowedOrigin,
    isInternalRequest,
    canAdmit,
    requestIds,
    requestFinishes,
  }: {
    isAllowedHost: (host: string) => boolean;
    isAllowedOrigin: (origin: string) => boolean;
    isInternalRequest: (req: FastifyRequest) => boolean;
    canAdmit: (req: AdmissionRequest) => boolean;
    requestIds: WeakMap<FastifyRequest, string>;
    requestFinishes: WeakMap<FastifyRequest, () => void>;
  },
): void {
  const requestStarts = new WeakMap<FastifyRequest, number>();
  fastify.addHook('onRequest', async (req, reply) => {
    const requestId = crypto.randomUUID().slice(0, 8);
    requestIds.set(req, requestId);
    requestStarts.set(req, Date.now());
    const pathname = pathnameOf(req.url);
    withLogContext({ requestId }, () => {
      logger('request').debug`-> ${req.method} ${pathname}`;
    });
    if (!req.url.startsWith('/assets/')) reply.header('Cache-Control', 'no-store');
    let decodedPathname = pathname;
    try {
      decodedPathname = decodeURIComponent(pathname);
    } catch {
      /* malformed percent-encoding keeps raw pathname */
    }
    const routeUrl = req.routeOptions?.url;
    if (
      (isInternalPath(pathname) ||
        isInternalPath(decodedPathname) ||
        (typeof routeUrl === 'string' && isInternalPath(routeUrl))) &&
      !isInternalRequest(req)
    ) {
      return reply.code(404).send({ error: 'Not found' });
    }
    if (!canAdmit(classifyHttpAdmission(req.method, pathname))) {
      return reply.code(503).send({ error: RESTARTING_TEXT, code: SERVER_RESTARTING_CODE });
    }
    if (!isAllowedHost(requestHost(req))) return reply.code(403).send({ error: 'Forbidden host' });
    const mcpCors = Object.hasOwn(MCP_PUBLIC_CORS_PATHS, pathname);
    if (mcpCors) {
      reply.header('Access-Control-Allow-Origin', '*');
      if (req.method === 'OPTIONS') {
        reply.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
        reply.header(
          'Access-Control-Allow-Headers',
          'Content-Type, Authorization, MCP-Protocol-Version',
        );
        return reply.code(204).send();
      }
    }
    const origin = req.headers.origin;
    const isSocialCallbackPost = req.method === 'POST' && SOCIAL_CALLBACK_PATH_RE.test(req.url);
    if (req.method !== 'GET' && origin && !mcpCors) {
      const appleOriginAllowed =
        isSocialCallbackPost &&
        (origin === 'null' || origin.toLowerCase() === 'https://appleid.apple.com');
      if (!appleOriginAllowed && !isAllowedOrigin(origin)) {
        return reply.code(403).send({ error: 'Forbidden origin' });
      }
    }
    if (req.method === 'POST' || req.method === 'PUT') {
      const ct = req.headers['content-type'] || '';
      if (isAlexaFormPost(req) || isMcpOAuthFormPost(req)) {
        if (!/^application\/x-www-form-urlencoded/i.test(ct)) {
          return reply.code(415).send({ error: 'application/x-www-form-urlencoded required' });
        }
      } else {
        const isJson = /^application\/json/i.test(ct);
        const isAppleFormPost =
          isSocialCallbackPost && /^application\/x-www-form-urlencoded/i.test(ct);
        const isOtaBinaryPost =
          req.method === 'POST' &&
          BRIDGE_OTA_RELEASE_PATH_RE.test(req.url) &&
          /^application\/octet-stream/i.test(ct);
        if (!isJson && !isAppleFormPost && !isOtaBinaryPost) {
          return reply.code(415).send({ error: 'JSON required' });
        }
      }
    }
  });
  // End handler tracking once the response payload is ready (before slow clients/streams drain).
  fastify.addHook('onSend', (req, _reply, payload, done) => {
    const finish = requestFinishes.get(req);
    if (finish) {
      requestFinishes.delete(req);
      finish();
    }
    done(null, payload);
  });
  fastify.addHook('onResponse', async (req, reply) => {
    const requestId = requestIds.get(req);
    const start = requestStarts.get(req);
    const ms = start !== undefined ? Date.now() - start : 0;
    const pathname = req.url.split('?')[0] ?? req.url;
    withLogContext({ ...(requestId && { requestId }) }, () => {
      logger('request').debug`<- ${req.method} ${pathname} ${reply.statusCode} (${ms} ms)`;
    });
  });
  fastify.setErrorHandler((err, req, reply) => {
    const requestId = requestIds.get(req) || crypto.randomUUID().slice(0, 8);
    const pathname = req.url.split('?')[0] ?? req.url;
    return withLogContext({ requestId }, () => {
      const out = errorReply(err, req, pathname);
      return sendReply(reply, out, req, pathname);
    });
  });
}

/**
 * Registers the SPA static file fallback and `405 Allow` / `404` handler for unmatched paths.
 *
 * @param fastify - Fastify instance.
 * @param routes - Registered server routes used to compute `Allow` headers on 405 responses.
 */
function registerNotFound(fastify: FastifyInstance, routes: Route[]): void {
  const routeMatchers = routes.map((route) => ({
    method: route.method,
    // eslint-disable-next-line security/detect-non-literal-regexp -- compiled once from static internal route table patterns
    re: new RegExp(`^${route.pattern.replace(/\./g, '\\.').replace(/:(\w+)/g, '([^/]+)')}$`),
  }));
  fastify.setNotFoundHandler((req, reply) => {
    const pathname = req.url.split('?')[0] ?? req.url;
    const allow = routeMatchers
      .filter((matcher) => matcher.re.test(pathname))
      .map((matcher) => matcher.method);
    if (allow.length && !allow.includes(req.method as Route['method'])) {
      return reply
        .header('Allow', allow.join(', '))
        .code(405)
        .send({ error: 'Method not allowed' });
    }
    const notFound = /^\/api\/gates\/[^/]+\/snapshots\/[^/]+\/[^/]+$/.test(pathname)
      ? 'Snapshot not found'
      : 'Not found';
    return reply.code(404).send({ error: notFound });
  });
}

/**
 * Translates an error thrown by Fastify or a route handler into a JSON `[status, body]` reply.
 * Unexpected faults are logged with their stack trace and return a generic 500 message.
 *
 * @param err - Caught error value.
 * @param req - Incoming Fastify request.
 * @param pathname - Request URL pathname.
 * @returns HTTP `[status, body]` reply tuple.
 */
function errorReply(err: unknown, req: FastifyRequest, pathname: string): Reply {
  const error = err as Error & {
    status?: unknown;
    statusCode?: unknown;
    code?: string;
    reason?: string;
    field?: string;
    index?: number;
    radio?: unknown;
    exitConfirmed?: boolean;
    results?: unknown[];
  };
  const status =
    typeof error.status === 'number'
      ? error.status
      : typeof error.statusCode === 'number' && error.statusCode >= 400 && error.statusCode < 500
        ? error.statusCode
        : null;
  if (status) {
    const message =
      error.code === 'FST_ERR_CTP_BODY_TOO_LARGE' ? 'Request body too large' : error.message;
    const out: Record<string, unknown> = { error: message };
    if (status >= 400 && status < 500 && typeof error.reason === 'string')
      out.reason = error.reason;
    if (typeof error.code === 'string' && !error.code.startsWith('FST_')) {
      out.code = error.code;
      if (typeof error.field === 'string') out.field = error.field;
      if (typeof error.index === 'number') out.index = error.index;
      if (error.radio !== undefined) out.radio = error.radio;
      if (typeof error.exitConfirmed === 'boolean') out.exitConfirmed = error.exitConfirmed;
      if (Array.isArray(error.results)) out.results = error.results;
    }
    return [status, out];
  }
  logger('request')
    .error`${req.method} ${pathname}: ${error && error.stack ? error.stack : String(err)}`;
  return [500, { error: SERVER_FAULT }];
}

/**
 * Logs refused or failed replies (4xx/5xx other than already-logged 500 faults) and sends the `[status, body]` response.
 *
 * @param reply - Fastify reply object.
 * @param out - HTTP `[status, body]` reply tuple.
 * @param req - Incoming Fastify request.
 * @param pathname - Request URL pathname.
 * @returns Fastify reply handle.
 */
function sendReply(
  reply: FastifyReply,
  out: Reply,
  req: FastifyRequest,
  pathname: string,
): FastifyReply {
  const failed = out[0] >= 400 ? (out[1] as { error?: unknown } | null) : null;
  if (failed && failed.error && failed.error !== SERVER_FAULT) {
    logger('request')[
      out[0] >= 500 ? 'error' : 'warn'
    ]`${req.method} ${pathname}: ${out[0]} ${failed.error}`;
  }
  return reply.code(out[0]).send(out[1]);
}

/**
 * Builds and configures the Fastify server instance (not listening yet).
 *
 * @param modules - Composed server modules (`context`, `auth`, `mail`, `editing`, `snapshots`, `jobs`).
 * @param routes - Registered server routes.
 * @param canAdmit - Single lock-manager admission predicate shared by HTTP, keys, and leases.
 * @returns Promise resolving to the configured `FastifyInstance`.
 */
export async function createFastifyServer(
  modules: Modules,
  routes: Route[],
  canAdmit: (req: AdmissionRequest) => boolean,
  requestTracker?: RequestTracker,
): Promise<FastifyInstance> {
  const {
    ADMIN_ONLY,
    asGate,
    gateFor,
    MAX_BODY_BYTES,
    NO_GATE,
    prefsOf,
    SOCIAL_STAFF_FORBIDDEN,
    STEP_UP_MS,
    store,
  } = modules.context;
  const {
    currentSession,
    hasStrongStepUp,
    isAllowedHost,
    isAllowedOrigin,
    isInternalRequest,
    NATIVE_SESSION_PREFIX,
    originForAllowedHost,
    sessionFromToken,
    stepUpRefusal,
    stepUpUntil,
  } = modules.auth;
  const requestIds = new WeakMap<FastifyRequest, string>();
  const stepUpOrReauthRefusal = async (route: Route, session: Session): Promise<Reply | null> => {
    if (route.method === 'DELETE' && route.pattern === '/api/me') {
      const [user, passkeys] = await Promise.all([
        dk.getUser(store, session.user),
        dk.listPasskeys(store, session.user),
      ]);
      const passwordless = Boolean(user && !user.hasPassword && passkeys.length === 0);
      if (passwordless) {
        return session.signedInAt + STEP_UP_MS <= Date.now()
          ? [
              403,
              {
                error: 'Sign in again with your sign-in provider to delete your account.',
                code: 'REAUTH_REQUIRED',
                reauthProvider: true,
              },
            ]
          : null;
      }
    }
    return stepUpRefusal(session);
  };
  const fastify = Fastify({
    logger: false,
    bodyLimit: MAX_BODY_BYTES,
    routerOptions: { maxParamLength: 1400 },
    exposeHeadRoutes: false,
    http: { shouldUpgradeCallback: (req) => (req.url ?? '').split('?')[0] === dk.BRIDGE_WS_PATH },
  });

  await registerPlugins(fastify);
  const requestFinishes = new WeakMap<FastifyRequest, () => void>();
  registerGlobalHooks(fastify, {
    isAllowedHost,
    isAllowedOrigin,
    isInternalRequest,
    canAdmit,
    requestIds,
    requestFinishes,
  });

  /**
   * Authenticates an `Authorization: Bearer <key>` request against the gate's API keys.
   *
   * @param req - Incoming Fastify request.
   * @param route - Matched route definition.
   * @param params - Route path parameters.
   * @param pathname - Request URL pathname.
   * @returns Promise resolving to an API-key `Session` or an HTTP error `Reply`.
   */
  async function apiKeySession(
    req: FastifyRequest,
    route: Route,
    params: Record<string, string>,
    pathname: string,
  ): Promise<Session | Reply> {
    const authorization = req.headers.authorization ?? '';
    const bearer = /^Bearer\s+(\S+)$/i.exec(authorization);
    const token = bearer?.[1];
    const apiKey = token ? await dk.findApiKey(store, token) : null;
    if (!apiKey) {
      logger('api')
        .warn`${req.method} ${pathname}: refused, ${bearer ? 'invalid or expired API key' : 'not a Bearer token'}`;
      return [
        401,
        {
          error: bearer
            ? 'Invalid or expired API key'
            : 'Use the header Authorization: Bearer <API key>',
        },
      ];
    }
    const isKeyInfo = route.method === 'GET' && route.pattern === '/api/key-info';
    if (
      !isKeyInfo &&
      (!route.scope.startsWith('gate') ||
        route.webOnly ||
        String(params.phone || '').replace(/\D/g, '') !== apiKey.phone)
    ) {
      return [
        403,
        {
          error: `This API key works only on /api/gates/${apiKey.phone}/… (gate login, users, API keys and deleting data are web-only)`,
        },
      ];
    }
    if (!isKeyInfo && apiKey.scopes) {
      const required = dk.requiredApiKeyScope(route.method, route.pattern);
      if (!required || !apiKey.scopes.includes(required)) {
        return [
          403,
          {
            error: required
              ? `This API key does not have the required "${required}" scope`
              : 'This route is not permitted for scoped API keys',
          },
        ];
      }
    }
    return {
      tokenHash: '',
      user: `api:${apiKey.name}`,
      gate: null,
      mustChangePassword: false,
      strongAt: null,
      signedInAt: 0,
      authClass: 'full',
      oauthGrantId: null,
      oauthClientType: null,
      oauthOrigin: null,
      apiKey: {
        id: apiKey.id,
        name: apiKey.name,
        phone: apiKey.phone,
        role: apiKey.role,
        scopes: apiKey.scopes,
      },
    };
  }

  /**
   * Resolves the caller's session (API key or cookie, `null` on public routes) or returns an auth refusal.
   *
   * @param req - Incoming Fastify request.
   * @param route - Matched route definition.
   * @param params - Route path parameters.
   * @param pathname - Request URL pathname.
   * @returns Promise resolving to `Session`, `null`, or a refusal `Reply`.
   */
  async function resolveCallerSession(
    req: FastifyRequest,
    route: Route,
    params: Record<string, string>,
    pathname: string,
  ): Promise<Session | null | Reply> {
    if (route.pattern === '/api/bridge/v1/ota/:releaseId') return null;
    if (
      req.method === 'POST' &&
      (route.pattern === '/api/oauth/alexa/token' || route.pattern === '/api/oauth/alexa/revoke')
    ) {
      return null;
    }
    if (
      req.headers.authorization !== undefined &&
      (route.pattern === '/api/oauth/alexa/consent/:consentId' ||
        route.pattern === '/api/oauth/alexa/approve')
    ) {
      return null;
    }
    if (isMcpOAuthPath(route.pattern)) {
      if (isMcpOAuthPublicPost(req) && pathname !== '/oauth/approve') return null;
      if (req.method === 'GET' && route.pattern === '/.well-known/oauth-authorization-server') {
        return null;
      }
      if (req.headers.authorization !== undefined) return null;
    }
    if (req.headers.authorization === undefined) return currentSession(req);
    const bearer = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization);
    const token = bearer?.[1];
    if (token && token.startsWith(MCP_ACCESS_TOKEN_PREFIX)) {
      const mcpSession = await sessionFromToken(token.slice(MCP_ACCESS_TOKEN_PREFIX.length));
      if (!mcpSession || mcpSession.oauthClientType !== 'mcp') {
        return route.scope === 'public'
          ? null
          : [401, { error: 'Session expired. Sign in again.' }];
      }
      const hasInternalOrigin =
        isInternalRequest(req) && req.headers['x-doorking-mcp-origin'] !== undefined;
      let reqOrigin: string | null;
      if (hasInternalOrigin) {
        const raw = req.headers['x-doorking-mcp-origin'];
        const val = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
        reqOrigin = val && isAllowedOrigin(val) ? val : null;
      } else {
        reqOrigin = originForAllowedHost(requestHost(req));
      }
      if (!mcpSession.oauthOrigin || !reqOrigin || mcpSession.oauthOrigin !== reqOrigin) {
        return route.scope === 'public'
          ? null
          : [401, { error: 'Access token is not valid for this origin.' }];
      }
      return mcpSession;
    }
    if (token && token.startsWith(NATIVE_SESSION_PREFIX)) {
      const nativeSession = await sessionFromToken(token.slice(NATIVE_SESSION_PREFIX.length));
      if (!nativeSession || nativeSession.oauthClientType === 'mcp') {
        return route.scope === 'public'
          ? null
          : [401, { error: 'Session expired. Sign in again.' }];
      }
      return nativeSession;
    }
    return apiKeySession(req, route, params, pathname);
  }

  async function sessionFor(
    req: FastifyRequest,
    route: Route,
    params: Record<string, string>,
    pathname: string,
  ): Promise<Session | null | Reply> {
    const resolved = await resolveCallerSession(req, route, params, pathname);
    if (resolved && isReply(resolved)) return resolved;
    if (!resolved && route.scope !== 'public') return [401, { error: 'Not logged in' }];
    if (
      resolved &&
      resolved.mustChangePassword &&
      route.scope !== 'public' &&
      !(route.method === 'PUT' && pathname === '/api/me/password')
    ) {
      return [403, { error: 'Choose a new password first', mustChangePassword: true }];
    }
    return resolved;
  }

  /**
   * Loads the gate for a gate-scoped route: an API key's own gate (404 if deleted) or the URL gate checked against the user's access.
   *
   * @param session - Authenticated user or API-key session.
   * @param phone - Gate phone parameter from the URL.
   * @returns Promise resolving to the resolved `Gate`.
   * @throws HTTP 404 error when the gate does not exist or the user has no access.
   */
  async function routeGate(session: Session, phone: string): Promise<Gate> {
    if (!session.apiKey) return gateFor(session, phone);
    const rec = await dk.getGate(store, session.apiKey.phone);
    if (!rec) throw dk.httpError(NO_GATE, 404);
    return asGate(rec, session.apiKey.role, session.user);
  }

  /**
   * Authorizes and runs one matched route handler inside LogTape request context, translating thrown errors inside that context.
   *
   * @param route - Matched route definition.
   * @param req - Incoming Fastify request.
   * @param reply - Fastify reply object.
   * @returns Promise resolving to the Fastify reply or `undefined` when hijacked.
   */
  async function dispatchRoute(route: Route, req: FastifyRequest, reply: FastifyReply) {
    const pathname = req.url.split('?')[0] ?? req.url;
    // Check shutdown admission and enter tracking in the same turn, before any await.
    if (!canAdmit(classifyHttpAdmission(req.method, pathname))) {
      return sendReply(
        reply,
        [503, { error: RESTARTING_TEXT, code: SERVER_RESTARTING_CODE }],
        req,
        pathname,
      );
    }
    const release = requestTracker?.enter();
    let released = false;
    const done = () => {
      if (released) return;
      released = true;
      requestFinishes.delete(req);
      release?.();
    };
    if (release) requestFinishes.set(req, done);
    try {
      const params = (req.params || {}) as Record<string, string>;
      const requestId = requestIds.get(req) || crypto.randomUUID().slice(0, 8);
      return await withLogContext(
        { requestId, ...(params.phone && { gate: dk.phoneDigits(params.phone) }) },
        async () => {
          if (
            (isAlexaOAuthPath(route.pattern) || isAlexaApiPath(route.pattern)) &&
            !modules.context.isAlexaEnabled()
          ) {
            return sendReply(
              reply,
              [404, { error: 'Alexa integration is not enabled.', code: 'ALEXA_DISABLED' }],
              req,
              pathname,
            );
          }
          const session = await sessionFor(req, route, params, pathname);
          if (isAlexaApiPath(route.pattern)) {
            if (session && isReply(session)) {
              // Never forward raw sessionFor() text on /api/alexa/* (API-key refusals contain gate phone numbers).
              if (session[0] === 403) {
                return sendReply(
                  reply,
                  [403, { error: 'Alexa scope required.', code: 'ALEXA_SCOPE_REQUIRED' }],
                  req,
                  pathname,
                );
              }
              const bearerToken = isAlexaBearerHeader(req.headers.authorization);
              const expired =
                bearerToken && (await dk.findExpiredAlexaSession(store, bearerToken)) !== null;
              return sendReply(
                reply,
                [
                  401,
                  expired
                    ? { error: 'Access token expired.', code: 'TOKEN_EXPIRED' }
                    : { error: 'Invalid or missing access token.', code: 'TOKEN_INVALID' },
                ],
                req,
                pathname,
              );
            }
            if (!session) {
              return sendReply(
                reply,
                [401, { error: 'Invalid or missing access token.', code: 'TOKEN_INVALID' }],
                req,
                pathname,
              );
            }
            if (
              !isAlexaBearerHeader(req.headers.authorization) ||
              session.oauthClientType !== 'alexa'
            ) {
              return sendReply(
                reply,
                [403, { error: 'Alexa scope required.', code: 'ALEXA_SCOPE_REQUIRED' }],
                req,
                pathname,
              );
            }
          } else {
            if (session && isReply(session)) return sendReply(reply, session, req, pathname);
            if (session && session.oauthClientType === 'alexa') {
              return sendReply(
                reply,
                [
                  403,
                  {
                    error: 'Alexa tokens may only access Alexa endpoints.',
                    code: 'ALEXA_SCOPE_REQUIRED',
                  },
                ],
                req,
                pathname,
              );
            }
          }
          return withLogContext({ ...(session && { user: session.user }) }, async () => {
            try {
              if (
                session &&
                !session.apiKey &&
                isAccountSecurityRoute(route.method, route.pattern) &&
                (session.client === 'wear' || session.oauthClientType === 'mcp')
              ) {
                return sendReply(
                  reply,
                  [
                    403,
                    {
                      error:
                        'Sign in directly on a primary browser or mobile session to manage account security.',
                      code: 'REAUTH_REQUIRED',
                    },
                  ],
                  req,
                  pathname,
                );
              }
              if (session?.mcpGrant) {
                const refused = mcpGrantRefusal(session.mcpGrant, route.method, route.pattern);
                if (refused) return sendReply(reply, [403, { error: refused }], req, pathname);
              }
              // Central social_resident auth-class gate: deny staff routes and non-allowlisted user routes by default.
              if (session && session.authClass === 'social_resident') {
                if (
                  route.scope === 'gate' ||
                  route.scope === 'gate-editor' ||
                  route.scope === 'gate-admin'
                ) {
                  return sendReply(reply, [403, { error: SOCIAL_STAFF_FORBIDDEN }], req, pathname);
                }
                if (route.scope === 'user') {
                  if (!route.socialAllowed) {
                    return sendReply(
                      reply,
                      [403, { error: SOCIAL_STAFF_FORBIDDEN }],
                      req,
                      pathname,
                    );
                  }
                  if (
                    route.socialAllowed === 'pure-resident' &&
                    !(await dk.isResidentOnlyUser(store, session.user))
                  ) {
                    return sendReply(
                      reply,
                      [403, { error: SOCIAL_STAFF_FORBIDDEN }],
                      req,
                      pathname,
                    );
                  }
                }
              }
              const gate =
                route.scope.startsWith('gate') && session
                  ? await routeGate(session, params.phone ?? '')
                  : null;
              if (gate && route.scope !== 'gate-resident' && gate.role === 'resident') {
                return sendReply(
                  reply,
                  [403, { error: 'Staff access is required for this page.' }],
                  req,
                  pathname,
                );
              }
              if (gate && route.scope === 'gate-admin' && gate.role !== 'admin')
                return sendReply(reply, [403, { error: ADMIN_ONLY }], req, pathname);
              if (gate && route.scope === 'gate-editor' && gate.role === 'readonly')
                return sendReply(
                  reply,
                  [403, { error: 'Editor or admin access is required for this change.' }],
                  req,
                  pathname,
                );
              const coredumpDownload = isCoredumpDownload(route, req);
              const gateRequiresStrong =
                !route.leaseAuth &&
                (req.method !== 'GET' || coredumpDownload) &&
                gate &&
                gate.role === 'admin' &&
                session &&
                !session.apiKey &&
                (route.scope === 'gate-admin' || route.scope === 'gate-editor') &&
                (await prefsOf(gate.phoneNumber)).requireStrongAdmin === true;
              if (gateRequiresStrong && session && !hasStrongStepUp(session)) {
                if (session.mcpGrant) {
                  return sendReply(
                    reply,
                    [
                      403,
                      {
                        error:
                          'Strong authentication (passkey or MFA SSO) is required for staff access to this gate.',
                        code: 'STRONG_AUTH_REQUIRED',
                        stepUp: true,
                        strongRequired: true,
                      },
                    ],
                    req,
                    pathname,
                  );
                }
                return sendReply(
                  reply,
                  await stepUpRefusal(session, '', { requireStrong: true }),
                  req,
                  pathname,
                );
              }
              if (
                (route.stepUp || coredumpDownload) &&
                session &&
                !session.apiKey &&
                !session.mcpGrant &&
                !stepUpUntil(session)
              ) {
                const refusal = await stepUpOrReauthRefusal(route, session);
                if (refusal) return sendReply(reply, refusal, req, pathname);
              }
              const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Body;
              const out = await route.handler({ session, gate, params, body, req, reply });
              return isReply(out) ? sendReply(reply, out, req, pathname) : out;
            } catch (err) {
              return sendReply(reply, errorReply(err, req, pathname), req, pathname);
            }
          });
        },
      );
    } finally {
      done();
    }
  }

  for (const route of routes) {
    const bodyLimit =
      route.method === 'POST' && Object.hasOwn(MCP_REGISTER_ROUTES, route.pattern)
        ? Math.min(route.bodyLimit ?? MCP_REGISTER_BODY_LIMIT, MCP_REGISTER_BODY_LIMIT)
        : route.bodyLimit;
    fastify.route({
      method: route.method,
      url: route.pattern,
      ...(bodyLimit && { bodyLimit }),
      handler: (req, reply) => dispatchRoute(route, req, reply),
    });
  }
  registerNotFound(fastify, routes);
  return fastify;
}
