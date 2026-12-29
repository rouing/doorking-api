// Run with: node --test test/bridge-admin.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import * as dk from '../index.ts';
import { Application } from '../web/app.ts';
import { createJobs } from '../web/jobs.ts';
import {
  generateDeviceKeyPair,
  isValidAtCommand,
  signAuthPayload,
} from './fixtures/bridge/protocol.mjs';
import { SimDevice } from './fixtures/bridge/sim-device.mjs';
import type { BridgeLinks } from '../src/transports/bridge-stream.ts';
import { must } from './helpers/assert.ts';

function makeConn() {
  const sentText: Array<Record<string, unknown>> = [];
  let closed = false;
  const handle: dk.BridgeConnectionHandle = {
    connectedSince: new Date().toISOString(),
    sendText: (msg) => {
      if (closed) return false;
      sentText.push(msg);
      return true;
    },
    sendBinary: () => !closed,
    ping: () => !closed,
    close: () => {
      closed = true;
    },
    terminate: () => {
      closed = true;
    },
  };
  return {
    handle,
    sentText,
    markClosed: () => {
      closed = true;
    },
  };
}

function makeStatusReply(id: number, variant: 'p4-eth' | 'p4-wifi6', features: string[]) {
  return {
    type: 'admin_result' as const,
    id,
    ok: true,
    firmware: '1.7.0',
    idf: 'v6.1.1',
    boardVariant: variant,
    chipRev: 'v3.1',
    keySource: variant === 'p4-eth' ? 'ecdsa_efuse' : 'nvs_sw',
    features,
    flashEncryptionEnabled: true,
    nvsEncrypted: true,
    uptimeS: 42,
    resetReason: 'power_on',
    crash: null,
    heap: { internalFree: 200000, internalMinFree: 180000, psramFree: 32000000 },
    stacks: { main: 4096 },
    network: {
      link: variant === 'p4-eth' ? 'ethernet' : 'wifi',
      ethLinkUp: variant === 'p4-eth',
      ipv4Mode: 'dhcp',
      ipv4: '192.0.2.10',
      gateway: '192.0.2.1',
      dns: '192.0.2.1',
      ...(variant === 'p4-wifi6'
        ? { wifiSsid: 'GateWiFi', wifiRssi: -55 }
        : { wifiSsid: 'ShouldBeNulled', wifiRssi: -99 }),
    },
    server: { host: 'gate.example.test', state: 'assigned' },
    serial: {
      ready: true,
      baud: 19200,
      usbVid: '1a86',
      usbPid: '55d3',
      rxBytes: 10,
      txBytes: 20,
      dropped: 0,
    },
    radio: { state: 'ok', profileVerified: false, lastResult: 'ok' },
    config: { configured: true, linked: true, lastChange: 'none' },
    clock: { floorSet: true, lastServerTimeAt: '2026-12-14T00:00:00Z' },
  };
}

test('Task 10.1: bridgeAdminFailure maps AC-30 codes and attaches radio extra fields', () => {
  const cases: Array<[string, number, string]> = [
    ['offline', 503, 'BRIDGE_OFFLINE'],
    ['busy', 409, 'BRIDGE_ADMIN_BUSY'],
    ['in_flight', 409, 'BRIDGE_ADMIN_BUSY'],
    ['session_open', 409, 'BRIDGE_IN_USE'],
    ['unsupported', 501, 'BRIDGE_ADMIN_UNSUPPORTED'],
    ['not_implemented', 501, 'BRIDGE_ADMIN_UNSUPPORTED'],
    ['radio_unverified', 409, 'BRIDGE_RADIO_UNVERIFIED'],
    ['radio_profile_unverified', 409, 'BRIDGE_RADIO_UNVERIFIED'],
    ['radio_query_unsupported', 409, 'BRIDGE_RADIO_QUERY_UNSUPPORTED'],
    ['radio_update_mode', 409, 'BRIDGE_RADIO_UPDATE_MODE'],
    ['radio_no_entry_reply', 502, 'BRIDGE_RADIO_NO_ENTRY'],
    ['radio_line_busy', 503, 'BRIDGE_RADIO_LINE_BUSY'],
    ['not_registered', 409, 'BRIDGE_NOT_REGISTERED'],
    ['serial_unavailable', 503, 'BRIDGE_NOT_READY'],
    ['usb_disconnected', 503, 'BRIDGE_USB_UNPLUGGED'],
    ['save_failed', 502, 'BRIDGE_SAVE_FAILED'],
    ['timeout', 504, 'BRIDGE_ADMIN_TIMEOUT'],
    ['lost', 502, 'BRIDGE_ADMIN_LOST'],
    ['revoked', 409, 'BRIDGE_REVOKED'],
    ['invalid_arg', 400, 'BAD_REQUEST'],
    ['invalid_field', 400, 'BAD_REQUEST'],
    ['invalid_request', 400, 'BAD_REQUEST'],
    ['bad_request', 400, 'BAD_REQUEST'],
    ['unknown_op', 502, 'BRIDGE_ADMIN_REFUSED'],
  ];

  for (const [input, status, code] of cases) {
    const err = dk.bridgeAdminFailure(input);
    assert.equal(err.status, status, `status for ${input}`);
    assert.equal(err.code, code, `code for ${input}`);
  }

  for (const code of ['radio_no_reply', 'radio_bad_reply']) {
    const results = [{ command: 'AT+SF=9', reply: '', ok: false }];
    const err = dk.bridgeAdminFailure(code, { radio: 'unknown', exitConfirmed: false, results });
    assert.equal(err.status, 502);
    assert.equal(err.code, 'BRIDGE_RADIO_NO_REPLY');
    assert.equal(err.radio, 'unknown');
    assert.equal(err.exitConfirmed, false);
    assert.deepEqual(err.results, results);
  }

  const readbackErr = dk.bridgeAdminFailure('e220_readback_failed');
  assert.equal(readbackErr.status, 502);
  assert.equal(readbackErr.code, 'BRIDGE_RADIO_NO_REPLY');
  assert.equal(
    readbackErr.message,
    'Settings were written but could not be confirmed. Read the radio again.',
  );
});

test('Task 10.1: adminCall enforces one-in-flight, drops mismatched id, handles RC-26 & p4-eth wifi nulling', async () => {
  const links = dk.createBridgeLinks();
  const deviceId = '0123456789abcdef';

  // Offline throws 503 BRIDGE_OFFLINE immediately (no startup grace).
  await assert.rejects(
    links.adminCall(deviceId, 'status_get'),
    (err: dk.BridgeAdminError) => err.status === 503 && err.code === 'BRIDGE_OFFLINE',
  );

  const conn = makeConn();
  links.attach(deviceId, conn.handle, { serialReady: true, features: ['admin'] });
  assert.equal(links.isBridgeAdminInFlight(deviceId), false);

  const callP = links.adminCall(deviceId, 'status_get');
  assert.equal(links.isBridgeAdminInFlight(deviceId), true);
  assert.equal(links.statusOf(deviceId)?.adminInFlight, 'status_get');

  // Second concurrent call immediately rejected with 409 BRIDGE_ADMIN_BUSY.
  await assert.rejects(
    links.adminCall(deviceId, 'config_get'),
    (err: dk.BridgeAdminError) => err.status === 409 && err.code === 'BRIDGE_ADMIN_BUSY',
  );

  const sent = must(conn.sentText[0]);
  assert.equal(sent.type, 'admin');
  assert.equal(sent.op, 'status_get');
  const id = sent.id as number;

  // Mismatched id is ignored and does not settle the call.
  links.handleAdminResult(deviceId, { type: 'admin_result', id: id + 99, ok: true });
  assert.equal(links.isBridgeAdminInFlight(deviceId), true);

  // Valid p4-eth status_get nulls wifiSsid and wifiRssi and validates RC-26 fields.
  links.handleAdminResult(deviceId, makeStatusReply(id, 'p4-eth', ['admin']), conn.handle);
  const res = await callP;
  assert.equal(res.boardVariant, 'p4-eth');
  assert.equal(res.chipRev, 'v3.1');
  assert.equal(res.keySource, 'ecdsa_efuse');
  assert.equal(res.network.wifiSsid, null);
  assert.equal(res.network.wifiRssi, null);
  assert.equal(links.isBridgeAdminInFlight(deviceId), false);
  assert.equal(links.statusOf(deviceId)?.adminInFlight, null);

  // p4-wifi6 preserves wifiSsid and wifiRssi.
  const connWifi = makeConn();
  links.attach('fedcba9876543210', connWifi.handle, {
    serialReady: true,
    features: ['admin', 'wifi'],
  });
  const wifiCall = links.adminCall('fedcba9876543210', 'status_get');
  const wifiId = must(connWifi.sentText[0]).id as number;
  links.handleAdminResult(
    'fedcba9876543210',
    makeStatusReply(wifiId, 'p4-wifi6', ['admin', 'wifi']),
    connWifi.handle,
  );
  const wifiRes = await wifiCall;
  assert.equal(wifiRes.boardVariant, 'p4-wifi6');
  assert.equal(wifiRes.network.wifiSsid, 'GateWiFi');
  assert.equal(wifiRes.network.wifiRssi, -55);
});

test('Task 10.1: adminCall timeout and socket drop (INV-23 no retry)', async () => {
  const links = dk.createBridgeLinks();
  const deviceId = '0123456789abcdef';
  const conn = makeConn();
  links.attach(deviceId, conn.handle, { serialReady: true });

  // Timeout -> 504 BRIDGE_ADMIN_TIMEOUT, single request sent (no retry).
  await assert.rejects(
    links.adminCall(deviceId, 'config_get', {}, { timeoutMs: 25 }),
    (err: dk.BridgeAdminError) => err.status === 504 && err.code === 'BRIDGE_ADMIN_TIMEOUT',
  );
  assert.equal(conn.sentText.length, 1);
  assert.equal(links.isBridgeAdminInFlight(deviceId), false);

  // Socket drop -> 502 BRIDGE_ADMIN_LOST, single request sent (no retry).
  const lostP = links.adminCall(
    deviceId,
    'radio_at',
    { commands: ['AT+SF=9'] },
    { timeoutMs: 5000 },
  );
  assert.equal(conn.sentText.length, 2);
  links.detach(deviceId, conn.handle);
  await assert.rejects(
    lostP,
    (err: dk.BridgeAdminError) => err.status === 502 && err.code === 'BRIDGE_ADMIN_LOST',
  );
  assert.equal(conn.sentText.length, 2);

  // Failed radio_at preserves radio, exitConfirmed, and results on error object, and reports radioChangedToUnknown.
  const conn2 = makeConn();
  links.attach(deviceId, conn2.handle, { serialReady: true, radio: 'ok' });
  const failRadioP = links.adminCall(deviceId, 'radio_at', { commands: ['AT+SF=9'] });
  const rid = must(conn2.sentText[0]).id as number;
  const radioRes = links.handleAdminResult(deviceId, {
    type: 'admin_result',
    id: rid,
    ok: false,
    error: 'radio_no_reply',
    radio: 'unknown',
    exitConfirmed: false,
    results: [{ command: 'AT+SF=9', reply: '', ok: false }],
  });
  assert.equal(radioRes.radioChangedToUnknown, true);
  await assert.rejects(
    failRadioP,
    (err: dk.BridgeAdminError) =>
      err.status === 502 &&
      err.code === 'BRIDGE_RADIO_NO_REPLY' &&
      err.radio === 'unknown' &&
      err.exitConfirmed === false &&
      Array.isArray(err.results) &&
      err.results.length === 1,
  );
  assert.equal(links.statusOf(deviceId)?.radio, 'unknown');

  // Re-attach with a new conn rejects any stale adminCall on the old conn (G-7).
  const staleCallP = links.adminCall(deviceId, 'status_get');
  const conn3 = makeConn();
  links.attach(deviceId, conn3.handle, { serialReady: true, radio: 'ok' });
  await assert.rejects(
    staleCallP,
    (err: dk.BridgeAdminError) => err.status === 502 && err.code === 'BRIDGE_ADMIN_LOST',
  );
  assert.equal(links.isBridgeAdminInFlight(deviceId), false);
});

