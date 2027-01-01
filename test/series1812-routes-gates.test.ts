// Route-level integration tests for Series 1812 gates, connections, schedules, and local-sync routes (Wave 3.5).
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import pg from 'pg';
import * as dk from '../index.ts';
import {
  ANSWER_ON_RINGS_OFFSET,
  blankData1812,
  EMAIL_SMTP_PORT_OFFSET,
  EXPANSION_RELAY_COUNT_OFFSET,
  HANG_UP_OFFSET,
  NUMBER_RINGS_OFFSET,
  RELAY_COUNT,
  RELAY_STRIDE,
  RELAY_TONE_NONE,
  RELAYS_OFFSET,
  STRIKE_TIME_MIN_OFFSET,
  STRIKE_TIME_TRIES_OFFSET,
  SYSTEM_ATT_NUM_OFFSET,
  TALK_TIME_OFFSET,
} from '../src/board-1812.ts';
import { Application } from '../web/app.ts';

const PW = 'correct horse battery staple';

function testConnection() {
  if (process.env.TEST_DATABASE_URL) return { connectionString: process.env.TEST_DATABASE_URL };
  try {
    const { database } = dk.loadConfig({ args: [] });
    return dk.connectionSettings(database, database.testName);
  } catch {
    const raw = JSON.parse(
      fs.readFileSync(path.join(import.meta.dirname, '..', 'config.json'), 'utf8'),
    ) as { database?: Record<string, unknown> };
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-1812-routes-db-'));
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

// Builds a valid 6,144-byte data1812.bin image that passes checkRoundTrip1812 cleanly.
function validData1812(masterCode = '1234'): Buffer {
  const buf = blankData1812();
  buf.fill(0, 0x000b, 0x0049);
  buf.fill(0, 0x0110, 0x0239);
  buf.fill(0, 0x023b, 0x0270);
  buf.fill(0, 0x02d1, 0x0321);
  buf.fill(0, 0x0321, 0x053d);
  buf.fill(0, 0x053d, 0x06c1);
  buf.fill(0, 0x178d, 0x17d2);
  for (let i = 0; i < 4; i++) {
    buf.fill(0xff, 0x053d + i * 7 + 1, 0x053d + i * 7 + 5);
    buf.fill(0xff, 0x0588 + i * 7 + 1, 0x0588 + i * 7 + 5);
  }
  buf.fill(0xff, 0x057d, 0x0581);
  buf.fill(0xff, 0x0583, 0x0587);
  for (let i = 0; i < 30; i++) buf.fill(0xff, 0x0321 + i * 18 + 0x0f, 0x0321 + i * 18 + 0x12);
  for (let i = 0; i < 10; i++) buf.fill(0xff, 0x05b8 + i * 24 + 0x0f, 0x05b8 + i * 24 + 0x17);
  for (let i = 0; i < 20; i++) buf.fill(0xff, 0x02d1 + i * 4, 0x02d1 + i * 4 + 4);
  buf[TALK_TIME_OFFSET] = 60;
  buf[NUMBER_RINGS_OFFSET] = 4;
  buf[HANG_UP_OFFSET] = 3;
  buf[ANSWER_ON_RINGS_OFFSET] = 2;
  buf[SYSTEM_ATT_NUM_OFFSET] = 5;
  buf[STRIKE_TIME_TRIES_OFFSET] = 3;
  buf[STRIKE_TIME_MIN_OFFSET] = 2;
  buf.writeUInt16LE(587, EMAIL_SMTP_PORT_OFFSET);
  buf[EXPANSION_RELAY_COUNT_OFFSET] = 2;
  for (let i = 0; i < RELAY_COUNT; i++) {
    const off = RELAYS_OFFSET + i * RELAY_STRIDE;
    buf[off + 0x0f] = 5;
    buf[off + 0x10] = RELAY_TONE_NONE;
    buf[off + 0x11] = RELAY_TONE_NONE;
    buf[off + 0x12] = RELAY_TONE_NONE;
    buf[off + 0x13] = RELAY_TONE_NONE;
  }
  buf.writeUInt16LE(Number(masterCode), 0);
  return buf;
}

function emptyRcvOut1812(): Buffer {
  const buf = Buffer.alloc(6528, 0xff);
  buf[0] = 0x00;
  buf.writeUInt16LE(1, 1);
  buf.writeUInt16LE(1, 3);
  return buf;
}

async function waitFor(fn: () => Promise<unknown>, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('waitFor timed out');
}

interface Reply {
  status: number;
  body: Record<string, unknown>;
  raw: string;
}
type Caller = (
  method: string,
  url: string,
  body?: Record<string, unknown> | null,
) => Promise<Reply>;

async function withServer(
  fn: (ctx: {
    app: Application;
    store: dk.Store;
    call: Caller;
    soap: Array<{ op: string; body: string }>;
  }) => Promise<void>,
  opts: { enable1812Writes?: boolean; soapData?: Buffer } = {},
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-1812-routes-'));
  const schema = `t_${crypto.randomBytes(6).toString('hex')}`;
  const soap: Array<{ op: string; body: string }> = [];
  const soapData = opts.soapData ?? validData1812('1234');

  const soapServer = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      const action =
        String(req.headers.soapaction || '')
          .replace(/"/g, '')
          .split('/')
          .pop() || '';
      soap.push({ op: action, body: raw });
      let result = 'OK';
      if (action === 'CheckLogin') result = 'OK';
      else if (action === 'StartSessionSystem1812Cell' || action === 'StartSessionSystem1812')
        result = 'sess-1812';
      else if (action === 'WaitForSession' || action === 'GetSessionStatus')
        result = 'Session Complete: Success';
      else if (action === 'GetDataFile') result = soapData.toString('hex');
      res.writeHead(200, { 'content-type': 'text/xml; charset=utf-8' });
      res.end(
        `<?xml version="1.0" encoding="utf-8"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">` +
          `<soap:Body><${action}Response xmlns="http://tempuri.org/">` +
          `<${action}Result>${result}</${action}Result>` +
          `</${action}Response></soap:Body></soap:Envelope>`,
      );
    });
  });
  await new Promise<void>((resolve) => soapServer.listen(0, '127.0.0.1', () => resolve()));
  const soapPort = (soapServer.address() as net.AddressInfo).port;

  let app: Application | null = null;
  try {
    const file = path.join(dir, 'config.json');
    fs.writeFileSync(
      file,
      JSON.stringify({
        server: { publicHost: 'hub.example.com' },
        paths: { media: path.join(dir, 'media'), logs: path.join(dir, 'logs') },
        dks: {
          url: `http://127.0.0.1:${soapPort}/DkWebService.asmx`,
          enable1812Writes: opts.enable1812Writes ?? false,
        },
        transports: { network: { allowedPorts: [1040, 1500] } },
      }),
      { mode: 0o600 },
    );

    app = new Application({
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
      password: PW,
      email: 'admin@example.org',
      createdBy: 'setup',
      mustChangePassword: false,
    });
    const cookie = `sid=${await dk.createSession(store, 'admin', { strong: true })}`;
    const call: Caller = (method, url, body = null) =>
      new Promise((resolve, reject) => {
        const payload = body === null ? null : JSON.stringify(body);
        const headers: Record<string, string | number> = {
          Host: 'hub.example.com',
          Cookie: cookie,
        };
        if (method !== 'GET') headers.Origin = 'https://hub.example.com';
        if (payload !== null) {
          headers['Content-Type'] = 'application/json';
          headers['Content-Length'] = Buffer.byteLength(payload);
        }
        const req = http.request({ host: '127.0.0.1', port, method, path: url, headers }, (res) => {
          let raw = '';
          res.on('data', (chunk) => {
            raw += chunk;
          });
          res.on('end', () => {
            let parsed: Record<string, unknown> = {};
            try {
              parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
            } catch {
              /* non-JSON */
            }
            resolve({ status: res.statusCode || 0, body: parsed, raw });
          });
        });
        req.on('error', reject);
        if (payload !== null) req.write(payload);
        req.end();
      });

    await fn({ app, store, call, soap });
  } finally {
    if (app) await app.stop('test');
    soapServer.closeAllConnections?.();
    await new Promise<void>((resolve) => soapServer.close(() => resolve()));
    const pool = new pg.Pool(TEST_DB);
    try {
      await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    } finally {
      await pool.end();
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test(
  'gates routes: add 1812 cloud gate, reject unsupported connTypes, immutable systemFamily, local-serial add & login with boardInfo',
  { timeout: 60000 },
  () =>
    withServer(async ({ store, call, soap }) => {
      // Unsupported connection types on 1812 return 400.
      for (const badType of ['dks_data_ip', 'dks_voip', 'serial_bridge'] as const) {
        const res = await call('POST', '/api/gates', {
          phoneNumber: '5551801',
          masterCode: '1234',
          dksUser: 'u',
          dksPassword: 'p',
          systemFamily: 'series1812',
          connType: badType,
        });
        assert.equal(res.status, 400, `expected 400 for ${badType} on series1812`);
      }

      // Add a new 1812 dks_cellular gate end-to-end (beginAddGate -> recordGateState / applyPull -> confirmGate).
      const addCloud = await call('POST', '/api/gates', {
        phoneNumber: '5551802',
        masterCode: '1234',
        dksUser: 'u',
        dksPassword: 'p',
        systemFamily: 'series1812',
        connType: 'dks_cellular',
        gateConfig: { areaCodes: '255 Area Codes' },
      });
      assert.equal(addCloud.status, 202, JSON.stringify(addCloud.body));
      try {
        await waitFor(async () => {
          const job = (await call('GET', '/api/gate-add')).body.job as {
            state?: string;
            error?: string;
            log?: string[];
          } | null;
          if (job?.state === 'failed')
            throw new Error(`gate-add failed: ${job.error || JSON.stringify(job.log)}`);
          return (
            await dk.one<{ verified: boolean }>(
              store,
              'SELECT verified FROM managed_gates WHERE phone = $1',
              ['5551802'],
            )
          )?.verified;
        });
      } catch (err) {
        throw new Error(`${(err as Error).message}; soap=${soap.map((s) => s.op).join(',')}`, {
          cause: err,
        });
      }
      assert.ok(soap.some((s) => s.op === 'StartSessionSystem1812Cell'));

      const cloudInfo = await call('GET', '/api/gates/5551802');
      assert.equal(cloudInfo.status, 200);
      assert.equal(cloudInfo.body.systemFamily, 'series1812');
      assert.equal(cloudInfo.body.boardInfo, null);
      assert.deepEqual(
        cloudInfo.body.capabilities,
        dk.capabilitiesFor(
          { connType: 'dks_cellular', systemFamily: 'series1812' },
          { enable1812Writes: false },
        ),
      );

      const cloudLogin = await call('GET', '/api/gates/5551802/login');
      assert.equal(cloudLogin.status, 200);
      assert.equal(cloudLogin.body.systemFamily, 'series1812');
      assert.equal(cloudLogin.body.boardInfo, null);
      assert.deepEqual(
        cloudLogin.body.capabilities,
        dk.capabilitiesFor(
          { connType: 'dks_cellular', systemFamily: 'series1812' },
          { enable1812Writes: false },
        ),
      );

      // systemFamily is immutable on PUT /login, and dks_data_ip / dks_voip return 400.
      assert.equal(
        (await call('PUT', '/api/gates/5551802/login', { systemFamily: 'series30' })).status,
        400,
      );
      assert.equal(
        (await call('PUT', '/api/gates/5551802/login', { connType: 'dks_data_ip' })).status,
        400,
      );
      assert.equal(
        (await call('PUT', '/api/gates/5551802/login', { connType: 'dks_voip' })).status,
        400,
      );
    }),
);

test(
  'gates routes: local-serial add and login on series1812 persist boardInfo and enforce 6,144-byte data1812.bin',
  { timeout: 60000 },
  () =>
    withServer(async ({ store, call }) => {
      const data = validData1812('5678');

      // POST /api/gates/local-serial rejects wrong image size (e.g. 100 bytes) and invalid boardInfo.
      assert.equal(
        (
          await call('POST', '/api/gates/local-serial', {
            phoneNumber: '5551803',
            masterCode: '5678',
            systemFamily: 'series1812',
            initialImageB64: Buffer.alloc(100).toString('base64'),
          })
        ).status,
        400,
      );
      assert.equal(
        (
          await call('POST', '/api/gates/local-serial', {
            phoneNumber: '5551803',
            masterCode: '5678',
            systemFamily: 'series1812',
            initialImageB64: data.toString('base64'),
            boardInfo: { boardId: 999, fwRev: 14, compatSuffix: 'A' },
          })
        ).status,
        400,
      );

      // POST /api/gates/local-serial succeeds for 1812 with 6,144-byte data1812.bin and persists boardInfo.
      const boardInfo = { boardId: 1971, fwRev: 14, compatSuffix: 'A' };
      const localAdd = await call('POST', '/api/gates/local-serial', {
        phoneNumber: '5551803',
        masterCode: '5678',
        systemFamily: 'series1812',
        initialImageB64: data.toString('base64'),
        boardInfo,
        gateConfig: { areaCodes: '255 Area Codes' },
      });
      assert.equal(localAdd.status, 201);
      assert.equal(localAdd.body.phoneNumber, '5551803');
      const localRow = await dk.one<{
        verified: boolean;
        system_family: string;
        board_info: dk.BoardInfo;
      }>(store, 'SELECT verified, system_family, board_info FROM managed_gates WHERE phone = $1', [
        '5551803',
      ]);
      assert.equal(localRow?.verified, true);
      assert.equal(localRow?.system_family, 'series1812');
      assert.deepEqual(localRow?.board_info, boardInfo);

      const localInfo = await call('GET', '/api/gates/5551803');
      assert.equal(localInfo.status, 200);
      assert.equal(localInfo.body.systemFamily, 'series1812');
      assert.deepEqual(localInfo.body.boardInfo, { ...boardInfo, notices: [] });
      assert.deepEqual(
        localInfo.body.capabilities,
        dk.capabilitiesFor(
          { connType: 'local_serial', systemFamily: 'series1812' },
          { enable1812Writes: false },
        ),
      );

      // POST /api/gates/:phone/login/local-serial updates masterCode + boardInfo with 6,144-byte data1812.bin.
      await dk.registerGate(
        store,
        {
          phoneNumber: '5551804',
          systemFamily: 'series1812',
          connType: 'dks_cellular',
          masterCode: '1234',
          dksUser: 'u',
          dksPassword: 'p',
        },
        'admin',
      );
      const newBoardInfo = { boardId: 1971, fwRev: 16, compatSuffix: 'B' };

      const switched = await call('POST', '/api/gates/5551804/login/local-serial', {
        masterCode: '5678',
        verifiedImageB64: data.toString('base64'),
        boardInfo: newBoardInfo,
      });
      assert.equal(switched.status, 200);
      assert.equal(switched.body.connType, 'local_serial');
      assert.equal(switched.body.systemFamily, 'series1812');
      assert.deepEqual(switched.body.boardInfo, { ...newBoardInfo, notices: [] });
      assert.deepEqual(
        switched.body.capabilities,
        dk.capabilitiesFor(
          { connType: 'local_serial', systemFamily: 'series1812' },
          { enable1812Writes: false },
        ),
      );
      assert.deepEqual((await dk.getGate(store, '5551804'))?.boardInfo, newBoardInfo);
    }),
);

test(
  'connections, schedules, and local-sync routes on series1812: send preview vs 409, schedule guards, relay-event 409 before Zod',
  { timeout: 60000 },
  () =>
    withServer(async ({ store, call }) => {
      const cellPhone = '5551810';
      const localPhone = '5551811';
      const baseData = validData1812('1234');
      await dk.registerGate(
        store,
        {
          phoneNumber: cellPhone,
          systemFamily: 'series1812',
          connType: 'dks_cellular',
          masterCode: '1234',
          dksUser: 'u',
          dksPassword: 'p',
        },
        'admin',
      );
      await dk.registerGate(
        store,
        {
          phoneNumber: localPhone,
          systemFamily: 'series1812',
          connType: 'local_serial',
          masterCode: '1234',
          dksUser: '',
          dksPassword: '',
          serialBaud: 19200,
        },
        'admin',
      );
      await dk.applyPull(store, cellPhone, { 'data1812.bin': baseData }, null);
      await dk.applyPull(store, localPhone, { 'data1812.bin': baseData }, null);

      // Edit one byte in the working copy so GET /send returns changedBlocks['data1812.bin'].
      const edited = Buffer.from(baseData);
      edited[TALK_TIME_OFFSET] = 90;
      await dk.saveCacheFiles(store, cellPhone, { 'data1812.bin': edited }, null);

      // GET /send still returns 200 preview with 64-byte block map even when writesEnabled is false.
      const preview = await call('GET', `/api/gates/${cellPhone}/send`);
      assert.equal(preview.status, 200);
      const blocks = preview.body.changedBlocks as Record<string, number[]>;
      assert.ok(Array.isArray(blocks['data1812.bin']));
      assert.ok(blocks['data1812.bin'].includes(Math.floor(TALK_TIME_OFFSET / 64)));

      // POST /send fails fast with 409 when writesEnabled is false.
      const sendRes = await call('POST', `/api/gates/${cellPhone}/send`, { confirm: true });
      assert.equal(sendRes.status, 409);

      // Schedules: send is 409 while !writesEnabled; non-snapshots on local_serial are 400; snapshots allowed.
      assert.equal(
        (
          await call('POST', `/api/gates/${cellPhone}/schedules`, {
            days: [1],
            time: '09:00',
            actions: ['send'],
            enabled: true,
          })
        ).status,
        409,
      );
      const cellTxSched = await call('POST', `/api/gates/${cellPhone}/schedules`, {
        days: [1],
        time: '09:00',
        actions: ['transactions'],
        enabled: true,
      });
      assert.equal(cellTxSched.status, 201);
      assert.equal(
        (
          await call('PUT', `/api/gates/${cellPhone}/schedules/${String(cellTxSched.body.id)}`, {
            days: [1],
            time: '09:00',
            actions: ['send'],
            enabled: true,
          })
        ).status,
        409,
      );
      // PUT preserves an already-stored paused 'send' action while editing other schedule fields.
      const storedSendSched = await dk.saveSchedule(store, cellPhone, 'admin', {
        days: [1],
        time: '09:00',
        actions: ['send', 'transactions'],
        enabled: true,
      });
      assert.ok(storedSendSched);
      const preservedSendPut = await call(
        'PUT',
        `/api/gates/${cellPhone}/schedules/${storedSendSched.id}`,
        {
          days: [1, 3],
          time: '10:30',
          actions: ['send', 'transactions'],
          enabled: false,
        },
      );
      assert.equal(preservedSendPut.status, 200);
      assert.deepEqual(preservedSendPut.body.actions, ['send', 'transactions']);
      assert.equal(preservedSendPut.body.time, '10:30');
      assert.equal(preservedSendPut.body.enabled, false);

      assert.equal(
        (
          await call('POST', `/api/gates/${localPhone}/schedules`, {
            days: [1],
            time: '09:00',
            actions: ['send'],
            enabled: true,
          })
        ).status,
        409,
      );
      assert.equal(
        (
          await call('POST', `/api/gates/${localPhone}/schedules`, {
            days: [1],
            time: '09:00',
            actions: ['transactions'],
            enabled: true,
          })
        ).status,
        400,
      );
      assert.equal(
        (
          await call('POST', `/api/gates/${localPhone}/schedules`, {
            days: [1],
            time: '09:00',
            actions: ['snapshots'],
            enabled: true,
          })
        ).status,
        201,
      );

      // local-sync: relay-event returns 409 for 1812 BEFORE Zod parseInput (invalid empty body).
      const relayEvent = await call('POST', `/api/gates/${localPhone}/local-sync/relay-event`, {});
      assert.equal(relayEvent.status, 409);
      assert.match(dk.toText(relayEvent.body.error || ''), /relay|1812/i);

      // local-sync: begin { what: 'relays' } returns 409 (plain English).
      const relayBegin = await call('POST', `/api/gates/${localPhone}/local-sync/begin`, {
        what: 'relays',
      });
      assert.equal(relayBegin.status, 409);
      assert.ok(dk.toText(relayBegin.body.error || '').length > 0);

      // local-sync: begin + complete for residents and transactions succeed over HTTP on 1812.
      const beginRes = await call('POST', `/api/gates/${localPhone}/local-sync/begin`, {
        what: 'residents',
      });
      assert.equal(beginRes.status, 200);
      assert.equal(beginRes.body.systemFamily, 'series1812');
      assert.equal(beginRes.body.imageSizeBytes, 6144);
      const doneRes = await call(
        'POST',
        `/api/gates/${localPhone}/local-sync/${String(beginRes.body.leaseId)}/complete`,
        {
          imageB64: baseData.toString('base64'),
          boardInfo: { boardId: 1971, fwRev: 14, compatSuffix: 'A' },
        },
      );
      assert.equal(doneRes.status, 200);

      const beginTx = await call('POST', `/api/gates/${localPhone}/local-sync/begin`, {
        what: 'transactions',
      });
      assert.equal(beginTx.status, 200);
      assert.equal(beginTx.body.systemFamily, 'series1812');
      const doneTx = await call(
        'POST',
        `/api/gates/${localPhone}/local-sync/${String(beginTx.body.leaseId)}/complete`,
        {
          rcvOutB64: emptyRcvOut1812().toString('base64'),
        },
      );
      assert.equal(doneTx.status, 200);
    }),
);
