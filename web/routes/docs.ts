/**
 * @module web/routes/docs
 *
 * The user guide and the API documentation pages.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { FastifyReply } from 'fastify';
import * as dk from '../../index.ts';
import { helpPage } from '../../src/markdown.ts';
import { type Route, route } from '../routing.ts';
import type { Modules } from '../modules.ts';

const PKG_VERSION: string = (() => {
  try {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(import.meta.dirname, '..', '..', 'package.json'), 'utf8'),
    ) as { version?: string };
    return pkg.version || '1.0.0';
  } catch {
    return '1.0.0';
  }
})();

/**
 * Docs routes.
 *
 * @param modules - Composed server modules (`context`, `auth`, `mail`, `editing`, `snapshots`, `jobs`).
 * @returns Registered route definitions for this area.
 */
export function docsRoutes(modules: Modules): Route[] {
  const { config, HERE, store } = modules.context;
  const { allAllowedPublicHosts, isInternalRequest, isPublicHost, verifiedDomainsSnapshot } =
    modules.auth;
  const MANUAL = path.join(HERE, '..', 'docs', 'MANUAL.md');
  const PRIVACY = path.join(HERE, '..', 'docs', 'PRIVACY.md');
  /**
   * The API-key routes as OpenAPI 3.1 (docs7/openapi.json, kept in step with ROUTES by a test) and a Swagger UI page
   * for it at /api/docs, served from node_modules/swagger-ui-dist (no CDN, so the CSP stays 'self').
   */
  const DOCS7_DIR = path.join(HERE, '..', 'docs7');
  const SWAGGER_DIR = path.join(HERE, '..', 'node_modules', 'swagger-ui-dist');
  const SWAGGER_FILES: Record<string, string> = {
    'swagger-ui.css': 'text/css',
    'swagger-ui-bundle.js': 'text/javascript',
    'favicon-32x32.png': 'image/png',
    'favicon-16x16.png': 'image/png',
  };
  const DOCS_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>DoorKing Gate Manager API</title><link rel="icon" type="image/png" href="/api/docs/favicon-32x32.png">
<link rel="stylesheet" href="/api/docs/swagger-ui.css"></head>
<body><div id="swagger-ui"></div><script src="/api/docs/swagger-ui-bundle.js"></script><script src="/api/docs/init.js"></script></body></html>`;
  const DOCS_INIT = `window.ui = SwaggerUIBundle({ url: '/api/openapi.json', dom_id: '#swagger-ui', deepLinking: true, persistAuthorization: false,
  tryItOutEnabled: false, displayRequestDuration: true, defaultModelsExpandDepth: 0 });`;
  const noCacheFile = (reply: FastifyReply, file: string, dir: string, type: string) =>
    reply
      .header('Cache-Control', 'no-cache')
      .type(type)
      .sendFile(file, dir, { cacheControl: false });
  const renderedDocs = new Map<string, { mtimeMs: number; html: string }>();
  async function cachedHelpPage(file: string, title?: string): Promise<string> {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- callers only pass static repo-relative markdown constants
    const mtimeMs = (await fs.promises.stat(file)).mtimeMs;
    const hit = renderedDocs.get(file);
    if (hit && hit.mtimeMs === mtimeMs) return hit.html;
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- callers only pass static repo-relative markdown constants
    const html = helpPage(await fs.promises.readFile(file, 'utf8'), title);
    renderedDocs.set(file, { mtimeMs, html });
    return html;
  }
  return [
    // Internal-only Caddy On-Demand TLS ask check (O(1) memory lookup, never publicly routed).
    route('GET', '/internal/caddy/ask', 'public', ({ req, reply }) => {
      if (!isInternalRequest(req)) return [404, { error: 'Not found' }];
      const raw = (req.query as Record<string, unknown> | undefined)?.domain;
      if (typeof raw !== 'string') return reply.code(403).type('text/plain').send('');
      const domain = raw.trim().toLowerCase().replace(/\.+$/, '');
      if (!domain || !isPublicHost(domain)) return reply.code(403).type('text/plain').send('');
      return reply.code(200).type('text/plain').send('');
    }),
    // Internal-only snapshot of allowed public hosts and verified gate custom domains (used by doorking-mcp).
    route('GET', '/internal/allowed-hosts', 'public', ({ req }) => {
      if (!isInternalRequest(req)) return [404, { error: 'Not found' }];
      return [200, { hosts: allAllowedPublicHosts(), gateDomains: verifiedDomainsSnapshot() }];
    }),

    // Health & API version metadata (public, no gate data).
    route('GET', '/api/health', 'public', async () => {
      await store.db.query('SELECT 1');
      return [200, { ok: true, service: 'doorking-api', version: PKG_VERSION }];
    }),
    route('GET', '/api/version', 'public', () => [
      200,
      {
        service: 'doorking-api',
        version: PKG_VERSION,
        apiVersion: 'v1',
        passwordMinLength: dk.PASSWORD_MIN,
        noteMaxLength: dk.NOTE_MAX,
        maxCardsPerEntry: dk.MAX_CARDS_PER_ENTRY,
        apiKeyScopes: dk.API_KEY_SCOPES,
      },
    ]),
    // Introspects a gate API key (`Authorization: Bearer dkg_...`) so remote MCP / clients discover the key's gate, role & scopes.
    route('GET', '/api/key-info', 'public', ({ session }) => {
      if (!session?.apiKey) return [401, { error: 'Invalid or expired API key' }];
      return [200, { ...session.apiKey, expiresAt: null }];
    }),

    // Android Digital Asset Links for App Links & Credential Manager passkey verification.
    route('GET', '/.well-known/assetlinks.json', 'public', ({ reply }) => {
      const { packageName, sha256CertFingerprints } = config.android;
      const body =
        packageName && sha256CertFingerprints.length
          ? [
              {
                relation: [
                  'delegate_permission/common.handle_all_urls',
                  'delegate_permission/common.get_login_creds',
                ],
                target: {
                  namespace: 'android_app',
                  package_name: packageName,
                  sha256_cert_fingerprints: sha256CertFingerprints,
                },
              },
            ]
          : [];
      return reply
        .header('Cache-Control', 'no-cache')
        .type('application/json; charset=utf-8')
        .send(body);
    }),

    // Direct signed Android APK download (configured via `android.apkPath` in config.json).
    route('GET', '/download', 'public', async ({ reply }) => {
      const apkPath = config.android.apkPath;
      if (!apkPath) return [404, { error: 'Android APK is not available on this server' }];
      try {
        await fs.promises.access(apkPath);
      } catch {
        return [404, { error: 'Android APK is not available on this server' }];
      }
      reply.header('Content-Disposition', 'attachment; filename="doorking-gate.apk"');
      return noCacheFile(
        reply,
        path.basename(apkPath),
        path.dirname(apkPath),
        'application/vnd.android.package-archive',
      );
    }),

    // The user guide (docs/MANUAL.md) and privacy policy (docs/PRIVACY.md) as pages, cached by mtime so edits show at once. Public: no gate data.
    route('GET', '/help', 'public', async ({ reply }) =>
      reply.type('text/html; charset=utf-8').send(await cachedHelpPage(MANUAL)),
    ),
    route('GET', '/privacy', 'public', async ({ reply }) =>
      reply
        .type('text/html; charset=utf-8')
        .send(await cachedHelpPage(PRIVACY, 'Privacy Policy · DoorKing Gate Manager')),
    ),

    // The API-key routes as OpenAPI (public: it holds no data) and the browsable docs page.
    route('GET', '/api/openapi.json', 'public', ({ reply }) =>
      noCacheFile(reply, 'openapi.json', DOCS7_DIR, 'application/json; charset=utf-8'),
    ),
    route('GET', '/api/docs', 'public', ({ reply }) =>
      reply.header('Cache-Control', 'no-cache').type('text/html; charset=utf-8').send(DOCS_PAGE),
    ),
    route('GET', '/api/docs/', 'public', ({ reply }) =>
      reply.header('Cache-Control', 'no-cache').type('text/html; charset=utf-8').send(DOCS_PAGE),
    ),
    route('GET', '/api/docs/:file', 'public', ({ params, reply }) => {
      if (params.file === 'openapi.json')
        return noCacheFile(reply, 'openapi.json', DOCS7_DIR, 'application/json; charset=utf-8');
      if (params.file === 'init.js')
        return reply
          .header('Cache-Control', 'no-cache')
          .type('text/javascript; charset=utf-8')
          .send(DOCS_INIT);
      const type = SWAGGER_FILES[params.file];
      if (!type) return [404, { error: 'Not found' }];
      return noCacheFile(reply, params.file, SWAGGER_DIR, type);
    }),
  ];
}
