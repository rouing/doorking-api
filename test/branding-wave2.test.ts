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
import { must } from './helpers/assert.ts';

function testConnection() {
  if (process.env.TEST_DATABASE_URL) return { connectionString: process.env.TEST_DATABASE_URL };
  try {
    const { database } = dk.loadConfig({ args: [] });
    return dk.connectionSettings(database, database.testName);
  } catch {
    const raw = JSON.parse(
      fs.readFileSync(path.join(import.meta.dirname, '..', 'config.json'), 'utf8'),
    ) as { database?: Record<string, unknown> };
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
const GATE_A = {
  phoneNumber: '5550100',
  masterCode: '1234',
  dksUser: 'DKS1',
  dksPassword: 'pw1',
  systemFamily: 'series30' as const,
};
const GATE_B = {
  phoneNumber: '5550200',
  masterCode: '5678',
  dksUser: 'DKS2',
  dksPassword: 'pw2',
  systemFamily: 'series30' as const,
};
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
    c ^= must(buf[i]);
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

function makeRealSolidPng(
  width: number,
  height: number,
  rgb: [number, number, number] = [31, 94, 148],
): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const rowLen = 1 + width * 3;
  const raw = Buffer.alloc(rowLen * height);
  for (let y = 0; y < height; y++) {
    const base = y * rowLen;
    raw[base] = 0; // filter None
    for (let x = 0; x < width; x++) {
      raw[base + 1 + x * 3] = rgb[0];
      raw[base + 2 + x * 3] = rgb[1];
      raw[base + 3 + x * 3] = rgb[2];
    }
  }
  const idat = zlib.deflateSync(raw);
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function makeSyntheticPng(width: number, height: number): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const idat = zlib.deflateSync(Buffer.from([0, 255, 0, 0]));
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function makeSyntheticJpeg(width: number, height: number): Buffer {
  // SOI + APP0 (JFIF, 16 bytes) + SOF0 (11 bytes) + EOI
  const app0 = Buffer.from([
    0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01,
    0x00, 0x00,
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
    ) => Promise<{
      status: number;
      body: Record<string, unknown>;
      raw: Buffer;
      headers: Record<string, string>;
    }>;
  }) => Promise<void>,
  serverOpts: { domainResolver?: dk.DomainDnsResolver; publicHost?: string } = {},
) {
  return async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-wave2-app-'));
    const schema = `t_${crypto.randomBytes(6).toString('hex')}`;
    const port = await freePort();
    const file = path.join(dir, 'config.json');
    const publicHost =
      serverOpts.publicHost !== undefined ? serverOpts.publicHost : 'gate.example.com';
    fs.writeFileSync(
      file,
      JSON.stringify({
        server: { port, publicHost },
        paths: { media: path.join(dir, 'media'), logs: path.join(dir, 'logs') },
      }),
      { mode: 0o600 },
    );
    const config = dk.loadConfig({ file, env: {}, args: [] });
    const app = new Application({
      config,
      cameras: dk.createCameraRunner({}),
      storeOptions: { connection: TEST_DB, keyFile: path.join(dir, 'key'), schema },
      mailer: null,
      ...(serverOpts.domainResolver && { domainResolver: serverOpts.domainResolver }),
    });
    const origLog = console.log;
    console.log = () => {};
    try {
      await app.start();
    } finally {
      console.log = origLog;
    }
    const store = app.db();

    const call = (
      method: string,
      reqUrl: string,
      opts: {
        body?: Record<string, unknown>;
        cookie?: string;
        headers?: Record<string, string>;
      } = {},
    ): Promise<{
      status: number;
      body: Record<string, unknown>;
      raw: Buffer;
      headers: Record<string, string>;
    }> =>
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
        const req = http.request(
          { host: '127.0.0.1', port, method, path: reqUrl, headers },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (chunk: Buffer) => {
              chunks.push(chunk);
            });
            res.on('end', () => {
              const raw = Buffer.concat(chunks);
              const resHeaders: Record<string, string> = {};
              for (const [k, v] of Object.entries(res.headers)) {
                resHeaders[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v ?? '');
              }
              let parsed: Record<string, unknown> = {};
              if (
                (resHeaders['content-type'] || '').includes('application/json') &&
                raw.length > 0
              ) {
                parsed = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
              }
              resolve({ status: res.statusCode || 0, body: parsed, raw, headers: resHeaders });
            });
          },
        );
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
      try {
        await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      } finally {
        await client.end();
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

describe('Wave 2 branding validation & normalization', () => {
  test('accepts valid PNG, JPEG, and WebP (VP8L/VP8X/VP8 ) binaries and parses dimensions', () => {
    assert.deepStrictEqual(dk.validateLogoBinary(VALID_PNG_1X1, 'image/png'), {
      mime: 'image/png',
      width: 1,
      height: 1,
    });
    assert.deepStrictEqual(dk.validateLogoBinary(makeSyntheticJpeg(120, 64), 'image/jpeg'), {
      mime: 'image/jpeg',
      width: 120,
      height: 64,
    });
    assert.deepStrictEqual(dk.validateLogoBinary(VALID_WEBP_VP8L_1X1, 'image/webp'), {
      mime: 'image/webp',
      width: 1,
      height: 1,
    });
    assert.deepStrictEqual(dk.validateLogoBinary(makeSyntheticWebpVp8x(320, 180), 'image/webp'), {
      mime: 'image/webp',
      width: 320,
      height: 180,
    });
    assert.deepStrictEqual(
      dk.validateLogoBinary(makeSyntheticWebpVp8Lossy(200, 100), 'image/webp'),
      { mime: 'image/webp', width: 200, height: 100 },
    );
  });

  test('rejects magic-byte/MIME mismatches, SVG XSS payloads, >512 KB files, and dimension bombs', () => {
    assert.throws(() => dk.validateLogoBinary(VALID_PNG_1X1, 'image/jpeg'), { status: 400 });
    assert.throws(() => dk.validateLogoBinary(makeSyntheticJpeg(10, 10), 'image/png'), {
      status: 400,
    });
    assert.throws(() => dk.validateLogoBinary(VALID_WEBP_VP8L_1X1, 'image/png'), { status: 400 });

    const svgPayload = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>',
    );
    assert.throws(() => dk.validateLogoBinary(svgPayload, 'image/svg+xml'), { status: 400 });
    assert.throws(() => dk.validateLogoBinary(svgPayload, 'image/png'), { status: 400 });

    const oversized = Buffer.concat([VALID_PNG_1X1, Buffer.alloc(dk.MAX_LOGO_BYTES + 1)]);
    assert.throws(() => dk.validateLogoBinary(oversized, 'image/png'), { status: 413 });
    assert.throws(() => dk.validateLogoBinary(Buffer.alloc(0), 'image/png'), { status: 400 });

    // Dimension > 4096 and total pixels > 8_000_000
    assert.throws(() => dk.validateLogoBinary(makeSyntheticPng(4097, 10), 'image/png'), {
      status: 400,
    });
    assert.throws(() => dk.validateLogoBinary(makeSyntheticPng(3000, 3000), 'image/png'), {
      status: 400,
    });
    assert.throws(() => dk.validateLogoBinary(makeSyntheticJpeg(4097, 10), 'image/jpeg'), {
      status: 400,
    });
    assert.throws(() => dk.validateLogoBinary(makeSyntheticWebpVp8x(4097, 10), 'image/webp'), {
      status: 400,
    });
  });

  test('normalizes valid PNG/WebP via ffmpeg when present and falls back cleanly when ffmpeg is missing', async () => {
    const normalized = await dk.normalizeLogoToPng(VALID_WEBP_VP8L_1X1, 'image/webp');
    assert.ok(normalized.bytes.length > 0);
    assert.ok(normalized.mime === 'image/png' || normalized.mime === 'image/webp');
    if (normalized.mime === 'image/png') {
      assert.strictEqual(normalized.bytes[0], 0x89);
      assert.strictEqual(normalized.bytes.toString('ascii', 1, 4), 'PNG');
    }

    const fallback = await dk.normalizeLogoToPng(
      VALID_WEBP_VP8L_1X1,
      'image/webp',
      '/nonexistent/dk-missing-ffmpeg',
    );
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
  test(
    'logo CRUD enforces admin + step-up, rotates tokens, serves immutable public asset, and cascades on delete-data',
    withServer(async ({ store, call }) => {
      await dk.createUser(store, {
        username: 'admin',
        password: PW,
        email: 'admin@example.com',
        createdBy: 'setup',
        mustChangePassword: false,
      });
      await dk.createUser(store, {
        username: 'editor',
        password: PW,
        email: 'editor@example.com',
        createdBy: 'admin',
        mustChangePassword: false,
      });
      await dk.createUser(store, {
        username: 'resident1',
        password: PW,
        email: 'res@example.com',
        createdBy: 'admin',
        mustChangePassword: false,
      });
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
      const gateAInfo = must(gates.find((g) => g.phoneNumber === GATE_A.phoneNumber));
      const gateBInfo = must(gates.find((g) => g.phoneNumber === GATE_B.phoneNumber));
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
      await dk.upsertGateLogo(store, GATE_B.phoneNumber, {
        mime: 'image/png',
        bytes: VALID_PNG_1X1,
        slug: 'cascade-check',
      });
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
        areaCodeMode: 10,
        areaCodes: ['555'],
        middlePointer: '000000',
        residents: [
          {
            directoryCode: '101',
            type: 'Resident',
            name: 'Alice Resident',
            areaCode: '555',
            phone: '1234567',
            entryCode: '4321',
            hidden: false,
            securityLevel: 0,
            floor: '',
            elevatorRef: '',
          },
        ],
        cards: [],
        settings: {},
      };
      await dk.saveWorkingState(store, GATE_A.phoneNumber, working, { baseOk: true });
      await dk.run(
        store,
        "UPDATE users SET email = 'res@example.com', pending_email = NULL WHERE username = 'resident1'",
      );
      const res1Sync = await dk.syncResidentPortal(store, {
        phone: GATE_A.phoneNumber,
        code: '101',
        email: 'res@example.com',
        enabled: true,
        actor: { kind: 'user', username: 'admin' },
      });
      if (res1Sync.shareInvite) {
        await dk.acceptShareInvite(store, 'resident1', res1Sync.shareInvite.id, {
          isSocialResident: false,
          hasStepUp: false,
        });
      }
      const resCookie = `sid=${await dk.createSession(store, 'resident1')}`;
      const portalMe = await call('GET', `/api/portal/gates/${GATE_A.phoneNumber}/me`, {
        cookie: resCookie,
      });
      assert.strictEqual(portalMe.status, 200);
      assert.strictEqual(portalMe.body.logoUrl, url2);
      assert.strictEqual(portalMe.body.logoMode, 'replace_name');
      assert.strictEqual((portalMe.body.gate as Record<string, unknown>).logoUrl, url2);
      assert.strictEqual((portalMe.body.gate as Record<string, unknown>).logoMode, 'replace_name');

      // DELETE /api/gates/:phone/logo removes logo and invalidates URL.
      const delLogo = await call('DELETE', `/api/gates/${GATE_A.phoneNumber}/logo`, {
        cookie: strongAdminCookie,
      });
      assert.strictEqual(delLogo.status, 200);
      assert.strictEqual(delLogo.body.ok, true);
      assert.strictEqual((await call('GET', url2)).status, 404);
      assert.strictEqual(await dk.getGateLogoMeta(store, GATE_A.phoneNumber), null);
    }),
  );

  test(
    'GET /api/session and POST /api/auth/lookup resolve single-gate, slug, and per-user dynamic sign-in branding',
    withServer(async ({ store, call }) => {
      await dk.createUser(store, {
        username: 'admin',
        password: PW,
        email: 'admin@example.com',
        createdBy: 'setup',
        mustChangePassword: false,
      });
      await dk.createUser(store, {
        username: 'staffa',
        password: PW,
        email: 'StaffA@Example.com',
        createdBy: 'admin',
        mustChangePassword: false,
      });
      await dk.createUser(store, {
        username: 'resonly',
        password: PW,
        email: 'resonly@example.com',
        createdBy: 'admin',
        mustChangePassword: false,
      });
      await dk.createUser(store, {
        username: 'nogate',
        password: PW,
        email: 'nogate@example.com',
        createdBy: 'admin',
        mustChangePassword: false,
      });
      // Confirm emails for admin, resonly, and nogate (leave staffa pending initially to verify unconfirmed pending_email is ignored).
      await dk.run(
        store,
        "UPDATE users SET email = pending_email, pending_email = NULL WHERE username IN ('admin', 'resonly', 'nogate')",
      );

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
        logoDarkUrl: null,
        bannerUrl: null,
        bannerDarkUrl: null,
        logoMode: 'replace_name',
        slug: 'oakridge',
      });

      // Register second verified gate -> root GET /api/session returns branding: null, while ?gate=oakridge resolves Gate A.
      await dk.registerGate(store, GATE_B, 'admin');
      await dk.setPrefs(store, GATE_B.phoneNumber, { gateConfig: { siteName: 'Pinehurst HOA' } });
      await dk.grantAccess(store, GATE_A.phoneNumber, 'staffa', 'readonly', 'admin');
      await dk.run(
        store,
        `INSERT INTO gate_residents (phone, seq, directory_code, type, name, hidden, area_code, phone_number, entry_code)
         VALUES ($1, 0, '101', 'Resident', 'Res Only', false, '214', '5550101', '1234')`,
        [GATE_A.phoneNumber],
      );
      const resOnlySync = await dk.syncResidentPortal(store, {
        phone: GATE_A.phoneNumber,
        code: '101',
        email: 'resonly@example.com',
        enabled: true,
        actor: { kind: 'user', username: 'admin' },
      });
      if (resOnlySync.shareInvite) {
        await dk.acceptShareInvite(store, 'resonly', resOnlySync.shareInvite.id, {
          isSocialResident: false,
          hasStepUp: false,
        });
      }

      const multiRoot = await call('GET', '/api/session');
      assert.strictEqual(multiRoot.status, 200);
      assert.strictEqual(multiRoot.body.branding, null);

      const bySlug = await call('GET', '/api/session?gate=oakridge');
      assert.strictEqual(bySlug.status, 200);
      assert.deepStrictEqual(bySlug.body.branding, {
        siteName: 'Oakridge Condos',
        logoUrl: metaA.logoUrl,
        logoDarkUrl: null,
        bannerUrl: null,
        bannerDarkUrl: null,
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
        branding: {
          siteName: 'Oakridge Condos',
          logoUrl: metaA.logoUrl,
          logoDarkUrl: null,
          bannerUrl: null,
          bannerDarkUrl: null,
          logoMode: 'replace_name',
          slug: 'oakridge',
        },
        providers: [],
        ssoRequired: false,
      });

      const unconfirmedEmail = await call('POST', '/api/auth/lookup', {
        body: { identifier: 'staffa@example.com' },
      });
      assert.strictEqual(unconfirmedEmail.status, 200);
      assert.deepStrictEqual(unconfirmedEmail.body, {
        branding: null,
        providers: [],
        ssoRequired: false,
      });

      await dk.run(
        store,
        "UPDATE users SET email = 'StaffA@Example.com', pending_email = NULL WHERE username = 'staffa'",
      );
      const byEmail = await call('POST', '/api/auth/lookup', {
        body: { identifier: 'staffa@example.com' },
      });
      assert.strictEqual(byEmail.status, 200);
      assert.deepStrictEqual(byEmail.body.branding, byUsername.body.branding);
      assert.deepStrictEqual(byEmail.body.providers, []);
      assert.strictEqual(byEmail.body.ssoRequired, false);

      // Single-gate resident-only user -> Gate A branding, providers: [], ssoRequired: false.
      const byRes = await call('POST', '/api/auth/lookup', {
        body: { identifier: 'resonly@example.com' },
      });
      assert.strictEqual(byRes.status, 200);
      assert.deepStrictEqual(byRes.body, {
        branding: {
          siteName: 'Oakridge Condos',
          logoUrl: metaA.logoUrl,
          logoDarkUrl: null,
          bannerUrl: null,
          bannerDarkUrl: null,
          logoMode: 'replace_name',
          slug: 'oakridge',
        },
        providers: [],
        ssoRequired: false,
      });

      // Multi-gate admin (2 gates), 0-gate user, and unknown identifier -> always 200 { branding: null, providers: [], ssoRequired: false }.
      for (const identifier of [
        'admin',
        'admin@example.com',
        'nogate',
        'does-not-exist@example.com',
      ]) {
        const res = await call('POST', '/api/auth/lookup', { body: { identifier } });
        assert.strictEqual(res.status, 200, `lookup for ${identifier}`);
        assert.deepStrictEqual(
          res.body,
          { branding: null, providers: [], ssoRequired: false },
          `lookup body for ${identifier}`,
        );
      }
    }),
  );

  test(
    'sendQueued attaches inline cid:gate-logo when present and falls back cleanly when deleted before send',
    withStore(async (store) => {
      await dk.createUser(store, {
        username: 'admin',
        password: PW,
        email: 'admin@example.com',
        createdBy: 'setup',
        mustChangePassword: false,
      });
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

      const msg1 = dk.messages.invite(
        'https://gate.example.com',
        'alice',
        'admin',
        'Oakridge Condos',
        'tok1',
      );
      await dk.queueEmail(store, {
        to: 'alice@example.com',
        ...msg1,
        kind: 'invite',
        gatePhone: GATE_A.phoneNumber,
      });
      const r1 = await dk.sendQueued(store, fakeMailer, 'noreply@example.com');
      assert.deepStrictEqual(r1, { sent: 1, failed: 0 });
      assert.strictEqual(sent.length, 1);
      const firstMsg = must(sent[0]);
      assert.ok(firstMsg.html?.includes('src="cid:gate-logo"'));
      assert.ok(firstMsg.html?.includes('Oakridge Condos'));
      const firstAtt = must(firstMsg.attachments?.[0]);
      assert.strictEqual(firstMsg.attachments?.length, 1);
      assert.strictEqual(firstAtt.cid, 'gate-logo');
      assert.strictEqual(firstAtt.contentType, 'image/png');
      assert.strictEqual(firstAtt.contentDisposition, 'inline');
      assert.deepStrictEqual(firstAtt.content, VALID_PNG_1X1);

      // Queue a second email, then delete the logo BEFORE sendQueued runs -> no broken cid:, no attachments.
      const msg2 = dk.messages.invite(
        'https://gate.example.com',
        'bob',
        'admin',
        'Oakridge Condos',
        'tok2',
      );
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
      const secondMsg = must(sent[1]);
      assert.ok(!secondMsg.html?.includes('cid:gate-logo'));
      assert.strictEqual(secondMsg.attachments, undefined);
    }),
  );
});