test('Task 10.2: withBridgeLock coordinates with gate jobs and concurrent admin locks (SB-20)', async () => {
  const jobs = createJobs({
    store: {} as never,
    config: { schedules: { tickMs: 60_000 }, transports: { bridge: { enabled: true } } } as never,
    addEvent: async () => {},
    getGate: async () => null,
    listGates: async () => [],
    updateGate: async () => null,
    cacheStatus: async () => ({ edited: false, unsent: 0, lastPullAt: null, lastSendAt: null }),
    cacheWrite: async () => {},
    cacheRead: async () => ({}) as never,
    sendMail: async () => {},
    notifyGate: async () => {},
    emitEvent: () => {},
  } as never);

  const deviceId = '0123456789abcdef';
  const gate = {
    phoneNumber: '5551234567',
    systemFamily: 'series30' as const,
    connType: 'serial_bridge' as const,
    bridgeDevice: deviceId,
  } as never;

  let releaseHold!: () => void;
  const holdPromise = new Promise<void>((r) => {
    releaseHold = r;
  });

  // While withBridgeLock holds bridge:<deviceId>, accountBusy(gate) is true and second withBridgeLock refuses 409 BRIDGE_IN_USE.
  const first = jobs.withBridgeLock(deviceId, async () => {
    assert.equal(await jobs.accountBusy(gate), true);
    await assert.rejects(
      jobs.withBridgeLock(deviceId, async () => 'nope'),
      (err: dk.BridgeAdminError) => err.status === 409 && err.code === 'BRIDGE_IN_USE',
    );
    await holdPromise;
    return 'done';
  });

  // Give microtask a tick to enter withBridgeLock body.
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(await jobs.accountBusy(gate), true);
  releaseHold();
  assert.equal(await first, 'done');
  assert.equal(await jobs.accountBusy(gate), false);

  // Conversely, while withAccount holds the gate's bridge:<deviceId>, withBridgeLock refuses 409 BRIDGE_IN_USE.
  let releaseAcct!: () => void;
  const acctPromise = new Promise<void>((r) => {
    releaseAcct = r;
  });
  const acct = jobs.withAccount(gate, async () => {
    await assert.rejects(
      jobs.withBridgeLock(deviceId, async () => 'nope'),
      (err: dk.BridgeAdminError) => err.status === 409 && err.code === 'BRIDGE_IN_USE',
    );
    await acctPromise;
  });
  await new Promise((r) => setTimeout(r, 5));
  releaseAcct();
  await acct;
});

test('Task 10.3: checkConfigSet validates PC-7 hostname, netMode, IPv4, serverHost, and rejects Wi-Fi (INV-24) and serverUrl', () => {
  const valid = dk.checkConfigSet({
    hostname: 'gate-bridge-01',
    netMode: 'static',
    ip: '192.0.2.10',
    mask: '255.255.255.0',
    gw: '192.0.2.1',
    dns: '192.0.2.53',
    serverHost: 'gate.example.test',
  });
  assert.deepEqual(valid, {
    hostname: 'gate-bridge-01',
    ethUseStatic: true,
    ethIp: '192.0.2.10',
    ethNetmask: '255.255.255.0',
    ethGateway: '192.0.2.1',
    ethDns: '192.0.2.53',
    serverHost: 'gate.example.test',
  });
  assert.deepEqual(dk.checkConfigSet({ serverHost: '  Bridge.Example.Test.:443  ' }), {
    serverHost: 'bridge.example.test',
  });

  // Rejects Wi-Fi fields (INV-24).
  assert.throws(
    () => dk.checkConfigSet({ wifiSsid: 'MyNet' }),
    (err: dk.BridgeAdminError) => err.status === 400 && err.field === 'wifiSsid',
  );
  assert.throws(
    () => dk.checkConfigSet({ wifiPass: 'secret' }),
    (err: dk.BridgeAdminError) => err.status === 400 && err.field === 'wifiPass',
  );

  // Rejects invalid hostname, IPv4, static without ip/mask, invalid serverHost, removed serverUrl, empty body.
  assert.throws(
    () => dk.checkConfigSet({ hostname: 'Bad_Host' }),
    (e: dk.BridgeAdminError) => e.status === 400 && e.field === 'hostname',
  );
  assert.throws(
    () => dk.checkConfigSet({ ip: '999.0.0.1' }),
    (e: dk.BridgeAdminError) => e.status === 400 && e.field === 'ip',
  );
  assert.throws(
    () => dk.checkConfigSet({ netMode: 'static', ip: '192.0.2.10' }),
    (e: dk.BridgeAdminError) => e.status === 400,
  );
  assert.throws(
    () => dk.checkConfigSet({ serverHost: 'gate.example.test:8443' }),
    (e: dk.BridgeAdminError) => e.status === 400 && e.field === 'serverHost',
  );
  assert.throws(
    () => dk.checkConfigSet({ serverHost: 'gate.example.test\n' }),
    (e: dk.BridgeAdminError) => e.status === 400 && e.field === 'serverHost',
  );
  assert.throws(
    () => dk.checkConfigSet({ serverUrl: 'wss://gate.example.test/api/bridge/v1' }),
    (e: dk.BridgeAdminError) => e.status === 400 && e.field === 'serverUrl',
  );
  assert.throws(
    () =>
      dk.checkConfigSet({ serverUrl: 'wss://gate.example.test/api/bridge/v1', hostname: 'valid' }),
    (e: dk.BridgeAdminError) => e.status === 400 && e.field === 'serverUrl',
  );
  assert.throws(
    () => dk.checkConfigSet({}),
    (e: dk.BridgeAdminError) => e.status === 400,
  );

  // Clearing gw and dns with empty string is accepted; invalid non-empty is rejected; eth* REST aliases are rejected as empty/ignored.
  assert.deepEqual(dk.checkConfigSet({ gw: '', dns: '' }), { ethGateway: '', ethDns: '' });
  assert.throws(
    () => dk.checkConfigSet({ ethIp: '192.0.2.10' }),
    (e: dk.BridgeAdminError) => e.status === 400,
  );
  assert.throws(
    () => dk.checkConfigSet({ ip: '' }),
    (e: dk.BridgeAdminError) => e.status === 400 && e.field === 'ip',
  );
  assert.throws(
    () => dk.checkConfigSet({ mask: '' }),
    (e: dk.BridgeAdminError) => e.status === 400 && e.field === 'mask',
  );
  assert.throws(
    () => dk.checkConfigSet({ gw: 'not-an-ip' }),
    (e: dk.BridgeAdminError) => e.status === 400 && e.field === 'gw',
  );
  assert.throws(
    () => dk.checkConfigSet({ dns: '1.2.3' }),
    (e: dk.BridgeAdminError) => e.status === 400 && e.field === 'dns',
  );
});

test('Task 10.3: checkRadioSettings enforces RC-9 ranges, farUnitAcknowledged, fixed order, changed-only, max 8', () => {
  // Missing farUnitAcknowledged -> 400.
  assert.throws(
    () => dk.checkRadioSettings({ sf: 9 }),
    (err: dk.BridgeAdminError) => err.status === 400,
  );

  // Out-of-range -> 400.
  assert.throws(
    () => dk.checkRadioSettings({ sf: 13, farUnitAcknowledged: true }),
    (err: dk.BridgeAdminError) => err.status === 400 && err.field === 'sf',
  );

  // Changed fields only, in fixed order SF, BW, CR, PWR, NETID, TXCH, RXCH, ADDR, LBT, KEY.
  const prev: dk.RadioSettingsValues = { sf: 9, bw: 0, cr: 1, pwr: 20, netId: 100 };
  const res = dk.checkRadioSettings(
    { key: 0, lbt: 1, sf: 9, pwr: 22, bw: 0, addr: 42, farUnitAcknowledged: true },
    prev,
  );
  assert.deepEqual(res.commands, ['AT+PWR=22', 'AT+ADDR=42', 'AT+LBT=1', 'AT+KEY=0']);

  // RC-9 exact bounds: NETID 0..255, TXCH/RXCH 0..81, KEY 0 only.
  const maxOk = dk.checkRadioSettings({
    netId: 255,
    txCh: 81,
    rxCh: 81,
    key: 0,
    addr: 65535,
    farUnitAcknowledged: true,
  });
  assert.deepEqual(maxOk.commands, [
    'AT+NETID=255',
    'AT+TXCH=81',
    'AT+RXCH=81',
    'AT+ADDR=65535',
    'AT+KEY=0',
  ]);
  for (const [body, field, pattern] of [
    [{ netId: 256, farUnitAcknowledged: true }, 'netId', /0 to 255/],
    [{ txCh: 82, farUnitAcknowledged: true }, 'txCh', /0 to 81/],
    [{ rxCh: 82, farUnitAcknowledged: true }, 'rxCh', /0 to 81/],
    [{ key: 1, farUnitAcknowledged: true }, 'key', /Key must be 0\./],
  ] as const) {
    assert.throws(
      () => dk.checkRadioSettings(body),
      (err: dk.BridgeAdminError) =>
        err.status === 400 && err.field === field && pattern.test(err.message),
    );
  }

  // > 8 changed fields -> 400.
  assert.throws(
    () =>
      dk.checkRadioSettings({
        sf: 7,
        bw: 0,
        cr: 1,
        pwr: 10,
        netId: 1,
        txCh: 2,
        rxCh: 3,
        addr: 4,
        lbt: 0,
        farUnitAcknowledged: true,
      }),
    (err: dk.BridgeAdminError) => err.status === 400,
  );
});

test('Task 10.3: checkAtCommands enforces RC-9 allow-list, uppercase, AT+BAUD query-only, and index/reason', () => {
  const ok = dk.checkAtCommands(['at+ver', 'at+sf=9', 'AT+baud?', 'AT+COMM="8N1"', 'at+help']);
  assert.deepEqual(ok, ['AT+VER', 'AT+SF=9', 'AT+BAUD?', 'AT+COMM="8N1"', 'AT+HELP']);

  // Refuses AT+BAUD=19200 at index 1.
  assert.throws(
    () => dk.checkAtCommands(['AT+VER', 'at+baud=19200']),
    (err: dk.BridgeAdminError) =>
      err.status === 422 && err.code === 'BRIDGE_RADIO_REJECTED' && err.index === 1,
  );

  // Valid RC-9 bounds (NETID 255, TXCH/RXCH 81, KEY 0, ADDR 65535).
  assert.deepEqual(
    dk.checkAtCommands(['AT+NETID=255', 'AT+TXCH=81', 'AT+RXCH=81', 'AT+KEY=0', 'AT+ADDR=65535']),
    ['AT+NETID=255', 'AT+TXCH=81', 'AT+RXCH=81', 'AT+KEY=0', 'AT+ADDR=65535'],
  );

  // Refuses EXIT, +++, ATE, ALLP, RESTORE, REBOOT, PORT, out-of-range, leading zeros, unknown, and > 8 commands.
  for (const bad of [
    'AT+EXIT',
    '+++',
    'AT+ATE',
    'AT+ALLP',
    'AT+RESTORE',
    'AT+REBOOT',
    'AT+REBOOT?',
    'AT+REBOOT=1',
    'AT+PORT',
    'AT+PORT?',
    'AT+PORT=1',
    'AT+NETID=256',
    'AT+NETID=00',
    'AT+NETID=01',
    'AT+TXCH=82',
    'AT+RXCH=82',
    'AT+COMM=8N1',
    'AT+KEY=1',
    'AT+KEY=00',
    'AT+UNKNOWN=1',
    'AT+SF=99',
  ]) {
    assert.throws(
      () => dk.checkAtCommands([bad]),
      (err: dk.BridgeAdminError) =>
        err.status === 422 && err.code === 'BRIDGE_RADIO_REJECTED' && err.index === 0,
    );
  }
  assert.throws(
    () => dk.checkAtCommands(new Array(9).fill('AT+SF=9')),
    (err: dk.BridgeAdminError) => err.status === 400,
  );

  // Exact 20,000 ms budget (9100 base, 2000 for VER/HELP, 1000 for all other valid commands).
  assert.equal(dk.checkAtCommands(new Array(8).fill('AT+SF=9')).length, 8); // 17,100 ms
  assert.equal(dk.checkAtCommands(new Array(5).fill('AT+VER')).length, 5); // 19,100 ms
  assert.equal(
    dk.checkAtCommands(['AT+VER', 'AT+HELP', 'AT+VER', 'AT+HELP', 'AT+SF=9', 'AT+BAUD?']).length,
    6,
  ); // 19,100 ms
  for (const [cmds, expectedIdx] of [
    [new Array(6).fill('AT+VER'), 5], // 21,100 ms
    [['AT+VER', 'AT+VER', 'AT+VER', 'AT+VER', 'AT+HELP', 'AT+SF=9'], 5], // 20,100 ms
    [['AT+VER', 'AT+VER', 'AT+VER', 'AT+VER', 'AT+SF=9', 'AT+SF=9', 'AT+BAUD?'], 6], // 20,100 ms
  ] as const) {
    assert.throws(
      () => dk.checkAtCommands([...cmds]),
      (err: dk.BridgeAdminError) =>
        err.status === 422 && err.code === 'BRIDGE_RADIO_REJECTED' && err.index === expectedIdx,
    );
  }

  // Simulator fixture parity (protocol.mjs + sim-device.mjs).
  for (const [cmd, expected] of [
    ['AT+NETID=255', true],
    ['AT+NETID=256', false],
    ['AT+KEY=0', true],
    ['AT+KEY=1', false],
    ['AT+KEY=00', false],
    ['AT+TXCH=81', true],
    ['AT+TXCH=82', false],
    ['AT+RXCH=81', true],
    ['AT+RXCH=82', false],
    ['AT+ADDR=65535', true],
    ['AT+REBOOT', false],
    ['AT+REBOOT?', false],
    ['AT+REBOOT=1', false],
    ['AT+PORT', false],
    ['AT+PORT?', false],
    ['AT+PORT=1', false],
  ] as const) {
    assert.equal(isValidAtCommand(cmd), expected, cmd);
  }
  const sim = new SimDevice({
    deviceId: '0123456789abcdef',
    serverUrl: 'wss://bridge.example.test/api/bridge/v1',
    keys: generateDeviceKeyPair(),
    radioProfileVerified: true,
  });
  assert.equal(sim._opRadioAt({ commands: new Array(5).fill('AT+VER') }).ok, true);
  assert.deepEqual(sim._opRadioAt({ commands: new Array(6).fill('AT+VER') }), {
    ok: false,
    error: 'radio_command_rejected',
    index: 5,
  });
  assert.deepEqual(
    sim._opRadioAt({ commands: ['AT+VER', 'AT+VER', 'AT+VER', 'AT+VER', 'AT+HELP', 'AT+SF=9'] }),
    { ok: false, error: 'radio_command_rejected', index: 5 },
  );
  assert.equal(
    sim._opRadioAt({ commands: ['AT+VER', 'AT+VER', 'AT+VER', 'AT+VER', 'AT+SF=9', 'AT+SF=9'] }).ok,
    true,
  );
  assert.deepEqual(
    sim._opRadioAt({
      commands: ['AT+VER', 'AT+VER', 'AT+VER', 'AT+VER', 'AT+SF=9', 'AT+SF=9', 'AT+SF=9'],
    }),
    { ok: false, error: 'radio_command_rejected', index: 6 },
  );

  // TC-5 stubs.
  assert.equal(dk.RADIO_READ_SUPPORTED, false);
  assert.ok(dk.radioQueryCommands().every((c) => c.endsWith('?')));
  assert.equal(dk.parseRadioQueryReply('SF', '+SF=9'), null);
});

