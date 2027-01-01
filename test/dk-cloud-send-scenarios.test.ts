/**
 * Exhaustive scenario tests covering all 10 DK Cloud send lifecycle groups against
 * `doorking_test` and a fake local HTTP sidecar using honest shared fixtures
 * (`test/helpers/cloud-fixtures.ts`).
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { listHistory } from '../src/audit.ts';
import { planCloudSteps } from '../src/cloud-codec.ts';
import {
  beginApplying,
  createPreflightOperation,
  getActiveGateOperation,
  getCloudOperation,
  getCloudPendingSendState,
  listCloudSnapshots,
  markPartialApply,
  markPreflightConflict,
  markTransmitPending,
  markTransmitting,
  recordAppliedSteps,
} from '../src/cloud-operations.ts';
import { createCloudSidecarClient } from '../src/cloud-sidecar-client.ts';
import {
  PORTAL_LABELS,
  projectBoardToCloudState,
  type PortalVocabulary,
} from '../src/cloud-state.ts';
import type {
  AppliedStepRecord,
  CloudStep,
  PortalContent,
  SidecarOperationState,
} from '../src/cloud-wire.ts';
import {
  assertMatchesContractResponse,
  makeSidecarAcceptedResponse,
  makeSidecarCancelResponse,
  makeSidecarCardNotesResponse,
  makeSidecarErrorResponse,
  makeSidecarHealthResponse,
  makeSidecarLeaseResponse,
  makeSidecarOperationState,
  makeSidecarProjectionResponse,
  withSidecarTerminalState,
} from './helpers/sidecar-contract.ts';
import { loadConfig, type CloudWebConfig } from '../src/config.ts';
import { encrypt, one, run, type Store } from '../src/db.ts';
import { series30Adapter } from '../src/families/index.ts';
import {
  acceptSentPull,
  applyPull,
  cacheStatus,
  prepareSend,
  readBaseFiles,
  readCacheFiles,
  saveCacheFiles,
} from '../src/gate-cache.ts';
import { getGate } from '../src/gate-list.ts';
import { buildSessionRequest, capabilitiesFor } from '../src/gate-pull.ts';
import { decodeWorking } from '../src/gate-state.ts';
import { markRerollsSynced } from '../src/portal.ts';
import { setPrefs } from '../src/prefs.ts';
import {
  DkCloudOperationError,
  DkCloudOverlayTransport,
  createDkCloudOverlayTransport,
  recoverCloudOperation,
  settleCloudVerification,
  type GateTransport,
  type SettleCloudVerificationInput,
} from '../src/transports/index.ts';
import type { AreaCodeMode, BoardFiles } from '../src/types.ts';
import { createCameraRunner } from '../index.ts';
import type { Gate, GateSseEvent } from '../web/context.ts';
import { createJobs } from '../web/jobs.ts';
import { createLockManager } from '../web/jobs/lock-manager.ts';
import { createModules } from '../web/modules.ts';
import { connectionsRoutes } from '../web/routes/connections.ts';
import type { Route } from '../web/routing.ts';
import { must } from './helpers/assert.ts';
import {
  SYNTH_BINDING,
  SYNTH_CAPTURED_APB_LABELS,
  SYNTH_CAPTURED_VOCAB,
  SYNTH_CREDS,
  applyBoardSettings,
  buffersToFiles,
  makeEmptyBuffers,
  makeLivePortal,
  makePortalResident,
  makePortalVendor,
  writeRawSettingBytes,
  writeResidentEntry,
  type LivePortalOptions,
} from './helpers/cloud-fixtures.ts';
import { waitForAppIdle, withStore } from './helpers/gate-cache-harness.ts';
import { holdQueryMatching } from './helpers/hold-query.ts';

const CAPTURED_VOCAB: PortalVocabulary = {
  areaCodes: PORTAL_LABELS.areaCodes,
  apbMode: SYNTH_CAPTURED_APB_LABELS.apbMode,
  apbCounterEvery: SYNTH_CAPTURED_APB_LABELS.apbCounterEvery,
  memory: SYNTH_CAPTURED_VOCAB.memory,
  blankSecurityLevel: SYNTH_CAPTURED_VOCAB.blankSecurityLevel,
};

const TEST_TOKEN = 'b'.repeat(64);
const GATE_PHONE = SYNTH_BINDING.wirePhone;
const ENTRY_ID = SYNTH_BINDING.entrySystemId;
const ACCOUNT_KEY = `dks:${SYNTH_CREDS.username}`;
const CLOUD_CAPS = capabilitiesFor(
  { connType: 'dks_cellular', systemFamily: 'series30', dkCloudEnabled: true },
  { enable1812Writes: false },
);

const decodeS30 = (files: BoardFiles, mode: AreaCodeMode | null) =>
  series30Adapter.directory.decodeWorking(files, mode);

const settleS30 = (
  input: Omit<SettleCloudVerificationInput, 'decodeWorking' | 'onVerified' | 'onHold'>,
) =>
  settleCloudVerification({
    ...input,
    decodeWorking: decodeS30,
    onVerified: async (tx, resolvedMode, frozenWorkingFiles, frozenWorkingMode) => {
      const accepted = await acceptSentPull(
        tx,
        input.operation.phone,
        input.pulledFiles,
        resolvedMode,
        frozenWorkingFiles,
        frozenWorkingMode,
      );
      await markRerollsSynced(tx, input.operation.phone, input.operation.preparedAt);
      return accepted;
    },
    onHold: async (tx, resolvedMode) => {
      await applyPull(
        tx,
        input.operation.phone,
        input.pulledFiles,
        resolvedMode,
        undefined,
        undefined,
        { hold: true },
      );
    },
  });

/** Real round-trip-valid Series 30 board buffers containing resident 101 and raw vendor 900 (flag byte `0x01`). */
function makeSynthBuffers(settings?: Readonly<Record<string, string>>) {
  let bufs = makeEmptyBuffers(255);
  writeRawSettingBytes(bufs, 0, [1, 2, 3, 4]);
  const baseSettings: Record<string, string> = {};
  for (let lvl = 2; lvl <= 30; lvl++) {
    for (const tz of [1, 2, 3, 4] as const) {
      baseSettings[`sec${lvl}tz${tz}Relays`] = '0'.repeat(19);
      baseSettings[`sec${lvl}tz${tz}Floors`] = '';
    }
  }
  bufs = applyBoardSettings(bufs, { ...baseSettings, ...settings });
  writeResidentEntry(bufs, 0, { code: '101', name: 'ALICE', phone: '5550100', cards: [508] });
  writeResidentEntry(bufs, 1, { code: '900', name: 'PLUMBER', vendor: true });
  return bufs;
}

function synthFiles(settings?: Readonly<Record<string, string>>) {
  const f = buffersToFiles(makeSynthBuffers(settings));
  return {
    'names.bin': must(f['names.bin']),
    'phone.bin': must(f['phone.bin']),
    'cards.bin': must(f['cards.bin']),
  };
}

/** Independent live-shaped portal matching `makeSynthBuffers()` without deriving from board settings. */
function makeSynthPortal(options: LivePortalOptions = {}): PortalContent {
  return makeLivePortal({
    ...options,
    overrides: {
      residents: [
        makePortalResident({
          id: 'res-101',
          directoryCode: '101',
          name: 'ALICE',
          areaCode: '',
          phone: '555-0100',
          entryCode: '',
          securityLevel: '01',
          elevatorRefno: '1',
          cards: [{ device: '00508', notes: '' }],
        }),
      ],
      vendors: [
        makePortalVendor({
          id: 'ven-900',
          directoryCode: '900',
          name: 'PLUMBER',
          entryCode: '',
          securityLevel: '01',
          elevatorRefno: '1',
          cards: [],
        }),
      ],
      ...options.overrides,
    },
  });
}

function makeCloudConfig(sidecarUrl: string, overrides?: Partial<CloudWebConfig>): CloudWebConfig {
  return {
    enabled: true,
    sidecarUrl,
    sidecarToken: TEST_TOKEN,
    gridReadTimeoutMs: 5_000,
    applyStepTimeoutMs: 5_000,
    cardNotesOwnerTimeoutMs: 5_000,
    triggerTimeoutMs: 2_000,
    ...overrides,
  };
}

interface FakeSidecarState {
  ops: Map<
    string,
    {
      state: SidecarOperationState;
      preflight?: PortalContent;
      applied?: PortalContent;
      cardNotes?: {
        phase: 'preflight_ready' | 'applied';
        owners: Array<{ tab: 'resident' | 'vendor'; directoryCode: string }>;
        grantUntil: number | null;
      };
      commands: Record<string, number>;
    }
  >;
  healthy: boolean;
  return404OnGet: boolean;
  return404OnCancel: boolean;
  dropNextResponseFor: Set<'preflight' | 'apply' | 'transmit'>;
  preflightProjection: PortalContent;
  appliedProjection: PortalContent;
  activeSendSlots: string[];
  preflightError: { code: string; message: string; conflicts?: Record<string, unknown>[] } | null;
  applyError: {
    code: string;
    message: string;
    appliedSteps?: AppliedStepRecord[];
    details?: Record<string, unknown>;
    cancelled?: boolean;
  } | null;
  applyHttpError: { status: number; code: string; message: string } | null;
  transmitHttpError: { status: number; code: string; message: string } | null;
  transmitError: {
    code: string;
    message: string;
    sendTriggered: boolean;
    cancelled?: boolean;
  } | null;
  failAppliedProjection: boolean;
  failPreflightProjection: boolean;
  preflightCount: number;
  applyCount: number;
  transmitCount: number;
  cancelCount: number;
}

