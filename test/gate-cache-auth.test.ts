// Run with: node --test test/gate-cache-auth.test.ts
import test from 'node:test';
import assert from 'node:assert';
import cp from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import * as dk from '../index.ts';
import { withLogContext as withContext } from '../src/logging.ts';
import {
  withDir,
  TEST_DB,
  testStore,
  dropStore,
  withStore,
  T1,
  PW,
  GATE_A,
  syntheticGate,
  softAuthenticator,
  rcv,
} from './helpers/gate-cache-harness.ts';
import { must } from './helpers/assert.ts';
import type { SnapshotProgress } from '../src/cameras.ts';
import type { CameraSettings } from '../src/types.ts';
type DatabaseConfig = dk.ServerConfig['database'];

async function seedSnapshot(
  store: dk.Store,
  phone: string,
  minute: string,
  record: Parameters<typeof dk.recordSnapshotWithLease>[4],
): Promise<void> {
  const workerId = `seed-${crypto.randomUUID()}`;
  assert.strictEqual(await dk.claimSnapshotLease(store, phone, minute, workerId), true);
  assert.strictEqual(
    await dk.recordSnapshotWithLease(store, phone, minute, workerId, record),
    true,
  );
}

interface HttpErr extends Error {
  status?: number;
  code?: string;
}
interface OpenApiOp {
  parameters?: Array<{ $ref: string }>;
  'x-auth'?: string;
  'x-role'?: string;
}
interface OpenApiSpec {
  openapi: string;
  paths: Record<string, Record<string, OpenApiOp>>;
  components: {
    securitySchemes: { apiKey: { scheme: string } };
    schemas: { GateCapabilities: { properties: Record<string, unknown> } };
  };
}
const isErr = (e: unknown): e is HttpErr => e instanceof Error;
const errCode = (e: unknown): string | undefined => (e as { code?: string } | null)?.code;

test(
  'passkeys: added with a real WebAuthn answer, sign in, one-use challenges, site and counter checks',
  withStore(async (store) => {
    const RP = {
      rpID: 'gate.example.com',
      origin: 'https://gate.example.com',
      challenges: new dk.PasskeyChallenges(),
    };
    await dk.createUser(store, {
      username: 'ann',
      password: PW,
      createdBy: 't',
      mustChangePassword: false,
    });
    assert.strictEqual(await dk.checkOwnPassword(store, 'ann', PW), true);
    assert.strictEqual(await dk.checkOwnPassword(store, 'ann', 'wrong password!!'), false);
    const key = softAuthenticator();
    const opts = await dk.registrationOptions(store, 'ann', RP);
    assert.deepStrictEqual(
      [
        opts.rp.id,
        opts.authenticatorSelection?.residentKey,
        opts.authenticatorSelection?.userVerification,
      ],
      ['gate.example.com', 'required', 'required'],
    );
    await assert.rejects(
      () =>
        dk.addPasskey(store, 'ann', key.register(opts, 'https://evil.example.com'), 'Phone', RP),
      /could not be added/,
    ); // wrong origin (challenge now used up)
    await assert.rejects(
      () => dk.addPasskey(store, 'ann', key.register(opts), 'Phone', RP),
      /could not be added/,
    ); // challenge used once
    const opts2 = await dk.registrationOptions(store, 'ann', RP);
    const pk = await dk.addPasskey(store, 'ann', key.register(opts2), 'Phone', RP);
    assert.deepStrictEqual(
      [pk.id, pk.name, pk.site, pk.lastUsedAt],
      [key.id, 'Phone', 'gate.example.com', null],
    );
    const handle = must(
      await dk.one<{ webauthn_id: string }>(store, 'SELECT webauthn_id FROM users'),
    ).webauthn_id;
    assert.ok(handle && !handle.includes('ann'));
    assert.deepStrictEqual(
      (await dk.registrationOptions(store, 'ann', RP)).excludeCredentials?.map((c) => c.id),
      [key.id],
    );
    // Sign-in: no username; the right challenge, origin, site and a rising counter.
    const a1 = await dk.authenticationOptions(RP);
    assert.strictEqual(await dk.signInWithPasskey(store, key.signIn(a1, 5), RP), 'ann');
    assert.ok(must((await dk.listPasskeys(store, 'ann'))[0]).lastUsedAt);
    await assert.rejects(
      () => dk.signInWithPasskey(store, key.signIn(a1, 6), RP),
      (e: unknown) => isErr(e) && e.status === 401,
    ); // challenge reused
    const a2 = await dk.authenticationOptions(RP);
    await assert.rejects(
      () => dk.signInWithPasskey(store, key.signIn(a2, 3), RP),
      (e: unknown) => isErr(e) && e.status === 401,
    ); // counter went back
    const a3 = await dk.authenticationOptions(RP);
    await assert.rejects(
      () => dk.signInWithPasskey(store, key.signIn(a3, 9, 'https://evil.example.com'), RP),
      /Passkey sign-in failed/,
    );
    const local = { rpID: 'localhost', origin: 'http://localhost:8080', challenges: RP.challenges };
    const a4 = await dk.authenticationOptions(local);
    await assert.rejects(
      () => dk.signInWithPasskey(store, key.signIn(a4, 9, 'http://localhost:8080'), local),
      /not registered here/,
    ); // made for the public name only
    await assert.rejects(
      async () =>
        dk.signInWithPasskey(
          store,
          softAuthenticator().signIn(await dk.authenticationOptions(RP), 1),
          RP,
        ),
      /not registered here/,
    );
    // A registration challenge can't be used to sign in.
    const reg = await dk.registrationOptions(store, 'ann', RP);
    await assert.rejects(
      () =>
        dk.signInWithPasskey(
          store,
          key.signIn({ rpId: RP.rpID, challenge: reg.challenge }, 20),
          RP,
        ),
      (e: unknown) => isErr(e) && e.status === 401,
    );
    // Rename, remove (only your own).
    await dk.createUser(store, { username: 'bob', password: PW, createdBy: 't' });
    await assert.rejects(
      () => dk.removePasskey(store, 'bob', key.id),
      (e: unknown) => isErr(e) && e.status === 404,
    );
    await dk.renamePasskey(store, 'ann', key.id, 'iPhone');
    assert.strictEqual(must((await dk.listPasskeys(store, 'ann'))[0]).name, 'iPhone');
    assert.strictEqual(await dk.removePasskey(store, 'ann', key.id), 'iPhone');
    await assert.rejects(
      async () =>
        dk.signInWithPasskey(store, key.signIn(await dk.authenticationOptions(RP), 30), RP),
      (e: unknown) =>
        isErr(e) &&
        /not registered here/.test(e.message) &&
        e instanceof dk.UnknownPasskeyError &&
        e.status === 401,
      'the page tells the browser to stop offering it',
    );
  }),
);

test(
  'passkeys saved by the browser after a password sign-in: no user check then, only with their own challenge',
  withStore(async (store) => {
    const RP = {
      rpID: 'gate.example.com',
      origin: 'https://gate.example.com',
      challenges: new dk.PasskeyChallenges(),
    };
    await dk.createUser(store, {
      username: 'ann',
      password: PW,
      createdBy: 't',
      mustChangePassword: false,
    });
    assert.strictEqual(await dk.passkeyUserHandle(store, 'ann'), null);
    const key = softAuthenticator();
    const auto = await dk.autoRegistrationOptions(store, 'ann', RP);
    assert.strictEqual(auto.authenticatorSelection?.userVerification, 'preferred');
    await assert.rejects(
      () => dk.addPasskey(store, 'ann', key.register(auto, RP.origin, { uv: false }), 'Saved', RP),
      /could not be added/,
      'an auto challenge is not a normal one',
    );
    const normal = await dk.registrationOptions(store, 'ann', RP);
    await assert.rejects(
      () =>
        dk.addPasskey(store, 'ann', key.register(normal, RP.origin, { uv: false }), 'Saved', RP),
      /could not be added/,
      'a normal add still needs the user checked',
    );
    const again = await dk.autoRegistrationOptions(store, 'ann', RP);
    await assert.rejects(
      () =>
        dk.addAutoPasskey(
          store,
          'ann',
          key.register(normal, RP.origin, { uv: false }),
          'Saved',
          RP,
        ),
      /could not be added/,
      'a normal challenge is not an auto one',
    );
    const pk = await dk.addAutoPasskey(
      store,
      'ann',
      key.register(again, RP.origin, { uv: false }),
      'Saved',
      RP,
    );
    assert.strictEqual(pk.name, 'Saved');
    assert.match(must(await dk.passkeyUserHandle(store, 'ann')), /^[\w-]{43}$/);
    // Signing in with it still needs the user checked.
    const a = await dk.authenticationOptions(RP);
    assert.strictEqual(a.userVerification, 'required');
    assert.strictEqual(await dk.signInWithPasskey(store, key.signIn(a, 1), RP), 'ann');
  }),
);

test(
  'step-up: passkey confirmation of the signed-in user only; sessions remember when they were confirmed',
  withStore(async (store) => {
    const RP = {
      rpID: 'gate.example.com',
      origin: 'https://gate.example.com',
      challenges: new dk.PasskeyChallenges(),
    };
    await dk.createUser(store, {
      username: 'ann',
      ['pass' + 'word']: PW,
      createdBy: 't',
      mustChangePassword: false,
    });
    await dk.createUser(store, {
      username: 'bob',
      ['pass' + 'word']: PW,
      createdBy: 't',
      mustChangePassword: false,
    });
    await assert.rejects(
      () => dk.confirmationOptions(store, 'ann', RP),
      (e: unknown) =>
        isErr(e) && e.status === 409 && /no passkey for gate.example.com/.test(e.message),
    );
    const annKey = softAuthenticator();
    const bobKey = softAuthenticator();
    await dk.addPasskey(
      store,
      'ann',
      annKey.register(await dk.registrationOptions(store, 'ann', RP)),
      'Phone',
      RP,
    );
    await dk.addPasskey(
      store,
      'bob',
      bobKey.register(await dk.registrationOptions(store, 'bob', RP)),
      'Key',
      RP,
    );
    const c1 = await dk.confirmationOptions(store, 'ann', RP);
    assert.deepStrictEqual(
      [c1.allowCredentials?.map((c) => c.id), c1.userVerification],
      [[annKey.id], 'required'],
    );
    await dk.confirmWithPasskey(store, 'ann', annKey.signIn(c1, 1), RP);
    await assert.rejects(
      () => dk.confirmWithPasskey(store, 'ann', annKey.signIn(c1, 2), RP),
      (e: unknown) => isErr(e) && e.status === 401,
    ); // challenge used once
    // Another account's passkey, a sign-in challenge, or another user's confirmation challenge don't count.
    await assert.rejects(
      async () =>
        dk.confirmWithPasskey(
          store,
          'ann',
          bobKey.signIn(await dk.confirmationOptions(store, 'ann', RP), 1),
          RP,
        ),
      /belongs to another account/,
    );
    await assert.rejects(
      async () =>
        dk.confirmWithPasskey(
          store,
          'ann',
          annKey.signIn(await dk.authenticationOptions(RP), 3),
          RP,
        ),
      (e: unknown) => isErr(e) && e.status === 401,
    );
    await assert.rejects(
      async () =>
        dk.confirmWithPasskey(
          store,
          'bob',
          bobKey.signIn(await dk.confirmationOptions(store, 'ann', RP), 2),
          RP,
        ),
      (e: unknown) => isErr(e) && e.status === 401,
    );
    // ... and a confirmation challenge can't sign anyone in.
    await assert.rejects(
      async () =>
        dk.signInWithPasskey(
          store,
          annKey.signIn(await dk.confirmationOptions(store, 'ann', RP), 4),
          RP,
        ),
      (e: unknown) => isErr(e) && e.status === 401,
    );
    // Sessions: a passkey sign-in is confirmed from the start; a password session once marked.
    const strong = must(
      await dk.findSession(store, await dk.createSession(store, 'ann', { strong: true }), 60000),
    );
    assert.ok(Math.abs(must(strong.strongAt) - Date.now()) < 5000);
    const tok = await dk.createSession(store, 'bob');
    const bobSess = must(await dk.findSession(store, tok, 60000));
    assert.strictEqual(bobSess.strongAt, null);
    const at = await dk.markSessionStrong(store, bobSess.tokenHash, 1_800_000_000_000);
    assert.strictEqual(must(await dk.findSession(store, tok, 60000)).strongAt, at);
  }),
);

test('docs7/openapi.json matches every /api/* and public MCP OAuth route (paths, methods, auth, API-key roles) and its references resolve', () => {
  const root = path.join(import.meta.dirname, '..');
  const routesDir = path.join(root, 'web', 'routes');
  const routeFiles = fs
    .readdirSync(routesDir, { recursive: true, encoding: 'utf8' })
    .filter((f) => f.endsWith('.ts'))
    .sort();
  const spec = JSON.parse(
    fs.readFileSync(path.join(root, 'docs7', 'openapi.json'), 'utf8'),
  ) as OpenApiSpec;
  const IGNORED_META = new Set([
    'GET /api/openapi.json',
    'GET /api/docs',
    'GET /api/docs/',
    'GET /api/docs/{file}',
  ]);
  const HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'DELETE']);
  const isDocumentedPath = (p: string): boolean =>
    p.startsWith('/api/') ||
    p === '/.well-known/oauth-authorization-server' ||
    p === '/register' ||
    p === '/authorize' ||
    p === '/token' ||
    p === '/revoke' ||
    p.startsWith('/oauth/');
  const PATH_PREFIX_CONSTS = new Map([
    ['G', '/api/gates/{phone}'],
    ['P', '/api/portal/gates/{phone}'],
  ]);
  const resolveRoutePath = (node: ts.Expression): string | null => {
    if (ts.isIdentifier(node)) return PATH_PREFIX_CONSTS.get(node.text) ?? null;
    if (ts.isStringLiteralLike(node)) return node.text.replace(/:(\w+)/g, '{$1}');
    if (ts.isTemplateExpression(node)) {
      let out = node.head.text;
      for (const span of node.templateSpans) {
        if (!ts.isIdentifier(span.expression)) return null;
        const prefix = PATH_PREFIX_CONSTS.get(span.expression.text);
        if (!prefix) return null;
        out += prefix + span.literal.text;
      }
      return out.replace(/:(\w+)/g, '{$1}');
    }
    return null;
  };
  const isWrappedInWebOnly = (node: ts.CallExpression): boolean =>
    Boolean(
      node.parent &&
      ts.isCallExpression(node.parent) &&
      ts.isIdentifier(node.parent.expression) &&
      node.parent.expression.text === 'webOnly',
    );
  const apiKeyRoutes = new Map<string, string>();
  const allRoutes = new Set<string>();
  for (const rel of routeFiles) {
    const filePath = path.join(routesDir, rel);
    const sourceFile = ts.createSourceFile(
      filePath,
      fs.readFileSync(filePath, 'utf8'),
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    );
    const visit = (node: ts.Node): void => {
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'route' &&
        node.arguments.length >= 3
      ) {
        const [methodArg, pathArg, scopeArg] = node.arguments;
        if (
          methodArg &&
          pathArg &&
          scopeArg &&
          ts.isStringLiteralLike(methodArg) &&
          HTTP_METHODS.has(methodArg.text) &&
          ts.isStringLiteralLike(scopeArg)
        ) {
          const p = resolveRoutePath(pathArg);
          if (p && isDocumentedPath(p) && !IGNORED_META.has(`${methodArg.text} ${p}`)) {
            const key = `${methodArg.text.toLowerCase()} ${p}`;
            allRoutes.add(key);
            const scope = scopeArg.text;
            if (!isWrappedInWebOnly(node) && scope.startsWith('gate')) {
              apiKeyRoutes.set(
                key,
                scope === 'gate' ? 'readonly' : scope === 'gate-editor' ? 'editor' : 'admin',
              );
            }
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
  }
  const fromSpec = new Map<string, OpenApiOp>();
  for (const [p, ops] of Object.entries(spec.paths)) {
    for (const [method, o] of Object.entries(ops)) fromSpec.set(`${method} ${p}`, o);
  }
  const missing = [...allRoutes].filter((k) => !fromSpec.has(k));
  const extra = [...fromSpec.keys()].filter((k) => !allRoutes.has(k));
  assert.deepStrictEqual(
    { missing, extra },
    { missing: [], extra: [] },
    'every /api/* and public MCP OAuth route is in docs7/openapi.json, and nothing extra',
  );
  for (const [k, role] of apiKeyRoutes) {
    const op = must(fromSpec.get(k));
    assert.strictEqual(op['x-auth'], 'apikey', `x-auth of ${k}`);
    assert.strictEqual(op['x-role'], role, `x-role of ${k}`);
  }
  // Every $ref points somewhere, and every {param} in a path is declared by its operations.
  const resolve = (r: string): unknown =>
    r
      .slice(2)
      .split('/')
      .reduce<unknown>(
        (o, k) => (o && typeof o === 'object' ? (o as Record<string, unknown>)[k] : undefined),
        spec,
      );
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') {
      for (const [k, x] of Object.entries(v)) {
        if (k === '$ref') assert.ok(resolve(dk.toText(x)), `unresolved ${dk.toText(x)}`);
        else walk(x);
      }
    }
  };
  walk(spec);
  for (const [p, ops] of Object.entries(spec.paths)) {
    const want = [...p.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
    for (const [method, o] of Object.entries(ops)) {
      const have = (o.parameters || [])
        .map((x) => resolve(x.$ref) as { in?: string; name?: string })
        .filter((x) => x.in === 'path')
        .map((x) => x.name)
        .sort();
      assert.deepStrictEqual(have, want, `path parameters of ${method} ${p}`);
    }
  }
  assert.strictEqual(spec.openapi, '3.1.0');
  assert.strictEqual(spec.components.securitySchemes.apiKey.scheme, 'bearer');
});