test('Task 10.5: saveRadioSettings and clearRadioSettings are exported and issue DB-4 queries', async () => {
  const queries: Array<{ text: string; params: unknown[] }> = [];
  const fakeStore = {
    db: {
      query: async (text: string, params: unknown[]) => {
        queries.push({ text, params });
        return { rows: [], rowCount: 1 };
      },
    },
  } as never;

  await dk.saveRadioSettings(fakeStore, '0123456789abcdef', { sf: 9, pwr: 22 }, 'set');
  assert.equal(queries.length, 1);
  const q0 = must(queries[0]);
  assert.match(q0.text, /UPDATE bridge_devices/);
  assert.deepEqual(q0.params, ['0123456789abcdef', '{"sf":9,"pwr":22}', 'set']);

  await dk.clearRadioSettings(fakeStore, '0123456789abcdef');
  assert.equal(queries.length, 2);
  const q1 = must(queries[1]);
  assert.match(q1.text, /SET radio_settings = NULL/);
  assert.deepEqual(q1.params, ['0123456789abcdef']);
});

// --- End-to-end HTTP + WS tests for Server Wave 10 Track B (Task 10.4) ---

function testDbConnection() {
  if (process.env.TEST_DATABASE_URL) return { connectionString: process.env.TEST_DATABASE_URL };
  try {
    const { database } = dk.loadConfig({ args: [] });
    return dk.connectionSettings(database, database.testName);
  } catch {
    const raw = JSON.parse(
      fs.readFileSync(path.join(import.meta.dirname, '..', 'config.json'), 'utf8'),
    ) as {
      database?: Record<string, unknown>;
    };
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

async function httpJson(
  port: number,
  method: string,
  urlPath: string,
  opts: { host?: string; cookie?: string; bearer?: string; body?: unknown } = {},
): Promise<{ status: number; body: Record<string, unknown>; cookies: string[] }> {
  const payload = opts.body !== undefined ? JSON.stringify(opts.body) : undefined;
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {
      Host: opts.host || 'bridge.example.test',
    };
    if (opts.cookie) headers.Cookie = opts.cookie;
    if (opts.bearer) headers.Authorization = `Bearer ${opts.bearer}`;
    if (payload !== undefined) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = String(Buffer.byteLength(payload));
    }
    const req = http.request(
      { hostname: '127.0.0.1', port, path: urlPath, method, headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let parsed: Record<string, unknown>;
          try {
            parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
          } catch {
            parsed = { raw };
          }
          const cookies = Array.isArray(res.headers['set-cookie']) ? res.headers['set-cookie'] : [];
          resolve({ status: res.statusCode || 0, body: parsed, cookies });
        });
      },
    );
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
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

async function withAdminApp(
  fn: (ctx: {
    app: Application;
    port: number;
    store: dk.Store;
    host: string;
    logsDir: string;
    adminCookie: string;
    noStepUpCookie: string;
    editorCookie: string;
    apiKey: string;
  }) => Promise<void>,
): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-bridge-admin-'));
  const schema = `test_ba_${crypto.randomBytes(6).toString('hex')}`;
  const host = 'bridge.example.test';
  const cfgPath = path.join(dir, 'config.json');
  const dbConn = testDbConnection();
  const listenPort = await freePort();
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      server: {
        port: listenPort,
        host: '127.0.0.1',
        publicHost: host,
        trustProxy: false,
      },
      transports: {
        bridge: { enabled: true },
      },
      paths: {
        media: path.join(dir, 'media'),
        logs: path.join(dir, 'logs'),
      },
    }),
    { mode: 0o600 },
  );

  const config = dk.loadConfig({ file: cfgPath, env: {}, args: [] });
  const app = new Application({
    config,
    storeOptions: { connection: dbConn, keyFile: path.join(dir, 'key'), schema },
    cameras: dk.createCameraRunner({}),
    mailer: null,
  });
  await app.start();
  const store = (app as unknown as { store: dk.Store }).store;
  const port = app.port();

  try {
    await dk.createUser(store, {
      username: 'adminuser',
      password: '[redacted]] horse battery staple',
      email: 'adminuser@example.test',
      createdBy: 'setup',
      mustChangePassword: false,
    });
    await dk.registerGate(
      store,
      {
        phoneNumber: '5551234567',
        systemFamily: 'series30',
        connType: 'local_serial',
        masterCode: '1234',
        dksUser: '',
        dksPassword: '',
      },
      'adminuser',
    );

    const signIn = async (username: string, role: 'admin' | 'editor' | null, stepUp: boolean) => {
      if (role !== null) {
        await dk.createUser(store, {
          username,
          password: '[redacted]] horse battery staple',
          email: `${username}@example.test`,
          createdBy: 'setup',
          mustChangePassword: false,
        });
        await dk.grantAccess(store, '5551234567', username, role, 'adminuser');
      }
      const res = await httpJson(port, 'POST', '/api/session', {
        host,
        body: { user: username, password: '[redacted]] horse battery staple' },
      });
      assert.equal(res.status, 200);
      const cookie = res.cookies.map((c) => c.split(';')[0]).join('; ');
      if (stepUp) {
        const su = await httpJson(port, 'POST', '/api/me/step-up', {
          host,
          cookie,
          body: { password: '[redacted]] horse battery staple' },
        });
        assert.equal(su.status, 200);
      }
      return cookie;
    };

    const adminCookie = await signIn('adminuser', null, true);
    const noStepUpCookie = await signIn('nostepup', 'admin', false);
    const editorCookie = await signIn('editoruser', 'editor', true);
    const keyRes = await httpJson(port, 'POST', '/api/gates/5551234567/api-keys', {
      host,
      cookie: adminCookie,
      body: { name: 'test-key', role: 'admin' },
    });
    assert.equal(keyRes.status, 201);
    const apiKey = String(keyRes.body.key);

    await fn({
      app,
      port,
      store,
      host,
      logsDir: path.join(dir, 'logs'),
      adminCookie,
      noStepUpCookie,
      editorCookie,
      apiKey,
    });
  } finally {
    await app.stop('test');
    const cleanupPool = new (await import('pg')).default.Pool(dbConn);
    await cleanupPool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await cleanupPool.end();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

interface SimBridgeOpts {
  port: number;
  host: string;
  keyPair: ReturnType<typeof generateDeviceKeyPair>;
  variant: 'p4-eth' | 'p4-wifi6';
  features: string[];
  onAdmin: (
    msg: { id: number; op: string; [k: string]: unknown },
    ws: WebSocket,
  ) => void | Promise<void>;
}

async function connectSimBridge(
  opts: SimBridgeOpts,
): Promise<{ ws: WebSocket; close: () => Promise<void> }> {
  const { deviceId, publicKeySpkiBase64, privateKey } = opts.keyPair;
  const ws = new WebSocket(`ws://127.0.0.1:${opts.port}${dk.BRIDGE_WS_PATH}`, {
    headers: {
      Host: opts.host,
      Authorization: `DKS-Bridge ${deviceId}`,
    },
  });

  await new Promise<void>((resolve, reject) => {
    ws.once('error', reject);
    ws.once('close', (code) => reject(new Error(`SimBridge closed early (${code})`)));
    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      const buf = Buffer.isBuffer(data)
        ? data
        : Array.isArray(data)
          ? Buffer.concat(data)
          : Buffer.from(data);
      const msg = JSON.parse(buf.toString('utf8')) as Record<string, unknown>;
      if (msg.type === 'challenge') {
        const signature = signAuthPayload({
          privateKey,
          host: opts.host,
          deviceId,
          nonce: String(msg.nonce),
        });
        ws.send(
          JSON.stringify({
            type: 'auth',
            v: 1,
            deviceId,
            publicKey: publicKeySpkiBase64,
            signature,
          }),
        );
        return;
      }
      if (msg.type === 'welcome') {
        ws.send(
          JSON.stringify({
            type: 'hello',
            protocol: 1,
            firmware: '1.7.0',
            board:
              opts.variant === 'p4-eth'
                ? 'waveshare-esp32-p4-poe-eth'
                : 'waveshare-esp32-p4-nano-wifi6-db',
            serialReady: true,
            serialBaud: 19200,
            link: opts.variant === 'p4-eth' ? 'ethernet' : 'wifi',
            boardVariant: opts.variant,
            chipRev: '3.1',
            keySource: opts.variant === 'p4-eth' ? 'ecdsa_efuse' : 'nvs_sw',
            features: opts.features,
            linked: true,
          }),
        );
        resolve();
        return;
      }
      if (msg.type === 'admin') {
        void Promise.resolve(opts.onAdmin(msg as { id: number; op: string }, ws)).catch(reject);
      }
    });
  });

  const close = () =>
    new Promise<void>((resolve) => {
      if (ws.readyState === ws.CLOSED) return resolve();
      ws.once('close', () => resolve());
      ws.close();
    });
  return { ws, close };
}

