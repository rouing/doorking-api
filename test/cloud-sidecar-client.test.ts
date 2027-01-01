/**
 * Tests for `src/cloud-sidecar-client.ts` against a real local HTTP server.
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import {
  CloudSidecarClient,
  CloudSidecarError,
  CloudSidecarLostStateError,
  createCloudSidecarClient,
} from '../src/cloud-sidecar-client.ts';
import { isDbError, markDbError } from '../src/db.ts';
import type { GateBinding } from '../src/cloud-wire.ts';
import {
  SYNTH_BINDING,
  SYNTH_CREDS,
  makeLivePortal,
  makePortalResident,
} from './helpers/cloud-fixtures.ts';
import type { CloudStep } from '../src/cloud-wire.ts';
import {
  assertMatchesContractResponse,
  assertNestedShapeMatches,
  loadHttpContract,
  normalizeContractRoute,
  type HttpContractEntry,
} from './helpers/sidecar-contract.ts';

const TOKEN = 'ab'.repeat(32);
const CREDS = SYNTH_CREDS;
const BINDING: GateBinding = SYNTH_BINDING;

interface CapturedRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

async function withServer(
  handler: (req: CapturedRequest, res: http.ServerResponse, index: number) => void,
  fn: (baseUrl: string, requests: CapturedRequest[]) => Promise<void>,
): Promise<void> {
  const requests: CapturedRequest[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const captured: CapturedRequest = {
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      };
      requests.push(captured);
      handler(captured, res, requests.length - 1);
    });
  });
  const listenReady = Promise.withResolvers<void>();
  server.listen(0, '127.0.0.1', () => listenReady.resolve());
  await listenReady.promise;
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Server did not bind');
  try {
    await fn(`http://127.0.0.1:${address.port}`, requests);
  } finally {
    server.closeAllConnections();
    const closed = Promise.withResolvers<void>();
    server.close(() => closed.resolve());
    await closed.promise;
  }
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(payload));
}

test('constructor rejects invalid URL, embedded credentials, and non-64-hex token without leaking them', () => {
  const badConfigs = [
    { sidecarUrl: '', sidecarToken: TOKEN },
    { sidecarUrl: 'ftp://cloud:8090', sidecarToken: TOKEN },
    { sidecarUrl: 'http://admin:secret-pass@127.0.0.1:8090', sidecarToken: TOKEN },
    { sidecarUrl: 'http://127.0.0.1:8090', sidecarToken: 'bad-token-value' },
  ];
  for (const cfg of badConfigs) {
    assert.throws(
      () => new CloudSidecarClient(cfg),
      (err: unknown) => {
        assert.ok(err instanceof CloudSidecarError);
        assert.equal(err.code, 'SIDECAR_INVALID_CONFIG');
        assert.equal(err.message.includes('secret-pass'), false);
        assert.equal(err.message.includes('bad-token-value'), false);
        return true;
      },
    );
  }
});

test('covers health, discover, preflight, apply, transmit, status, projection, and cancel', async () => {
  const projection = makeLivePortal({ areaCodesLabel: '10 Area Codes' });
  const appliedStep = {
    stepId: 's1',
    kind: 'update_holidays',
    status: 'applied',
    at: '2026-12-30T00:00:01.000Z',
  };
  await withServer(
    (req, res) => {
      if (req.method === 'GET' && req.url === '/health') {
        sendJson(res, 200, {
          ok: true,
          uptimeMs: 42,
          activeSessions: 1,
          maxSessions: 8,
          browserConnected: true,
        });
        return;
      }
      if (req.headers['x-internal-token'] !== TOKEN) {
        sendJson(res, 401, { code: 'UNAUTHORIZED', message: 'bad token' });
        return;
      }
      if (req.method === 'POST' && req.url === '/internal/v1/discover') {
        sendJson(res, 200, {
          systems: [
            {
              id: '10001',
              entrySystemName: 'Synthetic Gate',
              systemPhone: '5550100',
              masterCode: '1234',
              permission: 'use',
              status: '',
              usable: true,
              unusableReason: null,
            },
          ],
        });
        return;
      }
      if (req.method === 'POST' && req.url === '/internal/v1/operations') {
        sendJson(res, 202, {
          operationId: 'op-1',
          phase: 'preflight',
          applyCompleted: false,
          appliedSteps: [],
        });
        return;
      }
      if (req.method === 'POST' && req.url === '/internal/v1/operations/op-1/apply') {
        sendJson(res, 202, {
          operationId: 'op-1',
          phase: 'applying',
          applyCompleted: false,
          appliedSteps: [],
        });
        return;
      }
      if (req.method === 'POST' && req.url === '/internal/v1/operations/op-1/transmit') {
        sendJson(res, 202, {
          operationId: 'op-1',
          phase: 'transmitting',
          applyCompleted: true,
          appliedSteps: [appliedStep],
        });
        return;
      }
      if (req.method === 'GET' && req.url === '/internal/v1/operations/op-1') {
        sendJson(res, 200, {
          operationId: 'op-1',
          phase: 'transmitting',
          progress: { completed: 1, total: 1, skipped: 0 },
          appliedSteps: [appliedStep],
          dataCommSessionId: 'dc-9',
          sendReceiptId: null,
          sessionLog: null,
          sendTriggered: true,
          activeSendSlots: [],
          applyCompleted: true,
          terminalStatus: null,
          grantUntil: 1_800_000_060_000,
          error: { code: 'WARN', message: `leaked ${TOKEN}`, details: { token: TOKEN } },
        });
        return;
      }
      if (
        req.method === 'GET' &&
        req.url === '/internal/v1/operations/op-1/projection?phase=applied'
      ) {
        sendJson(res, 200, {
          operationId: 'op-1',
          phase: 'applied',
          fetchedAt: projection.fetchedAt,
          projection: {
            ...projection,
            entrySystem: { masterCode: '9999' },
            scheduledTransfers: { systems: [{ entrySystemId: '20002' }], slots: [] },
          },
        });
        return;
      }
      if (req.method === 'POST' && req.url === '/internal/v1/operations/op-1/cancel') {
        sendJson(res, 200, {
          operationId: 'op-1',
          phase: 'cancelled',
          applyCompleted: false,
          appliedSteps: [appliedStep],
        });
        return;
      }
      sendJson(res, 404, { code: 'OPERATION_NOT_FOUND', message: 'missing' });
    },
    async (baseUrl, requests) => {
      const client = createCloudSidecarClient({ sidecarUrl: `${baseUrl}/`, sidecarToken: TOKEN });
      const deadline = new Date('2026-12-30T01:00:00.000Z');
      const settleDeadline = new Date('2026-12-30T01:10:00.000Z');

      const health = await client.health();
      assert.equal(health.ok, true);
      assert.equal(requests[0]?.headers['x-internal-token'], undefined);

      const discovered = await client.discover(CREDS);
      assert.equal(discovered.systems[0]?.id, '10001');
      assert.deepEqual(JSON.parse(requests[1]?.body ?? '{}'), { credentials: CREDS });

      const preflight = await client.startPreflight({
        operationId: 'op-1',
        credentials: CREDS,
        binding: BINDING,
        gridReadTimeoutMs: 180_000,
        grantUntil: deadline,
      });
      assert.deepEqual(preflight, {
        operationId: 'op-1',
        phase: 'preflight',
        applyCompleted: false,
        appliedSteps: [],
      });
      assert.deepEqual(JSON.parse(requests[2]?.body ?? '{}'), {
        operationId: 'op-1',
        credentials: CREDS,
        binding: BINDING,
        gridReadTimeoutMs: 180_000,
        grantUntil: deadline.getTime(),
      });

      const applied = await client.apply('op-1', {
        credentials: CREDS,
        binding: BINDING,
        owners: [],
        steps: [],
        transferMode: 'delta',
        stepTimeoutMs: 60_000,
        grantUntil: deadline,
      });
      assert.deepEqual(applied, {
        operationId: 'op-1',
        phase: 'applying',
        applyCompleted: false,
        appliedSteps: [],
      });
      assert.deepEqual(JSON.parse(requests[3]?.body ?? '{}'), {
        credentials: CREDS,
        binding: BINDING,
        owners: [],
        steps: [],
        transferMode: 'delta',
        stepTimeoutMs: 60_000,
        grantUntil: deadline.getTime(),
      });

      const tx = await client.transmit('op-1', {
        credentials: CREDS,
        binding: BINDING,
        transferMode: 'delta',
        deadlineAt: deadline,
        settleDeadlineAt: settleDeadline,
        grantUntil: settleDeadline,
      });
      assert.deepEqual(tx, {
        operationId: 'op-1',
        phase: 'transmitting',
        applyCompleted: true,
        appliedSteps: [appliedStep],
      });
      assert.deepEqual(JSON.parse(requests[4]?.body ?? '{}'), {
        credentials: CREDS,
        binding: BINDING,
        transferMode: 'delta',
        deadlineAt: deadline.getTime(),
        settleDeadlineAt: settleDeadline.getTime(),
        grantUntil: settleDeadline.getTime(),
      });

      const state = await client.getOperation('op-1');
      assert.equal(state.dataCommSessionId, 'dc-9');
      assert.equal(state.sendTriggered, true);
      assert.equal(state.error?.message.includes(TOKEN), false);
      assert.equal(state.error?.details?.token, '[REDACTED]');

      const proj = await client.getProjection('op-1', 'applied');
      assert.equal(proj.phase, 'applied');
      assert.equal(proj.projection.systemInfo.areaCodes, '10 Area Codes');
      assert.equal('entrySystem' in proj.projection, false);
      assert.equal('scheduledTransfers' in proj.projection, false);

      const cancelled = await client.cancel('op-1');
      assert.equal(cancelled.phase, 'cancelled');
      assert.equal(cancelled.appliedSteps.length, 1);
    },
  );
});

test('retries identical staged commands after lost response and returns advanced phase', async () => {
  await withServer(
    (_req, res, idx) => {
      if (idx % 2 === 0) {
        res.destroy();
        return;
      }
      const phases = ['preflight_ready', 'applied', 'transmit_complete'] as const;
      const phase = phases[Math.floor(idx / 2)] ?? 'transmitting';
      sendJson(res, 202, {
        operationId: 'op-retry',
        phase,
        applyCompleted: phase !== 'preflight_ready',
        appliedSteps: [],
      });
    },
    async (baseUrl, requests) => {
      const client = new CloudSidecarClient({ sidecarUrl: baseUrl, sidecarToken: TOKEN });
      const deadline = 1_800_000_000_000;
      const preflight = await client.startPreflight({
        operationId: 'op-retry',
        credentials: CREDS,
        binding: BINDING,
        gridReadTimeoutMs: 180_000,
        grantUntil: deadline,
      });
      assert.deepEqual(preflight, {
        operationId: 'op-retry',
        phase: 'preflight_ready',
        applyCompleted: false,
        appliedSteps: [],
      });
      assert.equal(requests[0]?.body, requests[1]?.body);

      const applied = await client.apply('op-retry', {
        credentials: CREDS,
        binding: BINDING,
        owners: [],
        steps: [],
        transferMode: 'delta',
        stepTimeoutMs: 60_000,
        grantUntil: deadline,
      });
      assert.deepEqual(applied, {
        operationId: 'op-retry',
        phase: 'applied',
        applyCompleted: true,
        appliedSteps: [],
      });
      assert.equal(requests[2]?.body, requests[3]?.body);

      const tx = await client.transmit('op-retry', {
        credentials: CREDS,
        binding: BINDING,
        transferMode: 'delta',
        deadlineAt: deadline,
        settleDeadlineAt: deadline + 60_000,
        grantUntil: deadline + 60_000,
      });
      assert.deepEqual(tx, {
        operationId: 'op-retry',
        phase: 'transmit_complete',
        applyCompleted: true,
        appliedSteps: [],
      });
      assert.equal(requests[4]?.body, requests[5]?.body);
      assert.equal(requests.length, 6);
    },
  );
});

test('404 on operation-scoped endpoints is reported as lost state, not ordinary failure', async () => {
  await withServer(
    (_req, res) => {
      sendJson(res, 404, { code: 'OPERATION_NOT_FOUND', message: 'restarted' });
    },
    async (baseUrl) => {
      const client = new CloudSidecarClient({ sidecarUrl: baseUrl, sidecarToken: TOKEN });
      const deadline = 1_800_000_000_000;
      const calls = [
        () =>
          client.apply('op-lost', {
            credentials: CREDS,
            binding: BINDING,
            owners: [],
            steps: [],
            transferMode: 'full',
            stepTimeoutMs: 60_000,
            grantUntil: deadline,
          }),
        () =>
          client.transmit('op-lost', {
            credentials: CREDS,
            binding: BINDING,
            transferMode: 'full',
            deadlineAt: deadline,
            settleDeadlineAt: deadline + 60_000,
            grantUntil: deadline + 60_000,
          }),
        () => client.getOperation('op-lost'),
        () => client.getProjection('op-lost', 'preflight'),
        () => client.cancel('op-lost'),
      ];
      for (const call of calls) {
        await assert.rejects(call, (err: unknown) => {
          assert.ok(err instanceof CloudSidecarLostStateError);
          assert.equal(err.operationId, 'op-lost');
          assert.equal(err.statusCode, 404);
          assert.equal(err.code, 'OPERATION_NOT_FOUND');
          return true;
        });
      }
    },
  );
});

test('preserves sidecar error code while redacting token and credentials from errors', async () => {
  await withServer(
    (_req, res) => {
      sendJson(res, 409, {
        code: 'CLOUD_STATE_CONFLICT',
        message: `conflict for ${CREDS.username} with ${CREDS.password} and ${TOKEN}`,
        details: {
          password: CREDS.password,
          token: TOKEN,
          note: `bad ${CREDS.password}`,
          activeSendSlots: ['A'],
        },
      });
    },
    async (baseUrl) => {
      const client = new CloudSidecarClient({ sidecarUrl: baseUrl, sidecarToken: TOKEN });
      await assert.rejects(
        () => client.discover(CREDS),
        (err: unknown) => {
          assert.ok(err instanceof CloudSidecarError);
          assert.equal(err.code, 'CLOUD_STATE_CONFLICT');
          assert.equal(err.statusCode, 409);
          assert.equal(err.message.includes(TOKEN), false);
          assert.equal(err.message.includes(CREDS.username), false);
          assert.equal(err.message.includes(CREDS.password), false);
          assert.deepEqual(err.details, {
            password: '[REDACTED]',
            token: '[REDACTED]',
            note: 'bad [REDACTED]',
            activeSendSlots: ['A'],
          });
          return true;
        },
      );
    },
  );
});

test('enforces redirect: error, bounded timeout, and response schema validation', async () => {
  await withServer(
    (req, res) => {
      if (req.url === '/health') {
        res.writeHead(302, { location: 'http://127.0.0.1:9/' });
        res.end();
        return;
      }
      if (req.url === '/internal/v1/discover') {
        // Hold open until the client's AbortSignal.timeout closes the socket.
        return;
      }
      sendJson(res, 200, { operationId: 'op-bad', phase: 'bogus_phase' });
    },
    async (baseUrl) => {
      const client = new CloudSidecarClient({
        sidecarUrl: baseUrl,
        sidecarToken: TOKEN,
        timeoutMs: 50,
      });

      await assert.rejects(
        () => client.health(),
        (err: unknown) =>
          err instanceof CloudSidecarError && err.code === 'SIDECAR_TRANSPORT_ERROR',
      );
      await assert.rejects(
        () => client.discover(CREDS),
        (err: unknown) => err instanceof CloudSidecarError && err.code === 'SIDECAR_TIMEOUT',
      );
      await assert.rejects(
        () => client.getOperation('op-bad'),
        (err: unknown) =>
          err instanceof CloudSidecarError && err.code === 'SIDECAR_INVALID_RESPONSE',
      );
    },
  );
});

test('URL-encodes operationId and rejects settleDeadlineAt before deadlineAt', async () => {
  await withServer(
    (req, res) => {
      sendJson(res, 200, {
        operationId: 'a/b',
        phase: 'cancelled',
        applyCompleted: false,
        appliedSteps: [],
      });
      assert.equal(req.url, '/internal/v1/operations/a%2Fb/cancel');
    },
    async (baseUrl) => {
      const client = new CloudSidecarClient({ sidecarUrl: baseUrl, sidecarToken: TOKEN });
      await client.cancel('a/b');
      await assert.rejects(
        () =>
          client.transmit('op-1', {
            credentials: CREDS,
            binding: BINDING,
            transferMode: 'delta',
            deadlineAt: 1_800_000_010_000,
            settleDeadlineAt: 1_800_000_000_000,
            grantUntil: 1_800_000_010_000,
          }),
        (err: unknown) =>
          err instanceof CloudSidecarError && err.code === 'SIDECAR_INVALID_REQUEST',
      );
      await assert.rejects(
        () =>
          client.transmit('op-1', {
            credentials: CREDS,
            binding: BINDING,
            transferMode: 'delta',
            deadlineAt: 1_800_000_000_000,
            settleDeadlineAt: 1_800_000_010_000,
            grantUntil: 1_800_000_005_000,
          }),
        (err: unknown) =>
          err instanceof CloudSidecarError && err.code === 'SIDECAR_INVALID_REQUEST',
      );
    },
  );
});

test('V-6: rejects mismatched operationId and mismatched projection phase', async () => {
  await withServer(
    (req, res) => {
      if (req.method === 'GET' && req.url === '/internal/v1/operations/current') {
        sendJson(res, 200, {
          operationId: 'other',
          phase: 'applied',
          progress: { completed: 0, total: 0 },
          appliedSteps: [],
          dataCommSessionId: null,
          sendReceiptId: null,
          sessionLog: null,
          sendTriggered: false,
          activeSendSlots: [],
          applyCompleted: true,
          terminalStatus: null,
          grantUntil: 1_800_000_060_000,
          error: null,
        });
        return;
      }
      if (req.method === 'GET' && req.url?.includes('/projection?phase=applied')) {
        sendJson(res, 200, {
          operationId: 'current',
          phase: 'preflight',
          fetchedAt: new Date().toISOString(),
          projection: makeLivePortal(),
        });
        return;
      }
      if (req.method === 'POST' && req.url === '/internal/v1/operations') {
        sendJson(res, 202, {
          operationId: 'wrong-id',
          phase: 'preflight',
          applyCompleted: false,
          appliedSteps: [],
        });
        return;
      }
      if (req.method === 'POST' && req.url?.endsWith('/cancel')) {
        sendJson(res, 200, {
          operationId: 'wrong-id',
          phase: 'cancelled',
          applyCompleted: false,
          appliedSteps: [],
        });
        return;
      }
      sendJson(res, 404, { code: 'OPERATION_NOT_FOUND', message: 'Not found' });
    },
    async (baseUrl) => {
      const client = new CloudSidecarClient({ sidecarUrl: baseUrl, sidecarToken: TOKEN });
      await assert.rejects(
        () => client.getOperation('current'),
        (err: unknown) =>
          err instanceof CloudSidecarError && err.code === 'SIDECAR_INVALID_RESPONSE',
      );
      await assert.rejects(
        () => client.getProjection('current', 'applied'),
        (err: unknown) =>
          err instanceof CloudSidecarError && err.code === 'SIDECAR_INVALID_RESPONSE',
      );
      await assert.rejects(
        () =>
          client.startPreflight({
            operationId: 'current',
            credentials: CREDS,
            binding: BINDING,
            gridReadTimeoutMs: 180_000,
            grantUntil: 1_800_000_010_000,
          }),
        (err: unknown) =>
          err instanceof CloudSidecarError && err.code === 'SIDECAR_INVALID_RESPONSE',
      );
      await assert.rejects(
        () => client.cancel('current'),
        (err: unknown) =>
          err instanceof CloudSidecarError && err.code === 'SIDECAR_INVALID_RESPONSE',
      );
    },
  );
});

test('Y-2: projection schema validates PortalCard { device, notes: string | null } and rejects bare strings or extra keys', async () => {
  const basePortal = makeLivePortal();
  const validCards = [
    { device: '00508', notes: 'Gate fob' },
    { device: '00505', notes: null },
  ];
  let mode: 'valid' | 'bare-string' | 'extra-key' = 'valid';
  await withServer(
    (_req, res) => {
      const projection = structuredClone(basePortal);
      const res0 = makePortalResident({ id: 'res-101', directoryCode: '101', name: 'ALICE' });
      const residents: unknown[] =
        mode === 'valid'
          ? [{ ...res0, cards: validCards }]
          : mode === 'bare-string'
            ? [{ ...res0, cards: ['00508'] }]
            : [{ ...res0, cards: [{ device: '00508', notes: 'ok', extra: true }] }];
      sendJson(res, 200, {
        operationId: 'op-y2',
        phase: 'preflight',
        fetchedAt: new Date().toISOString(),
        projection: { ...projection, residents },
      });
    },
    async (baseUrl) => {
      const client = new CloudSidecarClient({ sidecarUrl: baseUrl, sidecarToken: TOKEN });
      const res = await client.getProjection('op-y2', 'preflight');
      assert.deepEqual(res.projection.residents[0]?.cards, validCards);

      mode = 'bare-string';
      await assert.rejects(
        () => client.getProjection('op-y2', 'preflight'),
        (err: unknown) =>
          err instanceof CloudSidecarError && err.code === 'SIDECAR_INVALID_RESPONSE',
      );

      mode = 'extra-key';
      await assert.rejects(
        () => client.getProjection('op-y2', 'preflight'),
        (err: unknown) =>
          err instanceof CloudSidecarError && err.code === 'SIDECAR_INVALID_RESPONSE',
      );
    },
  );
});

test('BB-1/AA-1/Z-1: startCardNotes, getCardNotes, and renewLease enforce grantUntil contract and reject invalid requests', async () => {
  let replyOp = 'op-cn';
  let replyPhase: 'preflight_ready' | 'applied' = 'preflight_ready';
  let getStatus: 'running' | 'done' | 'failed' = 'running';
  let omitGrantUntil = false;
  const grantUntil = Date.now() + 90_000;
  await withServer(
    (req, res) => {
      if (req.url === '/internal/v1/operations/op-cn/lease') {
        assert.equal(req.method, 'POST');
        const parsed = JSON.parse(req.body) as Record<string, unknown>;
        assert.equal(parsed.grantUntil, grantUntil);
        sendJson(res, 200, {
          operationId: replyOp,
          phase: replyPhase,
          applyCompleted: replyPhase === 'applied',
          appliedSteps: [],
          grantUntil,
        });
        return;
      }
      assert.equal(req.url, '/internal/v1/operations/op-cn/card-notes');
      if (req.method === 'POST') {
        const parsed = JSON.parse(req.body) as Record<string, unknown>;
        assert.equal(Array.isArray(parsed.owners) && parsed.owners.length, 1);
        assert.equal(parsed.ownerTimeoutMs, 30_000);
        assert.equal(parsed.grantUntil, grantUntil);
        assert.equal('deadlineAt' in parsed, false);
        sendJson(res, 202, {
          operationId: replyOp,
          phase: replyPhase,
          applyCompleted: replyPhase === 'applied',
          appliedSteps: [],
        });
        return;
      }
      assert.equal(req.method, 'GET');
      const grantField = omitGrantUntil
        ? {}
        : { grantUntil: getStatus === 'failed' ? null : grantUntil };
      if (getStatus === 'running') {
        sendJson(res, 200, {
          operationId: replyOp,
          phase: replyPhase,
          applyCompleted: replyPhase === 'applied',
          appliedSteps: [],
          status: 'running',
          completed: 0,
          total: 1,
          ...grantField,
        });
        return;
      }
      if (getStatus === 'done') {
        sendJson(res, 200, {
          operationId: replyOp,
          phase: replyPhase,
          applyCompleted: replyPhase === 'applied',
          appliedSteps: [],
          status: 'done',
          completed: 1,
          total: 1,
          ...grantField,
          owners: [
            {
              tab: 'resident',
              directoryCode: '101',
              cards: [{ device: '00508', notes: 'Primary fob' }],
            },
          ],
        });
        return;
      }
      sendJson(res, 200, {
        operationId: replyOp,
        phase: replyPhase,
        applyCompleted: replyPhase === 'applied',
        appliedSteps: [],
        status: 'failed',
        completed: 0,
        total: 1,
        ...grantField,
        error: { code: 'CLOUD_INCOMPLETE_READ', message: 'Grid failed' },
      });
    },
    async (baseUrl) => {
      const client = new CloudSidecarClient({ sidecarUrl: baseUrl, sidecarToken: TOKEN });
      const ownerTimeoutMs = 30_000;
      await assert.rejects(
        () =>
          client.startPreflight({
            operationId: 'op-cn',
            credentials: CREDS,
            binding: BINDING,
            gridReadTimeoutMs: 0,
            grantUntil,
          }),
        (err: unknown) =>
          err instanceof CloudSidecarError && err.code === 'SIDECAR_INVALID_REQUEST',
      );
      await assert.rejects(
        () => client.startCardNotes('op-cn', 'preflight_ready', [], ownerTimeoutMs, grantUntil),
        (err: unknown) =>
          err instanceof CloudSidecarError && err.code === 'SIDECAR_INVALID_REQUEST',
      );
      await assert.rejects(
        () =>
          client.startCardNotes(
            'op-cn',
            'preflight_ready',
            [{ tab: 'resident', directoryCode: '101' }],
            0,
            grantUntil,
          ),
        (err: unknown) =>
          err instanceof CloudSidecarError && err.code === 'SIDECAR_INVALID_REQUEST',
      );
      await assert.rejects(
        () =>
          client.apply('op-cn', {
            credentials: CREDS,
            binding: BINDING,
            owners: [],
            steps: [],
            transferMode: 'delta',
            stepTimeoutMs: 0,
            grantUntil,
          }),
        (err: unknown) =>
          err instanceof CloudSidecarError && err.code === 'SIDECAR_INVALID_REQUEST',
      );
      await assert.rejects(
        () =>
          client.startCardNotes(
            'op-cn',
            'preflight_ready',
            [
              { tab: 'resident', directoryCode: '101' },
              { tab: 'resident', directoryCode: '101' },
            ],
            ownerTimeoutMs,
            grantUntil,
          ),
        (err: unknown) =>
          err instanceof CloudSidecarError && err.code === 'SIDECAR_INVALID_REQUEST',
      );
      const started = await client.startCardNotes(
        'op-cn',
        'preflight_ready',
        [{ tab: 'resident', directoryCode: '101' }],
        ownerTimeoutMs,
        grantUntil,
      );
      assert.equal(started.phase, 'preflight_ready');

      const renewed = await client.renewLease('op-cn', grantUntil);
      assert.deepEqual(renewed, {
        operationId: 'op-cn',
        phase: 'preflight_ready',
        applyCompleted: false,
        appliedSteps: [],
        grantUntil,
      });

      const running = await client.getCardNotes('op-cn', 'preflight_ready');
      assert.equal(running.status, 'running');
      assert.equal(running.grantUntil, grantUntil);
      assert.equal(running.owners, undefined);

      getStatus = 'done';
      const done = await client.getCardNotes('op-cn', 'preflight_ready');
      assert.equal(done.grantUntil, grantUntil);
      assert.deepEqual(done.owners?.[0]?.cards, [{ device: '00508', notes: 'Primary fob' }]);

      getStatus = 'failed';
      const failed = await client.getCardNotes('op-cn', 'preflight_ready');
      assert.equal(failed.status, 'failed');
      assert.equal(failed.grantUntil, null);
      assert.equal(failed.error?.code, 'CLOUD_INCOMPLETE_READ');

      omitGrantUntil = true;
      await assert.rejects(
        () => client.getCardNotes('op-cn', 'preflight_ready'),
        (err: unknown) =>
          err instanceof CloudSidecarError && err.code === 'SIDECAR_INVALID_RESPONSE',
      );
      omitGrantUntil = false;

      replyPhase = 'applied';
      await assert.rejects(
        () => client.getCardNotes('op-cn', 'preflight_ready'),
        (err: unknown) =>
          err instanceof CloudSidecarError && err.code === 'SIDECAR_INVALID_RESPONSE',
      );

      replyPhase = 'preflight_ready';
      replyOp = 'other-op';
      await assert.rejects(
        () =>
          client.startCardNotes(
            'op-cn',
            'preflight_ready',
            [{ tab: 'resident', directoryCode: '101' }],
            ownerTimeoutMs,
            grantUntil,
          ),
        (err: unknown) =>
          err instanceof CloudSidecarError && err.code === 'SIDECAR_INVALID_RESPONSE',
      );
    },
  );
});

test('Z-4: projection schema normalizes numeric and padded elevatorRefno to string', async () => {
  const basePortal = makeLivePortal();
  await withServer(
    (_req, res) => {
      const projection = {
        ...structuredClone(basePortal),
        residents: [
          {
            ...makePortalResident({ id: 'r1', directoryCode: '101', name: 'ALICE' }),
            elevatorRefno: 1,
          },
        ],
        vendors: [
          {
            ...makePortalResident({ id: 'v1', directoryCode: '900', name: 'PLUMBER' }),
            elevatorRefno: ' 2 ',
          },
        ],
      };
      sendJson(res, 200, {
        operationId: 'op-z4',
        phase: 'preflight',
        fetchedAt: new Date().toISOString(),
        projection,
      });
    },
    async (baseUrl) => {
      const client = new CloudSidecarClient({ sidecarUrl: baseUrl, sidecarToken: TOKEN });
      const res = await client.getProjection('op-z4', 'preflight');
      assert.strictEqual(res.projection.residents[0]?.elevatorRefno, '1');
      assert.strictEqual(res.projection.vendors[0]?.elevatorRefno, '2');
    },
  );
});

const KNOWN_SIDECAR_ROUTES = new Set([
  'GET /health',
  'POST /internal/v1/discover',
  'POST /internal/v1/operations',
  'POST /internal/v1/operations/:id/lease',
  'POST /internal/v1/operations/:id/apply',
  'POST /internal/v1/operations/:id/transmit',
  'GET /internal/v1/operations/:id',
  'GET /internal/v1/operations/:id/projection?phase=preflight',
  'GET /internal/v1/operations/:id/projection?phase=applied',
  'POST /internal/v1/operations/:id/card-notes',
  'GET /internal/v1/operations/:id/card-notes',
  'POST /internal/v1/operations/:id/cancel',
]);

const KNOWN_SIDECAR_ERROR_CODES = new Set([
  'AUTH_FAILED',
  'BAD_REQUEST',
  'BINDING_MISMATCH',
  'CANNOT_CANCEL_AFTER_TRANSMIT',
  'CLOUD_INCOMPLETE_READ',
  'CLOUD_PARTIAL_APPLY',
  'CLOUD_STATE_CONFLICT',
  'CLOUD_TRANSPORT_ERROR',
  'CLOUD_VALIDATION_ERROR',
  'INTERNAL_ERROR',
  'INVALID_PHASE',
  'NOT_FOUND',
  'OPERATION_NOT_FOUND',
  'OPERATION_PAYLOAD_MISMATCH',
  'PROJECTION_NOT_READY',
  'SESSION_EXPIRED',
  'SIDECAR_BUSY',
  'TIMEOUT',
  'UNAUTHORIZED',
  'VALIDATION_ERROR',
]);

function assertRequestMatchesContract(
  actualBody: string,
  recorded: Record<string, unknown> | null,
  entryName: string,
  options?: { expectsCredentials?: boolean },
): void {
  if (recorded === null) {
    assert.equal(actualBody, '', `${entryName}: expected empty request body`);
    return;
  }
  const actual = JSON.parse(actualBody) as Record<string, unknown>;
  if (options?.expectsCredentials) {
    assert.equal(
      typeof actual.credentials,
      'object',
      `${entryName}: client request must include credentials`,
    );
    assert.ok(actual.credentials !== null, `${entryName}: credentials must be non-null`);
    delete actual.credentials;
  }
  assert.deepEqual(
    Object.keys(actual).sort(),
    Object.keys(recorded).sort(),
    `${entryName}: request keys differ from http-contract.json`,
  );
  for (const key of Object.keys(recorded)) {
    assertNestedShapeMatches(actual[key], recorded[key], `${entryName}.${key}`, key);
  }
}

function opIdFromPath(urlPath: string): string {
  const match = /^\/internal\/v1\/operations\/([^/?]+)/.exec(urlPath);
  return match?.[1] ? decodeURIComponent(match[1]) : '';
}

function expectedErrorCode(entry: HttpContractEntry): string {
  const body = entry.responseBody as Record<string, unknown>;
  assert.equal(typeof body.code, 'string', `${entry.name}: error entry must have string code`);
  return body.code as string;
}

test('http-contract.json: replays every recorded response, matches request shapes, and covers every route and error code', async () => {
  const contract = loadHttpContract();
  assert.ok(contract.length >= 50, `Expected full contract recording, got ${contract.length}`);

  // 1. Bidirectional route and error-code coverage.
  const recordedRoutes = new Set(contract.map((e) => normalizeContractRoute(e.method, e.path)));
  for (const route of KNOWN_SIDECAR_ROUTES) {
    assert.equal(recordedRoutes.has(route), true, `Missing route in http-contract.json: ${route}`);
  }
  for (const route of recordedRoutes) {
    if (route === 'GET /internal/v1/does-not-exist') continue;
    assert.equal(
      KNOWN_SIDECAR_ROUTES.has(route),
      true,
      `Unexpected route in http-contract.json: ${route}`,
    );
  }

  const recordedErrorCodes = new Set<string>();
  for (const entry of contract) {
    const body = entry.responseBody as Record<string, unknown> | null;
    if (body && typeof body.code === 'string') recordedErrorCodes.add(body.code);
    if (
      body &&
      typeof body.error === 'object' &&
      body.error !== null &&
      typeof (body.error as Record<string, unknown>).code === 'string'
    ) {
      recordedErrorCodes.add((body.error as Record<string, unknown>).code as string);
    }
  }
  assert.deepEqual(
    [...recordedErrorCodes].sort(),
    [...KNOWN_SIDECAR_ERROR_CODES].sort(),
    'http-contract.json error codes must match KNOWN_SIDECAR_ERROR_CODES both ways',
  );

  // 2. Replay every recorded entry through the real CloudSidecarClient method over local HTTP.
  let activeEntry: HttpContractEntry | undefined;
  let lastRequestMethod = '';
  let lastRequestUrl = '';
  let lastRequestBody = '';
  const getLastRequest = () => ({
    method: lastRequestMethod,
    url: lastRequestUrl,
    body: lastRequestBody,
  });
  const skipRequestCheck = new Set(['discover-validation-400', 'bad-request-400']);
  const handle = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    lastRequestMethod = req.method ?? '';
    lastRequestUrl = req.url ?? '';
    lastRequestBody = Buffer.concat(chunks).toString('utf8');
    if (!activeEntry) {
      res.writeHead(500);
      res.end();
      return;
    }
    res.writeHead(activeEntry.status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(activeEntry.responseBody));
  };
  const server = http.createServer((req, res) => {
    void handle(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Expected TCP address');
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const client = new CloudSidecarClient({ sidecarUrl: baseUrl, sidecarToken: TOKEN });

  const now = 1_798_588_800_000;
  let replayedCount = 0;
  let fixtureOnlyCount = 0;
  try {
    for (const entry of contract) {
      activeEntry = entry;
      lastRequestMethod = '';
      lastRequestUrl = '';
      lastRequestBody = '';
      const route = normalizeContractRoute(entry.method, entry.path);
      const opId = opIdFromPath(entry.path);
      const callClient = async (): Promise<unknown> => {
        switch (route) {
          case 'GET /health':
            return client.health();
          case 'POST /internal/v1/discover':
            return client.discover(CREDS);
          case 'POST /internal/v1/operations': {
            const reqOpId =
              typeof entry.requestBody?.operationId === 'string'
                ? entry.requestBody.operationId
                : 'op-main';
            return client.startPreflight({
              operationId: reqOpId,
              credentials: CREDS,
              binding: BINDING,
              gridReadTimeoutMs: 180_000,
              grantUntil: now + 370_000,
            });
          }
          case 'POST /internal/v1/operations/:id/lease':
            return client.renewLease(opId, now + 430_000);
          case 'POST /internal/v1/operations/:id/apply': {
            const owners = Array.isArray(entry.requestBody?.owners)
              ? (entry.requestBody.owners as Parameters<CloudSidecarClient['apply']>[1]['owners'])
              : [];
            const steps = Array.isArray(entry.requestBody?.steps)
              ? (entry.requestBody.steps as CloudStep[])
              : [];
            return client.apply(opId, {
              credentials: CREDS,
              binding: BINDING,
              owners,
              steps,
              transferMode: 'delta',
              stepTimeoutMs: 60_000,
              grantUntil: now + 430_000,
            });
          }
          case 'POST /internal/v1/operations/:id/transmit':
            return client.transmit(opId, {
              credentials: CREDS,
              binding: BINDING,
              transferMode: 'delta',
              deadlineAt: now + 60_000,
              settleDeadlineAt: now + 300_000,
              grantUntil: now + 370_000,
            });
          case 'GET /internal/v1/operations/:id':
            return client.getOperation(opId);
          case 'GET /internal/v1/operations/:id/projection?phase=preflight':
            return client.getProjection(opId, 'preflight');
          case 'GET /internal/v1/operations/:id/projection?phase=applied':
            return client.getProjection(opId, 'applied');
          case 'POST /internal/v1/operations/:id/card-notes': {
            const owners: Array<{ tab: 'resident' | 'vendor'; directoryCode: string }> =
              Array.isArray(entry.requestBody?.owners)
                ? (entry.requestBody.owners as Array<{
                    tab: 'resident' | 'vendor';
                    directoryCode: string;
                  }>)
                : [{ tab: 'resident', directoryCode: '101' }];
            return client.startCardNotes(opId, 'preflight_ready', owners, 30_000, now + 430_000);
          }
          case 'GET /internal/v1/operations/:id/card-notes':
            return client.getCardNotes(opId, 'preflight_ready');
          case 'POST /internal/v1/operations/:id/cancel':
            return client.cancel(opId);
          case 'GET /internal/v1/does-not-exist':
            return entry.responseBody;
          default:
            throw new Error(`Unhandled route in contract replay: ${route}`);
        }
      };

      if (route === 'GET /internal/v1/does-not-exist') {
        assert.equal(entry.status, 404);
        assert.equal(expectedErrorCode(entry), 'NOT_FOUND');
        fixtureOnlyCount += 1;
        continue;
      }
      replayedCount += 1;

      if (entry.status >= 400) {
        const expectedCode = expectedErrorCode(entry);
        await assert.rejects(callClient, (err: unknown) => {
          if (entry.status === 404 && opId !== '') {
            return err instanceof CloudSidecarLostStateError && err.code === expectedCode;
          }
          return (
            err instanceof CloudSidecarError &&
            err.code === expectedCode &&
            err.statusCode === entry.status
          );
        });
      } else {
        const result = await callClient();
        const rec = entry.responseBody as Record<string, unknown>;
        if (typeof rec.phase === 'string') {
          assert.equal((result as Record<string, unknown>).phase, rec.phase, entry.name);
        }
        if (typeof rec.grantUntil === 'number' || rec.grantUntil === null) {
          assert.equal((result as Record<string, unknown>).grantUntil, rec.grantUntil, entry.name);
        }
        if (typeof rec.status === 'string') {
          assert.equal((result as Record<string, unknown>).status, rec.status, entry.name);
        }
        if (rec.error && typeof rec.error === 'object') {
          assert.equal(
            ((result as Record<string, unknown>).error as Record<string, unknown>).code,
            (rec.error as Record<string, unknown>).code,
            entry.name,
          );
        }
      }

      const actualReq = getLastRequest();
      assert.equal(actualReq.method, entry.method, `${entry.name}: client sent wrong HTTP method`);
      assert.equal(actualReq.url, entry.path, `${entry.name}: client sent wrong HTTP path/query`);

      if (!skipRequestCheck.has(entry.name)) {
        const expectsCredentials =
          route === 'POST /internal/v1/discover' ||
          route === 'POST /internal/v1/operations' ||
          route === 'POST /internal/v1/operations/:id/apply' ||
          route === 'POST /internal/v1/operations/:id/transmit';
        assertRequestMatchesContract(actualReq.body, entry.requestBody, entry.name, {
          expectsCredentials,
        });
      }
    }
    assert.equal(replayedCount, contract.length - 1, 'expected 54 client replays');
    assert.equal(fixtureOnlyCount, 1, 'expected 1 fixture-only NOT_FOUND assertion');
  } finally {
    server.close();
  }
});

test('DD-8: contract matcher rejects wrong-route errors, unknown card-notes phases, and invalid elements in empty-example arrays', () => {
  // Wrong-route error code (Astra R10-4).
  assert.throws(
    () =>
      assertMatchesContractResponse('POST', '/internal/v1/operations/op-1/apply', 409, {
        code: 'CANNOT_CANCEL_AFTER_TRANSMIT',
        message: 'wrong route',
      }),
    /No http-contract\.json error entry/,
  );

  // Unknown card-notes phase (Astra R10-4) across all three statuses.
  for (const status of ['running', 'done', 'failed'] as const) {
    assert.throws(
      () =>
        assertMatchesContractResponse('GET', '/internal/v1/operations/op-1/card-notes', 200, {
          operationId: 'op-1',
          phase: 'nonexistent',
          applyCompleted: false,
          appliedSteps: [],
          status,
          completed: 0,
          total: 1,
          grantUntil: null,
          ...(status === 'done' ? { owners: [] } : {}),
          ...(status === 'failed'
            ? { error: { code: 'CLOUD_INCOMPLETE_READ', message: 'err' } }
            : {}),
        }),
      /unknown phase "nonexistent"/,
    );
  }

  // Empty exemplar arrays still validate non-empty actual elements.
  assert.throws(
    () => assertNestedShapeMatches([123], [], 'op.activeSendSlots', 'activeSendSlots'),
    /invalid element/,
  );
  assert.throws(
    () => assertNestedShapeMatches([{ bad: true }], [], 'op.appliedSteps', 'appliedSteps'),
    /invalid element/,
  );
  assert.throws(
    () =>
      assertMatchesContractResponse('GET', '/internal/v1/operations/op-main', 200, {
        operationId: 'op-main',
        phase: 'applying',
        progress: { completed: 0, total: 1 },
        activeSendSlots: [123],
        appliedSteps: [],
        sendTriggered: false,
        dataCommSessionId: null,
        sendReceiptId: null,
        sessionLog: null,
        applyCompleted: false,
        error: null,
        terminalStatus: null,
        grantUntil: 1_900_000_000_000,
      }),
    /invalid element/,
  );
  assert.throws(
    () =>
      assertMatchesContractResponse('POST', '/internal/v1/operations/op-cancel/cancel', 200, {
        operationId: 'op-cancel',
        phase: 'cancelled',
        applyCompleted: false,
        appliedSteps: [{ bad: true }],
      }),
    /invalid element/,
  );
  assert.throws(() =>
    assertMatchesContractResponse(
      'GET',
      '/internal/v1/operations/op-main/projection?phase=preflight',
      200,
      {
        operationId: 'op-main',
        phase: 'preflight',
        fetchedAt: new Date().toISOString(),
        projection: {
          ...makeLivePortal(),
          residents: [{ bad: true }],
        },
      },
    ),
  );

  // Unknown phase on 202 accepted and 200 lease responses.
  assert.throws(() =>
    assertMatchesContractResponse('POST', '/internal/v1/operations/op-1/apply', 202, {
      operationId: 'op-1',
      phase: 'nonexistent',
      applyCompleted: false,
      appliedSteps: [],
    }),
  );
  assert.throws(() =>
    assertMatchesContractResponse('POST', '/internal/v1/operations/op-1/lease', 200, {
      operationId: 'op-1',
      phase: 'nonexistent',
      applyCompleted: false,
      appliedSteps: [],
      grantUntil: 1_900_000_000_000,
    }),
  );

  // Cross-route error reuse must be rejected (EE-6 / Astra R3-6).
  assert.throws(
    () =>
      assertMatchesContractResponse('GET', '/health', 404, {
        code: 'OPERATION_NOT_FOUND',
        message: 'wrong route',
      }),
    /No http-contract\.json error entry/,
  );
  assert.throws(
    () =>
      assertMatchesContractResponse('GET', '/internal/v1/operations/example', 422, {
        code: 'CLOUD_VALIDATION_ERROR',
        message: 'example',
      }),
    /No http-contract\.json error entry/,
  );
  assert.throws(
    () =>
      assertMatchesContractResponse('GET', '/internal/v1/operations/example', 409, {
        code: 'INVALID_PHASE',
        message: 'example',
      }),
    /No http-contract\.json error entry/,
  );
  assert.throws(
    () =>
      assertMatchesContractResponse('POST', '/internal/v1/operations/op-1/apply', 422, {
        code: 'CLOUD_VALIDATION_ERROR',
        message: 'example',
      }),
    /No http-contract\.json error entry/,
  );
  // FF-6: errors come directly from http-contract.json routeErrors table.
  assert.throws(
    () =>
      assertMatchesContractResponse('POST', '/internal/v1/operations/op-1/lease', 503, {
        code: 'SIDECAR_BUSY',
        message: 'example',
      }),
    /No http-contract\.json error entry/,
  );
  assert.doesNotThrow(() =>
    assertMatchesContractResponse('POST', '/internal/v1/operations/op-1/apply', 409, {
      code: 'OPERATION_PAYLOAD_MISMATCH',
      message: 'example',
    }),
  );
});

test('KK-4: caller abort propagates signal.reason with DB-error mark intact (fetch and body read)', async () => {
  const fetchDbErr = markDbError(new Error('db dropped during fetch'));
  await withServer(
    (_req, res) => {
      // Hold open so caller abort fires during fetch.
      res.writeHead(200, { 'content-type': 'application/json' });
    },
    async (baseUrl) => {
      const client = createCloudSidecarClient({
        sidecarUrl: baseUrl,
        sidecarToken: TOKEN,
        timeoutMs: 5_000,
      });
      const ac = new AbortController();
      setTimeout(() => ac.abort(fetchDbErr), 20);
      await assert.rejects(
        () => client.getCardNotes('op-1', 'preflight_ready', { signal: ac.signal }),
        (err: unknown) => err === fetchDbErr && isDbError(err),
      );
    },
  );

  const bodyDbErr = markDbError(new Error('db dropped during body read'));
  await withServer(
    (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"partial":');
      // Never end response so caller abort fires while reading response.text().
    },
    async (baseUrl) => {
      const client = createCloudSidecarClient({
        sidecarUrl: baseUrl,
        sidecarToken: TOKEN,
        timeoutMs: 5_000,
      });
      const ac = new AbortController();
      setTimeout(() => ac.abort(bodyDbErr), 20);
      await assert.rejects(
        () => client.getCardNotes('op-1', 'preflight_ready', { signal: ac.signal }),
        (err: unknown) => err === bodyDbErr && isDbError(err),
      );
    },
  );
});

test('LL-7: caller abort reason named TimeoutError is preserved unchanged on fetch and body read', async () => {
  const fetchTimeoutErr = markDbError(new Error('db timeout during fetch'));
  fetchTimeoutErr.name = 'TimeoutError';
  await withServer(
    (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
    },
    async (baseUrl) => {
      const client = createCloudSidecarClient({
        sidecarUrl: baseUrl,
        sidecarToken: TOKEN,
        timeoutMs: 5_000,
      });
      const ac = new AbortController();
      setTimeout(() => ac.abort(fetchTimeoutErr), 20);
      await assert.rejects(
        () => client.getCardNotes('op-1', 'preflight_ready', { signal: ac.signal }),
        (err: unknown) => err === fetchTimeoutErr && isDbError(err),
      );
    },
  );

  const bodyTimeoutErr = markDbError(new Error('db timeout during body read'));
  bodyTimeoutErr.name = 'TimeoutError';
  await withServer(
    (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"partial":');
    },
    async (baseUrl) => {
      const client = createCloudSidecarClient({
        sidecarUrl: baseUrl,
        sidecarToken: TOKEN,
        timeoutMs: 5_000,
      });
      const ac = new AbortController();
      setTimeout(() => ac.abort(bodyTimeoutErr), 20);
      await assert.rejects(
        () => client.getCardNotes('op-1', 'preflight_ready', { signal: ac.signal }),
        (err: unknown) => err === bodyTimeoutErr && isDbError(err),
      );
    },
  );
});
