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
import { planCloudSteps, resolveTrackerTarget } from '../src/cloud-codec.ts';
import {
  beginApplying,
  createPreflightOperation,
  getActiveGateOperation,
  getCloudOperation,
  getCloudPendingSendState,
  listCloudSnapshots,
  loadOperationFiles,
  markPartialApply,
  markPreflightConflict,
  markTransmitPending,
  markTransmitting,
  recordAppliedSteps,
  settleFromEvidence,
} from '../src/cloud-operations.ts';
import { createCloudSidecarClient, portalProjectionSchema } from '../src/cloud-sidecar-client.ts';
import {
  PORTAL_LABELS,
  projectBoardToCloudState,
  trackerIntentFromPrefs,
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
import { GATE_DEFAULTS } from '../src/gate-pull.ts';
import { computeSendDiffHash, normalizeSessionConfig } from '../web/jobs/helpers.ts';
import { all, encrypt, one, run, type Store } from '../src/db.ts';
import { series30Adapter } from '../src/families/index.ts';
import { convertAreaCodeMode } from '../src/residents-edit.ts';
import { saveSchedule } from '../src/schedules.ts';
import { createMail } from '../web/mail.ts';
import {
  acceptSentPull,
  applyPull,
  cacheStatus,
  markTrackerZeroSent,
  prepareSend,
  readBaseFiles,
  readCacheFiles,
  reconcileTrackerOnSwitch,
  resetCache,
  resolveConflict,
  retireTrackerZeroSent,
  saveCacheFiles,
  writeCacheFiles,
} from '../src/gate-cache.ts';
import { getGate } from '../src/gate-list.ts';
import { buildSessionRequest, capabilitiesFor } from '../src/gate-pull.ts';
import { decodeWorking } from '../src/gate-state.ts';
import { markRerollsSynced } from '../src/portal.ts';
import { getPrefs, setPrefs } from '../src/prefs.ts';
import {
  DkCloudOperationError,
  DkCloudOverlayTransport,
  createDkCloudOverlayTransport,
  recoverCloudOperation,
  settleCloudVerification,
  type GateTransport,
  type SettleCloudVerificationInput,
} from '../src/transports/index.ts';
import type { AreaCodeMode, BoardFiles, DormantNote } from '../src/types.ts';
import { createCameraRunner } from '../index.ts';
import type { Gate, GateSseEvent } from '../web/context.ts';
import { createJobs } from '../web/jobs.ts';
import { createLockManager } from '../web/jobs/lock-manager.ts';
import { createModules } from '../web/modules.ts';
import { connectionsRoutes } from '../web/routes/connections.ts';
import { portalRoutes } from '../web/routes/portal.ts';
import { workingCopyRoutes } from '../web/routes/working-copy.ts';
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
  failPreflightCardNotes: boolean;
  preflightCount: number;
  applyCount: number;
  transmitCount: number;
  cancelCount: number;
  lastApplySteps: CloudStep[];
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
    failPreflightCardNotes: false,
    preflightCount: 0,
    applyCount: 0,
    transmitCount: 0,
    cancelCount: 0,
    lastApplySteps: [],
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
      if (job.phase === 'preflight_ready' && fake.failPreflightCardNotes) {
        return send(
          200,
          makeSidecarCardNotesResponse({
            operationId: opId,
            phase: job.phase,
            status: 'failed',
            completed: 0,
            total: job.owners.length,
            grantUntil: job.grantUntil,
            error: {
              code: 'CLOUD_INCOMPLETE_READ',
              message: 'Card notes read failed in preflight',
            },
          }),
        );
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
        fake.lastApplySteps = steps;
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
        retireTrackerZeroSent: (tx, id) => retireTrackerZeroSent(tx, GATE_PHONE, id),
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
        retireTrackerZeroSent: (tx, id) => retireTrackerZeroSent(tx, GATE_PHONE, id),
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
        retireTrackerZeroSent: (tx, id) => retireTrackerZeroSent(tx, GATE_PHONE, id),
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
        retireTrackerZeroSent: (tx, id) => retireTrackerZeroSent(tx, GATE_PHONE, id),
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
        retireTrackerZeroSent: (tx, id) => retireTrackerZeroSent(tx, GATE_PHONE, id),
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
        retireTrackerZeroSent: (tx, id) => retireTrackerZeroSent(tx, GATE_PHONE, id),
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
        retireTrackerZeroSent: (tx, id) => retireTrackerZeroSent(tx, GATE_PHONE, id),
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
      retireTrackerZeroSent: (tx, id) => retireTrackerZeroSent(tx, GATE_PHONE, id),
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
      retireTrackerZeroSent: (tx, id) => retireTrackerZeroSent(tx, GATE_PHONE, id),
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
        retireTrackerZeroSent: (tx, id) => retireTrackerZeroSent(tx, GATE_PHONE, id),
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
        retireTrackerZeroSent: (tx, id) => retireTrackerZeroSent(tx, GATE_PHONE, id),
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
    const files = synthFiles({ relay1Time: '0' });
    const gate = await seedCloudGate(store, files);
    await setPrefs(store, GATE_PHONE, {
      tracker: { enabled: true, tracker1: true, tracker2: false },
    });
    assert.equal((await cacheStatus(store, GATE_PHONE)).edited, false);

    const basePortal = makeSynthPortal({
      trackerEnabled: true,
      tracker1Enabled: true,
    });
    const portalBefore: PortalContent = {
      ...basePortal,
      relaysConfig: {
        ...basePortal.relaysConfig,
        relays: basePortal.relaysConfig.relays.map((r) =>
          r.index === 1 ? { ...r, time: '00' } : r,
        ),
      },
    };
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

    // 3) Check pull itself fails -> transmit_unknown with check_pull and Send again / Pull residents.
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
    assert.match(
      pullFailed.error ?? '',
      /Pull residents shows what the gate holds\. A later send reads the gate first\./,
    );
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
        'DoorKing could not reach the gate, so the change is probably not on the gate yet. It is saved in DK Cloud. Pull residents shows what the gate holds. A later send reads the gate first.',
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

      // Once the gate is reachable again, manual Pull residents returning old data settles op to verify_mismatch
      // and takes over the pulled board on the first try.
      pullReturnsOldData = true;
      const pullClaim = await customJobs.acquireAccount(gate, { send: false });
      await customJobs.startPull(gate, 'residents', pullClaim, { jobOrigin: 'web' });
      await waitForAppIdle({ ...modules, jobs: customJobs });
      const pullView = customJobs.publicJobFor(gate, { isAdmin: true });
      assert.equal(pullView.state, 'done', pullView.error);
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

test(
  'one-click send after transmit_unknown handles arrived, arrived-with-newer-edit, old-data, changed-preview, third states, unreachable, active fence, and manual verify_mismatch guard',
  withStore(async (store) => {
    const baseFiles = synthFiles();
    const portalBase = makeSynthPortal();
    const tmpCfg = path.join(os.tmpdir(), `dk-cloud-oneclick-${crypto.randomUUID()}.json`);
    fs.writeFileSync(tmpCfg, '{}', { mode: 0o600 });
    let config;
    try {
      config = loadConfig({ file: tmpCfg, env: {}, args: [] });
    } finally {
      fs.rmSync(tmpCfg, { force: true });
    }
    const seedUnknownOp = async (
      workingFiles: BoardFiles,
      opts: { fenceMs?: number; nonBinaryIntent?: Record<string, unknown> } = {},
    ): Promise<string> => {
      await run(store, 'DELETE FROM gate_cloud_operations WHERE phone = $1', [GATE_PHONE]);
      await saveCacheFiles(store, GATE_PHONE, baseFiles, 255);
      await applyPull(store, GATE_PHONE, baseFiles, 255);
      await saveCacheFiles(store, GATE_PHONE, workingFiles, 255);
      const opId = crypto.randomUUID();
      const fence = new Date(Date.now() + (opts.fenceMs ?? -60_000));
      await createPreflightOperation(store, {
        operationId: opId,
        phone: GATE_PHONE,
        accountLockKey: ACCOUNT_KEY,
        entrySystemId: ENTRY_ID,
        accountFenceUntil: fence,
        actor: 'admin',
        jobOrigin: 'web',
        baseMode: 255,
        workingMode: 255,
        nonBinaryIntent: null,
      });
      await beginApplying(store, {
        operationId: opId,
        transferMode: 'full',
        accountFenceUntil: fence,
        preparedAt: new Date(Date.now() - 5_000),
        actor: 'admin',
        jobOrigin: 'web',
        baseMode: 255,
        workingMode: 255,
        nonBinaryIntent: null,
        stepPlan: [],
        baseFiles,
        workingFiles,
        snapshot: { reason: 'pre_apply', projection: portalBase },
      });
      await markTransmitPending(store, opId, { accountFenceUntil: fence });
      await markTransmitting(store, opId);
      await run(
        store,
        `UPDATE gate_cloud_operations
         SET status = 'transmit_unknown',
             non_binary_intent = $2::jsonb,
             account_fence_until = $3
         WHERE operation_id = $1`,
        [opId, JSON.stringify(opts.nonBinaryIntent ?? {}), fence.toISOString()],
      );
      return opId;
    };

    const makeWorkingFiles = (name: string, talkTime?: string): BoardFiles => {
      const bufs = {
        names: Buffer.from(must(baseFiles['names.bin'])),
        phone: Buffer.from(must(baseFiles['phone.bin'])),
        cards: Buffer.from(must(baseFiles['cards.bin'])),
        areaCodeMode: 255 as const,
      };
      const updated = talkTime
        ? buffersToFiles(applyBoardSettings(bufs, { talkTime }))
        : buffersToFiles(bufs);
      const out = {
        names: must(updated['names.bin']),
        phone: must(updated['phone.bin']),
        cards: must(updated['cards.bin']),
        areaCodeMode: 255 as const,
      };
      writeResidentEntry(out, 0, {
        code: '101',
        name,
        phone: '5550100',
        sec: 1,
        elev: 1,
      });
      return buffersToFiles(out);
    };

    const makeBlankBoard = (): BoardFiles => {
      const bufs = {
        names: Buffer.from(must(baseFiles['names.bin'])),
        phone: Buffer.from(must(baseFiles['phone.bin'])),
        cards: Buffer.from(must(baseFiles['cards.bin'])),
        areaCodeMode: 255 as const,
      };
      bufs.cards.fill(0xff);
      bufs.phone.fill(0);
      return buffersToFiles(bufs);
    };

    const makeBadRoundTripBoard = (): BoardFiles => {
      const bufs = {
        names: Buffer.from(must(baseFiles['names.bin'])),
        phone: Buffer.from(must(baseFiles['phone.bin'])),
        cards: Buffer.from(must(baseFiles['cards.bin'])),
        areaCodeMode: 255 as const,
      };
      // Duplicate vendor 900's directory code onto resident 101 so checkRoundTrip fails.
      writeResidentEntry(bufs, 0, {
        code: '900',
        name: 'DUP CODE',
        phone: '5550100',
        sec: 1,
        elev: 1,
      });
      return buffersToFiles(bufs);
    };

    const hasErrorCode = (err: unknown, expected: string): boolean =>
      typeof err === 'object' && err !== null && 'code' in err && err.code === expected;

    const gate = await seedCloudGate(store, baseFiles);
    await setPrefs(store, GATE_PHONE, {
      tracker: { enabled: false, tracker1: false, tracker2: false },
    });

    const modules = createModules(
      { config, store, cameras: createCameraRunner(), mailer: null },
      () => 0,
    );

    const runOneClick = async (opts: {
      pullResult: BoardFiles | Error;
      pullAfterSend?: BoardFiles;
      onBeforeRePrepare?: () => Promise<void>;
      onBeforeVerify?: () => Promise<void>;
      sidecarUrl?: string;
    }) => {
      const counts = { apply: 0, transmit: 0 };
      let pullCalls = 0;
      const customJobs = createJobs({
        ...modules.context,
        ...modules.editing,
        ...modules.mail,
        ...modules.push,
        ...modules.snapshots,
        ...modules.webhooks,
        transportFor: (g) => {
          const inner: GateTransport = {
            ...makeDummyInner(baseFiles),
            pull: async () => {
              pullCalls += 1;
              if (opts.pullResult instanceof Error) throw opts.pullResult;
              if (pullCalls === 1 && opts.onBeforeRePrepare) {
                await opts.onBeforeRePrepare();
              }
              if (pullCalls === 2 && opts.onBeforeVerify) {
                await opts.onBeforeVerify();
              }
              return {
                files: pullCalls > 1 && opts.pullAfterSend ? opts.pullAfterSend : opts.pullResult,
              };
            },
            push: async () => {
              counts.apply += 1;
              counts.transmit += 1;
              throw new Error('push should not be called in stubbed test');
            },
          };
          const sidecarUrl = opts.sidecarUrl ?? 'http://127.0.0.1:1';
          return createDkCloudOverlayTransport(g, inner, {
            config: makeCloudConfig(sidecarUrl),
            store,
            client: createCloudSidecarClient({
              sidecarUrl,
              sidecarToken: TEST_TOKEN,
            }),
            decodeWorking: decodeS30,
            vocab: CAPTURED_VOCAB,
            pollIntervalMs: 5,
          });
        },
      });
      try {
        const claim = await customJobs.acquireAccount(gate, {
          send: true,
          allowTransmitUnknown: true,
        });
        let prepared: Awaited<ReturnType<typeof customJobs.prepareGateSend>>;
        try {
          prepared = await customJobs.prepareGateSend(gate);
        } catch (err) {
          customJobs.releaseAccount(claim);
          throw err;
        }
        await customJobs.startSend(gate, prepared, claim, { jobOrigin: 'web' });
        await waitForAppIdle({ ...modules, jobs: customJobs });
        return {
          job: customJobs.publicJobFor(gate, { isAdmin: true }),
          pullCalls,
          counts,
          prepared,
        };
      } finally {
        await waitForAppIdle({ ...modules, jobs: customJobs });
      }
    };

    const editedWorking = makeWorkingFiles('ONECLICK EDITED');
    const twoEditsWorking = makeWorkingFiles('ONECLICK EDITED', '2:00');
    const foreignEditBoard = makeWorkingFiles('FOREIGN EDIT');
    const blankBoard = makeBlankBoard();

    // 1. Account fence still active refuses with local retry time in plain words; default acquire refuses expired transmit_unknown.
    const fencedOpId = await seedUnknownOp(editedWorking, { fenceMs: 15 * 60_000 });
    const fencedJobs = createJobs({
      ...modules.context,
      ...modules.editing,
      ...modules.mail,
      ...modules.push,
      ...modules.snapshots,
      ...modules.webhooks,
      transportFor: (g) =>
        createDkCloudOverlayTransport(g, makeDummyInner(baseFiles), {
          config: makeCloudConfig('http://127.0.0.1:1'),
          store,
          client: createCloudSidecarClient({
            sidecarUrl: 'http://127.0.0.1:1',
            sidecarToken: TEST_TOKEN,
          }),
          decodeWorking: decodeS30,
          vocab: CAPTURED_VOCAB,
          pollIntervalMs: 5,
        }),
    });
    try {
      await assert.rejects(
        () => fencedJobs.acquireAccount(gate, { send: true, allowTransmitUnknown: true }),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.equal(hasErrorCode(err, 'CLOUD_OPERATION_FENCED'), true);
          assert.match(err.message, /Try again after .+\./);
          assert.doesNotMatch(err.message, /\bUTC\b/);
          return true;
        },
      );
      const fencedPreview = await fencedJobs.prepareGateSend(gate, { preview: true });
      assert.equal(fencedPreview.cloud?.checkGateFirst, true);
      assert.ok(
        typeof fencedPreview.cloud?.accountFenceUntil === 'string' &&
          !Number.isNaN(Date.parse(fencedPreview.cloud.accountFenceUntil)),
      );
      assert.equal(
        fencedPreview.sendBlockers.some((b) => b.code === 'CLOUD_OPERATION_FENCED'),
        true,
      );
      // Scheduled/unattended send (no allowTransmitUnknown) stays busy/refused while fenced and after expiry.
      assert.equal(await fencedJobs.accountBusy(gate, { send: true }), true);
      await run(
        store,
        'UPDATE gate_cloud_operations SET account_fence_until = $2 WHERE operation_id = $1',
        [fencedOpId, new Date(Date.now() - 60_000).toISOString()],
      );
      assert.equal(await fencedJobs.accountBusy(gate, { send: true }), true);
      await assert.rejects(
        () => fencedJobs.acquireAccount(gate, { send: true }),
        (err: unknown) => hasErrorCode(err, 'CLOUD_OPERATION_FENCED'),
      );
    } finally {
      await waitForAppIdle({ ...modules, jobs: fencedJobs });
    }

    // 2. Unreachable gate keeps transmit_unknown unchanged and distinguishes connection vs non-connection causes.
    const unreachOpId = await seedUnknownOp(editedWorking);
    const unreachRes = await runOneClick({
      pullResult: new Error('StartSessionSeries30: Session Complete: Failure (Connection)'),
    });
    assert.equal(unreachRes.job.state, 'failed');
    assert.equal(unreachRes.job.errorCode, 'CLOUD_TRANSMIT_UNKNOWN');
    assert.equal(unreachRes.job.recovery, 'check_pull');
    assert.match(unreachRes.job.error ?? '', /Could not reach the gate/);
    assert.equal(unreachRes.counts.apply, 0);
    assert.equal(unreachRes.counts.transmit, 0);
    assert.equal(
      unreachRes.job.log.some((l) => l.includes('Checking what the gate holds first.')),
      true,
    );
    assert.equal((await getCloudOperation(store, unreachOpId))?.status, 'transmit_unknown');

    const nonConnRes = await runOneClick({
      pullResult: new Error('Portal busy while reading directory'),
    });
    assert.equal(nonConnRes.job.state, 'failed');
    assert.equal(nonConnRes.job.errorCode, 'CLOUD_TRANSMIT_UNKNOWN');
    assert.equal(nonConnRes.job.recovery, 'check_pull');
    assert.doesNotMatch(nonConnRes.job.error ?? '', /Could not reach the gate/);
    assert.match(nonConnRes.job.error ?? '', /Portal busy while reading directory/);
    assert.match(
      nonConnRes.job.error ?? '',
      /Pull residents shows what the gate holds\. A later send reads the gate first\./,
    );
    assert.equal((await getCloudOperation(store, unreachOpId))?.status, 'transmit_unknown');

    // 2b. diffHash keeps pendingRepairOperationId, repair state, and repairTrackerTarget, while normalizing unknown <-> mismatch for the same op.
    const baseDiffInput = {
      files: editedWorking,
      baseFiles,
      mode: 255 as const,
      baseMode: 255 as const,
      gate,
      sessionConfig: normalizeSessionConfig(gate, {}, GATE_DEFAULTS, CLOUD_CAPS),
    };
    const hashUnknown = computeSendDiffHash(store.key, {
      ...baseDiffInput,
      cloud: {
        entrySystemId: ENTRY_ID,
        savedTracker: null,
        lastVerifiedTracker: null,
        pendingRepairOperationId: unreachOpId,
        latestWriterStatus: 'transmit_unknown',
        repairTrackerTarget: null,
        nonBinaryPending: false,
      },
    });
    const hashMismatch = computeSendDiffHash(store.key, {
      ...baseDiffInput,
      cloud: {
        entrySystemId: ENTRY_ID,
        savedTracker: null,
        lastVerifiedTracker: null,
        pendingRepairOperationId: unreachOpId,
        latestWriterStatus: 'verify_mismatch',
        repairTrackerTarget: null,
        nonBinaryPending: false,
      },
    });
    const hashDifferentOp = computeSendDiffHash(store.key, {
      ...baseDiffInput,
      cloud: {
        entrySystemId: ENTRY_ID,
        savedTracker: null,
        lastVerifiedTracker: null,
        pendingRepairOperationId: crypto.randomUUID(),
        latestWriterStatus: 'verify_mismatch',
        repairTrackerTarget: null,
        nonBinaryPending: false,
      },
    });
    const hashDifferentTracker = computeSendDiffHash(store.key, {
      ...baseDiffInput,
      cloud: {
        entrySystemId: ENTRY_ID,
        savedTracker: null,
        lastVerifiedTracker: null,
        pendingRepairOperationId: unreachOpId,
        latestWriterStatus: 'verify_mismatch',
        repairTrackerTarget: { enabled: true, tracker1: false, tracker2: false },
        nonBinaryPending: false,
      },
    });
    assert.equal(hashMismatch, hashUnknown);
    assert.notEqual(hashDifferentOp, hashUnknown);
    assert.notEqual(hashDifferentTracker, hashUnknown);

    // 3. Outcome 1a: gate holds prepared board, nothing else pending -> verified, done, own History outcome (no "sent").
    const arrivedOpId = await seedUnknownOp(editedWorking);
    await withFakeSidecar(portalBase, async (url, fake) => {
      const arrivedRes = await runOneClick({ pullResult: editedWorking, sidecarUrl: url });
      assert.equal(arrivedRes.job.state, 'done', arrivedRes.job.error);
      assert.equal(
        arrivedRes.job.log.some((l) => l.includes('Checking what the gate holds first.')),
        true,
      );
      assert.equal(
        arrivedRes.job.log.some((l) =>
          l.includes('Checked the last send: it had arrived. Nothing more to send.'),
        ),
        true,
      );
      assert.equal(fake.applyCount, 0);
      assert.equal(fake.transmitCount, 0);
      assert.equal((await getCloudOperation(store, arrivedOpId))?.status, 'verified');
      const history = await listHistory(store, GATE_PHONE);
      assert.equal(history[0]?.action, 'pull');
      assert.equal(history[0]?.summary, 'Checked the last send: it had arrived.');
    });

    // 4. Outcome 1b: gate holds prepared board, newer edit exists -> verified, stops with clear re-confirm message,
    // and records no failure mail, no send.failed webhook, and no "sent" History entry.
    const arrivedNewerOpId = await seedUnknownOp(editedWorking);
    await saveCacheFiles(store, GATE_PHONE, twoEditsWorking, 255);
    await withFakeSidecar(portalBase, async (url, fake) => {
      const sentWebhooks: string[] = [];
      const mailAlerts: string[] = [];
      const customJobs = createJobs({
        ...modules.context,
        ...modules.editing,
        ...modules.mail,
        gateAlert: async (_phone, subject) => {
          mailAlerts.push(subject);
          return { emailed: 0, pushed: 0 };
        },
        ...modules.push,
        ...modules.snapshots,
        ...modules.webhooks,
        emitWebhook: (_phone, event) => {
          sentWebhooks.push(event);
        },
        transportFor: (g) =>
          createDkCloudOverlayTransport(
            g,
            {
              ...makeDummyInner(baseFiles),
              pull: async () => ({ files: editedWorking }),
            },
            {
              config: makeCloudConfig(url),
              store,
              client: createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN }),
              decodeWorking: decodeS30,
              vocab: CAPTURED_VOCAB,
              pollIntervalMs: 5,
            },
          ),
      });
      const claim = await customJobs.acquireAccount(gate, {
        send: true,
        allowTransmitUnknown: true,
      });
      const prepared = await customJobs.prepareGateSend(gate);
      await customJobs.startSend(gate, prepared, claim, { jobOrigin: 'web' });
      await waitForAppIdle({ ...modules, jobs: customJobs });
      const job = customJobs.publicJobFor(gate, { isAdmin: true });
      assert.equal(job.state, 'failed');
      assert.equal(job.errorCode, 'CLOUD_STATE_CONFLICT');
      assert.equal(
        job.error,
        'The last send had arrived. Please check the remaining changes and press Send again.',
      );
      assert.equal(fake.applyCount, 0);
      assert.equal(fake.transmitCount, 0);
      assert.equal((await getCloudOperation(store, arrivedNewerOpId))?.status, 'verified');
      assert.deepEqual(mailAlerts, []);
      assert.equal(sentWebhooks.includes('send.failed'), false);
      assert.equal(sentWebhooks.includes('send.completed'), false);
      const history = await listHistory(store, GATE_PHONE);
      assert.equal(history[0]?.action, 'pull');
      assert.equal(history[0]?.result, 'done');
      assert.equal(
        history[0]?.summary,
        'Checked the last send: it had arrived. Remaining changes need confirmation.',
      );
    });

    // 5. Outcome 2: gate holds stored base (old data) -> diffHash stays valid across repair status change, continues full send.
    const portalAfter = makeSynthPortal({
      overrides: {
        residents: [
          makePortalResident({
            id: 'res-101',
            directoryCode: '101',
            name: 'ONECLICK EDITED',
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
    await withFakeSidecar(portalBase, async (url, fake) => {
      fake.appliedProjection = portalAfter;
      const oldDataOpId = await seedUnknownOp(editedWorking);
      const oldDataRes = await runOneClick({
        pullResult: baseFiles,
        sidecarUrl: url,
      });
      assert.equal(fake.applyCount, 1);
      assert.equal(fake.transmitCount, 1);
      assert.equal(
        oldDataRes.job.log.some((l) =>
          l.includes('The gate still holds the old data. Continuing with the send.'),
        ),
        true,
      );
      assert.notEqual((await getCloudOperation(store, oldDataOpId))?.status, 'transmit_unknown');
    });

    // 6. Outcome 2b: gate holds stored base, concurrent edit changes preview -> stops without sending and keeps transmit_unknown.
    const changedPreviewOpId = await seedUnknownOp(editedWorking);
    await withFakeSidecar(portalBase, async (url, fake) => {
      const changedPreviewRes = await runOneClick({
        pullResult: baseFiles,
        sidecarUrl: url,
        onBeforeRePrepare: async () => {
          await saveCacheFiles(store, GATE_PHONE, twoEditsWorking, 255);
        },
      });
      assert.equal(changedPreviewRes.job.state, 'failed');
      assert.match(changedPreviewRes.job.error ?? '', /preview|changed|review/i);
      assert.equal(fake.applyCount, 0);
      assert.equal(fake.transmitCount, 0);
      assert.equal(
        (await getCloudOperation(store, changedPreviewOpId))?.status,
        'transmit_unknown',
      );
    });

    // 7. Outcome 3a/3b/3c/3d: foreign edit, partly written board, blank board, and round-trip failure
    // stop with zero fake-sidecar writes, keeping op, base, and working copy unchanged.
    const badRoundTripBoard = makeBadRoundTripBoard();
    for (const [label, thirdBoard] of [
      ['foreign edit', foreignEditBoard],
      ['partly written board', editedWorking],
      ['blank board', blankBoard],
      ['round-trip failure', badRoundTripBoard],
    ] as const) {
      const targetWorking = label === 'partly written board' ? twoEditsWorking : editedWorking;
      const opId = await seedUnknownOp(targetWorking);
      const beforeBase = must(await readBaseFiles(store, GATE_PHONE));
      const beforeWork = must(await readCacheFiles(store, GATE_PHONE));
      await withFakeSidecar(portalBase, async (url, fake) => {
        const res = await runOneClick({ pullResult: thirdBoard, sidecarUrl: url });
        assert.equal(res.job.state, 'failed', `${label} must fail`);
        assert.equal(res.job.errorCode, 'CLOUD_PARTIAL_APPLY', `${label} code`);
        assert.equal(res.job.recovery, 'check_pull', `${label} recovery`);
        assert.equal(fake.applyCount, 0, `${label} must not apply on sidecar`);
        assert.equal(fake.transmitCount, 0, `${label} must not transmit on sidecar`);
        assert.equal((await getCloudOperation(store, opId))?.status, 'verify_mismatch');
        assert.equal(
          must(await readBaseFiles(store, GATE_PHONE)).files['names.bin']?.equals(
            must(beforeBase.files['names.bin']),
          ),
          true,
          `${label} must keep base unchanged`,
        );
        assert.equal(
          must(await readCacheFiles(store, GATE_PHONE))['names.bin']?.data.equals(
            must(beforeWork['names.bin']).data,
          ),
          true,
          `${label} must keep working copy unchanged`,
        );
      });
    }

    // 8. Positive retry after verify_mismatch: second fresh reading returns the sent board -> done, verified, nothing pending.
    const retryOpId = await seedUnknownOp(editedWorking);
    await run(
      store,
      `UPDATE gate_cloud_operations SET status = 'verify_mismatch' WHERE operation_id = $1`,
      [retryOpId],
    );
    await withFakeSidecar(portalBase, async (url, fake) => {
      assert.equal(await fencedJobs.accountBusy(gate, { send: true }), false);
      const retryPreview = await fencedJobs.prepareGateSend(gate, { preview: true });
      assert.equal(retryPreview.cloud?.checkGateFirst, true);
      const retryRes = await runOneClick({ pullResult: editedWorking, sidecarUrl: url });
      assert.equal(retryRes.job.state, 'done', retryRes.job.error);
      assert.equal(fake.applyCount, 0);
      assert.equal(fake.transmitCount, 0);
      assert.equal((await getCloudOperation(store, retryOpId))?.status, 'verified');
      const statusAfter = await cacheStatus(store, GATE_PHONE);
      assert.equal(statusAfter.edited, false);
      assert.equal(statusAfter.portalReconcilePending, false);
      assert.equal(statusAfter.nonBinaryPending, false);
      const history = await listHistory(store, GATE_PHONE);
      assert.equal(history[0]?.action, 'pull');
      assert.equal(history[0]?.summary, 'Checked the last send: it had arrived.');
    });

    // 9a. Recovery path after Send finds third state: Send settles transmit_unknown -> verify_mismatch immediately,
    // so the FIRST Pull residents returns the same foreign board, updates currentBase with normal conflict handling, and Send works.
    const makePullJobs = (url: string, pullBoard: BoardFiles) =>
      createJobs({
        ...modules.context,
        ...modules.editing,
        ...modules.mail,
        ...modules.push,
        ...modules.snapshots,
        ...modules.webhooks,
        transportFor: (g) =>
          createDkCloudOverlayTransport(
            g,
            {
              ...makeDummyInner(baseFiles),
              pull: async () => ({ files: pullBoard }),
            },
            {
              config: makeCloudConfig(url),
              store,
              client: createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN }),
              decodeWorking: decodeS30,
              vocab: CAPTURED_VOCAB,
              pollIntervalMs: 5,
            },
          ),
      });
    const recoveryOpId = await seedUnknownOp(editedWorking);
    await withFakeSidecar(portalBase, async (url, fake) => {
      const stopped = await runOneClick({ pullResult: foreignEditBoard, sidecarUrl: url });
      assert.equal(stopped.job.state, 'failed');
      assert.equal(fake.applyCount, 0);
      assert.equal(fake.transmitCount, 0);
      assert.equal((await getCloudOperation(store, recoveryOpId))?.status, 'verify_mismatch');

      // FIRST Pull residents with the SAME foreign board is a normal pull (sets currentBase and raises conflict).
      const pullJobs = makePullJobs(url, foreignEditBoard);
      const pullClaim = await pullJobs.acquireAccount(gate);
      await pullJobs.startPull(gate, 'residents', pullClaim);
      await waitForAppIdle({ ...modules, jobs: pullJobs });
      assert.equal(
        pullJobs.publicJobFor(gate, { isAdmin: true }).state,
        'done',
        pullJobs.publicJobFor(gate, { isAdmin: true }).error,
      );
      assert.equal(
        must(await readBaseFiles(store, GATE_PHONE)).files['names.bin']?.equals(
          must(foreignEditBoard['names.bin']),
        ),
        true,
      );

      // Resolve the conflict raised by taking over the foreign board, then send: fresh reading matches currentBase -> succeeds.
      const statusWithConflict = await cacheStatus(store, GATE_PHONE);
      assert.equal(statusWithConflict.conflicts.length, 1);
      for (const c of statusWithConflict.conflicts) {
        await resolveConflict(store, GATE_PHONE, { kind: c.kind, key: c.key, choice: 'mine' });
      }
      await saveCacheFiles(store, GATE_PHONE, editedWorking, 255);
      fake.appliedProjection = portalAfter;
      const afterPullRes = await runOneClick({
        pullResult: foreignEditBoard,
        pullAfterSend: editedWorking,
        sidecarUrl: url,
      });
      assert.equal(afterPullRes.job.state, 'done', afterPullRes.job.error);
      assert.equal(fake.applyCount, 1);
      assert.equal(fake.transmitCount, 1);
    });

    // 9b. A user's manual Pull residents meeting transmit_unknown with a foreign board takes it over on the FIRST try.
    const manualPullOpId = await seedUnknownOp(editedWorking);
    await withFakeSidecar(portalBase, async (url) => {
      const pullJobs = makePullJobs(url, foreignEditBoard);
      const pullClaim = await pullJobs.acquireAccount(gate);
      await pullJobs.startPull(gate, 'residents', pullClaim);
      await waitForAppIdle({ ...modules, jobs: pullJobs });
      assert.equal(
        pullJobs.publicJobFor(gate, { isAdmin: true }).state,
        'done',
        pullJobs.publicJobFor(gate, { isAdmin: true }).error,
      );
      assert.equal((await getCloudOperation(store, manualPullOpId))?.status, 'verify_mismatch');
      assert.equal(
        must(await readBaseFiles(store, GATE_PHONE)).files['names.bin']?.equals(
          must(foreignEditBoard['names.bin']),
        ),
        true,
      );
    });

    // 9c. A scheduled Pull residents meeting an expired transmit_unknown with a foreign board keeps holding.
    const scheduledPullOpId = await seedUnknownOp(editedWorking);
    const beforeSchedBase = must(await readBaseFiles(store, GATE_PHONE));
    const beforeSchedWork = must(await readCacheFiles(store, GATE_PHONE));
    await withFakeSidecar(portalBase, async (url) => {
      const schedPullJobs = makePullJobs(url, foreignEditBoard);
      const schedClaim = await schedPullJobs.acquireAccount(gate);
      await schedPullJobs.startPull(gate, 'residents', schedClaim, { scheduled: true });
      await waitForAppIdle({ ...modules, jobs: schedPullJobs });
      const schedJob = schedPullJobs.publicJobFor(gate, { isAdmin: true });
      assert.equal(schedJob.state, 'failed');
      assert.equal(schedJob.errorCode, 'CLOUD_PARTIAL_APPLY');
      assert.equal((await getCloudOperation(store, scheduledPullOpId))?.status, 'verify_mismatch');
      assert.equal(
        must(await readBaseFiles(store, GATE_PHONE)).files['names.bin']?.equals(
          must(beforeSchedBase.files['names.bin']),
        ),
        true,
      );
      assert.equal(
        must(await readCacheFiles(store, GATE_PHONE))['names.bin']?.data.equals(
          must(beforeSchedWork['names.bin']).data,
        ),
        true,
      );
    });

    // 10. Tracker-only retry after tracker_transmit_unproven verify_mismatch sends actual Tracker toggle steps.
    const withRelay1Zero = (files: BoardFiles): BoardFiles => {
      const names = Buffer.from(must(files['names.bin']));
      names[0x04] = 0;
      return { ...files, 'names.bin': names };
    };
    const withPortalRelay1Zero = (portal: PortalContent): PortalContent => ({
      ...portal,
      relaysConfig: {
        ...portal.relaysConfig,
        relays: portal.relaysConfig.relays.map((r) => (r.index === 1 ? { ...r, time: '00' } : r)),
      },
    });
    const baseFilesZero = withRelay1Zero(baseFiles);
    await setPrefs(store, GATE_PHONE, {
      tracker: { enabled: true, tracker1: true, tracker2: false },
    });
    const trackerRetryOpId = await seedUnknownOp(baseFilesZero, {
      nonBinaryIntent: { enabled: true, tracker1: true, tracker2: false },
    });
    // Keep raw relay 1 time ('7') in working copy so the derived zero stays pending before send.
    await saveCacheFiles(store, GATE_PHONE, baseFiles, 255);
    await run(
      store,
      `UPDATE gate_cloud_operations
       SET status = 'verify_mismatch',
           error_code = 'CLOUD_PARTIAL_APPLY',
           error_detail = '{"recovery":"retry","reason":"tracker_transmit_unproven"}'::jsonb
       WHERE operation_id = $1`,
      [trackerRetryOpId],
    );
    const pendingBeforeCase10 = await cacheStatus(store, GATE_PHONE);
    assert.equal(pendingBeforeCase10.edited, true);
    assert.equal(pendingBeforeCase10.nonBinaryPending, true);
    await withFakeSidecar(portalBase, async (url, fake) => {
      fake.appliedProjection = withPortalRelay1Zero(
        makeSynthPortal({
          trackerEnabled: true,
          tracker1Enabled: true,
        }),
      );
      const trackerRes = await runOneClick({
        pullResult: baseFiles,
        pullAfterSend: baseFilesZero,
        sidecarUrl: url,
      });
      assert.equal(trackerRes.job.state, 'done', trackerRes.job.error);
      assert.equal(fake.applyCount, 1);
      assert.equal(fake.transmitCount, 1);
      assert.equal(
        fake.lastApplySteps.some(
          (s) => s.kind === 'update_relays' && s.options?.tracker1Enabled === true,
        ),
        true,
        `expected Tracker toggle step, got ${fake.lastApplySteps.map((s) => s.kind).join(', ')}`,
      );
      const afterTracker = await cacheStatus(store, GATE_PHONE);
      assert.equal(afterTracker.nonBinaryPending, false);
    });

    // 11. transmit_unknown + old data + newer working-copy edit keeps replay context, carried notes, and before-chain Tracker value.
    await setPrefs(store, GATE_PHONE, {
      tracker: { enabled: false, tracker1: false, tracker2: false },
    });
    const secondEditWorking = makeWorkingFiles('SECOND EDIT');
    const firstPlan = planCloudSteps(
      projectBoardToCloudState(
        {
          names: must(baseFiles['names.bin']),
          phone: must(baseFiles['phone.bin']),
          cards: must(baseFiles['cards.bin']),
          areaCodeMode: 255,
        },
        decodeS30(baseFiles, 255),
        { tracker: { enabled: false, tracker1: false, tracker2: false } },
      ),
      projectBoardToCloudState(
        {
          names: must(editedWorking['names.bin']),
          phone: must(editedWorking['phone.bin']),
          cards: must(editedWorking['cards.bin']),
          areaCodeMode: 255,
        },
        decodeS30(editedWorking, 255),
        { tracker: { enabled: false, tracker1: false, tracker2: false } },
      ),
      portalBase,
      {
        vocab: CAPTURED_VOCAB,
        trackerTarget: { enabled: false, tracker1: false, tracker2: false },
      },
    );
    const replayOpId = await seedUnknownOp(editedWorking);
    await saveCacheFiles(store, GATE_PHONE, secondEditWorking, 255);
    const beforeChain = { enabled: true, tracker1: true, tracker2: false };
    const carriedNotes = {
      owners: { '101': 'KEEP OWNER NOTE' },
      devices: { '00508': 'KEEP CARD NOTE' },
    };
    const interruptedDeleteSteps: CloudStep[] = [
      { stepId: 'del-1', kind: 'delete_resident', directoryCode: '101' },
    ];
    await run(
      store,
      `UPDATE gate_cloud_operations
       SET step_plan = $2::jsonb,
           applied_steps = $3::jsonb,
           carried_notes = $4::jsonb,
           before_chain_tracker = $5::jsonb,
           evidence_complete = TRUE,
           apply_completed = TRUE
       WHERE operation_id = $1`,
      [
        replayOpId,
        JSON.stringify(interruptedDeleteSteps),
        JSON.stringify([
          {
            stepId: 'del-1',
            kind: 'delete_resident',
            status: 'applied',
            at: new Date().toISOString(),
          },
        ]),
        JSON.stringify(carriedNotes),
        JSON.stringify(beforeChain),
      ],
    );
    // Simulate an interrupted delete of resident 101 on the live portal so carriedNotes must restore both notes.
    const portalFirstEdit = makeSynthPortal({
      overrides: {
        residents: [],
      },
    });
    const portalSecondEdit = makeSynthPortal({
      overrides: {
        residents: [
          makePortalResident({
            id: 'res-101',
            directoryCode: '101',
            name: 'SECOND EDIT',
            areaCode: '',
            phone: '555-0100',
            entryCode: '',
            securityLevel: '01',
            elevatorRefno: '1',
            notes: 'KEEP OWNER NOTE',
            cards: [{ device: '00508', notes: 'KEEP CARD NOTE' }],
          }),
        ],
      },
    });
    await withFakeSidecar(portalFirstEdit, async (url, fake) => {
      fake.appliedProjection = portalSecondEdit;
      const replayJobs = createJobs({
        ...modules.context,
        ...modules.editing,
        ...modules.mail,
        ...modules.push,
        ...modules.snapshots,
        ...modules.webhooks,
        transportFor: (g) =>
          createDkCloudOverlayTransport(g, makeDummyInner(baseFiles), {
            config: makeCloudConfig(url),
            store,
            client: createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN }),
            decodeWorking: decodeS30,
            vocab: CAPTURED_VOCAB,
            pollIntervalMs: 5,
          }),
      });
      const replayPreview = await replayJobs.prepareGateSend(gate, { preview: true });
      assert.equal(replayPreview.cloud?.pendingRepairOperationId, replayOpId);
      assert.deepEqual(replayPreview.cloud?.repairTrackerTarget, beforeChain);
      await waitForAppIdle({ ...modules, jobs: replayJobs });

      let carriedOnNewOp: unknown = null;
      let beforeChainOnNewOp: unknown = null;
      const replayRes = await runOneClick({
        pullResult: baseFiles,
        pullAfterSend: secondEditWorking,
        onBeforeVerify: async () => {
          const active = await getActiveGateOperation(store, GATE_PHONE);
          carriedOnNewOp = active?.carriedNotes ?? null;
          beforeChainOnNewOp = active?.beforeChainTracker ?? null;
        },
        sidecarUrl: url,
      });
      assert.equal(replayRes.job.state, 'done', replayRes.job.error);
      assert.equal(fake.applyCount, 1);
      assert.equal(fake.transmitCount, 1);
      assert.deepEqual(carriedOnNewOp, {
        owners: { '101': 'KEEP OWNER NOTE', '900': 'vendor note' },
        devices: { '00508': 'KEEP CARD NOTE' },
      });
      assert.deepEqual(beforeChainOnNewOp, beforeChain);
      assert.equal((await getCloudOperation(store, replayOpId))?.status, 'verify_mismatch');
    });

    // 12. Two-lookup separation: unresolved gate transmission (a) vs newer partial_apply portal writer (b).
    await setPrefs(store, GATE_PHONE, {
      tracker: { enabled: false, tracker1: false, tracker2: false },
    });
    // 12a. partial_apply with NO open transmission does not require checkGateFirst.
    await run(store, 'DELETE FROM gate_cloud_operations WHERE phone = $1', [GATE_PHONE]);
    await saveCacheFiles(store, GATE_PHONE, baseFiles, 255);
    await applyPull(store, GATE_PHONE, baseFiles, 255);
    await saveCacheFiles(store, GATE_PHONE, editedWorking, 255);
    const soloPartialId = crypto.randomUUID();
    const pastFence = new Date(Date.now() - 60_000);
    await createPreflightOperation(store, {
      operationId: soloPartialId,
      phone: GATE_PHONE,
      accountLockKey: ACCOUNT_KEY,
      entrySystemId: ENTRY_ID,
      accountFenceUntil: pastFence,
      actor: 'admin',
      jobOrigin: 'web',
      baseMode: 255,
      workingMode: 255,
      nonBinaryIntent: null,
    });
    await beginApplying(store, {
      operationId: soloPartialId,
      transferMode: 'full',
      accountFenceUntil: pastFence,
      preparedAt: new Date(Date.now() - 5_000),
      actor: 'admin',
      jobOrigin: 'web',
      baseMode: 255,
      workingMode: 255,
      nonBinaryIntent: null,
      stepPlan: firstPlan.steps,
      baseFiles,
      workingFiles: editedWorking,
      snapshot: { reason: 'pre_apply', projection: portalBase },
    });
    await markPartialApply(store, soloPartialId, { errorCode: 'CLOUD_PARTIAL_APPLY' });
    const soloPreview = await fencedJobs.prepareGateSend(gate, { preview: true });
    assert.equal(Boolean(soloPreview.cloud?.checkGateFirst), false);

    // 12b. Older verify_mismatch (a) + newer partial_apply (b):
    // read-first is required using (a), replay context uses (b), and resolving (a) late does NOT close or prune (b).
    const olderTxId = await seedUnknownOp(editedWorking);
    await run(
      store,
      `UPDATE gate_cloud_operations SET status = 'verify_mismatch', created_at = now() - interval '10 minutes' WHERE operation_id = $1`,
      [olderTxId],
    );
    const newerPartialId = crypto.randomUUID();
    await createPreflightOperation(store, {
      operationId: newerPartialId,
      phone: GATE_PHONE,
      accountLockKey: ACCOUNT_KEY,
      entrySystemId: ENTRY_ID,
      accountFenceUntil: pastFence,
      actor: 'admin',
      jobOrigin: 'web',
      baseMode: 255,
      workingMode: 255,
      nonBinaryIntent: null,
    });
    await beginApplying(store, {
      operationId: newerPartialId,
      transferMode: 'full',
      accountFenceUntil: pastFence,
      preparedAt: new Date(Date.now() - 2_000),
      actor: 'admin',
      jobOrigin: 'web',
      baseMode: 255,
      workingMode: 255,
      nonBinaryIntent: null,
      stepPlan: firstPlan.steps,
      baseFiles,
      workingFiles: twoEditsWorking,
      snapshot: { reason: 'pre_apply', projection: portalBase },
    });
    await run(
      store,
      `UPDATE gate_cloud_operations
       SET carried_notes = $2::jsonb,
           before_chain_tracker = $3::jsonb
       WHERE operation_id = $1`,
      [newerPartialId, JSON.stringify(carriedNotes), JSON.stringify(beforeChain)],
    );
    await markPartialApply(store, newerPartialId, { errorCode: 'CLOUD_PARTIAL_APPLY' });

    await withFakeSidecar(portalBase, async (url, fake) => {
      const combinedPreview = await fencedJobs.prepareGateSend(gate, { preview: true });
      assert.equal(combinedPreview.cloud?.checkGateFirst, true);
      assert.equal(combinedPreview.cloud?.pendingRepairOperationId, newerPartialId);

      // Foreign board stops without touching (a) or (b).
      const foreignStop = await runOneClick({ pullResult: foreignEditBoard, sidecarUrl: url });
      assert.equal(foreignStop.job.state, 'failed');
      assert.equal(foreignStop.job.errorCode, 'CLOUD_PARTIAL_APPLY');
      assert.equal(foreignStop.job.recovery, 'check_pull');
      assert.equal(fake.applyCount, 0);
      assert.equal(fake.transmitCount, 0);
      assert.equal((await getCloudOperation(store, newerPartialId))?.status, 'partial_apply');

      // Old transfer arrives late (matches (a)'s prepared board): resolves (a) to verified, leaves (b) intact and unpruned.
      const lateArrived = await runOneClick({ pullResult: editedWorking, sidecarUrl: url });
      assert.equal(lateArrived.job.state, 'failed');
      assert.equal(
        lateArrived.job.error,
        'The last send had arrived. Please check the remaining changes and press Send again.',
      );
      assert.equal(fake.applyCount, 0);
      assert.equal(fake.transmitCount, 0);
      assert.equal((await getCloudOperation(store, olderTxId))?.status, 'verified');
      const newerAfter = await getCloudOperation(store, newerPartialId);
      assert.equal(newerAfter?.status, 'partial_apply');
      assert.ok((newerAfter?.stepPlan.length ?? 0) > 0, 'newer partial_apply stepPlan kept');
      assert.deepEqual(newerAfter?.carriedNotes, carriedNotes);
      assert.deepEqual(newerAfter?.beforeChainTracker, beforeChain);
      const newerFiles = await loadOperationFiles(store, newerPartialId, 'working');
      assert.ok(Buffer.isBuffer(newerFiles['names.bin']), 'newer partial_apply files kept');
    });

    // 13. boardWaitingForUser lifecycle: Send finds third state -> two scheduled pulls hold (base & working unchanged)
    // -> manual pull takes over and clears boardWaitingForUser in the same TX -> next scheduled pull succeeds normally.
    await run(store, 'DELETE FROM gate_cloud_operations WHERE phone = $1', [GATE_PHONE]);
    await saveCacheFiles(store, GATE_PHONE, baseFiles, 255);
    await applyPull(store, GATE_PHONE, baseFiles, 255);
    await saveCacheFiles(store, GATE_PHONE, editedWorking, 255);
    const waitingOpId = await seedUnknownOp(editedWorking);
    await withFakeSidecar(portalBase, async (url) => {
      const sendStop = await runOneClick({ pullResult: foreignEditBoard, sidecarUrl: url });
      assert.equal(sendStop.job.state, 'failed');
      assert.equal(sendStop.job.errorCode, 'CLOUD_PARTIAL_APPLY');
      const afterStop = await getCloudOperation(store, waitingOpId);
      assert.equal(afterStop?.status, 'verify_mismatch');
      assert.equal(afterStop?.errorDetail?.boardWaitingForUser, true);

      const baseAfterStop = must(await readBaseFiles(store, GATE_PHONE));
      const workAfterStop = must(await readCacheFiles(store, GATE_PHONE));
      // Two consecutive scheduled pulls keep holding with base and working unchanged.
      for (let attempt = 1; attempt <= 2; attempt++) {
        const spJobs = makePullJobs(url, foreignEditBoard);
        const spClaim = await spJobs.acquireAccount(gate);
        await spJobs.startPull(gate, 'residents', spClaim, { scheduled: true });
        await waitForAppIdle({ ...modules, jobs: spJobs });
        const spJob = spJobs.publicJobFor(gate, { isAdmin: true });
        assert.equal(spJob.state, 'failed', `scheduled pull #${attempt} must hold`);
        assert.equal(spJob.errorCode, 'CLOUD_PARTIAL_APPLY');
        assert.equal(
          (await getCloudOperation(store, waitingOpId))?.errorDetail?.boardWaitingForUser,
          true,
        );
        assert.equal(
          must(await readBaseFiles(store, GATE_PHONE)).files['names.bin']?.equals(
            must(baseAfterStop.files['names.bin']),
          ),
          true,
        );
        assert.equal(
          must(await readCacheFiles(store, GATE_PHONE))['names.bin']?.data.equals(
            must(workAfterStop['names.bin']).data,
          ),
          true,
        );
      }

      // Manual pull takes over and clears boardWaitingForUser atomically.
      const manualJobs = makePullJobs(url, foreignEditBoard);
      const manualClaim = await manualJobs.acquireAccount(gate);
      await manualJobs.startPull(gate, 'residents', manualClaim);
      await waitForAppIdle({ ...modules, jobs: manualJobs });
      assert.equal(manualJobs.publicJobFor(gate, { isAdmin: true }).state, 'done');
      assert.equal(
        (await getCloudOperation(store, waitingOpId))?.errorDetail?.boardWaitingForUser,
        undefined,
      );

      // Next scheduled pull runs normally and succeeds.
      const nextSchedJobs = makePullJobs(url, foreignEditBoard);
      const nextSchedClaim = await nextSchedJobs.acquireAccount(gate);
      await nextSchedJobs.startPull(gate, 'residents', nextSchedClaim, { scheduled: true });
      await waitForAppIdle({ ...modules, jobs: nextSchedJobs });
      assert.equal(
        nextSchedJobs.publicJobFor(gate, { isAdmin: true }).state,
        'done',
        nextSchedJobs.publicJobFor(gate, { isAdmin: true }).error,
      );

      // Resolve the takeover conflict, then run a Send that finds a DIFFERENT foreign board
      // while still verify_mismatch: it must re-set boardWaitingForUser so the next scheduled pull holds.
      const sec13Status = await cacheStatus(store, GATE_PHONE);
      for (const c of sec13Status.conflicts) {
        await resolveConflict(store, GATE_PHONE, { kind: c.kind, key: c.key, choice: 'mine' });
      }
      const secondForeignBoard = makeWorkingFiles('SECOND FOREIGN');
      const secondForeignRes = await runOneClick({
        pullResult: secondForeignBoard,
        sidecarUrl: url,
      });
      assert.equal(secondForeignRes.job.state, 'failed');
      assert.equal(secondForeignRes.job.errorCode, 'CLOUD_PARTIAL_APPLY');
      assert.equal(
        (await getCloudOperation(store, waitingOpId))?.errorDetail?.boardWaitingForUser,
        true,
      );
      const heldAgainJobs = makePullJobs(url, secondForeignBoard);
      const heldAgainClaim = await heldAgainJobs.acquireAccount(gate);
      await heldAgainJobs.startPull(gate, 'residents', heldAgainClaim, { scheduled: true });
      await waitForAppIdle({ ...modules, jobs: heldAgainJobs });
      const heldAgainJob = heldAgainJobs.publicJobFor(gate, { isAdmin: true });
      assert.equal(heldAgainJob.state, 'failed');
      assert.equal(heldAgainJob.errorCode, 'CLOUD_PARTIAL_APPLY');
      assert.equal(
        must(await readBaseFiles(store, GATE_PHONE)).files['names.bin']?.equals(
          must(foreignEditBoard['names.bin']),
        ),
        true,
      );
    });

    // 14. Real code-only sequence with zero stored 'pulled' files:
    // resident + Tracker send ends unknown -> first reading foreign/old (settled by code, not SQL) ->
    // prepared board arrives -> Send settles tracker_transmit_unproven -> next Send toggles Tracker.
    const editedWorkingZero = withRelay1Zero(editedWorking);
    await setPrefs(store, GATE_PHONE, {
      tracker: { enabled: true, tracker1: true, tracker2: false },
    });
    const seqOpId = await seedUnknownOp(editedWorkingZero, {
      nonBinaryIntent: { enabled: true, tracker1: true, tracker2: false },
    });
    // Restore raw relay 1 time ('7') in working copy so the derived zero stays pending.
    await saveCacheFiles(store, GATE_PHONE, editedWorking, 255);
    assert.equal((await cacheStatus(store, GATE_PHONE)).edited, true);
    await run(
      store,
      `UPDATE gate_cloud_operations
       SET step_plan = $2::jsonb
       WHERE operation_id = $1`,
      [
        seqOpId,
        JSON.stringify([
          {
            stepId: 'trk-1',
            kind: 'update_relays',
            relays: [],
            options: { trackerEnabled: true, tracker1Enabled: true, tracker2Enabled: false },
          },
        ]),
      ],
    );
    await withFakeSidecar(portalBase, async (url, fake) => {
      // First reading is foreign -> settled to verify_mismatch via real Send code (no 'pulled' row).
      const foreignRes = await runOneClick({ pullResult: foreignEditBoard, sidecarUrl: url });
      assert.equal(foreignRes.job.state, 'failed');
      assert.equal((await getCloudOperation(store, seqOpId))?.status, 'verify_mismatch');
      const pulledRows1 = await one<{ n: string }>(
        store,
        `SELECT COUNT(*)::text AS n FROM gate_cloud_operation_files WHERE operation_id = $1 AND role = 'pulled'`,
        [seqOpId],
      );
      assert.equal(Number(pulledRows1?.n ?? '0'), 0);

      // Stale check pull still reading raw '7' is rejected as foreign (not matching effective zero).
      const staleRawRes = await runOneClick({
        pullResult: editedWorking,
        sidecarUrl: url,
      });
      assert.equal(staleRawRes.job.state, 'failed');
      assert.equal(
        (await getCloudOperation(store, seqOpId))?.errorDetail?.reason,
        'state_mismatch',
      );

      // Prepared board (with effective zero) arrives -> Send settles tracker_transmit_unproven (still zero 'pulled' rows).
      const trackerUnprovenRes = await runOneClick({
        pullResult: editedWorkingZero,
        sidecarUrl: url,
      });
      assert.equal(trackerUnprovenRes.job.state, 'failed');
      assert.equal(trackerUnprovenRes.job.errorCode, 'CLOUD_PARTIAL_APPLY');
      assert.equal(trackerUnprovenRes.job.recovery, 'retry');
      assert.equal(
        (await getCloudOperation(store, seqOpId))?.errorDetail?.reason,
        'tracker_transmit_unproven',
      );
      assert.equal(
        (await getCloudOperation(store, seqOpId))?.errorDetail?.boardWaitingForUser,
        undefined,
      );
      const pulledRows2 = await one<{ n: string }>(
        store,
        `SELECT COUNT(*)::text AS n FROM gate_cloud_operation_files WHERE operation_id = $1 AND role = 'pulled'`,
        [seqOpId],
      );
      assert.equal(Number(pulledRows2?.n ?? '0'), 0);

      // Foreign Send under tracker_transmit_unproven sets boardWaitingForUser while preserving reason;
      // scheduled Pull must hold, and manual Pull clears boardWaitingForUser without losing reason.
      const trackerForeignRes = await runOneClick({
        pullResult: foreignEditBoard,
        sidecarUrl: url,
      });
      assert.equal(trackerForeignRes.job.state, 'failed');
      assert.equal(trackerForeignRes.job.errorCode, 'CLOUD_PARTIAL_APPLY');
      assert.equal(
        (await getCloudOperation(store, seqOpId))?.errorDetail?.reason,
        'tracker_transmit_unproven',
      );
      assert.equal(
        (await getCloudOperation(store, seqOpId))?.errorDetail?.boardWaitingForUser,
        true,
      );
      const tSchedJobs = makePullJobs(url, foreignEditBoard);
      const tSchedClaim = await tSchedJobs.acquireAccount(gate);
      await tSchedJobs.startPull(gate, 'residents', tSchedClaim, { scheduled: true });
      await waitForAppIdle({ ...modules, jobs: tSchedJobs });
      assert.equal(tSchedJobs.publicJobFor(gate, { isAdmin: true }).state, 'failed');
      assert.equal(
        must(await readBaseFiles(store, GATE_PHONE)).files['names.bin']?.equals(
          must(editedWorkingZero['names.bin']),
        ),
        true,
      );
      const tManualJobs = makePullJobs(url, editedWorkingZero);
      const tManualClaim = await tManualJobs.acquireAccount(gate);
      await tManualJobs.startPull(gate, 'residents', tManualClaim);
      await waitForAppIdle({ ...modules, jobs: tManualJobs });
      assert.equal(tManualJobs.publicJobFor(gate, { isAdmin: true }).state, 'done');
      assert.equal(
        (await getCloudOperation(store, seqOpId))?.errorDetail?.boardWaitingForUser,
        undefined,
      );
      assert.equal(
        (await getCloudOperation(store, seqOpId))?.errorDetail?.reason,
        'tracker_transmit_unproven',
      );

      // Next Send matches currentBase (= editedWorkingZero) and sends the real Tracker toggle step.
      fake.preflightProjection = portalAfter;
      fake.appliedProjection = withPortalRelay1Zero(
        makeSynthPortal({
          trackerEnabled: true,
          tracker1Enabled: true,
          overrides: {
            residents: [
              makePortalResident({
                id: 'res-101',
                directoryCode: '101',
                name: 'ONECLICK EDITED',
                areaCode: '',
                phone: '555-0100',
                entryCode: '',
                securityLevel: '01',
                elevatorRefno: '1',
                cards: [{ device: '00508', notes: '' }],
              }),
            ],
          },
        }),
      );
      const finalTrackerRes = await runOneClick({
        pullResult: editedWorkingZero,
        pullAfterSend: editedWorkingZero,
        sidecarUrl: url,
      });
      assert.equal(finalTrackerRes.job.state, 'done', finalTrackerRes.job.error);
      assert.equal(fake.applyCount, 1);
      assert.equal(fake.transmitCount, 1);
      assert.equal(
        fake.lastApplySteps.some(
          (s) => s.kind === 'update_relays' && s.options?.tracker1Enabled === true,
        ),
        true,
      );
      assert.equal((await cacheStatus(store, GATE_PHONE)).nonBinaryPending, false);
    });

    // 15. Area-code mode on takeover: base mode 255, send with mode 10 ends unknown, old board (mode 255),
    // manual pull first -> base stays mode 255 and all unsent edits are kept.
    await setPrefs(store, GATE_PHONE, {
      tracker: { enabled: false, tracker1: false, tracker2: false },
    });
    const mode10Bufs = convertAreaCodeMode(makeSynthBuffers({ talkTime: '2:00' }), 10);
    const mode10Files = buffersToFiles(mode10Bufs);
    await run(store, 'DELETE FROM gate_cloud_operations WHERE phone = $1', [GATE_PHONE]);
    await saveCacheFiles(store, GATE_PHONE, baseFiles, 255);
    await applyPull(store, GATE_PHONE, baseFiles, 255);
    await saveCacheFiles(store, GATE_PHONE, mode10Files, 10);
    const modeOpId = crypto.randomUUID();
    const pastModeFence = new Date(Date.now() - 60_000);
    await createPreflightOperation(store, {
      operationId: modeOpId,
      phone: GATE_PHONE,
      accountLockKey: ACCOUNT_KEY,
      entrySystemId: ENTRY_ID,
      accountFenceUntil: pastModeFence,
      actor: 'admin',
      jobOrigin: 'web',
      baseMode: 255,
      workingMode: 10,
      nonBinaryIntent: null,
    });
    await beginApplying(store, {
      operationId: modeOpId,
      transferMode: 'full',
      accountFenceUntil: pastModeFence,
      preparedAt: new Date(Date.now() - 5_000),
      actor: 'admin',
      jobOrigin: 'web',
      baseMode: 255,
      workingMode: 10,
      nonBinaryIntent: null,
      stepPlan: [],
      baseFiles,
      workingFiles: mode10Files,
      snapshot: { reason: 'pre_apply', projection: portalBase },
    });
    await markTransmitPending(store, modeOpId, { accountFenceUntil: pastModeFence });
    await markTransmitting(store, modeOpId);
    await run(
      store,
      `UPDATE gate_cloud_operations SET status = 'transmit_unknown', account_fence_until = $2 WHERE operation_id = $1`,
      [modeOpId, pastModeFence.toISOString()],
    );
    await withFakeSidecar(portalBase, async (url) => {
      const modePullJobs = makePullJobs(url, baseFiles);
      const modePullClaim = await modePullJobs.acquireAccount(gate);
      await modePullJobs.startPull(gate, 'residents', modePullClaim);
      await waitForAppIdle({ ...modules, jobs: modePullJobs });
      assert.equal(modePullJobs.publicJobFor(gate, { isAdmin: true }).state, 'done');
      const baseAfterModePull = must(await readBaseFiles(store, GATE_PHONE));
      assert.equal(baseAfterModePull.mode, 255);
      const statusAfterModePull = await cacheStatus(store, GATE_PHONE);
      assert.equal(statusAfterModePull.edited, true);
    });

    // 16. Public sendResult is set to earlierSendArrivedChangesLeft on verified_needs_confirmation.
    const ncOpId = await seedUnknownOp(editedWorking);
    await saveCacheFiles(store, GATE_PHONE, twoEditsWorking, 255);
    await withFakeSidecar(portalBase, async (url) => {
      const ncJobs = createJobs({
        ...modules.context,
        ...modules.editing,
        ...modules.mail,
        ...modules.push,
        ...modules.snapshots,
        ...modules.webhooks,
        transportFor: (g) =>
          createDkCloudOverlayTransport(
            g,
            {
              ...makeDummyInner(baseFiles),
              pull: async () => ({ files: editedWorking }),
            },
            {
              config: makeCloudConfig(url),
              store,
              client: createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN }),
              decodeWorking: decodeS30,
              vocab: CAPTURED_VOCAB,
              pollIntervalMs: 5,
            },
          ),
      });
      const ncClaim = await ncJobs.acquireAccount(gate, {
        send: true,
        allowTransmitUnknown: true,
      });
      const ncPrepared = await ncJobs.prepareGateSend(gate);
      const ncJob = await ncJobs.startSend(gate, ncPrepared, ncClaim, { scheduled: true });
      await waitForAppIdle({ ...modules, jobs: ncJobs });
      assert.equal(ncJob.sendResult, 'earlierSendArrivedChangesLeft');
      assert.equal(
        ncJobs.publicJobFor(gate, { isAdmin: true }).sendResult,
        'earlierSendArrivedChangesLeft',
      );
      assert.equal((await getCloudOperation(store, ncOpId))?.status, 'verified');
    });

    // 17. Scheduled sends with boardWaitingForUser verify_mismatch go through startSend directly:
    // (a) old board transmits; (b) foreign board fails honestly with zero writes and zero transmit.
    const makeSchedJobs = (url: string, pullFirst: BoardFiles, pullSecond?: BoardFiles) => {
      let calls = 0;
      return createJobs({
        ...modules.context,
        ...modules.editing,
        ...modules.mail,
        ...modules.push,
        ...modules.snapshots,
        ...modules.webhooks,
        transportFor: (g) =>
          createDkCloudOverlayTransport(
            g,
            {
              ...makeDummyInner(baseFiles),
              pull: async () => {
                calls += 1;
                return { files: calls > 1 && pullSecond ? pullSecond : pullFirst };
              },
            },
            {
              config: makeCloudConfig(url),
              store,
              client: createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN }),
              decodeWorking: decodeS30,
              vocab: CAPTURED_VOCAB,
              pollIntervalMs: 5,
            },
          ),
      });
    };
    // (17a) Old board on gate -> scheduled send transmits and finishes done.
    const schOldOpId = await seedUnknownOp(editedWorking);
    await run(
      store,
      `UPDATE gate_cloud_operations
       SET status = 'verify_mismatch',
           error_code = 'CLOUD_PARTIAL_APPLY',
           error_detail = '{"recovery":"check_pull","reason":"third_state","boardWaitingForUser":true}'::jsonb
       WHERE operation_id = $1`,
      [schOldOpId],
    );
    const schOld = must(
      await saveSchedule(store, GATE_PHONE, 'admin', {
        days: [0, 1, 2, 3, 4, 5, 6],
        time: '00:00',
        actions: ['send'],
        enabled: true,
      }),
    );
    await withFakeSidecar(portalBase, async (url, fake) => {
      fake.appliedProjection = portalAfter;
      const sj = makeSchedJobs(url, baseFiles, editedWorking);
      await sj.queueSchedule(schOld);
      await waitForAppIdle({ ...modules, jobs: sj });
      assert.equal(fake.applyCount, 1);
      assert.equal(fake.transmitCount, 1);
      const row = await one<{ last_result: string | null; last_error: string | null }>(
        store,
        'SELECT last_result, last_error FROM schedules WHERE id = $1',
        [schOld.id],
      );
      assert.equal(row?.last_result, 'done', row?.last_error ?? '');
    });

    // (17b) Foreign board on gate -> scheduled send fails honestly with zero writes and zero transmit.
    const schForeignOpId = await seedUnknownOp(editedWorking);
    await run(
      store,
      `UPDATE gate_cloud_operations
       SET status = 'verify_mismatch',
           error_code = 'CLOUD_PARTIAL_APPLY',
           error_detail = '{"recovery":"check_pull","reason":"third_state","boardWaitingForUser":true}'::jsonb
       WHERE operation_id = $1`,
      [schForeignOpId],
    );
    const schForeign = must(
      await saveSchedule(store, GATE_PHONE, 'admin', {
        days: [0, 1, 2, 3, 4, 5, 6],
        time: '00:05',
        actions: ['send'],
        enabled: true,
      }),
    );
    await withFakeSidecar(portalBase, async (url, fake) => {
      const sj = makeSchedJobs(url, foreignEditBoard);
      await sj.queueSchedule(schForeign);
      await waitForAppIdle({ ...modules, jobs: sj });
      assert.equal(fake.applyCount, 0);
      assert.equal(fake.transmitCount, 0);
      const row = await one<{ last_result: string | null; last_error: string | null }>(
        store,
        'SELECT last_result, last_error FROM schedules WHERE id = $1',
        [schForeign.id],
      );
      assert.equal(row?.last_result, 'failed');
      assert.match(row?.last_error ?? '', /neither the previous base nor the last send/i);
    });

    // 18. A -> send B unknown -> foreign board held -> user sets working back to A -> B arrives ->
    // manual pull (once SOAP, once USB) settles verified via acceptSentPull so undo to A stays pending.
    for (const via of ['soap', 'usb'] as const) {
      const lateOpId = await seedUnknownOp(editedWorking);
      await withFakeSidecar(portalBase, async (url) => {
        const holdRes = await runOneClick({ pullResult: foreignEditBoard, sidecarUrl: url });
        assert.equal(holdRes.job.state, 'failed');
        assert.equal((await getCloudOperation(store, lateOpId))?.status, 'verify_mismatch');
        await saveCacheFiles(store, GATE_PHONE, baseFiles, 255);
        if (via === 'soap') {
          const pj = makePullJobs(url, editedWorking);
          const pc = await pj.acquireAccount(gate);
          await pj.startPull(gate, 'residents', pc);
          await waitForAppIdle({ ...modules, jobs: pj });
          assert.equal(
            pj.publicJobFor(gate, { isAdmin: true }).state,
            'done',
            pj.publicJobFor(gate, { isAdmin: true }).error,
          );
        } else {
          const uj = makePullJobs(url, editedWorking);
          const session = { user: 'admin', tokenHash: `tok-usb-${lateOpId}` };
          const begun = await uj.beginLocalSync(gate, session, 'residents');
          const imageB64 = series30Adapter.directory
            .packLocalSyncImage(editedWorking)
            .toString('base64');
          const [status] = await uj.completeLocalSync(gate, session, begun.leaseId, { imageB64 });
          assert.equal(status, 200);
          await waitForAppIdle({ ...modules, jobs: uj });
        }
        assert.equal((await getCloudOperation(store, lateOpId))?.status, 'verified', via);
        assert.equal(
          must(await readBaseFiles(store, GATE_PHONE)).files['names.bin']?.equals(
            must(editedWorking['names.bin']),
          ),
          true,
          `${via}: base must hold B`,
        );
        assert.equal(
          must(await readCacheFiles(store, GATE_PHONE))['names.bin']?.data.equals(
            must(baseFiles['names.bin']),
          ),
          true,
          `${via}: working copy must keep undo to A`,
        );
        assert.equal((await cacheStatus(store, GATE_PHONE)).edited, true, `${via}: undo pending`);
      });
    }

    // 19. Public sendResult values across payload, History, mail, and webhook (including resident self-service notice).
    const makeObservedJobs = (url: string, pullFirst: BoardFiles, pullSecond?: BoardFiles) => {
      const mails: Array<{ subject: string; body: string; category?: string }> = [];
      const webhooks: Array<{ event: string; payload: Record<string, unknown> }> = [];
      let calls = 0;
      const obsJobs = createJobs({
        ...modules.context,
        ...modules.editing,
        ...modules.mail,
        gateAlert: async (_phone, subject, body, category) => {
          mails.push({ subject, body, category });
          return { emailed: 0, pushed: 0 };
        },
        ...modules.push,
        ...modules.snapshots,
        ...modules.webhooks,
        emitWebhook: (_phone, event, payload) => {
          webhooks.push({ event, payload });
        },
        transportFor: (g) =>
          createDkCloudOverlayTransport(
            g,
            {
              ...makeDummyInner(baseFiles),
              pull: async () => {
                calls += 1;
                return { files: calls > 1 && pullSecond ? pullSecond : pullFirst };
              },
            },
            {
              config: makeCloudConfig(url),
              store,
              client: createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN }),
              decodeWorking: decodeS30,
              vocab: CAPTURED_VOCAB,
              pollIntervalMs: 5,
            },
          ),
      });
      return { obsJobs, mails, webhooks };
    };

    // (19a) sent
    await run(store, 'DELETE FROM gate_cloud_operations WHERE phone = $1', [GATE_PHONE]);
    await saveCacheFiles(store, GATE_PHONE, baseFiles, 255);
    await applyPull(store, GATE_PHONE, baseFiles, 255);
    await saveCacheFiles(store, GATE_PHONE, editedWorking, 255);
    await withFakeSidecar(portalBase, async (url, fake) => {
      fake.appliedProjection = portalAfter;
      const { obsJobs, mails, webhooks } = makeObservedJobs(url, editedWorking);
      const claim = await obsJobs.acquireAccount(gate, { send: true });
      const prep = await obsJobs.prepareGateSend(gate);
      const job = await obsJobs.startSend(gate, prep, claim, { jobOrigin: 'web' });
      await waitForAppIdle({ ...modules, jobs: obsJobs });
      assert.equal(job.state, 'done', job.error);
      assert.equal(job.sendResult, 'sent');
      assert.equal(obsJobs.publicJobFor(gate, { isAdmin: true }).sendResult, 'sent');
      assert.equal(
        mails.some((m) => m.subject === 'Changes sent to gate'),
        true,
      );
      assert.equal(webhooks[0]?.event, 'send.completed');
      assert.equal(webhooks[0]?.payload.sendResult, 'sent');
      const h = (await listHistory(store, GATE_PHONE))[0];
      assert.equal(h?.action, 'send');
      assert.equal(h?.result, 'done');
      assert.ok(Array.isArray(h?.details) && h.details.length > 0);
    });

    // (19b) earlierSendArrived
    await seedUnknownOp(editedWorking);
    await withFakeSidecar(portalBase, async (url) => {
      const { obsJobs, mails, webhooks } = makeObservedJobs(url, editedWorking);
      const claim = await obsJobs.acquireAccount(gate, { send: true, allowTransmitUnknown: true });
      const prep = await obsJobs.prepareGateSend(gate);
      const job = await obsJobs.startSend(gate, prep, claim, { jobOrigin: 'web' });
      await waitForAppIdle({ ...modules, jobs: obsJobs });
      assert.equal(job.state, 'done', job.error);
      assert.equal(job.sendResult, 'earlierSendArrived');
      assert.equal(obsJobs.publicJobFor(gate, { isAdmin: true }).sendResult, 'earlierSendArrived');
      assert.deepEqual(mails, []);
      assert.equal(webhooks[0]?.event, 'pull.completed');
      assert.equal(webhooks[0]?.payload.sendResult, 'earlierSendArrived');
      const h = (await listHistory(store, GATE_PHONE))[0];
      assert.equal(h?.action, 'pull');
      assert.equal(h?.result, 'done');
      assert.equal(h?.summary, 'Checked the last send: it had arrived.');
      assert.equal(h?.details, undefined);
    });

    // (19c) earlierSendArrivedChangesLeft with residentSelfService -> admin waiting notice, not failure mail
    await seedUnknownOp(editedWorking);
    await saveCacheFiles(store, GATE_PHONE, twoEditsWorking, 255);
    await withFakeSidecar(portalBase, async (url) => {
      const { obsJobs, mails, webhooks } = makeObservedJobs(url, editedWorking);
      const claim = await obsJobs.acquireAccount(gate, { send: true, allowTransmitUnknown: true });
      const prep = await obsJobs.prepareGateSend(gate);
      const job = await obsJobs.startSend(gate, prep, claim, { residentSelfService: true });
      await waitForAppIdle({ ...modules, jobs: obsJobs });
      assert.equal(job.state, 'failed');
      assert.equal(job.sendResult, 'earlierSendArrivedChangesLeft');
      assert.equal(
        obsJobs.publicJobFor(gate, { isAdmin: true }).sendResult,
        'earlierSendArrivedChangesLeft',
      );
      assert.equal(mails.length, 1);
      assert.equal(mails[0]?.subject, 'Resident changes waiting to send');
      assert.equal(
        mails[0]?.body,
        'Resident changes are waiting. Please review and click Send to gate.',
      );
      assert.equal(mails[0]?.category, 'residentChanges');
      assert.equal(webhooks[0]?.event, 'pull.completed');
      assert.equal(webhooks[0]?.payload.sendResult, 'earlierSendArrivedChangesLeft');
      const h = (await listHistory(store, GATE_PHONE))[0];
      assert.equal(h?.action, 'pull');
      assert.equal(h?.result, 'done');
      assert.equal(
        h?.summary,
        'Checked the last send: it had arrived. Remaining changes need confirmation.',
      );
      assert.equal(h?.error, undefined);
      assert.equal(h?.details, undefined);
    });

    // (19d) stoppedBeforeSend
    await seedUnknownOp(editedWorking);
    await withFakeSidecar(portalBase, async (url) => {
      const { obsJobs, mails, webhooks } = makeObservedJobs(url, foreignEditBoard);
      const claim = await obsJobs.acquireAccount(gate, { send: true, allowTransmitUnknown: true });
      const prep = await obsJobs.prepareGateSend(gate);
      const job = await obsJobs.startSend(gate, prep, claim, { jobOrigin: 'web' });
      await waitForAppIdle({ ...modules, jobs: obsJobs });
      assert.equal(job.state, 'failed');
      assert.equal(job.sendResult, 'stoppedBeforeSend');
      assert.equal(obsJobs.publicJobFor(gate, { isAdmin: true }).sendResult, 'stoppedBeforeSend');
      assert.equal(
        mails.some((m) => m.subject === 'Send to gate failed'),
        true,
      );
      assert.equal(webhooks[0]?.event, 'send.failed');
      assert.equal(webhooks[0]?.payload.sendResult, 'stoppedBeforeSend');
      const h = (await listHistory(store, GATE_PHONE))[0];
      assert.equal(h?.action, 'send');
      assert.equal(h?.result, 'failed');
      assert.equal(h?.summary, 'Send stopped before anything was sent');
      assert.ok(h?.error);
      assert.equal(h?.details, undefined);
    });

    // (19e) makeRequest rejection before run still emits stoppedBeforeSend without sent details
    await run(store, 'DELETE FROM gate_cloud_operations WHERE phone = $1', [GATE_PHONE]);
    await saveCacheFiles(store, GATE_PHONE, baseFiles, 255);
    await applyPull(store, GATE_PHONE, baseFiles, 255);
    await saveCacheFiles(store, GATE_PHONE, editedWorking, 255);
    await withFakeSidecar(portalBase, async (url) => {
      const { obsJobs, mails, webhooks } = makeObservedJobs(url, editedWorking);
      const claim = await obsJobs.acquireAccount(gate, { send: true });
      const prep = await obsJobs.prepareGateSend(gate);
      const noCredsGate = { ...gate, user: '', password: '', dksUser: '', dksPassword: '' };
      const job = await obsJobs.startSend(noCredsGate, prep, claim, { jobOrigin: 'web' });
      await waitForAppIdle({ ...modules, jobs: obsJobs });
      assert.equal(job.state, 'failed');
      assert.equal(job.sendResult, 'stoppedBeforeSend');
      assert.equal(obsJobs.publicJobFor(gate, { isAdmin: true }).sendResult, 'stoppedBeforeSend');
      assert.equal(
        mails.some((m) => m.subject === 'Send to gate failed'),
        true,
      );
      assert.equal(webhooks[0]?.event, 'send.failed');
      assert.equal(webhooks[0]?.payload.sendResult, 'stoppedBeforeSend');
      const h = (await listHistory(store, GATE_PHONE))[0];
      assert.equal(h?.action, 'send');
      assert.equal(h?.result, 'failed');
      assert.equal(h?.summary, 'Send stopped before anything was sent');
      assert.ok(h?.error);
      assert.equal(h?.details, undefined);
    });

    // 20. Authoritative stoppedBeforeSend from real push() outcomes (not a callback before apply).
    // (20a) Sidecar cancels with zero steps -> stoppedBeforeSend.
    await run(store, 'DELETE FROM gate_cloud_operations WHERE phone = $1', [GATE_PHONE]);
    await saveCacheFiles(store, GATE_PHONE, baseFiles, 255);
    await applyPull(store, GATE_PHONE, baseFiles, 255);
    await saveCacheFiles(store, GATE_PHONE, editedWorking, 255);
    await withFakeSidecar(portalBase, async (url, fake) => {
      fake.applyError = {
        code: 'CANCELLED',
        message: 'Cancelled',
        cancelled: true,
        appliedSteps: [],
      };
      const { obsJobs } = makeObservedJobs(url, baseFiles);
      const claim = await obsJobs.acquireAccount(gate, { send: true });
      const prep = await obsJobs.prepareGateSend(gate);
      const job = await obsJobs.startSend(gate, prep, claim, { jobOrigin: 'web' });
      await waitForAppIdle({ ...modules, jobs: obsJobs });
      assert.equal(job.state, 'failed');
      assert.equal(job.sendResult, 'stoppedBeforeSend');
      const h = (await listHistory(store, GATE_PHONE))[0];
      assert.equal(h?.summary, 'Send stopped before anything was sent');
      assert.ok(h?.error);
      assert.equal(h?.details, undefined);
    });

    // (20b) Portal drift before step one -> stoppedBeforeSend.
    await run(store, 'DELETE FROM gate_cloud_operations WHERE phone = $1', [GATE_PHONE]);
    const driftedPortal = makeSynthPortal({
      overrides: {
        residents: [
          makePortalResident({
            id: 'res-101',
            directoryCode: '101',
            name: 'PORTAL DRIFT',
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
    await withFakeSidecar(driftedPortal, async (url) => {
      const { obsJobs } = makeObservedJobs(url, baseFiles);
      const claim = await obsJobs.acquireAccount(gate, { send: true });
      const prep = await obsJobs.prepareGateSend(gate);
      const job = await obsJobs.startSend(gate, prep, claim, { jobOrigin: 'web' });
      await waitForAppIdle({ ...modules, jobs: obsJobs });
      assert.equal(job.state, 'failed');
      assert.equal(job.sendResult, 'stoppedBeforeSend');
    });

    // (20c) Zero-step retry refused before transmit (post-apply mismatch with 0 applied steps) -> stoppedBeforeSend.
    await run(store, 'DELETE FROM gate_cloud_operations WHERE phone = $1', [GATE_PHONE]);
    await saveCacheFiles(store, GATE_PHONE, baseFiles, 255);
    await applyPull(store, GATE_PHONE, baseFiles, 255);
    await saveCacheFiles(store, GATE_PHONE, baseFiles, 255);
    const zeroRetryId = crypto.randomUUID();
    const pastRetryFence = new Date(Date.now() - 60_000);
    await createPreflightOperation(store, {
      operationId: zeroRetryId,
      phone: GATE_PHONE,
      accountLockKey: ACCOUNT_KEY,
      entrySystemId: ENTRY_ID,
      accountFenceUntil: pastRetryFence,
      actor: 'admin',
      jobOrigin: 'web',
      baseMode: 255,
      workingMode: 255,
      nonBinaryIntent: null,
    });
    await beginApplying(store, {
      operationId: zeroRetryId,
      transferMode: 'full',
      accountFenceUntil: pastRetryFence,
      preparedAt: new Date(Date.now() - 5_000),
      actor: 'admin',
      jobOrigin: 'web',
      baseMode: 255,
      workingMode: 255,
      nonBinaryIntent: null,
      stepPlan: [],
      baseFiles,
      workingFiles: baseFiles,
      snapshot: { reason: 'pre_apply', projection: portalBase },
    });
    await markPartialApply(store, zeroRetryId, { errorCode: 'CLOUD_PARTIAL_APPLY' });
    await withFakeSidecar(portalBase, async (url, fake) => {
      fake.appliedProjection = driftedPortal;
      const { obsJobs } = makeObservedJobs(url, baseFiles);
      const claim = await obsJobs.acquireAccount(gate, { send: true });
      const prep = await obsJobs.prepareGateSend(gate);
      const job = await obsJobs.startSend(gate, prep, claim, { jobOrigin: 'web' });
      await waitForAppIdle({ ...modules, jobs: obsJobs });
      assert.equal(job.state, 'failed');
      assert.equal(job.sendResult, 'stoppedBeforeSend');
      assert.equal(fake.transmitCount, 0);
    });

    // (20d) Partial write (appliedSteps >= 1) -> sendResult absent.
    await run(store, 'DELETE FROM gate_cloud_operations WHERE phone = $1', [GATE_PHONE]);
    await saveCacheFiles(store, GATE_PHONE, baseFiles, 255);
    await applyPull(store, GATE_PHONE, baseFiles, 255);
    await saveCacheFiles(store, GATE_PHONE, editedWorking, 255);
    await withFakeSidecar(portalBase, async (url, fake) => {
      fake.applyError = {
        code: 'STEP_FAILED',
        message: 'Mid-apply failure',
        appliedSteps: [
          {
            stepId: 's1',
            kind: 'update_resident',
            status: 'applied',
            at: new Date().toISOString(),
          },
        ],
      };
      const { obsJobs } = makeObservedJobs(url, baseFiles);
      const claim = await obsJobs.acquireAccount(gate, { send: true });
      const prep = await obsJobs.prepareGateSend(gate);
      const job = await obsJobs.startSend(gate, prep, claim, { jobOrigin: 'web' });
      await waitForAppIdle({ ...modules, jobs: obsJobs });
      assert.equal(job.state, 'failed');
      assert.equal(job.sendResult, undefined);
      const h = (await listHistory(store, GATE_PHONE))[0];
      assert.equal(h?.summary, 'Send to gate failed');
      assert.equal(h?.details, undefined);
    });

    // (20e) Untyped error (claim loss) inside push() after apply -> sendResult absent (never stoppedBeforeSend).
    await run(store, 'DELETE FROM gate_cloud_operations WHERE phone = $1', [GATE_PHONE]);
    await saveCacheFiles(store, GATE_PHONE, baseFiles, 255);
    await applyPull(store, GATE_PHONE, baseFiles, 255);
    await saveCacheFiles(store, GATE_PHONE, editedWorking, 255);
    await withFakeSidecar(portalBase, async (url, fake) => {
      fake.appliedProjection = portalAfter;
      const lossJobs = createJobs({
        ...modules.context,
        ...modules.editing,
        ...modules.mail,
        ...modules.push,
        ...modules.snapshots,
        ...modules.webhooks,
        transportFor: (g) => {
          const inner = createDkCloudOverlayTransport(
            g,
            {
              ...makeDummyInner(baseFiles),
              pull: async () => ({ files: baseFiles }),
            },
            {
              config: makeCloudConfig(url),
              store,
              client: createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN }),
              decodeWorking: decodeS30,
              vocab: CAPTURED_VOCAB,
              pollIntervalMs: 5,
            },
          );
          return {
            kind: inner.kind,
            planSend: (ctx) => inner.planSend(ctx),
            pull: (what, req, opts) => inner.pull(what, req, opts),
            checkRelays: (opts) => inner.checkRelays(opts),
            controlRelays: (desired, opts) => inner.controlRelays(desired, opts),
            push: async (req, opts) => {
              const wrappedOpts = {
                ...opts,
                confirmOwner: async () => {
                  if (fake.applyCount >= 1) throw new Error('Lost job claim after apply');
                  await opts.confirmOwner?.();
                },
              };
              return inner.push(req, wrappedOpts);
            },
          };
        },
      });
      const claim = await lossJobs.acquireAccount(gate, { send: true });
      const prep = await lossJobs.prepareGateSend(gate);
      const job = await lossJobs.startSend(gate, prep, claim, { jobOrigin: 'web' });
      await waitForAppIdle({ ...modules, jobs: lossJobs });
      assert.equal(job.state, 'failed');
      assert.equal(fake.applyCount, 1);
      assert.equal(job.sendResult, undefined);
    });

    // 21. Resident active entry-code notice: A -> send B unknown -> resident changes to C -> B arrives:
    // NO active notice for C; once C is sent and verified, EXACTLY ONE active notice.
    const makeCodeBoard = (entryCode: string): BoardFiles => {
      const bufs = {
        names: Buffer.from(must(baseFiles['names.bin'])),
        phone: Buffer.from(must(baseFiles['phone.bin'])),
        cards: Buffer.from(must(baseFiles['cards.bin'])),
        areaCodeMode: 255 as const,
      };
      writeResidentEntry(bufs, 0, {
        code: '101',
        name: 'ALICE',
        phone: '5550100',
        entryCode,
      });
      return buffersToFiles(bufs);
    };
    const boardA = makeCodeBoard('1111');
    const boardB = makeCodeBoard('2222');
    const boardC = makeCodeBoard('3333');
    const portalCode = (entryCode: string) =>
      makeSynthPortal({
        overrides: {
          residents: [
            makePortalResident({
              id: 'res-101',
              directoryCode: '101',
              name: 'ALICE',
              areaCode: '',
              phone: '555-0100',
              entryCode,
              securityLevel: '01',
              elevatorRefno: '1',
              cards: [{ device: '00508', notes: '' }],
            }),
          ],
        },
      });
    await run(store, 'DELETE FROM gate_cloud_operations WHERE phone = $1', [GATE_PHONE]);
    await saveCacheFiles(store, GATE_PHONE, boardA, 255);
    await applyPull(store, GATE_PHONE, boardA, 255);
    await saveCacheFiles(store, GATE_PHONE, boardB, 255);
    const codeOpId = crypto.randomUUID();
    const pastCodeFence = new Date(Date.now() - 60_000);
    await createPreflightOperation(store, {
      operationId: codeOpId,
      phone: GATE_PHONE,
      accountLockKey: ACCOUNT_KEY,
      entrySystemId: ENTRY_ID,
      accountFenceUntil: pastCodeFence,
      actor: 'admin',
      jobOrigin: 'web',
      baseMode: 255,
      workingMode: 255,
      nonBinaryIntent: null,
    });
    await beginApplying(store, {
      operationId: codeOpId,
      transferMode: 'full',
      accountFenceUntil: pastCodeFence,
      preparedAt: new Date(Date.now() - 5_000),
      actor: 'admin',
      jobOrigin: 'web',
      baseMode: 255,
      workingMode: 255,
      nonBinaryIntent: null,
      stepPlan: [],
      baseFiles: boardA,
      workingFiles: boardB,
      snapshot: { reason: 'pre_apply', projection: portalCode('1111') },
    });
    await markTransmitPending(store, codeOpId, { accountFenceUntil: pastCodeFence });
    await markTransmitting(store, codeOpId);
    await run(
      store,
      `UPDATE gate_cloud_operations SET status = 'transmit_unknown', account_fence_until = $2 WHERE operation_id = $1`,
      [codeOpId, pastCodeFence.toISOString()],
    );
    // Resident changes entry code to C while B is unknown.
    await saveCacheFiles(store, GATE_PHONE, boardC, 255);

    await run(
      store,
      `INSERT INTO users (username, password_hash, email, dark, must_change, created_at, created_by, sign_ins)
       VALUES ('res-notice-user', 'hash', 'res@example.com', FALSE, FALSE, NOW(), 'test', 0)
       ON CONFLICT (username) DO NOTHING`,
    );
    await run(
      store,
      `INSERT INTO resident_portal (phone, code, enabled, username, updated_at)
       VALUES ($1, '101', TRUE, 'res-notice-user', NOW())
       ON CONFLICT (phone, code) DO UPDATE SET enabled = TRUE, username = 'res-notice-user', updated_at = NOW()`,
      [GATE_PHONE],
    );
    const activeNotices: string[] = [];
    const codeMail = createMail({
      ...modules.context,
      pushUserNotice: async (_username, _title, body) => {
        if (body.includes('now active on the gate')) activeNotices.push('101');
      },
    });
    const makeCodeJobs = (url: string, pullFiles: BoardFiles) =>
      createJobs({
        ...modules.context,
        ...modules.editing,
        ...modules.mail,
        notifyResidentCodeChanged: codeMail.notifyResidentCodeChanged,
        ...modules.push,
        ...modules.snapshots,
        ...modules.webhooks,
        transportFor: (g) =>
          createDkCloudOverlayTransport(
            g,
            {
              ...makeDummyInner(boardA),
              pull: async () => ({ files: pullFiles }),
            },
            {
              config: makeCloudConfig(url),
              store,
              client: createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN }),
              decodeWorking: decodeS30,
              vocab: CAPTURED_VOCAB,
              pollIntervalMs: 5,
            },
          ),
      });

    await withFakeSidecar(portalCode('2222'), async (url, fake) => {
      // B arrives while resident's working copy is C -> NO active notice for C.
      const arriveJobs = makeCodeJobs(url, boardB);
      const arriveClaim = await arriveJobs.acquireAccount(gate, {
        send: true,
        allowTransmitUnknown: true,
      });
      const arrivePrep = await arriveJobs.prepareGateSend(gate);
      const arriveJob = await arriveJobs.startSend(gate, arrivePrep, arriveClaim, {
        jobOrigin: 'web',
      });
      await waitForAppIdle({ ...modules, jobs: arriveJobs });
      assert.equal(arriveJob.sendResult, 'earlierSendArrivedChangesLeft');
      assert.deepEqual(activeNotices, []);

      // Now C is sent and verified -> EXACTLY ONE active notice for 101.
      fake.appliedProjection = portalCode('3333');
      const sendCJobs = makeCodeJobs(url, boardC);
      const sendCClaim = await sendCJobs.acquireAccount(gate, { send: true });
      const sendCPrep = await sendCJobs.prepareGateSend(gate);
      const sendCJob = await sendCJobs.startSend(gate, sendCPrep, sendCClaim, {
        jobOrigin: 'web',
      });
      await waitForAppIdle({ ...modules, jobs: sendCJobs });
      assert.equal(sendCJob.sendResult, 'sent', sendCJob.error);
      assert.deepEqual(activeNotices, ['101']);
    });

    // (20f) Preflight projection error -> stoppedBeforeSend.
    await run(store, 'DELETE FROM gate_cloud_operations WHERE phone = $1', [GATE_PHONE]);
    await saveCacheFiles(store, GATE_PHONE, baseFiles, 255);
    await applyPull(store, GATE_PHONE, baseFiles, 255);
    await saveCacheFiles(store, GATE_PHONE, editedWorking, 255);
    await withFakeSidecar(portalBase, async (url, fake) => {
      fake.failPreflightProjection = true;
      const { obsJobs } = makeObservedJobs(url, baseFiles);
      const claim = await obsJobs.acquireAccount(gate, { send: true });
      const prep = await obsJobs.prepareGateSend(gate);
      const job = await obsJobs.startSend(gate, prep, claim, { jobOrigin: 'web' });
      await waitForAppIdle({ ...modules, jobs: obsJobs });
      assert.equal(job.state, 'failed');
      assert.equal(job.sendResult, 'stoppedBeforeSend');
    });

    // (20g) confirmOwner loss during preflight -> stoppedBeforeSend.
    await run(store, 'DELETE FROM gate_cloud_operations WHERE phone = $1', [GATE_PHONE]);
    await withFakeSidecar(portalBase, async (url, fake) => {
      const preflightLossJobs = createJobs({
        ...modules.context,
        ...modules.editing,
        ...modules.mail,
        ...modules.push,
        ...modules.snapshots,
        ...modules.webhooks,
        transportFor: (g) => {
          const inner = createDkCloudOverlayTransport(
            g,
            { ...makeDummyInner(baseFiles), pull: async () => ({ files: baseFiles }) },
            {
              config: makeCloudConfig(url),
              store,
              client: createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN }),
              decodeWorking: decodeS30,
              vocab: CAPTURED_VOCAB,
              pollIntervalMs: 5,
            },
          );
          return {
            kind: inner.kind,
            planSend: (ctx) => inner.planSend(ctx),
            pull: (what, req, opts) => inner.pull(what, req, opts),
            checkRelays: (opts) => inner.checkRelays(opts),
            controlRelays: (desired, opts) => inner.controlRelays(desired, opts),
            push: async (req, opts) => {
              let calls = 0;
              return inner.push(req, {
                ...opts,
                confirmOwner: async () => {
                  calls += 1;
                  if (calls === 1 && fake.applyCount === 0) {
                    throw new Error('Lost job claim in preflight');
                  }
                  await opts.confirmOwner?.();
                },
              });
            },
          };
        },
      });
      const claim = await preflightLossJobs.acquireAccount(gate, { send: true });
      const prep = await preflightLossJobs.prepareGateSend(gate);
      const job = await preflightLossJobs.startSend(gate, prep, claim, { jobOrigin: 'web' });
      await waitForAppIdle({ ...modules, jobs: preflightLossJobs });
      assert.equal(job.state, 'failed');
      assert.equal(fake.applyCount, 0);
      assert.equal(job.sendResult, 'stoppedBeforeSend');
    });

    // (20h) Failed plain SOAP send (non-cloud) -> History says "Send to gate failed" with no sent details.
    const plainGate = { ...gate, dkCloudEnabled: false, dkCloudEntrySystemId: undefined };
    const soapFailJobs = createJobs({
      ...modules.context,
      ...modules.editing,
      ...modules.mail,
      ...modules.push,
      ...modules.snapshots,
      ...modules.webhooks,
      transportFor: () => ({
        ...makeDummyInner(baseFiles),
        push: async () => {
          throw new Error('SOAP send refused');
        },
      }),
    });
    const soapClaim = await soapFailJobs.acquireAccount(plainGate, { send: true });
    const soapPrep = await soapFailJobs.prepareGateSend(plainGate);
    const soapJob = await soapFailJobs.startSend(plainGate, soapPrep, soapClaim, {
      jobOrigin: 'web',
    });
    await waitForAppIdle({ ...modules, jobs: soapFailJobs });
    assert.equal(soapJob.state, 'failed');
    assert.equal(soapJob.sendResult, undefined);
    const soapHist = (await listHistory(store, GATE_PHONE))[0];
    assert.equal(soapHist?.action, 'send');
    assert.equal(soapHist?.result, 'failed');
    assert.equal(soapHist?.summary, 'Send to gate failed');
    assert.equal(soapHist?.details, undefined);

    // (21b) Real notifyResidentCodeChanged dispatch check: reroll before dispatch & unreadable working copy send no notice.
    await run(
      store,
      `INSERT INTO users (username, password_hash, email, dark, must_change, created_at, created_by, sign_ins)
       VALUES ('res-notice-user', 'hash', 'res@example.com', FALSE, FALSE, NOW(), 'test', 0)
       ON CONFLICT (username) DO NOTHING`,
    );
    await run(
      store,
      `INSERT INTO resident_portal (phone, code, enabled, username, updated_at)
       VALUES ($1, '101', TRUE, 'res-notice-user', NOW())
       ON CONFLICT (phone, code) DO UPDATE SET enabled = TRUE, username = 'res-notice-user', updated_at = NOW()`,
      [GATE_PHONE],
    );
    const pushedNotices: string[] = [];
    const realMail = createMail({
      ...modules.context,
      pushUserNotice: async (username, _title, body) => {
        pushedNotices.push(`${username}: ${body}`);
      },
    });
    // Working copy holds 3333 -> notice fires for verified 3333, NOT for stale 2222.
    await saveCacheFiles(store, GATE_PHONE, boardC, 255);
    await realMail.notifyResidentCodeChanged(GATE_PHONE, '101', {
      synced: true,
      verifiedEntryCode: '2222',
    });
    assert.deepEqual(pushedNotices, []);
    await realMail.notifyResidentCodeChanged(GATE_PHONE, '101', {
      synced: true,
      verifiedEntryCode: '3333',
    });
    assert.equal(pushedNotices.length, 1);
    assert.match(pushedNotices[0] ?? '', /now active on the gate/);
    // Unreadable / missing working resident row -> no notice.
    await run(store, 'DELETE FROM gate_residents WHERE phone = $1', [GATE_PHONE]);
    await realMail.notifyResidentCodeChanged(GATE_PHONE, '101', {
      synced: true,
      verifiedEntryCode: '3333',
    });
    assert.equal(pushedNotices.length, 1);

    // (20i) Card-note error in preflight -> stoppedBeforeSend.
    await run(store, 'DELETE FROM gate_cloud_operations WHERE phone = $1', [GATE_PHONE]);
    await saveCacheFiles(store, GATE_PHONE, baseFiles, 255);
    await applyPull(store, GATE_PHONE, baseFiles, 255);
    let no101Bufs = makeEmptyBuffers(255);
    writeRawSettingBytes(no101Bufs, 0, [1, 2, 3, 4]);
    const no101Settings: Record<string, string> = {};
    for (let lvl = 2; lvl <= 30; lvl++) {
      for (const tz of [1, 2, 3, 4] as const) {
        no101Settings[`sec${lvl}tz${tz}Relays`] = '0'.repeat(19);
        no101Settings[`sec${lvl}tz${tz}Floors`] = '';
      }
    }
    no101Bufs = applyBoardSettings(no101Bufs, no101Settings);
    writeResidentEntry(no101Bufs, 0, { code: '900', name: 'PLUMBER', vendor: true });
    const no101Raw = buffersToFiles(no101Bufs);
    const no101Files: BoardFiles = {
      'names.bin': must(no101Raw['names.bin']),
      'phone.bin': must(no101Raw['phone.bin']),
      'cards.bin': must(no101Raw['cards.bin']),
    };
    await saveCacheFiles(store, GATE_PHONE, no101Files, 255);
    await withFakeSidecar(portalBase, async (url, fake) => {
      fake.failPreflightCardNotes = true;
      const { obsJobs } = makeObservedJobs(url, baseFiles);
      const claim = await obsJobs.acquireAccount(gate, { send: true });
      const prep = await obsJobs.prepareGateSend(gate);
      const job = await obsJobs.startSend(gate, prep, claim, { jobOrigin: 'web' });
      await waitForAppIdle({ ...modules, jobs: obsJobs });
      assert.equal(job.state, 'failed');
      assert.equal(fake.applyCount, 0);
      assert.equal(job.sendResult, 'stoppedBeforeSend');
    });

    // (20j) confirmOwner loss on a zero-step retry right before transmit -> stoppedBeforeSend.
    await run(store, 'DELETE FROM gate_cloud_operations WHERE phone = $1', [GATE_PHONE]);
    await saveCacheFiles(store, GATE_PHONE, baseFiles, 255);
    await applyPull(store, GATE_PHONE, baseFiles, 255);
    await saveCacheFiles(store, GATE_PHONE, baseFiles, 255);
    const zeroConfirmLossId = crypto.randomUUID();
    const pastZeroLossFence = new Date(Date.now() - 60_000);
    await createPreflightOperation(store, {
      operationId: zeroConfirmLossId,
      phone: GATE_PHONE,
      accountLockKey: ACCOUNT_KEY,
      entrySystemId: ENTRY_ID,
      accountFenceUntil: pastZeroLossFence,
      actor: 'admin',
      jobOrigin: 'web',
      baseMode: 255,
      workingMode: 255,
      nonBinaryIntent: null,
    });
    await beginApplying(store, {
      operationId: zeroConfirmLossId,
      transferMode: 'full',
      accountFenceUntil: pastZeroLossFence,
      preparedAt: new Date(Date.now() - 5_000),
      actor: 'admin',
      jobOrigin: 'web',
      baseMode: 255,
      workingMode: 255,
      nonBinaryIntent: null,
      stepPlan: [],
      baseFiles,
      workingFiles: baseFiles,
      snapshot: { reason: 'pre_apply', projection: portalBase },
    });
    await markPartialApply(store, zeroConfirmLossId, { errorCode: 'CLOUD_PARTIAL_APPLY' });
    await withFakeSidecar(portalBase, async (url, fake) => {
      const zeroLossJobs = createJobs({
        ...modules.context,
        ...modules.editing,
        ...modules.mail,
        ...modules.push,
        ...modules.snapshots,
        ...modules.webhooks,
        transportFor: (g) => {
          const inner = createDkCloudOverlayTransport(
            g,
            { ...makeDummyInner(baseFiles), pull: async () => ({ files: baseFiles }) },
            {
              config: makeCloudConfig(url),
              store,
              client: createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN }),
              decodeWorking: decodeS30,
              vocab: CAPTURED_VOCAB,
              pollIntervalMs: 5,
            },
          );
          return {
            kind: inner.kind,
            planSend: (ctx) => inner.planSend(ctx),
            pull: (what, req, opts) => inner.pull(what, req, opts),
            checkRelays: (opts) => inner.checkRelays(opts),
            controlRelays: (desired, opts) => inner.controlRelays(desired, opts),
            push: async (req, opts) => {
              let calls = 0;
              return inner.push(req, {
                ...opts,
                confirmOwner: async () => {
                  calls += 1;
                  if (calls >= 2 && fake.applyCount >= 1 && fake.transmitCount === 0) {
                    throw new Error('Lost job claim on zero-step retry before transmit');
                  }
                  await opts.confirmOwner?.();
                },
              });
            },
          };
        },
      });
      const claim = await zeroLossJobs.acquireAccount(gate, { send: true });
      const prep = await zeroLossJobs.prepareGateSend(gate);
      const job = await zeroLossJobs.startSend(gate, prep, claim, { jobOrigin: 'web' });
      await waitForAppIdle({ ...modules, jobs: zeroLossJobs });
      assert.equal(job.state, 'failed');
      assert.equal(fake.applyCount, 1);
      assert.equal(fake.transmitCount, 0);
      assert.equal(job.sendResult, 'stoppedBeforeSend');
    });

    // (21c) Second resident rerolls while the first notice is being dispatched -> only first gets active notice.
    const makeTwoResBoard = (code1: string, code2: string): BoardFiles => {
      let bufs = makeEmptyBuffers(255);
      writeRawSettingBytes(bufs, 0, [1, 2, 3, 4]);
      const twoSettings: Record<string, string> = {};
      for (let lvl = 2; lvl <= 30; lvl++) {
        for (const tz of [1, 2, 3, 4] as const) {
          twoSettings[`sec${lvl}tz${tz}Relays`] = '0'.repeat(19);
          twoSettings[`sec${lvl}tz${tz}Floors`] = '';
        }
      }
      bufs = applyBoardSettings(bufs, twoSettings);
      writeResidentEntry(bufs, 0, {
        code: '101',
        name: 'ALICE',
        phone: '5550100',
        entryCode: code1,
        cards: [508],
      });
      writeResidentEntry(bufs, 1, {
        code: '102',
        name: 'BOB',
        phone: '5550101',
        entryCode: code2,
      });
      writeResidentEntry(bufs, 2, { code: '900', name: 'PLUMBER', vendor: true });
      const raw = buffersToFiles(bufs);
      return {
        'names.bin': must(raw['names.bin']),
        'phone.bin': must(raw['phone.bin']),
        'cards.bin': must(raw['cards.bin']),
      };
    };
    const twoBase = makeTwoResBoard('1111', '1112');
    const twoEdited = makeTwoResBoard('2222', '2223');
    const makeTwoPortal = (code1: string, code2: string) =>
      makeSynthPortal({
        overrides: {
          residents: [
            makePortalResident({
              id: 'res-101',
              directoryCode: '101',
              name: 'ALICE',
              areaCode: '',
              phone: '555-0100',
              entryCode: code1,
              securityLevel: '01',
              elevatorRefno: '1',
              cards: [{ device: '00508', notes: '' }],
            }),
            makePortalResident({
              id: 'res-102',
              directoryCode: '102',
              name: 'BOB',
              areaCode: '',
              phone: '555-0101',
              entryCode: code2,
              securityLevel: '01',
              elevatorRefno: '1',
              cards: [],
            }),
          ],
        },
      });
    await run(store, 'DELETE FROM gate_cloud_operations WHERE phone = $1', [GATE_PHONE]);
    await saveCacheFiles(store, GATE_PHONE, twoBase, 255);
    await applyPull(store, GATE_PHONE, twoBase, 255);
    await saveCacheFiles(store, GATE_PHONE, twoEdited, 255);
    await run(
      store,
      `INSERT INTO users (username, password_hash, email, dark, must_change, created_at, created_by, sign_ins)
       VALUES ('res-notice-user-2', 'hash', 'res2@example.com', FALSE, FALSE, NOW(), 'test', 0)
       ON CONFLICT (username) DO NOTHING`,
    );
    await run(
      store,
      `INSERT INTO resident_portal (phone, code, enabled, username, updated_at)
       VALUES ($1, '102', TRUE, 'res-notice-user-2', NOW())
       ON CONFLICT (phone, code) DO UPDATE SET enabled = TRUE, username = 'res-notice-user-2', updated_at = NOW()`,
      [GATE_PHONE],
    );
    await run(store, `DELETE FROM emails WHERE to_addr IN ('res@example.com', 'res2@example.com')`);
    const midLoopNotices: string[] = [];
    const midLoopSentEmails: string[] = [];
    const midLoopMail = createMail({
      ...modules.context,
      mailer: {
        sendMail: async (msg) => {
          midLoopSentEmails.push(msg.to);
        },
      },
      pushUserNotice: async (username, _title, body) => {
        if (!body.includes('now active on the gate')) return;
        midLoopNotices.push(username);
        if (username === 'res-notice-user') {
          await run(
            store,
            `UPDATE gate_residents SET entry_code = '8888'
             WHERE phone = $1 AND directory_code = '101'`,
            [GATE_PHONE],
          );
          await run(
            store,
            `UPDATE gate_residents SET entry_code = '9999'
             WHERE phone = $1 AND directory_code = '102'`,
            [GATE_PHONE],
          );
        }
      },
    });
    await withFakeSidecar(makeTwoPortal('1111', '1112'), async (url, fake) => {
      fake.appliedProjection = makeTwoPortal('2222', '2223');
      const midLoopJobs = createJobs({
        ...modules.context,
        ...modules.editing,
        ...modules.mail,
        notifyResidentCodeChanged: midLoopMail.notifyResidentCodeChanged,
        ...modules.push,
        ...modules.snapshots,
        ...modules.webhooks,
        transportFor: (g) =>
          createDkCloudOverlayTransport(
            g,
            { ...makeDummyInner(twoBase), pull: async () => ({ files: twoEdited }) },
            {
              config: makeCloudConfig(url),
              store,
              client: createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN }),
              decodeWorking: decodeS30,
              vocab: CAPTURED_VOCAB,
              pollIntervalMs: 5,
            },
          ),
      });
      const claim = await midLoopJobs.acquireAccount(gate, { send: true });
      const prep = await midLoopJobs.prepareGateSend(gate);
      const job = await midLoopJobs.startSend(gate, prep, claim, { jobOrigin: 'web' });
      await waitForAppIdle({ ...modules, jobs: midLoopJobs });
      assert.equal(job.sendResult, 'sent', job.error);
      assert.deepEqual(midLoopNotices, ['res-notice-user']);
      const queued = await all<{ to_addr: string }>(
        store,
        `SELECT to_addr FROM emails WHERE to_addr IN ('res@example.com', 'res2@example.com')`,
      );
      assert.deepEqual(queued, []);
      assert.deepEqual(midLoopSentEmails, []);
    });
  }),
);