async function withFakeSidecar(
  initial: PortalContent,
  fn: (url: string, state: FakeSidecarState) => Promise<void>,
): Promise<void> {
  const fake: FakeSidecarState = {
    ops: new Map(),
    healthy: true,
    return404OnGet: false,
    return404OnCancel: false,
    dropNextResponseFor: new Set(),
    preflightProjection: initial,
    appliedProjection: initial,
    activeSendSlots: [],
    preflightError: null,
    applyError: null,
    applyHttpError: null,
    transmitHttpError: null,
    transmitError: null,
    failAppliedProjection: false,
    failPreflightProjection: false,
    preflightCount: 0,
    applyCount: 0,
    transmitCount: 0,
    cancelCount: 0,
  };
  const handle = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = chunks.length
      ? (JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>)
      : {};
    const send = (status: number, json: unknown) => {
      assertMatchesContractResponse(
        req.method ?? 'GET',
        `${url.pathname}${url.search}`,
        status,
        json,
      );
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(json));
    };

    if (req.method === 'GET' && url.pathname === '/health') {
      return send(
        200,
        makeSidecarHealthResponse({ ok: fake.healthy, uptimeMs: 100, maxSessions: 8 }),
      );
    }
    if (req.headers['x-internal-token'] !== TEST_TOKEN) {
      return send(401, makeSidecarErrorResponse('UNAUTHORIZED', 'Bad token'));
    }
    if (req.method === 'POST' && url.pathname === '/internal/v1/operations') {
      fake.preflightCount += 1;
      const operationId = typeof body.operationId === 'string' ? body.operationId : '';
      const existing = fake.ops.get(operationId);
      if (!existing) {
        for (const other of fake.ops.values()) {
          if (other.state.phase === 'preflight_ready' || other.state.phase === 'applied') {
            return send(
              503,
              makeSidecarErrorResponse('SIDECAR_BUSY', 'Account session lease still held'),
            );
          }
        }
        const grantUntil =
          typeof body.grantUntil === 'number' && body.grantUntil > 0 ? body.grantUntil : undefined;
        fake.ops.set(operationId, {
          state: fake.preflightError
            ? makeSidecarOperationState({
                operationId,
                phase: 'failed',
                progress: { completed: 0, total: 1 },
                activeSendSlots: fake.activeSendSlots,
                terminalStatus: 'failed',
                error: {
                  code: fake.preflightError.code,
                  message: fake.preflightError.message,
                  ...(fake.preflightError.conflicts && {
                    details: { conflicts: fake.preflightError.conflicts },
                  }),
                },
              })
            : makeSidecarOperationState({
                operationId,
                phase: 'preflight_ready',
                progress: { completed: 1, total: 1 },
                activeSendSlots: fake.activeSendSlots,
                ...(grantUntil !== undefined ? { grantUntil } : {}),
              }),
          preflight: fake.preflightProjection,
          commands: { preflight: 1 },
        });
      } else {
        existing.commands.preflight = (existing.commands.preflight ?? 0) + 1;
      }
      if (fake.dropNextResponseFor.has('preflight')) {
        fake.dropNextResponseFor.delete('preflight');
        req.socket.destroy();
        return;
      }
      const current = fake.ops.get(operationId);
      return send(
        202,
        makeSidecarAcceptedResponse(operationId, current?.state.phase ?? 'preflight'),
      );
    }

    const opMatch =
      /^\/internal\/v1\/operations\/([^/]+)(?:\/(apply|transmit|projection|card-notes|lease|cancel))?$/.exec(
        url.pathname,
      );
    if (!opMatch?.[1]) return send(404, makeSidecarErrorResponse('NOT_FOUND', 'Not found'));
    const opId = decodeURIComponent(opMatch[1]);
    const action = opMatch[2];
    const entry = fake.ops.get(opId);
    if (!entry || (fake.return404OnGet && !action && req.method === 'GET')) {
      return send(404, makeSidecarErrorResponse('OPERATION_NOT_FOUND', 'Not found'));
    }
    if (req.method === 'GET' && !action) return send(200, entry.state);
    if (req.method === 'GET' && action === 'projection') {
      const phase = url.searchParams.get('phase') === 'applied' ? 'applied' : 'preflight';
      if (phase === 'preflight' && fake.failPreflightProjection) {
        return send(409, makeSidecarErrorResponse('PROJECTION_NOT_READY', 'Projection failed'));
      }
      if (phase === 'applied' && fake.failAppliedProjection) {
        return send(
          409,
          makeSidecarErrorResponse('PROJECTION_NOT_READY', 'Applied projection failed'),
        );
      }
      const projection = phase === 'applied' ? entry.applied : entry.preflight;
      if (!projection) {
        return send(409, makeSidecarErrorResponse('PROJECTION_NOT_READY', 'Not ready'));
      }
      return send(200, makeSidecarProjectionResponse(opId, phase, projection));
    }
    if (req.method === 'POST' && action === 'card-notes') {
      const owners = Array.isArray(body.owners)
        ? (body.owners as Array<{ tab: 'resident' | 'vendor'; directoryCode: string }>)
        : [];
      const phase = entry.state.phase === 'applied' ? 'applied' : 'preflight_ready';
      const grantUntil =
        typeof body.grantUntil === 'number' && body.grantUntil > 0 ? body.grantUntil : null;
      entry.cardNotes = { phase, owners, grantUntil };
      return send(202, makeSidecarAcceptedResponse(opId, phase));
    }
    if (req.method === 'GET' && action === 'card-notes') {
      const job = entry.cardNotes;
      if (!job) {
        return send(409, makeSidecarErrorResponse('PROJECTION_NOT_READY', 'No card-notes job'));
      }
      const source = job.phase === 'applied' ? entry.applied : entry.preflight;
      if (!source) {
        return send(409, makeSidecarErrorResponse('PROJECTION_NOT_READY', 'Not ready'));
      }
      return send(
        200,
        makeSidecarCardNotesResponse({
          operationId: opId,
          phase: job.phase,
          status: 'done',
          completed: job.owners.length,
          total: job.owners.length,
          grantUntil: job.grantUntil,
          owners: job.owners.map((o) => {
            const row =
              o.tab === 'resident'
                ? source.residents.find((r) => r.directoryCode === o.directoryCode)
                : source.vendors.find((v) => v.directoryCode === o.directoryCode);
            return {
              tab: o.tab,
              directoryCode: o.directoryCode,
              cards: row ? row.cards.map((c) => ({ device: c.device, notes: c.notes })) : [],
            };
          }),
        }),
      );
    }
    if (req.method === 'POST' && action === 'lease') {
      const grantUntil = typeof body.grantUntil === 'number' ? body.grantUntil : 0;
      return send(200, makeSidecarLeaseResponse(opId, entry.state.phase, grantUntil));
    }
    if (req.method === 'POST' && action === 'apply') {
      if (fake.applyHttpError) {
        return send(
          fake.applyHttpError.status,
          makeSidecarErrorResponse(fake.applyHttpError.code, fake.applyHttpError.message),
        );
      }
      fake.applyCount += 1;
      if (!entry.commands.apply) {
        entry.commands.apply = 1;
        const steps = Array.isArray(body.steps) ? (body.steps as CloudStep[]) : [];
        if (fake.applyError) {
          entry.state = withSidecarTerminalState(entry.state, {
            phase: fake.applyError.cancelled ? 'cancelled' : 'failed',
            appliedSteps: fake.applyError.appliedSteps ?? [],
            terminalStatus: fake.applyError.cancelled ? 'cancelled' : 'failed',
            error: fake.applyError.cancelled
              ? null
              : {
                  code: fake.applyError.code,
                  message: fake.applyError.message,
                  ...(fake.applyError.details && { details: fake.applyError.details }),
                },
          });
        } else {
          entry.applied = fake.appliedProjection;
          entry.state = withSidecarTerminalState(entry.state, {
            phase: 'applied',
            progress: { completed: steps.length, total: steps.length },
            appliedSteps: steps.map((s) => ({
              stepId: s.stepId,
              kind: s.kind,
              status: 'applied',
              at: new Date().toISOString(),
            })),
            terminalStatus: null,
            ...(typeof body.grantUntil === 'number' && body.grantUntil > 0
              ? { grantUntil: body.grantUntil }
              : {}),
            error: null,
          });
        }
      } else {
        entry.commands.apply += 1;
      }
      if (fake.dropNextResponseFor.has('apply')) {
        fake.dropNextResponseFor.delete('apply');
        req.socket.destroy();
        return;
      }
      return send(202, makeSidecarAcceptedResponse(opId, entry.state.phase));
    }
    if (req.method === 'POST' && action === 'transmit') {
      if (fake.transmitHttpError) {
        return send(
          fake.transmitHttpError.status,
          makeSidecarErrorResponse(fake.transmitHttpError.code, fake.transmitHttpError.message),
        );
      }
      fake.transmitCount += 1;
      if (!entry.commands.transmit) {
        entry.commands.transmit = 1;
        if (fake.transmitError) {
          entry.state = withSidecarTerminalState(entry.state, {
            phase: fake.transmitError.cancelled ? 'cancelled' : 'failed',
            sendTriggered: fake.transmitError.sendTriggered,
            dataCommSessionId: fake.transmitError.sendTriggered ? 'sess-err-1' : null,
            terminalStatus: fake.transmitError.cancelled ? 'cancelled' : 'failed',
            error: fake.transmitError.cancelled
              ? null
              : { code: fake.transmitError.code, message: fake.transmitError.message },
          });
        } else {
          entry.state = withSidecarTerminalState(entry.state, {
            phase: 'transmit_complete',
            sendTriggered: true,
            dataCommSessionId: 'sess-10001',
            terminalStatus: 'completed',
            error: null,
          });
        }
      } else {
        entry.commands.transmit += 1;
      }
      if (fake.dropNextResponseFor.has('transmit')) {
        fake.dropNextResponseFor.delete('transmit');
        req.socket.destroy();
        return;
      }
      return send(202, makeSidecarAcceptedResponse(opId, entry.state.phase));
    }
    if (req.method === 'POST' && action === 'cancel') {
      if (fake.return404OnCancel) {
        return send(404, makeSidecarErrorResponse('OPERATION_NOT_FOUND', 'Lost'));
      }
      fake.cancelCount += 1;
      entry.state = withSidecarTerminalState(entry.state, {
        phase: 'cancelled',
        terminalStatus: 'cancelled',
      });
      return send(200, makeSidecarCancelResponse(opId, entry.state.appliedSteps));
    }
    return send(404, makeSidecarErrorResponse('NOT_FOUND', 'Not found'));
  };
  const server = http.createServer((req, res) => {
    void handle(req, res);
  });
  const { promise, resolve } = Promise.withResolvers<void>();
  server.listen(0, '127.0.0.1', () => resolve());
  await promise;
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  try {
    await fn(`http://127.0.0.1:${addr.port}`, fake);
  } finally {
    server.close();
  }
}

async function seedCloudGate(store: Store, files: Record<string, Buffer>): Promise<Gate> {
  await run(
    store,
    `INSERT INTO managed_gates (
       phone, master_code, dks_user, dks_password, added_by, added_at,
       conn_type, system_family, dk_cloud_enabled, dk_cloud_entry_system_id
     ) VALUES ($1, $2, $3, $4, 'admin', now(), 'dks_cellular', 'series30', TRUE, $5)`,
    [
      GATE_PHONE,
      encrypt(store, SYNTH_BINDING.masterCode),
      SYNTH_CREDS.username,
      encrypt(store, SYNTH_CREDS.password),
      ENTRY_ID,
    ],
  );
  await applyPull(store, GATE_PHONE, files, 255);
  const rec = must(await getGate(store, GATE_PHONE));
  return {
    ...rec,
    role: 'admin',
    actor: 'admin',
    user: rec.dksUser,
    password: rec.dksPassword,
    dir: '/tmp',
  };
}

function makeDummyInner(
  pulledFiles?: Record<string, Buffer>,
): GateTransport & { pushCalls: number } {
  const inner = {
    kind: 'soap' as const,
    pushCalls: 0,
    async pull() {
      return { files: pulledFiles ?? synthFiles() };
    },
    async push() {
      inner.pushCalls += 1;
      throw new Error('SOAP push MUST NEVER be called on a DK Cloud gate');
    },
    async checkRelays() {
      return [];
    },
    async controlRelays() {
      return { before: [], settings: '', reply: 'O', after: [] };
    },
  };
  return inner;
}

const dummyReq = buildSessionRequest('send', {
  user: SYNTH_CREDS.username,
  password: SYNTH_CREDS.password,
  phoneNumber: GATE_PHONE,
  masterCode: SYNTH_BINDING.masterCode,
  connType: 'dks_cellular',
  residentCounts: [0, 0],
});

const SAMPLE_APPLIED_STEP: AppliedStepRecord = {
  stepId: 'step_1',
  kind: 'update_system_info',
  status: 'applied',
  at: '2026-12-30T10:00:00.000Z',
};

const SAMPLE_STEP: CloudStep = {
  stepId: 'step_1',
  kind: 'update_holidays',
  config: { holidaysForSecurityLevels: false, holidays: [] },
  expectedBefore: { holidaysForSecurityLevels: false, holidays: [] },
};

async function editResidentName(
  store: Store,
  phone: string,
  directoryCode: string,
  newName: string,
): Promise<void> {
  const cached = await readCacheFiles(store, phone);
  const files = {
    'names.bin': cached['names.bin']?.data ?? Buffer.alloc(0),
    'phone.bin': cached['phone.bin']?.data ?? Buffer.alloc(0),
    'cards.bin': cached['cards.bin']?.data ?? Buffer.alloc(0),
  };
  const mode = cached['names.bin']?.mode ?? 255;
  const state = decodeWorking({
    names: files['names.bin'],
    phone: files['phone.bin'],
    cards: files['cards.bin'],
    areaCodeMode: mode,
  });
  const built = series30Adapter.directory.buildFiles(files, mode, {
    ...state,
    residents: state.residents.map((r) =>
      r.directoryCode === directoryCode ? { ...r, name: newName } : r,
    ),
  });
  await saveCacheFiles(store, phone, built, mode);
}

async function seedOpAtStatus(
  store: Store,
  files: Record<string, Buffer>,
  portal: PortalContent,
  status: 'preflight' | 'applying' | 'transmit_pending' | 'transmitting' | 'verifying',
  opts?: { fence?: Date; appliedSteps?: AppliedStepRecord[]; workingMode?: 10 | 255 },
): Promise<string> {
  const opId = crypto.randomUUID();
  const fence = opts?.fence ?? new Date(Date.now() - 60_000);
  await createPreflightOperation(store, {
    operationId: opId,
    phone: GATE_PHONE,
    accountLockKey: ACCOUNT_KEY,
    entrySystemId: ENTRY_ID,
    accountFenceUntil: fence,
    actor: 'admin',
    jobOrigin: 'web',
    baseMode: 255,
    workingMode: opts?.workingMode ?? 255,
    nonBinaryIntent: { enabled: false, tracker1: false, tracker2: false },
  });
  if (status === 'preflight') return opId;
  await beginApplying(store, {
    operationId: opId,
    transferMode: 'full',
    accountFenceUntil: fence,
    preparedAt: new Date(),
    actor: 'admin',
    jobOrigin: 'web',
    baseMode: 255,
    workingMode: opts?.workingMode ?? 255,
    nonBinaryIntent: { enabled: false, tracker1: false, tracker2: false },
    stepPlan: [SAMPLE_STEP],
    baseFiles: files,
    workingFiles: files,
    snapshot: { reason: 'pre_apply', projection: portal },
  });
  if (opts?.appliedSteps?.length) {
    await recordAppliedSteps(store, opId, opts.appliedSteps);
  }
  if (status === 'applying') return opId;
  await markTransmitPending(store, opId, { accountFenceUntil: fence });
  if (status === 'transmit_pending') return opId;
  await markTransmitting(store, opId, { dataCommSessionId: 'sess-restart' });
  if (status === 'transmitting') return opId;
  await run(
    store,
    `UPDATE gate_cloud_operations SET status = 'verifying' WHERE operation_id = $1`,
    [opId],
  );
  return opId;
}

// --- 1. API restart at every boundary of §2.1 ---

test(
  'restart 1a: after preflight row (sidecar 404) cancels cleanly with zero transmit and intact working copy',
  withStore(async (store) => {
    const files = synthFiles();
    await seedCloudGate(store, files);
    const portal = makeSynthPortal();
    await withFakeSidecar(portal, async (url, fake) => {
      const opId = await seedOpAtStatus(store, files, portal, 'preflight');
      const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
      await recoverCloudOperation({
        store,
        operation: must(await getCloudOperation(store, opId)),
        client,
        verifyWithSoapPull: async () => {
          throw new Error('must not pull');
        },
      });
      assert.equal((await getCloudOperation(store, opId))?.status, 'cancelled');
      assert.equal(fake.transmitCount, 0);
      assert.equal(
        (await readCacheFiles(store, GATE_PHONE))['names.bin']?.data.equals(files['names.bin']),
        true,
      );
    });
  }),
);