test('Task 10.4: all 10 Gate-Owned Bridge Admin routes end-to-end, RBAC, step-up, webOnly, locks, trials, DB-4 & History', async () => {
  await withAdminApp(
    async ({ port, store, logsDir, adminCookie, noStepUpCookie, editorCookie, apiKey }) => {
      const kpEth = generateDeviceKeyPair();
      const kpWifi = generateDeviceKeyPair();
      const kpRevoked = generateDeviceKeyPair();

      await dk.registerBridgeDevice(store, {
        id: kpEth.deviceId,
        spkiBase64: kpEth.publicKeySpkiBase64,
        name: 'Eth Bridge',
        owner: 'adminuser',
        gatePhone: '5551234567',
        boardVariant: 'p4-eth',
        keySource: 'ecdsa_efuse',
        firmware: '1.7.0',
      });
      await dk.registerBridgeDevice(store, {
        id: kpWifi.deviceId,
        spkiBase64: kpWifi.publicKeySpkiBase64,
        name: 'Wifi Bridge',
        owner: 'adminuser',
        gatePhone: '5551234567',
        boardVariant: 'p4-wifi6',
        keySource: 'nvs_sw',
        firmware: '1.7.0',
      });
      await dk.registerBridgeDevice(store, {
        id: kpRevoked.deviceId,
        spkiBase64: kpRevoked.publicKeySpkiBase64,
        name: 'Revoked Bridge',
        owner: 'adminuser',
        gatePhone: '5551234567',
        boardVariant: 'p4-eth',
        keySource: 'ecdsa_efuse',
        firmware: '1.7.0',
      });
      await dk.revokeBridgeDevice(store, kpRevoked.deviceId, 'adminuser');

      let ethDropNextAdmin = false;
      const ethSentOps: Array<{ op: string; commands?: string[] }> = [];

      const ethHandler = (msg: { id: number; op: string; [k: string]: unknown }, ws: WebSocket) => {
        ethSentOps.push({ op: msg.op, commands: msg.commands as string[] | undefined });
        if (ethDropNextAdmin) {
          ethDropNextAdmin = false;
          ws.terminate();
          return;
        }
        if (msg.op === 'status_get') {
          ws.send(JSON.stringify(makeStatusReply(msg.id, 'p4-eth', ['admin', 'radio_at'])));
        } else if (msg.op === 'config_get') {
          ws.send(
            JSON.stringify({
              type: 'admin_result',
              id: msg.id,
              ok: true,
              hostname: 'eth-bridge',
              ethUseStatic: true,
              ethIp: '192.0.2.10',
              ethNetmask: '255.255.255.0',
              ethGateway: '192.0.2.1',
              ethDns: '192.0.2.53',
              serverHost: 'bridge.example.test',
              configured: true,
              wifiSsid: 'ShouldBeOmitted',
              wifiPassSet: true,
            }),
          );
        } else if (msg.op === 'config_set') {
          ws.send(
            JSON.stringify({
              type: 'admin_result',
              id: msg.id,
              ok: true,
              restarting: true,
              trialSeconds: 300,
            }),
          );
        } else if (msg.op === 'logs_get') {
          ws.send(
            JSON.stringify({
              type: 'admin_result',
              id: msg.id,
              ok: true,
              since: Number(msg.since ?? 0),
              next: 42,
              lost: false,
              text: 'boot ok\nws connected\n',
            }),
          );
        } else if (msg.op === 'restart') {
          ws.send(JSON.stringify({ type: 'admin_result', id: msg.id, ok: true, restarting: true }));
        } else if (msg.op === 'radio_at') {
          const cmds = (msg.commands as string[]) || [];
          if (cmds.includes('AT+ADDR=9999')) {
            ws.send(
              JSON.stringify({
                type: 'admin_result',
                id: msg.id,
                ok: false,
                error: 'radio_no_reply',
                radio: 'unknown',
                exitConfirmed: false,
                results: [{ command: 'AT+ADDR=9999', reply: '', ok: false }],
              }),
            );
            return;
          }
          ws.send(
            JSON.stringify({
              type: 'admin_result',
              id: msg.id,
              ok: true,
              entered: true,
              results: cmds.map((c) => ({ command: c, reply: 'OK', ok: true })),
              exitConfirmed: true,
              radio: 'ok',
            }),
          );
        } else if (msg.op === 'radio_recover') {
          ws.send(
            JSON.stringify({
              type: 'admin_result',
              id: msg.id,
              ok: true,
              entered: true,
              exitConfirmed: true,
              radio: 'ok',
            }),
          );
        }
      };

      const ethSim = await connectSimBridge({
        port,
        host: 'bridge.example.test',
        keyPair: kpEth,
        variant: 'p4-eth',
        features: ['admin', 'radio_at'],
        onAdmin: ethHandler,
      });

      // Connect p4-wifi6 WITHOUT 'radio_at' to test radio_at feature gating & wifi fields
      const wifiSim = await connectSimBridge({
        port,
        host: 'bridge.example.test',
        keyPair: kpWifi,
        variant: 'p4-wifi6',
        features: ['admin', 'wifi'],
        onAdmin: (msg, ws) => {
          if (msg.op === 'status_get') {
            ws.send(JSON.stringify(makeStatusReply(msg.id, 'p4-wifi6', ['admin', 'wifi'])));
          } else if (msg.op === 'config_get') {
            ws.send(
              JSON.stringify({
                type: 'admin_result',
                id: msg.id,
                ok: true,
                hostname: 'wifi-bridge',
                ethUseStatic: false,
                ethIp: '',
                ethNetmask: '',
                ethGateway: '',
                ethDns: '',
                serverHost: 'bridge.example.test',
                configured: true,
                wifiSsid: 'GateWiFi',
                wifiPassSet: true,
              }),
            );
          }
        },
      });

      const ethBase = `/api/gates/5551234567/bridges/${kpEth.deviceId}`;
      const wifiBase = `/api/gates/5551234567/bridges/${kpWifi.deviceId}`;
      const revBase = `/api/gates/5551234567/bridges/${kpRevoked.deviceId}`;

      // Wait briefly for hello to populate BridgeLinks
      await new Promise((r) => setTimeout(r, 30));

      // 1. Revoked bridge & unowned bridge checks
      assert.equal(
        (await httpJson(port, 'GET', `${revBase}/status`, { cookie: adminCookie })).status,
        409,
      );
      assert.equal(
        (
          await httpJson(port, 'GET', `/api/gates/5551234567/bridges/aaaaaaaaaaaaaaaa/status`, {
            cookie: adminCookie,
          })
        ).status,
        404,
      );

      // 2. Non-admin (editor) & webOnly (API key) refusals
      assert.equal(
        (await httpJson(port, 'GET', `${ethBase}/status`, { cookie: editorCookie })).status,
        403,
      );
      assert.equal(
        (await httpJson(port, 'GET', `${ethBase}/status`, { bearer: apiKey })).status,
        403,
      );

      // 3. Step-up enforcement on all 5 mutating routes
      for (const [m, p, b] of [
        ['PUT', `${ethBase}/config`, { hostname: 'new-name' }],
        ['POST', `${ethBase}/restart`, {}],
        ['PUT', `${ethBase}/radio`, { sf: 9, farUnitAcknowledged: true }],
        ['POST', `${ethBase}/radio/at`, { commands: ['AT+VER'] }],
        ['POST', `${ethBase}/radio/recover`, {}],
      ] as const) {
        const r = await httpJson(port, m, p, { cookie: noStepUpCookie, body: b });
        assert.equal(r.status, 403, `step-up required for ${m} ${p}`);
      }

      // 4. GET /status RC-26 + p4-eth wifi nulling vs p4-wifi6
      const stEth = await httpJson(port, 'GET', `${ethBase}/status`, { cookie: adminCookie });
      assert.equal(stEth.status, 200);
      assert.equal(stEth.body.boardVariant, 'p4-eth');
      assert.equal(stEth.body.chipRev, 'v3.1');
      assert.equal(stEth.body.keySource, 'ecdsa_efuse');
      assert.equal((stEth.body.network as Record<string, unknown>).wifiSsid, null);
      assert.equal((stEth.body.network as Record<string, unknown>).wifiRssi, null);

      const stWifi = await httpJson(port, 'GET', `${wifiBase}/status`, { cookie: adminCookie });
      assert.equal(stWifi.status, 200);
      assert.equal(stWifi.body.boardVariant, 'p4-wifi6');
      assert.equal((stWifi.body.network as Record<string, unknown>).wifiSsid, 'GateWiFi');
      assert.equal((stWifi.body.network as Record<string, unknown>).wifiRssi, -55);

      // 5. GET /config omits Wi-Fi on p4-eth, includes read-only Wi-Fi on p4-wifi6
      const cfgEth = await httpJson(port, 'GET', `${ethBase}/config`, { cookie: adminCookie });
      assert.equal(cfgEth.status, 200);
      assert.equal(cfgEth.body.netMode, 'static');
      assert.equal(cfgEth.body.ip, '192.0.2.10');
      assert.equal('wifiSsid' in cfgEth.body, false);
      assert.equal('wifiPassSet' in cfgEth.body, false);

      const cfgWifi = await httpJson(port, 'GET', `${wifiBase}/config`, { cookie: adminCookie });
      assert.equal(cfgWifi.status, 200);
      assert.equal(cfgWifi.body.netMode, 'dhcp');
      assert.equal(cfgWifi.body.wifiSsid, 'GateWiFi');
      assert.equal(cfgWifi.body.wifiPassSet, true);

      // 6. GET /logs with since & max (RC-12: 1..2048 bytes)
      const logsRes = await httpJson(port, 'GET', `${ethBase}/logs?since=10&max=25`, {
        cookie: adminCookie,
      });
      assert.equal(logsRes.status, 200);
      assert.deepEqual(logsRes.body, { lines: ['boot ok', 'ws connected'], next: 42, lost: false });
      assert.equal(
        (await httpJson(port, 'GET', `${ethBase}/logs?max=2048`, { cookie: adminCookie })).status,
        200,
      );
      assert.equal(
        (await httpJson(port, 'GET', `${ethBase}/logs?max=2049`, { cookie: adminCookie })).status,
        400,
      );

      // 7. radio_at feature gating (p4-wifi6 lacks radio_at -> 409 BRIDGE_RADIO_UNVERIFIED)
      const wifiRadioGet = await httpJson(port, 'GET', `${wifiBase}/radio`, {
        cookie: adminCookie,
      });
      assert.equal(wifiRadioGet.status, 409);
      assert.equal(wifiRadioGet.body.code, 'BRIDGE_RADIO_UNVERIFIED');
      const wifiRadioPut = await httpJson(port, 'PUT', `${wifiBase}/radio`, {
        cookie: adminCookie,
        body: { sf: 9, farUnitAcknowledged: true },
      });
      assert.equal(wifiRadioPut.status, 409);
      assert.equal(wifiRadioPut.body.code, 'BRIDGE_RADIO_UNVERIFIED');
      const wifiRadioAt = await httpJson(port, 'POST', `${wifiBase}/radio/at`, {
        cookie: adminCookie,
        body: { commands: ['AT+VER'] },
      });
      assert.equal(wifiRadioAt.status, 409);
      assert.equal(wifiRadioAt.body.code, 'BRIDGE_RADIO_UNVERIFIED');
      const wifiRadioRecover = await httpJson(port, 'POST', `${wifiBase}/radio/recover`, {
        cookie: adminCookie,
        body: {},
      });
      assert.equal(wifiRadioRecover.status, 409);
      assert.equal(wifiRadioRecover.body.code, 'BRIDGE_RADIO_UNVERIFIED');

      // 8. GET /radio on p4-eth (RADIO_READ_SUPPORTED is false)
      const ethRadioGet = await httpJson(port, 'GET', `${ethBase}/radio`, { cookie: adminCookie });
      assert.equal(ethRadioGet.status, 200);
      assert.equal(ethRadioGet.body.readSupported, false);
      assert.equal(ethRadioGet.body.cached, null);
      assert.equal(ethRadioGet.body.live, null);

      // 9. PUT /radio writes DB-4 on OK, clears DB-4 on unknown
      const radioPutOk = await httpJson(port, 'PUT', `${ethBase}/radio`, {
        cookie: adminCookie,
        body: { sf: 9, pwr: 22, farUnitAcknowledged: true },
      });
      assert.equal(radioPutOk.status, 200);
      assert.equal(radioPutOk.body.ok, true);
      assert.equal(radioPutOk.body.radio, 'ok');
      assert.equal(radioPutOk.body.exitConfirmed, true);

      const ethRadioCached = await httpJson(port, 'GET', `${ethBase}/radio`, {
        cookie: adminCookie,
      });
      assert.equal(ethRadioCached.status, 200);
      assert.deepEqual(ethRadioCached.body.cached, { sf: 9, pwr: 22 });
      assert.equal(ethRadioCached.body.cachedSource, 'set');

      // Fail with radio='unknown' -> clears DB-4
      const radioPutFail = await httpJson(port, 'PUT', `${ethBase}/radio`, {
        cookie: adminCookie,
        body: { addr: 9999, farUnitAcknowledged: true },
      });
      assert.equal(radioPutFail.status, 502);
      assert.equal(radioPutFail.body.code, 'BRIDGE_RADIO_NO_REPLY');
      assert.equal(radioPutFail.body.radio, 'unknown');
      const rowAfterUnknown = await dk.getBridgeDevice(store, kpEth.deviceId);
      assert.equal(rowAfterUnknown?.radio_settings, null);

      // 10. POST /radio/at RC-9 refusal with index & valid execution
      const badAt = await httpJson(port, 'POST', `${ethBase}/radio/at`, {
        cookie: adminCookie,
        body: { commands: ['AT+VER', 'AT+BAUD=19200'] },
      });
      assert.equal(badAt.status, 422);
      assert.equal(badAt.body.code, 'BRIDGE_RADIO_REJECTED');
      assert.equal(badAt.body.index, 1);

      await dk.saveRadioSettings(store, kpEth.deviceId, { sf: 9 }, 'set');
      assert.deepEqual((await dk.getBridgeDevice(store, kpEth.deviceId))?.radio_settings, {
        sf: 9,
      });
      const goodAt = await httpJson(port, 'POST', `${ethBase}/radio/at`, {
        cookie: adminCookie,
        body: { commands: ['at+ver', 'at+sf=8'], farUnitAcknowledged: true },
      });
      assert.equal(goodAt.status, 200);
      assert.equal(goodAt.body.ok, true);
      // G-3: successful set command via POST /radio/at clears DB-4 cached settings
      assert.equal((await dk.getBridgeDevice(store, kpEth.deviceId))?.radio_settings, null);

      // 11. POST /radio/recover
      const recRes = await httpJson(port, 'POST', `${ethBase}/radio/recover`, {
        cookie: adminCookie,
        body: {},
      });
      assert.equal(recRes.status, 200);
      assert.deepEqual(recRes.body, { ok: true, radio: 'ok', exitConfirmed: true, results: [] });

      // 12. POST /restart
      const rstRes = await httpJson(port, 'POST', `${ethBase}/restart`, {
        cookie: adminCookie,
        body: {},
      });
      assert.equal(rstRes.status, 200);
      assert.deepEqual(rstRes.body, { ok: true, restarting: true });

      // 13. PUT /config INV-24 Wi-Fi rejection
      const wifiReject = await httpJson(port, 'PUT', `${ethBase}/config`, {
        cookie: adminCookie,
        body: { wifiSsid: 'BadNet' },
      });
      assert.equal(wifiReject.status, 400);

      // 14. History entries written (action: 'bridge')
      const histRes = await httpJson(port, 'GET', '/api/gates/5551234567/history?limit=50', {
        cookie: adminCookie,
      });
      assert.equal(histRes.status, 200);
      const events = (histRes.body.events ?? histRes.body.items ?? []) as Array<{
        action: string;
        summary: string;
      }>;
      const bridgeEvents = events.filter((e) => e.action === 'bridge');
      assert.ok(
        bridgeEvents.some((e) => e.summary.includes("Changed the bridge radio's settings")),
      );
      assert.ok(bridgeEvents.some((e) => e.summary.includes('Sent radio commands:')));
      assert.ok(bridgeEvents.some((e) => e.summary.includes("Recovered the bridge's radio")));
      assert.ok(bridgeEvents.some((e) => e.summary === 'Restarted the bridge'));

      // 15. SB-24 / INV-24: server logs never contain LAN IPs or Wi-Fi SSIDs
      const logPath = path.join(logsDir, 'server.jsonl');
      if (fs.existsSync(logPath)) {
        const logText = fs.readFileSync(logPath, 'utf8');
        for (const secret of [
          '192.0.2.10',
          '192.0.2.1',
          '192.0.2.53',
          'GateWiFi',
          'ShouldBeNulled',
          'ShouldBeOmitted',
          'BadNet',
        ]) {
          assert.equal(logText.includes(secret), false, `server.jsonl must not contain ${secret}`);
        }
      }

      await ethSim.close();
      await wifiSim.close();
    },
  );
});