test(
  'M-3 Scenario 14: zero-write settlement retires only its own zeroSentN marker and preserves earlier uncertain markers and explicit 5->0 edits',
  withStore(async (store) => {
    const baseFiles = synthFiles({ relay1Time: '5' });
    await seedCloudGate(store, baseFiles);
    await setPrefs(store, GATE_PHONE, {
      tracker: { enabled: true, tracker1: true, tracker2: false, prevTime1: '5' },
    });
    const opA = crypto.randomUUID();
    const opB = crypto.randomUUID();
    const fence = new Date(Date.now() - 60_000);

    // Earlier uncertain opA owns zeroSent1.
    await markTrackerZeroSent(store, GATE_PHONE, [1], opA);
    assert.equal((await getPrefs(store, GATE_PHONE)).tracker?.zeroSent1, opA);

    // Later opB enters applying with 0 steps; mark must NOT overwrite opA's marker.
    await createPreflightOperation(store, {
      operationId: opB,
      phone: GATE_PHONE,
      accountLockKey: ACCOUNT_KEY,
      entrySystemId: ENTRY_ID,
      accountFenceUntil: fence,
      actor: 'admin',
      jobOrigin: 'web',
      baseMode: 255,
      workingMode: 255,
      nonBinaryIntent: { enabled: true, tracker1: true, tracker2: false },
    });
    await beginApplying(store, {
      operationId: opB,
      transferMode: 'full',
      accountFenceUntil: fence,
      preparedAt: new Date(),
      actor: 'admin',
      jobOrigin: 'web',
      baseMode: 255,
      workingMode: 255,
      nonBinaryIntent: { enabled: true, tracker1: true, tracker2: false },
      stepPlan: [],
      baseFiles,
      workingFiles: baseFiles,
      snapshot: { reason: 'pre_apply', projection: makeSynthPortal() },
      onCommit: async (tx) => {
        await markTrackerZeroSent(tx, GATE_PHONE, [1], opB);
      },
    });
    assert.equal((await getPrefs(store, GATE_PHONE)).tracker?.zeroSent1, opA);

    // Proven zero-write settlement of opB leaves opA's marker intact.
    await settleFromEvidence(store, {
      operationId: opB,
      expectedStatus: 'applying',
      evidence: {
        kind: 'authoritative',
        phase: 'failed',
        appliedSteps: [],
        errorCode: 'CLOUD_STATE_CONFLICT',
      },
      retireTrackerZeroSent: (tx, id) => retireTrackerZeroSent(tx, GATE_PHONE, id),
    });
    assert.equal((await getPrefs(store, GATE_PHONE)).tracker?.zeroSent1, opA);

    // Proven zero-write settlement of opA itself clears opA's marker.
    const opA2 = crypto.randomUUID();
    await run(store, 'DELETE FROM gate_cloud_operations WHERE phone = $1', [GATE_PHONE]);
    await setPrefs(store, GATE_PHONE, {
      tracker: { enabled: false, tracker1: false, tracker2: false, prevTime1: '5' },
    });
    await markTrackerZeroSent(store, GATE_PHONE, [1], opA2);
    assert.equal((await getPrefs(store, GATE_PHONE)).tracker?.zeroSent1, opA2);
    await createPreflightOperation(store, {
      operationId: opA2,
      phone: GATE_PHONE,
      accountLockKey: ACCOUNT_KEY,
      entrySystemId: ENTRY_ID,
      accountFenceUntil: fence,
      actor: 'admin',
      jobOrigin: 'web',
      baseMode: 255,
      workingMode: 255,
      nonBinaryIntent: { enabled: false, tracker1: false, tracker2: false },
    });
    await beginApplying(store, {
      operationId: opA2,
      transferMode: 'full',
      accountFenceUntil: fence,
      preparedAt: new Date(),
      actor: 'admin',
      jobOrigin: 'web',
      baseMode: 255,
      workingMode: 255,
      nonBinaryIntent: { enabled: false, tracker1: false, tracker2: false },
      stepPlan: [],
      baseFiles,
      workingFiles: baseFiles,
      snapshot: { reason: 'pre_apply', projection: makeSynthPortal() },
    });
    await settleFromEvidence(store, {
      operationId: opA2,
      expectedStatus: 'applying',
      evidence: {
        kind: 'authoritative',
        phase: 'cancelled',
        appliedSteps: [],
      },
      retireTrackerZeroSent: (tx, id) => retireTrackerZeroSent(tx, GATE_PHONE, id),
    });
    const prefsAfterOpA2 = await getPrefs(store, GATE_PHONE);
    assert.equal(prefsAfterOpA2.tracker?.zeroSent1, undefined);
    assert.equal(prefsAfterOpA2.tracker?.prevTime1, undefined);

    // Pre-mark off -> explicit 0 -> mark -> proven zero-write:
    // raw stays '0', no prevTime1/zeroSent1, and explicit 5->0 edit stays unsent (base stays 5).
    await run(store, 'DELETE FROM gate_cloud_operations WHERE phone = $1', [GATE_PHONE]);
    await setPrefs(store, GATE_PHONE, {
      tracker: { enabled: false, tracker1: false, tracker2: false },
    });
    const zeroWorking = synthFiles({ relay1Time: '0' });
    await saveCacheFiles(store, GATE_PHONE, zeroWorking, 255);
    const opC = crypto.randomUUID();
    await createPreflightOperation(store, {
      operationId: opC,
      phone: GATE_PHONE,
      accountLockKey: ACCOUNT_KEY,
      entrySystemId: ENTRY_ID,
      accountFenceUntil: fence,
      actor: 'admin',
      jobOrigin: 'web',
      baseMode: 255,
      workingMode: 255,
      nonBinaryIntent: { enabled: false, tracker1: false, tracker2: false },
    });
    await beginApplying(store, {
      operationId: opC,
      transferMode: 'full',
      accountFenceUntil: fence,
      preparedAt: new Date(),
      actor: 'admin',
      jobOrigin: 'web',
      baseMode: 255,
      workingMode: 255,
      nonBinaryIntent: { enabled: false, tracker1: false, tracker2: false },
      stepPlan: [],
      baseFiles,
      workingFiles: zeroWorking,
      snapshot: { reason: 'pre_apply', projection: makeSynthPortal() },
      onCommit: async (tx) => {
        await markTrackerZeroSent(tx, GATE_PHONE, [1], opC);
      },
    });
    await settleFromEvidence(store, {
      operationId: opC,
      expectedStatus: 'applying',
      evidence: { kind: 'authoritative', phase: 'cancelled', appliedSteps: [] },
      retireTrackerZeroSent: (tx, id) => retireTrackerZeroSent(tx, GATE_PHONE, id),
    });
    const prefsAfterOpC = await getPrefs(store, GATE_PHONE);
    assert.equal(prefsAfterOpC.tracker?.prevTime1, undefined);
    assert.equal(prefsAfterOpC.tracker?.zeroSent1, undefined);
    assert.equal((await cacheStatus(store, GATE_PHONE)).edited, true);
    assert.equal(must(must(await readBaseFiles(store, GATE_PHONE)).files['names.bin'])[0x04], 5);
    assert.equal(must(must(await readCacheFiles(store, GATE_PHONE))['names.bin']).data[0x04], 0);
  }),
);

