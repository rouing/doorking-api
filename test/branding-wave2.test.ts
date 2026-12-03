// Tests for Wave 2: Per-gate custom logo branding, opaque token serving, dynamic sign-in branding, and email CID logos.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import pg from 'pg';
import * as dk from '../index.ts';
import { Application } from '../web/app.ts';

function testConnection() {
  if (process.env.TEST_DATABASE_URL) return { connectionString: process.env.TEST_DATABASE_URL };
  try {
    const { database } = dk.loadConfig({ args: [] });
    return dk.connectionSettings(database, database.testName);
  } catch {
    const raw = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '..', 'config.json'), 'utf8')) as { database?: Record<string, unknown> };
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-testdb-'));
    try {
      const f = path.join(tmp, 'config.json');
      fs.writeFileSync(f, JSON.stringify({ database: raw.database || {} }), { mode: 0o600 });
      const { database } = dk.loadConfig({ file: f, env: {}, args: [] });
      return dk.connectionSettings(database, database.testName);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
}
const TEST_DB = testConnection();
const GATE_A = { phoneNumber: '5550100', masterCode: '1234', dksUser: 'DKS1', dksPassword: 'pw1' };
const GATE_B = { phoneNumber: '5550200', masterCode: '5678', dksUser: 'DKS2', dksPassword: 'pw2' };
const PW = 'StrongPass!1234';

// Valid 1x1 red PNG (real zlib stream + valid CRC32 chunks so ffmpeg can decode it cleanly too).
const VALID_PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

// Valid 1x1 lossless WebP (VP8L).
const VALID_WEBP_VP8L_1X1 = Buffer.from(
  'UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=',
  'base64',
);

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 4, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}

function makeSyntheticPng(width: number, height: number): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const idat = zlib.deflateSync(Buffer.from([0, 255, 0, 0]));
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
}

function makeSyntheticJpeg(width: number, height: number): Buffer {
  // SOI + APP0 (JFIF, 16 bytes) + SOF0 (11 bytes) + EOI
  const app0 = Buffer.from([
    0xff, 0xe0, 0x00, 0x10,
    0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
  ]);
  const sof0 = Buffer.alloc(13);
  sof0[0] = 0xff;
  sof0[1] = 0xc0;
  sof0.writeUInt16BE(11, 2);
  sof0[4] = 8;
  sof0.writeUInt16BE(height, 5);
  sof0.writeUInt16BE(width, 7);
  sof0[9] = 1;
  sof0[10] = 1;
  sof0[11] = 0x11;
  sof0[12] = 0;
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof0, Buffer.from([0xff, 0xd9])]);
}

function makeSyntheticWebpVp8x(width: number, height: number): Buffer {
  const payload = Buffer.alloc(10);
  const w = width - 1;
  const h = height - 1;
  payload[4] = w & 0xff;
  payload[5] = (w >> 8) & 0xff;
  payload[6] = (w >> 16) & 0xff;
  payload[7] = h & 0xff;
  payload[8] = (h >> 8) & 0xff;
  payload[9] = (h >> 16) & 0xff;
  const header = Buffer.alloc(20);
  header.write('RIFF', 0, 4, 'ascii');
  header.writeUInt32LE(22, 4);
  header.write('WEBP', 8, 4, 'ascii');
  header.write('VP8X', 12, 4, 'ascii');
  header.writeUInt32LE(10, 16);
  return Buffer.concat([header, payload]);
}

