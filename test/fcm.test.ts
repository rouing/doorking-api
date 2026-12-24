import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildFcmMessage, createFcmSender } from '../src/fcm.ts';
import { buildGateSyncPayload } from '../web/push.ts';
import { must } from './helpers/assert.ts';

test('createFcmSender signs RS256 JWT, caches OAuth2 token, and handles success + UNREGISTERED', async () => {
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-fcm-'));
  const saFile = path.join(tmpDir, 'sa.json');
  fs.writeFileSync(
    saFile,
    JSON.stringify({
      project_id: 'demo-doorking',
      client_email: 'fcm@demo-doorking.iam.gserviceaccount.com',
      private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      token_uri: 'https://oauth2.googleapis.com/token',
    }),
    { mode: 0o600 },
  );

  let tokenCalls = 0;
  const fcmBodies: Array<Record<string, unknown>> = [];
  let nextFcmStatus = 200;
  let nextFcmBody = '{"name":"projects/demo-doorking/messages/1"}';

  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url === 'https://oauth2.googleapis.com/token') {
      tokenCalls++;
      return new Response(JSON.stringify({ access_token: 'mock-access-token', expires_in: 3600 }), {
        status: 200,
      });
    }
    assert.equal(url, 'https://fcm.googleapis.com/v1/projects/demo-doorking/messages:send');
    assert.equal(
      (init?.headers as Record<string, string>).Authorization,
      'Bearer mock-access-token',
    );
    fcmBodies.push(
      JSON.parse(typeof init?.body === 'string' ? init.body : '') as Record<string, unknown>,
    );
    return new Response(nextFcmBody, { status: nextFcmStatus });
  }) as typeof fetch;

  try {
    const sender = createFcmSender(saFile, { fetchFn: mockFetch });
    assert.ok(sender);
    assert.equal(sender.projectId, 'demo-doorking');

    const okRes = await sender.send('device-token-12345678901234567890', {
      title: 'Gate Alert',
      body: 'Scheduled pull failed',
      tag: 'gate-2145550100',
    });
    assert.deepEqual(okRes, { ok: true });
    assert.equal(tokenCalls, 1);

    // Second send reuses cached OAuth2 token and marks UNREGISTERED cleanly.
    nextFcmStatus = 404;
    nextFcmBody = JSON.stringify({
      error: { code: 404, status: 'NOT_FOUND', message: 'Requested entity was not found.' },
    });
    const staleRes = await sender.send('stale-token-12345678901234567890', {
      title: 'Test',
      body: 'Hello',
    });
    assert.equal(tokenCalls, 1);
    assert.equal(staleRes.ok, false);
    if (!staleRes.ok) assert.equal(staleRes.unregistered, true);
    assert.equal(fcmBodies.length, 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('buildFcmMessage omits notification and sets NORMAL priority + collapse_key for silent gate_sync push', () => {
  const before = Date.now();
  const payload = buildGateSyncPayload('5550100', 'job_done');
  const after = Date.now();

  const data = must(payload.data);
  const sentAt = must(data.sentAt);
  assert.match(sentAt, /^\d+$/);
  const sentAtMs = Number(sentAt);
  assert.ok(sentAtMs >= before && sentAtMs <= after);

  const msg = buildFcmMessage(
    'device-token-12345678901234567890',
    payload,
    'doorking-alert',
    payload.data,
  );

  assert.equal('notification' in msg, false);
  assert.deepEqual(msg.data, {
    type: 'gate_sync',
    gatePhone: '5550100',
    reason: 'job_done',
    sentAt,
  });
  assert.deepEqual(msg.android, {
    priority: 'NORMAL',
    collapse_key: 'gate-sync-5550100',
    ttl: '300s',
  });
});

test('createFcmSender sends silent data-only message without notification block and preserves sentAt', async () => {
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-fcm-silent-'));
  const saFile = path.join(tmpDir, 'sa.json');
  fs.writeFileSync(
    saFile,
    JSON.stringify({
      project_id: 'demo-doorking',
      client_email: 'fcm@demo-doorking.iam.gserviceaccount.com',
      private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      token_uri: 'https://oauth2.googleapis.com/token',
    }),
    { mode: 0o600 },
  );

  const sentBodies: Array<{ message: Record<string, unknown> }> = [];
  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    if (
      (typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url) ===
      'https://oauth2.googleapis.com/token'
    ) {
      return new Response(JSON.stringify({ access_token: 'tok-silent-test', expires_in: 3600 }), {
        status: 200,
      });
    }
    sentBodies.push(
      JSON.parse(typeof init?.body === 'string' ? init.body : '') as {
        message: Record<string, unknown>;
      },
    );
    return new Response('{"name":"projects/demo-doorking/messages/2"}', { status: 200 });
  }) as typeof fetch;

  try {
    const sender = createFcmSender(saFile, { fetchFn: mockFetch });
    assert.ok(sender);
    const sentAt = '1764460800123';
    const res = await sender.send('device-token-99999999999999999999', {
      ...buildGateSyncPayload('5550100', 'buzz_done', Number(sentAt)),
      ttlSeconds: 120,
    });
    assert.deepEqual(res, { ok: true });
    assert.equal(sentBodies.length, 1);
    const { message } = must(sentBodies[0]);
    assert.equal('notification' in message, false);
    const msgData = message.data as Record<string, string>;
    assert.deepEqual(msgData, {
      type: 'gate_sync',
      gatePhone: '5550100',
      reason: 'buzz_done',
      sentAt,
    });
    assert.equal(typeof msgData.sentAt, 'string');
    assert.match(must(msgData.sentAt), /^\d+$/);
    assert.deepEqual(message.android, {
      priority: 'NORMAL',
      collapse_key: 'gate-sync-5550100',
      ttl: '120s',
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