function portalWithRelay1(portal: PortalContent, time: string): PortalContent {
  return {
    ...portal,
    relaysConfig: {
      ...portal.relaysConfig,
      relays: portal.relaysConfig.relays.map((r) => (r.index === 1 ? { ...r, time } : r)),
    },
  };
}

function loadTestServerConfig(url: string) {
  const tmpCfg = path.join(os.tmpdir(), `dk-cloud-test-${crypto.randomUUID()}.json`);
  fs.writeFileSync(tmpCfg, '{}', { mode: 0o600 });
  try {
    return loadConfig({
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
}

test(
  'Check A: DK Cloud onVerified mid-send switch-off preserves prevTime1 and zeroSent1',
  withStore(async (store) => {
    const baseFiles = synthFiles({ relay1Time: '5' });
    const gate = await seedCloudGate(store, baseFiles);
    await setPrefs(store, GATE_PHONE, {
      tracker: { enabled: true, tracker1: true, tracker2: false, prevTime1: '5' },
    });
    const portalBefore = portalWithRelay1(
      makeSynthPortal({ trackerEnabled: true, tracker1Enabled: false }),
      '05',
    );
    const portalAfter = portalWithRelay1(
      makeSynthPortal({ trackerEnabled: true, tracker1Enabled: true }),
      '00',
    );
    const zeroFiles = synthFiles({ relay1Time: '0' });

    await withFakeSidecar(portalBefore, async (url, fake) => {
      fake.appliedProjection = portalAfter;
      const serverConfig = loadTestServerConfig(url);
      const cloudConfig = makeCloudConfig(url);
      const modules = createModules(
        { config: serverConfig, store, cameras: createCameraRunner(), mailer: null },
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
        cloudSidecar: client,
        transportFor: (g) =>
          createDkCloudOverlayTransport(g, makeDummyInner(zeroFiles), {
            config: cloudConfig,
            store,
            client,
            decodeWorking: decodeS30,
            vocab: CAPTURED_VOCAB,
            pollIntervalMs: 5,
          }),
      });
      try {
        const plan = await customJobs.prepareGateSend(gate, { preview: true });
        assert.deepEqual(plan.maskedRelays, [1]);
        const opId = crypto.randomUUID();
        const fence = new Date(Date.now() + 60_000);
        await createPreflightOperation(store, {
          operationId: opId,
          phone: GATE_PHONE,
          accountLockKey: ACCOUNT_KEY,
          entrySystemId: ENTRY_ID,
          accountFenceUntil: fence,
          actor: 'admin',
          jobOrigin: 'web',
          baseMode: 255,
          workingMode: 255,
          nonBinaryIntent: { enabled: true, tracker1: true, tracker2: false },
        });
        await beginApplying(store, {
          operationId: opId,
          transferMode: 'full',
          accountFenceUntil: fence,
          preparedAt: new Date(),
          actor: 'admin',
          jobOrigin: 'web',
          baseMode: 255,
          workingMode: 255,
          nonBinaryIntent: { enabled: true, tracker1: true, tracker2: false },
          maskedRelays: plan.maskedRelays,
          stepPlan: [],
          baseFiles,
          workingFiles: plan.storedFiles,
          snapshot: { reason: 'pre_apply', projection: portalBefore },
          onCommit: async (tx) => {
            await markTrackerZeroSent(tx, GATE_PHONE, [1], opId);
          },
        });
        await markTransmitPending(store, opId, { accountFenceUntil: fence });
        await markTransmitting(store, opId, { dataCommSessionId: 'sess-check-a' });
        await settleFromEvidence(store, {
          operationId: opId,
          expectedStatus: 'transmitting',
          evidence: {
            kind: 'authoritative',
            phase: 'transmit_complete',
            appliedSteps: [],
            sendTriggered: true,
          },
        });
        const verifyingOp = must(await getCloudOperation(store, opId));
        assert.equal(verifyingOp.status, 'verifying');
        // Switch Tracker off while the send is in flight (before onVerified runs).
        const switched = await reconcileTrackerOnSwitch(
          store,
          GATE_PHONE,
          { enabled: false, tracker1: false, tracker2: false },
          CLOUD_CAPS,
        );
        await setPrefs(store, GATE_PHONE, { tracker: switched.tracker });
        assert.equal((await getPrefs(store, GATE_PHONE)).tracker?.prevTime1, '5');
        assert.equal((await getPrefs(store, GATE_PHONE)).tracker?.zeroSent1, opId);

        fake.ops.set(opId, {
          state: makeSidecarOperationState({
            operationId: opId,
            phase: 'transmit_complete',
            sendTriggered: true,
          }),
          preflight: portalBefore,
          applied: portalAfter,
          commands: {},
        });
        // Run settlement through scheduler's recoverCloudOperations -> settleResidentsPull -> onVerified.
        await customJobs.recoverCloudOperations();
        await waitForAppIdle({ jobs: customJobs });

        const doneOp = must(await getCloudOperation(store, opId));
        assert.equal(doneOp.status, 'verified');
        const afterTracker = (await getPrefs(store, GATE_PHONE)).tracker;
        assert.equal(afterTracker?.prevTime1, '5');
        assert.equal(afterTracker?.zeroSent1, opId);
      } finally {
        await waitForAppIdle({ jobs: customJobs });
      }
    });
  }),
);

test(
  'M-3 Scenario 11: Tracker toggled both directions, pre-mark off explicit 0 vs raw 5 companion, and nonBinaryPending',
  withStore(async (store) => {
    const baseFiles = synthFiles({ relay1Time: '5' });
    await seedCloudGate(store, baseFiles);
    const zeroFiles = synthFiles({ relay1Time: '0' });

    // Direction 1: off -> on while send is in flight.
    await setPrefs(store, GATE_PHONE, {
      tracker: { enabled: false, tracker1: false, tracker2: false },
    });
    const opOn = crypto.randomUUID();
    const fence = new Date(Date.now() + 60_000);
    await createPreflightOperation(store, {
      operationId: opOn,
      phone: GATE_PHONE,
      accountLockKey: ACCOUNT_KEY,
      entrySystemId: ENTRY_ID,
      accountFenceUntil: fence,
      actor: 'admin',
      jobOrigin: 'web',
      baseMode: 255,
      workingMode: 255,
      nonBinaryIntent: { enabled: false, tracker1: false, tracker2: false },
    });
    await beginApplying(store, {
      operationId: opOn,
      transferMode: 'full',
      accountFenceUntil: fence,
      preparedAt: new Date(),
      actor: 'admin',
      jobOrigin: 'web',
      baseMode: 255,
      workingMode: 255,
      nonBinaryIntent: { enabled: false, tracker1: false, tracker2: false },
      stepPlan: [],
      baseFiles,
      workingFiles: baseFiles,
      snapshot: { reason: 'pre_apply', projection: makeSynthPortal() },
    });
    await setPrefs(store, GATE_PHONE, {
      tracker: { enabled: true, tracker1: true, tracker2: false, prevTime1: '5' },
    });
    await markTransmitPending(store, opOn, { accountFenceUntil: fence });
    await markTransmitting(store, opOn, { dataCommSessionId: 'sess-11-on' });
    await settleFromEvidence(store, {
      operationId: opOn,
      expectedStatus: 'transmitting',
      evidence: {
        kind: 'authoritative',
        phase: 'transmit_complete',
        appliedSteps: [],
        sendTriggered: true,
      },
    });
    const opOnVerifying = must(await getCloudOperation(store, opOn));
    await settleS30({
      store,
      operation: opOnVerifying,
      expectedStatus: 'verifying',
      pulledFiles: baseFiles,
      modeEvidence: (f) => series30Adapter.directory.modeEvidence?.(f) ?? null,
      checkRoundTrip: (f, m) => series30Adapter.directory.checkRoundTrip(f, m),
    });
    assert.equal(
      (
        await getCloudPendingSendState(store, GATE_PHONE, ENTRY_ID, {
          overlayEnabled: true,
          supportsTracker: true,
          savedTracker: { enabled: true, tracker1: true, tracker2: false },
        })
      ).nonBinaryPending,
      true,
    );

    // Direction 2 + pre-mark off -> explicit 0 -> mark -> verified send: raw '0', no markers, no unsent strike-time change.
    await run(store, 'DELETE FROM gate_cloud_operations WHERE phone = $1', [GATE_PHONE]);
    await applyPull(store, GATE_PHONE, baseFiles, 255);
    await setPrefs(store, GATE_PHONE, {
      tracker: { enabled: true, tracker1: true, tracker2: false, prevTime1: '5' },
    });
    const offExplicit = await reconcileTrackerOnSwitch(
      store,
      GATE_PHONE,
      { enabled: false, tracker1: false, tracker2: false },
      CLOUD_CAPS,
    );
    await setPrefs(store, GATE_PHONE, { tracker: offExplicit.tracker });
    await writeCacheFiles(store, GATE_PHONE, zeroFiles, 255, { explicitRelays: [1] });
    const opOff0 = crypto.randomUUID();
    await createPreflightOperation(store, {
      operationId: opOff0,
      phone: GATE_PHONE,
      accountLockKey: ACCOUNT_KEY,
      entrySystemId: ENTRY_ID,
      accountFenceUntil: fence,
      actor: 'admin',
      jobOrigin: 'web',
      baseMode: 255,
      workingMode: 255,
      nonBinaryIntent: { enabled: true, tracker1: true, tracker2: false },
    });
    await beginApplying(store, {
      operationId: opOff0,
      transferMode: 'full',
      accountFenceUntil: fence,
      preparedAt: new Date(),
      actor: 'admin',
      jobOrigin: 'web',
      baseMode: 255,
      workingMode: 255,
      nonBinaryIntent: { enabled: true, tracker1: true, tracker2: false },
      stepPlan: [],
      baseFiles,
      workingFiles: zeroFiles,
      snapshot: { reason: 'pre_apply', projection: makeSynthPortal() },
      onCommit: async (tx) => {
        await markTrackerZeroSent(tx, GATE_PHONE, [1], opOff0);
      },
    });
    await markTransmitPending(store, opOff0, { accountFenceUntil: fence });
    await markTransmitting(store, opOff0, { dataCommSessionId: 'sess-11-off0' });
    await settleFromEvidence(store, {
      operationId: opOff0,
      expectedStatus: 'transmitting',
      evidence: {
        kind: 'authoritative',
        phase: 'transmit_complete',
        appliedSteps: [],
        sendTriggered: true,
      },
    });
    await settleS30({
      store,
      operation: must(await getCloudOperation(store, opOff0)),
      expectedStatus: 'verifying',
      pulledFiles: zeroFiles,
      modeEvidence: (f) => series30Adapter.directory.modeEvidence?.(f) ?? null,
      checkRoundTrip: (f, m) => series30Adapter.directory.checkRoundTrip(f, m),
    });
    const prefsOff0 = await getPrefs(store, GATE_PHONE);
    assert.equal(prefsOff0.tracker?.prevTime1, undefined);
    assert.equal(prefsOff0.tracker?.zeroSent1, undefined);
    assert.equal(must(must(await readCacheFiles(store, GATE_PHONE))['names.bin']).data[0x04], 0);
    assert.equal((await cacheStatus(store, GATE_PHONE)).edited, false);

    // Companion: off with raw still 5 before mark keeps 5 as unsent restore over new base '0'.
    await run(store, 'DELETE FROM gate_cloud_operations WHERE phone = $1', [GATE_PHONE]);
    await applyPull(store, GATE_PHONE, baseFiles, 255);
    await setPrefs(store, GATE_PHONE, {
      tracker: { enabled: false, tracker1: false, tracker2: false },
    });
    const opKeep5 = crypto.randomUUID();
    await createPreflightOperation(store, {
      operationId: opKeep5,
      phone: GATE_PHONE,
      accountLockKey: ACCOUNT_KEY,
      entrySystemId: ENTRY_ID,
      accountFenceUntil: fence,
      actor: 'admin',
      jobOrigin: 'web',
      baseMode: 255,
      workingMode: 255,
      nonBinaryIntent: { enabled: true, tracker1: true, tracker2: false },
    });
    await beginApplying(store, {
      operationId: opKeep5,
      transferMode: 'full',
      accountFenceUntil: fence,
      preparedAt: new Date(),
      actor: 'admin',
      jobOrigin: 'web',
      baseMode: 255,
      workingMode: 255,
      nonBinaryIntent: { enabled: true, tracker1: true, tracker2: false },
      stepPlan: [],
      baseFiles,
      workingFiles: zeroFiles,
      snapshot: { reason: 'pre_apply', projection: makeSynthPortal() },
      onCommit: async (tx) => {
        await markTrackerZeroSent(tx, GATE_PHONE, [1], opKeep5);
      },
    });
    await markTransmitPending(store, opKeep5, { accountFenceUntil: fence });
    await markTransmitting(store, opKeep5, { dataCommSessionId: 'sess-11-keep5' });
    await settleFromEvidence(store, {
      operationId: opKeep5,
      expectedStatus: 'transmitting',
      evidence: {
        kind: 'authoritative',
        phase: 'transmit_complete',
        appliedSteps: [],
        sendTriggered: true,
      },
    });
    await settleS30({
      store,
      operation: must(await getCloudOperation(store, opKeep5)),
      expectedStatus: 'verifying',
      pulledFiles: zeroFiles,
      modeEvidence: (f) => series30Adapter.directory.modeEvidence?.(f) ?? null,
      checkRoundTrip: (f, m) => series30Adapter.directory.checkRoundTrip(f, m),
    });
    assert.equal(must(must(await readBaseFiles(store, GATE_PHONE)).files['names.bin'])[0x04], 0);
    assert.equal(must(must(await readCacheFiles(store, GATE_PHONE))['names.bin']).data[0x04], 5);
    assert.equal((await cacheStatus(store, GATE_PHONE)).edited, true);
  }),
);

test(
  'M-3 Scenario 13: refused website settings save on Tracker 05 -> 0 emits exact operator message',
  withStore(async (store) => {
    const baseFiles = synthFiles({ relay1Time: '5' });
    const gate = await seedCloudGate(store, baseFiles);
    await setPrefs(store, GATE_PHONE, {
      tracker: { enabled: true, tracker1: true, tracker2: false, prevTime1: '5' },
    });
    const portalBefore = portalWithRelay1(
      makeSynthPortal({ trackerEnabled: true, tracker1Enabled: true }),
      '05',
    );
    await withFakeSidecar(portalBefore, async (url, fake) => {
      fake.applyError = {
        code: 'CLOUD_STATE_CONFLICT',
        message: 'Website refused relay save',
        appliedSteps: [
          {
            stepId: 's1',
            kind: 'update_relays',
            status: 'applied',
            at: new Date().toISOString(),
          },
        ],
      };
      const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
      const transport = createDkCloudOverlayTransport(gate, makeDummyInner(baseFiles), {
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
        prefs: await getPrefs(store, GATE_PHONE),
        prepareSend,
        decodeWorking: decodeS30,
      });
      await assert.rejects(
        () => transport.push(dummyReq, { files: plan.files, plan, actor: 'admin' }),
        (err: unknown) => {
          assert.ok(err instanceof DkCloudOperationError);
          assert.match(
            err.message,
            /Tracker forces Relay 1 strike time to 0; turn Tracker off in settings or save 0 on the DoorKing website\./,
          );
          return true;
        },
      );
    });
  }),
);

test(
  'M-3 Scenario 14 (all 5 subcases via scheduler recoverCloudOperations)',
  withStore(async (store) => {
    const baseFiles = synthFiles({ relay1Time: '5' });
    const zeroFiles = synthFiles({ relay1Time: '0' });
    const gate = await seedCloudGate(store, baseFiles);
    const portal = portalWithRelay1(
      makeSynthPortal({ trackerEnabled: true, tracker1Enabled: true }),
      '05',
    );
    const pastFence = new Date(Date.now() - 60_000);

    await withFakeSidecar(portal, async (url, fake) => {
      const serverConfig = loadTestServerConfig(url);
      const cloudConfig = makeCloudConfig(url);
      const modules = createModules(
        { config: serverConfig, store, cameras: createCameraRunner(), mailer: null },
        () => 0,
      );
      const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
      const jobs = createJobs({
        ...modules.context,
        ...modules.editing,
        ...modules.mail,
        ...modules.push,
        ...modules.snapshots,
        ...modules.webhooks,
        cloudSidecar: client,
        transportFor: (g) =>
          createDkCloudOverlayTransport(g, makeDummyInner(zeroFiles), {
            config: cloudConfig,
            store,
            client,
            decodeWorking: decodeS30,
            vocab: CAPTURED_VOCAB,
            pollIntervalMs: 5,
          }),
      });
      try {
        // Subcase 1: preflight refuses -> off -> website sets 0 -> pull 0 -> no unsent change.
        await setPrefs(store, GATE_PHONE, {
          tracker: { enabled: true, tracker1: true, tracker2: false, prevTime1: '5' },
        });
        const op1 = crypto.randomUUID();
        await createPreflightOperation(store, {
          operationId: op1,
          phone: GATE_PHONE,
          accountLockKey: ACCOUNT_KEY,
          entrySystemId: ENTRY_ID,
          accountFenceUntil: pastFence,
          actor: 'admin',
          jobOrigin: 'web',
          baseMode: 255,
          workingMode: 255,
          nonBinaryIntent: { enabled: true, tracker1: true, tracker2: false },
        });
        fake.ops.set(op1, {
          state: makeSidecarOperationState({
            operationId: op1,
            phase: 'failed',
            terminalStatus: 'failed',
            appliedSteps: [],
            error: { code: 'CLOUD_STATE_CONFLICT', message: 'Refused' },
          }),
          preflight: portal,
          applied: undefined,
          commands: {},
        });
        const onIntent = { enabled: true, tracker1: true, tracker2: false };
        await jobs.recoverCloudOperations();
        await waitForAppIdle({ jobs });
        assert.equal(must(await getCloudOperation(store, op1)).status, 'conflict');
        await setPrefs(store, GATE_PHONE, {
          tracker: { enabled: false, tracker1: false, tracker2: false },
        });
        await applyPull(store, GATE_PHONE, zeroFiles, 255);
        assert.equal((await cacheStatus(store, GATE_PHONE)).edited, false);

        // Subcase 2: ON send enters applying with zero steps and is cancelled via scheduler recoverCloudOperations.
        await run(store, 'DELETE FROM gate_cloud_operations WHERE phone = $1', [GATE_PHONE]);
        await applyPull(store, GATE_PHONE, baseFiles, 255);
        await setPrefs(store, GATE_PHONE, { tracker: { ...onIntent, prevTime1: '5' } });
        const op2 = crypto.randomUUID();
        await createPreflightOperation(store, {
          operationId: op2,
          phone: GATE_PHONE,
          accountLockKey: ACCOUNT_KEY,
          entrySystemId: ENTRY_ID,
          accountFenceUntil: pastFence,
          actor: 'admin',
          jobOrigin: 'web',
          baseMode: 255,
          workingMode: 255,
          nonBinaryIntent: onIntent,
        });
        await beginApplying(store, {
          operationId: op2,
          transferMode: 'full',
          accountFenceUntil: pastFence,
          preparedAt: new Date(),
          actor: 'admin',
          jobOrigin: 'web',
          baseMode: 255,
          workingMode: 255,
          nonBinaryIntent: onIntent,
          stepPlan: [],
          baseFiles,
          workingFiles: zeroFiles,
          snapshot: { reason: 'pre_apply', projection: portal },
          onCommit: async (tx) => {
            await markTrackerZeroSent(tx, GATE_PHONE, [1], op2);
          },
        });
        fake.ops.set(op2, {
          state: makeSidecarOperationState({
            operationId: op2,
            phase: 'cancelled',
            terminalStatus: 'cancelled',
            appliedSteps: [],
          }),
          preflight: portal,
          applied: undefined,
          commands: {},
        });
        await jobs.recoverCloudOperations();
        await waitForAppIdle({ jobs });
        assert.equal(must(await getCloudOperation(store, op2)).status, 'cancelled');
        assert.equal((await getPrefs(store, GATE_PHONE)).tracker?.zeroSent1, undefined);
        assert.equal((await getPrefs(store, GATE_PHONE)).tracker?.prevTime1, '5');

        // Subcase 3a: frozen ON intent; pre-mark off + explicit 0 -> mark -> zero-write via scheduler recoverCloudOperations
        // keeps explicit 5->0 unsent with no prevTime1/zeroSent1; later pull 0 clears it.
        await run(store, 'DELETE FROM gate_cloud_operations WHERE phone = $1', [GATE_PHONE]);
        await applyPull(store, GATE_PHONE, baseFiles, 255);
        await setPrefs(store, GATE_PHONE, { tracker: { ...onIntent, prevTime1: '5' } });
        const off3a = await reconcileTrackerOnSwitch(
          store,
          GATE_PHONE,
          { enabled: false, tracker1: false, tracker2: false },
          CLOUD_CAPS,
        );
        await setPrefs(store, GATE_PHONE, { tracker: off3a.tracker });
        await writeCacheFiles(store, GATE_PHONE, zeroFiles, 255, { explicitRelays: [1] });
        const op3 = crypto.randomUUID();
        await createPreflightOperation(store, {
          operationId: op3,
          phone: GATE_PHONE,
          accountLockKey: ACCOUNT_KEY,
          entrySystemId: ENTRY_ID,
          accountFenceUntil: pastFence,
          actor: 'admin',
          jobOrigin: 'web',
          baseMode: 255,
          workingMode: 255,
          nonBinaryIntent: onIntent,
        });
        await beginApplying(store, {
          operationId: op3,
          transferMode: 'full',
          accountFenceUntil: pastFence,
          preparedAt: new Date(),
          actor: 'admin',
          jobOrigin: 'web',
          baseMode: 255,
          workingMode: 255,
          nonBinaryIntent: onIntent,
          stepPlan: [],
          baseFiles,
          workingFiles: zeroFiles,
          snapshot: { reason: 'pre_apply', projection: portal },
          onCommit: async (tx) => {
            await markTrackerZeroSent(tx, GATE_PHONE, [1], op3);
          },
        });
        fake.ops.set(op3, {
          state: makeSidecarOperationState({
            operationId: op3,
            phase: 'failed',
            terminalStatus: 'failed',
            appliedSteps: [],
            error: { code: 'CLOUD_STATE_CONFLICT', message: 'Refused' },
          }),
          preflight: portal,
          applied: undefined,
          commands: {},
        });
        await jobs.recoverCloudOperations();
        await waitForAppIdle({ jobs });
        assert.equal(must(await getCloudOperation(store, op3)).status, 'conflict');
        assert.equal((await getPrefs(store, GATE_PHONE)).tracker?.prevTime1, undefined);
        assert.equal((await getPrefs(store, GATE_PHONE)).tracker?.zeroSent1, undefined);
        assert.equal(
          must(must(await readCacheFiles(store, GATE_PHONE))['names.bin']).data[0x04],
          0,
        );
        assert.equal((await cacheStatus(store, GATE_PHONE)).edited, true);
        await applyPull(store, GATE_PHONE, zeroFiles, 255);
        assert.equal((await cacheStatus(store, GATE_PHONE)).edited, false);

        // Subcase 3b (companion): frozen ON intent; pre-mark off with raw still 5 -> mark -> zero-write via scheduler
        // recoverCloudOperations keeps raw 5 with no prevTime1/zeroSent1 and no unsent strike-time change.
        await run(store, 'DELETE FROM gate_cloud_operations WHERE phone = $1', [GATE_PHONE]);
        await applyPull(store, GATE_PHONE, baseFiles, 255);
        await setPrefs(store, GATE_PHONE, { tracker: { ...onIntent, prevTime1: '5' } });
        const off3b = await reconcileTrackerOnSwitch(
          store,
          GATE_PHONE,
          { enabled: false, tracker1: false, tracker2: false },
          CLOUD_CAPS,
        );
        await setPrefs(store, GATE_PHONE, { tracker: off3b.tracker });
        const op3b = crypto.randomUUID();
        await createPreflightOperation(store, {
          operationId: op3b,
          phone: GATE_PHONE,
          accountLockKey: ACCOUNT_KEY,
          entrySystemId: ENTRY_ID,
          accountFenceUntil: pastFence,
          actor: 'admin',
          jobOrigin: 'web',
          baseMode: 255,
          workingMode: 255,
          nonBinaryIntent: onIntent,
        });
        await beginApplying(store, {
          operationId: op3b,
          transferMode: 'full',
          accountFenceUntil: pastFence,
          preparedAt: new Date(),
          actor: 'admin',
          jobOrigin: 'web',
          baseMode: 255,
          workingMode: 255,
          nonBinaryIntent: onIntent,
          stepPlan: [],
          baseFiles,
          workingFiles: zeroFiles,
          snapshot: { reason: 'pre_apply', projection: portal },
          onCommit: async (tx) => {
            await markTrackerZeroSent(tx, GATE_PHONE, [1], op3b);
          },
        });
        fake.ops.set(op3b, {
          state: makeSidecarOperationState({
            operationId: op3b,
            phase: 'failed',
            terminalStatus: 'failed',
            appliedSteps: [],
            error: { code: 'CLOUD_STATE_CONFLICT', message: 'Refused' },
          }),
          preflight: portal,
          applied: undefined,
          commands: {},
        });
        await jobs.recoverCloudOperations();
        await waitForAppIdle({ jobs });
        assert.equal(must(await getCloudOperation(store, op3b)).status, 'conflict');
        assert.equal((await getPrefs(store, GATE_PHONE)).tracker?.prevTime1, undefined);
        assert.equal((await getPrefs(store, GATE_PHONE)).tracker?.zeroSent1, undefined);
        assert.equal(
          must(must(await readCacheFiles(store, GATE_PHONE))['names.bin']).data[0x04],
          5,
        );
        assert.equal((await cacheStatus(store, GATE_PHONE)).edited, false);

        // Subcase 4: earlier uncertain attempt's marker survives a later refused attempt via scheduler recoverCloudOperations.
        await run(store, 'DELETE FROM gate_cloud_operations WHERE phone = $1', [GATE_PHONE]);
        await applyPull(store, GATE_PHONE, baseFiles, 255);
        await setPrefs(store, GATE_PHONE, { tracker: { ...onIntent, prevTime1: '5' } });
        const opEarlier = crypto.randomUUID();
        const opLater = crypto.randomUUID();
        await markTrackerZeroSent(store, GATE_PHONE, [1], opEarlier);
        await createPreflightOperation(store, {
          operationId: opLater,
          phone: GATE_PHONE,
          accountLockKey: ACCOUNT_KEY,
          entrySystemId: ENTRY_ID,
          accountFenceUntil: pastFence,
          actor: 'admin',
          jobOrigin: 'web',
          baseMode: 255,
          workingMode: 255,
          nonBinaryIntent: onIntent,
        });
        await beginApplying(store, {
          operationId: opLater,
          transferMode: 'full',
          accountFenceUntil: pastFence,
          preparedAt: new Date(),
          actor: 'admin',
          jobOrigin: 'web',
          baseMode: 255,
          workingMode: 255,
          nonBinaryIntent: onIntent,
          stepPlan: [],
          baseFiles,
          workingFiles: zeroFiles,
          snapshot: { reason: 'pre_apply', projection: portal },
          onCommit: async (tx) => {
            await markTrackerZeroSent(tx, GATE_PHONE, [1], opLater);
          },
        });
        fake.ops.set(opLater, {
          state: makeSidecarOperationState({
            operationId: opLater,
            phase: 'failed',
            terminalStatus: 'failed',
            appliedSteps: [],
            error: { code: 'CLOUD_STATE_CONFLICT', message: 'Refused' },
          }),
          preflight: portal,
          applied: undefined,
          commands: {},
        });
        await jobs.recoverCloudOperations();
        await waitForAppIdle({ jobs });
        assert.equal(must(await getCloudOperation(store, opLater)).status, 'conflict');
        assert.equal((await getPrefs(store, GATE_PHONE)).tracker?.zeroSent1, opEarlier);

        // Subcase 5: Tracker switched off while the refused attempt was still running.
        await run(store, 'DELETE FROM gate_cloud_operations WHERE phone = $1', [GATE_PHONE]);
        await applyPull(store, GATE_PHONE, baseFiles, 255);
        await setPrefs(store, GATE_PHONE, { tracker: { ...onIntent, prevTime1: '5' } });
        const op5 = crypto.randomUUID();
        await createPreflightOperation(store, {
          operationId: op5,
          phone: GATE_PHONE,
          accountLockKey: ACCOUNT_KEY,
          entrySystemId: ENTRY_ID,
          accountFenceUntil: pastFence,
          actor: 'admin',
          jobOrigin: 'web',
          baseMode: 255,
          workingMode: 255,
          nonBinaryIntent: onIntent,
        });
        await beginApplying(store, {
          operationId: op5,
          transferMode: 'full',
          accountFenceUntil: pastFence,
          preparedAt: new Date(),
          actor: 'admin',
          jobOrigin: 'web',
          baseMode: 255,
          workingMode: 255,
          nonBinaryIntent: onIntent,
          stepPlan: [],
          baseFiles,
          workingFiles: zeroFiles,
          snapshot: { reason: 'pre_apply', projection: portal },
          onCommit: async (tx) => {
            await markTrackerZeroSent(tx, GATE_PHONE, [1], op5);
          },
        });
        const offMid = await reconcileTrackerOnSwitch(
          store,
          GATE_PHONE,
          { enabled: false, tracker1: false, tracker2: false },
          CLOUD_CAPS,
        );
        await setPrefs(store, GATE_PHONE, { tracker: offMid.tracker });
        fake.ops.set(op5, {
          state: makeSidecarOperationState({
            operationId: op5,
            phase: 'failed',
            terminalStatus: 'failed',
            appliedSteps: [],
            error: { code: 'CLOUD_STATE_CONFLICT', message: 'Refused' },
          }),
          preflight: portal,
          applied: undefined,
          commands: {},
        });
        await jobs.recoverCloudOperations();
        await waitForAppIdle({ jobs });
        assert.equal(must(await getCloudOperation(store, op5)).status, 'conflict');
        assert.equal((await getPrefs(store, GATE_PHONE)).tracker?.zeroSent1, undefined);
        assert.equal((await getPrefs(store, GATE_PHONE)).tracker?.prevTime1, undefined);
        assert.equal(gate.phoneNumber, GATE_PHONE);
      } finally {
        await waitForAppIdle({ jobs });
      }
    });
  }),
);

test(
  'B-4: null/missing antiPassBackEnabled fails portalProjectionSchema; mismatch note appears at preflight & History only',
  withStore(async (store) => {
    const basePortal = makeSynthPortal();
    const withNull = structuredClone(basePortal) as unknown as Record<
      string,
      Record<string, unknown>
    >;
    must(withNull.systemInfo).antiPassBackEnabled = null;
    assert.equal(portalProjectionSchema.safeParse(withNull).success, false);
    const withMissing = structuredClone(basePortal) as unknown as Record<
      string,
      Record<string, unknown>
    >;
    delete must(withMissing.systemInfo).antiPassBackEnabled;
    assert.equal(portalProjectionSchema.safeParse(withMissing).success, false);

    const baseFiles = synthFiles({ relay1Time: '5' });
    const gate = await seedCloudGate(store, baseFiles);
    await editResidentName(store, GATE_PHONE, '101', 'ALICE B4');
    await setPrefs(store, GATE_PHONE, { gateConfig: { antiPassBack: 'Y' } });
    const apbOffPortal = portalWithRelay1(
      {
        ...basePortal,
        systemInfo: { ...basePortal.systemInfo, antiPassBackEnabled: false },
      },
      '05',
    );
    await withFakeSidecar(apbOffPortal, async (url, fake) => {
      fake.appliedProjection = {
        ...apbOffPortal,
        residents: apbOffPortal.residents.map((r) =>
          r.directoryCode === '101' ? { ...r, name: 'ALICE B4' } : r,
        ),
      };
      const serverConfig = loadTestServerConfig(url);
      const cloudConfig = makeCloudConfig(url);
      const modules = createModules(
        { config: serverConfig, store, cameras: createCameraRunner(), mailer: null },
        () => 0,
      );
      const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
      const jobs = createJobs({
        ...modules.context,
        ...modules.editing,
        ...modules.mail,
        ...modules.push,
        ...modules.snapshots,
        ...modules.webhooks,
        cloudSidecar: client,
        transportFor: (g) =>
          createDkCloudOverlayTransport(g, makeDummyInner(baseFiles), {
            config: cloudConfig,
            store,
            client,
            decodeWorking: decodeS30,
            vocab: CAPTURED_VOCAB,
            pollIntervalMs: 5,
          }),
      });
      try {
        const routes: Route[] = connectionsRoutes({ ...modules, jobs });
        const getSend = must(
          routes.find((r) => r.method === 'GET' && r.pattern === '/api/gates/:phone/send'),
        );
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
        const [, previewBody] = (await getSend.handler({
          session,
          gate,
          body: {},
          params: { phone: GATE_PHONE },
          req: { query: {}, headers: {} } as never,
          reply: {} as never,
        })) as [number, { notes?: Array<{ code: string }> }];
        assert.equal(
          (previewBody.notes ?? []).some((n) => n.code === 'PORTAL_CAPABILITY_OFF'),
          false,
        );

        const transport = createDkCloudOverlayTransport(gate, makeDummyInner(baseFiles), {
          config: cloudConfig,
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
          prefs: await getPrefs(store, GATE_PHONE),
          prepareSend,
          decodeWorking: decodeS30,
        });
        const collectedNotes: DormantNote[] = [];
        await transport.push(dummyReq, {
          files: plan.files,
          plan,
          actor: 'admin',
          onNotes: (notes) => collectedNotes.push(...notes),
        });
        assert.ok(
          collectedNotes.some(
            (n) =>
              n.scope === 'gateConfig' &&
              n.key === 'antiPassBack' &&
              n.code === 'PORTAL_CAPABILITY_OFF',
          ),
          JSON.stringify(collectedNotes),
        );
      } finally {
        await waitForAppIdle({ jobs });
      }
    });
  }),
);

test(
  'B-6: portal snapshot restore notRestored reports reverted edits and omits surviving edits',
  withStore(async (store) => {
    const initialFiles = synthFiles({
      relay1Time: '5',
      relayPostalSwitch: '00000000',
      apbRelaysIn: '',
    });
    const initialState = decodeS30(initialFiles, 255);
    const baseFiles = series30Adapter.directory.buildFiles(initialFiles, 255, {
      ...initialState,
      residents: [
        ...initialState.residents,
        {
          directoryCode: '901',
          name: 'ELECTRICIAN',
          type: 'Vendor',
          hidden: false,
          areaCode: '212',
          phone: '555-0191',
          entryCode: '',
          securityLevel: 1,
          floor: 0,
          elevatorRef: 1,
        },
      ],
    });
    assert.deepEqual(decodeS30(baseFiles, 255).extra ?? {}, {});
    const gate = await seedCloudGate(store, baseFiles);

    // Stage separate unsent edits on working copy:
    // - vendor 900 phone, vendor 901 areaCode
    // - sparse relay control apbRelaysIn ('10'), bits 3..7 on relayPostalSwitch ('00010000')
    // - extra header byte 0x12 (base has NO extra header bytes)
    // - surviving edit relay1Time ('9', matching snapshot '09')
    const baseState = decodeS30(baseFiles, 255);
    const workingBuilt = series30Adapter.directory.buildFiles(baseFiles, 255, {
      ...baseState,
      residents: baseState.residents.map((r) => {
        if (r.directoryCode === '900') return { ...r, phone: '555-0999' };
        if (r.directoryCode === '901') return { ...r, areaCode: '800' };
        return r;
      }),
      settings: {
        ...baseState.settings,
        relay1Time: '9',
        relayPostalSwitch: '00010000',
        apbRelaysIn: '10',
      },
    });
    const workingBuf = Buffer.from(must(workingBuilt['names.bin']));
    workingBuf[0x12] = 0x55;
    await writeCacheFiles(store, GATE_PHONE, { ...workingBuilt, 'names.bin': workingBuf }, 255);

    const basePortal = portalWithRelay1(makeSynthPortal(), '09');
    const relaysIn: Record<number, boolean> = { ...basePortal.antiPassBack.relaysIn, 0: true };
    delete relaysIn[10];
    const snapshotPortal: PortalContent = {
      ...basePortal,
      vendors: [
        ...basePortal.vendors,
        makePortalVendor({
          id: 'ven-901',
          directoryCode: '901',
          name: 'ELECTRICIAN',
          entryCode: '',
          securityLevel: '01',
          elevatorRefno: '1',
          cards: [],
        }),
      ],
      systemInfo: {
        ...basePortal.systemInfo,
        relays: basePortal.systemInfo.relays.map((r) =>
          r.relayIndex === 0 ? { ...r, postal: true } : r,
        ),
      },
      antiPassBack: {
        ...basePortal.antiPassBack,
        relaysIn,
        resetFacilityCounter: false,
        facilityCounter: '1234',
        enableResyncList: false,
        resyncList: ['101', '', '', '', ''],
      },
    };
    const opId = crypto.randomUUID();
    const fence = new Date(Date.now() + 60_000);
    await createPreflightOperation(store, {
      operationId: opId,
      phone: GATE_PHONE,
      accountLockKey: ACCOUNT_KEY,
      entrySystemId: ENTRY_ID,
      accountFenceUntil: fence,
      actor: 'admin',
      jobOrigin: 'web',
      baseMode: 255,
      workingMode: 255,
      nonBinaryIntent: null,
    });
    await beginApplying(store, {
      operationId: opId,
      transferMode: 'full',
      accountFenceUntil: fence,
      preparedAt: new Date(),
      actor: 'admin',
      jobOrigin: 'web',
      baseMode: 255,
      workingMode: 255,
      nonBinaryIntent: null,
      stepPlan: [],
      baseFiles,
      workingFiles: baseFiles,
      snapshot: { reason: 'pre_apply', projection: snapshotPortal },
    });
    await settleFromEvidence(store, {
      operationId: opId,
      expectedStatus: 'applying',
      evidence: { kind: 'authoritative', phase: 'failed', appliedSteps: [] },
    });
    const [snapshot] = await listCloudSnapshots(store, GATE_PHONE);
    assert.ok(snapshot);

    const serverConfig = loadTestServerConfig('http://127.0.0.1:1');
    const modules = createModules(
      { config: serverConfig, store, cameras: createCameraRunner(), mailer: null },
      () => 0,
    );
    const routes: Route[] = portalRoutes(modules);
    const restoreRoute = must(
      routes.find(
        (r) => r.method === 'POST' && r.pattern === '/api/gates/:phone/cloud-snapshots/:id/restore',
      ),
    );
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
    const [status, body] = (await restoreRoute.handler({
      session,
      gate,
      body: {},
      params: { phone: GATE_PHONE, id: snapshot.id },
      req: { query: {}, headers: {} } as never,
      reply: {} as never,
    })) as [number, { notRestored?: string[] }];
    assert.equal(status, 200, JSON.stringify(body));
    const notRestored = body.notRestored ?? [];
    assert.ok(
      notRestored.includes('Vendor 900: unsent phone edit was reverted to base.'),
      JSON.stringify(notRestored),
    );
    assert.ok(
      notRestored.includes('Vendor 901: unsent area code edit was reverted to base.'),
      JSON.stringify(notRestored),
    );
    assert.ok(notRestored.includes('apbRelaysIn'), JSON.stringify(notRestored));
    assert.ok(notRestored.includes('relayPostalSwitch'), JSON.stringify(notRestored));
    assert.ok(notRestored.includes('apbCounterReset'), JSON.stringify(notRestored));
    assert.ok(notRestored.includes('apbResyncList'), JSON.stringify(notRestored));
    assert.ok(notRestored.includes('extraHeaderBytes'), JSON.stringify(notRestored));
    assert.equal(notRestored.includes('relay1Time'), false, JSON.stringify(notRestored));
  }),
);

test(
  'A-4: portal snapshot restore of relay1Time 00 clears unlocked prevTime1 and zeroSent1 markers',
  withStore(async (store) => {
    const baseFiles = synthFiles({ relay1Time: '5' });
    const gate = await seedCloudGate(store, baseFiles);
    await setPrefs(store, GATE_PHONE, {
      tracker: {
        enabled: false,
        tracker1: false,
        tracker2: false,
        prevTime1: '5',
        zeroSent1: 'stale-attempt',
      },
    });
    const snapshotPortal = portalWithRelay1(makeSynthPortal(), '00');
    const opId = crypto.randomUUID();
    const fence = new Date(Date.now() + 60_000);
    await createPreflightOperation(store, {
      operationId: opId,
      phone: GATE_PHONE,
      accountLockKey: ACCOUNT_KEY,
      entrySystemId: ENTRY_ID,
      accountFenceUntil: fence,
      actor: 'admin',
      jobOrigin: 'web',
      baseMode: 255,
      workingMode: 255,
      nonBinaryIntent: null,
    });
    await beginApplying(store, {
      operationId: opId,
      transferMode: 'full',
      accountFenceUntil: fence,
      preparedAt: new Date(),
      actor: 'admin',
      jobOrigin: 'web',
      baseMode: 255,
      workingMode: 255,
      nonBinaryIntent: null,
      stepPlan: [],
      baseFiles,
      workingFiles: baseFiles,
      snapshot: { reason: 'pre_apply', projection: snapshotPortal },
    });
    await settleFromEvidence(store, {
      operationId: opId,
      expectedStatus: 'applying',
      evidence: { kind: 'authoritative', phase: 'failed', appliedSteps: [] },
    });
    const [snapshot] = await listCloudSnapshots(store, GATE_PHONE);
    assert.ok(snapshot);

    const serverConfig = loadTestServerConfig('http://127.0.0.1:1');
    const modules = createModules(
      { config: serverConfig, store, cameras: createCameraRunner(), mailer: null },
      () => 0,
    );
    const restoreRoute = must(
      portalRoutes(modules).find(
        (r) => r.method === 'POST' && r.pattern === '/api/gates/:phone/cloud-snapshots/:id/restore',
      ),
    );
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
    const [status, body] = (await restoreRoute.handler({
      session,
      gate,
      body: {},
      params: { phone: GATE_PHONE, id: snapshot.id },
      req: { query: {}, headers: {} } as never,
      reply: {} as never,
    })) as [number, unknown];
    assert.equal(status, 200, JSON.stringify(body));

    const cached = await readCacheFiles(store, GATE_PHONE);
    const workingDecoded = decodeS30(
      {
        'names.bin': must(cached['names.bin']).data,
        'phone.bin': must(cached['phone.bin']).data,
        'cards.bin': must(cached['cards.bin']).data,
      },
      255,
    );
    assert.equal(workingDecoded.settings.relay1Time, '0');
    const prepared = await prepareSend(store, GATE_PHONE);
    const preparedDecoded = decodeS30(prepared.files, 255);
    assert.equal(preparedDecoded.settings.relay1Time, '0');
    const afterTracker = (await getPrefs(store, GATE_PHONE)).tracker;
    assert.equal(afterTracker?.prevTime1, undefined);
    assert.equal(afterTracker?.zeroSent1, undefined);
  }),
);

test(
  'A-5: real send jobs persist PORTAL_CAPABILITY_OFF into listHistory notes on preflight refusal, failed check pull, and success',
  withStore(async (store) => {
    const runCase = async (
      mode: 'preflight_refusal' | 'failed_check_pull' | 'success',
    ): Promise<void> => {
      await run(store, 'DELETE FROM history WHERE phone = $1', [GATE_PHONE]);
      await run(store, 'DELETE FROM gate_cloud_operations WHERE phone = $1', [GATE_PHONE]);
      await run(store, 'DELETE FROM managed_gates WHERE phone = $1', [GATE_PHONE]);
      await run(store, 'DELETE FROM prefs WHERE phone = $1', [GATE_PHONE]);
      const baseFiles = synthFiles({ relay1Time: '5' });
      const gate = await seedCloudGate(store, baseFiles);
      if (mode === 'preflight_refusal') {
        await writeCacheFiles(
          store,
          GATE_PHONE,
          synthFiles({ relay1Time: '5', apbMode: 'Active' }),
          255,
        );
      }
      await editResidentName(store, GATE_PHONE, '101', 'ALICE A5');
      await setPrefs(store, GATE_PHONE, { gateConfig: { antiPassBack: 'Y' } });
      const portalBefore = portalWithRelay1(
        {
          ...makeSynthPortal(),
          systemInfo: { ...makeSynthPortal().systemInfo, antiPassBackEnabled: false },
        },
        '05',
      );
      const portalAfter = {
        ...portalBefore,
        residents: portalBefore.residents.map((r) =>
          r.directoryCode === '101' ? { ...r, name: 'ALICE A5' } : r,
        ),
      };
      const expectedFiles = {
        ...baseFiles,
        ...series30Adapter.directory.buildFiles(baseFiles, 255, {
          ...decodeS30(baseFiles, 255),
          residents: decodeS30(baseFiles, 255).residents.map((r) =>
            r.directoryCode === '101' ? { ...r, name: 'ALICE A5' } : r,
          ),
        }),
      };

      await withFakeSidecar(portalBefore, async (url, fake) => {
        fake.appliedProjection = portalAfter;
        const serverConfig = loadTestServerConfig(url);
        const cloudConfig = makeCloudConfig(url);
        const modules = createModules(
          { config: serverConfig, store, cameras: createCameraRunner(), mailer: null },
          () => 0,
        );
        const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
        const inner = makeDummyInner(expectedFiles);
        if (mode === 'failed_check_pull') {
          inner.pull = async () => {
            throw new Error('simulated check pull failure');
          };
        }
        const jobs = createJobs({
          ...modules.context,
          ...modules.editing,
          ...modules.mail,
          ...modules.push,
          ...modules.snapshots,
          ...modules.webhooks,
          cloudSidecar: client,
          transportFor: (g) =>
            createDkCloudOverlayTransport(g, inner, {
              config: cloudConfig,
              store,
              client,
              decodeWorking: decodeS30,
              vocab: CAPTURED_VOCAB,
              pollIntervalMs: 5,
            }),
        });
        try {
          const prepared = await jobs.prepareGateSend(gate);
          const sessionConfig = normalizeSessionConfig(gate, {}, GATE_DEFAULTS, CLOUD_CAPS);
          const claim = await jobs.acquireAccount(gate, { send: true });
          const job = await jobs.startSend(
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
          await waitForAppIdle({ ...modules, jobs });
          const history = await listHistory(store, GATE_PHONE, 20);
          const sendEntry = history.find((e) => e.action === 'send');
          assert.ok(
            sendEntry,
            `${mode}: expected send history entry in ${JSON.stringify(history)}`,
          );
          const opRow = await one<{ status: string }>(
            store,
            'SELECT status FROM gate_cloud_operations WHERE phone = $1 ORDER BY created_at DESC LIMIT 1',
            [GATE_PHONE],
          );
          const expectedByMode = {
            preflight_refusal: {
              state: 'failed',
              sendResult: 'stoppedBeforeSend',
              errorCode: 'CLOUD_STATE_CONFLICT',
              applyCount: 0,
              transmitCount: 0,
              opStatus: 'conflict',
              historyResult: 'failed',
            },
            failed_check_pull: {
              state: 'failed',
              sendResult: undefined,
              errorCode: 'CLOUD_TRANSMIT_UNKNOWN',
              applyCount: 1,
              transmitCount: 1,
              opStatus: 'transmit_unknown',
              historyResult: 'failed',
            },
            success: {
              state: 'done',
              sendResult: 'sent',
              errorCode: undefined,
              applyCount: 1,
              transmitCount: 1,
              opStatus: 'verified',
              historyResult: 'done',
            },
          } as const;
          const expected = expectedByMode[mode];
          assert.equal(job.state, expected.state, job.error);
          assert.equal(job.sendResult, expected.sendResult);
          assert.equal(job.errorCode, expected.errorCode);
          assert.equal(fake.applyCount, expected.applyCount);
          assert.equal(fake.transmitCount, expected.transmitCount);
          assert.equal(opRow?.status, expected.opStatus);
          assert.equal(sendEntry.result, expected.historyResult);
          if (mode === 'preflight_refusal') {
            assert.match(job.error ?? '', /Anti-Pass Back is disabled in DK Cloud/);
            assert.match(sendEntry.error ?? '', /Anti-Pass Back is disabled in DK Cloud/);
          }
          assert.ok(
            sendEntry.notes?.some(
              (n) =>
                n.scope === 'gateConfig' &&
                n.key === 'antiPassBack' &&
                n.code === 'PORTAL_CAPABILITY_OFF',
            ),
            `${mode}: expected PORTAL_CAPABILITY_OFF in ${JSON.stringify(sendEntry.notes)}`,
          );
        } finally {
          await waitForAppIdle({ ...modules, jobs });
        }
      });
    };

    await runCase('preflight_refusal');
    await runCase('failed_check_pull');
    await runCase('success');
  }),
);

test(
  'A-11: dormant TRACKER_LOCKED note reports storedValue alongside an unrelated edit',
  withStore(async (store) => {
    const baseFiles = synthFiles({ relay1Time: '5' });
    const gate = await seedCloudGate(store, baseFiles);
    await setPrefs(store, GATE_PHONE, {
      tracker: { enabled: true, tracker1: true, tracker2: false, prevTime1: '5' },
    });
    await editResidentName(store, GATE_PHONE, '101', 'ALICE A11');
    const portalBefore = portalWithRelay1(
      makeSynthPortal({ trackerEnabled: true, tracker1Enabled: true }),
      '00',
    );
    const portalAfter = {
      ...portalBefore,
      residents: portalBefore.residents.map((r) =>
        r.directoryCode === '101' ? { ...r, name: 'ALICE A11' } : r,
      ),
    };
    await withFakeSidecar(portalBefore, async (url, fake) => {
      fake.appliedProjection = portalAfter;
      const cloudConfig = makeCloudConfig(url);
      const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
      const transport = createDkCloudOverlayTransport(gate, makeDummyInner(baseFiles), {
        config: cloudConfig,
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
        prefs: await getPrefs(store, GATE_PHONE),
        prepareSend,
        decodeWorking: decodeS30,
      });
      const collectedNotes: DormantNote[] = [];
      const logLines: string[] = [];
      await transport.push(dummyReq, {
        files: plan.files,
        plan,
        actor: 'admin',
        onStatus: (line) => logLines.push(line),
        onNotes: (notes) => collectedNotes.push(...notes),
      });
      const opRow = await one<{ operation_id: string }>(
        store,
        'SELECT operation_id FROM gate_cloud_operations WHERE phone = $1 ORDER BY created_at DESC LIMIT 1',
        [GATE_PHONE],
      );
      const storedOp = must(await getCloudOperation(store, must(opRow).operation_id));
      assert.deepEqual(storedOp.maskedRelays, [1]);
      assert.ok(
        collectedNotes.some(
          (n) => n.key === 'relay1Time' && n.code === 'TRACKER_LOCKED' && /\(5s\)/.test(n.message),
        ),
        JSON.stringify(collectedNotes),
      );
      assert.ok(
        logLines.some((l) => l.includes('5')),
        JSON.stringify(logLines),
      );
    });
  }),
);

test(
  'M-3 Scenario 2 over DK Cloud: enable -> send -> off -> send -> later gate 0 has no unsent change',
  withStore(async (store) => {
    const baseFiles = synthFiles({ relay1Time: '5' });
    const gate = await seedCloudGate(store, baseFiles);
    const zeroFiles = synthFiles({ relay1Time: '0' });

    const runSend = async (
      portalBefore: PortalContent,
      portalAfter: PortalContent,
      pullFiles: Record<string, Buffer>,
      forceOverwrite = false,
    ) => {
      await withFakeSidecar(portalBefore, async (url, fake) => {
        fake.appliedProjection = portalAfter;
        const serverConfig = loadTestServerConfig(url);
        const cloudConfig = makeCloudConfig(url);
        const modules = createModules(
          { config: serverConfig, store, cameras: createCameraRunner(), mailer: null },
          () => 0,
        );
        const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
        const jobs = createJobs({
          ...modules.context,
          ...modules.editing,
          ...modules.mail,
          ...modules.push,
          ...modules.snapshots,
          ...modules.webhooks,
          cloudSidecar: client,
          transportFor: (g) =>
            createDkCloudOverlayTransport(g, makeDummyInner(pullFiles), {
              config: cloudConfig,
              store,
              client,
              decodeWorking: decodeS30,
              vocab: CAPTURED_VOCAB,
              pollIntervalMs: 5,
            }),
        });
        try {
          const prepared = await jobs.prepareGateSend(gate);
          const sessionConfig = normalizeSessionConfig(gate, {}, GATE_DEFAULTS, CLOUD_CAPS);
          const claim = await jobs.acquireAccount(gate, { send: true });
          await jobs.startSend(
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
            { forceOverwrite },
          );
          await waitForAppIdle({ ...modules, jobs });
          const pub = jobs.publicJobFor(gate);
          assert.equal(pub.state, 'done', `${pub.error ?? ''} | ${pub.log.join(' ; ')}`);
        } finally {
          await waitForAppIdle({ ...modules, jobs });
        }
      });
    };

    // Enable Tracker 1 and send (first send with no prior verified Tracker needs forceOverwrite).
    const onSwitch = await reconcileTrackerOnSwitch(
      store,
      GATE_PHONE,
      { enabled: true, tracker1: true, tracker2: false },
      CLOUD_CAPS,
    );
    await setPrefs(store, GATE_PHONE, { tracker: onSwitch.tracker });
    await runSend(
      portalWithRelay1(makeSynthPortal({ trackerEnabled: true, tracker1Enabled: false }), '05'),
      portalWithRelay1(makeSynthPortal({ trackerEnabled: true, tracker1Enabled: true }), '00'),
      zeroFiles,
      true,
    );
    // Switch Tracker off and send (proven Tracker matches portal, no forceOverwrite needed).
    const offSwitch = await reconcileTrackerOnSwitch(
      store,
      GATE_PHONE,
      { enabled: false, tracker1: false, tracker2: false },
      CLOUD_CAPS,
    );
    await setPrefs(store, GATE_PHONE, { tracker: offSwitch.tracker });
    await runSend(
      portalWithRelay1(makeSynthPortal({ trackerEnabled: true, tracker1Enabled: true }), '00'),
      portalWithRelay1(makeSynthPortal({ trackerEnabled: false, tracker1Enabled: false }), '05'),
      baseFiles,
    );
    // Later gate pull reading '0' leaves no unsent change.
    const pullResult = await applyPull(store, GATE_PHONE, zeroFiles, 255);
    assert.deepEqual(pullResult.conflicts, []);
    const status = await cacheStatus(store, GATE_PHONE);
    assert.equal(status.edited, false, JSON.stringify(status));
  }),
);

test(
  'M-3 Scenario 10: transmit_unknown after send 5 -> explicit save 0 -> recovery reads 5 keeps raw 0, clears markers, and leaves 5->0 unsent',
  withStore(async (store) => {
    const zeroFiles = synthFiles({ relay1Time: '0' });
    const fiveFiles = synthFiles({ relay1Time: '5' });
    await seedCloudGate(store, zeroFiles);
    await setPrefs(store, GATE_PHONE, {
      tracker: {
        enabled: false,
        tracker1: false,
        tracker2: false,
        prevTime1: '5',
        zeroSent1: 'attempt-0',
      },
    });
    const opId = crypto.randomUUID();
    const fence = new Date(Date.now() + 60_000);
    await createPreflightOperation(store, {
      operationId: opId,
      phone: GATE_PHONE,
      accountLockKey: ACCOUNT_KEY,
      entrySystemId: ENTRY_ID,
      accountFenceUntil: fence,
      actor: 'admin',
      jobOrigin: 'web',
      baseMode: 255,
      workingMode: 255,
      nonBinaryIntent: { enabled: false, tracker1: false, tracker2: false },
    });
    await beginApplying(store, {
      operationId: opId,
      transferMode: 'full',
      accountFenceUntil: fence,
      preparedAt: new Date(),
      actor: 'admin',
      jobOrigin: 'web',
      baseMode: 255,
      workingMode: 255,
      nonBinaryIntent: { enabled: false, tracker1: false, tracker2: false },
      stepPlan: [],
      baseFiles: zeroFiles,
      workingFiles: fiveFiles,
      snapshot: {
        reason: 'pre_apply',
        projection: portalWithRelay1(makeSynthPortal(), '00'),
      },
    });
    await markTransmitPending(store, opId, { accountFenceUntil: fence });
    await markTransmitting(store, opId, { dataCommSessionId: 'sess-scen-10' });
    await settleFromEvidence(store, {
      operationId: opId,
      expectedStatus: 'transmitting',
      evidence: { kind: 'lost', reason: 'sidecar_lost' },
    });
    assert.equal((await getCloudOperation(store, opId))?.status, 'transmit_unknown');

    // Explicit save of '0' changes no raw bytes, but drops prevTime1/zeroSent1.
    await writeCacheFiles(store, GATE_PHONE, zeroFiles, 255, { explicitRelays: [1] });
    const afterSaveTracker = (await getPrefs(store, GATE_PHONE)).tracker;
    assert.equal(afterSaveTracker?.prevTime1, undefined);
    assert.equal(afterSaveTracker?.zeroSent1, undefined);

    // Recovery pull reads '5' and settles the transmit_unknown op.
    const unknownOp = must(await getCloudOperation(store, opId));
    await settleS30({
      store,
      operation: unknownOp,
      expectedStatus: 'transmit_unknown',
      pulledFiles: fiveFiles,
      modeEvidence: (f) => series30Adapter.directory.modeEvidence?.(f) ?? null,
      checkRoundTrip: (f, m) => series30Adapter.directory.checkRoundTrip(f, m),
    });
    const cached = await readCacheFiles(store, GATE_PHONE);
    assert.equal(must(cached['names.bin']).data[0x04], 0);
    const baseAfter = must(await readBaseFiles(store, GATE_PHONE));
    assert.equal(must(baseAfter.files['names.bin'])[0x04], 5);
    const trackerAfter = (await getPrefs(store, GATE_PHONE)).tracker;
    assert.equal(trackerAfter?.prevTime1, undefined);
    assert.equal(trackerAfter?.zeroSent1, undefined);
    const prepared = await prepareSend(store, GATE_PHONE);
    assert.equal(must(prepared.files['names.bin'])[0x04], 0);
  }),
);

test(
  'M-3 Scenario 8: starting from no Tracker pref, enable over 5 -> verified send -> revert hides tracker and resolves target source as proven',
  withStore(async (store) => {
    const baseFiles = synthFiles({ relay1Time: '5' });
    const zeroFiles = synthFiles({ relay1Time: '0' });
    const gate = await seedCloudGate(store, baseFiles);
    assert.equal((await getPrefs(store, GATE_PHONE)).tracker, undefined);

    const serverConfig = loadTestServerConfig('http://127.0.0.1:1');
    const modules = createModules(
      { config: serverConfig, store, cameras: createCameraRunner(), mailer: null },
      () => 0,
    );
    const wcRoutes = workingCopyRoutes(modules);
    const getPrefsRoute = must(
      wcRoutes.find((r) => r.method === 'GET' && r.pattern === '/api/gates/:phone/prefs'),
    );
    const putPrefsRoute = must(
      wcRoutes.find((r) => r.method === 'PUT' && r.pattern === '/api/gates/:phone/prefs'),
    );
    const revertRoute = must(
      wcRoutes.find(
        (r) => r.method === 'POST' && r.pattern === '/api/gates/:phone/history/:id/revert',
      ),
    );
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
    const [putStatus] = (await putPrefsRoute.handler({
      session,
      gate,
      body: { tracker: { enabled: true, tracker1: true, tracker2: false } },
      params: { phone: GATE_PHONE },
      req: { query: {}, headers: {} } as never,
      reply: {} as never,
    })) as [number, unknown];
    assert.equal(putStatus, 200);
    const prefsHistory = (await listHistory(store, GATE_PHONE, 10)).find((e) =>
      e.summary.includes('Tracker'),
    );
    assert.ok(prefsHistory);

    const portalBefore = portalWithRelay1(
      makeSynthPortal({ trackerEnabled: true, tracker1Enabled: false }),
      '05',
    );
    const portalAfter = portalWithRelay1(
      makeSynthPortal({ trackerEnabled: true, tracker1Enabled: true }),
      '00',
    );
    await withFakeSidecar(portalBefore, async (url, fake) => {
      fake.appliedProjection = portalAfter;
      const scConfig = loadTestServerConfig(url);
      const cloudConfig = makeCloudConfig(url);
      const scModules = createModules(
        { config: scConfig, store, cameras: createCameraRunner(), mailer: null },
        () => 0,
      );
      const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
      const jobs = createJobs({
        ...scModules.context,
        ...scModules.editing,
        ...scModules.mail,
        ...scModules.push,
        ...scModules.snapshots,
        ...scModules.webhooks,
        cloudSidecar: client,
        transportFor: (g) =>
          createDkCloudOverlayTransport(g, makeDummyInner(zeroFiles), {
            config: cloudConfig,
            store,
            client,
            decodeWorking: decodeS30,
            vocab: CAPTURED_VOCAB,
            pollIntervalMs: 5,
          }),
      });
      try {
        const prepared = await jobs.prepareGateSend(gate);
        const sessionConfig = normalizeSessionConfig(gate, {}, GATE_DEFAULTS, CLOUD_CAPS);
        const claim = await jobs.acquireAccount(gate, { send: true });
        await jobs.startSend(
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
          { forceOverwrite: true },
        );
        await waitForAppIdle({ ...scModules, jobs });
        assert.equal(jobs.publicJobFor(gate).state, 'done', jobs.publicJobFor(gate).error ?? '');
      } finally {
        await waitForAppIdle({ ...scModules, jobs });
      }
    });

    const [revStatus] = (await revertRoute.handler({
      session,
      gate,
      body: {},
      params: { phone: GATE_PHONE, id: prefsHistory.id },
      req: { query: {}, headers: {} } as never,
      reply: {} as never,
    })) as [number, unknown];
    assert.equal(revStatus, 200);

    const [getStatus, prefsBody] = (await getPrefsRoute.handler({
      session,
      gate,
      body: {},
      params: { phone: GATE_PHONE },
      req: { query: {}, headers: {} } as never,
      reply: {} as never,
    })) as [number, Record<string, unknown>];
    assert.equal(getStatus, 200);
    assert.equal('tracker' in prefsBody, false, JSON.stringify(prefsBody));

    const savedTracker = trackerIntentFromPrefs(await getPrefs(store, GATE_PHONE));
    assert.equal(savedTracker, null);
    const pending = await getCloudPendingSendState(store, GATE_PHONE, ENTRY_ID, {
      overlayEnabled: true,
      supportsTracker: true,
      savedTracker,
    });
    const resolved = resolveTrackerTarget({
      saved: savedTracker,
      proven: pending.lastVerifiedTracker,
      beforeChain: null,
      live: { enabled: false, tracker1: false, tracker2: false },
    });
    assert.equal(resolved.source, 'proven');
    assert.deepEqual(resolved.value, { enabled: true, tracker1: true, tracker2: false });
    const baseAfter = must(await readBaseFiles(store, GATE_PHONE));
    assert.equal(must(baseAfter.files['names.bin'])[0x04], 0);
    const preparedAfter = await prepareSend(store, GATE_PHONE);
    assert.equal(must(preparedAfter.files['names.bin'])[0x04], 5);
    const status = await cacheStatus(store, GATE_PHONE);
    assert.equal(status.edited, true, JSON.stringify(status));
  }),
);

test(
  'A-10: unlocked send of unrelated edit with mid-send save 8 + Tracker on/off clears markers and keeps 8 unsent',
  withStore(async (store) => {
    const zeroFiles = synthFiles({ relay1Time: '0' });
    const eightFiles = synthFiles({ relay1Time: '8' });
    const gate = await seedCloudGate(store, zeroFiles);
    await editResidentName(store, GATE_PHONE, '101', 'ALICE A10');
    const portalBefore = portalWithRelay1(
      makeSynthPortal({ trackerEnabled: false, tracker1Enabled: false }),
      '00',
    );
    const portalAfter = {
      ...portalBefore,
      residents: portalBefore.residents.map((r) =>
        r.directoryCode === '101' ? { ...r, name: 'ALICE A10' } : r,
      ),
    };
    const expectedFiles = {
      ...zeroFiles,
      ...series30Adapter.directory.buildFiles(zeroFiles, 255, {
        ...decodeS30(zeroFiles, 255),
        residents: decodeS30(zeroFiles, 255).residents.map((r) =>
          r.directoryCode === '101' ? { ...r, name: 'ALICE A10' } : r,
        ),
      }),
    };

    await withFakeSidecar(portalBefore, async (url, fake) => {
      fake.appliedProjection = portalAfter;
      const serverConfig = loadTestServerConfig(url);
      const cloudConfig = makeCloudConfig(url);
      const modules = createModules(
        { config: serverConfig, store, cameras: createCameraRunner(), mailer: null },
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
        cloudSidecar: client,
        transportFor: (g) =>
          createDkCloudOverlayTransport(g, makeDummyInner(expectedFiles), {
            config: cloudConfig,
            store,
            client,
            decodeWorking: decodeS30,
            vocab: CAPTURED_VOCAB,
            pollIntervalMs: 5,
          }),
      });
      try {
        const plan = await customJobs.prepareGateSend(gate, { preview: true });
        const opId = crypto.randomUUID();
        const fence = new Date(Date.now() + 60_000);
        await createPreflightOperation(store, {
          operationId: opId,
          phone: GATE_PHONE,
          accountLockKey: ACCOUNT_KEY,
          entrySystemId: ENTRY_ID,
          accountFenceUntil: fence,
          actor: 'admin',
          jobOrigin: 'web',
          baseMode: 255,
          workingMode: 255,
          nonBinaryIntent: null,
        });
        await beginApplying(store, {
          operationId: opId,
          transferMode: 'full',
          accountFenceUntil: fence,
          preparedAt: new Date(),
          actor: 'admin',
          jobOrigin: 'web',
          baseMode: 255,
          workingMode: 255,
          nonBinaryIntent: null,
          stepPlan: [],
          baseFiles: zeroFiles,
          workingFiles: plan.storedFiles,
          snapshot: { reason: 'pre_apply', projection: portalBefore },
        });
        await markTransmitPending(store, opId, { accountFenceUntil: fence });
        await markTransmitting(store, opId, { dataCommSessionId: 'sess-a10' });
        await settleFromEvidence(store, {
          operationId: opId,
          expectedStatus: 'transmitting',
          evidence: {
            kind: 'authoritative',
            phase: 'transmit_complete',
            appliedSteps: [],
            sendTriggered: true,
          },
        });
        assert.equal((await getCloudOperation(store, opId))?.status, 'verifying');

        // Mid-send: save '8', switch Tracker on then off (creating zeroSent1: 'base').
        await writeCacheFiles(store, GATE_PHONE, eightFiles, 255, { explicitRelays: [1] });
        const switchedOn = await reconcileTrackerOnSwitch(
          store,
          GATE_PHONE,
          { enabled: true, tracker1: true, tracker2: false },
          CLOUD_CAPS,
        );
        await setPrefs(store, GATE_PHONE, { tracker: switchedOn.tracker });
        const switchedOff = await reconcileTrackerOnSwitch(
          store,
          GATE_PHONE,
          { enabled: false, tracker1: false, tracker2: false },
          CLOUD_CAPS,
        );
        await setPrefs(store, GATE_PHONE, { tracker: switchedOff.tracker });
        assert.equal((await getPrefs(store, GATE_PHONE)).tracker?.zeroSent1, 'base');
        assert.equal((await getPrefs(store, GATE_PHONE)).tracker?.prevTime1, '8');

        fake.ops.set(opId, {
          state: makeSidecarOperationState({
            operationId: opId,
            phase: 'transmit_complete',
            sendTriggered: true,
          }),
          preflight: portalBefore,
          applied: portalAfter,
          commands: {},
        });
        await customJobs.recoverCloudOperations();
        await waitForAppIdle({ jobs: customJobs });

        assert.equal((await getCloudOperation(store, opId))?.status, 'verified');
        const afterTracker = (await getPrefs(store, GATE_PHONE)).tracker;
        assert.equal(afterTracker?.prevTime1, undefined);
        assert.equal(afterTracker?.zeroSent1, undefined);
        const preparedAfter = await prepareSend(store, GATE_PHONE);
        assert.equal(must(preparedAfter.files['names.bin'])[0x04], 8);
      } finally {
        await waitForAppIdle({ jobs: customJobs });
      }
    });
  }),
);

for (const targetKind of ['saved_zero', 'proven_on'] as const) {
  test(
    `A-10 (${targetKind}): unmasked Tracker-On target with mid-send save 8 + on/off clears markers and resets to 0`,
    withStore(async (store) => {
      const zeroFiles = synthFiles({ relay1Time: '0' });
      const eightFiles = synthFiles({ relay1Time: '8' });
      const onIntent = { enabled: true, tracker1: true, tracker2: false } as const;
      const gate = await seedCloudGate(store, zeroFiles);
      if (targetKind === 'saved_zero') {
        await setPrefs(store, GATE_PHONE, { tracker: { ...onIntent } });
      }
      if (targetKind === 'proven_on') {
        const priorOpId = crypto.randomUUID();
        const past = new Date(Date.now() - 60_000);
        await createPreflightOperation(store, {
          operationId: priorOpId,
          phone: GATE_PHONE,
          accountLockKey: ACCOUNT_KEY,
          entrySystemId: ENTRY_ID,
          accountFenceUntil: past,
          actor: 'admin',
          jobOrigin: 'web',
          baseMode: 255,
          workingMode: 255,
          nonBinaryIntent: onIntent,
        });
        await run(
          store,
          "UPDATE gate_cloud_operations SET status = 'verified', transmit_completed = TRUE, evidence_complete = TRUE WHERE operation_id = $1",
          [priorOpId],
        );
      }
      await editResidentName(store, GATE_PHONE, '101', 'ALICE A10');
      const portalBefore = portalWithRelay1(
        makeSynthPortal({ trackerEnabled: true, tracker1Enabled: true }),
        '00',
      );
      const portalAfter = {
        ...portalBefore,
        residents: portalBefore.residents.map((r) =>
          r.directoryCode === '101' ? { ...r, name: 'ALICE A10' } : r,
        ),
      };
      const expectedFiles = {
        ...zeroFiles,
        ...series30Adapter.directory.buildFiles(zeroFiles, 255, {
          ...decodeS30(zeroFiles, 255),
          residents: decodeS30(zeroFiles, 255).residents.map((r) =>
            r.directoryCode === '101' ? { ...r, name: 'ALICE A10' } : r,
          ),
        }),
      };

      await withFakeSidecar(portalBefore, async (url, fake) => {
        fake.appliedProjection = portalAfter;
        const serverConfig = loadTestServerConfig(url);
        const cloudConfig = makeCloudConfig(url);
        const modules = createModules(
          { config: serverConfig, store, cameras: createCameraRunner(), mailer: null },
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
          cloudSidecar: client,
          transportFor: (g) =>
            createDkCloudOverlayTransport(g, makeDummyInner(expectedFiles), {
              config: cloudConfig,
              store,
              client,
              decodeWorking: decodeS30,
              vocab: CAPTURED_VOCAB,
              pollIntervalMs: 5,
            }),
        });
        try {
          const plan = await customJobs.prepareGateSend(gate, { preview: true });
          assert.deepEqual(plan.maskedRelays ?? [], []);
          const opId = crypto.randomUUID();
          const fence = new Date(Date.now() + 60_000);
          await createPreflightOperation(store, {
            operationId: opId,
            phone: GATE_PHONE,
            accountLockKey: ACCOUNT_KEY,
            entrySystemId: ENTRY_ID,
            accountFenceUntil: fence,
            actor: 'admin',
            jobOrigin: 'web',
            baseMode: 255,
            workingMode: 255,
            nonBinaryIntent: onIntent,
          });
          await beginApplying(store, {
            operationId: opId,
            transferMode: 'full',
            accountFenceUntil: fence,
            preparedAt: new Date(),
            actor: 'admin',
            jobOrigin: 'web',
            baseMode: 255,
            workingMode: 255,
            nonBinaryIntent: onIntent,
            maskedRelays: plan.maskedRelays,
            stepPlan: [],
            baseFiles: zeroFiles,
            workingFiles: plan.storedFiles,
            snapshot: { reason: 'pre_apply', projection: portalBefore },
          });
          await markTransmitPending(store, opId, { accountFenceUntil: fence });
          await markTransmitting(store, opId, { dataCommSessionId: `sess-a10-${targetKind}` });
          await settleFromEvidence(store, {
            operationId: opId,
            expectedStatus: 'transmitting',
            evidence: {
              kind: 'authoritative',
              phase: 'transmit_complete',
              appliedSteps: [],
              sendTriggered: true,
            },
          });
          assert.equal((await getCloudOperation(store, opId))?.status, 'verifying');
          assert.deepEqual((await getCloudOperation(store, opId))?.maskedRelays, []);

          // Mid-send: (off for saved target ->) save '8' -> Tracker on -> Tracker off (zeroSent1: 'base').
          if (targetKind === 'saved_zero') {
            const offFirst = await reconcileTrackerOnSwitch(
              store,
              GATE_PHONE,
              { enabled: false, tracker1: false, tracker2: false },
              CLOUD_CAPS,
            );
            await setPrefs(store, GATE_PHONE, { tracker: offFirst.tracker });
          }
          await writeCacheFiles(store, GATE_PHONE, eightFiles, 255, { explicitRelays: [1] });
          const switchedOn = await reconcileTrackerOnSwitch(
            store,
            GATE_PHONE,
            { enabled: true, tracker1: true, tracker2: false },
            CLOUD_CAPS,
          );
          await setPrefs(store, GATE_PHONE, { tracker: switchedOn.tracker });
          const switchedOff = await reconcileTrackerOnSwitch(
            store,
            GATE_PHONE,
            { enabled: false, tracker1: false, tracker2: false },
            CLOUD_CAPS,
          );
          await setPrefs(store, GATE_PHONE, { tracker: switchedOff.tracker });
          assert.equal((await getPrefs(store, GATE_PHONE)).tracker?.zeroSent1, 'base');
          assert.equal((await getPrefs(store, GATE_PHONE)).tracker?.prevTime1, '8');

          fake.ops.set(opId, {
            state: makeSidecarOperationState({
              operationId: opId,
              phase: 'transmit_complete',
              sendTriggered: true,
            }),
            preflight: portalBefore,
            applied: portalAfter,
            commands: {},
          });
          await customJobs.recoverCloudOperations();
          await waitForAppIdle({ jobs: customJobs });

          assert.equal((await getCloudOperation(store, opId))?.status, 'verified');
          const afterTracker = (await getPrefs(store, GATE_PHONE)).tracker;
          assert.equal(afterTracker?.prevTime1, undefined);
          assert.equal(afterTracker?.zeroSent1, undefined);
          await resetCache(store, GATE_PHONE);
          assert.equal((await cacheStatus(store, GATE_PHONE)).edited, false);
          const afterReset = await prepareSend(store, GATE_PHONE, undefined, {
            allowUnedited: true,
          });
          assert.equal(must(afterReset.files['names.bin'])[0x04], 0);
        } finally {
          await waitForAppIdle({ jobs: customJobs });
        }
      });
    }),
  );
}