test(
  'restart 1b: after preflight_ready cancels sidecar lease and sets cancelled with zero transmit',
  withStore(async (store) => {
    const files = synthFiles();
    await seedCloudGate(store, files);
    const portal = makeSynthPortal();
    await withFakeSidecar(portal, async (url, fake) => {
      const opId = await seedOpAtStatus(store, files, portal, 'preflight');
      fake.ops.set(opId, {
        state: makeSidecarOperationState({
          operationId: opId,
          phase: 'preflight_ready',
          progress: { completed: 1, total: 1 },
        }),
        preflight: portal,
        commands: { preflight: 1 },
      });
      const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
      await recoverCloudOperation({
        store,
        operation: must(await getCloudOperation(store, opId)),
        client,
        verifyWithSoapPull: async () => {},
      });
      assert.equal((await getCloudOperation(store, opId))?.status, 'cancelled');
      assert.equal(fake.cancelCount, 1);
      assert.equal(fake.transmitCount, 0);
      // Immediate new send on the same account succeeds (sidecar lease was released).
      const gate = must(await getGate(store, GATE_PHONE));
      await setPrefs(store, GATE_PHONE, {
        tracker: { enabled: false, tracker1: false, tracker2: false },
      });
      const editedBufs = makeSynthBuffers({ talkTime: '2:00' });
      await saveCacheFiles(store, GATE_PHONE, buffersToFiles(editedBufs), 255);
      fake.appliedProjection = makeSynthPortal({
        overrides: { systemInfo: { ...makeSynthPortal().systemInfo, talkTime: '2:00' } },
      });
      const transport = createDkCloudOverlayTransport(gate, makeDummyInner(), {
        config: makeCloudConfig(url),
        store,
        client,
        decodeWorking: decodeS30,
        vocab: CAPTURED_VOCAB,
        pollIntervalMs: 5,
      });
      const plan = await transport.planSend({
        store,
        phone: GATE_PHONE,
        caps: CLOUD_CAPS,
        prefs: { tracker: { enabled: false, tracker1: false, tracker2: false } },
        prepareSend,
        decodeWorking: decodeS30,
      });
      const pushed = await transport.push(dummyReq, { files: plan.files, plan, actor: 'admin' });
      assert.equal(pushed.status, 'Complete');
    });
  }),
);

test(
  'restart 1c: after applying committed with 0 steps and sidecar conflict marks conflict (zero writes)',
  withStore(async (store) => {
    const files = synthFiles();
    await seedCloudGate(store, files);
    const portal = makeSynthPortal();
    await withFakeSidecar(portal, async (url, fake) => {
      const opId = await seedOpAtStatus(store, files, portal, 'applying');
      fake.ops.set(opId, {
        state: makeSidecarOperationState({
          operationId: opId,
          phase: 'failed',
          progress: { completed: 0, total: 1 },
          terminalStatus: 'failed',
          error: { code: 'CLOUD_STATE_CONFLICT', message: 'Conflict before step 1' },
        }),
        commands: { apply: 1 },
      });
      const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
      await recoverCloudOperation({
        store,
        operation: must(await getCloudOperation(store, opId)),
        client,
        verifyWithSoapPull: async () => {},
      });
      assert.equal((await getCloudOperation(store, opId))?.status, 'conflict');
      assert.equal(fake.transmitCount, 0);
    });
  }),
);

test(
  'restart 1d: midway through apply with DB-recorded steps never downgrades to zero-write failed even if sidecar returns 0 steps',
  withStore(async (store) => {
    const files = synthFiles();
    await seedCloudGate(store, files);
    const portal = makeSynthPortal();
    await withFakeSidecar(portal, async (url, fake) => {
      const opId = await seedOpAtStatus(store, files, portal, 'applying', {
        appliedSteps: [SAMPLE_APPLIED_STEP],
      });
      fake.ops.set(opId, {
        state: makeSidecarOperationState({
          operationId: opId,
          phase: 'failed',
          progress: { completed: 0, total: 1 },
          terminalStatus: 'failed',
          error: { code: 'APPLY_FAILED', message: 'Stale empty list' },
        }),
        commands: { apply: 1 },
      });
      const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
      await recoverCloudOperation({
        store,
        operation: must(await getCloudOperation(store, opId)),
        client,
        verifyWithSoapPull: async () => {},
      });
      assert.equal((await getCloudOperation(store, opId))?.status, 'partial_apply');
      assert.equal(fake.transmitCount, 0);
    });
  }),
);

test(
  'restart 1e: after apply finished (applied) cancels lease and marks partial_apply with zero transmit',
  withStore(async (store) => {
    const files = synthFiles();
    await seedCloudGate(store, files);
    const portal = makeSynthPortal();
    await withFakeSidecar(portal, async (url, fake) => {
      const opId = await seedOpAtStatus(store, files, portal, 'applying');
      fake.ops.set(opId, {
        state: makeSidecarOperationState({
          operationId: opId,
          phase: 'applied',
          progress: { completed: 1, total: 1 },
          appliedSteps: [SAMPLE_APPLIED_STEP],
        }),
        applied: portal,
        commands: { apply: 1 },
      });
      const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
      await recoverCloudOperation({
        store,
        operation: must(await getCloudOperation(store, opId)),
        client,
        verifyWithSoapPull: async () => {},
      });
      const op = must(await getCloudOperation(store, opId));
      assert.equal(op.status, 'partial_apply');
      assert.equal(op.appliedSteps.length, 1);
      assert.equal(fake.cancelCount, 1);
      assert.equal(fake.transmitCount, 0);
    });
  }),
);

test(
  'restart 1f: after transmit_pending past fence when sidecar proves applied & not triggered marks partial_apply',
  withStore(async (store) => {
    const files = synthFiles();
    await seedCloudGate(store, files);
    const portal = makeSynthPortal();
    await withFakeSidecar(portal, async (url, fake) => {
      const opId = await seedOpAtStatus(store, files, portal, 'transmit_pending', {
        appliedSteps: [SAMPLE_APPLIED_STEP],
      });
      fake.ops.set(opId, {
        state: makeSidecarOperationState({
          operationId: opId,
          phase: 'applied',
          progress: { completed: 1, total: 1 },
          appliedSteps: [SAMPLE_APPLIED_STEP],
        }),
        commands: { apply: 1 },
      });
      const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
      await recoverCloudOperation({
        store,
        operation: must(await getCloudOperation(store, opId)),
        client,
        verifyWithSoapPull: async () => {},
      });
      assert.equal((await getCloudOperation(store, opId))?.status, 'partial_apply');
      assert.equal(fake.cancelCount, 1);
      assert.equal(fake.transmitCount, 0);
    });
  }),
);

test(
  'restart 1g: after trigger (transmitting -> transmit_complete) verifies via SOAP pull with zero second transmit',
  withStore(async (store) => {
    const files = synthFiles();
    await seedCloudGate(store, files);
    const portal = makeSynthPortal();
    await withFakeSidecar(portal, async (url, fake) => {
      const opId = await seedOpAtStatus(store, files, portal, 'transmitting');
      fake.ops.set(opId, {
        state: makeSidecarOperationState({
          operationId: opId,
          phase: 'transmit_complete',
          progress: { completed: 1, total: 1 },
          appliedSteps: [SAMPLE_APPLIED_STEP],
          dataCommSessionId: 'sess-restart',
          sendTriggered: true,
          terminalStatus: 'completed',
        }),
        applied: portal,
        commands: { apply: 1, transmit: 1 },
      });
      const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
      await recoverCloudOperation({
        store,
        operation: must(await getCloudOperation(store, opId)),
        client,
        verifyWithSoapPull: async (op) => {
          await settleS30({
            store,
            operation: op,
            expectedStatus: 'verifying',
            pulledFiles: files,
            modeEvidence: (f) => series30Adapter.directory.modeEvidence?.(f) ?? null,
            checkRoundTrip: (f, m) => series30Adapter.directory.checkRoundTrip(f, m),
          });
        },
      });
      assert.equal((await getCloudOperation(store, opId))?.status, 'verified');
      assert.equal(fake.transmitCount, 0);
    });
  }),
);

test(
  'restart 1h: during SOAP pull (verifying pull fails) transitions to transmit_unknown without re-transmitting',
  withStore(async (store) => {
    const files = synthFiles();
    await seedCloudGate(store, files);
    const portal = makeSynthPortal();
    const opId = await seedOpAtStatus(store, files, portal, 'verifying');
    await recoverCloudOperation({
      store,
      operation: must(await getCloudOperation(store, opId)),
      client: null,
      verifyWithSoapPull: async () => {
        throw new Error('SOAP pull timed out');
      },
    });
    assert.equal((await getCloudOperation(store, opId))?.status, 'transmit_unknown');
    assert.equal(
      (await readCacheFiles(store, GATE_PHONE))['names.bin']?.data.equals(files['names.bin']),
      true,
    );
  }),
);

test(
  'restart 1i: between verification and settlement (sidecar offline) completes verified via SOAP pull',
  withStore(async (store) => {
    const files = synthFiles();
    await seedCloudGate(store, files);
    const portal = makeSynthPortal();
    const opId = await seedOpAtStatus(store, files, portal, 'verifying');
    await run(
      store,
      `UPDATE gate_cloud_operations SET transmit_completed = TRUE, evidence_complete = TRUE WHERE operation_id = $1`,
      [opId],
    );
    await recoverCloudOperation({
      store,
      operation: must(await getCloudOperation(store, opId)),
      client: null,
      verifyWithSoapPull: async (op) => {
        await settleS30({
          store,
          operation: op,
          expectedStatus: 'verifying',
          pulledFiles: files,
          modeEvidence: (f) => series30Adapter.directory.modeEvidence?.(f) ?? null,
          checkRoundTrip: (f, m) => series30Adapter.directory.checkRoundTrip(f, m),
        });
      },
    });
    assert.equal((await getCloudOperation(store, opId))?.status, 'verified');
  }),
);

// --- 2. Lost HTTP response on each command, followed by identical repeat ---

test(
  'lost response on preflight, apply, and transmit retries each command idempotently and completes',
  withStore(async (store) => {
    const files = synthFiles();
    const gate = await seedCloudGate(store, files);
    await editResidentName(store, GATE_PHONE, '101', 'ALICE EDITED');
    await setPrefs(store, GATE_PHONE, {
      tracker: { enabled: false, tracker1: false, tracker2: false },
    });
    const portal = makeSynthPortal();
    const portalEdited = makeSynthPortal({
      overrides: {
        residents: [
          makePortalResident({
            id: 'res-101',
            directoryCode: '101',
            name: 'ALICE EDITED',
            areaCode: '',
            phone: '555-0100',
            entryCode: '',
            securityLevel: '01',
            elevatorRefno: '1',
            cards: [{ device: '00508', notes: '' }],
          }),
        ],
      },
    });
    await withFakeSidecar(portal, async (url, fake) => {
      fake.appliedProjection = portalEdited;
      fake.dropNextResponseFor.add('preflight');
      fake.dropNextResponseFor.add('apply');
      fake.dropNextResponseFor.add('transmit');
      const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
      const transport = createDkCloudOverlayTransport(gate, makeDummyInner(files), {
        config: makeCloudConfig(url),
        store,
        client,
        decodeWorking: decodeS30,
        vocab: CAPTURED_VOCAB,
        pollIntervalMs: 5,
      });
      const plan = await transport.planSend({
        store,
        phone: GATE_PHONE,
        caps: CLOUD_CAPS,
        prefs: { tracker: { enabled: false, tracker1: false, tracker2: false } },
        prepareSend,
        decodeWorking: decodeS30,
      });
      const pushed = await transport.push(dummyReq, { files: plan.files, plan, actor: 'admin' });
      assert.equal(must(pushed.cloudOperation).status, 'verifying');
      assert.equal(fake.preflightCount, 2);
      assert.equal(fake.applyCount, 2);
      assert.equal(fake.transmitCount, 2);
      const entry = fake.ops.get(must(pushed.operationId));
      assert.equal(entry?.commands.transmit, 2);
      assert.equal(entry?.state.sendTriggered, true);
    });
  }),
);

// --- 3. Sidecar unreachable in each phase, before and after account_fence_until ---

test(
  'unreachable sidecar in preflight/applying/transmit_pending/transmitting holds before fence and escapes after fence',
  withStore(async (store) => {
    const files = synthFiles();
    await seedCloudGate(store, files);
    const portal = makeSynthPortal();
    const futureFence = new Date(Date.now() + 60_000);
    const pastFence = new Date(Date.now() - 60_000);
    const cases: Array<{
      status: 'preflight' | 'applying' | 'transmit_pending' | 'transmitting';
      expectedAfter: string;
    }> = [
      { status: 'preflight', expectedAfter: 'cancelled' },
      { status: 'applying', expectedAfter: 'partial_apply' },
      { status: 'transmit_pending', expectedAfter: 'transmit_unknown' },
      { status: 'transmitting', expectedAfter: 'transmit_unknown' },
    ];
    for (const c of cases) {
      const opId = await seedOpAtStatus(store, files, portal, c.status, { fence: futureFence });
      await recoverCloudOperation({
        store,
        operation: must(await getCloudOperation(store, opId)),
        client: null,
        verifyWithSoapPull: async () => {},
      });
      assert.equal(
        (await getCloudOperation(store, opId))?.status,
        c.status,
        `${c.status} before fence`,
      );

      await run(
        store,
        'UPDATE gate_cloud_operations SET account_fence_until = $2 WHERE operation_id = $1',
        [opId, pastFence.toISOString()],
      );
      await recoverCloudOperation({
        store,
        operation: must(await getCloudOperation(store, opId)),
        client: null,
        verifyWithSoapPull: async () => {},
      });
      assert.equal(
        (await getCloudOperation(store, opId))?.status,
        c.expectedAfter,
        `${c.status} after fence`,
      );
      await run(store, 'DELETE FROM gate_cloud_operations WHERE operation_id = $1', [opId]);
    }
  }),
);

// --- 4. Partial apply -> failed zero-write retry -> successful retry; and ending in overwrite ---