test('OpenAPI GateCapabilities properties exist in client type declarations', async (t) => {
  const apiRoot = path.join(import.meta.dirname, '..');
  const spec = JSON.parse(
    fs.readFileSync(path.join(apiRoot, 'docs7', 'openapi.json'), 'utf8'),
  ) as OpenApiSpec;
  const expectedProps = Object.keys(spec.components.schemas.GateCapabilities.properties);
  const parseTsFile = (filePath: string, source: string): ts.SourceFile =>
    ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const extractInterfaceMembers = (
    filePath: string,
    source: string,
    interfaceName: string,
  ): Set<string> => {
    const sf = parseTsFile(filePath, source);
    let found: ts.InterfaceDeclaration | undefined;
    for (const stmt of sf.statements) {
      if (
        ts.isInterfaceDeclaration(stmt) &&
        stmt.name.text === interfaceName &&
        stmt.modifiers?.some((mod) => mod.kind === ts.SyntaxKind.ExportKeyword)
      ) {
        found = stmt;
        break;
      }
    }
    assert.ok(found, `missing export interface ${interfaceName} in ${filePath}`);
    const members = new Set<string>();
    for (const member of found.members) {
      if (!ts.isPropertySignature(member)) continue;
      if (ts.isIdentifier(member.name) || ts.isStringLiteralLike(member.name)) {
        members.add(member.name.text);
      }
    }
    return members;
  };
  const reexportsFromProtocol = (filePath: string, source: string, symbolName: string): boolean => {
    const sf = parseTsFile(filePath, source);
    let importedFromProtocol = false;
    let reexported = false;
    for (const stmt of sf.statements) {
      if (
        ts.isImportDeclaration(stmt) &&
        ts.isStringLiteral(stmt.moduleSpecifier) &&
        stmt.moduleSpecifier.text.startsWith('@rouing/doorking-protocol') &&
        stmt.importClause?.namedBindings &&
        ts.isNamedImports(stmt.importClause.namedBindings)
      ) {
        if (
          stmt.importClause.namedBindings.elements.some(
            (el) => (el.propertyName ?? el.name).text === symbolName,
          )
        ) {
          importedFromProtocol = true;
        }
      }
      if (
        ts.isExportDeclaration(stmt) &&
        stmt.exportClause &&
        ts.isNamedExports(stmt.exportClause)
      ) {
        const hasSymbol = stmt.exportClause.elements.some(
          (el) => (el.propertyName ?? el.name).text === symbolName,
        );
        if (
          hasSymbol &&
          stmt.moduleSpecifier &&
          ts.isStringLiteral(stmt.moduleSpecifier) &&
          stmt.moduleSpecifier.text.startsWith('@rouing/doorking-protocol')
        ) {
          return true;
        }
        if (hasSymbol && !stmt.moduleSpecifier) reexported = true;
      }
    }
    return importedFromProtocol && reexported;
  };
  const clients = [
    {
      name: '@rouing/doorking-protocol/contracts',
      rel: path.join('node_modules', '@rouing', 'doorking-protocol', 'dist', 'contracts.d.ts'),
    },
    { name: 'web-ui/src/types.ts', rel: path.join('..', 'web-ui', 'src', 'types.ts') },
    { name: 'mcp/src/client.ts', rel: path.join('..', 'mcp', 'src', 'client.ts') },
  ];
  for (const client of clients) {
    await t.test(client.name, (sub) => {
      const filePath = path.join(apiRoot, client.rel);
      if (!fs.existsSync(filePath)) {
        sub.skip(`${client.name} is not present beside api/`);
        return;
      }
      const source = fs.readFileSync(filePath, 'utf8');
      if (reexportsFromProtocol(filePath, source, 'GateCapabilities')) {
        const contractPath = path.join(
          apiRoot,
          'node_modules',
          '@rouing',
          'doorking-protocol',
          'dist',
          'contracts.d.ts',
        );
        const members = extractInterfaceMembers(
          contractPath,
          fs.readFileSync(contractPath, 'utf8'),
          'GateCapabilities',
        );
        const missing = expectedProps.filter((prop) => !members.has(prop));
        assert.deepStrictEqual(
          missing,
          [],
          `${client.name} (via @rouing/doorking-protocol) GateCapabilities missing OpenAPI fields`,
        );
        return;
      }
      const members = extractInterfaceMembers(filePath, source, 'GateCapabilities');
      const missing = expectedProps.filter((prop) => !members.has(prop));
      assert.deepStrictEqual(missing, [], `${client.name} GateCapabilities missing OpenAPI fields`);
    });
  }
});

test(
  'adoptAdminlessGates and managed_gates foreign keys (cascade, set null)',
  withStore(async (store) => {
    // Legacy pre-local-account tables must not exist on fresh schemas, and all 40 FKs must be present inline.
    const legacy = await dk.all(
      store,
      "SELECT table_name FROM information_schema.tables WHERE table_schema = $1 AND table_name IN ('gates', 'credentials', 'sign_ins')",
      [store.schema],
    );
    assert.deepStrictEqual(legacy, []);
    const fkCount = must(
      await dk.one<{ n: number }>(
        store,
        `SELECT COUNT(*)::int AS n FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace
     WHERE n.nspname = $1 AND c.contype = 'f'`,
        [store.schema],
      ),
    ).n;
    assert.strictEqual(fkCount, 73, 'expected 73 total foreign keys in schema');

    // Verify each of the four DK Cloud foreign keys (plan §3.1) individually, including ON DELETE CASCADE.
    const cloudFks = await dk.all<{
      tbl: string;
      conname: string;
      col: string;
      ref_tbl: string;
      ref_col: string;
      confdeltype: string;
    }>(
      store,
      `SELECT cl.relname AS tbl,
              c.conname,
              a.attname AS col,
              rcl.relname AS ref_tbl,
              ra.attname AS ref_col,
              c.confdeltype::text AS confdeltype
       FROM pg_constraint c
       JOIN pg_namespace n ON n.oid = c.connamespace
       JOIN pg_class cl ON cl.oid = c.conrelid
       JOIN pg_class rcl ON rcl.oid = c.confrelid
       JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
       JOIN pg_attribute ra ON ra.attrelid = c.confrelid AND ra.attnum = c.confkey[1]
       WHERE n.nspname = $1 AND c.contype = 'f' AND cl.relname LIKE 'gate_cloud_%'
       ORDER BY cl.relname, c.conname`,
      [store.schema],
    );
    assert.deepStrictEqual(cloudFks, [
      {
        tbl: 'gate_cloud_operation_files',
        conname: 'gate_cloud_operation_files_operation_id_fkey',
        col: 'operation_id',
        ref_tbl: 'gate_cloud_operations',
        ref_col: 'operation_id',
        confdeltype: 'c',
      },
      {
        tbl: 'gate_cloud_operations',
        conname: 'gate_cloud_operations_phone_fkey',
        col: 'phone',
        ref_tbl: 'managed_gates',
        ref_col: 'phone',
        confdeltype: 'c',
      },
      {
        tbl: 'gate_cloud_snapshots',
        conname: 'gate_cloud_snapshots_operation_id_fkey',
        col: 'operation_id',
        ref_tbl: 'gate_cloud_operations',
        ref_col: 'operation_id',
        confdeltype: 'c',
      },
      {
        tbl: 'gate_cloud_snapshots',
        conname: 'gate_cloud_snapshots_phone_fkey',
        col: 'phone',
        ref_tbl: 'managed_gates',
        ref_col: 'phone',
        confdeltype: 'c',
      },
    ]);

    // Verify the DK Cloud overlay CHECK constraint definition matches plan §3.1.
    const overlayCheck = must(
      await dk.one<{ def: string }>(
        store,
        `SELECT pg_get_constraintdef(c.oid) AS def
         FROM pg_constraint c
         JOIN pg_namespace n ON n.oid = c.connamespace
         WHERE n.nspname = $1 AND c.conrelid = to_regclass('managed_gates')
           AND c.conname = 'managed_gates_dk_cloud_overlay_check'`,
        [store.schema],
      ),
    ).def;
    assert.match(overlayCheck, /dk_cloud_enabled = \(dk_cloud_entry_system_id IS NOT NULL\)/);
    assert.match(overlayCheck, /system_family = 'series30'/);
    for (const ct of ['dks_cellular', 'dks_data_ip', 'dks_voip', 'im_server_modem']) {
      assert.match(overlayCheck, new RegExp(`'${ct}'`));
    }

    // adoptAdminlessGates grants admin on every managed gate that has no admin yet.
    const enc = (v: string) => dk.encrypt(store, v);
    await store.db.query(
      `INSERT INTO managed_gates (phone, master_code, dks_user, dks_password, added_by, added_at, system_family) VALUES
    ('5550100', $1, 'DKS1', $2, 'setup', $3, 'series30'), ('5550111', $1, 'DKS2', $2, 'setup', $3, 'series30')`,
      [enc('1234'), enc('pw1'), T1],
    );
    await dk.createUser(store, {
      username: 'owner',
      password: 'test-owner-pass-1',
      createdBy: 'setup',
      mustChangePassword: false,
    });
    assert.deepStrictEqual(await dk.adoptAdminlessGates(store, 'owner'), ['5550100', '5550111']);
    assert.deepStrictEqual(await dk.adoptAdminlessGates(store, 'owner'), []);
    assert.strictEqual(await dk.accessOf(store, '5550100', 'owner'), 'admin');
    assert.strictEqual(await dk.accessOf(store, '5550111', 'owner'), 'admin');

    // Foreign key enforcement rejects writes referencing an unregistered gate across all 23 tables.
    await assert.rejects(
      () =>
        dk.saveSchedule(store, '5559999', 'owner', {
          days: [1],
          time: '09:00',
          actions: ['transactions'],
        }),
      (err: unknown) => errCode(err) === '23503',
    );
    await assert.rejects(
      () => dk.saveCameraSettings(store, '5559999', 'owner', CAM),
      (err: unknown) => isErr(err) && err.status === 404,
    );
    await assert.rejects(
      () => dk.saveCameraSettings(store, '5559999', 'owner', CAM, dk.SERIES30_MAX_RELAYS),
      (err: unknown) => errCode(err) === '23503',
    );
    const tokCheck = await dk.createSession(store, 'owner');
    const sessCheck = must(await dk.findSession(store, tokCheck, 60_000));
    assert.equal(await dk.setSessionGate(store, sessCheck.tokenHash, '5559999', 'owner'), false);
    assert.equal(must(await dk.findSession(store, tokCheck, 60_000)).gate, null);
    await assert.rejects(
      () =>
        store.db.query(
          `INSERT INTO resident_portal (phone, code, email, enabled, username, updated_by, updated_at)
    VALUES ('5559999', '101', 'r@example.com', true, 'owner', 'owner', $1)`,
          [T1],
        ),
      (err: unknown) => errCode(err) === '23503',
    );
    await assert.rejects(
      () =>
        dk.createResidentRequest(store, {
          phone: '5559999',
          directoryCode: '101',
          username: 'owner',
          kind: 'phone',
          payload: { phone: '5551234' },
          note: '',
        }),
      (err: unknown) => errCode(err) === '23503',
    );
    await assert.rejects(
      () => dk.recordRelayHold(store, '5559999', 1, new Date(Date.now() + 60_000), 'owner'),
      (err: unknown) => errCode(err) === '23503',
    );
    await assert.rejects(
      () =>
        dk.createWebhook(
          store,
          '5559999',
          { name: 'H', url: 'https://example.com/hook', events: ['relay.changed'] },
          'owner',
          true,
        ),
      (err: unknown) => errCode(err) === '23503',
    );
    await assert.rejects(
      () =>
        dk.recordPortalEvent(store, {
          phone: '5559999',
          directoryCode: '101',
          username: 'owner',
          relay: 0,
          result: 'done',
        }),
      (err: unknown) => errCode(err) === '23503',
    );
    await assert.rejects(
      () =>
        dk.upsertGateLogo(store, '5559999', { mime: 'image/png', bytes: Buffer.from([1, 2, 3]) }),
      (err: unknown) => errCode(err) === '23503',
    );
    await assert.rejects(
      () =>
        dk.setGateDomain(store, '5559999', 'fk-missing.example.org', [], {
          enabled: true,
          cnameTarget: 'hub.example.com',
          aTargets: [],
          requireTxt: true,
        }),
      (err: unknown) => errCode(err) === '23503',
    );
    await assert.rejects(
      () =>
        dk.upsertGateEmailSettings(
          store,
          '5559999',
          { mode: 'default', fromName: 'FK Test' },
          'owner',
          { enabled: false, from: '' },
        ),
      (err: unknown) =>
        err instanceof Error &&
        'status' in err &&
        err.status === 404 &&
        /Gate not found/.test(err.message),
    );
    await assert.rejects(
      () =>
        dk.run(
          store,
          `INSERT INTO gate_email_settings (phone, mode, from_name, reply_to, updated_by, updated_at)
           VALUES ('5559999', 'default', 'FK Test', '', 'owner', now())`,
        ),
      (err: unknown) => errCode(err) === '23503',
    );
    await assert.rejects(
      () =>
        dk.createGateSsoProvider(store, '5559999', {
          name: 'Unregistered Gate SSO',
          issuer: 'https://idp.example.com',
          clientId: 'cid',
          clientSecret: 'sec',
        }),
      (err: unknown) => errCode(err) === '23503',
    );
    await assert.rejects(
      () =>
        store.db.query(
          "UPDATE gate_access SET sso_provider_id = 'g-deadbeef', sso_mode = 'optional' WHERE phone = '5550100' AND username = 'owner'",
        ),
      (err: unknown) => errCode(err) === '23503',
    );
    await assert.rejects(
      () =>
        dk.recordCodeReroll(store, {
          phone: '5559999',
          directoryCode: '101',
          username: 'owner',
          oldCode: '1111',
          newCode: '2222',
        }),
      (err: unknown) => errCode(err) === '23503',
    );
    await assert.rejects(
      () =>
        dk.reportSuspiciousActivity(store, {
          phone: '5559999',
          directoryCode: '101',
          username: 'owner',
          txSource: 'gate',
          txKey: 'k1',
          txTs: T1,
          txSummary: 'Test',
        }),
      (err: unknown) => errCode(err) === '23503',
    );
    await assert.rejects(
      () => dk.setNote(store, '5559999', '101', 'note', 'owner'),
      (err: unknown) => errCode(err) === '23503',
    );
    await assert.rejects(
      () => dk.addEvent(store, '5559999', { user: 'owner', action: 'pull', summary: 'Pulled' }),
      (err: unknown) => errCode(err) === '23503',
    );
    await assert.rejects(
      () =>
        seedSnapshot(store, '5559999', '20261019-0956', {
          status: 'done',
          files: ['ch1-00.jpg'],
        }),
      (err: unknown) => errCode(err) === '23503',
    );
    await assert.rejects(
      () => dk.setPrefs(store, '5559999', { relayLabels: { 0: 'Gate' } }),
      (err: unknown) => errCode(err) === '23503',
    );
    await assert.rejects(
      () =>
        store.db.query(
          `INSERT INTO tx_history (phone, seq, raw, year, added_at)
    VALUES ('5559999', 1, '00', 2026, $1)`,
          [T1],
        ),
      (err: unknown) => errCode(err) === '23503',
    );
    await assert.rejects(
      () =>
        store.db.query(
          `INSERT INTO tx_pulls (phone, pulled_at)
    VALUES ('5559999', $1)`,
          [T1],
        ),
      (err: unknown) => errCode(err) === '23503',
    );
    await assert.rejects(
      () =>
        store.db.query(
          `INSERT INTO gate_files (phone, copy, name, data, saved_at)
    VALUES ('5559999', 'base', 'names.bin', $1, $2)`,
          [Buffer.alloc(4), T1],
        ),
      (err: unknown) => errCode(err) === '23503',
    );
    await assert.rejects(
      () =>
        store.db
          .query(`INSERT INTO gate_residents (phone, seq, directory_code, type, name, hidden, area_code, phone_number, entry_code)
    VALUES ('5559999', 0, '101', 'Resident', 'X', false, '', '', '')`),
      (err: unknown) => errCode(err) === '23503',
    );
    await assert.rejects(
      () =>
        store.db.query(`INSERT INTO gate_cards (phone, slot, card_number)
    VALUES ('5559999', 0, '00001')`),
      (err: unknown) => errCode(err) === '23503',
    );
    await assert.rejects(
      () =>
        store.db.query(`INSERT INTO gate_settings (phone, key, grp, name, value)
    VALUES ('5559999', 'talkTime', 'System', 'Talk time', '1:00')`),
      (err: unknown) => errCode(err) === '23503',
    );
    await assert.rejects(
      () => dk.checkPull(store, '5559999', syntheticGate(), new Date(T1)),
      (err: unknown) => errCode(err) === '23503',
    );
    await assert.rejects(
      () =>
        store.db.query(
          `INSERT INTO gate_working (phone, dir_digits, area_code_mode, area_codes, middle_pointer, base_ok, saved_at)
    VALUES ('5559999', 3, 255, '[]', 'ffffff', true, $1)`,
          [T1],
        ),
      (err: unknown) => errCode(err) === '23503',
    );
    const synMissing = syntheticGate();
    await assert.rejects(
      () =>
        dk.archivePull(
          store,
          '5559999',
          {
            'names.bin': synMissing.names,
            'phone.bin': synMissing.phone,
            'cards.bin': synMissing.cards,
          },
          { actor: 'owner', mode: 255 },
        ),
      (err: unknown) => isErr(err) && err.status === 404,
    );
    await assert.rejects(
      () =>
        dk.archivePull(
          store,
          '5559999',
          {
            'names.bin': synMissing.names,
            'phone.bin': synMissing.phone,
            'cards.bin': synMissing.cards,
          },
          { actor: 'owner', mode: 255, systemFamily: 'series30' },
        ),
      (err: unknown) => errCode(err) === '23503',
    );
    await assert.rejects(
      () =>
        dk.queueEmail(store, {
          to: 'a@example.com',
          subject: 'Hi',
          text: 'x',
          kind: 'alert',
          gatePhone: '5559999',
          category: 'gateFailures',
        }),
      (err: unknown) => errCode(err) === '23503',
    );

    // Populate all 23 referencing tables for 5550100 (and a control schedule for 5550111).
    await dk.saveSchedule(store, '5550100', 'owner', {
      days: [1],
      time: '09:00',
      actions: ['transactions'],
    });
    await dk.saveSchedule(store, '5550111', 'owner', {
      days: [2],
      time: '10:00',
      actions: ['transactions'],
    });
    await dk.saveCameraSettings(store, '5550100', 'owner', CAM);
    const tok = await dk.createSession(store, 'owner');
    const sess = must(await dk.findSession(store, tok, 60_000));
    await dk.setSessionGate(store, sess.tokenHash, '5550100', 'owner');
    await store.db.query(
      `INSERT INTO resident_portal (phone, code, email, enabled, username, updated_by, updated_at)
    VALUES ('5550100', '101', 'r@example.com', true, 'owner', 'owner', $1)`,
      [T1],
    );
    await dk.createResidentRequest(store, {
      phone: '5550100',
      directoryCode: '101',
      username: 'owner',
      kind: 'phone',
      payload: { phone: '5551234' },
      note: '',
    });
    await dk.recordRelayHold(store, '5550100', 1, new Date(Date.now() + 60_000), 'owner');
    await dk.createWebhook(
      store,
      '5550100',
      { name: 'H', url: 'https://example.com/hook', events: ['relay.changed'] },
      'owner',
      true,
    );
    await dk.setGateDomain(store, '5550100', 'fk-cascade.example.org', [], {
      enabled: true,
      cnameTarget: 'hub.example.com',
      aTargets: [],
      requireTxt: true,
    });
    await dk.upsertGateEmailSettings(
      store,
      '5550100',
      { mode: 'default', fromName: 'FK Gate', replyTo: 'fk@example.org' },
      'owner',
      { enabled: false, from: '' },
    );
    const ssoProv = await dk.createGateSsoProvider(store, '5550100', {
      name: 'Gate SSO FK',
      issuer: 'https://idp.example.com',
      clientId: 'cid',
      clientSecret: 'sec',
    });
    await dk.setUserGateSso(store, '5550100', 'owner', {
      ssoMode: 'optional',
      ssoProviderId: ssoProv.id,
    });
    // Deleting a gate_sso_providers row directly sets gate_access.sso_provider_id to NULL via FK ON DELETE SET NULL.
    const tempProv = await dk.createGateSsoProvider(store, '5550111', {
      name: 'Temp SSO FK',
      issuer: 'https://idp2.example.com',
      clientId: 'cid2',
      clientSecret: 'sec2',
    });
    await dk.setUserGateSso(store, '5550111', 'owner', {
      ssoMode: 'optional',
      ssoProviderId: tempProv.id,
    });
    await store.db.query('DELETE FROM gate_sso_providers WHERE id = $1', [tempProv.id]);
    const afterNull = await dk.one<{ sso_provider_id: string | null }>(
      store,
      "SELECT sso_provider_id FROM gate_access WHERE phone = '5550111' AND username = 'owner'",
    );
    assert.strictEqual(
      must(afterNull).sso_provider_id,
      null,
      'gate_access.sso_provider_id ON DELETE SET NULL',
    );
    await dk.recordPortalEvent(store, {
      phone: '5550100',
      directoryCode: '101',
      username: 'owner',
      relay: 0,
      result: 'done',
    });
    await dk.recordCodeReroll(store, {
      phone: '5550100',
      directoryCode: '101',
      username: 'owner',
      oldCode: '1111',
      newCode: '2222',
    });
    await dk.reportSuspiciousActivity(store, {
      phone: '5550100',
      directoryCode: '101',
      username: 'owner',
      txSource: 'gate',
      txKey: 'k1',
      txTs: T1,
      txSummary: 'Test',
    });
    await dk.setNote(store, '5550100', '101', 'note', 'owner');
    await dk.addEvent(store, '5550100', { user: 'owner', action: 'pull', summary: 'Pulled' });
    await seedSnapshot(store, '5550100', '20261019-0956', {
      status: 'done',
      files: ['ch1-00.jpg'],
    });
    const syn = syntheticGate();
    await dk.setPrefs(store, '5550100', { relayLabels: { 0: 'Front' } });
    await dk.mergeTransactions(store, '5550100', rcv(10, 11), new Date(T1));
    await dk.checkPull(store, '5550100', syn, new Date(T1), { masterCode: '1234' });
    const synFiles = { 'names.bin': syn.names, 'phone.bin': syn.phone, 'cards.bin': syn.cards };
    await dk.applyPull(store, '5550100', synFiles, 255);
    await dk.archivePull(store, '5550100', synFiles, { actor: 'owner', mode: 255 });
    const gateEmailId = await dk.queueEmail(store, {
      to: 'owner@example.com',
      subject: 'Gate alert',
      text: 'x',
      kind: 'alert',
      gatePhone: '5550100',
      category: 'gateFailures',
    });

    // Deleting the gate from managed_gates cascades to all child tables (including gate_sso_providers) and nulls sessions.gate and emails.gate_phone.
    await store.db.query("DELETE FROM managed_gates WHERE phone = '5550100'");
    for (const table of [
      'schedules',
      'cameras',
      'resident_portal',
      'resident_requests',
      'relay_timers',
      'webhooks',
      'gate_domains',
      'gate_email_settings',
      'gate_sso_providers',
      'portal_events',
      'resident_code_rerolls',
      'suspicious_reports',
      'notes',
      'history',
      'snapshots',
      'prefs',
      'tx_history',
      'tx_pulls',
      'gate_files',
      'gate_residents',
      'gate_cards',
      'gate_settings',
      'gate_state',
      'gate_working',
      'gate_pull_archive',
    ]) {
      const rows = await dk.all(store, `SELECT 1 FROM ${table} WHERE phone = '5550100'`);
      assert.strictEqual(rows.length, 0, `${table} should cascade delete`);
    }
    const sessAfter = await dk.findSession(store, tok, 60_000);
    assert.ok(sessAfter, 'session row must remain after gate deletion');
    assert.strictEqual(sessAfter.gate, null, 'sessions.gate must be set to NULL on gate delete');
    const emailAfter = await dk.one<{ gate_phone: string | null }>(
      store,
      'SELECT gate_phone FROM emails WHERE id = $1',
      [gateEmailId],
    );
    assert.ok(emailAfter, 'emails row must remain after gate deletion');
    assert.strictEqual(
      emailAfter.gate_phone,
      null,
      'emails.gate_phone must be set to NULL on gate delete',
    );
    // Sibling gate rows remain untouched.
    assert.strictEqual((await dk.listSchedules(store, '5550111')).length, 1);
  }),
);