test('Task 10.4b: SB-21 config trials, SB-20 withBridgeLock, one-in-flight, disconnect INV-23, and SB-23 rate limits', async () => {
  await withAdminApp(async ({ app, port, store, adminCookie }) => {
    const kpEth = generateDeviceKeyPair();
    await dk.registerBridgeDevice(store, {
      id: kpEth.deviceId,
      spkiBase64: kpEth.publicKeySpkiBase64,
      name: 'Trial Bridge',
      owner: 'adminuser',
      gatePhone: '5551234567',
      boardVariant: 'p4-eth',
      keySource: 'ecdsa_efuse',
      firmware: '1.7.0',
    });

    let ethLastChange: 'none' | 'committed' | 'reverted' = 'none';
    let ethHangNextAdmin = false;
    let ethAdminCount = 0;

    const ethHandler = (msg: { id: number; op: string; [k: string]: unknown }, ws: WebSocket) => {
      ethAdminCount++;
      if (ethHangNextAdmin) return;
      if (msg.op === 'status_get') {
        const reply = makeStatusReply(msg.id, 'p4-eth', ['admin', 'radio_at']);
        reply.config.lastChange = ethLastChange;
        ws.send(JSON.stringify(reply));
      } else if (msg.op === 'config_set') {
        ws.send(
          JSON.stringify({
            type: 'admin_result',
            id: msg.id,
            ok: true,
            restarting: true,
            trial: true,
            trialSeconds: 300,
          }),
        );
      } else if (msg.op === 'restart') {
        ws.send(JSON.stringify({ type: 'admin_result', id: msg.id, ok: true, restarting: true }));
      }
    };

    let ethSim = await connectSimBridge({
      port,
      host: 'bridge.example.test',
      keyPair: kpEth,
      variant: 'p4-eth',
      features: ['admin', 'radio_at'],
      onAdmin: ethHandler,
    });
    await new Promise((r) => setTimeout(r, 30));

    const ethBase = `/api/gates/5551234567/bridges/${kpEth.deviceId}`;

    // 1. Trial: none -> pending -> committed
    const trialInitial = await httpJson(port, 'GET', `${ethBase}/config/trial`, {
      cookie: adminCookie,
    });
    assert.equal(trialInitial.status, 200);
    assert.equal(trialInitial.body.status, 'none');

    const cfgSetRes = await httpJson(port, 'PUT', `${ethBase}/config`, {
      cookie: adminCookie,
      body: { serverHost: 'bridge.example.test' },
    });
    assert.equal(cfgSetRes.status, 200);
    assert.equal(cfgSetRes.body.ok, true);
    assert.equal(cfgSetRes.body.trialSeconds, 300);
    assert.equal(cfgSetRes.body.restarting, true);
    assert.ok(typeof cfgSetRes.body.trialId === 'string');

    const trialPending = await httpJson(port, 'GET', `${ethBase}/config/trial`, {
      cookie: adminCookie,
    });
    assert.equal(trialPending.status, 200);
    assert.equal(trialPending.body.status, 'pending');

    await ethSim.close();
    ethLastChange = 'committed';
    ethSim = await connectSimBridge({
      port,
      host: 'bridge.example.test',
      keyPair: kpEth,
      variant: 'p4-eth',
      features: ['admin', 'radio_at'],
      onAdmin: ethHandler,
    });
    await new Promise((r) => setTimeout(r, 80));
    const trialCommitted = await httpJson(port, 'GET', `${ethBase}/config/trial`, {
      cookie: adminCookie,
    });
    assert.equal(trialCommitted.status, 200);
    assert.equal(trialCommitted.body.status, 'committed');

    // 2. Trial: pending -> reverted
    const revCfgRes = await httpJson(port, 'PUT', `${ethBase}/config`, {
      cookie: adminCookie,
      body: { hostname: 'eth-bridge-2' },
    });
    assert.equal(revCfgRes.status, 200);
    await ethSim.close();
    ethLastChange = 'reverted';
    ethSim = await connectSimBridge({
      port,
      host: 'bridge.example.test',
      keyPair: kpEth,
      variant: 'p4-eth',
      features: ['admin', 'radio_at'],
      onAdmin: ethHandler,
    });
    await new Promise((r) => setTimeout(r, 80));
    const trialReverted = await httpJson(port, 'GET', `${ethBase}/config/trial`, {
      cookie: adminCookie,
    });
    assert.equal(trialReverted.status, 200);
    assert.equal(trialReverted.body.status, 'reverted');

    // 3. Trial: pending -> timed_out
    const appBridges = (
      app as unknown as {
        modules: {
          bridges: { startConfigTrial: (id: string, o: Record<string, unknown>) => unknown };
        };
      }
    ).modules.bridges;
    appBridges.startConfigTrial(kpEth.deviceId, {
      user: 'adminuser',
      gatePhone: '5551234567',
      fields: ['hostname'],
      timeoutMs: 25,
    });
    await new Promise((r) => setTimeout(r, 60));
    const trialTimedOut = await httpJson(port, 'GET', `${ethBase}/config/trial`, {
      cookie: adminCookie,
    });
    assert.equal(trialTimedOut.status, 200);
    assert.equal(trialTimedOut.body.status, 'timed_out');

    // 4. withBridgeLock: mutating ops return 409 BRIDGE_IN_USE while lock held; reads still succeed
    const appJobs = (
      app as unknown as {
        modules: { jobs: { withBridgeLock: <T>(id: string, fn: () => Promise<T>) => Promise<T> } };
      }
    ).modules.jobs;
    let releaseLock!: () => void;
    const lockHeld = new Promise<void>((r) => {
      releaseLock = r;
    });
    const lockTask = appJobs.withBridgeLock(kpEth.deviceId, () => lockHeld);
    await new Promise((r) => setTimeout(r, 10));

    const busyRestart = await httpJson(port, 'POST', `${ethBase}/restart`, {
      cookie: adminCookie,
      body: {},
    });
    assert.equal(busyRestart.status, 409);
    assert.equal(busyRestart.body.code, 'BRIDGE_IN_USE');

    const readWhileLocked = await httpJson(port, 'GET', `${ethBase}/status`, {
      cookie: adminCookie,
    });
    assert.equal(readWhileLocked.status, 200);
    releaseLock();
    await lockTask;

    // 5. One-in-flight (409 BRIDGE_ADMIN_BUSY), disconnect (502 BRIDGE_ADMIN_LOST, zero retries INV-23)
    ethHangNextAdmin = true;
    const countBeforeHang = ethAdminCount;
    const inflightReq = httpJson(port, 'GET', `${ethBase}/status`, { cookie: adminCookie });
    await new Promise((r) => setTimeout(r, 20));
    const busyReq = await httpJson(port, 'GET', `${ethBase}/config`, { cookie: adminCookie });
    assert.equal(busyReq.status, 409);
    assert.equal(busyReq.body.code, 'BRIDGE_ADMIN_BUSY');

    await ethSim.close();
    const lostRes = await inflightReq;
    assert.equal(lostRes.status, 502);
    assert.equal(lostRes.body.code, 'BRIDGE_ADMIN_LOST');
    assert.equal(ethAdminCount, countBeforeHang + 1);

    // 6. SB-23 rate limiting (10 writes/min -> 11th returns 429 BRIDGE_ADMIN_RATE)
    ethHangNextAdmin = false;
    ethSim = await connectSimBridge({
      port,
      host: 'bridge.example.test',
      keyPair: kpEth,
      variant: 'p4-eth',
      features: ['admin', 'radio_at'],
      onAdmin: ethHandler,
    });
    await new Promise((r) => setTimeout(r, 30));
    let gotRateLimited = false;
    for (let i = 0; i < 12; i++) {
      const r = await httpJson(port, 'POST', `${ethBase}/restart`, {
        cookie: adminCookie,
        body: {},
      });
      if (r.status === 429) {
        assert.equal(r.body.code, 'BRIDGE_ADMIN_RATE');
        gotRateLimited = true;
        break;
      }
      assert.equal(r.status, 200);
    }
    assert.equal(gotRateLimited, true);
    await ethSim.close();

    // 7. revokeLive clears pending configTrials (G-6)
    appBridges.startConfigTrial(kpEth.deviceId, {
      user: 'adminuser',
      gatePhone: '5551234567',
      fields: ['hostname'],
      timeoutMs: 60_000,
    });
    assert.equal(
      (await httpJson(port, 'GET', `${ethBase}/config/trial`, { cookie: adminCookie })).body.status,
      'pending',
    );
    (appBridges as unknown as { revokeLive: (id: string) => void }).revokeLive(kpEth.deviceId);
    assert.equal(
      (await httpJson(port, 'GET', `${ethBase}/config/trial`, { cookie: adminCookie })).body.status,
      'none',
    );

    // 8. History entries for trials
    const histRes = await httpJson(port, 'GET', '/api/gates/5551234567/history?limit=50', {
      cookie: adminCookie,
    });
    assert.equal(histRes.status, 200);
    const events = (histRes.body.events ?? histRes.body.items ?? []) as Array<{
      action: string;
      summary: string;
    }>;
    const bridgeEvents = events.filter((e) => e.action === 'bridge');
    assert.ok(bridgeEvents.some((e) => e.summary === 'Bridge network change kept'));
    assert.ok(bridgeEvents.some((e) => e.summary.includes('reverted after 300 s')));
    assert.ok(
      bridgeEvents.some((e) => e.summary === 'Bridge did not reconnect after a network change'),
    );
  });
});