function makeSyntheticWebpVp8Lossy(width: number, height: number): Buffer {
  const payload = Buffer.alloc(10);
  payload[0] = 0x00; // keyframe
  payload[3] = 0x9d;
  payload[4] = 0x01;
  payload[5] = 0x2a;
  payload.writeUInt16LE(width & 0x3fff, 6);
  payload.writeUInt16LE(height & 0x3fff, 8);
  const header = Buffer.alloc(20);
  header.write('RIFF', 0, 4, 'ascii');
  header.writeUInt32LE(22, 4);
  header.write('WEBP', 8, 4, 'ascii');
  header.write('VP8 ', 12, 4, 'ascii');
  header.writeUInt32LE(10, 16);
  return Buffer.concat([header, payload]);
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function withStore(fn: (store: dk.Store) => Promise<void>) {
  return async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-wave2-store-'));
    const schema = `t_${crypto.randomBytes(6).toString('hex')}`;
    const store = await dk.openStore({
      connection: TEST_DB,
      keyFile: path.join(dir, 'key'),
      schema,
    });
    try {
      await fn(store);
    } finally {
      await store.pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await dk.closeStore(store);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

function withServer(
  fn: (ctx: {
    store: dk.Store;
    call: (
      method: string,
      url: string,
      opts?: { body?: Record<string, unknown>; cookie?: string; headers?: Record<string, string> },
    ) => Promise<{ status: number; body: Record<string, unknown>; raw: Buffer; headers: Record<string, string> }>;
  }) => Promise<void>,
) {
  return async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-wave2-app-'));
    const schema = `t_${crypto.randomBytes(6).toString('hex')}`;
    const port = await freePort();
    const file = path.join(dir, 'config.json');
    fs.writeFileSync(file, JSON.stringify({
      server: { port, publicHost: 'gate.example.com' },
      paths: { media: path.join(dir, 'media'), logs: path.join(dir, 'logs') },
    }), { mode: 0o600 });
    const config = dk.loadConfig({ file, env: {}, args: [] });
    const app = new Application({
      config,
      cameras: dk.createCameraRunner({}),
      storeOptions: { connection: TEST_DB, keyFile: path.join(dir, 'key'), schema },
      mailer: null,
    });
    const origLog = console.log;
    console.log = () => {};
    try { await app.start(); } finally { console.log = origLog; }
    const store = app.db();

    const call = (
      method: string,
      reqUrl: string,
      opts: { body?: Record<string, unknown>; cookie?: string; headers?: Record<string, string> } = {},
    ): Promise<{ status: number; body: Record<string, unknown>; raw: Buffer; headers: Record<string, string> }> =>
      new Promise((resolve, reject) => {
        const payload = opts.body === undefined ? null : JSON.stringify(opts.body);
        const headers: Record<string, string | number> = {
          Host: 'gate.example.com',
          Origin: 'https://gate.example.com',
          ...opts.headers,
        };
        if (opts.cookie) headers.Cookie = opts.cookie;
        if (payload !== null) {
          headers['Content-Type'] = 'application/json';
          headers['Content-Length'] = Buffer.byteLength(payload);
        }
        const req = http.request({ host: '127.0.0.1', port, method, path: reqUrl, headers }, (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => { chunks.push(chunk); });
          res.on('end', () => {
            const raw = Buffer.concat(chunks);
            const resHeaders: Record<string, string> = {};
            for (const [k, v] of Object.entries(res.headers)) {
              resHeaders[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v ?? '');
            }
            let parsed: Record<string, unknown> = {};
            if ((resHeaders['content-type'] || '').includes('application/json') && raw.length > 0) {
              parsed = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
            }
            resolve({ status: res.statusCode || 0, body: parsed, raw, headers: resHeaders });
          });
        });
        req.on('error', reject);
        if (payload !== null) req.write(payload);
        req.end();
      });

    try {
      await fn({ store, call });
    } finally {
      await app.stop();
      const client = new pg.Client(TEST_DB);
      await client.connect();
      try { await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); } finally { await client.end(); }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

describe('Wave 2 branding validation & normalization', () => {
  test('accepts valid PNG, JPEG, and WebP (VP8L/VP8X/VP8 ) binaries and parses dimensions', () => {
    assert.deepStrictEqual(dk.validateLogoBinary(VALID_PNG_1X1, 'image/png'), { mime: 'image/png', width: 1, height: 1 });
    assert.deepStrictEqual(dk.validateLogoBinary(makeSyntheticJpeg(120, 64), 'image/jpeg'), { mime: 'image/jpeg', width: 120, height: 64 });
    assert.deepStrictEqual(dk.validateLogoBinary(VALID_WEBP_VP8L_1X1, 'image/webp'), { mime: 'image/webp', width: 1, height: 1 });
    assert.deepStrictEqual(dk.validateLogoBinary(makeSyntheticWebpVp8x(320, 180), 'image/webp'), { mime: 'image/webp', width: 320, height: 180 });
    assert.deepStrictEqual(dk.validateLogoBinary(makeSyntheticWebpVp8Lossy(200, 100), 'image/webp'), { mime: 'image/webp', width: 200, height: 100 });
  });

  test('rejects magic-byte/MIME mismatches, SVG XSS payloads, >512 KB files, and dimension bombs', () => {
    assert.throws(() => dk.validateLogoBinary(VALID_PNG_1X1, 'image/jpeg'), { status: 400 });
    assert.throws(() => dk.validateLogoBinary(makeSyntheticJpeg(10, 10), 'image/png'), { status: 400 });
    assert.throws(() => dk.validateLogoBinary(VALID_WEBP_VP8L_1X1, 'image/png'), { status: 400 });

    const svgPayload = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>');
    assert.throws(() => dk.validateLogoBinary(svgPayload, 'image/svg+xml'), { status: 400 });
    assert.throws(() => dk.validateLogoBinary(svgPayload, 'image/png'), { status: 400 });

    const oversized = Buffer.concat([VALID_PNG_1X1, Buffer.alloc(dk.MAX_LOGO_BYTES + 1)]);
    assert.throws(() => dk.validateLogoBinary(oversized, 'image/png'), { status: 413 });
    assert.throws(() => dk.validateLogoBinary(Buffer.alloc(0), 'image/png'), { status: 400 });

    // Dimension > 4096 and total pixels > 8_000_000
    assert.throws(() => dk.validateLogoBinary(makeSyntheticPng(4097, 10), 'image/png'), { status: 400 });
    assert.throws(() => dk.validateLogoBinary(makeSyntheticPng(3000, 3000), 'image/png'), { status: 400 });
    assert.throws(() => dk.validateLogoBinary(makeSyntheticJpeg(4097, 10), 'image/jpeg'), { status: 400 });
    assert.throws(() => dk.validateLogoBinary(makeSyntheticWebpVp8x(4097, 10), 'image/webp'), { status: 400 });
  });

  test('normalizes valid PNG/WebP via ffmpeg when present and falls back cleanly when ffmpeg is missing', async () => {
    const normalized = await dk.normalizeLogoToPng(VALID_WEBP_VP8L_1X1, 'image/webp');
    assert.ok(normalized.bytes.length > 0);
    assert.ok(normalized.mime === 'image/png' || normalized.mime === 'image/webp');
    if (normalized.mime === 'image/png') {
      assert.strictEqual(normalized.bytes[0], 0x89);
      assert.strictEqual(normalized.bytes.toString('ascii', 1, 4), 'PNG');
    }

    const fallback = await dk.normalizeLogoToPng(VALID_WEBP_VP8L_1X1, 'image/webp', '/nonexistent/dk-missing-ffmpeg');
    assert.strictEqual(fallback.mime, 'image/webp');
    assert.deepStrictEqual(fallback.bytes, VALID_WEBP_VP8L_1X1);
  });

  test('validates branding slugs strictly', () => {
    assert.strictEqual(dk.normalizeLogoSlug(null), null);
    assert.strictEqual(dk.normalizeLogoSlug(undefined), null);
    assert.strictEqual(dk.normalizeLogoSlug('   '), null);
    assert.strictEqual(dk.normalizeLogoSlug('  Oak-Ridge-1 '), 'oak-ridge-1');
    assert.throws(() => dk.normalizeLogoSlug('-leading-hyphen'), { status: 400 });
    assert.throws(() => dk.normalizeLogoSlug('has_underscore'), { status: 400 });
    assert.throws(() => dk.normalizeLogoSlug('a'.repeat(65)), { status: 400 });
  });
});

describe('Wave 2 HTTP endpoints, dynamic sign-in branding & email CID embedding', () => {
  test('logo CRUD enforces admin + step-up, rotates tokens, serves immutable public asset, and cascades on delete-data', withServer(async ({ store, call }) => {
    await dk.createUser(store, { username: 'admin', password: PW, email: 'admin@example.com', createdBy: 'setup', mustChangePassword: false });
    await dk.createUser(store, { username: 'editor', password: PW, email: 'editor@example.com', createdBy: 'admin', mustChangePassword: false });
    await dk.createUser(store, { username: 'resident1', password: PW, email: 'res@example.com', createdBy: 'admin', mustChangePassword: false });
    await dk.registerGate(store, GATE_A, 'admin');
    await dk.registerGate(store, GATE_B, 'admin');
    await dk.setPrefs(store, GATE_A.phoneNumber, { gateConfig: { siteName: 'Oakridge Condos' } });
    await dk.setPrefs(store, GATE_B.phoneNumber, { gateConfig: { siteName: 'Pinehurst HOA' } });
    await dk.grantAccess(store, GATE_A.phoneNumber, 'editor', 'editor', 'admin');

    const weakAdminCookie = `sid=${await dk.createSession(store, 'admin')}`;
    const strongAdminCookie = `sid=${await dk.createSession(store, 'admin', { strong: true })}`;
    const strongEditorCookie = `sid=${await dk.createSession(store, 'editor', { strong: true })}`;

    const pngB64 = VALID_PNG_1X1.toString('base64');

    // Editor gets 403 even with a strong session.
    const edRes = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/logo`, {
      cookie: strongEditorCookie,
      body: { data: pngB64, contentType: 'image/png', slug: 'oakridge' },
    });
    assert.strictEqual(edRes.status, 403);

    // Admin without step-up gets 403 { stepUp: true }.
    const weakRes = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/logo`, {
      cookie: weakAdminCookie,
      body: { data: pngB64, contentType: 'image/png', slug: 'oakridge' },
    });
    assert.strictEqual(weakRes.status, 403);
    assert.strictEqual(weakRes.body.stepUp, true);

    // Settings update before any logo exists -> 404.
    const noLogoSettings = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/logo/settings`, {
      cookie: strongAdminCookie,
      body: { logoMode: 'replace_name' },
    });
    assert.strictEqual(noLogoSettings.status, 404);

    // Admin with step-up uploads Gate A logo.
    const up1 = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/logo`, {
      cookie: strongAdminCookie,
      body: { data: pngB64, contentType: 'image/png', logoMode: 'with_name', slug: 'Oakridge' },
    });
    assert.strictEqual(up1.status, 200);
    assert.strictEqual(up1.body.ok, true);
    assert.strictEqual(up1.body.logoMode, 'with_name');
    assert.strictEqual(up1.body.logoSlug, 'oakridge');
    assert.match(String(up1.body.logoUrl), /^\/api\/branding\/[0-9a-f]{32}$/);
    const url1 = String(up1.body.logoUrl);

    // Unauthenticated GET /api/branding/:token returns PNG + strict security & immutable cache headers.
    const asset1 = await call('GET', url1);
    assert.strictEqual(asset1.status, 200);
    assert.strictEqual(asset1.headers['content-type'], 'image/png');
    assert.strictEqual(asset1.headers['x-content-type-options'], 'nosniff');
    assert.strictEqual(asset1.headers['cross-origin-resource-policy'], 'same-origin');
    assert.strictEqual(asset1.headers['content-security-policy'], "default-src 'none'; sandbox");
    assert.strictEqual(asset1.headers['cache-control'], 'public, max-age=31536000, immutable');
    assert.strictEqual(asset1.raw[0], 0x89);
    assert.strictEqual(asset1.raw.toString('ascii', 1, 4), 'PNG');

    // GET /api/gates returns logoUrl, logoMode, logoSlug cleanly (batch lookup).
    const gatesRes = await call('GET', '/api/gates', { cookie: strongAdminCookie });
    assert.strictEqual(gatesRes.status, 200);
    const gates = gatesRes.body.gates as Array<Record<string, unknown>>;
    const gateAInfo = gates.find((g) => g.phoneNumber === GATE_A.phoneNumber)!;
    const gateBInfo = gates.find((g) => g.phoneNumber === GATE_B.phoneNumber)!;
    assert.strictEqual(gateAInfo.logoUrl, url1);
    assert.strictEqual(gateAInfo.logoMode, 'with_name');
    assert.strictEqual(gateAInfo.logoSlug, 'oakridge');
    assert.strictEqual(gateBInfo.logoUrl, null);
    assert.strictEqual(gateBInfo.logoMode, 'with_name');
    assert.strictEqual(gateBInfo.logoSlug, null);

    // Re-uploading rotates token (old token 404, new token 200) and preserves slug/logoMode when omitted.
    const up2 = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/logo`, {
      cookie: strongAdminCookie,
      body: { data: pngB64, contentType: 'image/png' },
    });
    assert.strictEqual(up2.status, 200);
    const url2 = String(up2.body.logoUrl);
    assert.notStrictEqual(url2, url1);
    assert.strictEqual(up2.body.logoSlug, 'oakridge');
    assert.strictEqual(up2.body.logoMode, 'with_name');
    assert.strictEqual((await call('GET', url1)).status, 404);
    assert.strictEqual((await call('GET', url2)).status, 200);

    // Update settings (mode + slug), and verify slug conflict across Gate B returns 409.
    const setRes = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/logo/settings`, {
      cookie: strongAdminCookie,
      body: { logoMode: 'replace_name', slug: 'oak-entry' },
    });
    assert.strictEqual(setRes.status, 200);
    assert.strictEqual(setRes.body.logoMode, 'replace_name');
    assert.strictEqual(setRes.body.logoSlug, 'oak-entry');

    const conflictRes = await call('PUT', `/api/gates/${GATE_B.phoneNumber}/logo`, {
      cookie: strongAdminCookie,
      body: { data: pngB64, contentType: 'image/png', slug: 'oak-entry' },
    });
    assert.strictEqual(conflictRes.status, 409);

    // Upload Gate B with a distinct slug, then verify ON DELETE CASCADE via POST /api/gates/:phone/delete-data.
    const upB = await call('PUT', `/api/gates/${GATE_B.phoneNumber}/logo`, {
      cookie: strongAdminCookie,
      body: { data: pngB64, contentType: 'image/png', slug: 'pinehurst' },
    });
    assert.strictEqual(upB.status, 200);
    const urlB = String(upB.body.logoUrl);
    assert.strictEqual((await call('GET', urlB)).status, 200);

    const delData = await call('POST', `/api/gates/${GATE_B.phoneNumber}/delete-data`, {
      cookie: strongAdminCookie,
      body: { confirm: true },
    });
    assert.strictEqual(delData.status, 200);
    assert.strictEqual(await dk.getGateLogoMeta(store, GATE_B.phoneNumber), null);
    assert.strictEqual((await call('GET', urlB)).status, 404);

    // Also verify pure SQL ON DELETE CASCADE directly on managed_gates.
    await dk.registerGate(store, GATE_B, 'admin');
    await dk.upsertGateLogo(store, GATE_B.phoneNumber, { mime: 'image/png', bytes: VALID_PNG_1X1, slug: 'cascade-check' });
    assert.ok(await dk.getGateLogoMeta(store, GATE_B.phoneNumber));
    await dk.run(store, 'DELETE FROM managed_gates WHERE phone = $1', [GATE_B.phoneNumber]);
    assert.strictEqual(await dk.getGateLogoMeta(store, GATE_B.phoneNumber), null);

    // Resident Portal GET /api/portal/gates/:phone/me includes logoUrl and logoMode.
    await dk.setPrefs(store, GATE_A.phoneNumber, {
      gateConfig: { siteName: 'Oakridge Condos' },
      residentPortal: { enabled: true, buzzEnabled: true, buzzRelays: [0], maxRerollsPerDay: 3 },
    });
    const working: dk.WorkingState = {
      dirDigits: 3,
      areaCodeMode: 0,
      areaCodes: ['555'],
      middlePointer: 0,
      residents: [{
        directoryCode: '101', type: 'resident', name: 'Alice Resident', areaCode: '555', phone: '1234567',
        entryCode: '4321', hidden: false, securityLevel: 0, floor: '', elevatorRef: '',
      }],
      cards: [],
      settings: {},
    };
    await dk.saveWorkingState(store, GATE_A.phoneNumber, working, { baseOk: true });
    await dk.run(store, "UPDATE users SET email = 'res@example.com', pending_email = NULL WHERE username = 'resident1'");
    await dk.syncResidentPortal(store, {
      phone: GATE_A.phoneNumber, code: '101', email: 'res@example.com', enabled: true, actor: 'admin',
    });
    const resCookie = `sid=${await dk.createSession(store, 'resident1')}`;
    const portalMe = await call('GET', `/api/portal/gates/${GATE_A.phoneNumber}/me`, { cookie: resCookie });
    assert.strictEqual(portalMe.status, 200);
    assert.strictEqual(portalMe.body.logoUrl, url2);
    assert.strictEqual(portalMe.body.logoMode, 'replace_name');
    assert.strictEqual((portalMe.body.gate as Record<string, unknown>).logoUrl, url2);
    assert.strictEqual((portalMe.body.gate as Record<string, unknown>).logoMode, 'replace_name');

    // DELETE /api/gates/:phone/logo removes logo and invalidates URL.
    const delLogo = await call('DELETE', `/api/gates/${GATE_A.phoneNumber}/logo`, { cookie: strongAdminCookie });
    assert.strictEqual(delLogo.status, 200);
    assert.strictEqual(delLogo.body.ok, true);
    assert.strictEqual((await call('GET', url2)).status, 404);
    assert.strictEqual(await dk.getGateLogoMeta(store, GATE_A.phoneNumber), null);
  }));

  test('GET /api/session and POST /api/auth/lookup resolve single-gate, slug, and per-user dynamic sign-in branding', withServer(async ({ store, call }) => {
    await dk.createUser(store, { username: 'admin', password: PW, email: 'admin@example.com', createdBy: 'setup', mustChangePassword: false });
    await dk.createUser(store, { username: 'staffa', password: PW, email: 'StaffA@Example.com', createdBy: 'admin', mustChangePassword: false });
    await dk.createUser(store, { username: 'resonly', password: PW, email: 'resonly@example.com', createdBy: 'admin', mustChangePassword: false });
    await dk.createUser(store, { username: 'nogate', password: PW, email: 'nogate@example.com', createdBy: 'admin', mustChangePassword: false });
    // Confirm emails for admin, resonly, and nogate (leave staffa pending initially to verify unconfirmed pending_email is ignored).
    await dk.run(store, "UPDATE users SET email = pending_email, pending_email = NULL WHERE username IN ('admin', 'resonly', 'nogate')");

    await dk.registerGate(store, GATE_A, 'admin');
    await dk.setPrefs(store, GATE_A.phoneNumber, { gateConfig: { siteName: 'Oakridge Condos' } });
    const metaA = await dk.upsertGateLogo(store, GATE_A.phoneNumber, {
      mime: 'image/png',
      bytes: VALID_PNG_1X1,
      logoMode: 'replace_name',
      slug: 'oakridge',
    });

    // Single verified gate -> GET /api/session auto-brands the login screen.
    const singleSess = await call('GET', '/api/session');
    assert.strictEqual(singleSess.status, 200);
    assert.deepStrictEqual(singleSess.body.branding, {
      siteName: 'Oakridge Condos',
      logoUrl: metaA.logoUrl,
      logoMode: 'replace_name',
      slug: 'oakridge',
    });

    // Register second verified gate -> root GET /api/session returns branding: null, while ?gate=oakridge resolves Gate A.
    await dk.registerGate(store, GATE_B, 'admin');
    await dk.setPrefs(store, GATE_B.phoneNumber, { gateConfig: { siteName: 'Pinehurst HOA' } });
    await dk.grantAccess(store, GATE_A.phoneNumber, 'staffa', 'readonly', 'admin');
    await dk.syncResidentPortal(store, {
      phone: GATE_A.phoneNumber, code: '101', email: 'resonly@example.com', enabled: true, actor: 'admin',
    });

    const multiRoot = await call('GET', '/api/session');
    assert.strictEqual(multiRoot.status, 200);
    assert.strictEqual(multiRoot.body.branding, null);

    const bySlug = await call('GET', '/api/session?gate=oakridge');
    assert.strictEqual(bySlug.status, 200);
    assert.deepStrictEqual(bySlug.body.branding, {
      siteName: 'Oakridge Condos',
      logoUrl: metaA.logoUrl,
      logoMode: 'replace_name',
      slug: 'oakridge',
    });

    const badSlug = await call('GET', '/api/session?gate=nonexistent-slug');
    assert.strictEqual(badSlug.status, 200);
    assert.strictEqual(badSlug.body.branding, null);

    // POST /api/auth/lookup: single-gate staff (username works; unconfirmed pending_email returns null; confirmed email works case-insensitively).
    const byUsername = await call('POST', '/api/auth/lookup', { body: { identifier: 'staffa' } });
    assert.strictEqual(byUsername.status, 200);
    assert.deepStrictEqual(byUsername.body, {
      branding: { siteName: 'Oakridge Condos', logoUrl: metaA.logoUrl, logoMode: 'replace_name', slug: 'oakridge' },
      providers: [],
      ssoRequired: false,
    });

    const unconfirmedEmail = await call('POST', '/api/auth/lookup', { body: { identifier: 'staffa@example.com' } });
    assert.strictEqual(unconfirmedEmail.status, 200);
    assert.deepStrictEqual(unconfirmedEmail.body, { branding: null, providers: [], ssoRequired: false });

    await dk.run(store, "UPDATE users SET email = 'StaffA@Example.com', pending_email = NULL WHERE username = 'staffa'");
    const byEmail = await call('POST', '/api/auth/lookup', { body: { identifier: 'staffa@example.com' } });
    assert.strictEqual(byEmail.status, 200);
    assert.deepStrictEqual(byEmail.body.branding, byUsername.body.branding);
    assert.deepStrictEqual(byEmail.body.providers, []);
    assert.strictEqual(byEmail.body.ssoRequired, false);

    // Single-gate resident-only user -> Gate A branding, providers: [], ssoRequired: false.
    const byRes = await call('POST', '/api/auth/lookup', { body: { identifier: 'resonly@example.com' } });
    assert.strictEqual(byRes.status, 200);
    assert.deepStrictEqual(byRes.body, {
      branding: { siteName: 'Oakridge Condos', logoUrl: metaA.logoUrl, logoMode: 'replace_name', slug: 'oakridge' },
      providers: [],
      ssoRequired: false,
    });

    // Multi-gate admin (2 gates), 0-gate user, and unknown identifier -> always 200 { branding: null, providers: [], ssoRequired: false }.
    for (const identifier of ['admin', 'admin@example.com', 'nogate', 'does-not-exist@example.com']) {
      const res = await call('POST', '/api/auth/lookup', { body: { identifier } });
      assert.strictEqual(res.status, 200, `lookup for ${identifier}`);
      assert.deepStrictEqual(res.body, { branding: null, providers: [], ssoRequired: false }, `lookup body for ${identifier}`);
    }
  }));

  test('sendQueued attaches inline cid:gate-logo when present and falls back cleanly when deleted before send', withStore(async (store) => {
    await dk.createUser(store, { username: 'admin', password: PW, email: 'admin@example.com', createdBy: 'setup', mustChangePassword: false });
    await dk.registerGate(store, GATE_A, 'admin');
    await dk.setPrefs(store, GATE_A.phoneNumber, { gateConfig: { siteName: 'Oakridge Condos' } });
    await dk.upsertGateLogo(store, GATE_A.phoneNumber, {
      mime: 'image/png',
      bytes: VALID_PNG_1X1,
      logoMode: 'with_name',
      slug: 'oakridge',
    });

    const sent: Array<{ html?: string; attachments?: dk.EmailAttachment[] }> = [];
    const fakeMailer: dk.Mailer = {
      sendMail: async (msg) => {
        sent.push({ html: msg.html, attachments: msg.attachments });
      },
    };

    const msg1 = dk.messages.invite('https://gate.example.com', 'alice', 'admin', 'Oakridge Condos', 'tok1');
    await dk.queueEmail(store, {
      to: 'alice@example.com',
      ...msg1,
      kind: 'invite',
      gatePhone: GATE_A.phoneNumber,
    });
    const r1 = await dk.sendQueued(store, fakeMailer, 'noreply@example.com');
    assert.deepStrictEqual(r1, { sent: 1, failed: 0 });
    assert.strictEqual(sent.length, 1);
    assert.ok(sent[0].html?.includes('src="cid:gate-logo"'));
    assert.ok(sent[0].html?.includes('Oakridge Condos'));
    assert.strictEqual(sent[0].attachments?.length, 1);
    assert.strictEqual(sent[0].attachments![0].cid, 'gate-logo');
    assert.strictEqual(sent[0].attachments![0].contentType, 'image/png');
    assert.strictEqual(sent[0].attachments![0].contentDisposition, 'inline');
    assert.deepStrictEqual(sent[0].attachments![0].content, VALID_PNG_1X1);

    // Queue a second email, then delete the logo BEFORE sendQueued runs -> no broken cid:, no attachments.
    const msg2 = dk.messages.invite('https://gate.example.com', 'bob', 'admin', 'Oakridge Condos', 'tok2');
    await dk.queueEmail(store, {
      to: 'bob@example.com',
      ...msg2,
      kind: 'invite',
      gatePhone: GATE_A.phoneNumber,
    });
    await dk.deleteGateLogo(store, GATE_A.phoneNumber);
    const r2 = await dk.sendQueued(store, fakeMailer, 'noreply@example.com');
    assert.deepStrictEqual(r2, { sent: 1, failed: 0 });
    assert.strictEqual(sent.length, 2);
    assert.ok(!sent[1].html?.includes('cid:gate-logo'));
    assert.strictEqual(sent[1].attachments, undefined);
  }));
});