test(
  'partial_apply -> zero-write failed retry preserves portalReconcilePending -> successful retry clears it',
  withStore(async (store) => {
    const files = synthFiles();
    const gate = await seedCloudGate(store, files);
    await setPrefs(store, GATE_PHONE, {
      tracker: { enabled: false, tracker1: false, tracker2: false },
    });
    const portal = makeSynthPortal();
    const partialId = await seedOpAtStatus(store, files, portal, 'applying', {
      appliedSteps: [SAMPLE_APPLIED_STEP],
    });
    await markPartialApply(store, partialId, { errorCode: 'CLOUD_PARTIAL_APPLY' });

    const failedRetryId = crypto.randomUUID();
    await createPreflightOperation(store, {
      operationId: failedRetryId,
      phone: GATE_PHONE,
      accountLockKey: ACCOUNT_KEY,
      entrySystemId: ENTRY_ID,
      accountFenceUntil: new Date(Date.now() + 60_000),
      actor: 'admin',
      jobOrigin: 'web',
    });
    await markPreflightConflict(store, failedRetryId, 'CLOUD_STATE_CONFLICT');
    const midPending = await getCloudPendingSendState(store, GATE_PHONE, ENTRY_ID, {
      overlayEnabled: true,
      supportsTracker: true,
      savedTracker: { enabled: false, tracker1: false, tracker2: false },
    });
    assert.equal(midPending.portalReconcilePending, true);
    assert.equal(midPending.pendingRepairOperationId, partialId);

    await withFakeSidecar(portal, async (url) => {
      const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
      const transport = createDkCloudOverlayTransport(gate, makeDummyInner(files), {
        config: makeCloudConfig(url),
        store,
        client,
        decodeWorking: decodeS30,
        vocab: CAPTURED_VOCAB,
        pollIntervalMs: 5,
      });
      const plan = await transport.planSend({
        store,
        phone: GATE_PHONE,
        caps: CLOUD_CAPS,
        prefs: { tracker: { enabled: false, tracker1: false, tracker2: false } },
        prepareSend,
        decodeWorking: decodeS30,
      });
      assert.equal(plan.cloud?.portalReconcilePending, true);
      assert.equal(plan.cloud?.clockWarning, true);
      const pushed = await transport.push(dummyReq, { files: plan.files, plan, actor: 'admin' });
      const op = must(pushed.cloudOperation);
      assert.equal(op.transferMode, 'full');
      await settleS30({
        store,
        operation: op,
        expectedStatus: 'verifying',
        pulledFiles: files,
        modeEvidence: (f) => series30Adapter.directory.modeEvidence?.(f) ?? null,
        checkRoundTrip: (f, m) => series30Adapter.directory.checkRoundTrip(f, m),
      });
      const afterPending = await getCloudPendingSendState(store, GATE_PHONE, ENTRY_ID, {
        overlayEnabled: true,
        supportsTracker: true,
        savedTracker: { enabled: false, tracker1: false, tracker2: false },
      });
      assert.equal(afterPending.portalReconcilePending, false);
      assert.equal((await listCloudSnapshots(store, GATE_PHONE)).length, 2);
      assert.equal((await listHistory(store, GATE_PHONE)).length, 0);
    });
  }),
);

test(
  'partial_apply -> failed retry -> forceOverwrite records real snapshotId and transferMode in History',
  withStore(async (store) => {
    const files = synthFiles();
    const gate = await seedCloudGate(store, files);
    await editResidentName(store, GATE_PHONE, '101', 'ALICE EDITED');
    await setPrefs(store, GATE_PHONE, {
      tracker: { enabled: false, tracker1: false, tracker2: false },
    });
    const portalDrift = makeSynthPortal({
      overrides: {
        residents: [
          makePortalResident({
            id: 'res-101',
            directoryCode: '101',
            name: 'ALICE',
            areaCode: '',
            phone: '555-0100',
            entryCode: '',
            securityLevel: '01',
            elevatorRefno: '1',
            cards: [{ device: '00508', notes: '' }],
          }),
          makePortalResident({ id: 'res-888', directoryCode: '888', name: 'DRIFTED' }),
        ],
      },
    });
    const portalClean = makeSynthPortal({
      overrides: {
        residents: [
          makePortalResident({
            id: 'res-101',
            directoryCode: '101',
            name: 'ALICE EDITED',
            areaCode: '',
            phone: '555-0100',
            entryCode: '',
            securityLevel: '01',
            elevatorRefno: '1',
            cards: [{ device: '00508', notes: '' }],
          }),
        ],
      },
    });
    await withFakeSidecar(portalDrift, async (url, fake) => {
      fake.appliedProjection = portalClean;
      const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
      const transport = createDkCloudOverlayTransport(gate, makeDummyInner(files), {
        config: makeCloudConfig(url),
        store,
        client,
        decodeWorking: decodeS30,
        vocab: CAPTURED_VOCAB,
        pollIntervalMs: 5,
      });
      const plan = await transport.planSend({
        store,
        phone: GATE_PHONE,
        caps: CLOUD_CAPS,
        prefs: { tracker: { enabled: false, tracker1: false, tracker2: false } },
        prepareSend,
        decodeWorking: decodeS30,
      });
      await assert.rejects(() =>
        transport.push(dummyReq, { files: plan.files, plan, actor: 'admin' }),
      );
      assert.equal((await listHistory(store, GATE_PHONE)).length, 0);

      const pushed = await transport.push(dummyReq, {
        files: plan.files,
        plan,
        actor: 'admin',
        forceOverwrite: true,
      });
      const snaps = await listCloudSnapshots(store, GATE_PHONE);
      assert.equal(snaps[0]?.reason, 'pre_overwrite');
      const hist = await listHistory(store, GATE_PHONE);
      assert.equal(hist.length, 1);
      const firstEvent = must(hist[0]);
      assert.equal('snapshotId' in firstEvent ? firstEvent.snapshotId : undefined, snaps[0]?.id);
      assert.equal('transferMode' in firstEvent ? firstEvent.transferMode : undefined, 'full');
      assert.equal(must(pushed.cloudOperation).status, 'verifying');
    });
  }),
);

// --- 5. Portal drift between preflight and apply ---

test(
  'drift between preflight and apply with 0 steps yields CLOUD_STATE_CONFLICT retry (LL-4)',
  withStore(async (store) => {
    const files = synthFiles();
    const gate = await seedCloudGate(store, files);
    await editResidentName(store, GATE_PHONE, '101', 'ALICE EDITED');
    const portal = makeSynthPortal();
    await withFakeSidecar(portal, async (url, fake) => {
      fake.applyError = {
        code: 'CLOUD_STATE_CONFLICT',
        message: 'Portal changed before step 1',
        appliedSteps: [],
      };
      const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
      const transport = new DkCloudOverlayTransport(gate, makeDummyInner(files), {
        config: makeCloudConfig(url),
        store,
        client,
        decodeWorking: decodeS30,
        vocab: CAPTURED_VOCAB,
        pollIntervalMs: 5,
      });
      const plan = await transport.planSend({
        store,
        phone: GATE_PHONE,
        caps: CLOUD_CAPS,
        prefs: { tracker: { enabled: false, tracker1: false, tracker2: false } },
        prepareSend,
        decodeWorking: decodeS30,
      });
      let caughtOpId: string | undefined;
      await assert.rejects(
        () => transport.push(dummyReq, { files: plan.files, plan, actor: 'admin' }),
        (err: unknown) => {
          if (err instanceof DkCloudOperationError) {
            caughtOpId = err.operationId;
            return err.code === 'CLOUD_STATE_CONFLICT' && err.recovery === 'retry';
          }
          return false;
        },
      );
      const op = must(await getCloudOperation(store, must(caughtOpId)));
      assert.equal(op.status, 'conflict');
      assert.equal(op.errorDetail?.recovery, 'retry');
      assert.equal(fake.transmitCount, 0);
    });
  }),
);

test(
  'drift between preflight and apply with >=1 step yields CLOUD_PARTIAL_APPLY retry and sets portalReconcilePending',
  withStore(async (store) => {
    const files = synthFiles();
    const gate = await seedCloudGate(store, files);
    await editResidentName(store, GATE_PHONE, '101', 'ALICE EDITED');
    const portal = makeSynthPortal();
    await withFakeSidecar(portal, async (url, fake) => {
      fake.applyError = {
        code: 'CLOUD_PARTIAL_APPLY',
        message: 'Drifted at step 2',
        appliedSteps: [SAMPLE_APPLIED_STEP],
        details: { conflicts: [{ kind: 'resident', directoryCode: '101', fields: ['name'] }] },
      };
      const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
      const transport = new DkCloudOverlayTransport(gate, makeDummyInner(files), {
        config: makeCloudConfig(url),
        store,
        client,
        decodeWorking: decodeS30,
        vocab: CAPTURED_VOCAB,
        pollIntervalMs: 5,
      });
      const plan = await transport.planSend({
        store,
        phone: GATE_PHONE,
        caps: CLOUD_CAPS,
        prefs: { tracker: { enabled: false, tracker1: false, tracker2: false } },
        prepareSend,
        decodeWorking: decodeS30,
      });
      await assert.rejects(
        () => transport.push(dummyReq, { files: plan.files, plan, actor: 'admin' }),
        (err: unknown) =>
          err instanceof DkCloudOperationError &&
          err.code === 'CLOUD_PARTIAL_APPLY' &&
          err.recovery === 'retry' &&
          err.conflicts?.length === 1,
      );
      const pending = await getCloudPendingSendState(store, GATE_PHONE, ENTRY_ID, {
        overlayEnabled: true,
        supportsTracker: true,
        savedTracker: { enabled: false, tracker1: false, tracker2: false },
      });
      assert.equal(pending.portalReconcilePending, true);
      assert.equal(fake.transmitCount, 0);
    });
  }),
);

// --- 6. Tracker-only edit and second Tracker edit during a running send ---

test(
  'Tracker-only edit with unchanged board files is sendable and second Tracker edit mid-send stays pending',
  withStore(async (store) => {
    const files = synthFiles();
    const gate = await seedCloudGate(store, files);
    await setPrefs(store, GATE_PHONE, {
      tracker: { enabled: true, tracker1: true, tracker2: false },
    });
    assert.equal((await cacheStatus(store, GATE_PHONE)).edited, false);

    const portalBefore = makeSynthPortal({
      trackerEnabled: true,
      tracker1Enabled: true,
    });
    await withFakeSidecar(portalBefore, async (url) => {
      const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
      const transport = createDkCloudOverlayTransport(gate, makeDummyInner(files), {
        config: makeCloudConfig(url),
        store,
        client,
        decodeWorking: decodeS30,
        vocab: CAPTURED_VOCAB,
        pollIntervalMs: 5,
      });
      const plan = await transport.planSend({
        store,
        phone: GATE_PHONE,
        caps: CLOUD_CAPS,
        prefs: { tracker: { enabled: true, tracker1: true, tracker2: false } },
        prepareSend,
        decodeWorking: decodeS30,
      });
      assert.equal(plan.cloud?.nonBinaryPending, true);
      const pushed = await transport.push(dummyReq, { files: plan.files, plan, actor: 'admin' });
      const op = must(pushed.cloudOperation);

      await setPrefs(store, GATE_PHONE, {
        tracker: { enabled: true, tracker1: true, tracker2: true },
      });
      const settled = await settleS30({
        store,
        operation: op,
        expectedStatus: 'verifying',
        pulledFiles: files,
        modeEvidence: (f) => series30Adapter.directory.modeEvidence?.(f) ?? null,
        checkRoundTrip: (f, m) => series30Adapter.directory.checkRoundTrip(f, m),
      });
      assert.equal(settled.ok, true);
      const pendingAfter = await getCloudPendingSendState(store, GATE_PHONE, ENTRY_ID, {
        overlayEnabled: true,
        supportsTracker: true,
        savedTracker: { enabled: true, tracker1: true, tracker2: true },
      });
      assert.equal(pendingAfter.nonBinaryPending, true);
      assert.deepEqual(pendingAfter.lastVerifiedTracker, {
        enabled: true,
        tracker1: true,
        tracker2: false,
      });
    });
  }),
);

// --- 7. Concurrent edit saved while a send is running ---

test(
  'concurrent edit saved mid-send survives both verified match and held mismatch',
  withStore(async (store) => {
    const files = synthFiles();
    const otherFiles = synthFiles({ talkTime: '90' });
    await seedCloudGate(store, files);
    const portal = makeSynthPortal();

    const matchOpId = await seedOpAtStatus(store, files, portal, 'verifying');
    await editResidentName(store, GATE_PHONE, '101', 'MidSend Edit');
    const matched = await settleS30({
      store,
      operation: must(await getCloudOperation(store, matchOpId)),
      expectedStatus: 'verifying',
      pulledFiles: files,
      modeEvidence: (f) => series30Adapter.directory.modeEvidence?.(f) ?? null,
      checkRoundTrip: (f, m) => series30Adapter.directory.checkRoundTrip(f, m),
    });
    assert.equal(matched.ok, true);
    assert.equal((await cacheStatus(store, GATE_PHONE)).edited, true);
    const workAfterMatch = await readCacheFiles(store, GATE_PHONE);
    const nameAfterMatch = decodeWorking({
      names: workAfterMatch['names.bin']?.data ?? Buffer.alloc(0),
      phone: workAfterMatch['phone.bin']?.data ?? Buffer.alloc(0),
      cards: workAfterMatch['cards.bin']?.data ?? Buffer.alloc(0),
      areaCodeMode: 255,
    }).residents.find((r) => r.directoryCode === '101')?.name;
    assert.equal(nameAfterMatch, 'MidSend Edit');

    const mismatchOpId = await seedOpAtStatus(store, files, portal, 'verifying');
    const beforeBase = must(await readBaseFiles(store, GATE_PHONE));
    const held = await settleS30({
      store,
      operation: must(await getCloudOperation(store, mismatchOpId)),
      expectedStatus: 'verifying',
      pulledFiles: otherFiles,
      modeEvidence: (f) => series30Adapter.directory.modeEvidence?.(f) ?? null,
      checkRoundTrip: (f, m) => series30Adapter.directory.checkRoundTrip(f, m),
    });
    assert.equal(held.ok, false);
    assert.equal((await getCloudOperation(store, mismatchOpId))?.status, 'verify_mismatch');
    assert.equal((await cacheStatus(store, GATE_PHONE)).edited, true);
    assert.equal(
      must(await readBaseFiles(store, GATE_PHONE)).files['names.bin']?.equals(
        beforeBase.files['names.bin'] ?? Buffer.alloc(0),
      ),
      true,
    );
  }),
);

