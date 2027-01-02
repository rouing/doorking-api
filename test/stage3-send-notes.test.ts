/**
 * Stage 3 send-note persistence tests (Group B):
 *   - A-9: Web Serial lease expiry persists `lease.preparedSend.notes` in the failed send History event.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import pg from 'pg';
import * as dk from '../index.ts';
import { must } from './helpers/assert.ts';
import { waitForAppIdle, type TestApplication } from './helpers/gate-cache-harness.ts';
import { Application } from '../web/app.ts';

function testConnection() {
  if (process.env.TEST_DATABASE_URL) return { connectionString: process.env.TEST_DATABASE_URL };
  try {
    const { database } = dk.loadConfig({ args: [] });
    return dk.connectionSettings(database, database.testName);
  } catch {
    const raw = JSON.parse(
      fs.readFileSync(path.join(import.meta.dirname, '..', 'config.json'), 'utf8'),
    ) as { database?: Record<string, unknown> };
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-stage3-send-notes-db-'));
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

function syntheticFiles(): {
  'names.bin': Buffer;
  'phone.bin': Buffer;
  'cards.bin': Buffer;
} {
  const names = Buffer.alloc(64000, 0xff);
  for (const f of dk.GATE_SETTING_FIELDS) {
    if (f.type.maxLength) names.fill(0x20, f.offset, f.offset + f.type.size);
    if (/^sec\d+tz\d(Relays|Floors)$/.test(f.key)) names.fill(0, f.offset, f.offset + f.type.size);
  }
  for (const [from, to] of [
    [0x100, 0x114],
    [0x144, 0x145],
    [0x179, 0x18d],
  ])
    names.fill(0x20, from, to);
  names[0x40] = 3; // 3-digit directory codes
  names[dk.TRACKER_STRIKE_OFFSETS[1]] = 5; // Relay 1 strike time 5s (locked when Tracker 1 is on)
  const b = dk.addEntry(
    {
      names,
      phone: Buffer.alloc(30080, 0xff),
      cards: Buffer.alloc(32000, 0xff),
      areaCodeMode: 255,
    },
    {
      directoryCode: '101',
      name: 'Smith, J',
      areaCode: '214',
      phone: '5550101',
      entryCode: '4821',
      securityLevel: 0,
      hidden: false,
      cards: [],
    },
  );
  return { 'names.bin': b.names, 'phone.bin': b.phone, 'cards.bin': b.cards };
}

interface Reply {
  status: number;
  body: Record<string, unknown>;
}

async function withServer(
  fn: (ctx: {
    app: Application;
    store: dk.Store;
    call: (method: string, url: string, body?: Record<string, unknown> | null) => Promise<Reply>;
  }) => Promise<void>,
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-stage3-send-notes-'));
  const schema = `t_${crypto.randomBytes(6).toString('hex')}`;
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(
    file,
    JSON.stringify({
      server: { publicHost: 'hub.example.com' },
      paths: { media: path.join(dir, 'media'), logs: path.join(dir, 'logs') },
    }),
    { mode: 0o600 },
  );
  const app = new Application({
    config: dk.loadConfig({ file, env: {}, args: ['--port', '0'] }),
    cameras: dk.createCameraRunner({}),
    mailer: null,
    storeOptions: { connection: TEST_DB, keyFile: path.join(dir, 'key'), schema },
  });
  await app.start();
  const port = app.port();
  const store = app.db();
  await dk.createUser(store, {
    username: 'admin',
    password: 'correct horse battery staple',
    email: 'admin@example.org',
    createdBy: 'setup',
    mustChangePassword: false,
  });
  const token = await dk.createSession(store, 'admin', { strong: true });
  const call = (
    method: string,
    url: string,
    body?: Record<string, unknown> | null,
  ): Promise<Reply> => {
    const { promise, resolve, reject } = Promise.withResolvers<Reply>();
    const payload = body === undefined || body === null ? null : JSON.stringify(body);
    const headers: Record<string, string | number> = {
      Host: 'hub.example.com',
      Cookie: `sid=${token}`,
    };
    if (method !== 'GET') headers.Origin = 'https://hub.example.com';
    if (payload !== null) {
      Object.assign(headers, {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
      });
    }
    const req = http.request({ host: '127.0.0.1', port, method, path: url, headers }, (res) => {
      let raw = '';
      res.on('data', (chunk) => {
        raw += chunk;
      });
      res.on('end', () =>
        resolve({
          status: res.statusCode || 0,
          body: raw.startsWith('{') ? (JSON.parse(raw) as Record<string, unknown>) : {},
        }),
      );
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
    return promise;
  };
  try {
    await fn({ app, store, call });
  } finally {
    await app.stop('test');
    const cleanup = new pg.Pool(TEST_DB);
    try {
      await cleanup.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    } finally {
      await cleanup.end();
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test(
  'Web Serial send lease expiry stores preparedSend.notes in failed send History event (A-9)',
  { timeout: 60000 },
  () =>
    withServer(async ({ app, store, call }) => {
      const image = dk.packFullHttpBin(syntheticFiles());
      const add = await call('POST', '/api/gates/local-serial', {
        masterCode: '1234',
        systemFamily: 'series30',
        serialBaud: 19200,
        initialImageB64: image.toString('base64'),
      });
      assert.equal(add.status, 201, JSON.stringify(add.body));
      const phone = String(add.body.phoneNumber);
      const G = `/api/gates/${phone}`;

      // Enable Tracker 1 so Relay 1 strike time (5s) produces a TRACKER_LOCKED note on send prepare.
      const prefsRes = await call('PUT', `${G}/prefs`, {
        tracker: { enabled: true, tracker1: true, tracker2: false },
      });
      assert.equal(prefsRes.status, 200, JSON.stringify(prefsRes.body));
      const editRes = await call('PUT', `${G}/residents/101`, { entryCode: '9999' });
      assert.equal(editRes.status, 200, JSON.stringify(editRes.body));

      const preview = await call('GET', `${G}/send`);
      assert.equal(preview.status, 200, JSON.stringify(preview.body));
      const diffHash = String(preview.body.diffHash);

      const begin = await call('POST', `${G}/local-sync/begin`, {
        what: 'send',
        expectedDiffHash: diffHash,
      });
      assert.equal(begin.status, 200, JSON.stringify(begin.body));

      const mods = (app as unknown as TestApplication).modules;
      const lease = must(mods.jobs.currentJob(phone).lease);
      const expectedNotes = must(lease.preparedSend?.notes);
      assert.ok(
        expectedNotes.some((n) => n.code === 'TRACKER_LOCKED' && n.key === 'relay1Time'),
        JSON.stringify(expectedNotes),
      );

      lease.expiresAt = 0;
      await mods.jobs.pruneExpiredLease(phone, Date.now());
      const jobRes = await call('GET', `${G}/job`);
      assert.equal(jobRes.status, 200, JSON.stringify(jobRes.body));
      assert.match(String(jobRes.body.error), /timed out/i);

      // The expiry handler persists History asynchronously via trackWork.
      await waitForAppIdle({ jobs: mods.jobs }, { timeoutMs: 5_000 });
      const history = await dk.listHistory(store, phone);
      const failedSend = history.find(
        (e) => e.action === 'send' && e.summary === 'Send to gate failed' && e.result === 'failed',
      );
      assert.ok(failedSend, 'expected failed send History event after lease expiry');
      assert.deepEqual(failedSend.notes, expectedNotes);
    }),
);
