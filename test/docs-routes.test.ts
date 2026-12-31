import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { createFastifyServer } from '../web/requests.ts';
import { docsRoutes } from '../web/routes/docs.ts';
import type { Modules } from '../web/modules.ts';

const API_ROOT = path.resolve(import.meta.dirname, '..');

function makeDocsModules(): Modules {
  return {
    context: {
      ADMIN_ONLY: new Set<string>(),
      asGate: () => {
        throw new Error('unexpected asGate');
      },
      config: {
        android: {
          packageName: 'com.doorking.gate',
          sha256CertFingerprints: [],
          apkPath: '',
        },
      },
      gateFor: async () => null,
      HERE: path.join(API_ROOT, 'web'),
      MAX_BODY_BYTES: 1024 * 1024,
      NO_GATE: new Set<string>(),
      prefsOf: async () => ({}),
      SOCIAL_STAFF_FORBIDDEN: new Set<string>(),
      STEP_UP_MS: 300_000,
      store: {
        db: {
          query: async () => ({ rows: [] }),
        },
      },
    },
    auth: {
      allAllowedPublicHosts: () => ['gate.example.com'],
      currentSession: async () => null,
      hasStrongStepUp: () => false,
      isAllowedHost: () => true,
      isAllowedOrigin: () => true,
      isInternalRequest: () => false,
      isPublicHost: () => true,
      NATIVE_SESSION_PREFIX: 'dks_',
      originForAllowedHost: () => null,
      sessionFromToken: async () => null,
      stepUpRefusal: async () => [403, { error: 'step-up' }],
      stepUpUntil: () => 0,
      strongUntil: () => 0,
      verifiedDomainsSnapshot: () => [],
    },
  } as unknown as Modules;
}

test('docs routes serve MANUAL.md, PRIVACY.md, docs7/openapi.json, and Swagger UI assets', async () => {
  const modules = makeDocsModules();
  const fastify = await createFastifyServer(modules, docsRoutes(modules), () => true);
  const diskSpec = fs.readFileSync(path.join(API_ROOT, 'docs7', 'openapi.json'), 'utf8');
  try {
    const helpRes = await fastify.inject({ method: 'GET', url: '/help' });
    assert.equal(helpRes.statusCode, 200);
    assert.match(String(helpRes.headers['content-type']), /^text\/html\b/);
    assert.equal(helpRes.headers['cache-control'], 'no-store');
    assert.match(helpRes.body, /DoorKing Gate Manager: user guide/);
    assert.doesNotMatch(helpRes.body, /Privacy Policy — DoorKing Gate Manager/);

    const privacyRes = await fastify.inject({ method: 'GET', url: '/privacy' });
    assert.equal(privacyRes.statusCode, 200);
    assert.match(String(privacyRes.headers['content-type']), /^text\/html\b/);
    assert.equal(privacyRes.headers['cache-control'], 'no-store');
    assert.match(privacyRes.body, /Privacy Policy — DoorKing Gate Manager/);
    assert.doesNotMatch(privacyRes.body, /DoorKing Gate Manager: user guide/);

    const openapiRes = await fastify.inject({ method: 'GET', url: '/api/openapi.json' });
    assert.equal(openapiRes.statusCode, 200);
    assert.match(String(openapiRes.headers['content-type']), /^application\/json\b/);
    assert.equal(openapiRes.headers['cache-control'], 'no-cache');
    const parsed = JSON.parse(openapiRes.body) as {
      openapi: string;
      servers: Array<{ url: string }>;
    };
    assert.equal(parsed.openapi, '3.1.0');
    assert.equal(parsed.servers[0]?.url, '/');
    assert.equal(openapiRes.body, diskSpec);

    const docsOpenapiRes = await fastify.inject({ method: 'GET', url: '/api/docs/openapi.json' });
    assert.equal(docsOpenapiRes.statusCode, 200);
    assert.match(String(docsOpenapiRes.headers['content-type']), /^application\/json\b/);
    assert.equal(docsOpenapiRes.headers['cache-control'], 'no-cache');
    assert.equal(docsOpenapiRes.body, openapiRes.body);

    for (const docsUrl of ['/api/docs', '/api/docs/']) {
      const docsRes = await fastify.inject({ method: 'GET', url: docsUrl });
      assert.equal(docsRes.statusCode, 200);
      assert.match(String(docsRes.headers['content-type']), /^text\/html\b/);
      assert.equal(docsRes.headers['cache-control'], 'no-cache');
      assert.match(docsRes.body, /swagger-ui/);
    }

    const initRes = await fastify.inject({ method: 'GET', url: '/api/docs/init.js' });
    assert.equal(initRes.statusCode, 200);
    assert.match(String(initRes.headers['content-type']), /^text\/javascript\b/);
    assert.equal(initRes.headers['cache-control'], 'no-cache');
    assert.match(initRes.body, /\/api\/openapi\.json/);

    const cssRes = await fastify.inject({ method: 'GET', url: '/api/docs/swagger-ui.css' });
    assert.equal(cssRes.statusCode, 200);
    assert.match(String(cssRes.headers['content-type']), /^text\/css\b/);
    assert.equal(cssRes.headers['cache-control'], 'no-cache');
    assert.match(cssRes.body, /\.swagger-ui\b/);
  } finally {
    await fastify.close();
  }
});