test('GET /api/gates/:phone/bridges/pending/:id reports readiness before/after pending hello and for registered bridges', async () => {
  await withAdminApp(async ({ port, store, adminCookie, editorCookie, apiKey }) => {
    const kpPending = generateDeviceKeyPair();
    const kpRegistered = generateDeviceKeyPair();
    await dk.registerBridgeDevice(store, {
      id: kpRegistered.deviceId,
      spkiBase64: kpRegistered.publicKeySpkiBase64,
      name: 'Registered Bridge',
      owner: 'adminuser',
      gatePhone: '5551234567',
      boardVariant: 'p4-eth',
      keySource: 'ecdsa_efuse',
      firmware: '1.7.0',
    });

    // Validation & RBAC
    assert.equal(
      (
        await httpJson(port, 'GET', '/api/gates/5551234567/bridges/pending/not-hex', {
          cookie: adminCookie,
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await httpJson(
          port,
          'GET',
          `/api/gates/5551234567/bridges/pending/${kpPending.deviceId.toUpperCase()}`,
          { cookie: adminCookie },
        )
      ).status,
      400,
    );
    assert.equal(
      (
        await httpJson(port, 'GET', `/api/gates/5551234567/bridges/pending/${kpPending.deviceId}`, {
          cookie: editorCookie,
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await httpJson(port, 'GET', `/api/gates/5551234567/bridges/pending/${kpPending.deviceId}`, {
          bearer: apiKey,
        })
      ).status,
      403,
    );

    // Already registered
    const regRes = await httpJson(
      port,
      'GET',
      `/api/gates/5551234567/bridges/pending/${kpRegistered.deviceId}`,
      { cookie: adminCookie },
    );
    assert.equal(regRes.status, 200);
    assert.deepEqual(regRes.body, {
      deviceId: kpRegistered.deviceId,
      ready: false,
      alreadyRegistered: true,
    });

    // Before pending connect
    const beforeRes = await httpJson(
      port,
      'GET',
      `/api/gates/5551234567/bridges/pending/${kpPending.deviceId}`,
      { cookie: adminCookie },
    );
    assert.equal(beforeRes.status, 200);
    assert.deepEqual(beforeRes.body, {
      deviceId: kpPending.deviceId,
      ready: false,
    });

    // Connect pending bridge and send hello (unlinked with claimCodeHash)
    const ws = new WebSocket(`ws://127.0.0.1:${port}${dk.BRIDGE_WS_PATH}`, {
      headers: {
        Host: 'bridge.example.test',
        Authorization: `DKS-Bridge ${kpPending.deviceId}`,
      },
    });
    await new Promise<void>((resolve, reject) => {
      ws.once('error', reject);
      ws.once('close', (code) => reject(new Error(`Pending bridge closed early (${code})`)));
      ws.on('message', (data, isBinary) => {
        if (isBinary) return;
        const buf = Buffer.isBuffer(data)
          ? data
          : Array.isArray(data)
            ? Buffer.concat(data)
            : Buffer.from(data);
        const msg = JSON.parse(buf.toString('utf8')) as Record<string, unknown>;
        if (msg.type === 'challenge') {
          const signature = signAuthPayload({
            privateKey: kpPending.privateKey,
            host: 'bridge.example.test',
            deviceId: kpPending.deviceId,
            nonce: String(msg.nonce),
          });
          ws.send(
            JSON.stringify({
              type: 'auth',
              v: 1,
              deviceId: kpPending.deviceId,
              publicKey: kpPending.publicKeySpkiBase64,
              signature,
            }),
          );
          return;
        }
        if (msg.type === 'welcome') {
          ws.send(
            JSON.stringify({
              type: 'hello',
              protocol: 1,
              firmware: '1.8.0',
              board: 'waveshare-esp32-p4-poe-eth',
              serialReady: true,
              serialBaud: 19200,
              link: 'ethernet',
              boardVariant: 'p4-eth',
              chipRev: '3.1',
              keySource: 'ecdsa_efuse',
              features: ['admin'],
              linked: false,
              claimCodeHash: dk.claimCodeHashOf(kpPending.deviceId, 'ABCD-EFGH'),
            }),
          );
          resolve();
        }
      });
    });

    try {
      await new Promise((r) => setTimeout(r, 30));
      const afterRes = await httpJson(
        port,
        'GET',
        `/api/gates/5551234567/bridges/pending/${kpPending.deviceId}`,
        { cookie: adminCookie },
      );
      assert.equal(afterRes.status, 200);
      assert.deepEqual(afterRes.body, {
        deviceId: kpPending.deviceId,
        ready: true,
        boardVariant: 'p4-eth',
        firmware: '1.8.0',
      });
      assert.equal('claimCodeHash' in afterRes.body, false);
      assert.equal('pubKey' in afterRes.body, false);
      assert.equal('spkiBase64' in afterRes.body, false);
    } finally {
      await new Promise<void>((resolve) => {
        if (ws.readyState === ws.CLOSED) return resolve();
        ws.once('close', () => resolve());
        ws.close();
      });
    }
  });
});

test('E220 LoRa config schemas validate e220_read and e220_write payloads', () => {
  const sampleResult = {
    address: 0x1234,
    baudIdx: 3,
    parityIdx: 0,
    airRateIdx: 2,
    packetSizeIdx: 0,
    channelRssi: true,
    powerIdx: 0,
    channel: 23,
    rssiByte: false,
    fixedMode: false,
    lbt: true,
    worTx: false,
    worCycleIdx: 3,
    keySet: true,
    verMajor: 2,
    verMinor: 1,
    bandCode: 0x22,
    capDbm: 22,
    fwCode: 'E220-900T22D',
    devType: 'E220',
    freqKhz: 915000,
  };

  assert.equal(dk.ADMIN_OP_RESULT_SCHEMAS.e220_read, dk.E220ConfigResultSchema);
  assert.equal(dk.ADMIN_OP_RESULT_SCHEMAS.e220_write, dk.E220ConfigResultSchema);

  const parsedRead = dk.E220ConfigResultSchema.parse({ ...sampleResult, extraField: 'ignored' });
  assert.deepEqual(parsedRead, sampleResult);
  assert.equal('extraField' in parsedRead, false);

  assert.throws(() => dk.E220ConfigResultSchema.parse({ ...sampleResult, channel: 84 }));
  assert.throws(() => dk.E220ConfigResultSchema.parse({ ...sampleResult, address: 65536 }));
  assert.throws(() => dk.E220ConfigResultSchema.parse({ ...sampleResult, baudIdx: 8 }));
  assert.throws(() => dk.E220ConfigResultSchema.parse({ ...sampleResult, powerIdx: 4 }));

  const writePayload = {
    address: 0x1234,
    baudIdx: 3,
    parityIdx: 0,
    airRateIdx: 2,
    packetSizeIdx: 0,
    channelRssi: true,
    powerIdx: 0,
    channel: 23,
    rssiByte: false,
    fixedMode: false,
    lbt: true,
    worTx: false,
    worCycleIdx: 3,
  };

  assert.deepEqual(dk.E220WriteParamsSchema.parse(writePayload), writePayload);
  assert.deepEqual(dk.E220WriteParamsSchema.parse({ ...writePayload, key: 0xabcd }), {
    ...writePayload,
    key: 0xabcd,
  });
  assert.throws(() => dk.E220WriteParamsSchema.parse({ ...writePayload, key: 65536 }));
  assert.throws(() => dk.E220WriteParamsSchema.parse({ ...writePayload, key: -1 }));
  assert.throws(() => dk.E220WriteParamsSchema.parse({ ...writePayload, keySet: true }));
});

test('Full appliance network & device settings schemas validate extended config and admin ops', () => {
  // StatusGetResultSchema with & without bleActive
  const baseStatus = {
    firmware: '1.19.0',
    idf: 'v6.1.1',
    boardVariant: 'p4-eth',
    chipRev: '3.1',
    keySource: 'ecdsa_efuse',
    features: ['admin'],
    flashEncryptionEnabled: true,
    nvsEncrypted: true,
    uptimeS: 10,
    resetReason: 'POWERON',
    crash: null,
    heap: { internalFree: 100000, internalMinFree: 90000, psramFree: 1000000 },
    stacks: { main: 2048 },
    network: {
      link: 'ethernet',
      ethLinkUp: true,
      ipv4Mode: 'dhcp',
      ipv4: '10.0.0.5',
      gateway: '10.0.0.1',
      dns: '10.0.0.1',
    },
    server: { host: 'bridge.example.test', state: 'connected' },
    serial: { ready: true, baud: 19200, rxBytes: 0, txBytes: 0, dropped: 0 },
    radio: { state: 'ok', profileVerified: true, lastResult: null },
    config: { configured: true, linked: true, lastChange: 'none' },
    clock: { floorSet: true, lastServerTimeAt: '2026-12-15T00:00:00Z' },
  };
  assert.equal(dk.StatusGetResultSchema.parse(baseStatus).bleActive, undefined);
  assert.equal(dk.StatusGetResultSchema.parse({ ...baseStatus, bleActive: true }).bleActive, true);

  // ConfigGetResultSchema & ConfigSetParamsSchema backward-compat + extended fields
  const baseCfg = {
    hostname: 'dks-bridge',
    ethUseStatic: false,
    ethIp: '',
    ethNetmask: '',
    ethGateway: '',
    ethDns: '',
    serverHost: 'bridge.example.test',
    configured: true,
  };
  assert.equal(dk.ConfigGetResultSchema.parse(baseCfg).mdnsEnabled, undefined);

  const extFields = {
    mdnsEnabled: true,
    mdnsHostname: 'gate-bridge',
    dnsPrimary: '1.1.1.1',
    dnsBackup: '8.8.8.8',
    ethPhyMode: 2,
    watchdogEnabled: true,
    watchdogTimeoutS: 300,
    ntpEnabled: true,
    ntpServer: 'pool.ntp.org',
    timezone: 'CST6CDT,M3.2.0,M11.1.0',
    syslogEnabled: true,
    syslogHost: 'syslog.example.test',
    syslogPort: 514,
  };
  const parsedCfg = dk.ConfigGetResultSchema.parse({ ...baseCfg, ...extFields });
  assert.equal(parsedCfg.syslogPort, 514);
  assert.equal(dk.ConfigSetParamsSchema.parse(extFields).ethPhyMode, 2);
  assert.throws(() => dk.ConfigSetParamsSchema.parse({ ethPhyMode: 5 }));
  assert.throws(() => dk.ConfigSetParamsSchema.parse({ watchdogTimeoutS: 60 }));
  assert.throws(() => dk.ConfigSetParamsSchema.parse({ syslogPort: 70000 }));

  // checkConfigSet forwards all 13 extended fields
  const checked = dk.checkConfigSet(extFields);
  assert.deepEqual(checked, extFields);

  // New admin op schemas registered in RC_RESULT_SCHEMAS / ADMIN_OP_RESULT_SCHEMAS
  assert.equal(dk.ADMIN_OP_RESULT_SCHEMAS.ble_set, dk.BleSetResultSchema);
  assert.equal(dk.ADMIN_OP_RESULT_SCHEMAS.rtc_get, dk.RtcResultSchema);
  assert.equal(dk.ADMIN_OP_RESULT_SCHEMAS.rtc_set, dk.RtcResultSchema);
  assert.equal(dk.ADMIN_OP_RESULT_SCHEMAS.loglevel_set, dk.LogLevelSetResultSchema);
  assert.equal(dk.ADMIN_OP_RESULT_SCHEMAS.coredump_get, dk.CoredumpGetResultSchema);

  assert.deepEqual(dk.BleSetResultSchema.parse({ enabled: false, extra: 1 }), { enabled: false });
  assert.deepEqual(
    dk.RtcResultSchema.parse({
      epoch: 1765756800,
      iso: '2026-12-15T00:00:00Z',
      sntpSynced: true,
      timezone: 'UTC0',
    }),
    { epoch: 1765756800, iso: '2026-12-15T00:00:00Z', sntpSynced: true, timezone: 'UTC0' },
  );
  assert.deepEqual(dk.LogLevelSetResultSchema.parse({ tag: '*', level: 'debug' }), {
    tag: '*',
    level: 'debug',
  });
  assert.throws(() => dk.LogLevelSetResultSchema.parse({ tag: '*', level: 'trace' }));
  assert.deepEqual(
    dk.CoredumpGetResultSchema.parse({
      present: true,
      totalBytes: 4096,
      offset: 0,
      b64: 'AAAA',
      done: false,
      summary: { task: 'main', pc: '0x40001234' },
    }),
    {
      present: true,
      totalBytes: 4096,
      offset: 0,
      b64: 'AAAA',
      done: false,
      summary: { task: 'main', pc: '0x40001234' },
    },
  );
});

test('Full appliance admin routes: extended config, non-trial restart, ble, rtc, loglevel, coredump', async () => {
  await withAdminApp(async ({ port, store, adminCookie, noStepUpCookie }) => {
    const kp = generateDeviceKeyPair();
    await dk.registerBridgeDevice(store, {
      id: kp.deviceId,
      spkiBase64: kp.publicKeySpkiBase64,
      name: 'Appliance Bridge',
      owner: 'adminuser',
      gatePhone: '5551234567',
      boardVariant: 'p4-eth',
      keySource: 'ecdsa_efuse',
      firmware: '1.19.0',
    });

    const elfPayload = Buffer.concat([Buffer.from('\x7fELF'), Buffer.alloc(3000, 0x42)]);
    let coredumpPresent = true;
    const sentConfigs: Array<Record<string, unknown>> = [];

    const sim = await connectSimBridge({
      port,
      host: 'bridge.example.test',
      keyPair: kp,
      variant: 'p4-eth',
      features: ['admin'],
      onAdmin: (msg, ws) => {
        if (msg.op === 'config_get') {
          ws.send(
            JSON.stringify({
              type: 'admin_result',
              id: msg.id,
              ok: true,
              hostname: 'eth-bridge',
              ethUseStatic: false,
              ethIp: '',
              ethNetmask: '',
              ethGateway: '',
              ethDns: '',
              serverHost: 'bridge.example.test',
              configured: true,
              mdnsEnabled: true,
              mdnsHostname: 'gate-bridge',
              dnsPrimary: '1.1.1.1',
              dnsBackup: '8.8.8.8',
              ethPhyMode: 0,
              watchdogEnabled: true,
              watchdogTimeoutS: 300,
              ntpEnabled: true,
              ntpServer: 'pool.ntp.org',
              timezone: 'UTC0',
              syslogEnabled: false,
              syslogHost: '',
              syslogPort: 514,
            }),
          );
        } else if (msg.op === 'config_set') {
          sentConfigs.push(msg);
          if (msg.serverHost !== undefined) {
            ws.send(
              JSON.stringify({
                type: 'admin_result',
                id: msg.id,
                ok: true,
                restarting: true,
                trial: true,
                trialSeconds: 300,
              }),
            );
          } else {
            ws.send(
              JSON.stringify({
                type: 'admin_result',
                id: msg.id,
                ok: true,
                restarting: true,
                trial: false,
              }),
            );
          }
        } else if (msg.op === 'ble_set') {
          ws.send(
            JSON.stringify({
              type: 'admin_result',
              id: msg.id,
              ok: true,
              enabled: Boolean(msg.enabled),
            }),
          );
        } else if (msg.op === 'rtc_get') {
          ws.send(
            JSON.stringify({
              type: 'admin_result',
              id: msg.id,
              ok: true,
              epoch: 1765756800,
              iso: '2026-12-15T00:00:00Z',
              sntpSynced: true,
              timezone: 'UTC0',
            }),
          );
        } else if (msg.op === 'rtc_set') {
          ws.send(
            JSON.stringify({
              type: 'admin_result',
              id: msg.id,
              ok: true,
              epoch: Number(msg.epoch),
              iso: '2026-12-15T01:00:00Z',
              sntpSynced: false,
              timezone: 'UTC0',
            }),
          );
        } else if (msg.op === 'loglevel_set') {
          ws.send(
            JSON.stringify({
              type: 'admin_result',
              id: msg.id,
              ok: true,
              tag: String(msg.tag),
              level: String(msg.level),
            }),
          );
        } else if (msg.op === 'coredump_get') {
          if (msg.erase === true) {
            coredumpPresent = false;
            ws.send(
              JSON.stringify({
                type: 'admin_result',
                id: msg.id,
                ok: true,
                present: false,
                totalBytes: 0,
                offset: 0,
                b64: '',
                done: true,
                erased: true,
                summary: null,
              }),
            );
            return;
          }
          if (!coredumpPresent) {
            ws.send(
              JSON.stringify({
                type: 'admin_result',
                id: msg.id,
                ok: true,
                present: false,
                totalBytes: 0,
                offset: 0,
                b64: '',
                done: true,
                summary: null,
              }),
            );
            return;
          }
          const offset = Number(msg.offset ?? 0);
          const maxBytes = Number(msg.maxBytes ?? 2048);
          const slice = elfPayload.subarray(offset, Math.min(elfPayload.length, offset + maxBytes));
          ws.send(
            JSON.stringify({
              type: 'admin_result',
              id: msg.id,
              ok: true,
              present: true,
              totalBytes: elfPayload.length,
              offset,
              b64: slice.toString('base64'),
              done: offset + slice.length >= elfPayload.length,
              summary: { task: 'dks_ws', pc: '0x4000abcd' },
            }),
          );
        }
      },
    });

    try {
      await new Promise((r) => setTimeout(r, 30));
      const base = `/api/gates/5551234567/bridges/${kp.deviceId}`;

      // GET /config forwards extended fields
      const cfgGet = await httpJson(port, 'GET', `${base}/config`, { cookie: adminCookie });
      assert.equal(cfgGet.status, 200);
      assert.equal(cfgGet.body.mdnsHostname, 'gate-bridge');
      assert.equal(cfgGet.body.syslogPort, 514);

      // PUT /config with extended fields + trial: false does NOT start a trial
      const cfgNoTrial = await httpJson(port, 'PUT', `${base}/config`, {
        cookie: adminCookie,
        body: {
          mdnsEnabled: false,
          dnsPrimary: '9.9.9.9',
          ethPhyMode: 1,
          watchdogTimeoutS: 600,
          ntpServer: 'time.cloudflare.com',
          timezone: 'EST5EDT',
          syslogEnabled: true,
          syslogHost: 'logs.local',
          syslogPort: 1514,
        },
      });
      assert.equal(cfgNoTrial.status, 200);
      assert.deepEqual(cfgNoTrial.body, {
        ok: true,
        trialId: null,
        trialSeconds: 0,
        restarting: true,
      });
      assert.equal(sentConfigs[0]?.syslogHost, 'logs.local');
      assert.equal(sentConfigs[0]?.ethPhyMode, 1);
      const trialAfterNoTrial = await httpJson(port, 'GET', `${base}/config/trial`, {
        cookie: adminCookie,
      });
      assert.equal(trialAfterNoTrial.body.status, 'none');

      // PUT /config with trial: true starts 300s trial
      const cfgWithTrial = await httpJson(port, 'PUT', `${base}/config`, {
        cookie: adminCookie,
        body: { serverHost: 'bridge.example.test' },
      });
      assert.equal(cfgWithTrial.status, 200);
      assert.equal(cfgWithTrial.body.trialSeconds, 300);
      assert.ok(typeof cfgWithTrial.body.trialId === 'string');

      // Step-up enforced on mutating admin routes
      assert.equal(
        (
          await httpJson(port, 'POST', `${base}/admin/ble`, {
            cookie: noStepUpCookie,
            body: { enabled: true },
          })
        ).status,
        403,
      );
      assert.equal(
        (
          await httpJson(port, 'PUT', `${base}/admin/rtc`, {
            cookie: noStepUpCookie,
            body: { epoch: 1765760400 },
          })
        ).status,
        403,
      );
      assert.equal(
        (
          await httpJson(port, 'POST', `${base}/admin/loglevel`, {
            cookie: noStepUpCookie,
            body: { tag: '*', level: 'info' },
          })
        ).status,
        403,
      );
      assert.equal(
        (await httpJson(port, 'DELETE', `${base}/admin/coredump`, { cookie: noStepUpCookie }))
          .status,
        403,
      );

      // POST /admin/ble
      const bleRes = await httpJson(port, 'POST', `${base}/admin/ble`, {
        cookie: adminCookie,
        body: { enabled: false },
      });
      assert.equal(bleRes.status, 200);
      assert.deepEqual(bleRes.body, { ble: { enabled: false } });
      assert.equal(
        (
          await httpJson(port, 'POST', `${base}/admin/ble`, {
            cookie: adminCookie,
            body: { enabled: 'yes' },
          })
        ).status,
        400,
      );

      // GET & PUT /admin/rtc
      const rtcGet = await httpJson(port, 'GET', `${base}/admin/rtc`, { cookie: adminCookie });
      assert.equal(rtcGet.status, 200);
      assert.equal((rtcGet.body.rtc as Record<string, unknown>).sntpSynced, true);

      const rtcPut = await httpJson(port, 'PUT', `${base}/admin/rtc`, {
        cookie: adminCookie,
        body: { epoch: 1765760400 },
      });
      assert.equal(rtcPut.status, 200);
      assert.equal((rtcPut.body.rtc as Record<string, unknown>).epoch, 1765760400);
      assert.equal(
        (
          await httpJson(port, 'PUT', `${base}/admin/rtc`, {
            cookie: adminCookie,
            body: { epoch: -5 },
          })
        ).status,
        400,
      );

      // POST /admin/loglevel
      const logRes = await httpJson(port, 'POST', `${base}/admin/loglevel`, {
        cookie: adminCookie,
        body: { tag: 'dks_ws', level: 'debug' },
      });
      assert.equal(logRes.status, 200);
      assert.deepEqual(logRes.body, { loglevel: { tag: 'dks_ws', level: 'debug' } });
      assert.equal(
        (
          await httpJson(port, 'POST', `${base}/admin/loglevel`, {
            cookie: adminCookie,
            body: { tag: 'dks_ws', level: 'bad' },
          })
        ).status,
        400,
      );

      // GET /admin/coredump?format=json
      const cdSummary = await httpJson(port, 'GET', `${base}/admin/coredump?format=json`, {
        cookie: adminCookie,
      });
      assert.equal(cdSummary.status, 200);
      assert.deepEqual(cdSummary.body, {
        coredump: {
          present: true,
          totalBytes: elfPayload.length,
          summary: { task: 'dks_ws', pc: '0x4000abcd' },
        },
      });

      // GET /admin/coredump (raw .elf binary download)
      const cdBin = await new Promise<{
        status: number;
        headers: http.IncomingHttpHeaders;
        body: Buffer;
      }>((resolve, reject) => {
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port,
            method: 'GET',
            path: `${base}/admin/coredump`,
            headers: { Host: 'bridge.example.test', Cookie: adminCookie },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c: Buffer) => chunks.push(c));
            res.on('end', () =>
              resolve({
                status: res.statusCode ?? 0,
                headers: res.headers,
                body: Buffer.concat(chunks),
              }),
            );
          },
        );
        req.on('error', reject);
        req.end();
      });
      assert.equal(cdBin.status, 200);
      assert.equal(cdBin.headers['content-type'], 'application/octet-stream');
      assert.equal(
        cdBin.headers['content-disposition'],
        `attachment; filename="coredump-${kp.deviceId}.elf"`,
      );
      assert.equal(Buffer.compare(cdBin.body, elfPayload), 0);

      // DELETE /admin/coredump -> then GET returns 404
      const cdDel = await httpJson(port, 'DELETE', `${base}/admin/coredump`, {
        cookie: adminCookie,
      });
      assert.equal(cdDel.status, 200);
      assert.deepEqual(cdDel.body, { erased: true });

      const cdAfterDel = await httpJson(port, 'GET', `${base}/admin/coredump`, {
        cookie: adminCookie,
      });
      assert.equal(cdAfterDel.status, 404);

      // Audit log recorded all 4 mutating admin ops
      const auditRes = await httpJson(port, 'GET', `${base}/audit?limit=10`, {
        cookie: adminCookie,
      });
      assert.equal(auditRes.status, 200);
      const actions = (auditRes.body.entries as Array<{ action: string }>).map((e) => e.action);
      assert.ok(actions.includes('ble_set'));
      assert.ok(actions.includes('rtc_set'));
      assert.ok(actions.includes('loglevel_set'));
      assert.ok(actions.includes('coredump_erased'));
    } finally {
      await sim.close();
    }
  });
});