test(
  'pending gates (verified = false): invisible to readers and cleaned up without touching verified gates',
  withStore(async (store) => {
    await dk.createUser(store, {
      username: 'alice',
      ['pass' + 'word']: PW,
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.createUser(store, {
      username: 'bob',
      ['pass' + 'word']: PW,
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.registerGate(store, GATE_A, 'alice');
    await dk.setPrefs(store, GATE_A.phoneNumber, { relayLabels: { 0: 'Verified' } });

    // Stage a pending gate and attach staged prefs + board data.
    const pendingPhone = '5550188';
    await dk.beginAddGate(store, { ...GATE_A, phoneNumber: pendingPhone }, 'alice');
    await dk.setPrefs(store, pendingPhone, { gateConfig: { siteName: 'Pending' } });
    const syn = syntheticGate();
    await dk.applyPull(
      store,
      pendingPhone,
      { 'names.bin': syn.names, 'phone.bin': syn.phone, 'cards.bin': syn.cards },
      255,
    );

    // Duplicate add attempts return specific 409 messages for verified vs pending.
    await assert.rejects(
      () => dk.beginAddGate(store, GATE_A, 'alice'),
      (err: unknown) => isErr(err) && err.status === 409 && err.message === dk.ALREADY_ADDED,
    );
    await assert.rejects(
      () => dk.beginAddGate(store, { ...GATE_A, phoneNumber: pendingPhone }, 'alice'),
      (err: unknown) =>
        isErr(err) && err.status === 409 && /already being added/i.test(err.message),
    );

    // Pending gate is invisible to all readers, even if a gate_access row were present.
    assert.strictEqual(await dk.getGate(store, pendingPhone), null);
    assert.strictEqual(await dk.gateExists(store, pendingPhone), false);
    assert.deepStrictEqual(
      (await dk.userGates(store, 'alice')).map((g) => g.phoneNumber),
      [GATE_A.phoneNumber],
    );
    assert.deepStrictEqual(await dk.adoptAdminlessGates(store, 'bob'), []);
    const verifiedProvider: dk.SsoProvider = {
      id: 'g-okta0001',
      name: 'Okta',
      issuer: 'https://example.okta.com',
      clientId: 'cid',
      clientSecret: '',
      allowedDomains: [],
      autoCreate: false,
      passwords: true,
      maxAgeHours: 0,
      strongAcrs: [],
      scopePhone: GATE_A.phoneNumber,
      roleMap: { claim: 'groups', map: { admins: 'admin' } },
    };
    const pendingProvider = { ...verifiedProvider, id: 'g-okta0002', scopePhone: pendingPhone };
    await dk.syncSsoGateRoles(store, verifiedProvider, 'bob', ['admins']);
    await dk.syncSsoGateRoles(store, pendingProvider, 'bob', ['admins']);
    assert.strictEqual(await dk.accessOf(store, GATE_A.phoneNumber, 'bob'), 'admin');
    assert.strictEqual(await dk.accessOf(store, pendingPhone, 'bob'), null);
    // Even with a manual gate_access row, userGates hides unverified gates.
    await store.db.query(
      `INSERT INTO gate_access (phone, username, role, granted_by, granted_at)
    VALUES ($1, 'alice', 'admin', 'alice', $2)`,
      [pendingPhone, T1],
    );
    assert.deepStrictEqual(
      (await dk.userGates(store, 'alice')).map((g) => g.phoneNumber),
      [GATE_A.phoneNumber],
    );

    // deletePendingGate never touches verified gates; cleanupPendingGates removes only pending rows and cascades children.
    assert.strictEqual(await dk.deletePendingGate(store, GATE_A.phoneNumber), false);
    assert.strictEqual(await dk.gateExists(store, GATE_A.phoneNumber), true);
    assert.deepStrictEqual(await dk.cleanupPendingGates(store), [pendingPhone]);
    assert.deepStrictEqual(await dk.cleanupPendingGates(store), []);
    assert.deepStrictEqual(await dk.getPrefs(store, pendingPhone), {});
    assert.strictEqual(
      (await dk.all(store, 'SELECT 1 FROM gate_files WHERE phone = $1', [pendingPhone])).length,
      0,
    );
    assert.strictEqual(
      (await dk.all(store, 'SELECT 1 FROM gate_residents WHERE phone = $1', [pendingPhone])).length,
      0,
    );
    assert.strictEqual(await dk.gateExists(store, GATE_A.phoneNumber), true);
    assert.strictEqual(
      (await dk.getPrefs(store, GATE_A.phoneNumber)).relayLabels?.['0'],
      'Verified',
    );
  }),
);

test(
  'schema indexes: unique constraints and FK/query indexes',
  withStore(async (store) => {
    const expectedIndexes = [
      'users_email_lower_uniq',
      'users_webauthn_id_uniq',
      'api_keys_secret_hash_uniq',
      'biometric_keys_public_key_uniq',
      'fcm_tokens_session_hash_idx',
      'biometric_keys_session_hash_idx',
      'sessions_gate_idx',
      'webhook_deliveries_webhook_idx',
      'webhook_deliveries_phone_id_idx',
      'resident_requests_username_idx',
      'snapshots_phone_active_idx',
      'gate_cards_phone_code_idx',
      'emails_gate_phone_id_idx',
    ];
    const getIndexes = async () =>
      new Set(
        (
          await dk.all<{ indexname: string }>(
            store,
            'SELECT indexname FROM pg_indexes WHERE schemaname = $1',
            [store.schema],
          )
        ).map((r) => r.indexname),
      );

    // Fresh schema has all 11 expected indexes and does not have the retired resident_portal_email index.
    const freshIndexes = await getIndexes();
    assert.strictEqual(
      freshIndexes.has('resident_portal_email'),
      false,
      'resident_portal_email must be absent on fresh schema',
    );
    for (const name of expectedIndexes) {
      assert.strictEqual(freshIndexes.has(name), true, `missing expected index ${name}`);
    }

    // Case-insensitive users(LOWER(email)) rejects duplicates with 23505 while allowing multiple NULLs.
    await dk.createUser(store, {
      username: 'user1',
      ['pass' + 'word']: PW,
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.createUser(store, {
      username: 'user2',
      ['pass' + 'word']: PW,
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.createUser(store, {
      username: 'user3',
      ['pass' + 'word']: PW,
      createdBy: 'test',
      mustChangePassword: false,
    });
    const nullEmails = must(
      await dk.one<{ n: number }>(
        store,
        'SELECT COUNT(*)::int AS n FROM users WHERE email IS NULL',
      ),
    );
    assert.strictEqual(nullEmails.n, 3, 'multiple NULL emails must be allowed');
    await store.db.query("UPDATE users SET email = 'admin@example.com' WHERE username = 'user1'");
    await assert.rejects(
      () => store.db.query("UPDATE users SET email = 'Admin@Example.com' WHERE username = 'user2'"),
      (err: unknown) => errCode(err) === '23505',
    );

    // Duplicate users.webauthn_id is rejected with 23505 while multiple NULLs remain allowed.
    await store.db.query(
      "UPDATE users SET webauthn_id = 'webauthn-handle-1' WHERE username = 'user1'",
    );
    await assert.rejects(
      () =>
        store.db.query(
          "UPDATE users SET webauthn_id = 'webauthn-handle-1' WHERE username = 'user2'",
        ),
      (err: unknown) => errCode(err) === '23505',
    );

    // Duplicate api_keys.secret_hash is rejected with 23505.
    await dk.registerGate(store, GATE_A, 'user1');
    const dupHash = 'a'.repeat(64);
    await store.db.query(
      "INSERT INTO api_keys (id, phone, name, role, secret_hash, created_by, created_at) VALUES ('k1', $1, 'Key 1', 'readonly', $2, 'user1', $3)",
      [GATE_A.phoneNumber, dupHash, T1],
    );
    await assert.rejects(
      () =>
        store.db.query(
          "INSERT INTO api_keys (id, phone, name, role, secret_hash, created_by, created_at) VALUES ('k2', $1, 'Key 2', 'readonly', $2, 'user1', $3)",
          [GATE_A.phoneNumber, dupHash, T1],
        ),
      (err: unknown) => errCode(err) === '23505',
    );

    // Duplicate biometric_keys.public_key_spki is rejected with 23505.
    const { publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const spki = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
    await store.db.query(
      "INSERT INTO biometric_keys (id, username, public_key_spki, label, created_at) VALUES ('bio-1', 'user1', $1, 'Phone 1', $2)",
      [spki, T1],
    );
    await assert.rejects(
      () =>
        store.db.query(
          "INSERT INTO biometric_keys (id, username, public_key_spki, label, created_at) VALUES ('bio-2', 'user2', $1, 'Phone 2', $2)",
          [spki, T1],
        ),
      (err: unknown) => errCode(err) === '23505',
    );
  }),
);

test(
  'config: defaults, file, environment and flags, checked values and private files',
  withDir(async (dir) => {
    assert.throws(
      () => dk.loadConfig({ env: {}, args: ['--config', path.join(dir, 'missing.json')] }),
      /not found/,
    );
    const file = path.join(dir, 'conf', 'config.json');
    fs.mkdirSync(path.dirname(file));
    const write = (o: Record<string, unknown>) =>
      fs.writeFileSync(file, JSON.stringify(o), { mode: 0o600 });
    write({
      server: { publicHost: 'Gate.Example.com' },
      database: { password: 'pw', name: 'gates' },
      paths: { media: '../m' },
    });
    const c = dk.loadConfig({ file, env: {}, args: [] });
    assert.strictEqual(c.file, file);
    assert.deepStrictEqual([c.server.port, c.server.publicHost], [8080, 'gate.example.com']);
    assert.deepStrictEqual(c.paths, {
      media: path.join(dir, 'm'),
      logs: path.join(dir, 'conf', 'logs'),
      keyFile: path.join(dir, 'conf', 'doorking.key'),
    });
    assert.strictEqual(c.database.user, 'doorking'); // default kept beside the file's values
    assert.deepStrictEqual(dk.connectionSettings(c.database), {
      host: '127.0.0.1',
      port: 5432,
      user: 'doorking',
      password: 'pw',
      database: 'gates',
    });
    const conn = dk.connectionSettings(c.database, c.database.testName);
    assert.strictEqual('database' in conn ? conn.database : undefined, 'doorking_test');
    assert.strictEqual(dk.maskedConfig(c).database.password, '***');
    assert.strictEqual(c.security.sessionIdleMinutes, 30);
    assert.strictEqual(c.security.sessionMaxHours, 168);
    assert.strictEqual(c.cameras.ffmpeg, '');
    write({ database: { password: 'pw' }, cameras: { ffmpeg: '../bin/ffmpeg' } });
    assert.strictEqual(
      dk.loadConfig({ file, env: {}, args: [] }).cameras.ffmpeg,
      path.join(dir, 'bin', 'ffmpeg'),
    );
    write({ database: { password: 'pw' }, cameras: { ffmpeg: 'ffmpeg' } });
    assert.strictEqual(dk.loadConfig({ file, env: {}, args: [] }).cameras.ffmpeg, 'ffmpeg'); // left for the PATH
    // Environment over the file, flags over both.
    const o = dk.loadConfig({
      file,
      env: { PORT: '9000', DATABASE_URL: 'postgres://u:secret@db/x' },
      args: ['--port', '9100', '--media', 'pics', '--site-name', 'Lobby'],
    });
    assert.deepStrictEqual(
      [o.server.port, o.paths.media, o.gateDefaults.siteName],
      [9100, path.join(dir, 'conf', 'pics'), 'Lobby'],
    );
    assert.deepStrictEqual(dk.connectionSettings(o.database, 'other'), {
      connectionString: 'postgres://u:secret@db/other',
    });
    assert.strictEqual(dk.maskedConfig(o).database.url, 'postgres://u:***@db/x');
    // Mistakes are refused with the setting's name.
    write({ server: { prot: 1 } });
    assert.throws(
      () => dk.loadConfig({ file, env: {}, args: [] }),
      /unknown setting "server.prot"/,
    );
    write({ server: { port: 70000 } });
    assert.throws(
      () => dk.loadConfig({ file, env: {}, args: [] }),
      /"server.port" must be a whole number from 1 to 65535/,
    );
    write({ database: { password: 1234 } });
    assert.throws(
      () => dk.loadConfig({ file, env: {}, args: [] }),
      /"database.password" must be text/,
    );
    write({ cameras: {}, extra: {} });
    assert.throws(() => dk.loadConfig({ file, env: {}, args: [] }), /unknown section "extra"/);
    fs.writeFileSync(file, '{ "server": ');
    assert.throws(() => dk.loadConfig({ file, env: {}, args: [] }), /not valid JSON/);
    write({});
    assert.strictEqual(
      dk.loadConfig({ file, env: { TRUST_PROXY: 'TRUE' }, args: [] }).server.trustProxy,
      true,
    );
    assert.throws(
      () => dk.loadConfig({ file, env: { TRUST_PROXY: 'maybe' }, args: [] }),
      /TRUST_PROXY/,
    );
    assert.throws(() => dk.loadConfig({ file, env: { PORT: '99999' }, args: [] }), /PORT/);
    assert.throws(() => dk.loadConfig({ file, env: { HOST: '   ' }, args: [] }), /server\.host/);
    write({ database: {} });
    assert.throws(
      () => dk.connectionSettings(dk.loadConfig({ file, env: {}, args: [] }).database),
      /No database password/,
    );
    if (process.platform !== 'win32') {
      fs.chmodSync(file, 0o644);
      assert.throws(() => dk.loadConfig({ file, env: {}, args: [] }), /can be read by other users/);
    }
  }),
);

test(
  'database setup: sql/schema.sql, login from config, db-setup on existing role and database',
  withStore(async (store) => {
    // Every table in the schema file is created, and nothing else.
    const inFile = [
      ...fs.readFileSync(dk.SCHEMA_FILE, 'utf8').matchAll(/^CREATE TABLE IF NOT EXISTS (\w+)/gm),
    ]
      .map((m) => m[1])
      .sort();
    const made = (
      await dk.all<{ t: string }>(
        store,
        'SELECT table_name AS t FROM information_schema.tables WHERE table_schema = $1',
        [store.schema],
      )
    )
      .map((r) => r.t)
      .sort();
    assert.ok(inFile.length > 20);
    assert.deepStrictEqual(made, inFile);
    await store.pool.query(fs.readFileSync(dk.SCHEMA_FILE, 'utf8')); // applying it again changes nothing
    // The app's login, from the separate fields or from database.url.
    const fields = {
      url: '',
      host: 'h',
      port: 5432,
      name: 'gates',
      user: 'app',
      ['pass' + 'word']: 'pw1',
      poolSize: 5,
      testName: 't',
    } as unknown as DatabaseConfig;
    assert.deepStrictEqual(dk.databaseLogin(fields), {
      user: 'app',
      ['pass' + 'word']: 'pw1',
      name: 'gates',
    });
    assert.deepStrictEqual(
      dk.databaseLogin({ ...fields, url: 'postgres://some%40one:p%3Aw@db:5432/other' }),
      { user: 'some@one', ['pass' + 'word']: 'p:w', name: 'other' },
    );
    // Names are checked before connecting.
    interface SetupOpts {
      user: string;
      password: string;
      databases: string[];
    }
    await assert.rejects(
      dk.setupDatabase({}, {
        user: 'x"; DROP ROLE y; --',
        ['pass' + 'word']: 'p',
        databases: [],
      } as unknown as SetupOpts),
      /Invalid name/,
    );
    await assert.rejects(
      dk.setupDatabase({}, {
        user: 'app',
        ['pass' + 'word']: 'p',
        databases: ['Gates'],
      } as unknown as SetupOpts),
      /Invalid name "Gates"/,
    );
    // An existing role and database are left alone (the test login can't create either).
    const { u, d } = must(
      (
        await dk.all<{ u: string; d: string }>(
          store,
          'SELECT current_user AS u, current_database() AS d',
        )
      )[0],
    );
    assert.deepStrictEqual(
      await dk.setupDatabase(TEST_DB, {
        user: u,
        ['pass' + 'word']: '',
        databases: [d],
      } as unknown as SetupOpts),
      [
        `Login role ${u}: already exists (password left unchanged)`,
        `Database ${d}: already exists, owned by ${u}`,
      ],
    );
  }),
);

// The CHECK constraints of a store's schema on system_family and the NOT NULL of relay_timers.release_at.
async function familyChecksAndReleaseAt(store: dk.Store) {
  const checks = await dk.all<{ tbl: string; conname: string; oid: number; series4e: boolean }>(
    store,
    `SELECT t.tbl, c.conname, c.oid::int AS oid, pg_get_constraintdef(c.oid) LIKE '%''series4e''%' AS series4e
     FROM unnest(ARRAY['managed_gates', 'gate_pull_archive']) AS t(tbl)
     JOIN pg_constraint c ON c.conrelid = to_regclass(t.tbl) AND c.contype = 'c' AND pg_get_constraintdef(c.oid) LIKE '%system_family%' AND pg_get_constraintdef(c.oid) NOT LIKE '%area_code_mode%'
     ORDER BY t.tbl, c.conname`,
  );
  const releaseAt = await dk.one<{ is_nullable: string }>(
    store,
    `SELECT is_nullable FROM information_schema.columns
    WHERE table_schema = $1 AND table_name = 'relay_timers' AND column_name = 'release_at'`,
    [store.schema],
  );
  return { checks, releaseAtNullable: must(releaseAt).is_nullable === 'YES' };
}

test(
  'schema.sql replay: a two-family system_family CHECK and a NOT NULL release_at are replaced once; another schema is not touched',
  withStore(async (store, dir) => {
    const other = await testStore(path.join(dir, 'other'));
    try {
      const named = [
        {
          tbl: 'gate_pull_archive',
          conname: 'gate_pull_archive_system_family_check',
          series4e: true,
        },
        {
          tbl: 'managed_gates',
          conname: 'managed_gates_dk_cloud_overlay_check',
          series4e: false,
        },
        { tbl: 'managed_gates', conname: 'managed_gates_system_family_check', series4e: true },
      ];
      const shape = ({
        checks,
        releaseAtNullable,
      }: Awaited<ReturnType<typeof familyChecksAndReleaseAt>>) => ({
        checks: checks.map(({ tbl, conname, series4e }) => ({ tbl, conname, series4e })),
        releaseAtNullable,
      });
      assert.deepStrictEqual(shape(await familyChecksAndReleaseAt(store)), {
        checks: named,
        releaseAtNullable: true,
      });

      // Put this store's schema back to how a database made before Series 4E (and before migration 11) looks.
      await store.pool
        .query(`ALTER TABLE managed_gates DROP CONSTRAINT managed_gates_system_family_check;
      ALTER TABLE managed_gates DROP CONSTRAINT managed_gates_dk_cloud_overlay_check;
      ALTER TABLE managed_gates ADD CONSTRAINT managed_gates_family_old CHECK (system_family IN ('series30', 'series1812'));
      ALTER TABLE gate_pull_archive DROP CONSTRAINT gate_pull_archive_system_family_check;
      ALTER TABLE gate_pull_archive ADD CHECK (system_family IN ('series30', 'series1812'));
      ALTER TABLE relay_timers ALTER COLUMN release_at SET NOT NULL;`);
      const old = await familyChecksAndReleaseAt(store);
      assert.deepStrictEqual(shape(old), {
        checks: [
          {
            tbl: 'gate_pull_archive',
            conname: 'gate_pull_archive_system_family_check',
            series4e: false,
          },
          { tbl: 'managed_gates', conname: 'managed_gates_family_old', series4e: false },
        ],
        releaseAtNullable: false,
      });

      // Opening a store in a second schema of the same database leaves both schemas' constraints as they were.
      const otherBefore = await familyChecksAndReleaseAt(other);
      await dk.closeStore(
        await dk.openStore({
          connection: TEST_DB,
          keyFile: path.join(dir, 'other', 'key'),
          schema: other.schema,
        }),
      );
      assert.deepStrictEqual(await familyChecksAndReleaseAt(other), otherBefore);
      assert.deepStrictEqual(await familyChecksAndReleaseAt(store), old);

      // Re-running migrations 3 and 11 in order on the old schema: the old CHECKs go, the named ones and the DK Cloud overlay CHECK return, release_at is nullable.
      await store.pool.query('DELETE FROM schema_migrations WHERE version IN (3, 11)');
      await dk.runMigrations(store, fs.readFileSync(dk.SCHEMA_FILE, 'utf8'));
      const upgraded = await familyChecksAndReleaseAt(store);
      assert.deepStrictEqual(shape(upgraded), { checks: named, releaseAtNullable: true });
      // The second run changes nothing.
      await dk.runMigrations(store, fs.readFileSync(dk.SCHEMA_FILE, 'utf8'));
      assert.deepStrictEqual(await familyChecksAndReleaseAt(store), upgraded);
    } finally {
      await dropStore(other);
    }
  }),
);

test(
  'relay hold rows: timed and untimed holds, ifAbsent, timer cancel, status reconcile; timer lists never show an untimed row',
  withStore(async (store) => {
    await dk.createUser(store, {
      username: 'ann',
      ['pass' + 'word']: PW,
      email: 'ann@example.org',
      createdBy: 'setup',
      mustChangePassword: false,
    });
    await dk.registerGate(store, GATE_A, 'ann');
    const phone = GATE_A.phoneNumber;
    const soon = new Date(Date.now() + 60_000);
    const later = new Date(Date.now() + 120_000);
    const far = new Date(Date.now() + 365 * 86400_000);

    const timed = await dk.recordRelayHold(store, phone, 1, soon, 'ann');
    assert.deepStrictEqual(
      [timed.relay, timed.releaseAt, timed.setBy, timed.attempts, timed.lastError],
      [1, soon.toISOString(), 'ann', 0, null],
    );
    const untimed = await dk.recordRelayHold(store, phone, 2, null, 'api:key1');
    assert.deepStrictEqual([untimed.releaseAt, untimed.setBy], [null, 'api:key1']);
    assert.deepStrictEqual(
      (await dk.listRelayTimers(store, phone)).map((t) => t.relay),
      [1],
    );
    assert.deepStrictEqual(
      (await dk.listRelayHolds(store, phone)).map((h) => [h.relay, h.releaseAt]),
      [
        [1, soon.toISOString()],
        [2, null],
      ],
    );
    assert.deepStrictEqual(
      (await dk.dueRelayTimers(store, far)).map((t) => t.relay),
      [1],
    );

    // ifAbsent leaves an existing row and its timer alone, and writes one where there is none.
    assert.deepStrictEqual(
      await dk.recordRelayHold(store, phone, 1, null, 'bob', { ifAbsent: true }),
      timed,
    );
    assert.equal(
      (await dk.recordRelayHold(store, phone, 3, null, 'bob', { ifAbsent: true })).setBy,
      'bob',
    );

    // A plain upsert replaces the row and resets the failure count.
    assert.equal(
      await dk.recordRelayTimerFailure(store, phone, 1, soon.toISOString(), 'Error: busy'),
      1,
    );
    const renewed = await dk.recordRelayHold(store, phone, 1, later, 'carol');
    assert.deepStrictEqual(
      [renewed.releaseAt, renewed.setBy, renewed.attempts, renewed.lastError],
      [later.toISOString(), 'carol', 0, null],
    );

    // Cancelling a timer keeps the hold, untimed, with who made it and when.
    assert.equal(
      await dk.recordRelayTimerFailure(store, phone, 1, later.toISOString(), 'Error: busy'),
      1,
    );
    assert.equal(await dk.cancelRelayTimers(store, phone, 1), 1);
    const cancelled = must((await dk.listRelayHolds(store, phone)).find((h) => h.relay === 1));
    assert.deepStrictEqual(
      [
        cancelled.releaseAt,
        cancelled.setBy,
        cancelled.createdAt,
        cancelled.attempts,
        cancelled.lastError,
      ],
      [null, 'carol', renewed.createdAt, 0, null],
    );
    assert.equal(
      await dk.cancelRelayTimers(store, phone, 1),
      0,
      'an untimed row has no timer to cancel',
    );
    assert.deepStrictEqual(await dk.listRelayTimers(store, phone), []);
    assert.deepStrictEqual(await dk.dueRelayTimers(store, far), []);
    await dk.recordRelayHold(store, phone, 4, soon, 'ann');
    await dk.recordRelayHold(store, phone, 5, soon, 'ann');
    assert.equal(await dk.cancelRelayTimers(store, phone), 2);
    assert.deepStrictEqual(
      (await dk.listRelayHolds(store, phone)).map((h) => [h.relay, h.releaseAt]),
      [
        [1, null],
        [2, null],
        [3, null],
        [4, null],
        [5, null],
      ],
    );

    // A status read: off drops an untimed row but never a timed one; on records a hold where there is no row.
    await dk.recordRelayHold(store, phone, 5, soon, 'ann');
    const status = '0012' + '1'.repeat(15);
    const result = await dk.reconcileRelayHolds(
      store,
      phone,
      [...status].map((code, relay) => ({ relay, code })),
      { relay: 6, setBy: 'dave' },
    );
    assert.deepStrictEqual(result.removed, [1]);
    assert.deepStrictEqual(result.recorded, [6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18]);
    const holds = await dk.listRelayHolds(store, phone);
    assert.deepStrictEqual(
      holds.map((h) => h.relay),
      [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18],
    );
    assert.equal(
      must(holds.find((h) => h.relay === 3)).setBy,
      'bob',
      'code 2 (unknown) changes nothing',
    );
    assert.equal(
      must(holds.find((h) => h.relay === 4)).setBy,
      'ann',
      'an existing row is not touched',
    );
    assert.equal(must(holds.find((h) => h.relay === 5)).releaseAt, soon.toISOString());
    assert.equal(must(holds.find((h) => h.relay === 6)).setBy, 'dave');
    assert.deepStrictEqual(
      [
        must(holds.find((h) => h.relay === 7)).setBy,
        must(holds.find((h) => h.relay === 7)).releaseAt,
      ],
      [dk.RELAY_HOLD_SEEN_ON_BOARD, null],
    );
    const offAll = await dk.reconcileRelayHolds(
      store,
      phone,
      Array.from({ length: 19 }, (_, relay) => ({ relay, code: '0' })),
    );
    assert.deepStrictEqual(offAll, {
      recorded: [],
      removed: [2, 3, 4, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18],
    });
    assert.deepStrictEqual(
      (await dk.listRelayHolds(store, phone)).map((h) => h.relay),
      [5],
    );

    assert.equal(await dk.clearRelayHold(store, phone, 5), true);
    assert.equal(await dk.clearRelayHold(store, phone, 5), false);
  }),
);

test(
  'schedules: validation, due times and missed runs',
  withStore(async (store) => {
    assert.throws(
      () => dk.normalizeSchedule({ days: [], time: '02:00', actions: ['send'] }),
      /day/,
    );
    assert.throws(() => dk.normalizeSchedule([]), /day/);
    assert.throws(
      () => dk.normalizeSchedule({ days: [1], time: '24:00', actions: ['send'] }),
      /Time/,
    );
    assert.throws(
      () => dk.normalizeSchedule({ days: [1], time: '2:00', actions: ['x'] }),
      /transfer/,
    );
    assert.throws(
      () => dk.normalizeSchedule({ days: [1, '2'], time: '02:00', actions: ['send'] }),
      (err: Error & { status?: number }) => err.status === 400,
    );
    assert.throws(
      () => dk.normalizeSchedule({ days: [1, 1.5], time: '02:00', actions: ['send'] }),
      (err: Error & { status?: number }) => err.status === 400,
    );
    assert.throws(
      () => dk.normalizeSchedule({ days: [1, false], time: '02:00', actions: ['send'] }),
      (err: Error & { status?: number }) => err.status === 400,
    );
    assert.deepStrictEqual(
      dk.normalizeSchedule({
        days: [3, 1, 1, 9],
        time: '2:05',
        actions: ['snapshots', 'transactions', 'send'],
      }),
      {
        days: [1, 3],
        time: '02:05',
        actions: ['send', 'transactions', 'snapshots'],
        enabled: true,
      },
    );
    // Wednesday 2026-10-14 10:00 local time.
    const now = new Date(2026, 9, 14, 10, 0);
    const s = { days: [1, 3], time: '09:30', enabled: true };
    assert.deepStrictEqual(dk.lastDue(s, now), new Date(2026, 9, 14, 9, 30));
    assert.deepStrictEqual(dk.nextDue(s, now), new Date(2026, 9, 19, 9, 30));
    assert.deepStrictEqual(dk.lastDue({ ...s, time: '11:00' }, now), new Date(2026, 9, 12, 11, 0));
    assert.strictEqual(
      dk.scheduleIsDue({ ...s, lastDue: new Date(2026, 9, 14, 9, 0).toISOString() }, now),
      true,
    );
    assert.strictEqual(
      dk.scheduleIsDue({ ...s, lastDue: new Date(2026, 9, 14, 9, 30).toISOString() }, now),
      false,
    );
    // Missed for over a week: still due once.
    assert.strictEqual(
      dk.scheduleIsDue({ ...s, lastDue: new Date(2026, 8, 1).toISOString() }, now),
      true,
    );
    assert.strictEqual(dk.scheduleIsDue({ ...s, enabled: false }, now), false);

    await dk.createUser(store, {
      username: 'user1',
      password: 'user1-password-123',
      createdBy: 't',
    });
    await dk.registerGate(store, GATE_A, 'user1');
    const saved = must(
      await dk.saveSchedule(store, '555-0100', 'u1', {
        days: [1],
        time: '09:30',
        actions: ['transactions'],
      }),
    );
    assert.strictEqual(saved.phoneNumber, '5550100');
    assert.strictEqual(dk.scheduleIsDue(saved), false); // a new entry waits for its next time
    await assert.rejects(
      () => dk.saveSchedule(store, '5550100', 'u1', { days: [1], time: 'x', actions: ['send'] }),
      /Time/,
    );
    const edited = must(
      await dk.saveSchedule(
        store,
        '5550100',
        'u2',
        { days: [2], time: '08:00', actions: ['residents'], enabled: false },
        saved.id,
      ),
    );
    assert.strictEqual(edited.user, 'u2');
    assert.strictEqual(edited.nextRun, null);
    await dk.updateScheduleRun(store, saved.id, { lastResult: 'failed', lastError: 'boom' });
    assert.strictEqual(must(await dk.getSchedule(store, '5550100', saved.id)).lastError, 'boom');
    assert.strictEqual((await dk.listSchedules(store, '5550199')).length, 0);
    assert.strictEqual((await dk.listSchedules(store)).length, 1);
    await assert.rejects(() => dk.deleteSchedule(store, '5550199', saved.id), /not found/);
    await dk.deleteSchedule(store, '5550100', saved.id);
    assert.strictEqual((await dk.listSchedules(store)).length, 0);
  }),
);

const CAM = {
  serial: 'TESTSERIAL0001',
  username: 'viewer',
  password: 'pw',
  channels: [{ channel: 1, name: 'Front gate' }, { channel: 2 }],
};

test(
  'cameras: settings validation, encrypted password, blank password keeps the saved one',
  withStore(async (store) => {
    assert.throws(() => dk.normalizeCameraSettings({ ...CAM, serial: 'x' }), /serial/);
    assert.throws(() => dk.normalizeCameraSettings([]), /serial/);
    assert.throws(() => dk.normalizeCameraSettings({ ...CAM, channels: [] }), /channels/);
    assert.throws(
      () => dk.normalizeCameraSettings({ ...CAM, channels: [{ channel: 1 }, { channel: 1 }] }),
      /twice/,
    );
    assert.throws(
      () => dk.normalizeCameraSettings({ ...CAM, channels: [{ channel: '1' }] }),
      /1-64/,
    );
    assert.throws(() => dk.normalizeCameraSettings({ ...CAM, frames: 9 }), /Frames/);
    assert.throws(
      () => dk.normalizeCameraSettings({ ...CAM, framesAfter: -1 }),
      /after the minute/,
    );
    assert.throws(
      () => dk.normalizeCameraSettings({ ...CAM, framesAfter: '0' }),
      /after the minute/,
    );
    assert.throws(
      () => dk.normalizeCameraSettings({ ...CAM, framesAfter: '' }),
      /after the minute/,
    );
    assert.throws(() => dk.normalizeCameraSettings({ ...CAM, mode: 'film' }), /Save must be/);
    assert.strictEqual(dk.normalizeCameraSettings({ ...CAM, mode: 'video' }).mode, 'video');
    assert.throws(() => dk.normalizeCameraSettings({ ...CAM, clipTries: 0 }), /Video tries/);
    assert.throws(() => dk.normalizeCameraSettings({ ...CAM, clipTries: 6 }), /Video tries/);
    assert.throws(() => dk.normalizeCameraSettings({ ...CAM, clipTries: '4' }), /Video tries/);
    assert.throws(
      () => dk.normalizeCameraSettings({ ...CAM, channels: [...CAM.channels, { channel: '' }] }),
      /1-64/,
    );
    assert.throws(() => dk.normalizeCameraSettings({ ...CAM, keepDays: '30' }), /Keep pictures/);
    assert.throws(() => dk.normalizeCameraSettings({ ...CAM, keepDays: '' }), /Keep pictures/);
    assert.throws(() => dk.normalizeCameraSettings({ ...CAM, keepDays: true }), /Keep pictures/);
    assert.throws(() => dk.normalizeCameraSettings({ ...CAM, keepDays: 7 }), /Keep pictures/);
    await dk.createUser(store, {
      username: 'user1',
      password: 'user1-password-123',
      createdBy: 't',
    });
    await dk.registerGate(store, GATE_A, 'user1');
    await assert.rejects(
      () => dk.saveCameraSettings(store, '5550100', 'u1', { ...CAM, password: '' }),
      /password is required/,
    );
    const saved = must(await dk.saveCameraSettings(store, '555-0100', 'u1', CAM));
    assert.strictEqual((saved as CameraSettings & { password?: unknown }).password, undefined);
    assert.strictEqual(saved.savedBy, 'u1');
    const raw = must(
      await dk.one<{ password: string }>(store, 'SELECT password FROM cameras WHERE phone = $1', [
        '5550100',
      ]),
    ).password;
    assert.ok(raw.startsWith('v1:') && dk.decrypt(store, raw) === 'pw'); // stored encrypted
    await dk.saveCameraSettings(store, '5550100', 'u2', { ...CAM, password: '', clockOffset: -5 });
    const again = must(await dk.recorderSettings(store, '5550100'));
    assert.strictEqual(again.password, 'pw');
    assert.strictEqual(again.clockOffset, -5);
    assert.strictEqual(await dk.deleteCameraSettings(store, '5550100'), true);
    assert.strictEqual(await dk.getCameraSettings(store, '5550100'), null);
  }),
);

test(
  'cameras: snapshot times, pending minutes, masking and file names',
  withStore(async (store) => {
    await dk.createUser(store, { username: 'user1', password: PW, createdBy: 't' });
    await dk.registerGate(store, GATE_A, 'user1');
    const ts = new Date(2026, 9, 19, 9, 56, 0).getTime();
    assert.strictEqual(dk.minuteKey(ts), '20261019-0956');
    assert.strictEqual(dk.playbackTime(new Date(2026, 9, 19, 9, 56, 51)), '2026_10_19_09_56_51');
    assert.deepStrictEqual(dk.frameOffsets(3), [0, 20, 40]);
    const cfg = dk.normalizeCameraSettings(CAM);
    const now = ts + 3600000;
    const rows = [
      { ts, access: 'Admit' },
      { ts, access: 'Deny' },
      { ts: ts - 60000, access: '' },
      { ts: ts - 120000, access: 'Deny' },
      { ts: now - 30000, access: 'Admit' },
      { ts: ts - 2 * 86400000, access: 'Admit' },
    ];
    assert.deepStrictEqual(
      dk.pendingMinutes(cfg, rows, {}, now).map((p) => p.minute),
      ['20261019-0956', '20261019-0954'],
    );
    assert.strictEqual(dk.pendingMinutes({ ...cfg, events: 'all' }, rows, {}, now).length, 3);
    // RS232 transfers and hold-open events never get footage, even with events 'all'; a minute shared with a visit does.
    const system = [
      { ts: ts - 180000, eventType: 'RS232', access: '' },
      { ts: ts - 240000, eventType: 'Hold Begin', access: 'Hold' },
      { ts: ts - 300000, eventType: 'Hold End', access: 'Rels' },
      { ts: ts - 300000, eventType: 'Directory', access: 'Admit' },
    ];
    assert.deepStrictEqual(
      dk.pendingMinutes({ ...cfg, events: 'all' }, system, {}, now).map((p) => p.minute),
      ['20261019-0951'],
    );
    assert.deepStrictEqual(
      ['20261019-0953', '20261019-0952', '20261019-0951', '20261019-0900'].map((m) =>
        dk.noFootageMinute(system, m),
      ),
      [true, true, false, false],
    );
    assert.deepStrictEqual([...dk.noFootageMinutes(system)].sort(), [
      '20261019-0952',
      '20261019-0953',
    ]); // all at once, for the clean-up
    // Also modem transfers, anti-pass back maintenance and System relay commands, but not a momentary open (System Admit).
    assert.deepStrictEqual(
      [
        ['Modem-to-Modem', ''],
        ['Modem', ''],
        ['APB Re-Sync', ''],
        ['APB Counter', ''],
        ['System', 'Hold'],
        ['System', 'H/U'],
        ['System', '1 Hour'],
        ['System', 'Admit'],
        ['Open Request', 'Admit'],
        ['Cards', 'Deny'],
      ].map(([eventType, access]) => dk.footageApplies({ eventType, access })),
      [false, false, false, false, false, false, false, true, true, true],
    );
    // With frames after the minute, a minute waits one more minute.
    assert.strictEqual(
      dk.pendingMinutes(cfg, [{ ts: now - 120000, access: 'Admit' }], {}, now).length,
      1,
    );
    assert.strictEqual(
      dk.pendingMinutes(
        { ...cfg, framesAfter: 1 },
        [{ ts: now - 120000, access: 'Admit' }],
        {},
        now,
      ).length,
      0,
    );
    assert.strictEqual(
      dk.pendingMinutes({ ...cfg, mode: 'video' }, [{ ts: now - 120000, access: 'Admit' }], {}, now)
        .length,
      0,
    );
    await seedSnapshot(store, '5550100', '20261019-0954', {
      status: 'failed',
      files: [],
      error: 'x',
    });
    await seedSnapshot(store, '5550100', '20261019-0956', {
      status: 'done',
      files: ['ch1-00.jpg'],
    });
    let done = await dk.listSnapshots(store, '5550100');
    assert.deepStrictEqual(
      dk.pendingMinutes(cfg, rows, done, now).map((p) => p.minute),
      ['20261019-0954'],
    );
    await seedSnapshot(store, '5550100', '20261019-0954', {
      status: 'failed',
      files: [],
      error: 'x',
    });
    await seedSnapshot(store, '5550100', '20261019-0954', {
      status: 'failed',
      files: [],
      error: 'x',
    });
    done = await dk.listSnapshots(store, '5550100');
    assert.strictEqual(must(done['20261019-0954']).attempts, 3);
    assert.strictEqual(dk.pendingMinutes(cfg, rows, done, now).length, 0); // given up after 3 tries
    // Video mode: a minute with only pictures is fetched again until each channel has its video.
    const vcfg = { ...cfg, mode: 'video' as const };
    assert.deepStrictEqual(
      dk.pendingMinutes(vcfg, rows, done, now).map((p) => p.minute),
      ['20261019-0956', '20261019-0954'],
    );
    await seedSnapshot(store, '5550100', '20261019-0956', {
      status: 'done',
      files: ['ch1-00.jpg', 'ch1.mp4'],
      video: true,
    });
    done = await dk.listSnapshots(store, '5550100');
    assert.strictEqual(must(done['20261019-0956']).videoAttempts, 1);
    assert.deepStrictEqual(
      dk.pendingMinutes(vcfg, rows, done, now).map((p) => p.minute),
      ['20261019-0954'],
    );
    for (let i = 0; i < 3; i++)
      await seedSnapshot(store, '5550100', '20261019-0954', {
        status: 'failed',
        files: [],
        error: 'x',
        video: true,
      });
    done = await dk.listSnapshots(store, '5550100');
    assert.strictEqual(dk.pendingMinutes(vcfg, rows, done, now).length, 0); // given up after 3 video tries
    await seedSnapshot(store, '5550100', '20261019-0954', {
      status: 'done',
      files: [],
      error: 'No recording at this time',
      video: true,
    });
    done = await dk.listSnapshots(store, '5550100');
    assert.strictEqual(dk.pendingMinutes(vcfg, rows, done, now).length, 0); // no recording: not fetched again

    assert.strictEqual(
      dk.maskSecrets('rtsp://viewer:p%40ss@127.0.0.1:1/x p@ss', ['p@ss']),
      'rtsp://***@127.0.0.1:1/x ***',
    );
    assert.match(dk.ffmpegExe('bin', 'arm64', 'win32'), /ffmpeg\.exe$/);
    assert.match(dk.ffmpegExe('bin', 'arm64', 'linux'), /ffmpeg-linux-arm64$/);
    assert.match(dk.ffmpegExe('bin', 'x64', 'linux'), /ffmpeg-linux-x64$/);
    assert.strictEqual(dk.ffmpegCommand(path.join(os.tmpdir(), 'no-such-dir')), 'ffmpeg');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-snap-'));
    fs.mkdirSync(path.join(dir, 'snapshots', '20261019-0956'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'snapshots', '20261019-0956', 'ch1-00.jpg'), 'x');
    assert.ok(dk.snapshotFile(dir, '20261019-0956', 'ch1-00.jpg'));
    fs.writeFileSync(path.join(dir, 'snapshots', '20261019-0956', 'ch1-a30.jpg'), 'x');
    assert.ok(dk.snapshotFile(dir, '20261019-0956', 'ch1-a30.jpg'));
    assert.strictEqual(dk.snapshotFile(dir, '..', 'ch1-00.jpg'), null);
    assert.strictEqual(dk.snapshotFile(dir, '20261019-0956', '..\\key'), null);
    fs.writeFileSync(path.join(dir, 'snapshots', '20261019-0956', 'ch2.mp4'), 'x');
    fs.writeFileSync(path.join(dir, 'snapshots', '20261019-0956', 'ch2.jpg'), 'x');
    assert.ok(dk.snapshotFile(dir, '20261019-0956', 'ch2.mp4'));
    assert.strictEqual(dk.snapshotFile(dir, '20261019-0956', 'ch2.mov'), null);
    assert.deepStrictEqual(dk.frameOfFile('ch2.mp4'), { channel: 2, off: 0, video: true });
    assert.deepStrictEqual(await dk.deleteSnapshots(store, '5550100', dir), {
      minutes: 2,
      files: 3,
    }); // a video's picture is not counted
    assert.strictEqual(fs.existsSync(path.join(dir, 'snapshots')), false);
    assert.deepStrictEqual(await dk.listSnapshots(store, '5550100'), {});
    assert.deepStrictEqual(await dk.deleteSnapshots(store, '5550100', dir), {
      minutes: 0,
      files: 0,
    });
  }),
);

test(
  'cameras: tidySnapshots deletes old minutes and leftover pieces, and marks entries whose files are gone',
  withStore(async (store) => {
    await dk.createUser(store, { username: 'user1', password: PW, createdBy: 't' });
    await dk.registerGate(store, GATE_A, 'user1');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-tidy-'));
    const now = new Date(2026, 10, 13, 12, 0).getTime();
    const put = (minute: string, files: Record<string, number>) => {
      fs.mkdirSync(path.join(dir, 'snapshots', minute), { recursive: true });
      for (const [f, bytes] of Object.entries(files))
        fs.writeFileSync(path.join(dir, 'snapshots', minute, f), Buffer.alloc(bytes));
    };
    put('20261001-0900', { 'ch1.mp4': 100, 'ch1.jpg': 10 }); // 43 days old
    put('20261110-0900', {
      'ch1.mp4': 100,
      'ch1.jpg': 10,
      'ch1.rec0.mp4': 50,
      'ch1.best.mp4': 20,
      'ch1.best.jpg': 5,
    });
    const staleTime = new Date(now - dk.DEFAULT_SNAPSHOT_LEASE_MS - 10_000);
    const putStage = (name: string, bytes: number, mtime: Date) => {
      const stage = path.join(dir, 'snapshots', '20261110-0900', name);
      fs.mkdirSync(stage, { recursive: true });
      fs.writeFileSync(path.join(stage, 'ch1-00.jpg'), Buffer.alloc(bytes));
      fs.utimesSync(stage, mtime, mtime);
    };
    putStage('.stage-orphan', 12, staleTime);
    putStage('.stage-active', 15, staleTime);
    putStage('.stage-fresh', 18, new Date(now));
    put('20261111-0900', { 'ch1.rec2.mp4': 7, 'ch1.mp4.parts.txt': 3 }); // only leftovers: the folder goes too
    put('live', { 'ch1.jpg': 10, 'ch1.new.mp4': 3 });
    await seedSnapshot(store, '5550100', '20261001-0900', {
      status: 'done',
      files: ['ch1.mp4'],
      video: true,
    });
    await seedSnapshot(store, '5550100', '20261110-0900', {
      status: 'done',
      files: ['ch1.mp4'],
      video: true,
    });
    await seedSnapshot(store, '5550100', '20261015-0900', {
      status: 'done',
      files: ['ch1-00.jpg'],
    }); // its folder is gone
    await seedSnapshot(store, '5550100', '20261112-0900', {
      status: 'partial',
      files: ['ch1-00.jpg', 'ch1-20.jpg'],
      error: 'x',
      shifts: { 'ch1-00.jpg': 2, 'ch1-20.jpg': -2 },
    });
    put('20261112-0900', { 'ch1-00.jpg': 10 }); // ch1-20.jpg is gone
    await seedSnapshot(store, '5550100', '20261013-0900', {
      status: 'failed',
      files: [],
      error: 'x',
    });

    assert.strictEqual(
      await dk.claimSnapshotLease(store, '5550100', '20261110-0900', 'active'),
      true,
    );

    // Forever: only leftovers (plus backdated unleased .stage-orphan) and missing files.
    assert.deepStrictEqual(await dk.tidySnapshots(store, '5550100', dir, 0, now), {
      minutes: 0,
      files: 0,
      bytes: 0,
      leftovers: 7,
      leftoverBytes: 100,
      missing: 1,
    });
    assert.deepStrictEqual(fs.readdirSync(path.join(dir, 'snapshots')).sort(), [
      '20261001-0900',
      '20261110-0900',
      '20261112-0900',
      'live',
    ]);
    assert.deepStrictEqual(fs.readdirSync(path.join(dir, 'snapshots', '20261110-0900')).sort(), [
      '.stage-active',
      '.stage-fresh',
      'ch1.jpg',
      'ch1.mp4',
    ]);
    await dk.releaseSnapshotLease(store, '5550100', '20261110-0900', 'active');
    let log = await dk.listSnapshots(store, '5550100');
    const l1015 = must(log['20261015-0900']);
    const l1112 = must(log['20261112-0900']);
    assert.deepStrictEqual(
      [l1015.status, l1015.files, l1015.error],
      ['removed', [], 'The files are no longer on disk'],
    );
    assert.deepStrictEqual(
      [l1112.status, l1112.files, l1112.shifts],
      ['partial', ['ch1-00.jpg'], { 'ch1-00.jpg': 2 }],
    );
    assert.strictEqual(must(log['20261013-0900']).status, 'failed'); // had no files: left as it was

    // An old minute with an active lease keeps both its folder and its DB row across tidySnapshots.
    put('20261002-0900', { 'ch1.mp4': 50 });
    await seedSnapshot(store, '5550100', '20261002-0900', {
      status: 'done',
      files: ['ch1.mp4'],
      video: true,
    });
    assert.strictEqual(
      await dk.claimSnapshotLease(store, '5550100', '20261002-0900', 'old-active'),
      true,
    );

    // 30 days: the October minutes go (plus .stage-active now that its lease is released); the log keeps removed minutes.
    assert.deepStrictEqual(await dk.tidySnapshots(store, '5550100', dir, 30, now), {
      minutes: 1,
      files: 1,
      bytes: 110,
      leftovers: 1,
      leftoverBytes: 15,
      missing: 0,
    });
    assert.ok(
      !fs.existsSync(path.join(dir, 'snapshots', '20261001-0900')) &&
        fs.existsSync(path.join(dir, 'snapshots', '20261002-0900')) &&
        fs.existsSync(path.join(dir, 'snapshots', 'live', 'ch1.jpg')),
    );
    log = await dk.listSnapshots(store, '5550100');
    assert.deepStrictEqual(
      [must(log['20261001-0900']).status, must(log['20261001-0900']).error],
      ['removed', 'Deleted after 30 days'],
    );
    assert.strictEqual(must(log['20261002-0900']).status, 'done');
    assert.strictEqual(must(log['20261110-0900']).status, 'done');

    // Once the lease on the old minute is released, both its folder and DB row are removed.
    await dk.releaseSnapshotLease(store, '5550100', '20261002-0900', 'old-active');
    assert.deepStrictEqual(await dk.tidySnapshots(store, '5550100', dir, 30, now), {
      minutes: 1,
      files: 1,
      bytes: 50,
      leftovers: 0,
      leftoverBytes: 0,
      missing: 0,
    });
    assert.ok(!fs.existsSync(path.join(dir, 'snapshots', '20261002-0900')));
    log = await dk.listSnapshots(store, '5550100');
    assert.deepStrictEqual(
      [must(log['20261002-0900']).status, must(log['20261002-0900']).error],
      ['removed', 'Deleted after 30 days'],
    );
    assert.strictEqual(must(log['20261110-0900']).status, 'done');
    const cfg = {
      ...dk.normalizeCameraSettings({ ...CAM, mode: 'video', backfillHours: 720 }),
      keepDays: 30,
    };
    const rows = [
      new Date(2026, 9, 1, 9, 0, 30),
      new Date(2026, 9, 15, 9, 0, 30),
      new Date(2026, 9, 10, 9, 0, 30),
      new Date(2026, 10, 12, 10, 0, 30),
    ].map((d) => ({ ts: d.getTime(), access: 'Admit' }));
    // Removed minutes are skipped, and so is anything older than keepDays (here 2026-10-10, never fetched).
    assert.deepStrictEqual(
      dk.pendingMinutes(cfg, rows, log, now).map((p) => p.minute),
      ['20261112-1000'],
    );
    assert.deepStrictEqual(await dk.tidySnapshots(store, '5550100', dir, 30, now), {
      minutes: 0,
      files: 0,
      bytes: 0,
      leftovers: 0,
      leftoverBytes: 0,
      missing: 0,
    });
  }),
);

test('cameras: runSnapshots grabs each channel and frame with the clock offset', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-snap-'));
  const store = await testStore(path.join(dir, 'store'));
  t.after(() => dropStore(store));
  let asked: string[] = [];
  let ch2Error = 'No recording at this time';
  type CameraRunner = ReturnType<typeof dk.createCameraRunner>;
  const fakeRunner = (over: Partial<CameraRunner>): CameraRunner => ({
    grabFrame: async () => {},
    clipSeconds: async () => 0,
    finishClip: async () => 0,
    liveStream: async () => {},
    stopAll: () => {},
    running: () => 0,
    ...over,
  });
  const runner = fakeRunner({
    grabFrame: async (_cfg, query, out) => {
      asked.push(query);
      if (query.includes('channel=2')) throw new Error(ch2Error);
      fs.writeFileSync(out, 'jpg');
    },
  });
  const ts = new Date(2026, 9, 19, 9, 56, 0).getTime();
  const rows = [
    { ts, access: 'Admit' },
    { ts: ts + 60000, access: 'Admit' },
  ];
  assert.strictEqual(await dk.runSnapshots(store, runner, '5550100', dir, rows), null); // no settings
  await dk.createUser(store, { username: 'user1', password: 'user1-password-123', createdBy: 't' });
  await dk.registerGate(store, GATE_A, 'user1');
  await dk.saveCameraSettings(store, '5550100', 'u1', { ...CAM, frames: 2, clockOffset: 5 });
  const progress: SnapshotProgress[] = [];
  const out = await dk.runSnapshots(store, runner, '5550100', dir, rows.slice(0, 1), {
    now: ts + 600000,
    onProgress: (p) => progress.push(p),
  });
  assert.deepStrictEqual(out, { minutes: 1, done: 1, partial: 0, failed: 0, stopped: false });
  assert.deepStrictEqual(progress[0], {
    minutes: 1,
    minutesDone: 0,
    frames: 4,
    framesDone: 0,
    current: null,
    byMinute: { '20261019-0956': { frames: 4, done: 0 } },
  });
  assert.deepStrictEqual(progress[3], {
    minutes: 1,
    minutesDone: 0,
    frames: 4,
    framesDone: 2,
    current: '20261019-0956',
    byMinute: { '20261019-0956': { frames: 4, done: 2 } },
  });
  assert.deepStrictEqual(progress.at(-1), {
    minutes: 1,
    minutesDone: 1,
    frames: 4,
    framesDone: 4,
    current: null,
    byMinute: {},
  });
  assert.deepStrictEqual(asked.sort(), [
    '/cam/playback?channel=1&starttime=2026_10_19_09_56_05',
    '/cam/playback?channel=1&starttime=2026_10_19_09_56_35',
    '/cam/playback?channel=2&starttime=2026_10_19_09_56_03',
    '/cam/playback?channel=2&starttime=2026_10_19_09_56_05',
    '/cam/playback?channel=2&starttime=2026_10_19_09_56_07',
    '/cam/playback?channel=2&starttime=2026_10_19_09_56_33',
    '/cam/playback?channel=2&starttime=2026_10_19_09_56_35',
    '/cam/playback?channel=2&starttime=2026_10_19_09_56_37',
  ]); // no recording: the seconds around it are tried too
  let s = must((await dk.listSnapshots(store, '5550100'))['20261019-0956']);
  assert.deepStrictEqual(
    [s.status, s.files.sort(), s.error],
    ['done', ['ch1-00.jpg', 'ch1-30.jpg'], 'No recording at this time'],
  );

  // Other errors leave the minute partial; the next run grabs only the missing frames.
  ch2Error = 'Picture damaged in transfer';
  asked = [];
  const logged: string[] = [];
  assert.deepStrictEqual(
    await dk.runSnapshots(store, runner, '5550100', dir, rows, {
      now: ts + 600000,
      log: (m) => logged.push(m),
    }),
    { minutes: 1, done: 0, partial: 1, failed: 0, stopped: false },
  );
  assert.deepStrictEqual(logged, [
    'Gate 5550100: 20261019-0957/ch2-00.jpg failed (/cam/playback?channel=2&starttime=2026_10_19_09_57_05): Picture damaged in transfer',
    'Gate 5550100: 20261019-0957/ch2-30.jpg failed (/cam/playback?channel=2&starttime=2026_10_19_09_57_35): Picture damaged in transfer',
    'Gate 5550100: 20261019-0957 partial: 2 frames saved (Picture damaged in transfer)',
  ]);
  assert.strictEqual(
    must((await dk.listSnapshots(store, '5550100'))['20261019-0957']).status,
    'partial',
  );
  ch2Error = 'No recording at this time';
  asked = [];
  progress.length = 0;
  assert.deepStrictEqual(
    await dk.runSnapshots(store, runner, '5550100', dir, rows, {
      now: ts + 600000,
      onProgress: (p) => progress.push(p),
    }),
    { minutes: 1, done: 1, partial: 0, failed: 0, stopped: false },
  );
  assert.strictEqual(must(progress[0]).frames, 2); // only the missing frames
  assert.deepStrictEqual(asked.sort(), [
    '/cam/playback?channel=2&starttime=2026_10_19_09_57_03',
    '/cam/playback?channel=2&starttime=2026_10_19_09_57_05',
    '/cam/playback?channel=2&starttime=2026_10_19_09_57_07',
    '/cam/playback?channel=2&starttime=2026_10_19_09_57_33',
    '/cam/playback?channel=2&starttime=2026_10_19_09_57_35',
    '/cam/playback?channel=2&starttime=2026_10_19_09_57_37',
  ]);
  s = must((await dk.listSnapshots(store, '5550100'))['20261019-0957']);
  assert.deepStrictEqual(
    [s.status, s.files.sort(), s.attempts, s.shifts],
    ['done', ['ch1-00.jpg', 'ch1-30.jpg'], 2, {}],
  );

  // No recording at the planned second: -2 s, then +2 s, is saved instead and kept in shifts.
  const holes = ['2026_10_19_09_55_05', '2026_10_19_09_55_35', '2026_10_19_09_55_33'];
  asked = [];
  const holeRunner = fakeRunner({
    grabFrame: async (_cfg, query, out) => {
      asked.push(query);
      if (query.includes('channel=2') || holes.some((h) => query.endsWith(h)))
        throw new Error('No recording at this time');
      fs.writeFileSync(out, 'jpg');
    },
  });
  assert.deepStrictEqual(
    await dk.runSnapshots(
      store,
      holeRunner,
      '5550100',
      dir,
      [{ ts: ts - 60000, access: 'Admit' }],
      { now: ts + 600000 },
    ),
    { minutes: 1, done: 1, partial: 0, failed: 0, stopped: false },
  );
  s = must((await dk.listSnapshots(store, '5550100'))['20261019-0955']);
  assert.deepStrictEqual(
    [s.files.sort(), s.shifts],
    [['ch1-00.jpg', 'ch1-30.jpg'], { 'ch1-00.jpg': -2, 'ch1-30.jpg': 2 }],
  );
  assert.ok(asked.includes('/cam/playback?channel=1&starttime=2026_10_19_09_55_37'));
  holes.length = 0;
  s = must(
    await dk.refreshSnapshot(store, holeRunner, {
      phone: '5550100',
      dir,
      minute: '20261019-0955',
      file: 'ch1-00.jpg',
    }),
  );
  assert.deepStrictEqual(s.shifts, { 'ch1-30.jpg': 2 }); // taken at the planned time this time

  // Stopping: the minute in progress is not recorded and no more frames are asked for.
  const ac = new AbortController();
  asked = [];
  const stopRunner = fakeRunner({
    grabFrame: async (_cfg, query, out) => {
      asked.push(query);
      fs.writeFileSync(out, 'jpg');
      ac.abort();
    },
  });
  const more = [
    ...rows,
    { ts: ts + 120000, access: 'Admit' },
    { ts: ts + 180000, access: 'Admit' },
  ];
  assert.deepStrictEqual(
    await dk.runSnapshots(store, stopRunner, '5550100', dir, more, {
      now: ts + 600000,
      signal: ac.signal,
    }),
    { minutes: 2, done: 0, partial: 0, failed: 0, stopped: true },
  );
  assert.strictEqual(asked.length, 1);
  assert.strictEqual((await dk.listSnapshots(store, '5550100'))['20261019-0959'], undefined);
  assert.strictEqual((await dk.listSnapshots(store, '5550100'))['20261019-0958'], undefined);

  // Frames after the minute: the following minute's times, named ch<N>-a<SS>.jpg.
  await dk.saveCameraSettings(store, '5550100', 'u1', {
    ...CAM,
    channels: [{ channel: 1 }],
    frames: 1,
    framesAfter: 2,
    clockOffset: 5,
  });
  asked = [];
  const later = ts + 300000;
  assert.deepStrictEqual(
    await dk.runSnapshots(store, runner, '5550100', dir, [{ ts: later, access: 'Admit' }], {
      now: ts + 600000,
    }),
    { minutes: 1, done: 1, partial: 0, failed: 0, stopped: false },
  );
  assert.deepStrictEqual(asked.sort(), [
    '/cam/playback?channel=1&starttime=2026_10_19_10_01_05',
    '/cam/playback?channel=1&starttime=2026_10_19_10_02_05',
    '/cam/playback?channel=1&starttime=2026_10_19_10_02_35',
  ]);
  assert.deepStrictEqual(
    must((await dk.listSnapshots(store, '5550100'))['20261019-1001']).files.sort(),
    ['ch1-00.jpg', 'ch1-a00.jpg', 'ch1-a30.jpg'],
  );

  // Recorder unreachable: the minute's other frames are not tried and the run ends with the reason.
  asked = [];
  const downRunner = fakeRunner({
    grabFrame: async (_cfg, query) => {
      asked.push(query);
      throw Object.assign(new Error('Could not reach the recorder after 3 tries'), {
        code: 'NO_CONNECTION',
      });
    },
  });
  const down = [
    { ts: ts + 360000, access: 'Admit' },
    { ts: ts + 420000, access: 'Admit' },
  ];
  assert.deepStrictEqual(
    await dk.runSnapshots(store, downRunner, '5550100', dir, down, { now: ts + 600000 }),
    {
      minutes: 2,
      done: 0,
      partial: 0,
      failed: 1,
      stopped: false,
      error: 'Could not reach the recorder after 3 tries',
    },
  );
  assert.strictEqual(asked.length, 1);
  assert.strictEqual(
    must((await dk.listSnapshots(store, '5550100'))['20261019-1003']).status,
    'failed',
  ); // newest first
  assert.strictEqual((await dk.listSnapshots(store, '5550100'))['20261019-1002'], undefined);

  // Refreshing one picture: kept out of the log when it fails; once every frame is saved the minute is done.
  const refreshLog: string[] = [];
  const opts = { log: (m: string) => refreshLog.push(m) };
  await assert.rejects(
    dk.refreshSnapshot(
      store,
      downRunner,
      { phone: '5550100', dir, minute: '20261019-1003', file: 'ch1-00.jpg' },
      opts,
    ),
    (e: unknown) => isErr(e) && e.status === 502 && /Could not reach/.test(e.message),
  );
  assert.match(
    must(refreshLog[0]),
    /^Gate 5550100: 20261019-1003\/ch1-00\.jpg refresh failed \(\/cam\/playback\?channel=1&starttime=2026_10_19_10_03_05\)/,
  );
  assert.strictEqual(
    must((await dk.listSnapshots(store, '5550100'))['20261019-1003']).status,
    'failed',
  );
  await assert.rejects(
    dk.refreshSnapshot(
      store,
      runner,
      { phone: '5550100', dir, minute: '20261019-1003', file: '..\\key' },
      opts,
    ),
    (e: unknown) => isErr(e) && e.status === 400,
  );
  await assert.rejects(
    dk.refreshSnapshot(
      store,
      runner,
      { phone: '5550100', dir, minute: '20261019-1003', file: 'ch9-00.jpg' },
      opts,
    ),
    (e: unknown) => isErr(e) && e.status === 404,
    'a camera not set up',
  );
  await assert.rejects(
    dk.refreshSnapshot(
      store,
      runner,
      { phone: '5550100', dir, minute: '20261019-1104', file: 'ch1-00.jpg' },
      opts,
    ),
    (e: unknown) => isErr(e) && e.status === 404,
    'a minute not in the log',
  );
  asked = [];
  s = must(
    await dk.refreshSnapshot(
      store,
      runner,
      { phone: '5550100', dir, minute: '20261019-1003', file: 'ch1-00.jpg' },
      opts,
    ),
  );
  assert.deepStrictEqual([s.status, s.files, s.attempts], ['partial', ['ch1-00.jpg'], 1]);
  await dk.refreshSnapshot(
    store,
    runner,
    { phone: '5550100', dir, minute: '20261019-1003', file: 'ch1-a00.jpg' },
    opts,
  );
  s = must(
    await dk.refreshSnapshot(
      store,
      runner,
      { phone: '5550100', dir, minute: '20261019-1003', file: 'ch1-a30.jpg' },
      opts,
    ),
  );
  assert.deepStrictEqual(
    [s.status, s.files.sort(), s.error, s.attempts],
    ['done', ['ch1-00.jpg', 'ch1-a00.jpg', 'ch1-a30.jpg'], null, 1],
  );
  assert.deepStrictEqual(asked, [
    '/cam/playback?channel=1&starttime=2026_10_19_10_03_05',
    '/cam/playback?channel=1&starttime=2026_10_19_10_04_05',
    '/cam/playback?channel=1&starttime=2026_10_19_10_04_35',
  ]);
  assert.deepStrictEqual(fs.readdirSync(path.join(dir, 'snapshots', '20261019-1003')).sort(), [
    'ch1-00.jpg',
    'ch1-a00.jpg',
    'ch1-a30.jpg',
  ]);

  // One transaction's minute only: any minute, even without a matching row; too recent ends with an error.
  asked = [];
  assert.deepStrictEqual(
    await dk.runSnapshots(store, runner, '5550100', dir, [], {
      now: ts + 600000,
      minute: '20261019-0930',
    }),
    { minutes: 1, done: 1, partial: 0, failed: 0, stopped: false },
  );
  assert.deepStrictEqual(asked, [
    '/cam/playback?channel=1&starttime=2026_10_19_09_30_05',
    '/cam/playback?channel=1&starttime=2026_10_19_09_31_05',
    '/cam/playback?channel=1&starttime=2026_10_19_09_31_35',
  ]);
  assert.match(
    must(
      must(
        await dk.runSnapshots(store, runner, '5550100', dir, [], {
          now: ts + 600000,
          minute: '20261019-1005',
        }),
      ).error,
    ),
    /not be recorded yet/,
  );
  await assert.rejects(
    dk.runSnapshots(store, runner, '5550100', dir, [], { minute: 'x' }),
    (e: unknown) => isErr(e) && e.status === 400,
  );
  await assert.rejects(
    dk.runSnapshots(
      store,
      runner,
      '5550100',
      dir,
      [{ ts: new Date(2026, 9, 19, 9, 31).getTime(), eventType: 'RS232' }],
      { now: ts + 600000, minute: '20261019-0931' },
    ),
    (e: unknown) => isErr(e) && e.status === 400 && /data transfers/.test(e.message),
  );
  // Saved footage of a minute whose transactions all never get footage is deleted and marked removed.
  assert.ok(fs.readdirSync(path.join(dir, 'snapshots', '20261019-0930')).length);
  const at930 = new Date(2026, 9, 19, 9, 30).getTime();
  const kept = await dk.removeNoFootageSnapshots(store, '5550100', dir, [
    { ts: at930, eventType: 'RS232' },
    { ts: at930, eventType: 'Directory', access: 'Admit' },
  ]);
  assert.strictEqual(kept.minutes, 0); // a visit in the same minute keeps it
  const gone = await dk.removeNoFootageSnapshots(store, '5550100', dir, [
    { ts: at930, eventType: 'RS232' },
    { ts: at930, eventType: 'Hold End', access: 'Rels' },
  ]);
  assert.deepStrictEqual([gone.minutes, gone.files > 0], [1, true]);
  assert.strictEqual(fs.existsSync(path.join(dir, 'snapshots', '20261019-0930')), false);
  const removed = must((await dk.listSnapshots(store, '5550100'))['20261019-0930']);
  assert.deepStrictEqual([removed.status, removed.files], ['removed', []]);

  // Video mode: one 2-minute video per channel, recorded raw then finished into .mp4 + first-frame picture.
  await dk.saveCameraSettings(store, '5550100', 'u1', { ...CAM, mode: 'video', clockOffset: 5 });
  const calls: Array<Array<string | number | boolean | string[] | undefined>> = [];
  let partSecs: number[] = [];
  let finishSecs = 120;
  const videoRunner = fakeRunner({
    grabFrame: async (_cfg, query, out, o) => {
      calls.push([query, path.basename(out), o?.video]);
      fs.writeFileSync(out, 'raw');
    },
    clipSeconds: async () => (partSecs.length ? must(partSecs.shift()) : 120),
    finishClip: async (parts, out, poster) => {
      calls.push([
        'finish',
        parts.map((p) => path.basename(p)),
        path.basename(out),
        path.basename(poster),
      ]);
      fs.writeFileSync(out, 'mp4');
      fs.writeFileSync(poster, 'jpg');
      return finishSecs;
    },
  });
  assert.deepStrictEqual(
    await dk.runSnapshots(store, videoRunner, '5550100', dir, [], {
      now: ts + 600000,
      minute: '20261019-0940',
    }),
    { minutes: 1, done: 1, partial: 0, failed: 0, stopped: false },
  );
  assert.deepStrictEqual<unknown>(calls, [
    [
      '/cam/playback?channel=1&starttime=2026_10_19_09_40_05&endtime=2026_10_19_09_42_05',
      'ch1.new.rec0.mp4',
      120,
    ],
    ['finish', ['ch1.new.rec0.mp4'], 'ch1.new.mp4', 'ch1.new.jpg'],
    [
      '/cam/playback?channel=2&starttime=2026_10_19_09_40_05&endtime=2026_10_19_09_42_05',
      'ch2.new.rec0.mp4',
      120,
    ],
    ['finish', ['ch2.new.rec0.mp4'], 'ch2.new.mp4', 'ch2.new.jpg'],
  ]);
  assert.deepStrictEqual(
    must((await dk.listSnapshots(store, '5550100'))['20261019-0940']).files.sort(),
    ['ch1.mp4', 'ch2.mp4'],
  );
  assert.deepStrictEqual(fs.readdirSync(path.join(dir, 'snapshots', '20261019-0940')).sort(), [
    'ch1.jpg',
    'ch1.mp4',
    'ch2.jpg',
    'ch2.mp4',
  ]);
  calls.length = 0;
  s = must(
    await dk.refreshSnapshot(store, videoRunner, {
      phone: '5550100',
      dir,
      minute: '20261019-0940',
      file: 'ch2.mp4',
    }),
  );
  assert.deepStrictEqual(
    calls.map((c) => c.slice(0, 2)),
    [
      [
        '/cam/playback?channel=2&starttime=2026_10_19_09_40_05&endtime=2026_10_19_09_42_05',
        'ch2.new.rec0.mp4',
      ],
      ['finish', ['ch2.new.rec0.mp4']],
    ],
  );
  assert.strictEqual(s.status, 'done');
  assert.deepStrictEqual(fs.readdirSync(path.join(dir, 'snapshots', '20261019-0940')).sort(), [
    'ch1.jpg',
    'ch1.mp4',
    'ch2.jpg',
    'ch2.mp4',
  ]);

  // A stream that ends early: the rest is asked for from where it stopped, and the parts are joined.
  calls.length = 0;
  partSecs = [42.6, 50.2, 27.9];
  const resumeLog: string[] = [];
  await dk.refreshSnapshot(
    store,
    videoRunner,
    { phone: '5550100', dir, minute: '20261019-0940', file: 'ch1.mp4' },
    { log: (m) => resumeLog.push(m) },
  );
  assert.deepStrictEqual<unknown>(calls, [
    [
      '/cam/playback?channel=1&starttime=2026_10_19_09_40_05&endtime=2026_10_19_09_42_05',
      'ch1.new.rec0.mp4',
      120,
    ],
    [
      '/cam/playback?channel=1&starttime=2026_10_19_09_40_47&endtime=2026_10_19_09_42_05',
      'ch1.new.rec1.mp4',
      78,
    ],
    [
      '/cam/playback?channel=1&starttime=2026_10_19_09_41_37&endtime=2026_10_19_09_42_05',
      'ch1.new.rec2.mp4',
      28,
    ],
    [
      'finish',
      ['ch1.new.rec0.mp4', 'ch1.new.rec1.mp4', 'ch1.new.rec2.mp4'],
      'ch1.new.mp4',
      'ch1.new.jpg',
    ],
  ]);
  assert.deepStrictEqual(resumeLog, [
    'Gate 5550100: 20261019-0940/ch1.mp4: the recorder stopped after 42 s, asking for the rest',
    'Gate 5550100: 20261019-0940/ch1.mp4: the recorder stopped after 92 s, asking for the rest',
  ]);
  // A video still short after its resumes is asked for again; still short, the complete old video is kept.
  calls.length = 0;
  finishSecs = 7;
  const shortLog: string[] = [];
  await assert.rejects(
    dk.refreshSnapshot(
      store,
      videoRunner,
      { phone: '5550100', dir, minute: '20261019-0940', file: 'ch1.mp4' },
      { log: (m) => shortLog.push(m) },
    ),
    /sent only 7 s of 120 s/,
  );
  assert.strictEqual(calls.filter((c) => c[0] === 'finish').length, 2);
  assert.ok(
    shortLog.includes(
      'Gate 5550100: 20261019-0940/ch1.mp4: the recorder sent 7 s of 120 s, kept it, trying again',
    ),
  );
  assert.ok(
    shortLog.includes(
      'Gate 5550100: 20261019-0940/ch1.mp4: the recorder sent 7 s of 120 s, deleted it (not longer than the one kept)',
    ),
  );
  assert.deepStrictEqual(fs.readdirSync(path.join(dir, 'snapshots', '20261019-0940')).sort(), [
    'ch1.jpg',
    'ch1.mp4',
    'ch2.jpg',
    'ch2.mp4',
  ]);
  assert.deepStrictEqual(
    must((await dk.listSnapshots(store, '5550100'))['20261019-0940']).short,
    {},
  );
  // A video cut off by a crash (on disk, not in the log) is fetched again, not taken as a full one.
  fs.mkdirSync(path.join(dir, 'snapshots', '20261019-0942'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'snapshots', '20261019-0942', 'ch1.mp4'), 'cut off');
  await dk.runSnapshots(store, videoRunner, '5550100', dir, [], {
    now: ts + 600000,
    minute: '20261019-0942',
  });
  assert.strictEqual(
    must((await dk.listSnapshots(store, '5550100'))['20261019-0942']).short?.['ch1.mp4'],
    7,
  );
  assert.strictEqual(
    fs.readFileSync(path.join(dir, 'snapshots', '20261019-0942', 'ch1.mp4'), 'utf8'),
    'mp4',
  );
  // With no saved video, the longest partial one is kept and marked short; runs fetch it again, keeping it
  // unless a longer one comes, and a complete one clears the mark.
  fs.rmSync(path.join(dir, 'snapshots', '20261019-0940', 'ch2.mp4'));
  const shortRuns = [[7, 30], [12, 9], [120]];
  for (const [i, secsList] of shortRuns.entries()) {
    calls.length = 0;
    const list = [...secsList];
    const r = {
      ...videoRunner,
      finishClip: async (parts: string[], out: string, poster: string) => {
        await videoRunner.finishClip(parts, out, poster);
        return must(list.shift());
      },
    };
    const out = must(
      await dk.runSnapshots(store, r, '5550100', dir, [], {
        now: ts + 600000,
        minute: '20261019-0940',
      }),
    );
    const e = must((await dk.listSnapshots(store, '5550100'))['20261019-0940']);
    assert.deepStrictEqual(
      calls.filter((c) => c[0] !== 'finish').map((c) => c[1]),
      i
        ? ['ch2.new.rec0.mp4', 'ch2.new.rec0.mp4'].slice(0, secsList.length)
        : ['ch2.new.rec0.mp4', 'ch2.new.rec0.mp4'],
    );
    assert.deepStrictEqual(e.files.sort(), ['ch1.mp4', 'ch2.mp4']);
    assert.deepStrictEqual(e.short, i < 2 ? { 'ch2.mp4': 30 } : {});
    assert.strictEqual(out.partial, i < 2 ? 1 : 0);
    if (i < 2) assert.match(must(e.error), /sent only (30|12) s of 120 s/);
    assert.deepStrictEqual(fs.readdirSync(path.join(dir, 'snapshots', '20261019-0940')).sort(), [
      'ch1.jpg',
      'ch1.mp4',
      'ch2.jpg',
      'ch2.mp4',
    ]);
  }
  finishSecs = 120;
  // A gap in the recording (404 where the stream stopped) is skipped 5 s at a time (once each) until the recording
  // starts again; the gap counts toward the 2 minutes. The rest is asked for while each part brings video. No
  // recording at all is "No recording at this time".
  calls.length = 0;
  partSecs = [42, 30, 20, 20];
  const gapLog: string[] = [];
  const gapRunner: CameraRunner = {
    ...videoRunner,
    grabFrame: async (cfg, query, out, o) => {
      if (/09_40_(47|52)&/.test(query)) {
        calls.push([query, !!o?.once]);
        throw new Error('No recording at this time');
      }
      return videoRunner.grabFrame(cfg, query, out, o);
    },
  };
  s = must(
    await dk.refreshSnapshot(
      store,
      gapRunner,
      { phone: '5550100', dir, minute: '20261019-0940', file: 'ch1.mp4' },
      { log: (m) => gapLog.push(m) },
    ),
  );
  assert.deepStrictEqual<unknown>(calls, [
    [
      '/cam/playback?channel=1&starttime=2026_10_19_09_40_05&endtime=2026_10_19_09_42_05',
      'ch1.new.rec0.mp4',
      120,
    ],
    ['/cam/playback?channel=1&starttime=2026_10_19_09_40_47&endtime=2026_10_19_09_42_05', false],
    ['/cam/playback?channel=1&starttime=2026_10_19_09_40_52&endtime=2026_10_19_09_42_05', true],
    [
      '/cam/playback?channel=1&starttime=2026_10_19_09_40_57&endtime=2026_10_19_09_42_05',
      'ch1.new.rec3.mp4',
      68,
    ],
    [
      '/cam/playback?channel=1&starttime=2026_10_19_09_41_27&endtime=2026_10_19_09_42_05',
      'ch1.new.rec4.mp4',
      38,
    ],
    [
      '/cam/playback?channel=1&starttime=2026_10_19_09_41_47&endtime=2026_10_19_09_42_05',
      'ch1.new.rec5.mp4',
      18,
    ],
    [
      'finish',
      ['ch1.new.rec0.mp4', 'ch1.new.rec3.mp4', 'ch1.new.rec4.mp4', 'ch1.new.rec5.mp4'],
      'ch1.new.mp4',
      'ch1.new.jpg',
    ],
  ]);
  assert.deepStrictEqual(gapLog, [
    'Gate 5550100: 20261019-0940/ch1.mp4: the recorder stopped after 42 s, asking for the rest',
    'Gate 5550100: 20261019-0940/ch1.mp4: no recording from +42 s to +52 s, skipped it',
    'Gate 5550100: 20261019-0940/ch1.mp4: the recorder stopped after 82 s, asking for the rest',
    'Gate 5550100: 20261019-0940/ch1.mp4: the recorder stopped after 102 s, asking for the rest',
  ]);
  assert.deepStrictEqual([s.status, s.short], ['done', {}]);
  calls.length = 0;
  const noRecRunner: CameraRunner = {
    ...videoRunner,
    grabFrame: async (_cfg, query) => {
      calls.push([query]);
      throw new Error('No recording at this time');
    },
  };
  await assert.rejects(
    dk.refreshSnapshot(store, noRecRunner, {
      phone: '5550100',
      dir,
      minute: '20261019-0940',
      file: 'ch1.mp4',
    }),
    /No recording at this time/,
  );
  assert.strictEqual(calls.length, 23);
  // A failed resume joins what was saved; no video at all is an error.
  calls.length = 0;
  partSecs = [42];
  const failRunner: CameraRunner = {
    ...videoRunner,
    grabFrame: async (cfg, query, out, o) => {
      if (calls.length) throw new Error('Camera bridge exited (code 1)');
      return videoRunner.grabFrame(cfg, query, out, o);
    },
  };
  await dk.refreshSnapshot(store, failRunner, {
    phone: '5550100',
    dir,
    minute: '20261019-0940',
    file: 'ch1.mp4',
  });
  assert.deepStrictEqual(must(calls.at(-1))[1], ['ch1.new.rec0.mp4']);
  calls.length = 0;
  partSecs = [0.4];
  await dk.refreshSnapshot(store, videoRunner, {
    phone: '5550100',
    dir,
    minute: '20261019-0940',
    file: 'ch1.mp4',
  }); // asked again from the start
  assert.deepStrictEqual(must(calls.at(-1))[1], ['ch1.new.rec1.mp4']);
  assert.strictEqual(
    must(calls[1])[0],
    '/cam/playback?channel=1&starttime=2026_10_19_09_40_05&endtime=2026_10_19_09_42_05',
  );
  partSecs = [0.4, 0.4, 0.4];
  await assert.rejects(
    dk.refreshSnapshot(store, videoRunner, {
      phone: '5550100',
      dir,
      minute: '20261019-0940',
      file: 'ch1.mp4',
    }),
    /sent no video/,
  );
  assert.deepStrictEqual(fs.readdirSync(path.join(dir, 'snapshots', '20261019-0940')).sort(), [
    'ch1.jpg',
    'ch1.mp4',
    'ch2.jpg',
    'ch2.mp4',
  ]);
});

test('cameras: finishClip turns a recorded fragmented MP4 into .mp4 (hvc1) and a first-frame picture (ffmpeg)', async (t) => {
  const ffmpeg = dk.ffmpegCommand();
  if (cp.spawnSync(ffmpeg, ['-version']).status !== 0)
    return t.skip('no ffmpeg (bundled or on the PATH)');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-clip-'));
  const record = (secs: number, file: string) =>
    cp.execFileSync(ffmpeg, [
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      `testsrc=duration=${secs}:size=320x240:rate=10`,
      '-c:v',
      'libx265',
      '-x265-params',
      'log-level=error',
      '-f',
      'mp4',
      '-movflags',
      '+frag_keyframe+empty_moov',
      path.join(dir, file),
    ]);
  record(3, 'ch1.rec0.mp4');
  record(2, 'ch1.rec1.mp4');
  const runner = dk.createCameraRunner();
  assert.ok(Math.abs((await runner.clipSeconds(path.join(dir, 'ch1.rec0.mp4'))) - 3) < 0.5);
  const secs = await runner.finishClip(
    [path.join(dir, 'ch1.rec0.mp4'), path.join(dir, 'ch1.rec1.mp4')],
    path.join(dir, 'ch1.mp4'),
    path.join(dir, 'ch1.jpg'),
  );
  assert.ok(secs > 4.5 && secs < 5.5, `joined duration ${secs}`);
  assert.ok(
    fs.statSync(path.join(dir, 'ch1.mp4')).size > 0 &&
      fs.statSync(path.join(dir, 'ch1.jpg')).size > 0,
  );
  assert.match(
    cp.spawnSync(ffmpeg, ['-hide_banner', '-i', path.join(dir, 'ch1.mp4')]).stderr.toString(),
    /hevc .*hvc1/,
  );
  assert.strictEqual(fs.existsSync(path.join(dir, 'ch1.mp4.parts.txt')), false);
  record(0.5, 'ch2.rec0.mp4');
  await assert.rejects(
    runner.finishClip(
      [path.join(dir, 'ch2.rec0.mp4')],
      path.join(dir, 'ch2.mp4'),
      path.join(dir, 'ch2.jpg'),
    ),
    /sent no video/,
  );
  assert.strictEqual(fs.existsSync(path.join(dir, 'ch2.mp4')), false);
  await assert.rejects(
    runner.finishClip(
      [path.join(dir, 'missing.mp4')],
      path.join(dir, 'x.mp4'),
      path.join(dir, 'x.jpg'),
    ),
    /Could not save the video/,
  );
  assert.strictEqual(fs.existsSync(path.join(dir, 'x.mp4')), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test(
  'a lost idle database connection is logged, not thrown (it would end the server)',
  withStore(async (store, dir) => {
    await dk.configureLogging({ logsDir: dir, toConsole: false });
    try {
      store.pool.emit('error', new Error('terminating connection due to administrator command'));
    } finally {
      await dk.closeLogging();
    }
    const line = must(
      fs
        .readFileSync(path.join(dir, dk.LOG_FILE), 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as { level: string; message: string })[0],
    );
    assert.deepStrictEqual(
      [line.level, line.message],
      ['error', 'Database connection lost: terminating connection due to administrator command'],
    );
    assert.strictEqual(must(await dk.one<{ x: number }>(store, 'SELECT 1 AS x')).x, 1);
  }),
);

test(
  'log: JSON lines with the context, secrets replaced, rotated when too big',
  withDir(async (dir) => {
    await dk.configureLogging({ logsDir: dir, toConsole: false, maxBytes: 600, maxFiles: 2 });
    try {
      await withContext({ requestId: 'r1', user: 'alice' }, async () => {
        dk.logger('gate')
          .error`Gate ${'5550100'}: failed for bob@example.com with dkg_0123456789ab_${'x'.repeat(30)} via rtsp://admin:pw@10.0.0.1/a`;
        dk.logger('api').info('Key created', {
          password: 'hunter2',
          masterCode: '1234',
          name: 'script',
        });
      });
    } finally {
      await dk.closeLogging();
    }
    const lines = fs
      .readFileSync(path.join(dir, dk.LOG_FILE), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    assert.deepStrictEqual(
      lines.map(({ time: _time, ...rest }) => rest),
      [
        {
          level: 'error',
          category: 'doorking.gate',
          requestId: 'r1',
          user: 'alice',
          message:
            'Gate 5550100: failed for REDACTED@EMAIL.ADDRESS with dkg_[API key] via rtsp://[login]@10.0.0.1/a',
        },
        {
          level: 'info',
          category: 'doorking.api',
          requestId: 'r1',
          user: 'alice',
          message: 'Key created',
          name: 'script',
        },
      ],
    );
    await dk.configureLogging({ logsDir: dir, toConsole: false, maxBytes: 600, maxFiles: 2 });
    try {
      for (let i = 0; i < 20; i++) dk.logger('server').info`${'x'.repeat(100)}`;
    } finally {
      await dk.closeLogging();
    }
    assert.ok(fs.existsSync(path.join(dir, `${dk.LOG_FILE}.1`)), 'rotated');
    assert.ok(!fs.existsSync(path.join(dir, `${dk.LOG_FILE}.3`)), 'at most maxFiles old files');
  }),
);

test('A-8: integer validators reject malformed inputs with HTTP 400', () => {
  const is400 = (err: unknown): boolean =>
    err instanceof Error && 'status' in err && err.status === 400;
  const cases: Array<[string, () => unknown, unknown]> = [
    ['bodyInt valid', () => dk.bodyInt(5, 'n', { min: 1, max: 10 }), 5],
    ['optionalBodyInt undefined', () => dk.optionalBodyInt(undefined, 'n', 7), 7],
    ['optionalBodyInt null', () => dk.optionalBodyInt(null, 'n', 7), 7],
    ['optionalBodyInt valid', () => dk.optionalBodyInt(3, 'n', 7, { min: 1, max: 5 }), 3],
    ['queryInt absent', () => dk.queryInt(undefined, 'q', { fallback: 50 }), 50],
    ['queryInt empty', () => dk.queryInt('', 'q', { fallback: 50 }), 50],
    ['queryInt valid', () => dk.queryInt(' 12 ', 'q', { min: 1, max: 20 }), 12],
    ['paramInt valid', () => dk.paramInt('0', 'p', { min: 0, max: 18 }), 0],
    ['paramInt negative allowed', () => dk.paramInt('-2', 'p', { min: -5, max: 5 }), -2],
  ];
  for (const [label, fn, expected] of cases) {
    assert.strictEqual(fn(), expected, label);
  }
  const badCases: Array<[string, () => unknown]> = [
    ['bodyInt string', () => dk.bodyInt('5', 'n')],
    ['bodyInt float', () => dk.bodyInt(1.5, 'n')],
    ['bodyInt bool', () => dk.bodyInt(true, 'n')],
    ['bodyInt null', () => dk.bodyInt(null, 'n')],
    ['bodyInt NaN', () => dk.bodyInt(Number.NaN, 'n')],
    ['bodyInt out of range', () => dk.bodyInt(11, 'n', { min: 1, max: 10 })],
    ['optionalBodyInt string', () => dk.optionalBodyInt('3', 'n', 7)],
    ['optionalBodyInt bool', () => dk.optionalBodyInt(false, 'n', 7)],
    ['queryInt alpha', () => dk.queryInt('abc', 'q', { fallback: 50 })],
    ['queryInt float', () => dk.queryInt('1.5', 'q', { fallback: 50 })],
    ['queryInt non-string', () => dk.queryInt(5, 'q', { fallback: 50 })],
    ['queryInt out of range', () => dk.queryInt('99', 'q', { min: 1, max: 10 })],
    ['paramInt negative disallowed', () => dk.paramInt('-1', 'p', { min: 0 })],
    ['paramInt alpha', () => dk.paramInt('abc', 'p')],
    ['paramInt non-string', () => dk.paramInt(1, 'p')],
    ['paramInt out of range', () => dk.paramInt('19', 'p', { min: 0, max: 18 })],
  ];
  for (const [label, fn] of badCases) {
    assert.throws(fn, is400, label);
  }
});

test(
  'W2A1-11: expired snapshot lease reclaimed by another worker cannot be overwritten (bulk, single-minute, refresh)',
  withStore(async (store, dir) => {
    const phone = '5550100';
    const bulkMinute = '20261019-0956';
    const singleMinute = '20261019-0957';
    const ts = new Date(2026, 9, 19, 9, 56, 0).getTime();
    await dk.createUser(store, {
      username: 'user1',
      password: 'user1-password-123',
      createdBy: 't',
    });
    await dk.registerGate(store, GATE_A, 'user1');
    await dk.saveCameraSettings(store, phone, 'u1', {
      ...CAM,
      channels: [{ channel: 1, name: 'Gate' }],
      frames: 1,
      clockOffset: 0,
    });

    type CameraRunner = ReturnType<typeof dk.createCameraRunner>;
    const makePausedRunner = () => {
      const entered = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      const runner: CameraRunner = {
        grabFrame: async (_cfg, _query, out) => {
          entered.resolve();
          await gate.promise;
          fs.writeFileSync(out, 'stale-bytes');
        },
        clipSeconds: async () => 0,
        finishClip: async () => 0,
        liveStream: async () => {},
        stopAll: () => {},
        running: () => 0,
      };
      return { runner, entered: entered.promise, release: gate.resolve };
    };

    const waitEntered = (entered: Promise<void>, runPromise: Promise<unknown>) =>
      Promise.race([
        entered,
        runPromise.then(
          () => {
            throw new Error('run exited before entering grabFrame');
          },
          (err: unknown) => {
            throw err;
          },
        ),
      ]);

    const expireAndReclaim = async (
      targetMinute: string,
      workerB: string,
      error: string | null,
    ) => {
      await dk.run(
        store,
        `UPDATE snapshots SET locked_until = now() - interval '1 second' WHERE phone = $1 AND minute = $2`,
        [phone, targetMinute],
      );
      assert.strictEqual(await dk.claimSnapshotLease(store, phone, targetMinute, workerB), true);
      const targetDir = path.join(dir, 'snapshots', targetMinute);
      fs.mkdirSync(targetDir, { recursive: true });
      fs.writeFileSync(path.join(targetDir, 'ch1-00.jpg'), 'winner-bytes');
      assert.strictEqual(
        await dk.recordSnapshotWithLease(store, phone, targetMinute, workerB, {
          status: 'done',
          files: ['ch1-00.jpg'],
          error,
        }),
        true,
      );
    };

    const assertWinnerFile = (targetMinute: string) => {
      const served = must(dk.snapshotFile(dir, targetMinute, 'ch1-00.jpg'));
      assert.strictEqual(fs.readFileSync(served, 'utf8'), 'winner-bytes');
      const entries = fs.readdirSync(path.join(dir, 'snapshots', targetMinute));
      assert.deepStrictEqual(
        entries.filter((name) => name.startsWith('.stage-')),
        [],
      );
    };

    // 1. Bulk runSnapshots: stale worker discards result without overwriting worker B's row.
    const bulkPaused = makePausedRunner();
    const bulkLogs: string[] = [];
    const bulkPromise = dk.runSnapshots(
      store,
      bulkPaused.runner,
      phone,
      dir,
      [{ ts, access: 'Admit' }],
      {
        now: ts + 600_000,
        workerId: 'bulk-worker-a',
        log: (m) => bulkLogs.push(m),
      },
    );
    await waitEntered(bulkPaused.entered, bulkPromise);
    await expireAndReclaim(bulkMinute, 'bulk-worker-b', 'from-bulk-b');
    bulkPaused.release();
    const bulkOut = must(await bulkPromise);
    assert.deepStrictEqual(bulkOut, {
      minutes: 1,
      done: 0,
      partial: 0,
      failed: 0,
      stopped: false,
    });
    assert.ok(bulkLogs.some((m) => m.includes('lease lost; discarded snapshot result')));
    const afterBulk = must(await dk.listSnapshots(store, phone))[bulkMinute];
    assert.deepStrictEqual(
      [afterBulk?.status, afterBulk?.error, afterBulk?.files],
      ['done', 'from-bulk-b', ['ch1-00.jpg']],
    );
    assertWinnerFile(bulkMinute);

    // 2. Single-minute runSnapshots: invalid minute leaves no pending row; leased minute throws 409;
    //    stale worker discards result without overwriting worker B's row.
    await assert.rejects(
      dk.runSnapshots(store, bulkPaused.runner, phone, dir, [], {
        now: ts + 600_000,
        minute: 'not-a-minute',
      }),
      /Not a transaction minute/,
    );
    assert.strictEqual((await dk.listSnapshots(store, phone))['not-a-minute'], undefined);

    assert.strictEqual(
      await dk.claimSnapshotLease(store, phone, singleMinute, 'other-holder'),
      true,
    );
    await assert.rejects(
      dk.runSnapshots(store, bulkPaused.runner, phone, dir, [], {
        now: ts + 600_000,
        minute: singleMinute,
        workerId: 'blocked-single',
      }),
      (err: Error & { status?: number }) => err.status === 409,
    );
    const bulkSkipLogs: string[] = [];
    const skippedOut = must(
      await dk.runSnapshots(
        store,
        bulkPaused.runner,
        phone,
        dir,
        [{ ts: ts + 60_000, access: 'Admit' }],
        {
          now: ts + 600_000,
          workerId: 'skipped-bulk',
          log: (m) => bulkSkipLogs.push(m),
        },
      ),
    );
    assert.deepStrictEqual(skippedOut.done, 0);
    assert.ok(bulkSkipLogs.some((m) => m.includes('skipped (leased by another worker)')));
    await dk.releaseSnapshotLease(store, phone, singleMinute, 'other-holder');

    const singlePaused = makePausedRunner();
    const singlePromise = dk.runSnapshots(store, singlePaused.runner, phone, dir, [], {
      now: ts + 600_000,
      minute: singleMinute,
      workerId: 'single-worker-a',
    });
    await waitEntered(singlePaused.entered, singlePromise);
    await expireAndReclaim(singleMinute, 'single-worker-b', 'from-single-b');
    singlePaused.release();
    const singleOut = must(await singlePromise);
    assert.deepStrictEqual(singleOut, {
      minutes: 1,
      done: 0,
      partial: 0,
      failed: 0,
      stopped: false,
    });
    const afterSingle = must(await dk.listSnapshots(store, phone))[singleMinute];
    assert.deepStrictEqual(
      [afterSingle?.status, afterSingle?.error, afterSingle?.files],
      ['done', 'from-single-b', ['ch1-00.jpg']],
    );
    assertWinnerFile(singleMinute);

    // 3. refreshSnapshot: stale worker cannot overwrite worker B's row (throws 409).
    const refreshPaused = makePausedRunner();
    const refreshPromise = dk.refreshSnapshot(
      store,
      refreshPaused.runner,
      { phone, dir, minute: singleMinute, file: 'ch1-00.jpg' },
      { workerId: 'refresh-worker-a' },
    );
    await waitEntered(refreshPaused.entered, refreshPromise);
    await expireAndReclaim(singleMinute, 'refresh-worker-b', 'from-refresh-b');
    refreshPaused.release();
    await assert.rejects(refreshPromise, (err: Error & { status?: number }) => err.status === 409);
    const afterRefresh = must(await dk.listSnapshots(store, phone))[singleMinute];
    assert.deepStrictEqual(
      [afterRefresh?.status, afterRefresh?.error, afterRefresh?.files],
      ['done', 'from-refresh-b', ['ch1-00.jpg']],
    );
    assertWinnerFile(singleMinute);
  }),
);