// --- 8. Failed round trip, layout change, and blank area-code tables at verification ---

test(
  'verification holds on failed round trip and area-code mode change, and resolves blank mode from frozen workingMode',
  withStore(async (store) => {
    const files = synthFiles();
    await seedCloudGate(store, files);
    const portal = makeSynthPortal();

    const rtOp = await seedOpAtStatus(store, files, portal, 'verifying');
    const rtRes = await settleS30({
      store,
      operation: must(await getCloudOperation(store, rtOp)),
      expectedStatus: 'verifying',
      pulledFiles: files,
      modeEvidence: () => 255,
      checkRoundTrip: () => ({ ok: false, problems: ['bad'] }),
    });
    assert.equal(rtRes.ok, false);
    assert.equal(rtRes.reason, 'round_trip_failed');

    const layoutOp = await seedOpAtStatus(store, files, portal, 'verifying', { workingMode: 255 });
    const layoutRes = await settleS30({
      store,
      operation: must(await getCloudOperation(store, layoutOp)),
      expectedStatus: 'verifying',
      pulledFiles: files,
      modeEvidence: () => 10,
      checkRoundTrip: (f, m) => series30Adapter.directory.checkRoundTrip(f, m),
    });
    assert.equal(layoutRes.ok, false);
    assert.equal(layoutRes.reason, 'area_code_mode_mismatch');

    // Without modeEvidence, settlement trusts the frozen workingMode proved at post-apply (no sidecar needed).
    const blankOp = await seedOpAtStatus(store, files, portal, 'verifying', { workingMode: 255 });
    const blankRes = await settleS30({
      store,
      operation: must(await getCloudOperation(store, blankOp)),
      expectedStatus: 'verifying',
      pulledFiles: files,
      modeEvidence: () => null,
      checkRoundTrip: (f, m) => series30Adapter.directory.checkRoundTrip(f, m),
    });
    assert.equal(blankRes.ok, true);
    assert.equal(blankRes.resolvedMode, 255);
  }),
);

// --- 9. Gate deletion during op + transmit_unknown settled by live startPull ---

test(
  'gate deletion cascades cleanly after fence expires and blocks during active fence',
  withStore(async (store) => {
    const files = synthFiles();
    const gate = await seedCloudGate(store, files);
    const lm = createLockManager({ store, siteNameOf: async () => 'Synthetic' });
    const futureOp = await seedOpAtStatus(store, files, makeSynthPortal(), 'applying', {
      fence: new Date(Date.now() + 60_000),
    });
    await assert.rejects(
      () => lm.withGateDelete(gate, async () => true),
      (err: unknown) =>
        err !== null &&
        typeof err === 'object' &&
        'code' in err &&
        err.code === 'CLOUD_OPERATION_FENCED',
    );
    await run(
      store,
      'UPDATE gate_cloud_operations SET account_fence_until = $2 WHERE operation_id = $1',
      [futureOp, new Date(Date.now() - 60_000).toISOString()],
    );
    await lm.withGateDelete(gate, async () => {
      await run(store, 'DELETE FROM managed_gates WHERE phone = $1', [GATE_PHONE]);
    });
    assert.equal(
      await one(store, 'SELECT 1 FROM gate_cloud_operations WHERE operation_id = $1', [futureOp]),
      undefined,
    );
  }),
);

// --- 10. Error codes, recovery, sanitized conflicts reaching GET /job, SSE, and POST /send 503 ---

test(
  'GET /send, POST /send 503 CLOUD_WEB_UNAVAILABLE, GET /job, and SSE events propagate cloud errors and sanitized conflicts',
  withStore(async (store) => {
    const files = synthFiles();
    const gate = await seedCloudGate(store, files);
    await editResidentName(store, GATE_PHONE, '101', 'ALICE EDITED');
    await setPrefs(store, GATE_PHONE, {
      tracker: { enabled: false, tracker1: false, tracker2: false },
    });
    const portal = makeSynthPortal();
    await withFakeSidecar(portal, async (url, fake) => {
      const tmpCfg = path.join(os.tmpdir(), `dk-cloud-test-${crypto.randomUUID()}.json`);
      fs.writeFileSync(tmpCfg, '{}', { mode: 0o600 });
      let config;
      try {
        config = loadConfig({
          file: tmpCfg,
          env: {
            CLOUD_SIDECAR_URL: url,
            CLOUD_SIDECAR_TOKEN: TEST_TOKEN,
            CLOUD_GRID_READ_TIMEOUT_MS: '5000',
            CLOUD_APPLY_TIMEOUT_MS: '5000',
            CLOUD_TRIGGER_TIMEOUT_MS: '2000',
          },
          args: [],
        });
      } finally {
        fs.rmSync(tmpCfg, { force: true });
      }
      const modules = createModules(
        { config, store, cameras: createCameraRunner(), mailer: null },
        () => 0,
      );
      const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
      const customJobs = createJobs({
        ...modules.context,
        ...modules.editing,
        ...modules.mail,
        ...modules.push,
        ...modules.snapshots,
        ...modules.webhooks,
        transportFor: (g) =>
          createDkCloudOverlayTransport(g, makeDummyInner(files), {
            config: makeCloudConfig(url),
            store,
            client,
            decodeWorking: decodeS30,
            vocab: CAPTURED_VOCAB,
            pollIntervalMs: 5,
          }),
      });
      try {
        const routes: Route[] = connectionsRoutes({ ...modules, jobs: customJobs });
        const findRoute = (method: string, routePath: string) =>
          must(routes.find((r) => r.method === method && r.pattern === routePath));

        const session = {
          tokenHash: 't',
          user: 'admin',
          gate: GATE_PHONE,
          mustChangePassword: false,
          strongAt: Date.now(),
          signedInAt: Date.now(),
          authClass: 'full' as const,
          oauthGrantId: null,
          oauthClientType: null,
          oauthOrigin: null,
        };

        const getSend = findRoute('GET', '/api/gates/:phone/send');
        const [previewStatus, previewBody] = (await getSend.handler({
          session,
          gate,
          body: {},
          params: { phone: GATE_PHONE },
          req: { query: {}, headers: {} } as never,
          reply: {} as never,
        })) as [number, Record<string, unknown>];
        assert.equal(previewStatus, 200);
        assert.equal(previewBody.nonBinaryPending, false);
        assert.equal(previewBody.portalReconcilePending, false);
        assert.match(String(previewBody.diffHash), /^[0-9a-f]{64}$/);
        assert.ok(
          Array.isArray(previewBody.changes) &&
            !previewBody.changes.some(
              (c: unknown) =>
                typeof c === 'object' && c !== null && 'key' in c && c.key === 'tracker',
            ),
        );

        fake.healthy = false;
        const postSend = findRoute('POST', '/api/gates/:phone/send');
        const [unavailStatus, unavailBody] = (await postSend.handler({
          session,
          gate,
          body: { confirm: true },
          params: { phone: GATE_PHONE },
          req: { query: {}, headers: {} } as never,
          reply: {} as never,
        })) as [number, Record<string, unknown>];
        assert.equal(unavailStatus, 503);
        assert.equal(unavailBody.code, 'CLOUD_WEB_UNAVAILABLE');

        fake.healthy = true;
        fake.preflightProjection = makeSynthPortal({
          overrides: {
            residents: [
              makePortalResident({
                id: 'res-101',
                directoryCode: '101',
                name: 'ALICE',
                areaCode: '',
                phone: '555-0100',
                entryCode: '',
                securityLevel: '01',
                elevatorRefno: '1',
                cards: [{ device: '00508', notes: '' }],
              }),
              makePortalResident({ id: 'res-991', directoryCode: '991', name: 'CONFLICT' }),
            ],
          },
        });
        const events: GateSseEvent[] = [];
        const done = Promise.withResolvers<void>();
        const unsub = modules.context.gateEvents.subscribe(GATE_PHONE, (ev) => {
          events.push(ev);
          if (ev.type === 'job' && (ev.job.state === 'failed' || ev.job.state === 'done')) {
            done.resolve();
          }
        });
        const [sendStatus] = (await postSend.handler({
          session,
          gate,
          body: { confirm: true },
          params: { phone: GATE_PHONE },
          req: { query: {}, headers: {} } as never,
          reply: {} as never,
        })) as [number, Record<string, unknown>];
        assert.equal(sendStatus, 202);
        await done.promise;
        unsub();
        const job = customJobs.publicJobFor(gate);
        assert.equal(job.state, 'failed');
        assert.equal(job.errorCode, 'CLOUD_STATE_CONFLICT');
        assert.equal(job.recovery, 'overwrite');
        assert.ok(job.conflicts && job.conflicts.length > 0);
        assert.equal('portalId' in (job.conflicts[0] ?? {}), false);
        assert.ok(
          events.some(
            (e) =>
              e.type === 'job' &&
              e.job.errorCode === 'CLOUD_STATE_CONFLICT' &&
              e.job.recovery === 'overwrite',
          ),
        );

        fake.preflightProjection = portal;
        fake.applyError = {
          code: 'CLOUD_PARTIAL_APPLY',
          message: 'Stopped at step 2',
          appliedSteps: [SAMPLE_APPLIED_STEP],
          details: { conflicts: [{ kind: 'resident', directoryCode: '101', fields: ['name'] }] },
        };
        const donePartial = Promise.withResolvers<void>();
        const unsub2 = modules.context.gateEvents.subscribe(GATE_PHONE, (ev) => {
          if (ev.type === 'job' && (ev.job.state === 'failed' || ev.job.state === 'done')) {
            donePartial.resolve();
          }
        });
        const [partialStatus] = (await postSend.handler({
          session,
          gate,
          body: { confirm: true },
          params: { phone: GATE_PHONE },
          req: { query: {}, headers: {} } as never,
          reply: {} as never,
        })) as [number, Record<string, unknown>];
        assert.equal(partialStatus, 202);
        await donePartial.promise;
        unsub2();
        const partialJob = customJobs.publicJobFor(gate);
        assert.equal(partialJob.errorCode, 'CLOUD_PARTIAL_APPLY');
        assert.equal(partialJob.recovery, 'retry');
        assert.equal(partialJob.conflicts?.length, 1);

        fake.applyError = null;
        fake.appliedProjection = makeSynthPortal({
          overrides: {
            residents: [
              makePortalResident({
                id: 'res-101',
                directoryCode: '101',
                name: 'ALICE EDITED',
                areaCode: '',
                phone: '555-0100',
                entryCode: '',
                securityLevel: '01',
                elevatorRefno: '1',
                cards: [{ device: '00508', notes: '' }],
              }),
            ],
          },
        });
        fake.transmitHttpError = { status: 500, code: 'INTERNAL_ERROR', message: 'Transmit error' };
        fake.return404OnCancel = true;
        const doneUnknown = Promise.withResolvers<void>();
        const unsub3 = modules.context.gateEvents.subscribe(GATE_PHONE, (ev) => {
          if (ev.type === 'job' && (ev.job.state === 'failed' || ev.job.state === 'done')) {
            doneUnknown.resolve();
          }
        });
        const [unknownStatus] = (await postSend.handler({
          session,
          gate,
          body: { confirm: true },
          params: { phone: GATE_PHONE },
          req: { query: {}, headers: {} } as never,
          reply: {} as never,
        })) as [number, Record<string, unknown>];
        assert.equal(unknownStatus, 202);
        await doneUnknown.promise;
        unsub3();
        const unknownJob = customJobs.publicJobFor(gate);
        assert.equal(unknownJob.errorCode, 'CLOUD_TRANSMIT_UNKNOWN');
        assert.equal(unknownJob.recovery, 'check_pull');
      } finally {
        await waitForAppIdle({ ...modules, jobs: customJobs });
      }
    });
  }),
);

test(
  'preflight failed/cancelled and projection read failure cancel cleanly with zero writes',
  withStore(async (store) => {
    const files = synthFiles();
    const gate = await seedCloudGate(store, files);
    await editResidentName(store, GATE_PHONE, '101', 'ALICE EDITED');
    const portal = makeSynthPortal();
    await withFakeSidecar(portal, async (url, fake) => {
      const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
      const transport = createDkCloudOverlayTransport(gate, makeDummyInner(files), {
        config: makeCloudConfig(url),
        store,
        client,
        decodeWorking: decodeS30,
        vocab: CAPTURED_VOCAB,
        pollIntervalMs: 5,
      });
      const plan = await transport.planSend({
        store,
        phone: GATE_PHONE,
        caps: CLOUD_CAPS,
        prefs: { tracker: { enabled: false, tracker1: false, tracker2: false } },
        prepareSend,
        decodeWorking: decodeS30,
      });

      fake.preflightError = {
        code: 'CLOUD_TRANSPORT_ERROR',
        message: 'Portal failed',
        conflicts: [
          { kind: 'resident', directoryCode: '101', fields: ['name'], portalId: 'secret' },
        ],
      };
      await assert.rejects(
        () => transport.push(dummyReq, { files: plan.files, plan, actor: 'admin' }),
        (err: unknown) =>
          err instanceof DkCloudOperationError &&
          err.code === 'CLOUD_STATE_CONFLICT' &&
          err.recovery === 'retry' &&
          err.conflicts?.length === 1,
      );

      fake.preflightError = null;
      fake.failPreflightProjection = true;
      await assert.rejects(
        () => transport.push(dummyReq, { files: plan.files, plan, actor: 'admin' }),
        (err: unknown) =>
          err instanceof DkCloudOperationError && err.code === 'CLOUD_STATE_CONFLICT',
      );

      fake.failPreflightProjection = false;
      fake.preflightProjection = makeSynthPortal({
        overrides: {
          residents: [
            makePortalResident({
              id: 'res-101',
              directoryCode: '101',
              name: 'ALICE',
              areaCode: '',
              phone: '555-0100',
              entryCode: '',
              securityLevel: '01',
              elevatorRefno: '1',
              cards: [{ device: '00508', notes: '' }],
            }),
            makePortalResident({ id: 'res-dup', directoryCode: '101', name: 'DUPLICATE' }),
          ],
        },
      });
      await assert.rejects(
        () =>
          transport.push(dummyReq, {
            files: plan.files,
            plan,
            actor: 'admin',
            forceOverwrite: true,
          }),
        (err: unknown) =>
          err instanceof DkCloudOperationError &&
          err.code === 'CLOUD_STATE_CONFLICT' &&
          err.recovery === 'repair_in_portal',
      );
      assert.equal(fake.transmitCount, 0);
    });
  }),
);