describe('Gate Branding v2: 4 slots, banner scaling, per-slot CRUD, email banner preference & hub/domain metadata', () => {
  test('enforces slot byte caps (512 KB icon vs 1 MB banner) and scales banners to <=1024x256 vs icons <=256x256', async () => {
    assert.strictEqual(dk.maxBytesForSlot('icon'), dk.MAX_LOGO_BYTES);
    assert.strictEqual(dk.maxBytesForSlot('icon_dark'), dk.MAX_LOGO_BYTES);
    assert.strictEqual(dk.maxBytesForSlot('banner'), dk.MAX_BANNER_BYTES);
    assert.strictEqual(dk.maxBytesForSlot('banner_dark'), dk.MAX_BANNER_BYTES);

    // 700 KB PNG exceeds 512 KB icon cap (413) but fits within 1 MB banner cap.
    const png700k = Buffer.concat([VALID_PNG_1X1, Buffer.alloc(700 * 1024 - VALID_PNG_1X1.length)]);
    assert.throws(() => dk.validateLogoBinary(png700k, 'image/png', 'icon'), { status: 413 });
    assert.throws(() => dk.validateLogoBinary(png700k, 'image/png', 'icon_dark'), { status: 413 });
    assert.throws(() => dk.decodeLogoBase64(png700k.toString('base64'), 'icon'), { status: 413 });
    assert.deepStrictEqual(dk.validateLogoBinary(png700k, 'image/png', 'banner'), {
      mime: 'image/png',
      width: 1,
      height: 1,
    });
    assert.deepStrictEqual(dk.validateLogoBinary(png700k, 'image/png', 'banner_dark'), {
      mime: 'image/png',
      width: 1,
      height: 1,
    });
    assert.strictEqual(
      dk.decodeLogoBase64(png700k.toString('base64'), 'banner').length,
      png700k.length,
    );

    // >1 MB fails for banner slots too.
    const pngOver1m = Buffer.concat([VALID_PNG_1X1, Buffer.alloc(dk.MAX_BANNER_BYTES + 1)]);
    assert.throws(() => dk.validateLogoBinary(pngOver1m, 'image/png', 'banner'), { status: 413 });
    assert.throws(() => dk.decodeLogoBase64(pngOver1m.toString('base64'), 'banner_dark'), {
      status: 413,
    });

    // Wide 1200x200 real PNG: icon scales to 256x43 (<= 256x256), banner scales to 1024x171 (<= 1024x256).
    const widePng = makeRealSolidPng(1200, 200, [31, 94, 148]);
    const normIcon = await dk.normalizeLogoToPng(widePng, 'image/png', undefined, 'icon');
    const normBanner = await dk.normalizeLogoToPng(widePng, 'image/png', undefined, 'banner');
    if (normIcon.bytes !== widePng && normBanner.bytes !== widePng) {
      const iconDim = dk.validateLogoBinary(normIcon.bytes, 'image/png', 'icon');
      const bannerDim = dk.validateLogoBinary(normBanner.bytes, 'image/png', 'banner');
      assert.ok(
        iconDim.width <= 256 && iconDim.height <= 256,
        `icon should fit 256x256, got ${iconDim.width}x${iconDim.height}`,
      );
      assert.strictEqual(iconDim.width, 256);
      assert.ok(
        bannerDim.width <= 1024 && bannerDim.height <= 256,
        `banner should fit 1024x256, got ${bannerDim.width}x${bannerDim.height}`,
      );
      assert.strictEqual(bannerDim.width, 1024);
      assert.ok(bannerDim.width > 256, 'banner must allow widths above icon 256px cap');
    }
  });

  test('upgrades legacy v1 gate_logos schema cleanly on openStore (nullable token/mime/bytes + new columns)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-v2-mig-'));
    const schema = `t_${crypto.randomBytes(6).toString('hex')}`;
    const client = new pg.Client(TEST_DB);
    await client.connect();
    try {
      await client.query(`CREATE SCHEMA ${schema}`);
      await client.query(`SET search_path TO ${schema}`);
      // Seed legacy v1 managed_gates + gate_logos with strict NOT NULL on token/mime/bytes and no dark/banner cols.
      await client.query(`
        CREATE TABLE managed_gates (
          phone TEXT PRIMARY KEY, master_code TEXT NOT NULL, dks_user TEXT NOT NULL,
          dks_password TEXT NOT NULL, added_by TEXT NOT NULL, added_at TIMESTAMPTZ NOT NULL,
          verified BOOLEAN NOT NULL DEFAULT true
        );
        CREATE TABLE gate_logos (
          phone TEXT PRIMARY KEY REFERENCES managed_gates(phone) ON DELETE CASCADE,
          token TEXT UNIQUE NOT NULL,
          slug TEXT UNIQUE,
          mime TEXT NOT NULL,
          bytes BYTEA NOT NULL,
          logo_mode TEXT NOT NULL DEFAULT 'with_name' CHECK (logo_mode IN ('with_name', 'replace_name')),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
        );
      `);
      await client.query(
        "INSERT INTO managed_gates (phone, master_code, dks_user, dks_password, added_by, added_at) VALUES ('5550100', '1', 'u', 'p', 'a', now())",
      );
      await client.query(
        "INSERT INTO gate_logos (phone, token, slug, mime, bytes) VALUES ('5550100', '0123456789abcdef0123456789abcdef', 'legacy', 'image/png', $1)",
        [VALID_PNG_1X1],
      );
    } finally {
      await client.end();
    }

    const store = await dk.openStore({
      connection: TEST_DB,
      keyFile: path.join(dir, 'key'),
      schema,
    });
    try {
      const legacyMeta = await dk.getGateLogoMeta(store, '5550100');
      assert.strictEqual(legacyMeta?.logoUrl, '/api/branding/0123456789abcdef0123456789abcdef');
      assert.strictEqual(legacyMeta?.logoDarkUrl, null);
      assert.strictEqual(legacyMeta?.bannerUrl, null);
      assert.strictEqual(legacyMeta?.bannerDarkUrl, null);
      assert.strictEqual(legacyMeta?.slug, 'legacy');

      // Banner-only upload on a fresh gate proves token/mime/bytes are nullable after migration.
      await dk.createUser(store, {
        username: 'admin',
        password: PW,
        email: 'admin@example.com',
        createdBy: 'setup',
        mustChangePassword: false,
      });
      await dk.registerGate(store, GATE_B, 'admin');
      const bannerOnly = await dk.upsertGateLogo(store, GATE_B.phoneNumber, {
        slot: 'banner',
        mime: 'image/png',
        bytes: VALID_PNG_1X1,
        slug: 'banner-only',
      });
      assert.strictEqual(bannerOnly.token, null);
      assert.strictEqual(bannerOnly.logoUrl, null);
      assert.match(String(bannerOnly.bannerUrl), /^\/api\/branding\/[0-9a-f]{32}$/);
    } finally {
      await store.pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await dk.closeStore(store);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test(
    '4-slot upload, independent token rotation, banner-only branding, and per-slot vs full DELETE',
    withServer(async ({ store, call }) => {
      await dk.createUser(store, {
        username: 'admin',
        password: PW,
        email: 'admin@example.com',
        createdBy: 'setup',
        mustChangePassword: false,
      });
      await dk.createUser(store, {
        username: 'staffb',
        password: PW,
        email: 'staffb@example.com',
        createdBy: 'admin',
        mustChangePassword: false,
      });
      await dk.run(
        store,
        "UPDATE users SET email = pending_email, pending_email = NULL WHERE username = 'staffb'",
      );
      await dk.registerGate(store, GATE_A, 'admin');
      await dk.registerGate(store, GATE_B, 'admin');
      await dk.grantAccess(store, GATE_B.phoneNumber, 'staffb', 'readonly', 'admin');
      await dk.setPrefs(store, GATE_A.phoneNumber, { gateConfig: { siteName: 'Oakridge Condos' } });
      await dk.setPrefs(store, GATE_B.phoneNumber, { gateConfig: { siteName: 'Banner Tower' } });

      const strongAdminCookie = `sid=${await dk.createSession(store, 'admin', { strong: true })}`;
      const pngIcon = makeRealSolidPng(4, 4, [200, 10, 10]).toString('base64');
      const pngIconDark = makeRealSolidPng(4, 4, [10, 200, 10]).toString('base64');
      const pngBanner = makeRealSolidPng(16, 4, [10, 10, 200]).toString('base64');
      const pngBannerDark = makeRealSolidPng(16, 4, [200, 200, 10]).toString('base64');

      // Upload all 4 slots independently on Gate A.
      const rIcon = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/logo`, {
        cookie: strongAdminCookie,
        body: {
          slot: 'icon',
          data: pngIcon,
          contentType: 'image/png',
          logoMode: 'with_name',
          slug: 'oak-v2',
        },
      });
      assert.strictEqual(rIcon.status, 200);
      assert.match(String(rIcon.body.logoUrl), /^\/api\/branding\/[0-9a-f]{32}$/);
      assert.strictEqual(rIcon.body.logoDarkUrl, null);
      assert.strictEqual(rIcon.body.bannerUrl, null);
      assert.strictEqual(rIcon.body.bannerDarkUrl, null);

      const rIconDark = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/logo`, {
        cookie: strongAdminCookie,
        body: { slot: 'icon_dark', data: pngIconDark, contentType: 'image/png' },
      });
      assert.strictEqual(rIconDark.status, 200);
      assert.strictEqual(rIconDark.body.logoUrl, rIcon.body.logoUrl);
      assert.match(String(rIconDark.body.logoDarkUrl), /^\/api\/branding\/[0-9a-f]{32}$/);
      assert.strictEqual(rIconDark.body.logoSlug, 'oak-v2');

      const rBanner = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/logo`, {
        cookie: strongAdminCookie,
        body: { slot: 'banner', data: pngBanner, contentType: 'image/png' },
      });
      assert.strictEqual(rBanner.status, 200);
      assert.strictEqual(rBanner.body.logoUrl, rIcon.body.logoUrl);
      assert.strictEqual(rBanner.body.logoDarkUrl, rIconDark.body.logoDarkUrl);
      assert.match(String(rBanner.body.bannerUrl), /^\/api\/branding\/[0-9a-f]{32}$/);

      const rBannerDark = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/logo`, {
        cookie: strongAdminCookie,
        body: { slot: 'banner_dark', data: pngBannerDark, contentType: 'image/png' },
      });
      assert.strictEqual(rBannerDark.status, 200);
      const urls = [
        String(rBannerDark.body.logoUrl),
        String(rBannerDark.body.logoDarkUrl),
        String(rBannerDark.body.bannerUrl),
        String(rBannerDark.body.bannerDarkUrl),
      ];
      assert.strictEqual(new Set(urls).size, 4, 'all 4 slots must have unique tokens');

      // Every slot serves 200 image/png publicly via GET /api/branding/:token.
      for (const u of urls) {
        const res = await call('GET', u);
        assert.strictEqual(res.status, 200, `GET ${u}`);
        assert.strictEqual(res.headers['content-type'], 'image/png');
      }

      // Re-upload ONLY banner_dark: rotates ONLY bannerDarkUrl while preserving other 3 tokens.
      const rBannerDark2 = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/logo`, {
        cookie: strongAdminCookie,
        body: { slot: 'banner_dark', data: pngBannerDark, contentType: 'image/png' },
      });
      assert.strictEqual(rBannerDark2.status, 200);
      assert.strictEqual(rBannerDark2.body.logoUrl, urls[0]);
      assert.strictEqual(rBannerDark2.body.logoDarkUrl, urls[1]);
      assert.strictEqual(rBannerDark2.body.bannerUrl, urls[2]);
      assert.notStrictEqual(rBannerDark2.body.bannerDarkUrl, urls[3]);
      assert.strictEqual((await call('GET', must(urls[3]))).status, 404);
      assert.strictEqual((await call('GET', String(rBannerDark2.body.bannerDarkUrl))).status, 200);

      // PUT /logo/settings returns all 4 URLs intact.
      const settingsRes = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/logo/settings`, {
        cookie: strongAdminCookie,
        body: { logoMode: 'replace_name' },
      });
      assert.strictEqual(settingsRes.status, 200);
      assert.strictEqual(settingsRes.body.logoUrl, urls[0]);
      assert.strictEqual(settingsRes.body.logoDarkUrl, urls[1]);
      assert.strictEqual(settingsRes.body.bannerUrl, urls[2]);
      assert.strictEqual(settingsRes.body.bannerDarkUrl, rBannerDark2.body.bannerDarkUrl);
      assert.strictEqual(settingsRes.body.logoMode, 'replace_name');

      // Banner-only gate (Gate B): upload ONLY banner (no icon), verify session ?gate= and /api/auth/lookup resolve it!
      const bUp = await call('PUT', `/api/gates/${GATE_B.phoneNumber}/logo`, {
        cookie: strongAdminCookie,
        body: { slot: 'banner', data: pngBanner, contentType: 'image/png', slug: 'banner-tower' },
      });
      assert.strictEqual(bUp.status, 200);
      assert.strictEqual(bUp.body.logoUrl, null);
      assert.strictEqual(bUp.body.logoDarkUrl, null);
      assert.match(String(bUp.body.bannerUrl), /^\/api\/branding\/[0-9a-f]{32}$/);
      assert.strictEqual(bUp.body.bannerDarkUrl, null);

      const bSettings = await call('PUT', `/api/gates/${GATE_B.phoneNumber}/logo/settings`, {
        cookie: strongAdminCookie,
        body: { logoMode: 'replace_name' },
      });
      assert.strictEqual(bSettings.status, 200);
      assert.strictEqual(bSettings.body.logoUrl, null);
      assert.strictEqual(bSettings.body.bannerUrl, bUp.body.bannerUrl);
      assert.strictEqual(bSettings.body.logoMode, 'replace_name');

      const slugSess = await call('GET', '/api/session?gate=banner-tower');
      assert.strictEqual(slugSess.status, 200);
      assert.deepStrictEqual(slugSess.body.branding, {
        siteName: 'Banner Tower',
        logoUrl: null,
        logoDarkUrl: null,
        bannerUrl: bUp.body.bannerUrl,
        bannerDarkUrl: null,
        logoMode: 'replace_name',
        slug: 'banner-tower',
      });

      const lookupB = await call('POST', '/api/auth/lookup', { body: { identifier: 'staffb' } });
      assert.strictEqual(lookupB.status, 200);
      assert.deepStrictEqual(lookupB.body.branding, slugSess.body.branding);

      // Invalid ?slot= on DELETE returns 400.
      const badDel = await call(
        'DELETE',
        `/api/gates/${GATE_A.phoneNumber}/logo?slot=invalid_slot`,
        {
          cookie: strongAdminCookie,
        },
      );
      assert.strictEqual(badDel.status, 400);

      // Per-slot DELETE removes ONLY icon_dark while keeping the other 3 slots intact.
      const delOne = await call('DELETE', `/api/gates/${GATE_A.phoneNumber}/logo?slot=icon_dark`, {
        cookie: strongAdminCookie,
      });
      assert.strictEqual(delOne.status, 200);
      assert.strictEqual(delOne.body.ok, true);
      assert.strictEqual(delOne.body.logoUrl, urls[0]);
      assert.strictEqual(delOne.body.logoDarkUrl, null);
      assert.strictEqual(delOne.body.bannerUrl, urls[2]);
      assert.strictEqual(delOne.body.bannerDarkUrl, rBannerDark2.body.bannerDarkUrl);
      assert.strictEqual((await call('GET', must(urls[1]))).status, 404);
      assert.strictEqual((await call('GET', must(urls[0]))).status, 200);

      // Deleting the last remaining slot on Gate B deletes the entire row and returns all nulls + default logoMode.
      const delLast = await call('DELETE', `/api/gates/${GATE_B.phoneNumber}/logo?slot=banner`, {
        cookie: strongAdminCookie,
      });
      assert.strictEqual(delLast.status, 200);
      assert.deepStrictEqual(delLast.body, {
        ok: true,
        logoUrl: null,
        logoDarkUrl: null,
        bannerUrl: null,
        bannerDarkUrl: null,
        logoMode: 'with_name',
        logoSlug: null,
      });
      assert.strictEqual(await dk.getGateLogoMeta(store, GATE_B.phoneNumber), null);
      assert.strictEqual((await call('GET', String(bUp.body.bannerUrl))).status, 404);

      // Full DELETE (no ?slot) on Gate A removes all remaining slots at once.
      const delAll = await call('DELETE', `/api/gates/${GATE_A.phoneNumber}/logo`, {
        cookie: strongAdminCookie,
      });
      assert.strictEqual(delAll.status, 200);
      assert.deepStrictEqual(delAll.body, {
        ok: true,
        logoUrl: null,
        logoDarkUrl: null,
        bannerUrl: null,
        bannerDarkUrl: null,
        logoMode: 'with_name',
        logoSlug: null,
      });
      assert.strictEqual((await call('GET', must(urls[0]))).status, 404);
      assert.strictEqual((await call('GET', must(urls[2]))).status, 404);
      assert.strictEqual((await call('GET', String(rBannerDark2.body.bannerDarkUrl))).status, 404);
    }),
  );

  test('renderHtmlEmail banner header omits duplicate brand name in both logoMode values while icon mode respects logoMode', () => {
    const extractHeader = (html: string): string => {
      const match = /<!--DK_BRAND_HEADER-->([\s\S]*?)<!--\/DK_BRAND_HEADER-->/.exec(html);
      return must(match?.[1], 'expected DK_BRAND_HEADER block');
    };

    for (const logoMode of ['with_name', 'replace_name'] as const) {
      const html = dk.renderHtmlEmail({
        title: 'Test Subject',
        paragraphs: ['Hello'],
        brandName: 'Oakridge & Condos',
        logoCid: 'gate-logo',
        logoMode,
        logoIsBanner: true,
      });
      const header = extractHeader(html);
      assert.ok(header.includes('src="cid:gate-logo"'), `banner (${logoMode}) renders CID image`);
      assert.ok(
        header.includes('alt="Oakridge &amp; Condos"'),
        `banner (${logoMode}) keeps escaped alt text`,
      );
      assert.ok(header.includes('height="48"'), `banner (${logoMode}) uses banner height`);
      assert.ok(
        !header.includes('>Oakridge &amp; Condos<'),
        `banner (${logoMode}) omits duplicate brand label`,
      );
      assert.ok(!header.includes('<div'), `banner (${logoMode}) has no label div below banner`);
    }

    const iconWithName = extractHeader(
      dk.renderHtmlEmail({
        title: 'Test Subject',
        paragraphs: ['Hello'],
        brandName: 'Oakridge Condos',
        logoCid: 'gate-logo',
        logoMode: 'with_name',
        logoIsBanner: false,
      }),
    );
    assert.ok(iconWithName.includes('height="32"'));
    assert.ok(iconWithName.includes('alt="Oakridge Condos"'));
    assert.ok(iconWithName.includes('>Oakridge Condos</span>'));

    const iconReplaceName = extractHeader(
      dk.renderHtmlEmail({
        title: 'Test Subject',
        paragraphs: ['Hello'],
        brandName: 'Oakridge Condos',
        logoCid: 'gate-logo',
        logoMode: 'replace_name',
        logoIsBanner: false,
      }),
    );
    assert.ok(iconReplaceName.includes('height="32"'));
    assert.ok(iconReplaceName.includes('alt="Oakridge Condos"'));
    assert.ok(!iconReplaceName.includes('>Oakridge Condos<'));
    assert.ok(!iconReplaceName.includes('<span'));
  });

  test(
    'HTML emails prefer Light Banner with height=48 and max-width:320px, fall back to Light Icon, and skip dark-only assets',
    withStore(async (store) => {
      await dk.createUser(store, {
        username: 'admin',
        password: PW,
        email: 'admin@example.com',
        createdBy: 'setup',
        mustChangePassword: false,
      });
      await dk.registerGate(store, GATE_A, 'admin');
      await dk.setPrefs(store, GATE_A.phoneNumber, { gateConfig: { siteName: 'Oakridge Condos' } });

      const iconBytes = makeRealSolidPng(4, 4, [200, 0, 0]);
      const bannerBytes = makeRealSolidPng(12, 4, [0, 0, 200]);
      const darkBytes = makeRealSolidPng(4, 4, [0, 200, 0]);

      const sent: Array<{ html?: string; attachments?: dk.EmailAttachment[] }> = [];
      const fakeMailer: dk.Mailer = {
        sendMail: async (msg) => {
          sent.push({ html: msg.html, attachments: msg.attachments });
        },
      };
      const extractHeader = (html?: string): string => {
        const match = /<!--DK_BRAND_HEADER-->([\s\S]*?)<!--\/DK_BRAND_HEADER-->/.exec(html || '');
        return must(match?.[1], 'expected DK_BRAND_HEADER block');
      };

      // 1. Dark-only slot -> getGateLogoByPhone returns null; email renders standard blue header without CID attachment.
      await dk.upsertGateLogo(store, GATE_A.phoneNumber, {
        slot: 'icon_dark',
        mime: 'image/png',
        bytes: darkBytes,
      });
      assert.strictEqual(await dk.getGateLogoByPhone(store, GATE_A.phoneNumber), null);
      await dk.queueEmail(store, {
        to: 'dark@example.com',
        ...dk.messages.invite(
          'https://gate.example.com',
          'darku',
          'admin',
          'Oakridge Condos',
          't-dark',
        ),
        kind: 'invite',
        gatePhone: GATE_A.phoneNumber,
      });
      await dk.sendQueued(store, fakeMailer, 'noreply@example.com');
      assert.strictEqual(sent.length, 1);
      const darkMsg = must(sent[0]);
      assert.ok(!darkMsg.html?.includes('cid:gate-logo'));
      assert.strictEqual(darkMsg.attachments, undefined);

      // 2. Add Light Icon (with_name default) -> email embeds Light Icon with height="32", max-width:160px, and visible brand label.
      await dk.upsertGateLogo(store, GATE_A.phoneNumber, {
        slot: 'icon',
        mime: 'image/png',
        bytes: iconBytes,
        logoMode: 'with_name',
      });
      const iconBin = await dk.getGateLogoByPhone(store, GATE_A.phoneNumber);
      assert.strictEqual(iconBin?.isBanner, false);
      assert.deepStrictEqual(iconBin?.bytes, iconBytes);
      await dk.queueEmail(store, {
        to: 'icon@example.com',
        ...dk.messages.invite(
          'https://gate.example.com',
          'iconu',
          'admin',
          'Oakridge Condos',
          't-icon',
        ),
        kind: 'invite',
        gatePhone: GATE_A.phoneNumber,
      });
      await dk.sendQueued(store, fakeMailer, 'noreply@example.com');
      assert.strictEqual(sent.length, 2);
      const iconWithNameMsg = must(sent[1]);
      const iconWithNameHeader = extractHeader(iconWithNameMsg.html);
      assert.ok(iconWithNameHeader.includes('height="32"'));
      assert.ok(iconWithNameHeader.includes('max-width:160px'));
      assert.ok(iconWithNameHeader.includes('>Oakridge Condos</span>'));
      assert.deepStrictEqual(iconWithNameMsg.attachments?.[0]?.content, iconBytes);

      // 2b. Light Icon with replace_name -> omits brand label next to icon.
      await dk.updateGateLogoSettings(store, GATE_A.phoneNumber, { logoMode: 'replace_name' });
      await dk.queueEmail(store, {
        to: 'icon-replace@example.com',
        ...dk.messages.invite(
          'https://gate.example.com',
          'iconr',
          'admin',
          'Oakridge Condos',
          't-icon-r',
        ),
        kind: 'invite',
        gatePhone: GATE_A.phoneNumber,
      });
      await dk.sendQueued(store, fakeMailer, 'noreply@example.com');
      assert.strictEqual(sent.length, 3);
      const iconReplaceHeader = extractHeader(must(sent[2]).html);
      assert.ok(iconReplaceHeader.includes('height="32"'));
      assert.ok(iconReplaceHeader.includes('alt="Oakridge Condos"'));
      assert.ok(!iconReplaceHeader.includes('>Oakridge Condos<'));

      // 3a. Add Light Banner with with_name -> prefers Light Banner and omits duplicate brand text below it.
      await dk.upsertGateLogo(store, GATE_A.phoneNumber, {
        slot: 'banner',
        mime: 'image/png',
        bytes: bannerBytes,
        logoMode: 'with_name',
      });
      const bannerBin = await dk.getGateLogoByPhone(store, GATE_A.phoneNumber);
      assert.strictEqual(bannerBin?.isBanner, true);
      assert.deepStrictEqual(bannerBin?.bytes, bannerBytes);
      await dk.queueEmail(store, {
        to: 'banner-with@example.com',
        ...dk.messages.invite(
          'https://gate.example.com',
          'bannerw',
          'admin',
          'Oakridge Condos',
          't-banner-w',
        ),
        kind: 'invite',
        gatePhone: GATE_A.phoneNumber,
      });
      await dk.sendQueued(store, fakeMailer, 'noreply@example.com');
      assert.strictEqual(sent.length, 4);
      const bannerWithMsg = must(sent[3]);
      const bannerWithHeader = extractHeader(bannerWithMsg.html);
      assert.ok(bannerWithHeader.includes('background-color:#FFFFFF'));
      assert.ok(bannerWithHeader.includes('height="48"'));
      assert.ok(
        bannerWithHeader.includes(
          'max-height:48px;max-width:320px;width:auto;height:auto;display:block;border:0;',
        ),
      );
      assert.ok(bannerWithHeader.includes('alt="Oakridge Condos"'));
      assert.ok(!bannerWithHeader.includes('>Oakridge Condos<'));
      assert.deepStrictEqual(bannerWithMsg.attachments?.[0]?.content, bannerBytes);

      // 3b. Light Banner with replace_name -> also omits duplicate brand text while keeping alt.
      await dk.updateGateLogoSettings(store, GATE_A.phoneNumber, { logoMode: 'replace_name' });
      await dk.queueEmail(store, {
        to: 'banner-replace@example.com',
        ...dk.messages.invite(
          'https://gate.example.com',
          'bannerr',
          'admin',
          'Oakridge Condos',
          't-banner-r',
        ),
        kind: 'invite',
        gatePhone: GATE_A.phoneNumber,
      });
      await dk.sendQueued(store, fakeMailer, 'noreply@example.com');
      assert.strictEqual(sent.length, 5);
      const bannerReplaceHeader = extractHeader(must(sent[4]).html);
      assert.ok(bannerReplaceHeader.includes('height="48"'));
      assert.ok(bannerReplaceHeader.includes('alt="Oakridge Condos"'));
      assert.ok(!bannerReplaceHeader.includes('>Oakridge Condos<'));

      // 4. Test email via sendGateTestEmail also uses banner sizing and omits duplicate brand text even in with_name mode.
      await dk.updateGateLogoSettings(store, GATE_A.phoneNumber, { logoMode: 'with_name' });
      const testRes = await dk.sendGateTestEmail(store, GATE_A.phoneNumber, 'test@example.com', {
        siteName: 'Oakridge Condos',
        mailer: fakeMailer,
        platformFrom: 'noreply@example.com',
      });
      assert.strictEqual(testRes.ok, true);
      assert.strictEqual(sent.length, 6);
      const testHeader = extractHeader(must(sent[5]).html);
      assert.ok(testHeader.includes('height="48"'));
      assert.ok(testHeader.includes('max-width:320px'));
      assert.ok(testHeader.includes('alt="Oakridge Condos"'));
      assert.ok(!testHeader.includes('>Oakridge Condos<'));
    }),
  );

  test('exposes hubOrigin, verifiedGateCount, and customDomain on /api/session, /api/gates, and /api/gates/:phone/domain', async () => {
    let expectedTxt = '';
    await withServer(
      async ({ store, call }) => {
        assert.strictEqual(
          dk.hubOriginForConfig({
            server: {
              host: '127.0.0.1',
              port: 3000,
              publicHost: 'hub.example.com',
              internalHosts: [],
              customDomains: { enabled: true, cnameTarget: '', aTargets: [], requireTxt: true },
              trustProxy: false,
            },
          }),
          'https://hub.example.com',
        );
        assert.strictEqual(
          dk.hubOriginForConfig({
            server: {
              host: '127.0.0.1',
              port: 3000,
              publicHost: '',
              internalHosts: [],
              customDomains: { enabled: false, cnameTarget: '', aTargets: [], requireTxt: true },
              trustProxy: false,
            },
          }),
          null,
        );

        await dk.createUser(store, {
          username: 'admin',
          password: PW,
          email: 'admin@example.com',
          createdBy: 'setup',
          mustChangePassword: false,
        });
        await dk.registerGate(store, GATE_A, 'admin');
        await dk.setPrefs(store, GATE_A.phoneNumber, {
          gateConfig: { siteName: 'Oakridge Condos' },
        });
        // Add an unverified pending gate to confirm verifiedGateCount excludes verified=false rows.
        await dk.run(
          store,
          `INSERT INTO managed_gates (phone, master_code, dks_user, dks_password, added_by, added_at, verified, system_family)
         VALUES ('5550999', '1', 'u', 'p', 'admin', now(), false, 'series30')`,
        );

        const sid = await dk.createSession(store, 'admin', {
          strong: true,
          gate: GATE_A.phoneNumber,
        });
        const cookie = `sid=${sid}`;

        // Logged-out session omits hubOrigin/verifiedGateCount; logged-in session includes them.
        const loggedOut = await call('GET', '/api/session');
        assert.strictEqual(loggedOut.status, 200);
        assert.strictEqual(loggedOut.body.loggedIn, false);
        assert.strictEqual(loggedOut.body.hubOrigin, undefined);
        assert.strictEqual(loggedOut.body.verifiedGateCount, undefined);

        const loggedIn1 = await call('GET', '/api/session', { cookie });
        assert.strictEqual(loggedIn1.status, 200);
        assert.strictEqual(loggedIn1.body.hubOrigin, 'https://gate.example.com');
        assert.strictEqual(loggedIn1.body.verifiedGateCount, 1);
        assert.strictEqual((loggedIn1.body.gate as Record<string, unknown>).customDomain, null);

        // Register second verified gate -> verifiedGateCount becomes 2 everywhere.
        await dk.registerGate(store, GATE_B, 'admin');
        await dk.setPrefs(store, GATE_B.phoneNumber, { gateConfig: { siteName: 'Pinehurst HOA' } });

        const domGet = await call('GET', `/api/gates/${GATE_A.phoneNumber}/domain`, { cookie });
        assert.strictEqual(domGet.status, 200);
        assert.strictEqual(domGet.body.hubOrigin, 'https://gate.example.com');
        assert.strictEqual(domGet.body.verifiedGateCount, 2);

        const domPut = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/domain`, {
          cookie,
          body: { domain: 'oakridge.hoa.org' },
        });
        assert.strictEqual(domPut.status, 200);
        assert.strictEqual(domPut.body.hubOrigin, 'https://gate.example.com');
        assert.strictEqual(domPut.body.verifiedGateCount, 2);
        expectedTxt = dk.toText((domPut.body.expected as Record<string, unknown>).txtValue);

        // Pending domain is NOT returned as customDomain on GET /api/gates.
        const gatesPending = await call('GET', '/api/gates', { cookie });
        const pendingGateA = must(
          (gatesPending.body.gates as Array<Record<string, unknown>>).find(
            (g) => g.phoneNumber === GATE_A.phoneNumber,
          ),
        );
        assert.strictEqual(pendingGateA.customDomain, null);

        // Verify DNS -> verified domain appears in GET /api/gates and GET /api/session.gate.customDomain.
        const domVerify = await call('POST', `/api/gates/${GATE_A.phoneNumber}/domain/verify`, {
          cookie,
          body: {},
        });
        assert.strictEqual(domVerify.status, 200);
        assert.strictEqual(domVerify.body.hubOrigin, 'https://gate.example.com');
        assert.strictEqual(domVerify.body.verifiedGateCount, 2);
        assert.strictEqual(
          domVerify.body.ok,
          true,
          `expected verify ok, got ${JSON.stringify(domVerify.body)}`,
        );

        const gatesVerified = await call('GET', '/api/gates', { cookie });
        const gList = gatesVerified.body.gates as Array<Record<string, unknown>>;
        const gA = must(gList.find((g) => g.phoneNumber === GATE_A.phoneNumber));
        const gB = must(gList.find((g) => g.phoneNumber === GATE_B.phoneNumber));
        assert.strictEqual(gA.customDomain, 'oakridge.hoa.org');
        assert.strictEqual(gB.customDomain, null);

        const loggedIn2 = await call('GET', '/api/session', { cookie });
        assert.strictEqual(loggedIn2.status, 200);
        assert.strictEqual(loggedIn2.body.hubOrigin, 'https://gate.example.com');
        assert.strictEqual(loggedIn2.body.verifiedGateCount, 2);
        assert.strictEqual(
          (loggedIn2.body.gate as Record<string, unknown>).customDomain,
          'oakridge.hoa.org',
        );

        const domDel = await call('DELETE', `/api/gates/${GATE_A.phoneNumber}/domain`, { cookie });
        assert.strictEqual(domDel.status, 200);
        assert.strictEqual(domDel.body.ok, true);
        assert.strictEqual(domDel.body.hubOrigin, 'https://gate.example.com');
        assert.strictEqual(domDel.body.verifiedGateCount, 2);
      },
      {
        domainResolver: {
          resolveCname: async (h) => (h === 'oakridge.hoa.org' ? ['gate.example.com'] : []),
          resolve4: async () => [],
          resolve6: async () => [],
          resolveTxt: async () => (expectedTxt ? [[expectedTxt]] : []),
        },
      },
    )();
  });
});