test('PUT /config rejects serverUrl and does not start trial when trial is undefined', async () => {
  await withAdminApp(async ({ port, store, adminCookie }) => {
    const kp = generateDeviceKeyPair();
    await dk.registerBridgeDevice(store, {
      id: kp.deviceId,
      spkiBase64: kp.publicKeySpkiBase64,
      name: 'Contract Bridge',
      owner: 'adminuser',
      gatePhone: '5551234567',
      boardVariant: 'p4-eth',
      keySource: 'ecdsa_efuse',
      firmware: '1.19.0',
    });

    let configSetCalls = 0;
    const sim = await connectSimBridge({
      port,
      host: 'bridge.example.test',
      keyPair: kp,
      variant: 'p4-eth',
      features: ['admin'],
      onAdmin: (msg, ws) => {
        if (msg.op === 'config_set') {
          configSetCalls++;
          ws.send(
            JSON.stringify({
              type: 'admin_result',
              id: msg.id,
              ok: true,
              restarting: true,
              trialSeconds: 300,
            }),
          );
        }
      },
    });

    try {
      await new Promise((r) => setTimeout(r, 30));
      const base = `/api/gates/5551234567/bridges/${kp.deviceId}`;

      const cfgServerUrl = await httpJson(port, 'PUT', `${base}/config`, {
        cookie: adminCookie,
        body: { serverUrl: 'wss://bridge.example.test/api/bridge/v1' },
      });
      assert.equal(cfgServerUrl.status, 400);

      const cfgMixed = await httpJson(port, 'PUT', `${base}/config`, {
        cookie: adminCookie,
        body: { serverUrl: 'wss://bridge.example.test/api/bridge/v1', hostname: 'valid' },
      });
      assert.equal(cfgMixed.status, 400);
      assert.equal(configSetCalls, 0);

      const cfgTrialUndef = await httpJson(port, 'PUT', `${base}/config`, {
        cookie: adminCookie,
        body: { serverHost: 'trial-undef.example.test' },
      });
      assert.equal(cfgTrialUndef.status, 200);
      assert.deepEqual(cfgTrialUndef.body, {
        ok: true,
        trialId: null,
        trialSeconds: 0,
        restarting: true,
      });
      assert.equal(configSetCalls, 1);
    } finally {
      await sim.close();
    }
  });
});