test(
  'apply HTTP errors, cancelled (0 vs >=1 steps), and applied projection failure map accurately',
  withStore(async (store) => {
    const files = synthFiles();
    const gate = await seedCloudGate(store, files);
    // One real edit, so the plan has a step to dispatch: only then can a later failure be a partial apply.
    await saveCacheFiles(store, GATE_PHONE, synthFiles({ talkTime: '90' }), 255);
    const portal = makeSynthPortal();
    await withFakeSidecar(portal, async (url, fake) => {
      fake.appliedProjection = {
        ...portal,
        systemInfo: { ...portal.systemInfo, talkTime: '1:30' },
      };
      const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
      const transport = createDkCloudOverlayTransport(gate, makeDummyInner(files), {
        config: makeCloudConfig(url),
        store,
        client,
        decodeWorking: decodeS30,
        vocab: CAPTURED_VOCAB,
        pollIntervalMs: 5,
      });
      const plan = await transport.planSend({
        store,
        phone: GATE_PHONE,
        caps: CLOUD_CAPS,
        prefs: { tracker: { enabled: false, tracker1: false, tracker2: false } },
        prepareSend,
        decodeWorking: decodeS30,
      });

      fake.applyHttpError = { status: 409, code: 'INVALID_PHASE', message: 'Conflict' };
      await assert.rejects(
        () => transport.push(dummyReq, { files: plan.files, plan, actor: 'admin' }),
        (err: unknown) =>
          err instanceof DkCloudOperationError &&
          err.code === 'CLOUD_STATE_CONFLICT' &&
          err.recovery === 'retry',
      );

      // Busy HTTP 503 when sidecar stayed in preflight_ready cancels with zero writes (never partial_apply).
      fake.applyHttpError = { status: 503, code: 'SIDECAR_BUSY', message: 'Busy' };
      await assert.rejects(
        () => transport.push(dummyReq, { files: plan.files, plan, actor: 'admin' }),
        (err: unknown) =>
          err instanceof DkCloudOperationError &&
          err.code === 'CLOUD_STATE_CONFLICT' &&
          err.recovery === 'retry',
      );

      fake.applyHttpError = null;
      fake.applyError = {
        code: 'CANCELLED',
        message: 'Cancelled',
        cancelled: true,
        appliedSteps: [],
      };
      await assert.rejects(
        () => transport.push(dummyReq, { files: plan.files, plan, actor: 'admin' }),
        (err: unknown) =>
          err instanceof DkCloudOperationError && err.code === 'CLOUD_STATE_CONFLICT',
      );

      fake.applyError = {
        code: 'CANCELLED',
        message: 'Cancelled',
        cancelled: true,
        appliedSteps: [SAMPLE_APPLIED_STEP],
      };
      await assert.rejects(
        () => transport.push(dummyReq, { files: plan.files, plan, actor: 'admin' }),
        (err: unknown) =>
          err instanceof DkCloudOperationError && err.code === 'CLOUD_PARTIAL_APPLY',
      );

      fake.applyError = null;
      fake.failAppliedProjection = true;
      await assert.rejects(
        () => transport.push(dummyReq, { files: plan.files, plan, actor: 'admin' }),
        (err: unknown) =>
          err instanceof DkCloudOperationError && err.code === 'CLOUD_PARTIAL_APPLY',
      );
      assert.equal(fake.transmitCount, 0);
    });
  }),
);

test(
  'transmit definite rejection, lost-state failure, and post-trigger failure map to partial_apply/transmit_unknown/verifying',
  withStore(async (store) => {
    const files = synthFiles();
    const gate = await seedCloudGate(store, files);
    // One real edit, so the plan has a step to dispatch: only then can a later failure be a partial apply.
    await saveCacheFiles(store, GATE_PHONE, synthFiles({ talkTime: '90' }), 255);
    const portal = makeSynthPortal();
    await withFakeSidecar(portal, async (url, fake) => {
      fake.appliedProjection = {
        ...portal,
        systemInfo: { ...portal.systemInfo, talkTime: '1:30' },
      };
      const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
      const transport = createDkCloudOverlayTransport(gate, makeDummyInner(files), {
        config: makeCloudConfig(url),
        store,
        client,
        decodeWorking: decodeS30,
        vocab: CAPTURED_VOCAB,
        pollIntervalMs: 5,
      });
      const plan = await transport.planSend({
        store,
        phone: GATE_PHONE,
        caps: CLOUD_CAPS,
        prefs: { tracker: { enabled: false, tracker1: false, tracker2: false } },
        prepareSend,
        decodeWorking: decodeS30,
      });

      fake.transmitHttpError = { status: 409, code: 'INVALID_PHASE', message: 'Mismatch' };
      await assert.rejects(
        () => transport.push(dummyReq, { files: plan.files, plan, actor: 'admin' }),
        (err: unknown) =>
          err instanceof DkCloudOperationError &&
          err.code === 'CLOUD_PARTIAL_APPLY' &&
          err.recovery === 'retry',
      );

      fake.transmitHttpError = null;
      fake.transmitError = { code: 'TIMEOUT', message: 'Pre-click timeout', sendTriggered: false };
      await assert.rejects(
        () => transport.push(dummyReq, { files: plan.files, plan, actor: 'admin' }),
        (err: unknown) =>
          err instanceof DkCloudOperationError &&
          err.code === 'CLOUD_PARTIAL_APPLY' &&
          err.recovery === 'retry',
      );

      fake.transmitError = { code: 'TIMEOUT', message: 'Wait failed', sendTriggered: true };
      const pushed = await transport.push(dummyReq, { files: plan.files, plan, actor: 'admin' });
      assert.equal(pushed.status, 'Verifying');
      assert.equal(must(pushed.cloudOperation).status, 'verifying');
      assert.match(pushed.transmitWarning ?? '', /result is unknown/);
      await run(store, 'UPDATE gate_cloud_operations SET status = $2 WHERE operation_id = $1', [
        must(pushed.operationId),
        'verified',
      ]);

      // Ambiguous HTTP 500 + lost sidecar state -> transmit_unknown.
      fake.transmitError = null;
      fake.transmitHttpError = { status: 500, code: 'INTERNAL_ERROR', message: 'Transmit error' };
      fake.return404OnCancel = true;
      await assert.rejects(
        () => transport.push(dummyReq, { files: plan.files, plan, actor: 'admin' }),
        (err: unknown) =>
          err instanceof DkCloudOperationError &&
          err.code === 'CLOUD_TRANSMIT_UNKNOWN' &&
          err.recovery === 'check_pull',
      );
    });
  }),
);

test(
  'live startPull job settles transmit_unknown on match via pull-send',
  withStore(async (store) => {
    const files = synthFiles();
    const gate = await seedCloudGate(store, files);
    const portal = makeSynthPortal();
    const tmpCfg = path.join(os.tmpdir(), `dk-cloud-pull-${crypto.randomUUID()}.json`);
    fs.writeFileSync(tmpCfg, '{}', { mode: 0o600 });
    let config;
    try {
      config = loadConfig({ file: tmpCfg, env: {}, args: [] });
    } finally {
      fs.rmSync(tmpCfg, { force: true });
    }
    const modules = createModules(
      { config, store, cameras: createCameraRunner(), mailer: null },
      () => 0,
    );
    const opId = await seedOpAtStatus(store, files, portal, 'verifying');
    await run(
      store,
      `UPDATE gate_cloud_operations SET status = 'transmit_unknown', non_binary_intent = '{}'::jsonb, account_fence_until = $2 WHERE operation_id = $1`,
      [opId, new Date(Date.now() - 60_000).toISOString()],
    );
    const customJobs = createJobs({
      ...modules.context,
      ...modules.editing,
      ...modules.mail,
      ...modules.push,
      ...modules.snapshots,
      ...modules.webhooks,
      transportFor: () => makeDummyInner(files),
    });
    try {
      const claim = await customJobs.acquireAccount(gate, { kind: 'pull' });
      const job = await customJobs.startPull(gate, 'residents', claim);
      assert.equal(job.state, 'done', job.error);
      assert.equal((await getCloudOperation(store, opId))?.status, 'verified');
    } finally {
      await waitForAppIdle({ ...modules, jobs: customJobs });
    }
  }),
);

test(
  'KK-4: pull-send reports when transmit_unknown cannot be saved while preserving pull error',
  withStore(async (store) => {
    const files = synthFiles();
    const gate = await seedCloudGate(store, files);
    const portal = makeSynthPortal();
    const tmpCfg = path.join(os.tmpdir(), `dk-cloud-pull-kk4-${crypto.randomUUID()}.json`);
    fs.writeFileSync(tmpCfg, '{}', { mode: 0o600 });
    let config;
    try {
      config = loadConfig({ file: tmpCfg, env: {}, args: [] });
    } finally {
      fs.rmSync(tmpCfg, { force: true });
    }
    const origQuery = store.db.query.bind(store.db);
    let failUnknownWrite = false;
    const faultStore: Store = {
      ...store,
      db: {
        ...store.db,
        query: (sql, params) => {
          if (
            failUnknownWrite &&
            typeof sql === 'string' &&
            sql.includes('UPDATE gate_cloud_operations') &&
            sql.includes("status = 'transmit_unknown'")
          ) {
            return Promise.reject(new Error('db write unavailable'));
          }
          return origQuery(sql, params);
        },
      },
    };
    const modules = createModules(
      { config, store: faultStore, cameras: createCameraRunner(), mailer: null },
      () => 0,
    );
    const pullErr = new Error('soap verification pull offline');
    let opId = '';
    await saveCacheFiles(store, GATE_PHONE, synthFiles({ facilityCode1: '111' }), 255);
    const prepared = await prepareSend(store, GATE_PHONE);
    const customJobs = createJobs({
      ...modules.context,
      ...modules.editing,
      ...modules.mail,
      ...modules.push,
      ...modules.snapshots,
      ...modules.webhooks,
      transportFor: () => ({
        ...makeDummyInner(files),
        push: async () => {
          opId = await seedOpAtStatus(store, files, portal, 'verifying');
          const op = must(await getCloudOperation(store, opId));
          return { status: 'Verifying', operationId: opId, cloudOperation: op };
        },
        pull: async () => {
          throw pullErr;
        },
      }),
    });
    try {
      failUnknownWrite = true;
      const claim = await customJobs.acquireAccount(gate, { send: true });
      const job = await customJobs.startSend(
        gate,
        {
          ...prepared,
          connType: gate.connType,
          preparedAt: new Date(),
          sendBlockers: [],
          counts: [0, 0],
          changes: [],
          sessionConfig: {
            siteName: '',
            memorySize: '1000',
            areaCodes: '255 Area Codes',
            antiPassBack: 'N',
            interface1816: 'N',
            dialDelay: '0',
            modelNumber: '1835',
            memPlus: 'Y',
          },
          diffHash: '0'.repeat(64),
        },
        claim,
      );
      assert.equal(job.state, 'failed');
      assert.match(job.error ?? '', /unknown result could not be saved/i);
      assert.equal((await getCloudOperation(store, opId))?.status, 'verifying');
    } finally {
      failUnknownWrite = false;
      await waitForAppIdle({ ...modules, jobs: customJobs });
    }
  }),
);

test(
  'retry after partial_apply uses real replay values: accepts applied prefix and rejects external drift with overwrite',
  withStore(async (store) => {
    const baseFiles = synthFiles();
    const workFiles = synthFiles({ facilityCode1: '111' });
    const gate = await seedCloudGate(store, baseFiles);
    await saveCacheFiles(store, GATE_PHONE, workFiles, 255);
    const portalBase = makeSynthPortal();
    const baseState = projectBoardToCloudState(
      {
        names: baseFiles['names.bin'],
        phone: baseFiles['phone.bin'],
        cards: baseFiles['cards.bin'],
        areaCodeMode: 255,
      },
      decodeS30(baseFiles, 255),
    );
    const workState = projectBoardToCloudState(
      {
        names: workFiles['names.bin'],
        phone: workFiles['phone.bin'],
        cards: workFiles['cards.bin'],
        areaCodeMode: 255,
      },
      decodeS30(workFiles, 255),
    );
    const realPlan = planCloudSteps(baseState, workState, portalBase, { vocab: CAPTURED_VOCAB });
    assert.equal(realPlan.blockers.length, 0);
    assert.ok(realPlan.steps.length >= 1);

    const partialId = crypto.randomUUID();
    const pastFence = new Date(Date.now() - 60_000);
    await createPreflightOperation(store, {
      operationId: partialId,
      phone: GATE_PHONE,
      accountLockKey: ACCOUNT_KEY,
      entrySystemId: ENTRY_ID,
      accountFenceUntil: pastFence,
      actor: 'admin',
      jobOrigin: 'web',
      baseMode: 255,
      workingMode: 255,
    });
    await beginApplying(store, {
      operationId: partialId,
      transferMode: 'full',
      accountFenceUntil: pastFence,
      preparedAt: new Date(),
      actor: 'admin',
      jobOrigin: 'web',
      baseMode: 255,
      workingMode: 255,
      nonBinaryIntent: null,
      stepPlan: realPlan.steps,
      baseFiles,
      workingFiles: workFiles,
      snapshot: { reason: 'pre_apply', projection: portalBase },
    });
    const firstStep = must(realPlan.steps[0]);
    await markPartialApply(store, partialId, {
      appliedSteps: [
        {
          stepId: firstStep.stepId,
          kind: firstStep.kind,
          status: 'applied',
          at: new Date().toISOString(),
        },
      ],
      evidenceComplete: true,
      errorCode: 'CLOUD_PARTIAL_APPLY',
      errorDetail: { recovery: 'retry' },
    });

    const portalAfterStep1 = makeSynthPortal({
      overrides: {
        facilityCodes: {
          enabled: false,
          codes: Array.from({ length: 10 }, (_, i) => ({
            index: i + 1,
            value: i === 0 ? '111' : '',
          })),
        },
      },
    });
    const portalExternalDrift = makeSynthPortal({
      overrides: {
        facilityCodes: {
          enabled: false,
          codes: Array.from({ length: 10 }, (_, i) => ({
            index: i + 1,
            value: i === 4 ? '123' : '',
          })),
        },
      },
    });

    await withFakeSidecar(portalExternalDrift, async (url, fake) => {
      const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
      const transport = createDkCloudOverlayTransport(gate, makeDummyInner(workFiles), {
        config: makeCloudConfig(url),
        store,
        client,
        decodeWorking: decodeS30,
        vocab: CAPTURED_VOCAB,
        pollIntervalMs: 5,
      });
      const plan = await transport.planSend({
        store,
        phone: GATE_PHONE,
        caps: CLOUD_CAPS,
        prefs: {},
        prepareSend,
        decodeWorking: decodeS30,
      });
      assert.equal(plan.cloud?.portalReconcilePending, true);

      // External drift on facilityCode5 must be rejected with overwrite, NEVER hidden by replay.
      await assert.rejects(
        () => transport.push(dummyReq, { files: plan.files, plan, actor: 'admin' }),
        (err: unknown) =>
          err instanceof DkCloudOperationError &&
          err.code === 'CLOUD_STATE_CONFLICT' &&
          err.recovery === 'overwrite',
      );

      // Portal matching our own applied step_plan prefix retries and succeeds cleanly.
      fake.preflightProjection = portalAfterStep1;
      fake.appliedProjection = portalAfterStep1;
      const pushed = await transport.push(dummyReq, { files: plan.files, plan, actor: 'admin' });
      assert.equal(must(pushed.cloudOperation).status, 'verifying');
      assert.equal(fake.transmitCount, 1);
    });
  }),
);

test(
  'scheduler tick during a held live send skips busy preflight_ready and verifying ops without cancelling or flipping them, then recovers once orphaned',
  withStore(async (store) => {
    const files = synthFiles();
    await seedCloudGate(store, files);
    const portal = makeSynthPortal();
    await withFakeSidecar(portal, async (url, fake) => {
      const tmpCfg = path.join(os.tmpdir(), `dk-cloud-sched-${crypto.randomUUID()}.json`);
      fs.writeFileSync(tmpCfg, '{}', { mode: 0o600 });
      let config;
      try {
        config = loadConfig({
          file: tmpCfg,
          env: {
            CLOUD_SIDECAR_URL: url,
            CLOUD_SIDECAR_TOKEN: TEST_TOKEN,
          },
          args: [],
        });
      } finally {
        fs.rmSync(tmpCfg, { force: true });
      }
      const modules = createModules(
        { config, store, cameras: createCameraRunner(), mailer: null },
        () => 0,
      );
      let soapPullCalls = 0;
      const customJobs = createJobs({
        ...modules.context,
        ...modules.editing,
        ...modules.mail,
        ...modules.push,
        ...modules.snapshots,
        ...modules.webhooks,
        transportFor: () => ({
          ...makeDummyInner(files),
          async pull() {
            soapPullCalls += 1;
            return { files };
          },
        }),
      });

      const preOpId = await seedOpAtStatus(store, files, portal, 'preflight', {
        fence: new Date(Date.now() + 60_000),
      });
      fake.ops.set(preOpId, {
        state: makeSidecarOperationState({
          operationId: preOpId,
          phase: 'preflight_ready',
          progress: { completed: 1, total: 1 },
        }),
        preflight: portal,
        commands: { preflight: 1 },
      });
      await run(
        store,
        `INSERT INTO gate_jobs (id, phone, lock_key, kind, state, locked_until, locked_by)
         VALUES ($1, $2, $3, 'send', 'running', now() + interval '5 minutes', 'other-worker')`,
        [crypto.randomUUID(), GATE_PHONE, ACCOUNT_KEY],
      );

      const idleTargets = { ...modules, jobs: customJobs };
      try {
        await customJobs.checkSchedules();
        await waitForAppIdle(idleTargets, { timeoutMs: 5_000 });
        assert.equal((await getCloudOperation(store, preOpId))?.status, 'preflight');
        assert.equal(fake.cancelCount, 0);

        await run(store, 'DELETE FROM gate_cloud_operations WHERE operation_id = $1', [preOpId]);
        const verOpId = await seedOpAtStatus(store, files, portal, 'verifying', {
          fence: new Date(Date.now() + 60_000),
        });
        await run(
          store,
          `UPDATE gate_cloud_operations SET transmit_completed = TRUE, evidence_complete = TRUE WHERE operation_id = $1`,
          [verOpId],
        );
        await customJobs.checkSchedules();
        await waitForAppIdle(idleTargets, { timeoutMs: 5_000 });
        assert.equal((await getCloudOperation(store, verOpId))?.status, 'verifying');
        assert.equal(soapPullCalls, 0);

        await run(store, 'DELETE FROM gate_jobs WHERE phone = $1', [GATE_PHONE]);
        await customJobs.checkSchedules();
        await waitForAppIdle(idleTargets, { timeoutMs: 5_000 });
        assert.equal((await getCloudOperation(store, verOpId))?.status, 'verified');
        assert.equal(soapPullCalls, 1);
        assert.equal(fake.transmitCount, 0);
      } finally {
        await waitForAppIdle(idleTargets);
      }
    });
  }),
);

test(
  'CC-12: jobsIdle and waitForAppIdle wait for post-event history and webhook writes before teardown',
  withStore(async (store) => {
    const files = synthFiles();
    const gate = await seedCloudGate(store, files);
    await run(
      store,
      `INSERT INTO webhooks (id, phone, name, url, secret, events, enabled, created_by, created_at)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, true, 'admin', now())`,
      [
        'wh-cc12',
        GATE_PHONE,
        'CC-12 Hook',
        'https://hooks.example.test/cc12',
        encrypt(store, 'synth-secret'),
        JSON.stringify(['pull.completed']),
      ],
    );
    const tmpCfg = path.join(os.tmpdir(), `dk-cloud-cc12-${crypto.randomUUID()}.json`);
    fs.writeFileSync(tmpCfg, '{}', { mode: 0o600 });
    let config;
    try {
      config = loadConfig({ file: tmpCfg, env: {}, args: [] });
    } finally {
      fs.rmSync(tmpCfg, { force: true });
    }
    const webhookCalls: string[] = [];
    const modules = createModules(
      {
        config,
        store,
        cameras: createCameraRunner(),
        mailer: null,
        webhookFetch: async (input) => {
          webhookCalls.push(
            typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
          );
          return new Response(null, { status: 204 });
        },
      },
      () => 0,
    );
    const customJobs = createJobs({
      ...modules.context,
      ...modules.editing,
      ...modules.mail,
      ...modules.push,
      ...modules.snapshots,
      ...modules.webhooks,
      transportFor: () => makeDummyInner(files),
    });

    const historyHold = holdQueryMatching(store, /^INSERT INTO history\b/);
    const webhookHold = holdQueryMatching(store, /INSERT INTO webhook_deliveries\b/);
    let idleAtDoneEvent: boolean | null = null;
    const doneEvent = Promise.withResolvers<void>();
    const unsub = modules.context.gateEvents.subscribe(GATE_PHONE, (ev) => {
      if (ev.type === 'job' && ev.job.state === 'done') {
        idleAtDoneEvent = customJobs.jobsIdle();
        doneEvent.resolve();
      }
    });
    let idleSettled = false;
    try {
      const claim = await customJobs.acquireAccount(gate, { kind: 'pull' });
      const jobPromise = customJobs.startPull(gate, 'residents', claim);
      await doneEvent.promise;
      assert.equal(idleAtDoneEvent, false, 'jobsIdle must stay false when done event fires');

      const idlePromise = waitForAppIdle({ ...modules, jobs: customJobs });
      void idlePromise.then(() => {
        idleSettled = true;
      });

      await Promise.all([historyHold.atQuery, webhookHold.atQuery]);
      assert.equal(customJobs.jobsIdle(), false, 'jobsIdle must stay false while history is held');
      assert.equal(idleSettled, false, 'waitForAppIdle must not settle while history is held');

      historyHold.release();
      const job = await jobPromise;
      assert.equal(job.state, 'done', job.error);
      assert.equal(
        customJobs.jobsIdle(),
        true,
        'jobsIdle becomes true synchronously once startPull resolves',
      );
      await Promise.resolve();
      assert.equal(
        idleSettled,
        false,
        'waitForAppIdle must still wait while webhook enqueue is held',
      );

      webhookHold.release();
      await idlePromise;
      assert.equal(idleSettled, true);

      const events = await listHistory(store, GATE_PHONE, 10);
      assert.ok(
        events.some(
          (e) => e.action === 'pull' && e.summary === 'Pulled residents' && e.result === 'done',
        ),
        'history row must be persisted before waitForAppIdle resolves',
      );
      const delivery = await one<{ status: string }>(
        store,
        'SELECT status FROM webhook_deliveries WHERE webhook_id = $1',
        ['wh-cc12'],
      );
      assert.equal(delivery?.status, 'sent');
      assert.deepEqual(webhookCalls, ['https://hooks.example.test/cc12']);
    } finally {
      unsub();
      historyHold.restore();
      webhookHold.restore();
      await waitForAppIdle({ ...modules, jobs: customJobs });
    }
  }),
);