test('PUT /admin/e220 records unconfirmed bridge audit entry on readback failure, timeout, and lost', async () => {
  await withAdminApp(async ({ port, store, adminCookie }) => {
    const kp = generateDeviceKeyPair();
    await dk.registerBridgeDevice(store, {
      id: kp.deviceId,
      spkiBase64: kp.publicKeySpkiBase64,
      name: 'E220 Audit Bridge',
      owner: 'adminuser',
      gatePhone: '5551234567',
      boardVariant: 'p4-eth',
      keySource: 'ecdsa_efuse',
      firmware: '1.19.0',
    });

    const cases = [
      {
        fwError: 'e220_readback_failed',
        status: 502,
        code: 'BRIDGE_RADIO_NO_REPLY',
        message: 'Settings were written but could not be confirmed. Read the radio again.',
      },
      { fwError: 'timeout', status: 504, code: 'BRIDGE_ADMIN_TIMEOUT' },
      { fwError: 'lost', status: 502, code: 'BRIDGE_ADMIN_LOST' },
    ];
    let currentError = must(cases[0]).fwError;

    const sim = await connectSimBridge({
      port,
      host: 'bridge.example.test',
      keyPair: kp,
      variant: 'p4-eth',
      features: ['admin'],
      onAdmin: (msg, ws) => {
        if (msg.op === 'e220_write') {
          ws.send(
            JSON.stringify({ type: 'admin_result', id: msg.id, ok: false, error: currentError }),
          );
        }
      },
    });

    try {
      const base = `/api/gates/5551234567/bridges/${kp.deviceId}`;
      const body = {
        address: 0x1234,
        baudIdx: 3,
        parityIdx: 0,
        airRateIdx: 2,
        packetSizeIdx: 0,
        channelRssi: true,
        powerIdx: 0,
        channel: 23,
        rssiByte: false,
        fixedMode: false,
        lbt: true,
        worTx: false,
        worCycleIdx: 3,
      };

      for (const tc of cases) {
        currentError = tc.fwError;
        const res = await httpJson(port, 'PUT', `${base}/admin/e220`, {
          cookie: adminCookie,
          body,
        });
        assert.equal(res.status, tc.status, `status for ${tc.fwError}`);
        assert.equal(res.body.code, tc.code, `code for ${tc.fwError}`);
        if (tc.message) {
          assert.equal(res.body.error, tc.message, `message for ${tc.fwError}`);
        }
      }

      const auditRes = await httpJson(port, 'GET', `${base}/audit?limit=10`, {
        cookie: adminCookie,
      });
      assert.equal(auditRes.status, 200);
      const entries = auditRes.body.entries as Array<{
        action: string;
        detail: { outcome?: string; error?: string; address?: number; channel?: number } | null;
      }>;
      const e220Entries = entries.filter((e) => e.action === 'e220_write');
      assert.equal(e220Entries.length, cases.length);
      for (const tc of cases) {
        const match = e220Entries.find((e) => e.detail?.error === tc.code);
        assert.ok(match, `expected audit entry for ${tc.code}`);
        assert.equal(match?.detail?.outcome, 'unconfirmed');
        assert.equal(match?.detail?.address, 0x1234);
        assert.equal(match?.detail?.channel, 23);
      }
    } finally {
      await sim.close();
    }
  });
});

test('A-8: POST /bridges/:id/local-auth-grant rejects non-integer ttlS with HTTP 400', async () => {
  await withAdminApp(async ({ port, store, adminCookie }) => {
    const kp = generateDeviceKeyPair();
    await dk.registerBridgeDevice(store, {
      id: kp.deviceId,
      spkiBase64: kp.publicKeySpkiBase64,
      name: 'LocalAuth Bridge',
      owner: 'adminuser',
      gatePhone: '5551234567',
    });
    const sim = await connectSimBridge({
      port,
      host: 'bridge.example.test',
      keyPair: kp,
      variant: 'p4-eth',
      features: ['admin', 'local_auth'],
      onAdmin: () => {},
    });
    try {
      const res = await httpJson(
        port,
        'POST',
        `/api/gates/5551234567/bridges/${kp.deviceId}/local-auth-grant`,
        { cookie: adminCookie, body: { ttlS: '300' } },
      );
      assert.equal(res.status, 400);
    } finally {
      await sim.close();
    }
  });
});

test('A-6: GET /bridges/:id/audit clamps limit=500 with usable nextBefore cursor and rejects limit=abc', async () => {
  await withAdminApp(async ({ port, store, adminCookie }) => {
    const kp = generateDeviceKeyPair();
    await dk.registerBridgeDevice(store, {
      id: kp.deviceId,
      spkiBase64: kp.publicKeySpkiBase64,
      name: 'Audit Pagination Bridge',
      owner: 'adminuser',
      gatePhone: '5551234567',
    });
    for (let i = 0; i < 205; i++) {
      await dk.writeBridgeAudit(store, {
        deviceId: kp.deviceId,
        gatePhone: '5551234567',
        actor: 'adminuser',
        action: 'test_event',
      });
    }
    const badLimit = await httpJson(
      port,
      'GET',
      `/api/gates/5551234567/bridges/${kp.deviceId}/audit?limit=abc`,
      { cookie: adminCookie },
    );
    assert.equal(badLimit.status, 400);

    const page1 = await httpJson(
      port,
      'GET',
      `/api/gates/5551234567/bridges/${kp.deviceId}/audit?limit=500`,
      { cookie: adminCookie },
    );
    assert.equal(page1.status, 200);
    const entries1 = page1.body.entries as Array<{ id: number }>;
    assert.equal(entries1.length, 200);
    assert.equal(typeof page1.body.nextBefore, 'number');

    const page2 = await httpJson(
      port,
      'GET',
      `/api/gates/5551234567/bridges/${kp.deviceId}/audit?limit=500&before=${String(page1.body.nextBefore)}`,
      { cookie: adminCookie },
    );
    assert.equal(page2.status, 200);
    const entries2 = page2.body.entries as Array<{ id: number }>;
    assert.equal(entries2.length, 5);
    assert.equal(page2.body.nextBefore, null);
  });
});

test('W2A1-17: coredump download returns 504 COREDUMP_TIMEOUT on stalled page at deadline and late final page', async () => {
  await withAdminApp(async ({ app, port, store, adminCookie }) => {
    const kp = generateDeviceKeyPair();
    await dk.registerBridgeDevice(store, {
      id: kp.deviceId,
      spkiBase64: kp.publicKeySpkiBase64,
      name: 'Coredump Timeout Bridge',
      owner: 'adminuser',
      gatePhone: '5551234567',
    });
    const sim = await connectSimBridge({
      port,
      host: 'bridge.example.test',
      keyPair: kp,
      variant: 'p4-eth',
      features: ['admin'],
      onAdmin: () => {},
    });

    const appInternals = app as unknown as {
      modules: { context: { bridgeLinks: BridgeLinks } };
    };
    const bridgeLinks = appInternals.modules.context.bridgeLinks;
    const origAdminCall = bridgeLinks.adminCall.bind(bridgeLinks);
    const origNow = Date.now;
    let fakeNow = origNow();
    Date.now = () => fakeNow;

    try {
      const seenTimeouts: Array<number | undefined> = [];

      // Case 1: stalled page hits the 60 s deadline and rejects with BRIDGE_ADMIN_TIMEOUT -> 504 COREDUMP_TIMEOUT.
      bridgeLinks.adminCall = async (
        deviceId: string,
        op: string,
        payload?: Record<string, unknown>,
        opts?: { timeoutMs?: number },
      ) => {
        if (op !== 'coredump_get') return origAdminCall(deviceId, op, payload, opts);
        seenTimeouts.push(opts?.timeoutMs);
        fakeNow += 60_000;
        throw dk.bridgeAdminFailure('timeout');
      };
      const stalledRes = await httpJson(
        port,
        'GET',
        `/api/gates/5551234567/bridges/${kp.deviceId}/admin/coredump`,
        { cookie: adminCookie },
      );
      assert.equal(stalledRes.status, 504);
      assert.equal(stalledRes.body.code, 'COREDUMP_TIMEOUT');
      assert.equal(seenTimeouts[0], 15_000);

      // Case 2: late final page finishes past the 60 s deadline -> 504 COREDUMP_TIMEOUT (and timeoutMs capped to remaining).
      seenTimeouts.length = 0;
      let pageIdx = 0;
      bridgeLinks.adminCall = async (
        deviceId: string,
        op: string,
        payload?: Record<string, unknown>,
        opts?: { timeoutMs?: number },
      ) => {
        if (op !== 'coredump_get') return origAdminCall(deviceId, op, payload, opts);
        seenTimeouts.push(opts?.timeoutMs);
        pageIdx += 1;
        if (pageIdx === 1) {
          fakeNow += 55_000;
          return {
            present: true,
            totalBytes: 4,
            b64: Buffer.from('ab').toString('base64'),
            done: false,
          };
        }
        fakeNow += 10_000;
        return {
          present: true,
          totalBytes: 4,
          b64: Buffer.from('cd').toString('base64'),
          done: true,
        };
      };
      const lateRes = await httpJson(
        port,
        'GET',
        `/api/gates/5551234567/bridges/${kp.deviceId}/admin/coredump`,
        { cookie: adminCookie },
      );
      assert.equal(lateRes.status, 504);
      assert.equal(lateRes.body.code, 'COREDUMP_TIMEOUT');
      assert.deepEqual(seenTimeouts, [15_000, 5_000]);
    } finally {
      bridgeLinks.adminCall = origAdminCall;
      Date.now = origNow;
      await sim.close();
    }
  });
});