test(
  'auto check-pull runs after transmitWarning: match verifies, mismatch reports warning without send-again, pull error marks transmit_unknown',
  withStore(async (store) => {
    const files = synthFiles();
    const gate = await seedCloudGate(store, files);
    const portal = makeSynthPortal();
    const tmpCfg = path.join(os.tmpdir(), `dk-cloud-warn-${crypto.randomUUID()}.json`);
    fs.writeFileSync(tmpCfg, '{}', { mode: 0o600 });
    let config;
    try {
      config = loadConfig({ file: tmpCfg, env: {}, args: [] });
    } finally {
      fs.rmSync(tmpCfg, { force: true });
    }
    const modules = createModules(
      { config, store, cameras: createCameraRunner(), mailer: null },
      () => 0,
    );
    const sessionConfig = {
      siteName: '',
      memorySize: '1000',
      areaCodes: '255 Area Codes',
      antiPassBack: 'N',
      interface1816: 'N',
      dialDelay: '0',
      modelNumber: '1835',
      memPlus: 'Y' as const,
    };

    const runCase = async (
      editName: string,
      warning: string,
      pullImpl: () => Promise<{ files: typeof files }>,
      opts?: { leaveBeforeChainNull?: boolean },
    ): Promise<{
      state: string;
      error?: string;
      errorCode?: string;
      recovery?: string;
      log: string[];
      opId: string;
    }> => {
      await run(store, 'DELETE FROM gate_cloud_operations WHERE phone = $1', [GATE_PHONE]);
      await editResidentName(store, GATE_PHONE, '101', editName);
      const prepared = await prepareSend(store, GATE_PHONE);
      let opId = '';
      const customJobs = createJobs({
        ...modules.context,
        ...modules.editing,
        ...modules.mail,
        ...modules.push,
        ...modules.snapshots,
        ...modules.webhooks,
        transportFor: () => ({
          ...makeDummyInner(files),
          push: async () => {
            opId = await seedOpAtStatus(store, prepared.storedFiles, portal, 'verifying');
            if (!opts?.leaveBeforeChainNull) {
              await run(
                store,
                'UPDATE gate_cloud_operations SET before_chain_tracker = $2::jsonb WHERE operation_id = $1',
                [opId, JSON.stringify({ enabled: false, tracker1: false, tracker2: false })],
              );
            }
            const op = must(await getCloudOperation(store, opId));
            return {
              status: 'Verifying',
              operationId: opId,
              cloudOperation: op,
              transmitWarning: warning,
            };
          },
          pull: async () => pullImpl(),
        }),
      });
      try {
        const claim = await customJobs.acquireAccount(gate, { send: true });
        await customJobs.startSend(
          gate,
          {
            ...prepared,
            connType: gate.connType,
            preparedAt: new Date(),
            sendBlockers: [],
            counts: [0, 0],
            changes: [],
            sessionConfig,
            diffHash: '0'.repeat(64),
          },
          claim,
        );
        await waitForAppIdle({ ...modules, jobs: customJobs });
        const pub = customJobs.publicJobFor(gate);
        return {
          state: pub.state,
          error: pub.error,
          errorCode: pub.errorCode,
          recovery: pub.recovery,
          log: pub.log,
          opId,
        };
      } finally {
        await waitForAppIdle({ ...modules, jobs: customJobs });
      }
    };

    const edited = await (async () => {
      await editResidentName(store, GATE_PHONE, '101', 'ALICE EDITED');
      const c = await readCacheFiles(store, GATE_PHONE);
      return {
        'names.bin': c['names.bin']?.data ?? Buffer.alloc(0),
        'phone.bin': c['phone.bin']?.data ?? Buffer.alloc(0),
        'cards.bin': c['cards.bin']?.data ?? Buffer.alloc(0),
      };
    })();

    // 1) Board matches -> succeeds and settles verified even with reported failure.
    const matched = await runCase(
      'ALICE EDITED',
      'DoorKing accepted the send, but reported it failed: Busy signal.',
      async () => ({ files: edited }),
    );
    assert.equal(matched.state, 'done');
    assert.ok(matched.log.some((l) => /Reading the gate to check\./.test(l)));
    assert.equal((await getCloudOperation(store, matched.opId))?.status, 'verified');

    // 2) Board differs -> fails with specific warning, no "send again", recovery check_pull.
    const mismatched = await runCase(
      'ALICE MISMATCH',
      'DoorKing accepted the send, but reported it failed: Busy signal.',
      async () => ({ files }),
    );
    assert.equal(mismatched.state, 'failed');
    assert.equal(mismatched.errorCode, 'CLOUD_PARTIAL_APPLY');
    assert.equal(mismatched.recovery, 'check_pull');
    assert.match(mismatched.error ?? '', /Busy signal/);
    assert.doesNotMatch(mismatched.error ?? '', /send again/i);

    // 3) Check pull itself fails -> transmit_unknown with check_pull and Do not send again / Pull residents.
    const pullFailed = await runCase(
      'ALICE PULLFAIL',
      'DoorKing accepted the send, but no final log entry arrived in time; the result is unknown.',
      async () => {
        throw new Error('Line busy');
      },
    );
    assert.equal(pullFailed.state, 'failed');
    assert.equal(pullFailed.errorCode, 'CLOUD_TRANSMIT_UNKNOWN');
    assert.equal(pullFailed.recovery, 'check_pull');
    assert.match(pullFailed.error ?? '', /result is unknown/);
    assert.match(pullFailed.error ?? '', /Do not send again/);
    assert.match(pullFailed.error ?? '', /Pull residents/);
    assert.equal((await getCloudOperation(store, pullFailed.opId))?.status, 'transmit_unknown');

    // 4) Matching binary pull with unproven Tracker preserves transmitWarning and avoids "send again".
    const trackerUnproven = await runCase(
      'ALICE TRACKER',
      'DoorKing accepted the send, but no final log entry arrived in time; the result is unknown.',
      async () => {
        const c = await readCacheFiles(store, GATE_PHONE);
        return {
          files: {
            'names.bin': c['names.bin']?.data ?? Buffer.alloc(0),
            'phone.bin': c['phone.bin']?.data ?? Buffer.alloc(0),
            'cards.bin': c['cards.bin']?.data ?? Buffer.alloc(0),
          },
        };
      },
      { leaveBeforeChainNull: true },
    );
    assert.equal(trackerUnproven.state, 'failed');
    assert.equal(trackerUnproven.errorCode, 'CLOUD_PARTIAL_APPLY');
    assert.equal(trackerUnproven.recovery, 'check_pull');
    assert.match(trackerUnproven.error ?? '', /result is unknown/);
    assert.match(trackerUnproven.error ?? '', /Tracker settings/);
    assert.doesNotMatch(trackerUnproven.error ?? '', /send again/i);
    assert.equal((await getCloudOperation(store, trackerUnproven.opId))?.status, 'verify_mismatch');
  }),
);

test(
  'unknown-end transmit keeps account fence when check pull fails',
  withStore(async (store) => {
    const files = synthFiles();
    const gate = await seedCloudGate(store, files);
    const portal = makeSynthPortal();
    const tmpCfg = path.join(os.tmpdir(), `dk-cloud-fence-${crypto.randomUUID()}.json`);
    fs.writeFileSync(tmpCfg, '{}', { mode: 0o600 });
    let config;
    try {
      config = loadConfig({ file: tmpCfg, env: {}, args: [] });
    } finally {
      fs.rmSync(tmpCfg, { force: true });
    }
    const modules = createModules(
      { config, store, cameras: createCameraRunner(), mailer: null },
      () => 0,
    );
    await editResidentName(store, GATE_PHONE, '101', 'UNKNOWN FENCE');
    const prepared = await prepareSend(store, GATE_PHONE);
    let opId = '';
    const futureFence = new Date(Date.now() + 15 * 60_000);
    const customJobs = createJobs({
      ...modules.context,
      ...modules.editing,
      ...modules.mail,
      ...modules.push,
      ...modules.snapshots,
      ...modules.webhooks,
      transportFor: () => ({
        ...makeDummyInner(files),
        push: async () => {
          opId = await seedOpAtStatus(store, prepared.storedFiles, portal, 'verifying', {
            fence: futureFence,
          });
          return {
            status: 'Verifying',
            operationId: opId,
            cloudOperation: must(await getCloudOperation(store, opId)),
            transmitWarning:
              'DoorKing accepted the send, but no final log entry arrived in time; the result is unknown.',
          };
        },
        pull: async () => {
          throw new Error('StartSessionSeries30: timeout');
        },
      }),
    });
    try {
      const claim = await customJobs.acquireAccount(gate, { send: true });
      await customJobs.startSend(
        gate,
        {
          ...prepared,
          connType: gate.connType,
          preparedAt: new Date(),
          sendBlockers: [],
          counts: [0, 0],
          changes: [],
          sessionConfig: {
            siteName: '',
            memorySize: '1000',
            areaCodes: '255 Area Codes',
            antiPassBack: 'N',
            interface1816: 'N',
            dialDelay: '0',
            modelNumber: '1835',
            memPlus: 'Y' as const,
          },
          diffHash: '0'.repeat(64),
        },
        claim,
        { jobOrigin: 'web' },
      );
      await waitForAppIdle({ ...modules, jobs: customJobs });
      const unknownOp = must(await getCloudOperation(store, opId));
      assert.equal(unknownOp.status, 'transmit_unknown');
      assert.ok(
        unknownOp.accountFenceUntil.getTime() > Date.now() + 60_000,
        'non-terminal/unmatched transmit must keep account fence on transmit_unknown',
      );
    } finally {
      await waitForAppIdle({ ...modules, jobs: customJobs });
    }
  }),
);

test(
  'connection failure shows unreachable-gate message, scrubs private address from non-admin job log, and allows resend after pull',
  withStore(async (store) => {
    const files = synthFiles();
    const gate = await seedCloudGate(store, files);
    const portal = makeSynthPortal();
    const tmpCfg = path.join(os.tmpdir(), `dk-cloud-conn-${crypto.randomUUID()}.json`);
    fs.writeFileSync(tmpCfg, '{}', { mode: 0o600 });
    let config;
    try {
      config = loadConfig({ file: tmpCfg, env: {}, args: [] });
    } finally {
      fs.rmSync(tmpCfg, { force: true });
    }
    const modules = createModules(
      { config, store, cameras: createCameraRunner(), mailer: null },
      () => 0,
    );
    const sessionConfig = {
      siteName: '',
      memorySize: '1000',
      areaCodes: '255 Area Codes',
      antiPassBack: 'N',
      interface1816: 'N',
      dialDelay: '0',
      modelNumber: '1835',
      memPlus: 'Y' as const,
    };

    await editResidentName(store, GATE_PHONE, '101', 'UPDATED NAME');
    const prepared = await prepareSend(store, GATE_PHONE);
    let opId = '';
    let pullReturnsOldData = false;
    const customJobs = createJobs({
      ...modules.context,
      ...modules.editing,
      ...modules.mail,
      ...modules.push,
      ...modules.snapshots,
      ...modules.webhooks,
      transportFor: () => ({
        ...makeDummyInner(files),
        push: async (_req, opts) => {
          opts.onStatus?.('192.0.2.1:2000 is not open');
          opts.onStatus?.('Session Complete: Failure (Connection)');
          opId = await seedOpAtStatus(store, prepared.storedFiles, portal, 'verifying', {
            fence: new Date(Date.now() + 15 * 60_000),
          });
          await run(
            store,
            'UPDATE gate_cloud_operations SET before_chain_tracker = $2::jsonb WHERE operation_id = $1',
            [opId, JSON.stringify({ enabled: false, tracker1: false, tracker2: false })],
          );
          const op = must(await getCloudOperation(store, opId));
          return {
            status: 'Verifying',
            operationId: opId,
            cloudOperation: op,
            transmitConnectionFailed: true,
            transmitTerminalRowEnded: true,
            transmitWarning:
              'DoorKing accepted the send, but reported it failed: Session Complete: Failure (Connection).',
          };
        },
        pull: async () => {
          if (!pullReturnsOldData) {
            throw new Error('StartSessionSeries30: Session Complete: Failure (Connection)');
          }
          return { files };
        },
      }),
    });

    try {
      const claim = await customJobs.acquireAccount(gate, { send: true });
      await customJobs.startSend(
        gate,
        {
          ...prepared,
          connType: gate.connType,
          preparedAt: new Date(),
          sendBlockers: [],
          counts: [0, 0],
          changes: [],
          sessionConfig,
          diffHash: '0'.repeat(64),
        },
        claim,
        { jobOrigin: 'web' },
      );
      await waitForAppIdle({ ...modules, jobs: customJobs });

      const adminView = customJobs.publicJobFor(gate, { isAdmin: true });
      const residentView = customJobs.publicJobFor(gate, { isAdmin: false });
      assert.equal(adminView.state, 'failed');
      assert.equal(
        adminView.error,
        'DoorKing could not reach the gate, so the change is probably not on the gate yet. It is saved in DK Cloud. When the gate can be reached again, click Pull residents. If the change is still pending then, send again.',
      );
      assert.equal(adminView.errorCode, 'CLOUD_TRANSMIT_UNKNOWN');
      assert.equal(adminView.recovery, 'check_pull');
      assert.equal(
        adminView.log.some((l) => l.includes('192.0.2.1:2000 is not open')),
        true,
      );
      assert.equal(
        residentView.log.some((l) => l.includes('192.0.2.1:2000')),
        false,
      );
      assert.equal(
        residentView.log.some((l) => l.includes('[gate address] is not open')),
        true,
      );
      const unknownOp = must(await getCloudOperation(store, opId));
      assert.equal(unknownOp.status, 'transmit_unknown');
      assert.ok(
        unknownOp.accountFenceUntil.getTime() <= Date.now(),
        'terminal matched row must release account fence on transmit_unknown',
      );

      // Once the gate is reachable again, Pull residents returning old data moves op to verify_mismatch.
      pullReturnsOldData = true;
      const pullClaim = await customJobs.acquireAccount(gate, { send: false });
      await customJobs.startPull(gate, 'residents', pullClaim, { jobOrigin: 'web' });
      await waitForAppIdle({ ...modules, jobs: customJobs });
      const pullView = customJobs.publicJobFor(gate, { isAdmin: true });
      assert.equal(pullView.state, 'failed');
      assert.equal(pullView.errorCode, 'CLOUD_PARTIAL_APPLY');
      assert.equal((await getCloudOperation(store, opId))?.status, 'verify_mismatch');

      // Next send shows no Tracker row and completes end to end (plan, push, verify).
      assert.equal(await getActiveGateOperation(store, GATE_PHONE), null);
      const pending = await getCloudPendingSendState(store, GATE_PHONE, ENTRY_ID, {
        overlayEnabled: true,
        supportsTracker: true,
        savedTracker: { enabled: false, tracker1: false, tracker2: false },
      });
      assert.equal(pending.portalReconcilePending, true);
      assert.equal(pending.nonBinaryPending, false);

      const portalAfter = makeSynthPortal({
        overrides: {
          residents: [
            makePortalResident({
              id: 'res-101',
              directoryCode: '101',
              name: 'UPDATED NAME',
              areaCode: '',
              phone: '555-0100',
              entryCode: '',
              securityLevel: '01',
              elevatorRefno: '1',
              cards: [{ device: '00508', notes: '' }],
            }),
          ],
        },
      });
      await withFakeSidecar(portal, async (url, fake) => {
        fake.appliedProjection = portalAfter;
        const transport = createDkCloudOverlayTransport(gate, makeDummyInner(files), {
          config: makeCloudConfig(url),
          store,
          client: createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN }),
          decodeWorking: decodeS30,
          vocab: CAPTURED_VOCAB,
          pollIntervalMs: 5,
        });
        const retryPlan = await transport.planSend({
          store,
          phone: GATE_PHONE,
          caps: CLOUD_CAPS,
          prefs: {},
          prepareSend,
          decodeWorking: decodeS30,
        });
        assert.equal(retryPlan.cloud?.nonBinaryPending, false);
        const retryPush = await transport.push(dummyReq, {
          files: retryPlan.files,
          plan: retryPlan,
          actor: 'admin',
        });
        const retryOp = must(retryPush.cloudOperation);
        assert.equal(retryOp.status, 'verifying');
        const settled = await settleCloudVerification({
          store,
          operation: retryOp,
          expectedStatus: 'verifying',
          pulledFiles: retryPlan.files,
          decodeWorking: decodeS30,
          modeEvidence: (f) => series30Adapter.directory.modeEvidence?.(f) ?? null,
          checkRoundTrip: (f, m) => series30Adapter.directory.checkRoundTrip(f, m),
          onVerified: async () => undefined,
          onHold: async () => undefined,
        });
        assert.equal(settled.ok, true);
        assert.equal((await getCloudOperation(store, retryOp.operationId))?.status, 'verified');
      });
    } finally {
      await waitForAppIdle({ ...modules, jobs: customJobs });
    }
  }),
);
