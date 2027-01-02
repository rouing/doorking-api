/**
 * Integration tests for DK Cloud overlay send orchestration, D1-D3 conflict/replay/resolver
 * behavior, frozen-intent verification, and `prepared.preparedAt` reroll cutoffs against
 * `doorking_test` and a fake local HTTP sidecar (never contacts live DK Cloud or DoorKing servers).
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { listHistory } from '../src/audit.ts';
import { expectedPortalAfter, planCloudSteps } from '../src/cloud-codec.ts';
import {
  CloudOperationConflictError,
  CloudOperationStateError,
  beginApplying,
  createPreflightOperation,
  getCloudOperation,
  getCloudPendingSendState,
  listCloudSnapshots,
  loadOperationFiles,
  markTransmitPending,
  markTransmitUnknown,
  markTransmitting,
  markPartialApply,
  markVerifying,
  recordAppliedSteps,
  recordApplyCompleted,
  settleFromEvidence,
  settleVerified,
  settleVerifyMismatch,
} from '../src/cloud-operations.ts';
import {
  CloudSidecarError,
  CloudSidecarLostStateError,
  createCloudSidecarClient,
  type CloudSidecarClient,
} from '../src/cloud-sidecar-client.ts';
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
import {
  DEFAULT_CLOUD_APPLY_STEP_TIMEOUT_MS,
  DEFAULT_CLOUD_CARD_NOTES_OWNER_TIMEOUT_MS,
  DEFAULT_CLOUD_GRID_READ_TIMEOUT_MS,
  DEFAULT_CLOUD_LEASE_FENCE_MARGIN_MS,
  loadConfig,
  type CloudWebConfig,
} from '../src/config.ts';
import { encrypt, isDbError, markDbError, one, run, type Store } from '../src/db.ts';
import { series30Adapter } from '../src/families/index.ts';
import { createCameraRunner } from '../index.ts';
import { namesLayout } from '../src/board-files.ts';
import {
  acceptSentPull,
  applyPull,
  cacheStatus,
  prepareSend,
  readBaseFiles,
  replaceBase,
  retireTrackerZeroSent,
  saveCacheFiles,
} from '../src/gate-cache.ts';
import { getGate } from '../src/gate-list.ts';
import { buildSessionRequest, capabilitiesFor } from '../src/gate-pull.ts';
import { hasPendingReroll, markRerollsSynced, recordCodeReroll } from '../src/portal.ts';
import { getPrefs, setPrefs } from '../src/prefs.ts';
import {
  DkCloudOperationError,
  DkCloudOverlayTransport,
  createDkCloudOverlayTransport,
  recoverCloudOperation,
  sanitizeConflicts,
  settleCloudVerification,
  type GateTransport,
  type PushResult,
  type SettleCloudVerificationInput,
} from '../src/transports/index.ts';
import type { AreaCodeMode, BoardFiles } from '../src/types.ts';
import type { Gate } from '../web/context.ts';
import { createJobs } from '../web/jobs.ts';
import { createLockManager } from '../web/jobs/lock-manager.ts';
import { createModules } from '../web/modules.ts';
import { createCloudOperationSession } from '../src/transports/dk-cloud-session.ts';
import { must } from './helpers/assert.ts';
import {
  SYNTH_BINDING,
  SYNTH_CAPTURED_APB_LABELS,
  SYNTH_CAPTURED_VOCAB,
  SYNTH_CREDS,
  applyBoardSettings,
  buffersToFiles,
  cloneBuffers,
  makeEmptyBuffers,
  makeLivePortal,
  makeOrdinaryGateFixture,
  makePortalResident,
  makePortalVendor,
  writeRawSettingBytes,
  writeResidentEntry,
  type LivePortalOptions,
} from './helpers/cloud-fixtures.ts';
import { waitForAppIdle, withStore } from './helpers/gate-cache-harness.ts';
import { appendTrackerPreviewRow } from '../web/jobs/helpers.ts';

const CAPTURED_VOCAB: PortalVocabulary = {
  areaCodes: PORTAL_LABELS.areaCodes,
  apbMode: SYNTH_CAPTURED_APB_LABELS.apbMode,
  apbCounterEvery: SYNTH_CAPTURED_APB_LABELS.apbCounterEvery,
  memory: SYNTH_CAPTURED_VOCAB.memory,
  blankSecurityLevel: SYNTH_CAPTURED_VOCAB.blankSecurityLevel,
};

const TEST_TOKEN = 'a'.repeat(64);
const GATE_PHONE = SYNTH_BINDING.wirePhone;
const ENTRY_ID = SYNTH_BINDING.entrySystemId;
const ACCOUNT_KEY = `dks:${SYNTH_CREDS.username}`;

const CLOUD_CAPS = capabilitiesFor(
  {
    connType: 'dks_cellular',
    systemFamily: 'series30',
    dkCloudEnabled: true,
  },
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
    gridReadTimeoutMs: 10_000,
    applyStepTimeoutMs: 10_000,
    cardNotesOwnerTimeoutMs: 10_000,
    triggerTimeoutMs: 5_000,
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
        ownerTimeoutMs: number;
        pollCount: number;
      };
      onCancel?: () => SidecarOperationState;
      /** Set only by tests that intentionally serve a corrupted status payload. */
      allowMalformedState?: boolean;
    }
  >;
  healthy: boolean;
  return404OnGet?: boolean;
  preflightProjection: PortalContent;
  appliedProjection: PortalContent;
  activeSendSlots: string[];
  busyApplyRepliesRemaining: number;
  busyTransmitRepliesRemaining: number;
  dropApplyResponseOnce: boolean;
  dropTransmitResponseOnce: boolean;
  skipApplySteps?: boolean;
  failAppliedProjection?: boolean;
  failTransmitBeforeClick?: boolean;
  keepApplyingForGets: number;
  keepTransmittingForGets: number;
  getCount: number;
  applyCount: number;
  transmitCount: number;
  cancelCount: number;
  cardNotesCount: number;
  leaseCount: number;
  lastGrantUntil: number;
  lastReceivedSteps: CloudStep[];
  /** When true, GET /projection strips card notes to null like the live sidecar (Y-2). */
  stripProjectionCardNotes?: boolean;
  /** One-shot: stops apply after the first step matching this kind and reports phase='failed' with only those steps applied. */
  stopAfterStepKind?: CloudStep['kind'];
  customApplyError?: {
    code: string;
    message: string;
    details?: Record<string, unknown>;
    appliedSteps?: AppliedStepRecord[];
  };
  /** Optional hook overriding async card-notes job progression (Z-1). */
  onCardNotesPoll?: (
    opId: string,
    phase: 'preflight_ready' | 'applied',
    pollIndex: number,
    owners: Array<{ tab: 'resident' | 'vendor'; directoryCode: string }>,
    ownerTimeoutMs: number,
  ) =>
    | { status: 'running'; completed: number; total: number }
    | {
        status: 'failed';
        completed: number;
        total: number;
        error: { code: string; message: string };
      }
    | undefined;
  onLease?: (opId: string, grantUntil: number) => 'drop' | '404' | '503' | undefined;
  onApply?: (steps: CloudStep[], preflight: PortalContent) => PortalContent;
  onGet?: (opId: string, getCount: number) => SidecarOperationState | undefined;
  onCancel?: (opId: string, entry: { state: SidecarOperationState }) => SidecarOperationState;
}

async function withFakeSidecar(
  initial: PortalContent,
  fn: (url: string, state: FakeSidecarState) => Promise<void>,
): Promise<void> {
  const fake: FakeSidecarState = {
    ops: new Map(),
    healthy: true,
    preflightProjection: initial,
    appliedProjection: initial,
    activeSendSlots: [],
    busyApplyRepliesRemaining: 0,
    busyTransmitRepliesRemaining: 0,
    dropApplyResponseOnce: false,
    dropTransmitResponseOnce: false,
    keepApplyingForGets: 0,
    keepTransmittingForGets: 0,
    getCount: 0,
    applyCount: 0,
    transmitCount: 0,
    cancelCount: 0,
    cardNotesCount: 0,
    leaseCount: 0,
    lastGrantUntil: 0,
    lastReceivedSteps: [],
  };
  const handle = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = chunks.length
      ? (JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>)
      : {};
    const send = (status: number, json: unknown, options?: { skipContractCheck?: boolean }) => {
      if (!options?.skipContractCheck) {
        assertMatchesContractResponse(
          req.method ?? 'GET',
          `${url.pathname}${url.search}`,
          status,
          json,
        );
      }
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
      const operationId = typeof body.operationId === 'string' ? body.operationId : '';
      assert.equal(
        typeof body.gridReadTimeoutMs,
        'number',
        'startPreflight must send gridReadTimeoutMs (BB-1/BB-2)',
      );
      assert.equal('deadlineAt' in body, false, 'startPreflight must not send deadlineAt (BB-1)');
      assert.equal(typeof body.grantUntil, 'number', 'startPreflight must send grantUntil (BB-1)');
      fake.lastGrantUntil = Math.max(fake.lastGrantUntil, body.grantUntil as number);
      fake.ops.set(operationId, {
        state: makeSidecarOperationState({
          operationId,
          phase: 'preflight_ready',
          progress: { completed: 1, total: 1 },
          activeSendSlots: fake.activeSendSlots,
          grantUntil: fake.lastGrantUntil,
        }),
        preflight: fake.preflightProjection,
      });
      return send(202, makeSidecarAcceptedResponse(operationId, 'preflight'));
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
    if (req.method === 'GET' && !action) {
      fake.getCount += 1;
      if (fake.onGet) {
        const overridden = fake.onGet(opId, fake.getCount);
        if (overridden) {
          entry.state = overridden;
          return send(200, overridden);
        }
      }
      if (entry.state.phase === 'applying' && fake.keepApplyingForGets > 0) {
        fake.keepApplyingForGets -= 1;
        if (fake.keepApplyingForGets === 0) {
          entry.state = withSidecarTerminalState(entry.state, {
            phase: 'applied',
            terminalStatus: null,
          });
        }
      }
      if (entry.state.phase === 'transmitting' && fake.keepTransmittingForGets > 0) {
        fake.keepTransmittingForGets -= 1;
        if (fake.keepTransmittingForGets === 0) {
          entry.state = withSidecarTerminalState(entry.state, {
            phase: 'transmit_complete',
            sendTriggered: true,
            dataCommSessionId: 'sess-10001',
            terminalStatus: 'completed',
          });
        }
      }
      return send(200, entry.state, { skipContractCheck: entry.allowMalformedState });
    }
    if (req.method === 'GET' && action === 'projection') {
      const phase = url.searchParams.get('phase') === 'applied' ? 'applied' : 'preflight';
      if (phase === 'applied' && fake.failAppliedProjection) {
        return send(500, makeSidecarErrorResponse('INTERNAL_ERROR', 'Applied read failed'));
      }
      const projection = phase === 'applied' ? entry.applied : entry.preflight;
      if (!projection) {
        return send(409, makeSidecarErrorResponse('PROJECTION_NOT_READY', 'Not ready'));
      }
      const returned = fake.stripProjectionCardNotes
        ? {
            ...projection,
            residents: projection.residents.map((r) => ({
              ...r,
              cards: r.cards.map((c) => ({ device: c.device, notes: null })),
            })),
            vendors: projection.vendors.map((v) => ({
              ...v,
              cards: v.cards.map((c) => ({ device: c.device, notes: null })),
            })),
          }
        : projection;
      return send(200, makeSidecarProjectionResponse(opId, phase, returned));
    }
    if (req.method === 'POST' && action === 'lease') {
      fake.leaseCount += 1;
      const grantUntil = typeof body.grantUntil === 'number' ? body.grantUntil : 0;
      const decision = fake.onLease?.(opId, grantUntil);
      if (decision === 'drop') {
        req.socket.destroy();
        return;
      }
      if (decision === '404') {
        return send(404, makeSidecarErrorResponse('OPERATION_NOT_FOUND', 'Restarted'));
      }
      if (decision === '503') {
        return send(500, makeSidecarErrorResponse('INTERNAL_ERROR', 'Temporary lease failure'));
      }
      fake.lastGrantUntil = Math.max(fake.lastGrantUntil, grantUntil);
      entry.state = withSidecarTerminalState(entry.state, {
        grantUntil: fake.lastGrantUntil,
      });
      return send(
        200,
        makeSidecarLeaseResponse(
          opId,
          entry.state.phase,
          fake.lastGrantUntil,
          entry.state.applyCompleted,
          entry.state.appliedSteps,
        ),
      );
    }
    if (req.method === 'POST' && action === 'card-notes') {
      fake.cardNotesCount += 1;
      const owners = Array.isArray(body.owners)
        ? (body.owners as Array<{ tab: 'resident' | 'vendor'; directoryCode: string }>)
        : [];
      const ownerTimeoutMs = typeof body.ownerTimeoutMs === 'number' ? body.ownerTimeoutMs : 0;
      assert.equal('deadlineAt' in body, false, 'card-notes must not send deadlineAt (BB-1)');
      assert.equal(typeof body.grantUntil, 'number', 'card-notes must send grantUntil (BB-1)');
      fake.lastGrantUntil = Math.max(fake.lastGrantUntil, body.grantUntil as number);
      const phase = entry.state.phase === 'applied' ? 'applied' : 'preflight_ready';
      const source = phase === 'applied' ? entry.applied : entry.preflight;
      if (!source) {
        return send(409, makeSidecarErrorResponse('PROJECTION_NOT_READY', 'Not ready'));
      }
      entry.cardNotes = { phase, owners, ownerTimeoutMs, pollCount: 0 };
      return send(
        202,
        makeSidecarAcceptedResponse(
          opId,
          phase,
          entry.state.applyCompleted,
          entry.state.appliedSteps,
        ),
      );
    }
    if (req.method === 'GET' && action === 'card-notes') {
      const job = entry.cardNotes;
      if (!job) {
        return send(409, makeSidecarErrorResponse('PROJECTION_NOT_READY', 'No card-notes job'));
      }
      job.pollCount += 1;
      const override = fake.onCardNotesPoll?.(
        opId,
        job.phase,
        job.pollCount,
        job.owners,
        job.ownerTimeoutMs,
      );
      if (override?.status === 'running') {
        return send(
          200,
          makeSidecarCardNotesResponse({
            operationId: opId,
            phase: job.phase,
            status: 'running',
            completed: override.completed,
            total: override.total,
            ...(fake.lastGrantUntil > 0 ? { grantUntil: fake.lastGrantUntil } : {}),
          }),
        );
      }
      if (override?.status === 'failed') {
        return send(
          200,
          makeSidecarCardNotesResponse({
            operationId: opId,
            phase: job.phase,
            status: 'failed',
            completed: override.completed,
            total: override.total,
            grantUntil: fake.lastGrantUntil > 0 ? fake.lastGrantUntil : null,
            error: override.error,
          }),
        );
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
          ...(fake.lastGrantUntil > 0 ? { grantUntil: fake.lastGrantUntil } : {}),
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
    if (req.method === 'POST' && action === 'apply') {
      fake.applyCount += 1;
      assert.equal('deadlineAt' in body, false, 'apply must not send deadlineAt (BB-1)');
      assert.equal(Array.isArray(body.owners), true, 'apply must include owners (AA-4)');
      assert.equal(typeof body.stepTimeoutMs, 'number', 'apply must include stepTimeoutMs (AA-1)');
      assert.equal(typeof body.grantUntil, 'number', 'apply must include grantUntil (BB-1)');
      fake.lastGrantUntil = Math.max(fake.lastGrantUntil, body.grantUntil as number);
      const steps = Array.isArray(body.steps) ? (body.steps as CloudStep[]) : [];
      if (fake.busyApplyRepliesRemaining > 0) {
        fake.busyApplyRepliesRemaining -= 1;
        if (!entry.applied) {
          entry.applied = fake.appliedProjection;
          entry.state = withSidecarTerminalState(entry.state, {
            phase: 'applying',
            progress: { completed: 0, total: steps.length },
            appliedSteps: steps.map((s) => ({
              stepId: s.stepId,
              kind: s.kind,
              status: 'applied',
              at: new Date().toISOString(),
            })),
            terminalStatus: null,
            grantUntil: fake.lastGrantUntil,
            error: null,
          });
        }
        return send(503, makeSidecarErrorResponse('SIDECAR_BUSY', 'Busy applying'));
      }
      fake.lastReceivedSteps = steps;
      if (!entry.applied) {
        if (fake.onApply) {
          try {
            entry.applied = fake.onApply(steps, entry.preflight ?? fake.preflightProjection);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            entry.state = withSidecarTerminalState(entry.state, {
              phase: 'failed',
              terminalStatus: 'failed',
              error: { code: 'INTERNAL_ERROR', message: msg },
            });
            return send(500, makeSidecarErrorResponse('INTERNAL_ERROR', msg));
          }
        } else {
          entry.applied = fake.appliedProjection;
        }
        if (fake.customApplyError) {
          const custom = fake.customApplyError;
          fake.customApplyError = undefined;
          entry.state = withSidecarTerminalState(entry.state, {
            phase: 'failed',
            progress: { completed: 0, total: steps.length },
            appliedSteps: custom.appliedSteps ?? [],
            terminalStatus: 'failed',
            error: {
              code: custom.code,
              message: custom.message,
              ...(custom.details ? { details: custom.details } : {}),
            },
          });
        } else if (fake.stopAfterStepKind) {
          const stopKind = fake.stopAfterStepKind;
          fake.stopAfterStepKind = undefined;
          const idx = steps.findIndex((s) => s.kind === stopKind);
          const done = idx >= 0 ? steps.slice(0, idx + 1) : steps;
          entry.state = withSidecarTerminalState(entry.state, {
            phase: 'failed',
            progress: { completed: done.length, total: steps.length },
            appliedSteps: done.map((s) => ({
              stepId: s.stepId,
              kind: s.kind,
              status: 'applied',
              at: new Date().toISOString(),
            })),
            terminalStatus: 'failed',
            error: { code: 'CLOUD_PARTIAL_APPLY', message: `Stopped after ${stopKind}` },
          });
        } else {
          entry.state = withSidecarTerminalState(entry.state, {
            phase: fake.keepApplyingForGets > 0 ? 'applying' : 'applied',
            progress: { completed: steps.length, total: steps.length },
            appliedSteps: fake.skipApplySteps
              ? []
              : steps.map((s) => ({
                  stepId: s.stepId,
                  kind: s.kind,
                  status: 'applied',
                  at: new Date().toISOString(),
                })),
            terminalStatus: null,
            grantUntil: fake.lastGrantUntil,
            error: null,
          });
        }
      }
      if (fake.dropApplyResponseOnce) {
        fake.dropApplyResponseOnce = false;
        req.socket.destroy();
        return;
      }
      return send(
        202,
        makeSidecarAcceptedResponse(
          opId,
          entry.state.phase,
          entry.state.applyCompleted,
          entry.state.appliedSteps,
        ),
      );
    }
    if (req.method === 'POST' && action === 'transmit') {
      fake.transmitCount += 1;
      if (fake.failTransmitBeforeClick) {
        entry.state = withSidecarTerminalState(entry.state, {
          phase: 'failed',
          sendTriggered: false,
          terminalStatus: 'failed',
          error: { code: 'CLOUD_TRANSPORT_ERROR', message: 'Failed before transmit click' },
        });
        return send(202, makeSidecarAcceptedResponse(opId, 'transmitting'));
      }
      if (fake.busyTransmitRepliesRemaining > 0) {
        fake.busyTransmitRepliesRemaining -= 1;
        entry.state = withSidecarTerminalState(entry.state, {
          phase: fake.keepTransmittingForGets > 0 ? 'transmitting' : 'transmit_complete',
          sendTriggered: true,
          dataCommSessionId: 'sess-10001',
          terminalStatus: fake.keepTransmittingForGets > 0 ? null : 'completed',
          error: null,
        });
        return send(503, makeSidecarErrorResponse('SIDECAR_BUSY', 'Busy transmitting'));
      }
      entry.state = withSidecarTerminalState(entry.state, {
        phase: fake.keepTransmittingForGets > 0 ? 'transmitting' : 'transmit_complete',
        sendTriggered: true,
        dataCommSessionId: 'sess-10001',
        terminalStatus: fake.keepTransmittingForGets > 0 ? null : 'completed',
        error: null,
      });
      if (fake.dropTransmitResponseOnce) {
        fake.dropTransmitResponseOnce = false;
        req.socket.destroy();
        return;
      }
      return send(
        202,
        makeSidecarAcceptedResponse(
          opId,
          entry.state.phase,
          entry.state.applyCompleted,
          entry.state.appliedSteps,
        ),
      );
    }
    if (req.method === 'POST' && action === 'cancel') {
      fake.cancelCount += 1;
      if (fake.onCancel) {
        try {
          entry.state = withSidecarTerminalState(fake.onCancel(opId, entry), {});
        } catch (err) {
          return send(
            500,
            makeSidecarErrorResponse(
              'INTERNAL_ERROR',
              err instanceof Error ? err.message : 'cancel failed',
            ),
          );
        }
      } else {
        entry.state = withSidecarTerminalState(entry.state, {
          phase: 'cancelled',
          terminalStatus: 'cancelled',
        });
      }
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

const allowUneditedSend: typeof prepareSend = (s, p, t) =>
  prepareSend(s, p, t, { allowUnedited: true });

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

function makeDummyInner(): GateTransport & { pushCalls: number } {
  const inner = {
    kind: 'soap' as const,
    pushCalls: 0,
    async pull() {
      return { files: synthFiles() };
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

test('sanitizeConflicts strips portal IDs, values, and notes while preserving blank directoryCode', () => {
  const sanitized = sanitizeConflicts([
    {
      kind: 'resident',
      directoryCode: '',
      fields: ['name', 'entryCode'],
      portalId: 'secret-999',
      oldValue: '1234',
      notes: 'private note',
    },
    { kind: 'invalid', fields: ['x'] },
  ]);
  assert.deepEqual(sanitized, [
    { kind: 'resident', directoryCode: '', fields: ['name', 'entryCode'] },
  ]);
});

test(
  'unverified APB labels refuse send with CLOUD_APB_LABELS_UNVERIFIED while default PORTAL_LABELS matches captured labels',
  withStore(async (store) => {
    assert.deepEqual(PORTAL_LABELS.apbMode, {
      Off: 'Off',
      Passive: 'Passive',
      Active: 'Active',
      Trap: 'Trap',
    });
    assert.deepEqual(PORTAL_LABELS.apbCounterEvery, {
      Off: 'Off',
      '15 Mins': '15 Mins',
      '30 Mins': '30 Mins',
      Hour: 'Hour',
    });
    assert.equal(PORTAL_LABELS.blankSecurityLevel, null);

    const unverifiedApbVocab: PortalVocabulary = {
      ...PORTAL_LABELS,
      apbMode: { Off: null, Passive: null, Active: null, Trap: null },
      apbCounterEvery: { Off: null, '15 Mins': null, '30 Mins': null, Hour: null },
    };
    const files = synthFiles();
    const gate = await seedCloudGate(store, files);
    await setPrefs(store, GATE_PHONE, {
      tracker: { enabled: false, tracker1: false, tracker2: false },
    });
    const transport = createDkCloudOverlayTransport(gate, makeDummyInner(), {
      config: makeCloudConfig('http://127.0.0.1:1'),
      store,
      client: null,
      decodeWorking: decodeS30,
      vocab: unverifiedApbVocab,
    });
    const plan = await transport.planSend({
      store,
      phone: GATE_PHONE,
      caps: CLOUD_CAPS,
      prefs: { tracker: { enabled: false, tracker1: false, tracker2: false } },
      prepareSend: allowUneditedSend,
      decodeWorking: decodeS30,
    });
    assert.ok(plan.sendBlockers.some((b) => b.code === 'CLOUD_APB_LABELS_UNVERIFIED'));
  }),
);

test(
  'DK Cloud never falls back to SOAP Send when sidecar is unconfigured',
  withStore(async (store) => {
    const files = synthFiles();
    const gate = await seedCloudGate(store, files);
    const inner = makeDummyInner();
    const transport = createDkCloudOverlayTransport(gate, inner, {
      config: { ...makeCloudConfig('http://127.0.0.1:1'), enabled: false },
      store,
      client: null,
      decodeWorking: decodeS30,
      vocab: CAPTURED_VOCAB,
    });
    await assert.rejects(
      () =>
        transport.push(dummyReq, {
          files,
          plan: {
            files,
            maps: {},
            changedBlocks: {},
            mode: 255,
            storedFiles: files,
            storedBaseFiles: files,
            baseMode: 255,
            preparedAt: new Date(),
            sendBlockers: [],
            cloud: {
              entrySystemId: ENTRY_ID,
              portalReconcilePending: false,
              nonBinaryPending: true,
              pendingRepairOperationId: null,
              latestWriterStatus: null,
              lastVerifiedTracker: null,
              savedTracker: { enabled: false, tracker1: false, tracker2: false },
              clockWarning: true,
            },
          },
        }),
      (err: unknown) =>
        err instanceof DkCloudOperationError &&
        err.code === 'CLOUD_WEB_UNAVAILABLE' &&
        err.status === 503,
    );
    assert.equal(inner.pushCalls, 0);
  }),
);

test(
  'full §2.1 send sequence commits snapshot, verifies post-apply, transmits, and settles in one TX',
  withStore(async (store) => {
    const files = synthFiles();
    const gate = await seedCloudGate(store, files);
    const state = series30Adapter.directory.decodeWorking(files, 255);
    const template = must(state.residents[0]);
    const editedFiles = series30Adapter.directory.buildFiles(files, 255, {
      ...state,
      residents: [
        ...state.residents,
        {
          ...template,
          directoryCode: '102',
          name: 'BOB',
          phone: '5550101',
          entryCode: '',
        },
      ],
    });
    await saveCacheFiles(store, GATE_PHONE, editedFiles, 255);
    const stalePrefs = {
      tracker: { enabled: false, tracker1: false, tracker2: true, prevTime2: '1' },
    };
    await setPrefs(store, GATE_PHONE, stalePrefs);
    const portal = makeSynthPortal();
    assert.equal(portal.systemInfo.trackerEnabled, false);
    assert.equal(portal.relaysConfig.tracker1Available, false);
    assert.equal(portal.relaysConfig.tracker2Available, false);
    await withFakeSidecar(portal, async (url, fake) => {
      fake.appliedProjection = makeSynthPortal({
        overrides: {
          residents: [
            ...portal.residents,
            makePortalResident({
              id: 'res-102',
              directoryCode: '102',
              name: 'BOB',
              areaCode: '',
              phone: '555-0101',
              entryCode: '',
              securityLevel: '01',
              elevatorRefno: '1',
              notes: '',
              cards: [],
            }),
          ],
        },
      });
      const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
      const inner = makeDummyInner();
      const transport = createDkCloudOverlayTransport(gate, inner, {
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
        prefs: stalePrefs,
        prepareSend,
        decodeWorking: decodeS30,
      });
      assert.deepEqual(plan.sendBlockers, []);
      assert.equal(plan.cloud?.nonBinaryPending, false);
      assert.equal((await getPrefs(store, GATE_PHONE)).trackerUnsent, undefined);
      const pushed = await transport.push(dummyReq, {
        files: plan.files,
        plan,
        actor: 'admin',
        jobOrigin: 'web',
      });
      assert.equal(inner.pushCalls, 0);
      assert.equal(fake.transmitCount, 1);
      const op = must(pushed.cloudOperation);
      assert.equal(op.status, 'verifying');
      assert.deepEqual(
        op.stepPlan.map((s) => s.kind),
        ['add_resident'],
      );
      const snaps = await listCloudSnapshots(store, GATE_PHONE);
      assert.equal(snaps.length, 1);
      assert.equal(snaps[0]?.reason, 'pre_apply');
      assert.ok(Object.keys(await loadOperationFiles(store, op.operationId, 'working')).length > 0);

      const settled = await settleS30({
        store,
        operation: op,
        expectedStatus: 'verifying',
        pulledFiles: editedFiles,
        modeEvidence: (f) => series30Adapter.directory.modeEvidence?.(f) ?? null,
        checkRoundTrip: (f, mode) => series30Adapter.directory.checkRoundTrip(f, mode),
      });
      assert.equal(settled.ok, true);
      assert.equal((await getCloudOperation(store, op.operationId))?.status, 'verified');
      assert.equal(
        Object.keys(await loadOperationFiles(store, op.operationId, 'working')).length,
        0,
      );
      assert.deepEqual((await getPrefs(store, GATE_PHONE)).tracker, {
        enabled: false,
        tracker1: false,
        tracker2: true,
      });
      const pendingAfter = await getCloudPendingSendState(store, GATE_PHONE, ENTRY_ID, {
        overlayEnabled: true,
        supportsTracker: true,
        savedTracker: { enabled: false, tracker1: false, tracker2: false },
      });
      assert.equal(pendingAfter.nonBinaryPending, false);
      assert.equal(pendingAfter.portalReconcilePending, false);
    });
  }),
);

test(
  'trackerUnsent flag: cleared on matching verified settle, kept after newer edit, and kept after unproven settle',
  withStore(async (store) => {
    const files = synthFiles();
    await seedCloudGate(store, files);
    const off = { enabled: false, tracker1: false, tracker2: false };
    const on = { enabled: true, tracker1: true, tracker2: false };

    const makeOp = async (intent: typeof off, transmitCompleted: boolean) => {
      const opId = crypto.randomUUID();
      await createPreflightOperation(store, {
        operationId: opId,
        phone: GATE_PHONE,
        accountLockKey: 'dksuser',
        entrySystemId: ENTRY_ID,
        accountFenceUntil: new Date(Date.now() + 60_000),
        actor: 'admin',
        jobOrigin: 'web',
        nonBinaryIntent: intent,
      });
      await beginApplying(store, {
        operationId: opId,
        transferMode: 'delta',
        accountFenceUntil: new Date(Date.now() + 60_000),
        preparedAt: new Date(),
        actor: 'admin',
        jobOrigin: 'web',
        baseMode: 255,
        workingMode: 255,
        nonBinaryIntent: intent,
        stepPlan: [],
        baseFiles: files,
        workingFiles: files,
        snapshot: { reason: 'pre_apply', projection: makeSynthPortal() },
      });
      await markTransmitPending(store, opId, {
        accountFenceUntil: new Date(Date.now() + 60_000),
      });
      await markTransmitting(store, opId);
      await markVerifying(store, opId, { transmitCompleted, evidenceComplete: true });
      return must(await getCloudOperation(store, opId));
    };

    // 1) Matching verified settle clears trackerUnsent.
    await setPrefs(store, GATE_PHONE, { tracker: off, trackerUnsent: true });
    const opMatch = await makeOp(off, true);
    const rMatch = await settleS30({
      store,
      operation: opMatch,
      expectedStatus: 'verifying',
      pulledFiles: files,
      modeEvidence: (f) => series30Adapter.directory.modeEvidence?.(f) ?? null,
      checkRoundTrip: (f, m) => series30Adapter.directory.checkRoundTrip(f, m),
    });
    assert.equal(rMatch.ok, true);
    assert.equal((await getCloudOperation(store, opMatch.operationId))?.status, 'verified');
    assert.equal((await getPrefs(store, GATE_PHONE)).trackerUnsent, undefined);

    // 2) Newer edit made before verified settle keeps trackerUnsent.
    await setPrefs(store, GATE_PHONE, { tracker: on, trackerUnsent: true });
    const opStale = await makeOp(off, true);
    const rStale = await settleS30({
      store,
      operation: opStale,
      expectedStatus: 'verifying',
      pulledFiles: files,
      modeEvidence: (f) => series30Adapter.directory.modeEvidence?.(f) ?? null,
      checkRoundTrip: (f, m) => series30Adapter.directory.checkRoundTrip(f, m),
    });
    assert.equal(rStale.ok, true);
    assert.equal((await getCloudOperation(store, opStale.operationId))?.status, 'verified');
    assert.equal((await getPrefs(store, GATE_PHONE)).trackerUnsent, true);

    // 3) Unproven settle (verify_mismatch) keeps trackerUnsent.
    await setPrefs(store, GATE_PHONE, { tracker: on, trackerUnsent: true });
    const opUnproven = await makeOp(on, false);
    const rUnproven = await settleS30({
      store,
      operation: opUnproven,
      expectedStatus: 'verifying',
      pulledFiles: files,
      modeEvidence: (f) => series30Adapter.directory.modeEvidence?.(f) ?? null,
      checkRoundTrip: (f, m) => series30Adapter.directory.checkRoundTrip(f, m),
    });
    assert.equal(rUnproven.ok, true);
    assert.equal(rUnproven.trackerUnproven, true);
    assert.equal(
      (await getCloudOperation(store, opUnproven.operationId))?.status,
      'verify_mismatch',
    );
    assert.equal((await getPrefs(store, GATE_PHONE)).trackerUnsent, true);
  }),
);

test(
  'post-apply mismatch stops send before transmit_pending even under forceOverwrite',
  withStore(async (store) => {
    const files = synthFiles();
    const gate = await seedCloudGate(store, files);
    await setPrefs(store, GATE_PHONE, {
      tracker: { enabled: false, tracker1: false, tracker2: false },
    });
    const portalBefore = makeSynthPortal({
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
          makePortalResident({ id: 'res-999', directoryCode: '999', name: 'DRIFT' }),
        ],
      },
    });
    const portalMismatch = makeSynthPortal({ trackerEnabled: true });
    await withFakeSidecar(portalBefore, async (url, fake) => {
      fake.appliedProjection = portalMismatch;
      const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
      const transport = new DkCloudOverlayTransport(gate, makeDummyInner(), {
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
        prepareSend: allowUneditedSend,
        decodeWorking: decodeS30,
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
          err.code === 'CLOUD_PARTIAL_APPLY' &&
          err.recovery === 'retry',
      );
      assert.equal(fake.transmitCount, 0);
      const history = await listHistory(store, GATE_PHONE);
      assert.ok(
        history.some(
          (e) =>
            'forceOverwrite' in e &&
            e.forceOverwrite === true &&
            'snapshotId' in e &&
            e.snapshotId !== undefined,
        ),
      );
    });
  }),
);

test(
  'preflight drift refuses without writing overwrite History and flags repair_in_portal for active send slots',
  withStore(async (store) => {
    const files = synthFiles();
    const gate = await seedCloudGate(store, files);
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
          makePortalResident({ id: 'res-777', directoryCode: '777', name: 'PORTALONLY' }),
        ],
      },
    });
    await withFakeSidecar(portalDrift, async (url, fake) => {
      const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
      const transport = new DkCloudOverlayTransport(gate, makeDummyInner(), {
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
        prepareSend: allowUneditedSend,
        decodeWorking: decodeS30,
      });
      await assert.rejects(
        () => transport.push(dummyReq, { files: plan.files, plan, actor: 'admin' }),
        (err: unknown) =>
          err instanceof DkCloudOperationError &&
          err.code === 'CLOUD_STATE_CONFLICT' &&
          err.recovery === 'overwrite',
      );
      assert.equal(
        (await listHistory(store, GATE_PHONE)).filter(
          (e) => 'forceOverwrite' in e && e.forceOverwrite,
        ).length,
        0,
      );

      fake.activeSendSlots = ['A'];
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
      assert.equal(
        (await listHistory(store, GATE_PHONE)).filter(
          (e) => 'forceOverwrite' in e && e.forceOverwrite,
        ).length,
        0,
      );
    });
  }),
);

test(
  'two-level fence in claimGateJobKeys blocks sends even past fence, allows pull past fence, and holds mismatch',
  withStore(async (store) => {
    const files = synthFiles();
    const otherFiles = synthFiles({ talkTime: '90' });
    const gate = await seedCloudGate(store, files);
    const opId = crypto.randomUUID();
    const pastFence = new Date(Date.now() - 60_000);
    const futureFence = new Date(Date.now() + 60_000);
    await createPreflightOperation(store, {
      operationId: opId,
      phone: GATE_PHONE,
      accountLockKey: ACCOUNT_KEY,
      entrySystemId: ENTRY_ID,
      accountFenceUntil: futureFence,
      actor: 'admin',
      jobOrigin: 'web',
      baseMode: 255,
      workingMode: 255,
      nonBinaryIntent: { enabled: false, tracker1: false, tracker2: false },
    });
    const lm = createLockManager({
      store,
      siteNameOf: async () => 'Synthetic',
    });

    await assert.rejects(
      () => lm.acquireAccount(gate, { kind: 'pull' }),
      (err: unknown) =>
        err !== null &&
        typeof err === 'object' &&
        'code' in err &&
        err.code === 'CLOUD_OPERATION_FENCED',
    );
    await assert.rejects(
      () => lm.acquireAccount(gate, { send: true }),
      (err: unknown) =>
        err !== null &&
        typeof err === 'object' &&
        'code' in err &&
        err.code === 'CLOUD_OPERATION_FENCED',
    );
    await assert.rejects(
      () => lm.withGateDelete(gate, async () => true),
      (err: unknown) =>
        err !== null &&
        typeof err === 'object' &&
        'code' in err &&
        err.code === 'CLOUD_OPERATION_FENCED',
    );

    await beginApplying(store, {
      operationId: opId,
      transferMode: 'full',
      accountFenceUntil: pastFence,
      preparedAt: new Date(),
      actor: 'admin',
      jobOrigin: 'web',
      baseMode: 255,
      workingMode: 255,
      nonBinaryIntent: { enabled: false, tracker1: false, tracker2: false },
      stepPlan: [],
      baseFiles: files,
      workingFiles: files,
      snapshot: { reason: 'pre_apply', projection: makeSynthPortal() },
    });
    await run(
      store,
      `UPDATE gate_cloud_operations SET status = 'transmit_pending', account_fence_until = $2 WHERE operation_id = $1`,
      [opId, pastFence.toISOString()],
    );
    await markTransmitUnknown(store, opId, 'transmit_pending');

    await assert.rejects(
      () => lm.acquireAccount(gate, { send: true }),
      (err: unknown) =>
        err !== null &&
        typeof err === 'object' &&
        'code' in err &&
        err.code === 'CLOUD_OPERATION_FENCED',
    );
    const pullClaim = await lm.acquireAccount(gate, { kind: 'pull' });
    lm.releaseAccount(pullClaim);
    const deleteAllowed = await lm.withGateDelete(gate, async () => true);
    assert.equal(deleteAllowed, true);

    const beforeStatus = await cacheStatus(store, GATE_PHONE);
    const beforeBase = must(await readBaseFiles(store, GATE_PHONE));
    const held = await settleS30({
      store,
      operation: must(await getCloudOperation(store, opId)),
      expectedStatus: 'transmit_unknown',
      pulledFiles: otherFiles,
      modeEvidence: (f) => series30Adapter.directory.modeEvidence?.(f) ?? null,
      checkRoundTrip: (f, mode) => series30Adapter.directory.checkRoundTrip(f, mode),
    });
    assert.equal(held.ok, false);
    assert.equal((await getCloudOperation(store, opId))?.status, 'verify_mismatch');
    assert.equal((await cacheStatus(store, GATE_PHONE)).edited, beforeStatus.edited);
    assert.equal(
      must(await readBaseFiles(store, GATE_PHONE)).files['names.bin']?.equals(
        beforeBase.files['names.bin'] ?? Buffer.alloc(0),
      ),
      true,
    );
  }),
);

test(
  'recovery handles 404 and unreachable sidecar past fence across every active status without re-triggering transmit',
  withStore(async (store) => {
    const files = synthFiles();
    await seedCloudGate(store, files);
    const portal = makeSynthPortal();
    await withFakeSidecar(portal, async (url, fake) => {
      fake.return404OnGet = true;
      const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
      const pastFence = new Date(Date.now() - 60_000);

      const preId = crypto.randomUUID();
      await createPreflightOperation(store, {
        operationId: preId,
        phone: GATE_PHONE,
        accountLockKey: ACCOUNT_KEY,
        entrySystemId: ENTRY_ID,
        accountFenceUntil: pastFence,
        actor: 'admin',
        jobOrigin: 'web',
      });
      await recoverCloudOperation({
        store,
        operation: must(await getCloudOperation(store, preId)),
        client,
        retireTrackerZeroSent: (tx, id) => retireTrackerZeroSent(tx, GATE_PHONE, id),
        verifyWithSoapPull: async () => {},
      });
      assert.equal((await getCloudOperation(store, preId))?.status, 'cancelled');

      const applyId = crypto.randomUUID();
      await createPreflightOperation(store, {
        operationId: applyId,
        phone: GATE_PHONE,
        accountLockKey: ACCOUNT_KEY,
        entrySystemId: ENTRY_ID,
        accountFenceUntil: pastFence,
        actor: 'admin',
        jobOrigin: 'web',
      });
      await beginApplying(store, {
        operationId: applyId,
        transferMode: 'full',
        accountFenceUntil: pastFence,
        preparedAt: new Date(),
        actor: 'admin',
        jobOrigin: 'web',
        baseMode: 255,
        workingMode: 255,
        nonBinaryIntent: null,
        stepPlan: [],
        baseFiles: files,
        workingFiles: files,
        snapshot: { reason: 'pre_apply', projection: portal },
      });
      await recoverCloudOperation({
        store,
        operation: must(await getCloudOperation(store, applyId)),
        client,
        retireTrackerZeroSent: (tx, id) => retireTrackerZeroSent(tx, GATE_PHONE, id),
        verifyWithSoapPull: async () => {},
      });
      assert.equal((await getCloudOperation(store, applyId))?.status, 'partial_apply');

      const txId = crypto.randomUUID();
      await createPreflightOperation(store, {
        operationId: txId,
        phone: GATE_PHONE,
        accountLockKey: ACCOUNT_KEY,
        entrySystemId: ENTRY_ID,
        accountFenceUntil: pastFence,
        actor: 'admin',
        jobOrigin: 'web',
      });
      await beginApplying(store, {
        operationId: txId,
        transferMode: 'full',
        accountFenceUntil: pastFence,
        preparedAt: new Date(),
        actor: 'admin',
        jobOrigin: 'web',
        baseMode: 255,
        workingMode: 255,
        nonBinaryIntent: null,
        stepPlan: [],
        baseFiles: files,
        workingFiles: files,
        snapshot: { reason: 'pre_apply', projection: portal },
      });
      await run(
        store,
        `UPDATE gate_cloud_operations SET status = 'transmit_pending', account_fence_until = $2 WHERE operation_id = $1`,
        [txId, pastFence.toISOString()],
      );
      await markTransmitting(store, txId, { dataCommSessionId: 'sess-old' });
      await recoverCloudOperation({
        store,
        operation: must(await getCloudOperation(store, txId)),
        client,
        retireTrackerZeroSent: (tx, id) => retireTrackerZeroSent(tx, GATE_PHONE, id),
        verifyWithSoapPull: async () => {},
      });
      assert.equal((await getCloudOperation(store, txId))?.status, 'transmit_unknown');
      assert.equal(fake.transmitCount, 0);

      await run(store, 'DELETE FROM gate_cloud_operations WHERE operation_id = $1', [txId]);
      const verifyId = crypto.randomUUID();
      await createPreflightOperation(store, {
        operationId: verifyId,
        phone: GATE_PHONE,
        accountLockKey: ACCOUNT_KEY,
        entrySystemId: ENTRY_ID,
        accountFenceUntil: pastFence,
        actor: 'admin',
        jobOrigin: 'web',
      });
      await run(
        store,
        `UPDATE gate_cloud_operations SET status = 'verifying', working_mode = 255 WHERE operation_id = $1`,
        [verifyId],
      );
      let soapPullRan = false;
      await recoverCloudOperation({
        store,
        operation: must(await getCloudOperation(store, verifyId)),
        client: null,
        retireTrackerZeroSent: (tx, id) => retireTrackerZeroSent(tx, GATE_PHONE, id),
        verifyWithSoapPull: async () => {
          soapPullRan = true;
          await run(
            store,
            `UPDATE gate_cloud_operations SET status = 'verified' WHERE operation_id = $1`,
            [verifyId],
          );
        },
      });
      assert.equal(soapPullRan, true);
      assert.equal((await getCloudOperation(store, verifyId))?.status, 'verified');
    });
  }),
);

// --- Required Wave 3 Round 1 tests (items 11-13) ---

test(
  'lost apply response keeps the fence until the sidecar settles',
  withStore(async (store) => {
    const files = synthFiles();
    const gate = await seedCloudGate(store, files);
    await setPrefs(store, GATE_PHONE, {
      tracker: { enabled: false, tracker1: false, tracker2: false },
    });
    const portal = makeSynthPortal();
    await withFakeSidecar(portal, async (url, fake) => {
      fake.dropApplyResponseOnce = true;
      fake.keepApplyingForGets = 3;
      const client = createCloudSidecarClient({
        sidecarUrl: url,
        sidecarToken: TEST_TOKEN,
        commandRetries: 0,
      });
      const transport = createDkCloudOverlayTransport(gate, makeDummyInner(), {
        config: makeCloudConfig(url),
        store,
        client,
        decodeWorking: decodeS30,
        vocab: CAPTURED_VOCAB,
        pollIntervalMs: 5,
      });
      const lm = createLockManager({ store, siteNameOf: async () => 'Synthetic' });
      let sawApplyingWhileBusy = false;
      const applyingSeen = Promise.withResolvers<void>();
      fake.onGet = (opId) => {
        const entry = fake.ops.get(opId);
        if (entry?.state.phase === 'applying' && !sawApplyingWhileBusy) {
          sawApplyingWhileBusy = true;
          applyingSeen.resolve();
        }
        return undefined;
      };
      const plan = await transport.planSend({
        store,
        phone: GATE_PHONE,
        caps: CLOUD_CAPS,
        prefs: { tracker: { enabled: false, tracker1: false, tracker2: false } },
        prepareSend: allowUneditedSend,
        decodeWorking: decodeS30,
      });
      const pushPromise = transport.push(dummyReq, { files: plan.files, plan, actor: 'admin' });
      await applyingSeen.promise;
      await assert.rejects(
        () => lm.acquireAccount(gate, { send: true }),
        (err: unknown) =>
          err !== null &&
          typeof err === 'object' &&
          'code' in err &&
          err.code === 'CLOUD_OPERATION_FENCED',
      );
      const pushed = await pushPromise;
      assert.equal(must(pushed.cloudOperation).status, 'verifying');
      assert.equal(sawApplyingWhileBusy, true);
      assert.equal(fake.applyCount, 1);
      assert.equal(fake.transmitCount, 1);
    });
  }),
);

test(
  'busy reply on a repeated command is not proof of refusal',
  withStore(async (store) => {
    const files = synthFiles();
    const gate = await seedCloudGate(store, files);
    await setPrefs(store, GATE_PHONE, {
      tracker: { enabled: false, tracker1: false, tracker2: false },
    });
    const portal = makeSynthPortal();
    await withFakeSidecar(portal, async (url, fake) => {
      fake.busyApplyRepliesRemaining = 1;
      fake.busyTransmitRepliesRemaining = 1;
      fake.keepApplyingForGets = 2;
      fake.keepTransmittingForGets = 2;
      const client = createCloudSidecarClient({
        sidecarUrl: url,
        sidecarToken: TEST_TOKEN,
        commandRetries: 0,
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
        prepareSend: allowUneditedSend,
        decodeWorking: decodeS30,
      });
      const pushed = await transport.push(dummyReq, { files: plan.files, plan, actor: 'admin' });
      assert.equal(must(pushed.cloudOperation).status, 'verifying');
      assert.equal(fake.applyCount, 1);
      assert.equal(fake.transmitCount, 1);
      assert.equal(fake.cancelCount, 0);
    });
  }),
);

test(
  'lost transmit response attaches to the running send',
  withStore(async (store) => {
    const files = synthFiles();
    const gate = await seedCloudGate(store, files);
    await setPrefs(store, GATE_PHONE, {
      tracker: { enabled: false, tracker1: false, tracker2: false },
    });
    const portal = makeSynthPortal();
    await withFakeSidecar(portal, async (url, fake) => {
      fake.dropTransmitResponseOnce = true;
      fake.keepTransmittingForGets = 3;
      const client = createCloudSidecarClient({
        sidecarUrl: url,
        sidecarToken: TEST_TOKEN,
        commandRetries: 0,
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
        prepareSend: allowUneditedSend,
        decodeWorking: decodeS30,
      });
      const pushed = await transport.push(dummyReq, { files: plan.files, plan, actor: 'admin' });
      assert.equal(must(pushed.cloudOperation).status, 'verifying');
      assert.equal(fake.transmitCount, 1);
      assert.equal(pushed.cloudOperation?.dataCommSessionId, 'sess-10001');
    });
  }),
);

test(
  'crash before apply recovers as cancelled',
  withStore(async (store) => {
    const files = synthFiles();
    await seedCloudGate(store, files);
    const portal = makeSynthPortal();
    await withFakeSidecar(portal, async (url, fake) => {
      const opId = crypto.randomUUID();
      const pastFence = new Date(Date.now() - 60_000);
      await createPreflightOperation(store, {
        operationId: opId,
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
        operationId: opId,
        transferMode: 'full',
        accountFenceUntil: pastFence,
        preparedAt: new Date(),
        actor: 'admin',
        jobOrigin: 'web',
        baseMode: 255,
        workingMode: 255,
        nonBinaryIntent: null,
        stepPlan: [],
        baseFiles: files,
        workingFiles: files,
        snapshot: { reason: 'pre_apply', projection: portal },
      });
      // Sidecar never received POST /apply, so it is still in preflight_ready.
      fake.ops.set(opId, {
        state: makeSidecarOperationState({
          operationId: opId,
          phase: 'preflight_ready',
          progress: { completed: 1, total: 1 },
        }),
        preflight: portal,
      });
      const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
      const settled = await recoverCloudOperation({
        store,
        operation: must(await getCloudOperation(store, opId)),
        client,
        retireTrackerZeroSent: (tx, id) => retireTrackerZeroSent(tx, GATE_PHONE, id),
        verifyWithSoapPull: async () => {},
      });
      assert.equal(settled?.status, 'cancelled');
      assert.equal(fake.cancelCount, 1);
      assert.equal(fake.transmitCount, 0);
    });
  }),
);

test(
  'step confirmed during cancel is kept',
  withStore(async (store) => {
    const files = synthFiles();
    await seedCloudGate(store, files);
    const portal = makeSynthPortal();
    const confirmedStep: AppliedStepRecord = {
      stepId: 'step_1',
      kind: 'update_system_info',
      status: 'applied',
      at: new Date().toISOString(),
    };
    const indeterminateStep: AppliedStepRecord = {
      stepId: 'step_1',
      kind: 'update_system_info',
      status: 'indeterminate',
      at: new Date().toISOString(),
    };
    await withFakeSidecar(portal, async (url, fake) => {
      const opId = crypto.randomUUID();
      const pastFence = new Date(Date.now() - 60_000);
      await createPreflightOperation(store, {
        operationId: opId,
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
        operationId: opId,
        transferMode: 'full',
        accountFenceUntil: pastFence,
        preparedAt: new Date(),
        actor: 'admin',
        jobOrigin: 'web',
        baseMode: 255,
        workingMode: 255,
        nonBinaryIntent: null,
        stepPlan: [],
        baseFiles: files,
        workingFiles: files,
        snapshot: { reason: 'pre_apply', projection: portal },
      });
      await recordAppliedSteps(store, opId, [indeterminateStep]);
      fake.ops.set(opId, {
        state: makeSidecarOperationState({
          operationId: opId,
          phase: 'applying',
          progress: { completed: 0, total: 1 },
          appliedSteps: [indeterminateStep],
        }),
        preflight: portal,
      });
      fake.onCancel = (_id, entry) =>
        withSidecarTerminalState(entry.state, {
          phase: 'cancelled',
          terminalStatus: 'cancelled',
          appliedSteps: [confirmedStep],
        });
      const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
      const settled = await recoverCloudOperation({
        store,
        operation: must(await getCloudOperation(store, opId)),
        client,
        retireTrackerZeroSent: (tx, id) => retireTrackerZeroSent(tx, GATE_PHONE, id),
        verifyWithSoapPull: async () => {},
      });
      assert.equal(settled?.status, 'partial_apply');
      assert.equal(settled?.appliedSteps.length, 1);
      assert.equal(settled?.appliedSteps[0]?.status, 'applied');
      assert.equal(settled?.evidenceComplete, true);
      assert.equal(settled?.applyCompleted, false);
    });
  }),
);

test(
  'database error leaves polling at once',
  withStore(async (store) => {
    const files = synthFiles();
    const gate = await seedCloudGate(store, files);
    await setPrefs(store, GATE_PHONE, {
      tracker: { enabled: false, tracker1: false, tracker2: false },
    });
    const portal = makeSynthPortal();
    await withFakeSidecar(portal, async (url, fake) => {
      fake.keepApplyingForGets = 100;
      const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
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
        prepareSend: allowUneditedSend,
        decodeWorking: decodeS30,
      });
      // Flip status to 'verified' out-of-band so recordAppliedSteps fails immediately with CloudOperationStateError.
      fake.onGet = (opId, getCount) => {
        const entry = fake.ops.get(opId);
        if (entry?.state.phase === 'applying' && getCount >= 2) {
          void run(
            store,
            `UPDATE gate_cloud_operations SET status = 'conflict' WHERE operation_id = $1`,
            [opId],
          );
          return {
            ...entry.state,
            appliedSteps: [
              {
                stepId: 'step_db_err',
                kind: 'update_holidays',
                status: 'applied',
                at: new Date().toISOString(),
              },
            ],
          };
        }
        return undefined;
      };
      const getsBefore = fake.getCount;
      await assert.rejects(
        () => transport.push(dummyReq, { files: plan.files, plan, actor: 'admin' }),
        /Illegal cloud operation transition/,
      );
      // Should exit on the very poll where recordAppliedSteps failed, never looping to fence expiry.
      assert.ok(fake.getCount - getsBefore <= 4, `expected immediate exit, got ${fake.getCount}`);
    });
  }),
);

test(
  'first Tracker preference saved mid-send does not fail verification',
  withStore(async (store) => {
    const files = synthFiles();
    const gate = await seedCloudGate(store, files);
    const portal = makeSynthPortal();
    await withFakeSidecar(portal, async (url, fake) => {
      const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
      const transport = createDkCloudOverlayTransport(gate, makeDummyInner(), {
        config: makeCloudConfig(url),
        store,
        client,
        decodeWorking: decodeS30,
        vocab: CAPTURED_VOCAB,
        pollIntervalMs: 5,
      });
      // Seed a binary edit so send is allowed with NO Tracker preference saved yet (nonBinaryIntent = null).
      const editedBufs = cloneBuffers(makeSynthBuffers({ talkTime: '90' }));
      fake.appliedProjection = makeSynthPortal({
        overrides: { systemInfo: { ...portal.systemInfo, talkTime: '1:30' } },
      });
      await applyPull(store, GATE_PHONE, files, 255);
      const plan = await transport.planSend({
        store,
        phone: GATE_PHONE,
        caps: CLOUD_CAPS,
        prefs: {},
        prepareSend: async () => {
          const editedFiles = buffersToFiles(editedBufs);
          return {
            files: editedFiles,
            maps: {},
            changedBlocks: { 'names.bin': [0] },
            mode: 255,
            storedFiles: editedFiles,
            storedBaseFiles: files,
            baseMode: 255,
          };
        },
        decodeWorking: decodeS30,
      });
      assert.equal(plan.cloud?.savedTracker, null);
      const pushed = await transport.push(dummyReq, { files: plan.files, plan, actor: 'admin' });
      const op = must(pushed.cloudOperation);
      assert.equal(op.nonBinaryIntent, null);

      // Admin saves the very first Tracker preference WHILE the send is in flight.
      await setPrefs(store, GATE_PHONE, {
        tracker: { enabled: true, tracker1: true, tracker2: true },
      });

      const settled = await settleS30({
        store,
        operation: op,
        expectedStatus: 'verifying',
        pulledFiles: buffersToFiles(editedBufs),
        modeEvidence: (f) => series30Adapter.directory.modeEvidence?.(f) ?? null,
        checkRoundTrip: (f, m) => series30Adapter.directory.checkRoundTrip(f, m),
      });
      assert.equal(settled.ok, true);
      assert.equal((await getCloudOperation(store, op.operationId))?.status, 'verified');
      const pendingAfter = await getCloudPendingSendState(store, GATE_PHONE, ENTRY_ID, {
        overlayEnabled: true,
        supportsTracker: true,
        savedTracker: { enabled: true, tracker1: true, tracker2: true },
      });
      assert.equal(pendingAfter.nonBinaryPending, true);
    });
  }),
);

test(
  'reroll saved after preparation stays unsynced after recovery',
  withStore(async (store) => {
    const files = synthFiles();
    const gate = await seedCloudGate(store, files);
    await setPrefs(store, GATE_PHONE, {
      tracker: { enabled: false, tracker1: false, tracker2: false },
    });
    const portal = makeSynthPortal();
    const preparedAt = new Date(Date.now() - 10_000);
    await withFakeSidecar(portal, async (url) => {
      const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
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
        preparedAt,
        prepareSend: allowUneditedSend,
        decodeWorking: decodeS30,
      });
      assert.equal(plan.preparedAt.getTime(), preparedAt.getTime());

      // Reroll saved AFTER preparation, BEFORE push() persists the durable operation.
      await recordCodeReroll(store, {
        phone: GATE_PHONE,
        directoryCode: '101',
        username: 'resident1',
        oldCode: '1234',
        newCode: '4321',
      });
      const pushed = await transport.push(dummyReq, { files: plan.files, plan, actor: 'admin' });
      const op = must(pushed.cloudOperation);
      assert.equal(op.preparedAt.getTime(), preparedAt.getTime());

      await recoverCloudOperation({
        store,
        operation: op,
        client: null,
        retireTrackerZeroSent: (tx, id) => retireTrackerZeroSent(tx, GATE_PHONE, id),
        verifyWithSoapPull: async (recoveredOp) => {
          await settleS30({
            store,
            operation: recoveredOp,
            expectedStatus: 'verifying',
            pulledFiles: files,
            modeEvidence: (f) => series30Adapter.directory.modeEvidence?.(f) ?? null,
            checkRoundTrip: (f, m) => series30Adapter.directory.checkRoundTrip(f, m),
          });
        },
      });
      assert.equal((await getCloudOperation(store, op.operationId))?.status, 'verified');
      assert.equal(await hasPendingReroll(store, GATE_PHONE, '101'), true);
    });
  }),
);

for (const planKind of ['empty', 'skipped'] as const) {
  for (const failureKind of ['read_failure', 'mismatch', 'pre_click'] as const) {
    test(
      `U-7: ${planKind} plan with ${failureKind} preserves earlier unfinished repair source`,
      withStore(async (store) => {
        const baseBufs = makeSynthBuffers();
        const baseFiles = buffersToFiles(baseBufs);
        const workingBufs =
          planKind === 'empty'
            ? cloneBuffers(baseBufs)
            : applyBoardSettings(cloneBuffers(baseBufs), { talkTime: '2:00' });
        const workingFiles = buffersToFiles(workingBufs);
        const gate = await seedCloudGate(store, baseFiles);
        await setPrefs(store, GATE_PHONE, {
          tracker: { enabled: false, tracker1: false, tracker2: false },
        });
        if (planKind !== 'empty') {
          await saveCacheFiles(store, GATE_PHONE, workingFiles, 255);
        }

        const earlierId = crypto.randomUUID();
        const earlierTime = new Date(Date.now() - 60_000);
        const basePortal = makeSynthPortal();
        await createPreflightOperation(store, {
          operationId: earlierId,
          phone: GATE_PHONE,
          accountLockKey: ACCOUNT_KEY,
          entrySystemId: ENTRY_ID,
          accountFenceUntil: earlierTime,
          actor: 'admin',
          jobOrigin: 'manual',
        });
        await beginApplying(store, {
          operationId: earlierId,
          transferMode: 'full',
          accountFenceUntil: earlierTime,
          preparedAt: earlierTime,
          actor: 'admin',
          jobOrigin: 'manual',
          baseMode: 255,
          workingMode: 255,
          nonBinaryIntent: null,
          stepPlan: [
            {
              stepId: 'earlier-step-1',
              kind: 'update_system_info',
              data: { talkTime: '1:00' },
              expectedBefore: basePortal.systemInfo,
            },
          ],
          baseFiles,
          workingFiles,
          snapshot: { reason: 'pre_apply', projection: basePortal },
        });
        await recordAppliedSteps(store, earlierId, [
          {
            stepId: 'earlier-step-1',
            kind: 'update_system_info',
            status: 'applied',
            at: earlierTime.toISOString(),
          },
        ]);
        await settleFromEvidence(store, {
          operationId: earlierId,
          expectedStatus: 'applying',
          evidence: {
            kind: 'authoritative',
            phase: 'failed',
            appliedSteps: [
              {
                stepId: 'earlier-step-1',
                kind: 'update_system_info',
                status: 'applied',
                at: earlierTime.toISOString(),
              },
            ],
            errorCode: 'CLOUD_PARTIAL_APPLY',
            errorDetail: { recovery: 'retry' },
          },
          applyCompleted: true,
        });

        const matchingPortal =
          planKind === 'empty'
            ? makeSynthPortal()
            : makeSynthPortal({
                overrides: {
                  systemInfo: { ...makeSynthPortal().systemInfo, talkTime: '2:00' },
                },
              });
        const mismatchedPortal = makeSynthPortal({
          overrides: {
            systemInfo: { ...makeSynthPortal().systemInfo, talkTime: '9:00' },
          },
        });

        await withFakeSidecar(basePortal, async (url, fake) => {
          fake.skipApplySteps = planKind === 'skipped';
          fake.failAppliedProjection = failureKind === 'read_failure';
          fake.appliedProjection = failureKind === 'mismatch' ? mismatchedPortal : matchingPortal;
          fake.failTransmitBeforeClick = failureKind === 'pre_click';

          const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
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
          let caught: unknown;
          try {
            await transport.push(dummyReq, { files: plan.files, plan, actor: 'admin' });
          } catch (err) {
            caught = err;
          }
          assert.ok(
            caught instanceof DkCloudOperationError,
            `expected DkCloudOperationError, got ${String(caught)}`,
          );
          assert.equal(caught.code, 'CLOUD_STATE_CONFLICT');
          assert.notEqual(caught.code, 'CLOUD_PARTIAL_APPLY');
          const newOpId = must(caught.operationId);
          const newOp = must(await getCloudOperation(store, newOpId));
          if (planKind === 'empty') {
            assert.equal(newOp.stepPlan.length, 0);
          } else {
            assert.ok(newOp.stepPlan.length > 0, 'skipped plan must emit at least one step');
          }
          assert.equal(newOp.appliedSteps.length, 0);
          const expectedStatus = failureKind === 'mismatch' ? 'conflict' : 'failed';
          assert.equal(newOp.status, expectedStatus);
          assert.notEqual(newOp.status, 'partial_apply');

          const pendingAfter = await getCloudPendingSendState(store, GATE_PHONE, ENTRY_ID, {
            overlayEnabled: true,
            supportsTracker: true,
            savedTracker: { enabled: false, tracker1: false, tracker2: false },
          });
          assert.equal(pendingAfter.pendingRepairOperationId, earlierId);
        });
      }),
    );
  }
}

test(
  'U-10 (N R-3): transmit_pending recovery treats sendTriggered undefined past fence as unknown',
  withStore(async (store) => {
    const files = synthFiles();
    await seedCloudGate(store, files);
    const opId = crypto.randomUUID();
    const past = new Date(Date.now() - 60_000);
    await createPreflightOperation(store, {
      operationId: opId,
      phone: GATE_PHONE,
      accountLockKey: ACCOUNT_KEY,
      entrySystemId: ENTRY_ID,
      accountFenceUntil: past,
      actor: 'admin',
      jobOrigin: 'manual',
    });
    await beginApplying(store, {
      operationId: opId,
      transferMode: 'full',
      accountFenceUntil: past,
      preparedAt: past,
      actor: 'admin',
      jobOrigin: 'manual',
      baseMode: 255,
      workingMode: 255,
      nonBinaryIntent: null,
      stepPlan: [],
      baseFiles: files,
      workingFiles: files,
      snapshot: { reason: 'pre_apply', projection: makeSynthPortal() },
    });
    await settleFromEvidence(store, {
      operationId: opId,
      expectedStatus: 'applying',
      evidence: { kind: 'authoritative', phase: 'applied', appliedSteps: [] },
      transmitFenceUntil: past,
    });

    await withFakeSidecar(makeSynthPortal(), async (url, fake) => {
      const unknownTriggerState: SidecarOperationState = makeSidecarOperationState({
        operationId: opId,
        phase: 'transmitting',
      });
      Reflect.deleteProperty(unknownTriggerState, 'sendTriggered');
      fake.ops.set(opId, {
        state: unknownTriggerState,
        preflight: makeSynthPortal(),
        applied: makeSynthPortal(),
        allowMalformedState: true,
      });
      const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
      const op = must(await getCloudOperation(store, opId));
      const settled = await recoverCloudOperation({
        store,
        operation: op,
        client,
        retireTrackerZeroSent: (tx, id) => retireTrackerZeroSent(tx, GATE_PHONE, id),
        verifyWithSoapPull: async () => {},
      });
      assert.equal(fake.cancelCount, 0);
      assert.equal(settled?.status, 'transmit_unknown');
      assert.equal(settled?.evidenceComplete, true);
      assert.equal(settled?.applyCompleted, true);
    });
  }),
);

test(
  'U-10 (N R-4): settleFromEvidence stores applyCompleted on markTransmitNotTriggered',
  withStore(async (store) => {
    const files = synthFiles();
    await seedCloudGate(store, files);
    const opId = crypto.randomUUID();
    const future = new Date(Date.now() + 60_000);
    const portal = makeSynthPortal();
    const step: CloudStep = {
      stepId: 'step-1',
      kind: 'update_system_info',
      data: { talkTime: '2:00' },
      expectedBefore: portal.systemInfo,
    };
    const applied: AppliedStepRecord[] = [
      {
        stepId: 'step-1',
        kind: 'update_system_info',
        status: 'applied',
        at: new Date().toISOString(),
      },
    ];
    await createPreflightOperation(store, {
      operationId: opId,
      phone: GATE_PHONE,
      accountLockKey: ACCOUNT_KEY,
      entrySystemId: ENTRY_ID,
      accountFenceUntil: future,
      actor: 'admin',
      jobOrigin: 'manual',
    });
    await beginApplying(store, {
      operationId: opId,
      transferMode: 'full',
      accountFenceUntil: future,
      preparedAt: new Date(),
      actor: 'admin',
      jobOrigin: 'manual',
      baseMode: 255,
      workingMode: 255,
      nonBinaryIntent: null,
      stepPlan: [step],
      baseFiles: files,
      workingFiles: files,
      snapshot: { reason: 'pre_apply', projection: portal },
    });
    await settleFromEvidence(store, {
      operationId: opId,
      expectedStatus: 'applying',
      evidence: { kind: 'authoritative', phase: 'applied', appliedSteps: applied },
      transmitFenceUntil: future,
    });
    const settled = await settleFromEvidence(store, {
      operationId: opId,
      expectedStatus: 'transmit_pending',
      evidence: {
        kind: 'authoritative',
        phase: 'failed',
        appliedSteps: applied,
        sendTriggered: false,
      },
    });
    assert.equal(settled.status, 'partial_apply');
    assert.equal(settled.applyCompleted, true);
    assert.equal(settled.evidenceComplete, true);
    assert.equal(settled.errorDetail?.applyCompleted, undefined);
    assert.equal(settled.errorDetail?.evidenceComplete, undefined);
  }),
);

test(
  'U-7 (O R-6): empty-plan verify_mismatch retry allows its own snapshot state when edit is undone',
  withStore(async (store) => {
    const baseBufs = makeSynthBuffers();
    const baseFiles = buffersToFiles(baseBufs);
    const workingBufs = applyBoardSettings(cloneBuffers(baseBufs), { talkTime: '2:00' });
    const workingFiles = buffersToFiles(workingBufs);
    await seedCloudGate(store, baseFiles);
    const gate = must(await getGate(store, GATE_PHONE));
    await setPrefs(store, GATE_PHONE, {
      tracker: { enabled: false, tracker1: false, tracker2: false },
    });

    const writerPortal = makeSynthPortal({
      overrides: {
        systemInfo: { ...makeSynthPortal().systemInfo, talkTime: '2:00' },
      },
    });
    const opId = crypto.randomUUID();
    const earlierTime = new Date(Date.now() - 60_000);
    await createPreflightOperation(store, {
      operationId: opId,
      phone: GATE_PHONE,
      accountLockKey: ACCOUNT_KEY,
      entrySystemId: ENTRY_ID,
      accountFenceUntil: earlierTime,
      actor: 'admin',
      jobOrigin: 'manual',
    });
    await beginApplying(store, {
      operationId: opId,
      transferMode: 'full',
      accountFenceUntil: earlierTime,
      preparedAt: earlierTime,
      actor: 'admin',
      jobOrigin: 'manual',
      baseMode: 255,
      workingMode: 255,
      nonBinaryIntent: null,
      stepPlan: [],
      baseFiles,
      workingFiles,
      snapshot: { reason: 'pre_apply', projection: writerPortal },
    });
    await settleFromEvidence(store, {
      operationId: opId,
      expectedStatus: 'applying',
      evidence: { kind: 'authoritative', phase: 'applied', appliedSteps: [] },
      transmitFenceUntil: earlierTime,
    });
    await markTransmitting(store, opId);
    await markVerifying(store, opId);
    await settleVerifyMismatch(store, {
      operationId: opId,
      phone: GATE_PHONE,
      expectedStatus: 'verifying',
      errorDetail: { recovery: 'retry' },
      onHold: async () => {},
    });

    // Portal still holds the writer's snapshot state (talkTime '2:00'); base/working are undone to default ('1:00').
    await withFakeSidecar(writerPortal, async (url, fake) => {
      fake.appliedProjection = makeSynthPortal();
      const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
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
      assert.equal(plan.cloud?.pendingRepairOperationId, opId);
      const pushed = await transport.push(dummyReq, { files: plan.files, plan, actor: 'admin' });
      assert.equal(pushed.status, 'Complete');
      assert.equal(fake.applyCount, 1);
    });
  }),
);

/**
 * Minimal test-only step applier for the fake sidecar (V-13). Intentionally independent of
 * production `applyStepToPortal`; throws on any unknown step kind.
 */
function applyTestStep(portal: PortalContent, step: CloudStep): PortalContent {
  const next = structuredClone(portal);
  switch (step.kind) {
    case 'update_resident': {
      const row = next.residents.find((r) => r.directoryCode === step.directoryCode);
      if (!row) throw new Error(`resident ${step.directoryCode} not found`);
      if (step.data.name !== undefined) row.name = step.data.name;
      if (step.data.phone !== undefined) row.phone = step.data.phone;
      if (step.data.areaCode !== undefined) row.areaCode = step.data.areaCode;
      if (step.data.entryCode !== undefined) row.entryCode = step.data.entryCode;
      if (step.data.securityLevel !== undefined) row.securityLevel = step.data.securityLevel;
      if (step.data.elevatorRefno !== undefined) row.elevatorRefno = step.data.elevatorRefno;
      if (step.data.notes !== undefined) row.notes = step.data.notes;
      return next;
    }
    case 'update_vendor': {
      const row = next.vendors.find((v) => v.directoryCode === step.directoryCode);
      if (!row) throw new Error(`vendor ${step.directoryCode} not found`);
      if (step.data.name !== undefined) row.name = step.data.name;
      if (step.data.entryCode !== undefined) row.entryCode = step.data.entryCode;
      if (step.data.securityLevel !== undefined) row.securityLevel = step.data.securityLevel;
      if (step.data.elevatorRefno !== undefined) row.elevatorRefno = step.data.elevatorRefno;
      if (step.data.notes !== undefined) row.notes = step.data.notes;
      return next;
    }
    case 'delete_resident': {
      next.residents = next.residents.filter((r) => r.directoryCode !== step.directoryCode);
      return next;
    }
    case 'delete_vendor': {
      next.vendors = next.vendors.filter((v) => v.directoryCode !== step.directoryCode);
      return next;
    }
    case 'add_resident': {
      next.residents.push({
        id: `fake-r-${step.stepId}`,
        name: step.data.name ?? '',
        hide: step.data.hide ?? false,
        areaCode: step.data.areaCode ?? '',
        phone: step.data.phone ?? '',
        directoryCode: step.data.directoryCode ?? '',
        entryCode: step.data.entryCode ?? '',
        securityLevel: step.data.securityLevel ?? '01',
        deviceType: 'Card',
        device: '',
        multiDevice: '',
        floor: '',
        elevatorRefno: step.data.elevatorRefno ?? '',
        notes: step.data.notes ?? '',
        extraDevices: '',
        cards: [],
      });
      return next;
    }
    case 'add_vendor': {
      next.vendors.push({
        id: `fake-v-${step.stepId}`,
        name: step.data.name ?? '',
        directoryCode: step.data.directoryCode ?? '',
        entryCode: step.data.entryCode ?? '',
        securityLevel: step.data.securityLevel ?? '01',
        deviceType: 'Card',
        device: '',
        multiDevice: '',
        floor: '',
        elevatorRefno: step.data.elevatorRefno ?? '',
        notes: step.data.notes ?? '',
        extraDevices: '',
        cards: [],
      });
      return next;
    }
    case 'add_device': {
      const list = step.tab === 'resident' ? next.residents : next.vendors;
      const row = list.find((r) => r.directoryCode === step.directoryCode);
      if (!row) throw new Error(`${step.tab} ${step.directoryCode} not found for add_device`);
      const padded = step.data.device.padStart(5, '0');
      if (!row.cards.some((c) => c.device === padded)) {
        row.cards.push({ device: padded, notes: step.data.notes ?? '' });
      }
      return next;
    }
    case 'delete_device': {
      const list = step.tab === 'resident' ? next.residents : next.vendors;
      const row = list.find((r) => r.directoryCode === step.directoryCode);
      if (!row) throw new Error(`${step.tab} ${step.directoryCode} not found for delete_device`);
      const padded = step.device.padStart(5, '0');
      row.cards = row.cards.filter((c) => c.device !== padded);
      return next;
    }
    case 'update_relays': {
      for (const patch of step.relays) {
        const target = next.relaysConfig.relays.find((r) => r.index === patch.index);
        if (!target) throw new Error(`relay ${patch.index} not found`);
        if (patch.time !== undefined) target.time = patch.time;
        if (patch.holdOpen !== undefined) target.holdOpen = patch.holdOpen;
        if (patch.description !== undefined) target.description = patch.description;
      }
      return next;
    }
    case 'update_anti_pass_back':
    case 'update_elevator_references':
    case 'update_facility_codes':
    case 'update_hold_open':
    case 'update_holidays':
    case 'update_relay_elevator':
    case 'update_security_level':
    case 'update_system_info':
    case 'update_system_message':
      throw new Error(`Unsupported test step kind: ${step.kind}`);
  }
}

function makeTestConfig(sidecarUrl: string) {
  const tmpCfg = path.join(
    os.tmpdir(),
    `dk-cloud-goal-${crypto.randomBytes(6).toString('hex')}.json`,
  );
  fs.writeFileSync(tmpCfg, '{}', { mode: 0o600 });
  try {
    return loadConfig({
      file: tmpCfg,
      env: {
        CLOUD_WEB_ENABLED: 'true',
        CLOUD_SIDECAR_URL: sidecarUrl,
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

/** Builds a separate post-transfer SOAP pull image from raw Series 30 bytes (never reuses plan.files). */
function buildSeparatePulledImage(
  fixture: ReturnType<typeof makeOrdinaryGateFixture>,
  options?: { keepOldRelay1?: boolean },
): BoardFiles {
  const pulled = cloneBuffers(fixture.baseBufs);
  const dirOff = namesLayout(pulled.names, pulled.areaCodeMode).directoryOffset;
  pulled.names.write('ALICE UPDATED'.padEnd(15, ' '), dirOff, 'latin1');
  const finalBufs = options?.keepOldRelay1
    ? pulled
    : applyBoardSettings(pulled, { relay1Time: '9' });
  return buffersToFiles(finalBufs);
}

for (const direction of ['resident_to_vendor', 'vendor_to_resident'] as const) {
  test(
    `V-2: interrupted ${direction} switch preserves portal notes on retry through push()`,
    withStore(async (store) => {
      const baseBufs = makeSynthBuffers();
      const targetCode = direction === 'resident_to_vendor' ? '101' : '900';
      const noteText =
        direction === 'resident_to_vendor' ? 'gate dog on site' : 'call before entry';
      const workingBufs = cloneBuffers(baseBufs);
      const dirStart = namesLayout(workingBufs.names, workingBufs.areaCodeMode).directoryOffset;
      if (direction === 'resident_to_vendor') {
        workingBufs.cards.fill(0xff);
        writeResidentEntry(workingBufs, 0, {
          code: '101',
          name: 'ALICE',
          vendor: true,
          sec: 1,
          elev: 1,
          cards: [508],
        });
      } else {
        // Flip vendor 900 -> resident (entry 1), keep phone blank.
        workingBufs.names[dirStart + 20 + 15] = 0x00;
      }
      const baseFiles = buffersToFiles(baseBufs);
      const workingFiles = buffersToFiles(workingBufs);
      const gate = await seedCloudGate(store, baseFiles);
      await setPrefs(store, GATE_PHONE, {
        tracker: { enabled: false, tracker1: false, tracker2: false },
      });
      await saveCacheFiles(store, GATE_PHONE, workingFiles, 255);

      const snapshotPortal = makeSynthPortal({
        overrides: {
          residents: [
            makePortalResident({
              id: 'res-101',
              directoryCode: '101',
              name: 'ALICE',
              phone: '555-0100',
              securityLevel: '01',
              elevatorRefno: '1',
              notes: direction === 'resident_to_vendor' ? noteText : '',
              cards: [{ device: '00508', notes: '' }],
            }),
          ],
          vendors: [
            makePortalVendor({
              id: 'ven-900',
              directoryCode: '900',
              name: 'PLUMBER',
              securityLevel: '01',
              elevatorRefno: '1',
              notes: direction === 'vendor_to_resident' ? noteText : '',
              cards: [],
            }),
          ],
        },
      });

      const deleteStep: CloudStep =
        direction === 'resident_to_vendor'
          ? {
              stepId: 'del-1',
              kind: 'delete_resident',
              directoryCode: targetCode,
            }
          : {
              stepId: 'del-1',
              kind: 'delete_vendor',
              directoryCode: targetCode,
            };
      const addStep: CloudStep =
        direction === 'resident_to_vendor'
          ? {
              stepId: 'add-2',
              kind: 'add_vendor',
              data: {
                directoryCode: '101',
                name: 'ALICE',
                securityLevel: '01',
                elevatorRefno: '1',
                notes: noteText,
              },
            }
          : {
              stepId: 'add-2',
              kind: 'add_resident',
              data: {
                directoryCode: '900',
                name: 'PLUMBER',
                securityLevel: '01',
                elevatorRefno: '1',
                notes: noteText,
              },
            };

      // Seed unfinished partial_apply writer stopped AFTER delete_*, BEFORE add_*.
      const opId = crypto.randomUUID();
      const past = new Date(Date.now() - 60_000);
      await createPreflightOperation(store, {
        operationId: opId,
        phone: GATE_PHONE,
        accountLockKey: ACCOUNT_KEY,
        entrySystemId: ENTRY_ID,
        accountFenceUntil: past,
        actor: 'admin',
        jobOrigin: 'manual',
      });
      await beginApplying(store, {
        operationId: opId,
        transferMode: 'full',
        accountFenceUntil: past,
        preparedAt: past,
        actor: 'admin',
        jobOrigin: 'manual',
        baseMode: 255,
        workingMode: 255,
        nonBinaryIntent: null,
        stepPlan: [deleteStep, addStep],
        carriedNotes: {
          owners: { [targetCode]: noteText },
          devices: direction === 'resident_to_vendor' ? { '00508': 'Owner key fob' } : {},
        },
        baseFiles,
        workingFiles,
        snapshot: { reason: 'pre_apply', projection: snapshotPortal },
      });
      const delApplied: AppliedStepRecord[] = [
        { stepId: 'del-1', kind: deleteStep.kind, status: 'applied', at: past.toISOString() },
      ];
      await recordAppliedSteps(store, opId, delApplied);
      await settleFromEvidence(store, {
        operationId: opId,
        expectedStatus: 'applying',
        evidence: {
          kind: 'authoritative',
          phase: 'failed',
          appliedSteps: delApplied,
          errorCode: 'CLOUD_PARTIAL_APPLY',
          errorDetail: { recovery: 'retry' },
        },
      });

      const afterDeletePortal = applyTestStep(snapshotPortal, deleteStep);
      await withFakeSidecar(afterDeletePortal, async (url, fake) => {
        fake.onApply = (steps, preflight) => steps.reduce(applyTestStep, preflight);
        const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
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
        const targetKind = direction === 'resident_to_vendor' ? 'add_vendor' : 'add_resident';
        const reAdded = fake.lastReceivedSteps.find(
          (s): s is Extract<CloudStep, { kind: 'add_resident' | 'add_vendor' }> =>
            s.kind === targetKind,
        );
        assert.ok(reAdded, 'expected add_* step on retry');
        assert.equal(reAdded.data.notes, noteText);
      });
    }),
  );
}

test(
  'V-7: push() surfaces specific 8-line and absent-control blockers instead of generic repair',
  withStore(async (store) => {
    const baseBufs = makeSynthBuffers();
    const baseFiles = buffersToFiles(baseBufs);
    const gate = await seedCloudGate(store, baseFiles);
    await setPrefs(store, GATE_PHONE, {
      tracker: { enabled: false, tracker1: false, tracker2: false },
    });

    // Case 1: differing inactive 8-line text.
    const eightLinePortal = makeSynthPortal({
      overrides: {
        systemMessage: {
          mode: 'Single Line',
          singleLineMessage: 'WELCOME',
          singleLineInstructions: 'ENTER CODE',
          eightLineMessages: ['DIFFERENT TEXT', '', '', ''],
          eightLineInstructions: ['', '', '', ''],
        },
      },
    });
    await withFakeSidecar(eightLinePortal, async (url) => {
      const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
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
        prepareSend: allowUneditedSend,
        decodeWorking: decodeS30,
      });
      await assert.rejects(
        () => transport.push(dummyReq, { files: plan.files, plan, actor: 'admin' }),
        (err: unknown) => {
          assert.ok(err instanceof DkCloudOperationError);
          assert.equal(err.code, 'CLOUD_STATE_CONFLICT');
          assert.equal(err.recovery, 'repair_in_portal');
          assert.match(err.message, /DoorKing website/i);
          return true;
        },
      );
    });

    // Case 2: edit to a control absent from the portal returns "Undo this change".
    const editedBufs = applyBoardSettings(cloneBuffers(baseBufs), { holdOpen1Begin: '9:00' });
    await saveCacheFiles(store, GATE_PHONE, buffersToFiles(editedBufs), 255);
    const absentControlPortal = makeSynthPortal({
      overrides: {
        holdOpen: [],
      },
    });
    await withFakeSidecar(absentControlPortal, async (url) => {
      const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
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
      await assert.rejects(
        () => transport.push(dummyReq, { files: plan.files, plan, actor: 'admin' }),
        (err: unknown) => {
          assert.ok(err instanceof DkCloudOperationError);
          assert.match(err.message, /Undo this change/i);
          assert.doesNotMatch(err.message, /must be repaired before sending/i);
          return true;
        },
      );
    });
  }),
);

test(
  'V-13 goal: ordinary DoorKing32 gate runs startSend through independent fake sidecar, separate SOAP pull, and negative cases',
  withStore(async (store) => {
    const fixture = makeOrdinaryGateFixture();
    const baseFiles = buffersToFiles(fixture.baseBufs);
    const workingFiles = buffersToFiles(fixture.workingBufs);
    const gate = await seedCloudGate(store, baseFiles);
    await setPrefs(store, GATE_PHONE, {
      tracker: { enabled: false, tracker1: false, tracker2: false },
    });
    await saveCacheFiles(store, GATE_PHONE, workingFiles, 255);

    const runGoalScenario = async (mode: 'ok' | 'drop_step' | 'stale_pull') => {
      const pulledFiles = buildSeparatePulledImage(fixture, {
        keepOldRelay1: mode === 'stale_pull',
      });
      let pullCalls = 0;
      let transmitCount = 0;
      let opStatus: string | null = null;
      let outcome: { state: string; errorCode?: string; recovery?: string } = { state: 'idle' };

      await withFakeSidecar(fixture.portal, async (url, fake) => {
        fake.onApply = (steps, preflight) => {
          const toApply = mode === 'drop_step' ? steps.slice(0, -1) : steps;
          return toApply.reduce(applyTestStep, preflight);
        };
        const config = makeTestConfig(url);
        const modules = createModules(
          { config, store, cameras: createCameraRunner(), mailer: null },
          () => 0,
        );
        const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
        const inner: GateTransport = {
          ...makeDummyInner(),
          async pull() {
            pullCalls += 1;
            return { files: pulledFiles, stats: {} };
          },
        };
        const jobs = createJobs({
          ...modules.context,
          ...modules.editing,
          ...modules.mail,
          ...modules.push,
          ...modules.snapshots,
          ...modules.webhooks,
          transportFor: (g) =>
            createDkCloudOverlayTransport(g, inner, {
              config: makeCloudConfig(url),
              store,
              client,
              decodeWorking: decodeS30,
              vocab: fixture.vocab,
              pollIntervalMs: 5,
            }),
        });
        try {
          const claim = await jobs.acquireAccount(gate);
          const prepared = await jobs.prepareGateSend(gate);
          assert.equal(prepared.sendBlockers.length, 0, JSON.stringify(prepared.sendBlockers));
          const job = await jobs.startSend(gate, prepared, claim, { jobOrigin: 'web' });
          // Wait for background job completion via currentJob().
          while (job.state === 'running') {
            const { promise: tick, resolve } = Promise.withResolvers<void>();
            setTimeout(resolve, 10);
            await tick;
          }
          transmitCount = fake.transmitCount;
          const opId = [...fake.ops.keys()][0];
          const latest = opId ? await getCloudOperation(store, opId) : null;
          opStatus = latest?.status ?? null;
          outcome = {
            state: job.state,
            errorCode: job.errorCode,
            recovery: job.recovery,
          };
          return;
        } finally {
          await waitForAppIdle({ ...modules, jobs });
        }
      });
      return { outcome, pullCalls, transmitCount, opStatus };
    };

    // Happy path: steps applied by test-only applier + separate SOAP pull -> verified.
    const happy = await runGoalScenario('ok');
    assert.equal(happy.outcome.state, 'done');
    assert.equal(happy.transmitCount, 1);
    assert.equal(happy.pullCalls, 1);
    assert.equal(happy.opStatus, 'verified');

    // Negative 1: one step dropped -> post-apply stops transmit before transmit_pending (no SOAP pull).
    await run(store, 'DELETE FROM gate_cloud_operations WHERE phone = $1', [GATE_PHONE]);
    await replaceBase(store, GATE_PHONE, baseFiles, 255);
    await saveCacheFiles(store, GATE_PHONE, workingFiles, 255);
    const dropped = await runGoalScenario('drop_step');
    assert.equal(dropped.outcome.state, 'failed');
    assert.equal(dropped.outcome.errorCode, 'CLOUD_PARTIAL_APPLY');
    assert.equal(dropped.outcome.recovery, 'retry');
    assert.equal(dropped.transmitCount, 0);
    assert.equal(dropped.pullCalls, 0);
    assert.equal(dropped.opStatus, 'partial_apply');

    // Negative 2: SOAP pull retains old relay1Time -> settleResidentsPull holds and fails with retry.
    await run(store, 'DELETE FROM gate_cloud_operations WHERE phone = $1', [GATE_PHONE]);
    await replaceBase(store, GATE_PHONE, baseFiles, 255);
    await saveCacheFiles(store, GATE_PHONE, workingFiles, 255);
    const stale = await runGoalScenario('stale_pull');
    assert.equal(stale.outcome.state, 'failed');
    assert.equal(stale.outcome.errorCode, 'CLOUD_PARTIAL_APPLY');
    assert.equal(stale.outcome.recovery, 'retry');
    assert.equal(stale.transmitCount, 1);
    assert.equal(stale.pullCalls, 1);
    assert.equal(stale.opStatus, 'verify_mismatch');
  }),
);

test(
  'Y-1/Y-2: card-notes preserves card notes across move, tab switch after interrupted delete/restart, and skips when empty',
  withStore(async (store) => {
    // 1. Ordinary card move from resident 101 -> vendor 900 with stripped summary projections.
    const baseBufs = makeSynthBuffers();
    const baseFiles = buffersToFiles(baseBufs);
    const moveWorkingBufs = cloneBuffers(baseBufs);
    moveWorkingBufs.cards.fill(0xff);
    writeResidentEntry(moveWorkingBufs, 0, {
      code: '101',
      name: 'ALICE',
      phone: '555-0100',
      sec: 1,
      elev: 1,
      cards: [],
    });
    writeResidentEntry(moveWorkingBufs, 1, {
      code: '900',
      name: 'PLUMBER',
      vendor: true,
      sec: 1,
      elev: 1,
      cards: [508],
    });
    const moveWorkingFiles = buffersToFiles(moveWorkingBufs);
    const gate = await seedCloudGate(store, baseFiles);
    await setPrefs(store, GATE_PHONE, {
      tracker: { enabled: false, tracker1: false, tracker2: false },
    });
    await saveCacheFiles(store, GATE_PHONE, moveWorkingFiles, 255);

    const startPortal = makeSynthPortal({
      overrides: {
        residents: [
          makePortalResident({
            id: 'res-101',
            directoryCode: '101',
            name: 'ALICE',
            phone: '555-0100',
            securityLevel: '01',
            elevatorRefno: '1',
            notes: 'Alice owner note',
            cards: [{ device: '00508', notes: 'Blue gate fob' }],
          }),
        ],
        vendors: [
          makePortalVendor({
            id: 'ven-900',
            directoryCode: '900',
            name: 'PLUMBER',
            securityLevel: '01',
            elevatorRefno: '1',
            cards: [],
          }),
        ],
      },
    });
    await withFakeSidecar(startPortal, async (url, fake) => {
      fake.stripProjectionCardNotes = true;
      let portalState = structuredClone(startPortal);
      fake.onApply = (steps, preflight) => {
        // Apply onto the full portalState (sidecar has real notes in DOM).
        let next = structuredClone(portalState);
        for (const s of steps) next = applyTestStep(next, s);
        portalState = next;
        assert.equal(preflight.residents[0]?.cards[0]?.notes, 'Blue gate fob');
        return next;
      };
      const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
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
      assert.equal(fake.cardNotesCount, 2, 'expected preflight_ready + applied card-notes calls');
      assert.deepEqual(portalState.vendors[0]?.cards, [
        { device: '00508', notes: 'Blue gate fob' },
      ]);
      const opRow = must(await getCloudOperation(store, must(pushed.operationId)));
      assert.equal(opRow.carriedNotes.devices['00508'], 'Blue gate fob');
      assert.equal(opRow.carriedNotes.owners['101'], 'Alice owner note');
    });

    // 2. Setting-only edit skips POST .../card-notes entirely.
    await run(store, 'DELETE FROM gate_cloud_operations WHERE phone = $1', [GATE_PHONE]);
    await replaceBase(store, GATE_PHONE, baseFiles, 255);
    const talkBufs = applyBoardSettings(cloneBuffers(baseBufs), { talkTime: '2:00' });
    await saveCacheFiles(store, GATE_PHONE, buffersToFiles(talkBufs), 255);
    await withFakeSidecar(makeSynthPortal(), async (url, fake) => {
      fake.stripProjectionCardNotes = true;
      fake.appliedProjection = makeSynthPortal({
        overrides: {
          systemInfo: { ...makeSynthPortal().systemInfo, talkTime: '2:00' },
        },
      });
      const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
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
      assert.equal(fake.cardNotesCount, 0, 'setting-only send must skip card-notes');
    });

    // 3. Tab switch (resident 101 -> vendor 101): stop after delete_resident, restart, retry.
    await run(store, 'DELETE FROM gate_cloud_operations WHERE phone = $1', [GATE_PHONE]);
    await replaceBase(store, GATE_PHONE, baseFiles, 255);
    const switchBufs = cloneBuffers(baseBufs);
    switchBufs.cards.fill(0xff);
    writeResidentEntry(switchBufs, 0, {
      code: '101',
      name: 'ALICE',
      vendor: true,
      sec: 1,
      elev: 1,
      cards: [508],
    });
    writeResidentEntry(switchBufs, 1, {
      code: '900',
      name: 'PLUMBER',
      vendor: true,
      sec: 1,
      elev: 1,
      cards: [],
    });
    await saveCacheFiles(store, GATE_PHONE, buffersToFiles(switchBufs), 255);
    const switchPortal = makeSynthPortal({
      overrides: {
        residents: [
          makePortalResident({
            id: 'res-101',
            directoryCode: '101',
            name: 'ALICE',
            phone: '555-0100',
            securityLevel: '01',
            elevatorRefno: '1',
            notes: 'Switch owner note',
            cards: [{ device: '00508', notes: 'Switch card note' }],
          }),
        ],
      },
    });
    await withFakeSidecar(switchPortal, async (url, fake) => {
      fake.stripProjectionCardNotes = true;
      fake.stopAfterStepKind = 'delete_resident';
      let portalState = structuredClone(switchPortal);
      let stopAfterDelete = true;
      fake.onApply = (steps) => {
        if (stopAfterDelete) {
          stopAfterDelete = false;
          const idx = steps.findIndex((s) => s.kind === 'delete_resident');
          let next = structuredClone(portalState);
          for (const s of steps.slice(0, idx + 1)) next = applyTestStep(next, s);
          portalState = next;
          return next;
        }
        let next = structuredClone(portalState);
        for (const s of steps) next = applyTestStep(next, s);
        portalState = next;
        return next;
      };
      const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
      const transport1 = createDkCloudOverlayTransport(gate, makeDummyInner(), {
        config: makeCloudConfig(url),
        store,
        client,
        decodeWorking: decodeS30,
        vocab: CAPTURED_VOCAB,
        pollIntervalMs: 5,
      });
      const plan1 = await transport1.planSend({
        store,
        phone: GATE_PHONE,
        caps: CLOUD_CAPS,
        prefs: { tracker: { enabled: false, tracker1: false, tracker2: false } },
        prepareSend,
        decodeWorking: decodeS30,
      });
      await assert.rejects(() =>
        transport1.push(dummyReq, { files: plan1.files, plan: plan1, actor: 'admin' }),
      );
      // Mark the interrupted op as partial_apply with the completed delete_resident step so retry replays it.
      const interrupted = must(
        await one<{ operation_id: string }>(
          store,
          'SELECT operation_id FROM gate_cloud_operations WHERE phone = $1 ORDER BY created_at DESC LIMIT 1',
          [GATE_PHONE],
        ),
      );
      const interruptedOp = must(await getCloudOperation(store, interrupted.operation_id));
      assert.equal(interruptedOp.carriedNotes.owners['101'], 'Switch owner note');
      assert.equal(interruptedOp.carriedNotes.devices['00508'], 'Switch card note');

      // Simulated restart: fresh transport instance retries against portalState missing resident 101.
      fake.preflightProjection = portalState;
      const transport2 = createDkCloudOverlayTransport(gate, makeDummyInner(), {
        config: makeCloudConfig(url),
        store,
        client,
        decodeWorking: decodeS30,
        vocab: CAPTURED_VOCAB,
        pollIntervalMs: 5,
      });
      const plan2 = await transport2.planSend({
        store,
        phone: GATE_PHONE,
        caps: CLOUD_CAPS,
        prefs: { tracker: { enabled: false, tracker1: false, tracker2: false } },
        prepareSend,
        decodeWorking: decodeS30,
      });
      const retried = await transport2.push(dummyReq, {
        files: plan2.files,
        plan: plan2,
        actor: 'admin',
      });
      assert.equal(retried.status, 'Complete');
      const newVendor = must(portalState.vendors.find((v) => v.directoryCode === '101'));
      assert.equal(newVendor.notes, 'Switch owner note');
      assert.deepEqual(newVendor.cards, [{ device: '00508', notes: 'Switch card note' }]);
    });
  }),
);

test(
  'Z-1: async card-notes supports 70 and 600 owners past 30 s simulated time, extends DB fence, logs progress, cancels, and recovers after restart',
  withStore(async (store) => {
    // 1. Per-item timeout defaults (AA-1): no total deadline sizing.
    const t0 = 1_800_000_000_000;
    assert.ok(DEFAULT_CLOUD_APPLY_STEP_TIMEOUT_MS > 0);
    assert.ok(DEFAULT_CLOUD_CARD_NOTES_OWNER_TIMEOUT_MS > 0);
    assert.ok(DEFAULT_CLOUD_LEASE_FENCE_MARGIN_MS > 0);

    // 2. Build 600 residents on a full 255-mode board whose cards all move/delete to trigger card-notes.
    const makeBulkBuffers = (count: number, addCards: boolean) => {
      const bufs = makeSynthBuffers();
      bufs.cards.fill(0xff);
      bufs.names.fill(0xff, 0xf80);
      bufs.phone.fill(0xff);
      for (let i = 0; i < count; i++) {
        writeResidentEntry(bufs, i, {
          code: String(i + 1).padStart(3, '0'),
          name: `RES${i + 1}`,
          phone: '555-0100',
          sec: 1,
          elev: 1,
          cards: addCards ? [1000 + i] : [],
        });
      }
      return bufs;
    };
    const makeBulkPortal = (
      count: number,
      withCards: boolean,
      noteFor = (i: number) => `Note ${i}`,
    ): PortalContent =>
      makeSynthPortal({
        overrides: {
          vendors: [],
          residents: Array.from({ length: count }, (_, i) =>
            makePortalResident({
              id: `res-${i + 1}`,
              directoryCode: String(i + 1).padStart(3, '0'),
              name: `RES${i + 1}`,
              phone: '555-0100',
              securityLevel: '01',
              elevatorRefno: '1',
              cards: withCards
                ? [{ device: String(1000 + i).padStart(5, '0'), notes: noteFor(i) }]
                : [],
            }),
          ),
        },
      });

    // Helper running one bulk simulated >30 s card-notes send with fake clock (no real waiting).
    const runBulk = async (count: number, phaseKind: 'preflight_ready' | 'applied') => {
      const baseBufs = makeBulkBuffers(count, phaseKind === 'preflight_ready');
      const workBufs = makeBulkBuffers(count, phaseKind === 'applied');
      const baseFiles = buffersToFiles(baseBufs);
      const workFiles = buffersToFiles(workBufs);
      await run(store, 'DELETE FROM gate_cloud_operations WHERE phone = $1', [GATE_PHONE]);
      await run(store, 'DELETE FROM managed_gates WHERE phone = $1', [GATE_PHONE]);
      const gate = await seedCloudGate(store, baseFiles);
      await setPrefs(store, GATE_PHONE, {
        tracker: { enabled: false, tracker1: false, tracker2: false },
      });
      await saveCacheFiles(store, GATE_PHONE, workFiles, 255);
      const portalBefore = makeBulkPortal(count, phaseKind === 'preflight_ready');
      const portalAfter = makeBulkPortal(count, phaseKind === 'applied', () => '');
      let fakeNow = t0;
      const statusLines: string[] = [];
      await withFakeSidecar(portalBefore, async (url, fake) => {
        fake.stripProjectionCardNotes = true;
        fake.appliedProjection = portalAfter;
        fake.onCardNotesPoll = (_opId, phase, pollIndex, owners) => {
          if (phase !== phaseKind) return undefined;
          // Simulate 0.5 s per owner in 15 s ticks so API renews grantUntil before expiry (BB-1).
          const totalTicks = Math.max(2, Math.ceil((count * 500) / 15_000));
          if (pollIndex <= totalTicks) {
            fakeNow += 15_000;
            return {
              status: 'running',
              completed: Math.min(count - 1, Math.floor((count * pollIndex) / (totalTicks + 1))),
              total: owners.length,
            };
          }
          return undefined;
        };
        const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
        const transport = createDkCloudOverlayTransport(gate, makeDummyInner(), {
          config: makeCloudConfig(url, { cardNotesOwnerTimeoutMs: 10_000 }),
          store,
          client,
          decodeWorking: decodeS30,
          vocab: CAPTURED_VOCAB,
          pollIntervalMs: 1,
          now: () => fakeNow,
        });
        const plan = await transport.planSend({
          store,
          phone: GATE_PHONE,
          caps: CLOUD_CAPS,
          prefs: { tracker: { enabled: false, tracker1: false, tracker2: false } },
          prepareSend,
          decodeWorking: decodeS30,
        });
        const pushed = await transport.push(dummyReq, {
          files: plan.files,
          plan,
          actor: 'admin',
          onStatus: (line) => statusLines.push(line),
        });
        assert.equal(pushed.status, 'Complete');
        assert.ok(fakeNow - t0 >= count * 500);
        assert.ok(fakeNow - t0 > 30_000);
        assert.ok(
          statusLines.some((l) => l.includes(`/${count})`)),
          `expected progress log for ${count} owners, got ${JSON.stringify(statusLines)}`,
        );
        const op = must(await getCloudOperation(store, must(pushed.operationId)));
        assert.ok(
          op.accountFenceUntil.getTime() >= fakeNow,
          'DB fence must cover the simulated >30 s card-notes duration',
        );
      });
    };

    await runBulk(70, 'preflight_ready');
    await runBulk(600, 'applied');

    // 3. Cancel in the middle of preflight card-notes: sidecar receives cancel before DB settles.
    const cancelBaseBufs = makeBulkBuffers(10, true);
    const cancelWorkBufs = makeBulkBuffers(10, false);
    const cancelBaseFiles = buffersToFiles(cancelBaseBufs);
    await run(store, 'DELETE FROM gate_cloud_operations WHERE phone = $1', [GATE_PHONE]);
    await run(store, 'DELETE FROM managed_gates WHERE phone = $1', [GATE_PHONE]);
    const gate = await seedCloudGate(store, cancelBaseFiles);
    await setPrefs(store, GATE_PHONE, {
      tracker: { enabled: false, tracker1: false, tracker2: false },
    });
    await saveCacheFiles(store, GATE_PHONE, buffersToFiles(cancelWorkBufs), 255);
    await withFakeSidecar(makeBulkPortal(10, true), async (url, fake) => {
      fake.stripProjectionCardNotes = true;
      const controller = new AbortController();
      fake.onCardNotesPoll = (_opId, _phase, pollIndex, owners) => {
        if (pollIndex === 1) controller.abort();
        return { status: 'running', completed: 3, total: owners.length };
      };
      const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
      const transport = createDkCloudOverlayTransport(gate, makeDummyInner(), {
        config: makeCloudConfig(url),
        store,
        client,
        decodeWorking: decodeS30,
        vocab: CAPTURED_VOCAB,
        pollIntervalMs: 1,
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
        transport.push(dummyReq, {
          files: plan.files,
          plan,
          actor: 'admin',
          signal: controller.signal,
        }),
      );
      assert.equal(fake.cancelCount, 1, 'must cancel sidecar before settling');
      const row = must(
        await one<{ status: string }>(
          store,
          'SELECT status FROM gate_cloud_operations WHERE phone = $1 ORDER BY created_at DESC LIMIT 1',
          [GATE_PHONE],
        ),
      );
      assert.equal(row.status, 'cancelled');
    });

    // 4. Restart in the middle of running card-notes (preflight_ready and applied): cancels sidecar lease.
    for (const status of ['preflight', 'applying'] as const) {
      const opId = crypto.randomUUID();
      const future = new Date(Date.now() + 120_000);
      await createPreflightOperation(store, {
        operationId: opId,
        phone: GATE_PHONE,
        accountLockKey: ACCOUNT_KEY,
        entrySystemId: ENTRY_ID,
        accountFenceUntil: future,
        actor: 'admin',
        jobOrigin: 'manual',
      });
      if (status === 'applying') {
        await beginApplying(store, {
          operationId: opId,
          transferMode: 'delta',
          accountFenceUntil: future,
          preparedAt: new Date(),
          actor: 'admin',
          jobOrigin: 'manual',
          baseMode: 255,
          workingMode: 255,
          nonBinaryIntent: null,
          stepPlan: [
            {
              stepId: 's1',
              kind: 'delete_device',
              tab: 'resident',
              directoryCode: '001',
              device: '01000',
            },
          ],
          baseFiles: cancelBaseFiles,
          workingFiles: cancelBaseFiles,
          snapshot: { reason: 'pre_apply', projection: makeBulkPortal(1, true) },
        });
        await recordAppliedSteps(store, opId, [
          { stepId: 's1', kind: 'delete_device', status: 'applied', at: new Date().toISOString() },
        ]);
      }
      await withFakeSidecar(makeBulkPortal(1, true), async (url, fake) => {
        fake.ops.set(opId, {
          state: makeSidecarOperationState({
            operationId: opId,
            phase: status === 'preflight' ? 'preflight_ready' : 'applied',
            progress: { completed: 1, total: 1 },
            appliedSteps:
              status === 'applying'
                ? [
                    {
                      stepId: 's1',
                      kind: 'delete_device',
                      status: 'applied',
                      at: new Date().toISOString(),
                    },
                  ]
                : [],
          }),
          preflight: makeBulkPortal(1, true),
          applied: makeBulkPortal(1, false),
          cardNotes: {
            phase: status === 'preflight' ? 'preflight_ready' : 'applied',
            owners: [{ tab: 'resident', directoryCode: '001' }],
            ownerTimeoutMs: 30_000,
            pollCount: 0,
          },
        });
        const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
        const recovered = await recoverCloudOperation({
          store,
          operation: must(await getCloudOperation(store, opId)),
          client,
          retireTrackerZeroSent: (tx, id) => retireTrackerZeroSent(tx, GATE_PHONE, id),
          verifyWithSoapPull: async () => {},
        });
        assert.equal(fake.cancelCount, 1);
        assert.equal(recovered?.status, status === 'preflight' ? 'cancelled' : 'partial_apply');
        if (status === 'applying') {
          assert.equal(recovered?.applyCompleted, true);
        }
      });
    }

    // 5. Unconfirmed /cancel while card-notes reports running keeps the row active in both
    //    live push() (retries cancel until released) and recoverCloudOperation() (holds until released).
    await run(store, 'DELETE FROM gate_cloud_operations WHERE phone = $1', [GATE_PHONE]);
    await run(store, 'DELETE FROM managed_gates WHERE phone = $1', [GATE_PHONE]);
    const retryCancelGate = await seedCloudGate(store, cancelBaseFiles);
    await setPrefs(store, GATE_PHONE, {
      tracker: { enabled: false, tracker1: false, tracker2: false },
    });
    await saveCacheFiles(store, GATE_PHONE, buffersToFiles(cancelWorkBufs), 255);
    await withFakeSidecar(makeBulkPortal(10, true), async (url, fake) => {
      fake.stripProjectionCardNotes = true;
      const controller = new AbortController();
      let cancelAttempts = 0;
      fake.onCardNotesPoll = (_opId, _phase, pollIndex, owners) => {
        if (pollIndex === 1) controller.abort();
        return { status: 'running', completed: 2, total: owners.length };
      };
      fake.onCancel = (_opId, entry) => {
        cancelAttempts += 1;
        if (cancelAttempts < 3) {
          throw new Error('transient cancel error');
        }
        return { ...entry.state, phase: 'cancelled', terminalStatus: 'cancelled' };
      };
      const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
      const transport = createDkCloudOverlayTransport(retryCancelGate, makeDummyInner(), {
        config: makeCloudConfig(url),
        store,
        client,
        decodeWorking: decodeS30,
        vocab: CAPTURED_VOCAB,
        pollIntervalMs: 1,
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
        transport.push(dummyReq, {
          files: plan.files,
          plan,
          actor: 'admin',
          signal: controller.signal,
        }),
      );
      assert.equal(cancelAttempts, 3, 'live push must retry unconfirmed cancel until release');
      const liveRow = must(
        await one<{ status: string }>(
          store,
          'SELECT status FROM gate_cloud_operations WHERE phone = $1 ORDER BY created_at DESC LIMIT 1',
          [GATE_PHONE],
        ),
      );
      assert.equal(liveRow.status, 'cancelled');
    });

    // Recovery: failed /cancel before fence expiry keeps the DB row active (preflight).
    const recOpId = crypto.randomUUID();
    const recFuture = new Date(Date.now() + 120_000);
    await createPreflightOperation(store, {
      operationId: recOpId,
      phone: GATE_PHONE,
      accountLockKey: ACCOUNT_KEY,
      entrySystemId: ENTRY_ID,
      accountFenceUntil: recFuture,
      actor: 'admin',
      jobOrigin: 'manual',
    });
    await withFakeSidecar(makeBulkPortal(1, true), async (url, fake) => {
      let cancelCalls = 0;
      fake.onCancel = (_opId, entry) => {
        cancelCalls += 1;
        if (cancelCalls === 1) throw new Error('sidecar cancel temporarily unavailable');
        return { ...entry.state, phase: 'cancelled', terminalStatus: 'cancelled' };
      };
      fake.ops.set(recOpId, {
        state: makeSidecarOperationState({
          operationId: recOpId,
          phase: 'preflight_ready',
          progress: { completed: 1, total: 1 },
        }),
        preflight: makeBulkPortal(1, true),
        cardNotes: {
          phase: 'preflight_ready',
          owners: [{ tab: 'resident', directoryCode: '001' }],
          ownerTimeoutMs: 30_000,
          pollCount: 0,
        },
      });
      const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
      const firstPass = await recoverCloudOperation({
        store,
        operation: must(await getCloudOperation(store, recOpId)),
        client,
        retireTrackerZeroSent: (tx, id) => retireTrackerZeroSent(tx, GATE_PHONE, id),
        verifyWithSoapPull: async () => {},
      });
      assert.equal(cancelCalls, 1);
      assert.equal(
        firstPass?.status,
        'preflight',
        'failed /cancel before fence must leave row active',
      );
      const secondPass = await recoverCloudOperation({
        store,
        operation: must(await getCloudOperation(store, recOpId)),
        client,
        retireTrackerZeroSent: (tx, id) => retireTrackerZeroSent(tx, GATE_PHONE, id),
        verifyWithSoapPull: async () => {},
      });
      assert.equal(cancelCalls, 2);
      assert.equal(secondPass?.status, 'cancelled');
    });
  }),
);

test(
  'AA-1: 600 steps and 3,000 owners finish with renewing leaseUntil, stalled job stops after one limit, and restart extends fence first',
  withStore(async (store) => {
    const t0 = 1_800_000_000_000;
    const makeBulkBuffers = (count: number, addCards: boolean) => {
      const bufs = makeSynthBuffers();
      bufs.names[0x40] = 4;
      bufs.cards.fill(0xff);
      bufs.names.fill(0xff, 0xf80);
      bufs.phone.fill(0xff);
      for (let i = 0; i < count; i++) {
        writeResidentEntry(bufs, i, {
          code: String(i + 1).padStart(4, '0'),
          name: `R${i + 1}`,
          phone: '555-0100',
          sec: 1,
          elev: 1,
          cards: addCards ? [1000 + i] : [],
        });
      }
      return bufs;
    };
    const makeBulkPortal = (
      count: number,
      withCards: boolean,
      noteFor = (i: number) => `Note ${i}`,
    ): PortalContent => {
      const base = makeSynthPortal();
      return makeSynthPortal({
        overrides: {
          systemInfo: { ...base.systemInfo, digitsInDirCode: '4' },
          vendors: [],
          residents: Array.from({ length: count }, (_, i) =>
            makePortalResident({
              id: `res-${i + 1}`,
              directoryCode: String(i + 1).padStart(4, '0'),
              name: `R${i + 1}`,
              phone: '555-0100',
              securityLevel: '01',
              elevatorRefno: '1',
              cards: withCards
                ? [{ device: String(1000 + i).padStart(5, '0'), notes: noteFor(i) }]
                : [],
            }),
          ),
        },
      });
    };

    // 1. 600 steps finish on fake clock far past one applyStepTimeoutMs via renewing leaseUntil.
    {
      const count = 600;
      const baseFiles = buffersToFiles(makeBulkBuffers(count, false));
      const workFiles = buffersToFiles(makeBulkBuffers(count, true));
      await run(store, 'DELETE FROM gate_cloud_operations WHERE phone = $1', [GATE_PHONE]);
      await run(store, 'DELETE FROM managed_gates WHERE phone = $1', [GATE_PHONE]);
      const gate = await seedCloudGate(store, baseFiles);
      await setPrefs(store, GATE_PHONE, {
        tracker: { enabled: false, tracker1: false, tracker2: false },
      });
      await saveCacheFiles(store, GATE_PHONE, workFiles, 255);
      let fakeNow = t0;
      const stepTimeoutMs = 10_000;
      await withFakeSidecar(makeBulkPortal(count, false), async (url, fake) => {
        fake.stripProjectionCardNotes = true;
        fake.appliedProjection = makeBulkPortal(count, true, () => '');
        fake.keepApplyingForGets = 4;
        let applyGets = 0;
        let lastLease = t0;
        fake.onGet = (opId) => {
          const entry = fake.ops.get(opId);
          if (!entry || entry.state.phase !== 'applying') return undefined;
          applyGets += 1;
          if (applyGets < 4) {
            // Advance 12 s per step-batch (total 36 s > 3x stepTimeoutMs) so API renews grantUntil.
            fakeNow += 12_000;
            lastLease = fakeNow;
            return {
              ...entry.state,
              progress: { completed: applyGets * 200, total: count },
            };
          }
          fakeNow += 12_000;
          return {
            ...entry.state,
            phase: 'applied',
            progress: { completed: count, total: count },
          };
        };
        const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
        const transport = createDkCloudOverlayTransport(gate, makeDummyInner(), {
          config: makeCloudConfig(url, { applyStepTimeoutMs: stepTimeoutMs }),
          store,
          client,
          decodeWorking: decodeS30,
          vocab: CAPTURED_VOCAB,
          pollIntervalMs: 1,
          now: () => fakeNow,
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
        assert.equal(fake.lastReceivedSteps.length, count);
        assert.ok(fakeNow - t0 > stepTimeoutMs * 3, '600 steps must run past 3x stepTimeoutMs');
        const op = must(await getCloudOperation(store, must(pushed.operationId)));
        assert.ok(
          fake.leaseCount >= 1,
          'API must renew lease when remaining grant drops below 2x stepTimeoutMs',
        );
        assert.ok(
          op.accountFenceUntil.getTime() >= fake.lastGrantUntil,
          'DB fence must never be earlier than any grantUntil given to the sidecar',
        );
        assert.ok(lastLease > t0, 'fake clock advanced across apply polls');
      });
    }

    // 2. 3,000 owners card-notes read finishes past cardNotesOwnerTimeoutMs via renewing leaseUntil.
    {
      const count = 3_000;
      const baseFiles = buffersToFiles(makeBulkBuffers(count, true));
      const workFiles = buffersToFiles(makeBulkBuffers(count, false));
      await run(store, 'DELETE FROM gate_cloud_operations WHERE phone = $1', [GATE_PHONE]);
      await run(store, 'DELETE FROM managed_gates WHERE phone = $1', [GATE_PHONE]);
      const gate = await seedCloudGate(store, baseFiles);
      await setPrefs(store, GATE_PHONE, {
        tracker: { enabled: false, tracker1: false, tracker2: false },
      });
      await saveCacheFiles(store, GATE_PHONE, workFiles, 255);
      let fakeNow = t0;
      const ownerTimeoutMs = 10_000;
      await withFakeSidecar(makeBulkPortal(count, true), async (url, fake) => {
        fake.stripProjectionCardNotes = true;
        fake.appliedProjection = makeBulkPortal(count, false);
        let lastLease = t0;
        fake.onCardNotesPoll = (_opId, phase, pollIndex, owners) => {
          if (phase !== 'preflight_ready') return undefined;
          if (pollIndex <= 5) {
            fakeNow += 12_000;
            lastLease = fakeNow;
            return {
              status: 'running',
              completed: pollIndex * 500,
              total: owners.length,
            };
          }
          return undefined;
        };
        const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
        const transport = createDkCloudOverlayTransport(gate, makeDummyInner(), {
          config: makeCloudConfig(url, { cardNotesOwnerTimeoutMs: ownerTimeoutMs }),
          store,
          client,
          decodeWorking: decodeS30,
          vocab: CAPTURED_VOCAB,
          pollIntervalMs: 1,
          now: () => fakeNow,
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
        assert.ok(fakeNow - t0 >= 40_000, '3,000 owners must run past 4x ownerTimeoutMs');
        const op = must(await getCloudOperation(store, must(pushed.operationId)));
        assert.ok(
          fake.leaseCount >= 1,
          'API must renew card-notes lease when grant drops below 2x ownerTimeoutMs',
        );
        assert.ok(
          op.accountFenceUntil.getTime() >= fake.lastGrantUntil,
          'DB fence must never be earlier than any card-notes grantUntil',
        );
        assert.ok(lastLease > t0, 'fake clock advanced across card-notes polls');
      });
    }

    // 3. Stalled card-notes job past stored grant stops immediately without renewing.
    {
      const baseFiles = buffersToFiles(makeBulkBuffers(5, true));
      const workFiles = buffersToFiles(makeBulkBuffers(5, false));
      await run(store, 'DELETE FROM gate_cloud_operations WHERE phone = $1', [GATE_PHONE]);
      await run(store, 'DELETE FROM managed_gates WHERE phone = $1', [GATE_PHONE]);
      const gate = await seedCloudGate(store, baseFiles);
      await setPrefs(store, GATE_PHONE, {
        tracker: { enabled: false, tracker1: false, tracker2: false },
      });
      await saveCacheFiles(store, GATE_PHONE, workFiles, 255);
      let fakeNow = t0;
      const ownerTimeoutMs = 10_000;
      await withFakeSidecar(makeBulkPortal(5, true), async (url, fake) => {
        fake.stripProjectionCardNotes = true;
        fake.onCardNotesPoll = (_opId, _phase, pollIndex, owners) => {
          // Jump past the initial grant (2x largest + margin = 30 s) on poll 2.
          if (pollIndex === 2) {
            fakeNow = t0 + ownerTimeoutMs * 2 + DEFAULT_CLOUD_LEASE_FENCE_MARGIN_MS + 1;
          }
          return { status: 'running', completed: 0, total: owners.length };
        };
        const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
        const transport = createDkCloudOverlayTransport(gate, makeDummyInner(), {
          config: makeCloudConfig(url, {
            gridReadTimeoutMs: 10_000,
            cardNotesOwnerTimeoutMs: ownerTimeoutMs,
          }),
          store,
          client,
          decodeWorking: decodeS30,
          vocab: CAPTURED_VOCAB,
          pollIntervalMs: 1,
          now: () => fakeNow,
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
          (err: unknown) => err instanceof DkCloudOperationError,
        );
        assert.equal(fake.leaseCount, 0, 'expired grant must never be renewed');
        assert.ok(fake.cancelCount >= 1, 'stalled card-notes must cancel sidecar');
        const op = must(
          await one<{ status: string }>(
            store,
            'SELECT status FROM gate_cloud_operations WHERE phone = $1 ORDER BY created_at DESC LIMIT 1',
            [GATE_PHONE],
          ),
        );
        assert.equal(op.status, 'cancelled');
      });
    }

    // 4. Restart recovery never extends the DB fence past what API granted (never follows sidecar time).
    {
      await run(store, 'DELETE FROM gate_cloud_operations WHERE phone = $1', [GATE_PHONE]);
      await run(store, 'DELETE FROM managed_gates WHERE phone = $1', [GATE_PHONE]);
      const baseFiles = buffersToFiles(makeBulkBuffers(1, true));
      await seedCloudGate(store, baseFiles);
      const opId = crypto.randomUUID();
      const storedFence = t0 + 10_000;
      await createPreflightOperation(store, {
        operationId: opId,
        phone: GATE_PHONE,
        accountLockKey: ACCOUNT_KEY,
        entrySystemId: ENTRY_ID,
        accountFenceUntil: new Date(storedFence),
        actor: 'admin',
        jobOrigin: 'manual',
      });
      await beginApplying(store, {
        operationId: opId,
        transferMode: 'delta',
        accountFenceUntil: new Date(storedFence),
        preparedAt: new Date(t0),
        actor: 'admin',
        jobOrigin: 'manual',
        baseMode: 255,
        workingMode: 255,
        nonBinaryIntent: null,
        stepPlan: [],
        baseFiles,
        workingFiles: baseFiles,
        snapshot: { reason: 'pre_apply', projection: makeBulkPortal(1, true) },
      });
      await withFakeSidecar(makeBulkPortal(1, true), async (url, fake) => {
        fake.ops.set(opId, {
          state: makeSidecarOperationState({
            operationId: opId,
            phase: 'applying',
            progress: { completed: 1, total: 2 },
          }),
          preflight: makeBulkPortal(1, true),
        });
        const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
        const recovered = await recoverCloudOperation({
          store,
          operation: must(await getCloudOperation(store, opId)),
          client,
          now: () => t0 + 5_000,
          retireTrackerZeroSent: (tx, id) => retireTrackerZeroSent(tx, GATE_PHONE, id),
          verifyWithSoapPull: async () => {},
        });
        assert.equal(recovered?.status, 'applying');
        assert.equal(
          recovered?.accountFenceUntil.getTime(),
          storedFence,
          'recovery must keep the DB-granted fence unchanged',
        );
      });
    }
  }),
);

test(
  'AA-2: every refusal and error exit with unreachable /cancel blocks a second send until the DB fence passes',
  withStore(async (store) => {
    const t0 = 1_800_000_000_000;
    const baseFiles = buffersToFiles(makeSynthBuffers());
    const workBufs = makeSynthBuffers();
    workBufs.cards.fill(0xff);
    writeResidentEntry(workBufs, 0, {
      code: '101',
      name: 'ALICE',
      phone: '555-0100',
      sec: 1,
      elev: 1,
      cards: [505],
    });
    const workFiles = buffersToFiles(workBufs);
    const portalBase = makeSynthPortal();
    const cases: Array<{
      name: string;
      setup: (fake: FakeSidecarState, controller: AbortController, advance: () => void) => void;
    }> = [
      {
        name: 'preflight activeSendSlots',
        setup: (fake) => {
          fake.activeSendSlots = ['1'];
        },
      },
      {
        name: 'preflight conflictCheck',
        setup: (fake) => {
          fake.preflightProjection = makeSynthPortal({
            overrides: {
              systemInfo: { ...portalBase.systemInfo, talkTime: '2:00' },
            },
          });
        },
      },
      {
        name: 'preflight card-notes abort',
        setup: (fake, controller) => {
          fake.stripProjectionCardNotes = true;
          fake.onCardNotesPoll = (_opId, phase, pollIndex, owners) => {
            if (phase === 'preflight_ready' && pollIndex === 1) controller.abort();
            return { status: 'running', completed: 0, total: owners.length };
          };
        },
      },
      {
        name: 'post-apply getProjection failure',
        setup: (fake) => {
          fake.failAppliedProjection = true;
          fake.appliedProjection = makeSynthPortal();
        },
      },
      {
        name: 'post-apply card-notes abort',
        setup: (fake, controller) => {
          fake.stripProjectionCardNotes = true;
          fake.appliedProjection = makeSynthPortal({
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
                  cards: [{ device: '00505', notes: '' }],
                }),
              ],
            },
          });
          fake.onCardNotesPoll = (_opId, phase, pollIndex, owners) => {
            if (phase !== 'applied') return undefined;
            if (pollIndex === 1) controller.abort();
            return { status: 'running', completed: 0, total: owners.length };
          };
        },
      },
      {
        name: 'post-apply verifyPostApplyIntent mismatch',
        setup: (fake) => {
          fake.appliedProjection = makeSynthPortal({
            overrides: {
              systemInfo: { ...portalBase.systemInfo, talkTime: '2:00' },
            },
          });
        },
      },
    ];

    for (const tc of cases) {
      await run(store, 'DELETE FROM gate_cloud_operations WHERE phone = $1', [GATE_PHONE]);
      await run(store, 'DELETE FROM managed_gates WHERE phone = $1', [GATE_PHONE]);
      const gate = await seedCloudGate(store, baseFiles);
      await setPrefs(store, GATE_PHONE, {
        tracker: { enabled: false, tracker1: false, tracker2: false },
      });
      await saveCacheFiles(store, GATE_PHONE, workFiles, 255);
      let fakeNow = t0;
      const controller = new AbortController();
      const firstCancel = Promise.withResolvers<void>();
      await withFakeSidecar(portalBase, async (url, fake) => {
        tc.setup(fake, controller, () => {
          fakeNow = t0 + 60_000;
        });
        fake.onCancel = () => {
          firstCancel.resolve();
          throw new Error('sidecar cancel unreachable');
        };
        const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
        const transport = createDkCloudOverlayTransport(gate, makeDummyInner(), {
          config: makeCloudConfig(url, {
            gridReadTimeoutMs: 10_000,
            applyStepTimeoutMs: 10_000,
            cardNotesOwnerTimeoutMs: 10_000,
          }),
          store,
          client,
          decodeWorking: decodeS30,
          vocab: CAPTURED_VOCAB,
          pollIntervalMs: 5,
          now: () => fakeNow,
        });
        const plan = await transport.planSend({
          store,
          phone: GATE_PHONE,
          caps: CLOUD_CAPS,
          prefs: { tracker: { enabled: false, tracker1: false, tracker2: false } },
          prepareSend,
          decodeWorking: decodeS30,
        });
        const pushPromise = transport.push(dummyReq, {
          files: plan.files,
          plan,
          actor: 'admin',
          signal: controller.signal,
        });
        await firstCancel.promise;
        // While DB fence has NOT passed, a second send on the same account MUST be refused.
        await assert.rejects(
          () =>
            createPreflightOperation(store, {
              operationId: crypto.randomUUID(),
              phone: GATE_PHONE,
              accountLockKey: ACCOUNT_KEY,
              entrySystemId: ENTRY_ID,
              accountFenceUntil: new Date(t0 + 120_000),
              actor: 'admin',
              jobOrigin: 'manual',
            }),
          CloudOperationConflictError,
          `${tc.name}: second send must be blocked while cancel is unreachable before fence`,
        );
        // Advance past the DB fence (including margin) -> exit settles and releases the account.
        fakeNow = t0 + 60_000;
        await assert.rejects(() => pushPromise, DkCloudOperationError);
        const second = await createPreflightOperation(store, {
          operationId: crypto.randomUUID(),
          phone: GATE_PHONE,
          accountLockKey: ACCOUNT_KEY,
          entrySystemId: ENTRY_ID,
          accountFenceUntil: new Date(fakeNow + 10_000),
          actor: 'admin',
          jobOrigin: 'manual',
        });
        assert.equal(second.status, 'preflight');
      });
    }
  }),
);

test(
  'AA-7: reverted first Tracker save resolves beforeChain Tracker target and restores it on retry',
  withStore(async (store) => {
    const baseFiles = buffersToFiles(makeSynthBuffers());
    const workBufs = makeSynthBuffers({ talkTime: '90' });
    const workFiles = buffersToFiles(workBufs);
    const gate = await seedCloudGate(store, baseFiles);
    // No saved Tracker preference (operator reverted their first Tracker save).
    await saveCacheFiles(store, GATE_PHONE, workFiles, 255);

    const portalOff = makeSynthPortal({
      overrides: {
        systemInfo: { ...makeSynthPortal().systemInfo, trackerEnabled: false },
        relaysConfig: {
          ...makeSynthPortal().relaysConfig,
          tracker1Available: false,
          tracker1Enabled: false,
          tracker2Available: false,
          tracker2Enabled: false,
        },
      },
    });
    const portalOn = makeSynthPortal({
      overrides: {
        systemInfo: { ...makeSynthPortal().systemInfo, trackerEnabled: true },
        relaysConfig: {
          ...makeSynthPortal().relaysConfig,
          tracker1Available: true,
          tracker1Enabled: false,
          tracker2Available: true,
          tracker2Enabled: true,
        },
      },
    });

    // Seed unfinished partial_apply W1 whose pre-apply snapshot had Tracker OFF, while live portal now has Tracker ON.
    const w1 = crypto.randomUUID();
    await createPreflightOperation(store, {
      operationId: w1,
      phone: GATE_PHONE,
      accountLockKey: ACCOUNT_KEY,
      entrySystemId: ENTRY_ID,
      accountFenceUntil: new Date(Date.now() - 1_000),
      actor: 'admin',
      jobOrigin: 'manual',
    });
    await beginApplying(store, {
      operationId: w1,
      transferMode: 'delta',
      accountFenceUntil: new Date(Date.now() - 1_000),
      preparedAt: new Date(),
      actor: 'admin',
      jobOrigin: 'manual',
      baseMode: 255,
      workingMode: 255,
      nonBinaryIntent: { enabled: true, tracker1: false, tracker2: true },
      beforeChainTracker: { enabled: false, tracker1: false, tracker2: false },
      stepPlan: [
        {
          stepId: 's-sys',
          kind: 'update_system_info',
          data: { trackerEnabled: true },
          expectedBefore: portalOff.systemInfo,
        },
        {
          stepId: 's-rel',
          kind: 'update_relays',
          relays: [],
          options: { tracker2Enabled: true },
          expectedBefore: {
            relays: portalOff.relaysConfig.relays.map(({ holdOpen: _h, ...r }) => r),
            tracker1Available: true,
            tracker1Enabled: false,
            tracker2Available: true,
            tracker2Enabled: false,
          },
        },
      ],
      baseFiles,
      workingFiles: workFiles,
      snapshot: { reason: 'pre_apply', projection: portalOff },
    });
    await recordAppliedSteps(store, w1, [
      {
        stepId: 's-sys',
        kind: 'update_system_info',
        status: 'applied',
        at: new Date().toISOString(),
      },
      {
        stepId: 's-rel',
        kind: 'update_relays',
        status: 'applied',
        at: new Date().toISOString(),
      },
    ]);
    await settleFromEvidence(store, {
      operationId: w1,
      expectedStatus: 'applying',
      evidence: {
        kind: 'authoritative',
        phase: 'failed',
        appliedSteps: [
          {
            stepId: 's-sys',
            kind: 'update_system_info',
            status: 'applied',
            at: new Date().toISOString(),
          },
          {
            stepId: 's-rel',
            kind: 'update_relays',
            status: 'applied',
            at: new Date().toISOString(),
          },
        ],
        errorCode: 'CLOUD_PARTIAL_APPLY',
      },
    });

    await withFakeSidecar(portalOn, async (url, fake) => {
      fake.appliedProjection = {
        ...portalOff,
        systemInfo: { ...portalOff.systemInfo, talkTime: '1:30' },
        residents: portalOn.residents,
      };
      const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
      const transport = createDkCloudOverlayTransport(gate, makeDummyInner(), {
        config: makeCloudConfig(url),
        store,
        client,
        decodeWorking: decodeS30,
        vocab: CAPTURED_VOCAB,
        pollIntervalMs: 1,
      });
      const plan = await transport.planSend({
        store,
        phone: GATE_PHONE,
        caps: CLOUD_CAPS,
        prefs: {},
        prepareSend,
        decodeWorking: decodeS30,
      });
      assert.equal(plan.cloud?.nonBinaryPending, true);
      assert.deepEqual(plan.cloud?.repairTrackerTarget, {
        enabled: false,
        tracker1: false,
        tracker2: false,
      });
      assert.deepEqual(appendTrackerPreviewRow([], plan.cloud), [
        {
          key: 'tracker',
          label: 'Tracker expansion switches',
          change: 'changed',
          fields: [{ field: 'Tracker', from: 'Not checked yet', to: 'Off' }],
        },
      ]);
      const pushed = await transport.push(dummyReq, { files: plan.files, plan, actor: 'admin' });
      assert.equal(pushed.status, 'Complete');
      assert.ok(
        fake.lastReceivedSteps.some((s) => s.kind === 'update_system_info'),
        'retry must restore Tracker off from beforeChain snapshot',
      );
      // BB-3: repair from beforeChain MUST store that target as nonBinaryIntent (not null).
      const repairedOp = must(await getCloudOperation(store, must(pushed.operationId)));
      assert.deepEqual(repairedOp.nonBinaryIntent, {
        enabled: false,
        tracker1: false,
        tracker2: false,
      });
      assert.deepEqual(repairedOp.beforeChainTracker, {
        enabled: false,
        tracker1: false,
        tracker2: false,
      });
    });
  }),
);

test(
  'BB-1/BB-8: lost lease reply keeps fence; DB error cancels sidecar leaving row active; lost confirmOwner cancels and settles',
  withStore(async (store) => {
    const t0 = 1_800_000_000_000;
    const baseFiles = buffersToFiles(makeSynthBuffers());
    const workBufs = makeSynthBuffers({ talkTime: '90' });
    const workFiles = buffersToFiles(workBufs);

    // 1. Lost reply on POST /lease: DB fence already covers the granted time and send finishes.
    {
      const gate = await seedCloudGate(store, baseFiles);
      await setPrefs(store, GATE_PHONE, {
        tracker: { enabled: false, tracker1: false, tracker2: false },
      });
      await saveCacheFiles(store, GATE_PHONE, workFiles, 255);
      let fakeNow = t0;
      const stepTimeoutMs = 10_000;
      await withFakeSidecar(makeSynthPortal(), async (url, fake) => {
        fake.appliedProjection = makeSynthPortal({
          overrides: { systemInfo: { ...makeSynthPortal().systemInfo, talkTime: '1:30' } },
        });
        fake.keepApplyingForGets = 3;
        let applyGets = 0;
        fake.onLease = () => 'drop';
        fake.onGet = (opId) => {
          const entry = fake.ops.get(opId);
          if (!entry || entry.state.phase !== 'applying') return undefined;
          applyGets += 1;
          fakeNow += 15_000;
          return applyGets >= 3
            ? { ...entry.state, phase: 'applied' }
            : { ...entry.state, progress: { completed: 1, total: 2 } };
        };
        const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
        const transport = createDkCloudOverlayTransport(gate, makeDummyInner(), {
          config: makeCloudConfig(url, { applyStepTimeoutMs: stepTimeoutMs }),
          store,
          client,
          decodeWorking: decodeS30,
          vocab: CAPTURED_VOCAB,
          pollIntervalMs: 1,
          now: () => fakeNow,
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
        assert.ok(fake.leaseCount >= 1);
        const op = must(await getCloudOperation(store, must(pushed.operationId)));
        assert.ok(op.accountFenceUntil.getTime() >= fake.lastGrantUntil);
      });
    }

    // 2. Lost confirmOwner claim before beginApplying: BB-8 finally cancels sidecar and settles preflight.
    {
      await run(store, 'DELETE FROM gate_cloud_operations WHERE phone = $1', [GATE_PHONE]);
      await run(store, 'DELETE FROM managed_gates WHERE phone = $1', [GATE_PHONE]);
      const gate = await seedCloudGate(store, baseFiles);
      await setPrefs(store, GATE_PHONE, {
        tracker: { enabled: false, tracker1: false, tracker2: false },
      });
      await saveCacheFiles(store, GATE_PHONE, workFiles, 255);
      await withFakeSidecar(makeSynthPortal(), async (url, fake) => {
        const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
        const transport = createDkCloudOverlayTransport(gate, makeDummyInner(), {
          config: makeCloudConfig(url),
          store,
          client,
          decodeWorking: decodeS30,
          vocab: CAPTURED_VOCAB,
          pollIntervalMs: 1,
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
          () =>
            transport.push(dummyReq, {
              files: plan.files,
              plan,
              actor: 'admin',
              confirmOwner: async () => {
                throw new Error('job ownership lost');
              },
            }),
          /job ownership lost/,
        );
        assert.equal(fake.cancelCount, 1, 'finally must cancel sidecar on lost claim');
        const op = must(
          await one<{ status: string }>(
            store,
            'SELECT status FROM gate_cloud_operations WHERE phone = $1 ORDER BY created_at DESC LIMIT 1',
            [GATE_PHONE],
          ),
        );
        assert.equal(op.status, 'cancelled', 'finally must settle preflight on lost claim');
      });
    }

    // 3. Lost confirmOwner claim before transmit_pending: BB-8 finally cancels sidecar and settles applying.
    {
      await run(store, 'DELETE FROM gate_cloud_operations WHERE phone = $1', [GATE_PHONE]);
      await run(store, 'DELETE FROM managed_gates WHERE phone = $1', [GATE_PHONE]);
      const gate = await seedCloudGate(store, baseFiles);
      await setPrefs(store, GATE_PHONE, {
        tracker: { enabled: false, tracker1: false, tracker2: false },
      });
      await saveCacheFiles(store, GATE_PHONE, workFiles, 255);
      await withFakeSidecar(makeSynthPortal(), async (url, fake) => {
        fake.appliedProjection = makeSynthPortal({
          overrides: { systemInfo: { ...makeSynthPortal().systemInfo, talkTime: '1:30' } },
        });
        const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
        const transport = createDkCloudOverlayTransport(gate, makeDummyInner(), {
          config: makeCloudConfig(url),
          store,
          client,
          decodeWorking: decodeS30,
          vocab: CAPTURED_VOCAB,
          pollIntervalMs: 1,
        });
        const plan = await transport.planSend({
          store,
          phone: GATE_PHONE,
          caps: CLOUD_CAPS,
          prefs: { tracker: { enabled: false, tracker1: false, tracker2: false } },
          prepareSend,
          decodeWorking: decodeS30,
        });
        let confirms = 0;
        await assert.rejects(
          () =>
            transport.push(dummyReq, {
              files: plan.files,
              plan,
              actor: 'admin',
              confirmOwner: async () => {
                confirms += 1;
                if (confirms === 2) throw new Error('job ownership lost before transmit');
              },
            }),
          /job ownership lost before transmit/,
        );
        assert.equal(
          fake.cancelCount,
          1,
          'finally must cancel sidecar on second confirmOwner failure',
        );
        const op = must(
          await one<{ status: string }>(
            store,
            'SELECT status FROM gate_cloud_operations WHERE phone = $1 ORDER BY created_at DESC LIMIT 1',
            [GATE_PHONE],
          ),
        );
        assert.equal(op.status, 'partial_apply');
      });
    }

    // 4. DB error during recordAppliedSteps: BB-8 finally cancels sidecar immediately, leaves DB row active.
    {
      await run(store, 'DELETE FROM gate_cloud_operations WHERE phone = $1', [GATE_PHONE]);
      await run(store, 'DELETE FROM managed_gates WHERE phone = $1', [GATE_PHONE]);
      const gate = await seedCloudGate(store, baseFiles);
      await setPrefs(store, GATE_PHONE, {
        tracker: { enabled: false, tracker1: false, tracker2: false },
      });
      await saveCacheFiles(store, GATE_PHONE, workFiles, 255);
      const flakyStore: Store = {
        ...store,
        db: {
          ...store.db,
          query: (sql, params) => {
            if (typeof sql === 'string' && sql.includes('SET applied_steps = $2')) {
              return Promise.reject(
                Object.assign(new Error('simulated DB disconnect'), { code: '08006' }),
              );
            }
            return store.db.query(sql, params);
          },
        },
      };
      await withFakeSidecar(makeSynthPortal(), async (url, fake) => {
        fake.appliedProjection = makeSynthPortal({
          overrides: { systemInfo: { ...makeSynthPortal().systemInfo, talkTime: '1:30' } },
        });
        const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
        const transport = createDkCloudOverlayTransport(gate, makeDummyInner(), {
          config: makeCloudConfig(url),
          store: flakyStore,
          client,
          decodeWorking: decodeS30,
          vocab: CAPTURED_VOCAB,
          pollIntervalMs: 1,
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
          /simulated DB disconnect/,
        );
        assert.equal(fake.cancelCount, 1, 'DB error must still cancel sidecar immediately');
        const op = must(
          await one<{ status: string }>(
            store,
            'SELECT status FROM gate_cloud_operations WHERE phone = $1 ORDER BY created_at DESC LIMIT 1',
            [GATE_PHONE],
          ),
        );
        assert.equal(op.status, 'applying', 'DB error must leave DB row active for recovery');
      });
    }

    // 5. Failed DB commit on lease renewal: throws immediately and sends ZERO POST /lease requests (BB-1).
    {
      await run(store, 'DELETE FROM gate_cloud_operations WHERE phone = $1', [GATE_PHONE]);
      await run(store, 'DELETE FROM managed_gates WHERE phone = $1', [GATE_PHONE]);
      const gate = await seedCloudGate(store, baseFiles);
      await setPrefs(store, GATE_PHONE, {
        tracker: { enabled: false, tracker1: false, tracker2: false },
      });
      await saveCacheFiles(store, GATE_PHONE, workFiles, 255);
      let fakeNow = t0;
      const stepTimeoutMs = 10_000;
      const flakyRenewStore: Store = {
        ...store,
        db: {
          ...store.db,
          query: (sql, params) => {
            if (typeof sql === 'string' && sql.includes('SET account_fence_until = GREATEST')) {
              return Promise.reject(
                Object.assign(new Error('renewal commit failed'), { code: '08006' }),
              );
            }
            return store.db.query(sql, params);
          },
        },
      };
      await withFakeSidecar(makeSynthPortal(), async (url, fake) => {
        fake.keepApplyingForGets = 4;
        fake.onGet = (opId) => {
          const entry = fake.ops.get(opId);
          if (!entry || entry.state.phase !== 'applying') return undefined;
          // Jump past the 2x renewal threshold so renewApplyIfLow attempts DB commit first.
          fakeNow += 15_000;
          return { ...entry.state, progress: { completed: 1, total: 2 } };
        };
        const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
        const transport = createDkCloudOverlayTransport(gate, makeDummyInner(), {
          config: makeCloudConfig(url, { applyStepTimeoutMs: stepTimeoutMs }),
          store: flakyRenewStore,
          client,
          decodeWorking: decodeS30,
          vocab: CAPTURED_VOCAB,
          pollIntervalMs: 1,
          now: () => fakeNow,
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
          /renewal commit failed/,
        );
        assert.equal(fake.leaseCount, 0, 'failed DB commit must send zero POST /lease requests');
        assert.equal(fake.cancelCount, 1, 'failed DB commit must still cancel sidecar');
      });
    }

    // 6. Failed DB fence write in post-apply readCardNotesAsync (even without PG error code):
    //    preserves the DB error, cancels the sidecar, and leaves the row active in applying (BB-8).
    {
      await run(store, 'DELETE FROM gate_cloud_operations WHERE phone = $1', [GATE_PHONE]);
      await run(store, 'DELETE FROM managed_gates WHERE phone = $1', [GATE_PHONE]);
      const gate = await seedCloudGate(store, baseFiles);
      await setPrefs(store, GATE_PHONE, {
        tracker: { enabled: false, tracker1: false, tracker2: false },
      });
      await saveCacheFiles(store, GATE_PHONE, workFiles, 255);
      const flakyPostNotesStore: Store = {
        ...store,
        db: {
          ...store.db,
          query: (sql, params) => {
            if (typeof sql === 'string' && sql.includes('SET account_fence_until = GREATEST')) {
              return Promise.reject(new Error('post-apply card-notes fence write failed'));
            }
            return store.db.query(sql, params);
          },
        },
      };
      await withFakeSidecar(makeSynthPortal(), async (url, fake) => {
        fake.appliedProjection = makeSynthPortal({
          overrides: { systemInfo: { ...makeSynthPortal().systemInfo, talkTime: '1:30' } },
        });
        const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
        const transport = createDkCloudOverlayTransport(gate, makeDummyInner(), {
          config: makeCloudConfig(url),
          store: flakyPostNotesStore,
          client,
          decodeWorking: decodeS30,
          vocab: CAPTURED_VOCAB,
          pollIntervalMs: 1,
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
          /post-apply card-notes fence write failed/,
        );
        assert.equal(fake.cardNotesCount, 0, 'failed fence write must send zero POST /card-notes');
        assert.equal(fake.cancelCount, 1, 'failed fence write must still cancel sidecar');
        const op = must(
          await one<{ status: string }>(
            store,
            'SELECT status FROM gate_cloud_operations WHERE phone = $1 ORDER BY created_at DESC LIMIT 1',
            [GATE_PHONE],
          ),
        );
        assert.equal(op.status, 'applying', 'DB error must leave applying row active for recovery');
      });
    }
  }),
);

test(
  'BB-1/BB-2: default timings complete 170s grid reads in every phase without deadlock, and handle each setting as largest',
  withStore(async (store) => {
    const t0 = 1_800_000_000_000;
    const baseBufs = makeSynthBuffers();
    baseBufs.cards.fill(0xff);
    writeResidentEntry(baseBufs, 0, {
      code: '101',
      name: 'ALICE',
      phone: '5550100',
      sec: 1,
      elev: 1,
      cards: [505],
    });
    const workBufs = makeSynthBuffers();
    workBufs.cards.fill(0xff);
    writeResidentEntry(workBufs, 0, {
      code: '102',
      name: 'BOB',
      phone: '5550200',
      sec: 1,
      elev: 1,
      cards: [505],
    });
    const baseFiles = buffersToFiles(baseBufs);
    const workFiles = buffersToFiles(workBufs);
    const portalBefore = makeSynthPortal({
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
            cards: [{ device: '00505', notes: 'gate-note' }],
          }),
        ],
      },
    });
    const portalAfter = makeSynthPortal({
      overrides: {
        residents: [
          makePortalResident({
            id: 'res-102',
            directoryCode: '102',
            name: 'BOB',
            areaCode: '',
            phone: '555-0200',
            entryCode: '',
            securityLevel: '01',
            elevatorRefno: '1',
            notes: '',
            cards: [{ device: '00505', notes: 'gate-note' }],
          }),
        ],
      },
    });

    const settingCases = [
      {
        name: 'defaults (gridRead=180s largest)',
        gridReadTimeoutMs: DEFAULT_CLOUD_GRID_READ_TIMEOUT_MS,
        applyStepTimeoutMs: DEFAULT_CLOUD_APPLY_STEP_TIMEOUT_MS,
        cardNotesOwnerTimeoutMs: DEFAULT_CLOUD_CARD_NOTES_OWNER_TIMEOUT_MS,
        gridReadMs: 170_000,
        minLeases: 2,
      },
      {
        name: 'applyStep=240s largest',
        gridReadTimeoutMs: 180_000,
        applyStepTimeoutMs: 240_000,
        cardNotesOwnerTimeoutMs: 30_000,
        gridReadMs: 170_000,
        minLeases: 1,
      },
      {
        name: 'cardNotesOwner=300s largest',
        gridReadTimeoutMs: 180_000,
        applyStepTimeoutMs: 60_000,
        cardNotesOwnerTimeoutMs: 300_000,
        gridReadMs: 170_000,
        minLeases: 2,
      },
    ];

    for (const tc of settingCases) {
      await run(store, 'DELETE FROM gate_cloud_operations WHERE phone = $1', [GATE_PHONE]);
      await run(store, 'DELETE FROM managed_gates WHERE phone = $1', [GATE_PHONE]);
      const gate = await seedCloudGate(store, baseFiles);
      await setPrefs(store, GATE_PHONE, {
        tracker: { enabled: false, tracker1: false, tracker2: false },
      });
      await saveCacheFiles(store, GATE_PHONE, workFiles, 255);
      let fakeNow = t0;
      const largest = Math.max(
        tc.gridReadTimeoutMs,
        tc.applyStepTimeoutMs,
        tc.cardNotesOwnerTimeoutMs,
      );
      await withFakeSidecar(portalBefore, async (url, fake) => {
        fake.stripProjectionCardNotes = true;
        fake.appliedProjection = portalAfter;
        fake.keepApplyingForGets = 3;
        let preflightDone = false;
        let applyStage: 'grid' | 'step' | 'post_grid' | 'done' = 'grid';
        const cardNotesStage = new Map<string, 'grid' | 'owner' | 'done'>();
        let waitedForRenew = 0;
        let waitStreak = 0;
        // Real sidecar rule: start an item only if its limit fits before grantUntil;
        // otherwise wait for a renewal, and stop if the grant expires.
        const tryFit = (needMs: number): 'run' | 'wait' | 'expired' => {
          if (fakeNow >= fake.lastGrantUntil) return 'expired';
          if (fake.lastGrantUntil - fakeNow < needMs) {
            waitedForRenew += 1;
            waitStreak += 1;
            if (waitStreak > 5) return 'expired';
            return 'wait';
          }
          waitStreak = 0;
          return 'run';
        };
        fake.onGet = (opId) => {
          const entry = fake.ops.get(opId);
          if (!entry) return undefined;
          if (
            entry.state.phase === 'preflight' ||
            (entry.state.phase === 'preflight_ready' && !preflightDone)
          ) {
            const fit = tryFit(tc.gridReadTimeoutMs);
            if (fit === 'expired') {
              return {
                ...entry.state,
                phase: 'failed',
                error: { code: 'SIDECAR_TIMEOUT', message: 'Preflight grant expired.' },
              };
            }
            if (fit === 'wait') return { ...entry.state, phase: 'preflight' };
            preflightDone = true;
            fakeNow += tc.gridReadMs;
            return { ...entry.state, phase: 'preflight_ready' };
          }
          if (entry.state.phase === 'applying') {
            if (applyStage === 'grid') {
              const fit = tryFit(tc.gridReadTimeoutMs);
              if (fit === 'expired') {
                return {
                  ...entry.state,
                  phase: 'failed',
                  error: { code: 'SIDECAR_TIMEOUT', message: 'Apply grid grant expired.' },
                };
              }
              if (fit === 'wait') {
                return { ...entry.state, progress: { completed: 0, total: 2 } };
              }
              applyStage = 'step';
              fakeNow += tc.gridReadMs;
              return { ...entry.state, progress: { completed: 0, total: 2 } };
            }
            if (applyStage === 'step') {
              const fit = tryFit(tc.applyStepTimeoutMs);
              if (fit === 'expired') {
                return {
                  ...entry.state,
                  phase: 'failed',
                  error: { code: 'SIDECAR_TIMEOUT', message: 'Apply step grant expired.' },
                };
              }
              if (fit === 'wait') {
                return { ...entry.state, progress: { completed: 0, total: 2 } };
              }
              applyStage = 'post_grid';
              fakeNow += tc.applyStepTimeoutMs;
              return { ...entry.state, progress: { completed: 2, total: 2 } };
            }
            if (applyStage === 'post_grid') {
              const fit = tryFit(tc.gridReadTimeoutMs);
              if (fit === 'expired') {
                return {
                  ...entry.state,
                  phase: 'failed',
                  error: { code: 'SIDECAR_TIMEOUT', message: 'Post-apply grid grant expired.' },
                };
              }
              if (fit === 'wait') {
                return { ...entry.state, progress: { completed: 2, total: 2 } };
              }
              applyStage = 'done';
              fakeNow += tc.gridReadMs;
              return { ...entry.state, phase: 'applied', progress: { completed: 2, total: 2 } };
            }
          }
          return undefined;
        };
        fake.onCardNotesPoll = (_opId, phase, _pollIndex, owners) => {
          const stage = cardNotesStage.get(phase) ?? 'grid';
          if (stage === 'grid') {
            const fit = tryFit(tc.gridReadTimeoutMs);
            if (fit === 'expired') {
              return {
                status: 'failed',
                completed: 0,
                total: owners.length,
                error: { code: 'SIDECAR_TIMEOUT', message: 'Card-notes grid grant expired.' },
              };
            }
            if (fit === 'wait') return { status: 'running', completed: 0, total: owners.length };
            cardNotesStage.set(phase, 'owner');
            fakeNow += tc.gridReadMs;
            return { status: 'running', completed: 0, total: owners.length };
          }
          if (stage === 'owner') {
            const fit = tryFit(tc.cardNotesOwnerTimeoutMs);
            if (fit === 'expired') {
              return {
                status: 'failed',
                completed: 0,
                total: owners.length,
                error: { code: 'SIDECAR_TIMEOUT', message: 'Card-notes owner grant expired.' },
              };
            }
            if (fit === 'wait') return { status: 'running', completed: 0, total: owners.length };
            cardNotesStage.set(phase, 'done');
            fakeNow += tc.cardNotesOwnerTimeoutMs;
            return { status: 'running', completed: owners.length, total: owners.length };
          }
          return undefined;
        };

        const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
        const transport = createDkCloudOverlayTransport(gate, makeDummyInner(), {
          config: makeCloudConfig(url, {
            gridReadTimeoutMs: tc.gridReadTimeoutMs,
            applyStepTimeoutMs: tc.applyStepTimeoutMs,
            cardNotesOwnerTimeoutMs: tc.cardNotesOwnerTimeoutMs,
          }),
          store,
          client,
          decodeWorking: decodeS30,
          vocab: CAPTURED_VOCAB,
          pollIntervalMs: 1,
          now: () => fakeNow,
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
        assert.equal(pushed.status, 'Complete', tc.name);
        assert.equal(preflightDone, true, `${tc.name}: preflight 170s grid read must run`);
        assert.equal(
          cardNotesStage.get('preflight_ready'),
          'done',
          `${tc.name}: preflight card-notes 170s grid read must run`,
        );
        assert.equal(applyStage, 'done', `${tc.name}: apply + post-apply 170s grid reads must run`);
        assert.equal(
          cardNotesStage.get('applied'),
          'done',
          `${tc.name}: post-apply card-notes 170s grid read must run`,
        );
        assert.ok(
          fakeNow >=
            t0 + tc.gridReadMs * 5 + tc.applyStepTimeoutMs + tc.cardNotesOwnerTimeoutMs * 2,
          `${tc.name}: fake clock must cover all five 170s grid reads, apply step, and both owner reads`,
        );
        assert.equal(
          waitedForRenew,
          0,
          `${tc.name}: unified grant window must keep items fitting without stalls`,
        );
        assert.ok(
          fake.leaseCount >= tc.minLeases,
          `${tc.name}: expected >= ${tc.minLeases} lease renewals across 170s grid reads, got ${fake.leaseCount}`,
        );
        const op = must(await getCloudOperation(store, must(pushed.operationId)));
        assert.ok(
          op.accountFenceUntil.getTime() >= fake.lastGrantUntil,
          `${tc.name}: DB fence must always cover last grantUntil`,
        );
        assert.ok(
          fake.lastGrantUntil >= fakeNow || fake.lastGrantUntil - t0 >= largest * 2,
          `${tc.name}: initial grant must be >= 2 * largest`,
        );
      });
    }
  }),
);

test(
  'CC-2: single lease keeper retries failed /lease without extra DB write, settles 404 lost-state, and sends nothing on DB fence failure across preflight, card-notes, and applying',
  withStore(async (store) => {
    const t0 = 1_800_000_000_000;
    const baseBufs = makeSynthBuffers();
    baseBufs.cards.fill(0xff);
    writeResidentEntry(baseBufs, 0, {
      code: '101',
      name: 'ALICE',
      phone: '5550100',
      sec: 1,
      elev: 1,
      cards: [505],
    });
    const workBufs = makeSynthBuffers();
    workBufs.cards.fill(0xff);
    writeResidentEntry(workBufs, 0, {
      code: '102',
      name: 'BOB',
      phone: '5550200',
      sec: 1,
      elev: 1,
      cards: [505],
    });
    const baseFiles = buffersToFiles(baseBufs);
    const workFiles = buffersToFiles(workBufs);
    const portalBefore = makeSynthPortal({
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
            cards: [{ device: '00505', notes: 'gate-note' }],
          }),
        ],
      },
    });
    const portalAfter = makeSynthPortal({
      overrides: {
        residents: [
          makePortalResident({
            id: 'res-102',
            directoryCode: '102',
            name: 'BOB',
            areaCode: '',
            phone: '555-0200',
            entryCode: '',
            securityLevel: '01',
            elevatorRefno: '1',
            notes: '',
            cards: [{ device: '00505', notes: 'gate-note' }],
          }),
        ],
      },
    });

    const phases: ReadonlyArray<'preflight' | 'card-notes' | 'applying'> = [
      'preflight',
      'card-notes',
      'applying',
    ];

    const resetGate = async () => {
      await run(store, 'DELETE FROM gate_cloud_operations WHERE phone = $1', [GATE_PHONE]);
      await run(store, 'DELETE FROM managed_gates WHERE phone = $1', [GATE_PHONE]);
      const gate = await seedCloudGate(store, baseFiles);
      await setPrefs(store, GATE_PHONE, {
        tracker: { enabled: false, tracker1: false, tracker2: false },
      });
      await saveCacheFiles(store, GATE_PHONE, workFiles, 255);
      return gate;
    };

    const runOne = async (
      phase: 'preflight' | 'card-notes' | 'applying',
      mode: 'retry_503' | 'restart_404' | 'db_fail',
    ) => {
      const gate = await resetGate();
      let fakeNow = t0;
      const leaseGrants: number[] = [];
      let fenceWrites = 0;
      let sawFail = false;

      const origQuery = store.db.query.bind(store.db);
      store.db.query = (async (...args: Parameters<typeof store.db.query>) => {
        const first: unknown = args[0];
        const text =
          typeof first === 'string'
            ? first
            : typeof first === 'object' && first !== null && 'text' in first
              ? String(first.text)
              : '';
        if (text.includes('account_fence_until = GREATEST')) {
          fenceWrites += 1;
          const rawParams: unknown = args[1];
          const params = Array.isArray(rawParams) ? rawParams : [];
          const isTargetPhase =
            (phase === 'applying' && params.includes('applying')) ||
            (phase !== 'applying' && params.includes('preflight'));
          if (mode === 'db_fail' && isTargetPhase && sawFail) {
            throw Object.assign(new Error('injected fence commit failure'), { code: '57P01' });
          }
        }
        return origQuery(...args);
      }) as typeof store.db.query;

      try {
        await withFakeSidecar(portalBefore, async (url, fake) => {
          fake.stripProjectionCardNotes = true;
          fake.appliedProjection = portalAfter;
          fake.keepApplyingForGets = 3;
          let prePolls = 0;
          let applyPolls = 0;
          let leaseFailedOnce = false;
          let writesAtFirstLease = -1;
          let writesAtRetryLease = -1;

          const markReadyToRenew = () => {
            if (sawFail) return;
            sawFail = true;
            // With 10s/10s/10s config: grantDuration=30s, renewThreshold=20s; advancing 12s crosses threshold.
            fakeNow += 12_000;
          };

          fake.onGet = (opId) => {
            const entry = fake.ops.get(opId);
            if (!entry) return undefined;
            if (
              phase === 'preflight' &&
              (entry.state.phase === 'preflight' ||
                (entry.state.phase === 'preflight_ready' && prePolls < 3))
            ) {
              prePolls += 1;
              if (prePolls === 1) {
                markReadyToRenew();
                return makeSidecarOperationState({
                  operationId: opId,
                  phase: 'preflight',
                  progress: { completed: 0, total: 1 },
                  grantUntil: fake.lastGrantUntil,
                });
              }
              if (prePolls === 2) {
                // Advance the clock between failed /lease and retry (DD-5 / R10-3).
                if (mode === 'retry_503') fakeNow += 2_000;
                return makeSidecarOperationState({
                  operationId: opId,
                  phase: 'preflight',
                  progress: { completed: 1, total: 1 },
                  grantUntil: fake.lastGrantUntil,
                });
              }
              return makeSidecarOperationState({
                operationId: opId,
                phase: 'preflight_ready',
                progress: { completed: 1, total: 1 },
                grantUntil: fake.lastGrantUntil,
              });
            }
            if (phase === 'applying' && entry.state.phase === 'applying') {
              applyPolls += 1;
              if (applyPolls === 1) {
                markReadyToRenew();
                return withSidecarTerminalState(entry.state, {
                  progress: { completed: 1, total: 2 },
                  grantUntil: fake.lastGrantUntil,
                });
              }
              if (applyPolls === 2) {
                // Advance the clock between failed /lease and retry (DD-5 / R10-3).
                if (mode === 'retry_503') fakeNow += 2_000;
                return withSidecarTerminalState(entry.state, {
                  progress: { completed: 1, total: 2 },
                  grantUntil: fake.lastGrantUntil,
                });
              }
              return withSidecarTerminalState(entry.state, {
                phase: 'applied',
                progress: { completed: 2, total: 2 },
                grantUntil: fake.lastGrantUntil,
              });
            }
            return undefined;
          };

          fake.onCardNotesPoll = (_opId, cnPhase, pollIndex, owners) => {
            if (phase !== 'card-notes' || cnPhase !== 'preflight_ready') return undefined;
            if (pollIndex === 1) {
              markReadyToRenew();
              return { status: 'running', completed: 0, total: owners.length };
            }
            if (pollIndex === 2) {
              // Advance the clock between failed /lease and retry (DD-5 / R10-3).
              if (mode === 'retry_503') fakeNow += 2_000;
              return { status: 'running', completed: 1, total: owners.length };
            }
            return undefined;
          };

          fake.onLease = (_opId, grantUntil) => {
            leaseGrants.push(grantUntil);
            if (mode === 'retry_503' && !leaseFailedOnce) {
              leaseFailedOnce = true;
              writesAtFirstLease = fenceWrites;
              return '503';
            }
            if (mode === 'retry_503' && leaseGrants.length === 2) {
              writesAtRetryLease = fenceWrites;
            }
            if (mode === 'restart_404') {
              return '404';
            }
            return undefined;
          };

          const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
          const transport = createDkCloudOverlayTransport(gate, makeDummyInner(), {
            config: makeCloudConfig(url),
            store,
            client,
            decodeWorking: decodeS30,
            vocab: CAPTURED_VOCAB,
            pollIntervalMs: 1,
            now: () => fakeNow,
          });
          const plan = await transport.planSend({
            store,
            phone: GATE_PHONE,
            caps: CLOUD_CAPS,
            prefs: { tracker: { enabled: false, tracker1: false, tracker2: false } },
            prepareSend,
            decodeWorking: decodeS30,
          });

          if (mode === 'retry_503') {
            const pushed = await transport.push(dummyReq, {
              files: plan.files,
              plan,
              actor: 'admin',
            });
            assert.equal(pushed.status, 'Complete', `${phase} retry_503 must complete`);
            assert.ok(
              leaseGrants.length >= 2,
              `${phase} retry_503 must re-send /lease on next poll`,
            );
            assert.equal(
              leaseGrants[1],
              leaseGrants[0],
              `${phase} retry_503 must re-send the exact committed grantUntil`,
            );
            assert.equal(
              writesAtRetryLease,
              writesAtFirstLease,
              `${phase} retry_503 must re-send the committed grant with zero extra DB fence writes`,
            );
          } else if (mode === 'restart_404') {
            await assert.rejects(
              () => transport.push(dummyReq, { files: plan.files, plan, actor: 'admin' }),
              (err: unknown) => err instanceof DkCloudOperationError,
              `${phase} restart_404 must throw DkCloudOperationError (not raw DB error)`,
            );
            const row = must(
              await one<{ status: string }>(
                store,
                'SELECT status FROM gate_cloud_operations WHERE phone = $1 ORDER BY created_at DESC LIMIT 1',
                [GATE_PHONE],
              ),
            );
            assert.equal(
              row.status,
              phase === 'applying' ? 'partial_apply' : 'cancelled',
              `${phase} restart_404 must settle lost-state immediately keeping dispatch evidence`,
            );
          } else {
            await assert.rejects(
              () => transport.push(dummyReq, { files: plan.files, plan, actor: 'admin' }),
              (err: unknown) =>
                err instanceof Error && err.message.includes('injected fence commit failure'),
              `${phase} db_fail must propagate the DB error`,
            );
            assert.equal(
              leaseGrants.length,
              0,
              `${phase} db_fail must send nothing to /lease when DB commit fails`,
            );
            const row = must(
              await one<{ status: string }>(
                store,
                'SELECT status FROM gate_cloud_operations WHERE phone = $1 ORDER BY created_at DESC LIMIT 1',
                [GATE_PHONE],
              ),
            );
            assert.equal(
              row.status,
              phase === 'applying' ? 'applying' : 'preflight',
              `${phase} db_fail must leave row active for recovery`,
            );
          }
        });
      } finally {
        store.db.query = origQuery;
      }
    };

    for (const phase of phases) {
      for (const mode of ['retry_503', 'restart_404', 'db_fail'] as const) {
        await runOne(phase, mode);
      }
    }
  }),
);

test(
  'DD-5: persistent /lease 503 replays committed grant with zero DB writes until committed time drops below threshold',
  withStore(async (store) => {
    const t0 = 1_800_000_000_000;
    const baseFiles = buffersToFiles(makeSynthBuffers());
    const workFiles = buffersToFiles(makeSynthBuffers({ facilityCode1: '123' }));
    const gate = await seedCloudGate(store, baseFiles);
    await saveCacheFiles(store, GATE_PHONE, workFiles, 255);
    const portal = makeSynthPortal();
    const portalAfter = makeSynthPortal({
      overrides: {
        facilityCodes: {
          enabled: false,
          codes: Array.from({ length: 10 }, (_, i) => ({
            index: i + 1,
            value: i === 0 ? '123' : '',
          })),
        },
      },
    });

    let fakeNow = t0;
    let fenceWrites = 0;
    const leaseAttempts: Array<{ at: number; grantUntil: number; fenceWrites: number }> = [];
    const origQuery = store.db.query.bind(store.db);
    store.db.query = (async (...args: Parameters<typeof store.db.query>) => {
      const first: unknown = args[0];
      const text =
        typeof first === 'string'
          ? first
          : typeof first === 'object' && first !== null && 'text' in first
            ? String(first.text)
            : '';
      if (text.includes('account_fence_until = GREATEST')) fenceWrites += 1;
      return origQuery(...args);
    }) as typeof store.db.query;

    try {
      await withFakeSidecar(portal, async (url, fake) => {
        fake.appliedProjection = portalAfter;
        let polls = 0;
        // 10s/10s/10s config => grantDuration=30s, renewThreshold=20s.
        // Initial committed grant: t0 + 30s.
        // Poll 1: t0 + 12s (remaining 18s < 20s) => commit G1 = t0 + 42s, /lease 503.
        // Polls 2-4: t0 + 14s, 18s, 22s (G1 - now = 28, 24, 20s >= 20s) => replay G1, 0 extra DB writes.
        // Poll 5: t0 + 23s (G1 - now = 19s < 20s) => commit G2 = t0 + 53s, /lease 200.
        // Poll 6: finish preflight_ready.
        const pollOffsets = [12_000, 14_000, 18_000, 22_000, 23_000];
        fake.onGet = (opId) => {
          const entry = fake.ops.get(opId);
          if (
            !entry ||
            (entry.state.phase !== 'preflight_ready' && entry.state.phase !== 'preflight')
          ) {
            return undefined;
          }
          if (polls < pollOffsets.length) {
            fakeNow = t0 + must(pollOffsets[polls]);
            polls += 1;
            return makeSidecarOperationState({
              operationId: opId,
              phase: 'preflight',
              progress: { completed: 0, total: 1 },
              grantUntil: fake.lastGrantUntil,
            });
          }
          if (polls === pollOffsets.length) {
            polls += 1;
            return makeSidecarOperationState({
              operationId: opId,
              phase: 'preflight_ready',
              progress: { completed: 1, total: 1 },
              grantUntil: fake.lastGrantUntil,
            });
          }
          return undefined;
        };
        fake.onLease = (_opId, grantUntil) => {
          leaseAttempts.push({ at: fakeNow - t0, grantUntil, fenceWrites });
          if (leaseAttempts.length <= 4) return '503';
          return undefined;
        };

        const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
        const transport = createDkCloudOverlayTransport(gate, makeDummyInner(), {
          config: makeCloudConfig(url),
          store,
          client,
          decodeWorking: decodeS30,
          vocab: CAPTURED_VOCAB,
          pollIntervalMs: 1,
          now: () => fakeNow,
        });
        const plan = await transport.planSend({
          store,
          phone: GATE_PHONE,
          caps: CLOUD_CAPS,
          prefs: {},
          prepareSend,
          decodeWorking: decodeS30,
        });
        const pushed = await transport.push(dummyReq, {
          files: plan.files,
          plan,
          actor: 'admin',
        });
        assert.equal(pushed.status, 'Complete');

        assert.equal(leaseAttempts.length, 5);
        const first = must(leaseAttempts[0]);
        assert.equal(first.grantUntil, t0 + 42_000);
        for (let i = 1; i <= 3; i += 1) {
          const retry = must(leaseAttempts[i]);
          assert.equal(retry.grantUntil, first.grantUntil, `retry ${i} must replay exact G1`);
          assert.equal(
            retry.fenceWrites,
            first.fenceWrites,
            `retry ${i} must issue zero extra DB fence writes`,
          );
        }
        const refreshed = must(leaseAttempts[4]);
        assert.equal(refreshed.grantUntil, t0 + 53_000);
        assert.equal(
          refreshed.fenceWrites,
          first.fenceWrites + 1,
          'once committed time drops below threshold, exactly one new fence is committed',
        );
      });
    } finally {
      store.db.query = origQuery;
    }
  }),
);

test(
  'DD-5: lost job claim (aborted signal) stops lease renewals and settles the operation cleanly',
  withStore(async (store) => {
    const t0 = 1_800_000_000_000;
    const baseFiles = buffersToFiles(makeSynthBuffers());
    const workFiles = buffersToFiles(makeSynthBuffers({ facilityCode1: '123' }));
    const gate = await seedCloudGate(store, baseFiles);
    await saveCacheFiles(store, GATE_PHONE, workFiles, 255);
    const portal = makeSynthPortal();

    let fakeNow = t0;
    let fenceWrites = 0;
    let leaseCalls = 0;
    const origQuery = store.db.query.bind(store.db);
    store.db.query = (async (...args: Parameters<typeof store.db.query>) => {
      const first: unknown = args[0];
      const text =
        typeof first === 'string'
          ? first
          : typeof first === 'object' && first !== null && 'text' in first
            ? String(first.text)
            : '';
      if (text.includes('account_fence_until = GREATEST')) fenceWrites += 1;
      return origQuery(...args);
    }) as typeof store.db.query;

    try {
      await withFakeSidecar(portal, async (url, fake) => {
        const controller = new AbortController();
        let writesBeforeAbort = 0;
        let polls = 0;
        fake.onGet = (opId) => {
          const entry = fake.ops.get(opId);
          if (!entry || entry.state.phase !== 'preflight_ready') return undefined;
          polls += 1;
          if (polls === 1) {
            // Advance past renew threshold AND lose the claim at the same time.
            fakeNow = t0 + 12_000;
            writesBeforeAbort = fenceWrites;
            controller.abort(new Error('Gate job lease was lost'));
          }
          return makeSidecarOperationState({
            operationId: opId,
            phase: 'preflight',
            progress: { completed: 0, total: 1 },
            grantUntil: fake.lastGrantUntil,
          });
        };
        fake.onLease = () => {
          leaseCalls += 1;
          return undefined;
        };

        const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
        const transport = createDkCloudOverlayTransport(gate, makeDummyInner(), {
          config: makeCloudConfig(url),
          store,
          client,
          decodeWorking: decodeS30,
          vocab: CAPTURED_VOCAB,
          pollIntervalMs: 1,
          now: () => fakeNow,
        });
        const plan = await transport.planSend({
          store,
          phone: GATE_PHONE,
          caps: CLOUD_CAPS,
          prefs: {},
          prepareSend,
          decodeWorking: decodeS30,
        });
        await assert.rejects(
          () =>
            transport.push(dummyReq, {
              files: plan.files,
              plan,
              actor: 'admin',
              signal: controller.signal,
            }),
          (err: unknown) => err instanceof Error && err.message === 'Gate job lease was lost',
        );
        assert.equal(leaseCalls, 0, 'aborted claim must never send /lease');
        assert.equal(fenceWrites, writesBeforeAbort, 'aborted claim must never commit a new fence');
        const row = must(
          await one<{ status: string }>(
            store,
            'SELECT status FROM gate_cloud_operations WHERE phone = $1 ORDER BY created_at DESC LIMIT 1',
            [GATE_PHONE],
          ),
        );
        assert.equal(row.status, 'cancelled', 'aborted preflight must settle cleanly via finally');
      });
    } finally {
      store.db.query = origQuery;
    }
  }),
);

test(
  'EE-4: interrupted card replacement keeps applyCompleted=false on lost claim and recovery, and true only after authoritative applied',
  withStore(async (store) => {
    const baseBufs = makeSynthBuffers();
    baseBufs.cards.fill(0xff);
    writeResidentEntry(baseBufs, 0, {
      code: '101',
      name: 'ALICE',
      phone: '5550100',
      sec: 1,
      elev: 1,
      cards: [101],
    });
    const workBufs = cloneBuffers(baseBufs);
    workBufs.cards.fill(0xff);
    writeResidentEntry(workBufs, 0, {
      code: '101',
      name: 'ALICE',
      phone: '5550100',
      sec: 1,
      elev: 1,
      cards: [202],
    });
    const baseFiles = buffersToFiles(baseBufs);
    const workFiles = buffersToFiles(workBufs);

    const makePortalWithCards = (cards: string[]) =>
      makeSynthPortal({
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
              cards: cards.map((device) => ({ device, notes: '' })),
            }),
          ],
        },
      });
    const portalStart = makePortalWithCards(['00101']);
    const portalAfterDelete = makePortalWithCards([]);
    const portalWithDrift202 = makePortalWithCards(['00202']);

    const resetGate = async (working: typeof workFiles) => {
      await run(store, 'DELETE FROM gate_cloud_operations WHERE phone = $1', [GATE_PHONE]);
      await run(store, 'DELETE FROM managed_gates WHERE phone = $1', [GATE_PHONE]);
      const gate = await seedCloudGate(store, baseFiles);
      await saveCacheFiles(store, GATE_PHONE, working, 255);
      return gate;
    };

    // 1. Live lost claim during apply after delete_device (before add_device).
    const gateLive = await resetGate(workFiles);
    await withFakeSidecar(portalStart, async (url, fake) => {
      const controller = new AbortController();
      const t0 = 1_800_000_000_000;
      let fakeNow = t0;
      let capturedSteps: CloudStep[] = [];
      let firstStep: AppliedStepRecord | undefined;
      fake.keepApplyingForGets = 1;
      fake.skipApplySteps = true;
      fake.onApply = (steps, preflight) => {
        capturedSteps = steps;
        assert.deepEqual(
          steps.map((s) => s.kind),
          ['delete_device', 'add_device'],
        );
        return preflight;
      };
      fake.onGet = (opId) => {
        const entry = fake.ops.get(opId);
        if (!entry || entry.state.phase !== 'applying') return undefined;
        firstStep = {
          stepId: must(capturedSteps[0]).stepId,
          kind: 'delete_device',
          status: 'applied',
          at: new Date(t0).toISOString(),
        };
        // Abort claim during applying while the sidecar has only completed step 1.
        fakeNow = t0 + 12_000;
        controller.abort(new Error('Gate job lease was lost'));
        entry.state = makeSidecarOperationState({
          operationId: opId,
          phase: 'applying',
          progress: { completed: 1, total: 2 },
          appliedSteps: [firstStep],
          grantUntil: fake.lastGrantUntil,
        });
        return entry.state;
      };

      const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
      const transport = createDkCloudOverlayTransport(gateLive, makeDummyInner(), {
        config: makeCloudConfig(url),
        store,
        client,
        decodeWorking: decodeS30,
        vocab: CAPTURED_VOCAB,
        pollIntervalMs: 1,
        now: () => fakeNow,
      });
      const plan = await transport.planSend({
        store,
        phone: GATE_PHONE,
        caps: CLOUD_CAPS,
        prefs: {},
        prepareSend,
        decodeWorking: decodeS30,
      });
      await assert.rejects(
        () =>
          transport.push(dummyReq, {
            files: plan.files,
            plan,
            actor: 'admin',
            signal: controller.signal,
          }),
        (err: unknown) => err instanceof Error && err.message === 'Gate job lease was lost',
      );
      const interrupted = must(
        await one<{
          status: string;
          evidence_complete: boolean;
          apply_completed: boolean;
          applied_steps: AppliedStepRecord[];
        }>(
          store,
          `SELECT status, evidence_complete, apply_completed, applied_steps
           FROM gate_cloud_operations WHERE phone = $1 ORDER BY created_at DESC LIMIT 1`,
          [GATE_PHONE],
        ),
      );
      assert.equal(interrupted.status, 'partial_apply');
      assert.equal(interrupted.evidence_complete, true);
      assert.equal(interrupted.apply_completed, false);
      assert.equal(interrupted.applied_steps.length, 1);
      assert.equal(interrupted.applied_steps[0]?.kind, 'delete_device');

      // 1a. Ordinary retry against the post-delete portal finishes with zero conflict.
      fake.skipApplySteps = false;
      fake.onGet = undefined;
      fake.onApply = (steps, preflight) => steps.reduce(applyTestStep, preflight);
      fake.preflightProjection = portalAfterDelete;
      fake.appliedProjection = portalWithDrift202;
      const retryPlan = await transport.planSend({
        store,
        phone: GATE_PHONE,
        caps: CLOUD_CAPS,
        prefs: {},
        prepareSend,
        decodeWorking: decodeS30,
      });
      const pushed = await transport.push(dummyReq, {
        files: retryPlan.files,
        plan: retryPlan,
        actor: 'admin',
      });
      assert.equal(pushed.status, 'Complete');
    });

    // 1b. Same lost claim, then user undoes local edit while someone else adds 202 in portal -> CONFLICT!
    const gateDrift = await resetGate(workFiles);
    await withFakeSidecar(portalStart, async (url, fake) => {
      const controller = new AbortController();
      const t0 = 1_800_000_000_000;
      let fakeNow = t0;
      let capturedSteps: CloudStep[] = [];
      fake.keepApplyingForGets = 1;
      fake.skipApplySteps = true;
      fake.onApply = (steps, preflight) => {
        capturedSteps = steps;
        return preflight;
      };
      fake.onGet = (opId) => {
        const entry = fake.ops.get(opId);
        if (!entry || entry.state.phase !== 'applying') return undefined;
        fakeNow = t0 + 12_000;
        controller.abort(new Error('Gate job lease was lost'));
        entry.state = makeSidecarOperationState({
          operationId: opId,
          phase: 'applying',
          progress: { completed: 1, total: 2 },
          appliedSteps: [
            {
              stepId: must(capturedSteps[0]).stepId,
              kind: 'delete_device',
              status: 'applied',
              at: new Date(t0).toISOString(),
            },
          ],
          grantUntil: fake.lastGrantUntil,
        });
        return entry.state;
      };
      const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
      const transport = createDkCloudOverlayTransport(gateDrift, makeDummyInner(), {
        config: makeCloudConfig(url),
        store,
        client,
        decodeWorking: decodeS30,
        vocab: CAPTURED_VOCAB,
        pollIntervalMs: 1,
        now: () => fakeNow,
      });
      const plan = await transport.planSend({
        store,
        phone: GATE_PHONE,
        caps: CLOUD_CAPS,
        prefs: {},
        prepareSend,
        decodeWorking: decodeS30,
      });
      await assert.rejects(() =>
        transport.push(dummyReq, {
          files: plan.files,
          plan,
          actor: 'admin',
          signal: controller.signal,
        }),
      );

      // Undo local working copy back to base (101), while portal independently gained 202.
      await saveCacheFiles(store, GATE_PHONE, baseFiles, 255);
      fake.skipApplySteps = false;
      fake.onGet = undefined;
      fake.preflightProjection = portalWithDrift202;
      const undoPlan = await transport.planSend({
        store,
        phone: GATE_PHONE,
        caps: CLOUD_CAPS,
        prefs: {},
        prepareSend,
        decodeWorking: decodeS30,
      });
      await assert.rejects(
        () => transport.push(dummyReq, { files: undoPlan.files, plan: undoPlan, actor: 'admin' }),
        (err: unknown) =>
          err instanceof DkCloudOperationError &&
          err.code === 'CLOUD_STATE_CONFLICT' &&
          err.recovery === 'overwrite',
      );
    });

    // 2. Recovery after restart during applying (prefix applied, never reached applied phase).
    const gateRec = await resetGate(workFiles);
    const recOpId = crypto.randomUUID();
    const past = new Date(Date.now() - 60_000);
    await createPreflightOperation(store, {
      operationId: recOpId,
      phone: GATE_PHONE,
      accountLockKey: ACCOUNT_KEY,
      entrySystemId: ENTRY_ID,
      accountFenceUntil: past,
      actor: 'admin',
      jobOrigin: 'web',
      baseMode: 255,
      workingMode: 255,
    });
    const baseState = projectBoardToCloudState(
      {
        names: baseBufs.names,
        phone: baseBufs.phone,
        cards: baseBufs.cards,
        areaCodeMode: 255,
      },
      decodeS30(baseFiles, 255),
    );
    const workState = projectBoardToCloudState(
      {
        names: workBufs.names,
        phone: workBufs.phone,
        cards: workBufs.cards,
        areaCodeMode: 255,
      },
      decodeS30(workFiles, 255),
    );
    const recPlan = planCloudSteps(baseState, workState, portalStart, { vocab: CAPTURED_VOCAB });
    const recStep1: AppliedStepRecord = {
      stepId: must(recPlan.steps[0]).stepId,
      kind: 'delete_device',
      status: 'applied',
      at: past.toISOString(),
    };
    await beginApplying(store, {
      operationId: recOpId,
      transferMode: 'delta',
      accountFenceUntil: past,
      preparedAt: past,
      actor: 'admin',
      jobOrigin: 'web',
      baseMode: 255,
      workingMode: 255,
      nonBinaryIntent: null,
      stepPlan: recPlan.steps,
      baseFiles,
      workingFiles: workFiles,
      snapshot: { reason: 'pre_apply', projection: portalStart },
    });
    await withFakeSidecar(portalStart, async (url, fake) => {
      fake.ops.set(recOpId, {
        state: makeSidecarOperationState({
          operationId: recOpId,
          phase: 'applying',
          progress: { completed: 1, total: 2 },
          appliedSteps: [recStep1],
        }),
        preflight: portalStart,
      });
      const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
      const opRow = must(await getCloudOperation(store, recOpId));
      const recovered = must(
        await recoverCloudOperation({
          store,
          operation: opRow,
          client,
          pollIntervalMs: 1,
          retireTrackerZeroSent: (tx, id) => retireTrackerZeroSent(tx, GATE_PHONE, id),
          verifyWithSoapPull: async () => {
            throw new Error('unused');
          },
        }),
      );
      assert.equal(recovered.status, 'partial_apply');
      assert.equal(recovered.evidenceComplete, true);
      assert.equal(recovered.applyCompleted, false);
      assert.equal(recovered.appliedSteps.length, 1);
      assert.equal(recovered.appliedSteps[0]?.kind, 'delete_device');

      // Undo local change while someone else added 202 -> must conflict!
      await saveCacheFiles(store, GATE_PHONE, baseFiles, 255);
      fake.preflightProjection = portalWithDrift202;
      const transport = createDkCloudOverlayTransport(gateRec, makeDummyInner(), {
        config: makeCloudConfig(url),
        store,
        client,
        decodeWorking: decodeS30,
        vocab: CAPTURED_VOCAB,
        pollIntervalMs: 1,
      });
      const undoPlan = await transport.planSend({
        store,
        phone: GATE_PHONE,
        caps: CLOUD_CAPS,
        prefs: {},
        prepareSend,
        decodeWorking: decodeS30,
      });
      await assert.rejects(
        () => transport.push(dummyReq, { files: undoPlan.files, plan: undoPlan, actor: 'admin' }),
        (err: unknown) =>
          err instanceof DkCloudOperationError &&
          err.code === 'CLOUD_STATE_CONFLICT' &&
          err.recovery === 'overwrite',
      );
    });

    // 3. Apply that REALLY finished (`phase: 'applied'`), then projection read fails -> applyCompleted=true.
    const gateDone = await resetGate(workFiles);
    await withFakeSidecar(portalStart, async (url, fake) => {
      fake.onApply = (steps, preflight) => steps.reduce(applyTestStep, preflight);
      fake.failAppliedProjection = true;
      const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
      const transport = createDkCloudOverlayTransport(gateDone, makeDummyInner(), {
        config: makeCloudConfig(url),
        store,
        client,
        decodeWorking: decodeS30,
        vocab: CAPTURED_VOCAB,
        pollIntervalMs: 1,
      });
      const plan = await transport.planSend({
        store,
        phone: GATE_PHONE,
        caps: CLOUD_CAPS,
        prefs: {},
        prepareSend,
        decodeWorking: decodeS30,
      });
      await assert.rejects(() =>
        transport.push(dummyReq, { files: plan.files, plan, actor: 'admin' }),
      );
      const finished = must(
        await one<{
          status: string;
          evidence_complete: boolean;
          apply_completed: boolean;
        }>(
          store,
          `SELECT status, evidence_complete, apply_completed
           FROM gate_cloud_operations WHERE phone = $1 ORDER BY created_at DESC LIMIT 1`,
          [GATE_PHONE],
        ),
      );
      assert.equal(finished.status, 'partial_apply');
      assert.equal(finished.evidence_complete, true);
      assert.equal(finished.apply_completed, true);
    });
  }),
);

test(
  'FF-1: apply_completed and evidence_complete stay monotonic across lost contact, cancel-409 GET, and Astra R3-1 skipped-delete retry',
  withStore(async (store) => {
    const baseBufs = makeSynthBuffers();
    baseBufs.cards.fill(0xff);
    writeResidentEntry(baseBufs, 0, {
      code: '101',
      name: 'ALICE',
      phone: '5550100',
      sec: 1,
      elev: 1,
      cards: [],
    });
    const baseFiles = buffersToFiles(baseBufs);
    const makeThreeResidents = (codes: string[]) =>
      makeSynthPortal({
        overrides: {
          residents: codes.map((code) =>
            makePortalResident({
              id: `res-${code}`,
              directoryCode: code,
              name: code === '101' ? 'ALICE' : `EXTRA${code}`,
              areaCode: '',
              phone: '555-0100',
              entryCode: '',
              securityLevel: '01',
              elevatorRefno: '1',
              cards: [],
            }),
          ),
        },
      });
    const portalBefore = makeThreeResidents(['101', '003', '004']);
    const portalAfterDelete003 = makeThreeResidents(['101', '004']);
    const portalAfterBothDeleted = makeThreeResidents(['101']);

    // Build an overwrite plan that deletes portal-only 003 then 004.
    const baseState = projectBoardToCloudState(
      {
        names: baseBufs.names,
        phone: baseBufs.phone,
        cards: baseBufs.cards,
        areaCodeMode: 255,
      },
      decodeS30(baseFiles, 255),
    );
    const plan = planCloudSteps(baseState, baseState, portalBefore, { vocab: CAPTURED_VOCAB });
    const deleteSteps = plan.steps.filter((s) => s.kind === 'delete_resident');
    assert.equal(deleteSteps.length, 2, 'expected two delete_resident steps (003, 004)');
    const appliedFirstOnly: AppliedStepRecord[] = [
      {
        stepId: must(deleteSteps[0]).stepId,
        kind: 'delete_resident',
        status: 'applied',
        at: new Date('2026-12-30T00:00:01.000Z').toISOString(),
      },
    ];

    const seedApplying = async (portal: PortalContent, fenceMs: number) => {
      await run(store, 'DELETE FROM gate_cloud_operations WHERE phone = $1', [GATE_PHONE]);
      await run(store, 'DELETE FROM managed_gates WHERE phone = $1', [GATE_PHONE]);
      const gate = await seedCloudGate(store, baseFiles);
      await saveCacheFiles(store, GATE_PHONE, baseFiles, 255);
      const opId = crypto.randomUUID();
      await createPreflightOperation(store, {
        operationId: opId,
        phone: GATE_PHONE,
        accountLockKey: ACCOUNT_KEY,
        entrySystemId: ENTRY_ID,
        accountFenceUntil: new Date(fenceMs),
        actor: 'admin',
        jobOrigin: 'manual',
      });
      await beginApplying(store, {
        operationId: opId,
        transferMode: 'delta',
        accountFenceUntil: new Date(fenceMs),
        preparedAt: new Date(),
        actor: 'admin',
        jobOrigin: 'manual',
        baseMode: 255,
        workingMode: 255,
        nonBinaryIntent: null,
        stepPlan: deleteSteps,
        baseFiles,
        workingFiles: baseFiles,
        snapshot: { reason: 'pre_overwrite', projection: portal },
      });
      return { gate, opId };
    };

    // 1. Astra R3-1 variant A: applyCompleted was persisted when sidecar returned `applied`
    // (003 deleted, 004 already absent so skipped). Later lost contact (404/unreachable) must
    // NOT clear apply_completed or evidence_complete; retry with operator-restored 004 MUST
    // require overwrite instead of silently deleting 004.
    const { gate: gateA, opId: opA } = await seedApplying(portalBefore, Date.now() + 60_000);
    await recordApplyCompleted(store, opA, appliedFirstOnly);
    const settledLost = await settleFromEvidence(store, {
      operationId: opA,
      expectedStatus: 'applying',
      evidence: { kind: 'lost', reason: 'sidecar_lost', appliedSteps: appliedFirstOnly },
    });
    assert.equal(settledLost.status, 'partial_apply');
    assert.equal(settledLost.applyCompleted, true);
    assert.equal(settledLost.evidenceComplete, true);
    assert.equal(settledLost.appliedSteps.length, 1);

    // Operator restored 004 in portal -> replay detects conflict requiring overwrite.
    await withFakeSidecar(portalAfterDelete003, async (url) => {
      const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
      const transport = createDkCloudOverlayTransport(gateA, makeDummyInner(), {
        config: makeCloudConfig(url),
        store,
        client,
        decodeWorking: decodeS30,
        vocab: CAPTURED_VOCAB,
        pollIntervalMs: 1,
      });
      const retryPlan = await transport.planSend({
        store,
        phone: GATE_PHONE,
        caps: CLOUD_CAPS,
        prefs: {},
        prepareSend,
        decodeWorking: decodeS30,
      });
      await assert.rejects(
        () => transport.push(dummyReq, { files: retryPlan.files, plan: retryPlan, actor: 'admin' }),
        (err: unknown) =>
          err instanceof Error &&
          'code' in err &&
          err.code === 'CLOUD_STATE_CONFLICT' &&
          'recovery' in err &&
          err.recovery === 'overwrite',
      );
    });

    // 2. Astra R3-1 variant B: with apply_completed=true and 004 still absent in portal,
    // an undo/matching state reconciles cleanly with no false conflict (only 101 remains).
    const { gate: gateB, opId: opB } = await seedApplying(portalBefore, Date.now() + 60_000);
    await recordApplyCompleted(store, opB, appliedFirstOnly);
    const settledB = await markPartialApply(store, opB, {
      evidenceComplete: false,
      applyCompleted: false,
      errorCode: 'CLOUD_PARTIAL_APPLY',
    });
    assert.equal(settledB.applyCompleted, true);
    assert.equal(settledB.evidenceComplete, true);
    await withFakeSidecar(portalAfterBothDeleted, async (url) => {
      const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
      const transport = createDkCloudOverlayTransport(gateB, makeDummyInner(), {
        config: makeCloudConfig(url),
        store,
        client,
        decodeWorking: decodeS30,
        vocab: CAPTURED_VOCAB,
        pollIntervalMs: 1,
      });
      const retryPlan = await transport.planSend({
        store,
        phone: GATE_PHONE,
        caps: CLOUD_CAPS,
        prefs: {},
        prepareSend,
        decodeWorking: decodeS30,
      });
      const res = await transport.push(dummyReq, {
        files: retryPlan.files,
        plan: retryPlan,
        actor: 'admin',
      });
      assert.equal(res.status, 'Complete');
    });

    // 3. Cancel-409 loop: GET returns `applied` + applyCompleted:true + extra step before
    // returning pending (recovery, waitUntilFence=false). DB row persists both flags and step
    // immediately even though cancel never confirmed release.
    const { opId: opC } = await seedApplying(portalBefore, Date.now() + 60_000);
    const server = http.createServer((req, res) => {
      res.writeHead(req.method === 'POST' && req.url?.endsWith('/cancel') ? 409 : 200, {
        'content-type': 'application/json',
      });
      if (req.method === 'POST' && req.url?.endsWith('/cancel')) {
        res.end(JSON.stringify({ code: 'INVALID_PHASE', message: 'transitioning' }));
        return;
      }
      res.end(
        JSON.stringify(
          makeSidecarOperationState({
            operationId: opC,
            phase: 'applied',
            appliedSteps: appliedFirstOnly,
            applyCompleted: true,
            progress: { completed: 1, total: 2 },
          }),
        ),
      );
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    try {
      const addr = server.address();
      if (!addr || typeof addr === 'string') throw new Error('Expected TCP address');
      const client = createCloudSidecarClient({
        sidecarUrl: `http://127.0.0.1:${addr.port}`,
        sidecarToken: TEST_TOKEN,
      });
      const opRow = must(await getCloudOperation(store, opC));
      const pending = await recoverCloudOperation({
        store,
        operation: opRow,
        client,
        pollIntervalMs: 1,
        retireTrackerZeroSent: (tx, id) => retireTrackerZeroSent(tx, GATE_PHONE, id),
        verifyWithSoapPull: async () => {},
      });
      assert.equal(pending?.status, 'applying');
      assert.equal(pending?.applyCompleted, true);
      assert.equal(pending?.evidenceComplete, true);
      assert.equal(pending?.appliedSteps.length, 1);
      assert.equal(pending?.appliedSteps[0]?.stepId, appliedFirstOnly[0]?.stepId);
    } finally {
      server.close();
    }
  }),
);

test(
  'FF-1/GG-8/HH-5 model: 7 points x 6 interruptions running real submitted plan with client-boundary arrivals, exact terminal assertions, and recovery/retry of DB-error rows',
  withStore(async (store) => {
    type Point =
      | 'before_apply'
      | 'after_step_1'
      | 'last_step_skipped'
      | 'applied_just_read'
      | 'during_projection'
      | 'during_post_apply_card_notes'
      | 'during_cancel_409_get';
    type Interruption =
      | 'lost_claim'
      | 'db_err_apply_completed'
      | 'db_err_settlement'
      | 'sidecar_404'
      | 'sidecar_unreachable'
      | 'api_restart';

    const POINTS: readonly Point[] = [
      'before_apply',
      'after_step_1',
      'last_step_skipped',
      'applied_just_read',
      'during_projection',
      'during_post_apply_card_notes',
      'during_cancel_409_get',
    ];
    const INTERRUPTIONS: readonly Interruption[] = [
      'lost_claim',
      'db_err_apply_completed',
      'db_err_settlement',
      'sidecar_404',
      'sidecar_unreachable',
      'api_restart',
    ];

    // Defensive protocol point: today's production sidecar returns 200 on cancel of an applied
    // operation (never 409 -> GET applied) and always sets applyCompleted: true when phase === 'applied'.
    const DEFENSIVE_POINTS = new Set<Point>(['during_cancel_409_get']);

    // Truly unreachable combinations (no recordApplyCompleted call exists at these points):
    const EXCLUDED = new Map<string, string>([
      [
        'before_apply:db_err_apply_completed',
        'apply_completed is never written before POST /apply executes',
      ],
      [
        'after_step_1:db_err_apply_completed',
        'apply_completed is never written while phase is applying with applyCompleted=false',
      ],
      [
        'during_projection:db_err_apply_completed',
        'recordApplyCompleted commits before GET /projection?phase=applied is issued',
      ],
      [
        'during_post_apply_card_notes:db_err_apply_completed',
        'GG-7: recordApplyCompleted commits before post-apply POST /card-notes and readCardNotesAsync never re-writes it',
      ],
      [
        'during_cancel_409_get:db_err_apply_completed',
        'HH-1 (Astra R3-5): apply_completed commits once on the apply GET; cancel-409 GET advances steps via recordAppliedSteps and never re-writes apply_completed',
      ],
    ]);

    const baseBufs = makeSynthBuffers();
    baseBufs.cards.fill(0xff);
    writeResidentEntry(baseBufs, 0, {
      code: '101',
      name: 'ALICE',
      phone: '5550100',
      sec: 1,
      elev: 1,
      cards: [508],
    });
    const workBufs = makeSynthBuffers();
    workBufs.cards.fill(0xff);
    writeResidentEntry(workBufs, 0, {
      code: '101',
      name: 'ALICE',
      phone: '5550199',
      sec: 1,
      elev: 1,
      cards: [508],
    });
    const baseFiles = buffersToFiles(baseBufs);
    const workFiles = buffersToFiles(workBufs);
    const makePortal = (codes: string[], phone101 = '555-0100') =>
      makeSynthPortal({
        overrides: {
          residents: codes.map((code) =>
            makePortalResident({
              id: `res-${code}`,
              directoryCode: code,
              name: code === '101' ? 'ALICE' : `EXTRA${code}`,
              areaCode: '',
              phone: code === '101' ? phone101 : '555-0100',
              entryCode: '',
              securityLevel: '01',
              elevatorRefno: '1',
              cards: code === '101' ? [{ device: '00508', notes: 'gate-fob' }] : [],
            }),
          ),
        },
      });
    const portalBefore = makePortal(['101', '003', '004'], '555-0100');
    const portalWith003Restored = makePortal(['101', '003'], '555-0199');

    /** Real step executor mutating the fake's portal strictly from the submitted plan. */
    const executeStepOnPortal = (portal: PortalContent, step: CloudStep): PortalContent => {
      const next = structuredClone(portal);
      if (step.kind === 'delete_resident') {
        next.residents = next.residents.filter((r) => r.directoryCode !== step.directoryCode);
        return next;
      }
      if (step.kind === 'update_resident') {
        const target = next.residents.find((r) => r.directoryCode === step.directoryCode);
        if (!target) throw new Error(`update_resident missing ${step.directoryCode}`);
        if (step.data.name !== undefined) target.name = step.data.name;
        if (step.data.hide !== undefined) target.hide = step.data.hide;
        if (step.data.areaCode !== undefined) target.areaCode = step.data.areaCode;
        if (step.data.phone !== undefined) target.phone = step.data.phone;
        if (step.data.entryCode !== undefined) target.entryCode = step.data.entryCode;
        if (step.data.securityLevel !== undefined) target.securityLevel = step.data.securityLevel;
        if (step.data.elevatorRefno !== undefined) target.elevatorRefno = step.data.elevatorRefno;
        return next;
      }
      throw new Error(`Unhandled CloudStep kind in HH-5 model fake: ${step.kind}`);
    };

    interface RecordedAnswer {
      method: string;
      action: string;
      status: number;
      phase?: string;
      applyCompleted?: boolean;
      appliedSteps?: AppliedStepRecord[];
      blockedWrite?: 'apply_completed' | 'settlement';
    }
    interface ModelHistory {
      planSteps: CloudStep[];
      dispatched: AppliedStepRecord[];
      skipped: string[];
      portal: PortalContent;
      answersSent: RecordedAnswer[];
      /** Populated ONLY at the real CloudSidecarClient boundary once the HTTP answer arrives. */
      answersArrived: RecordedAnswer[];
      applyGetArrivedCount: number;
      checkpointReached: boolean;
      interruptionReached: boolean;
      cancel409Seen: boolean;
      cancel409GetSeen: boolean;
      dbErrApplyCompletedCount: number;
      dbErrSettlementCount: number;
    }

    const mergeStepRecords = (
      acc: AppliedStepRecord[],
      incoming: readonly AppliedStepRecord[],
    ): AppliedStepRecord[] => {
      const byId = new Map<string, AppliedStepRecord>();
      const order: string[] = [];
      for (const s of acc) {
        byId.set(s.stepId, s);
        order.push(s.stepId);
      }
      for (const s of incoming) {
        const prev = byId.get(s.stepId);
        if (!prev) {
          byId.set(s.stepId, s);
          order.push(s.stepId);
        } else if (prev.status !== 'applied' || s.status === 'applied') {
          byId.set(s.stepId, s);
        }
      }
      return order.map((id) => must(byId.get(id)));
    };

    const deriveRecoveryExpected = (
      rowBefore: { appliedSteps: AppliedStepRecord[]; applyCompleted: boolean },
      recAnswers: RecordedAnswer[],
    ) => {
      let recSteps = rowBefore.appliedSteps;
      let recCompleted = rowBefore.applyCompleted;
      let recSawCancel = false;
      let recSawFailed = false;
      let recSawLost = false;
      for (const ans of recAnswers) {
        if (ans.status === 404 && ans.method === 'GET' && ans.action === '') {
          recSawLost = true;
          continue;
        }
        if (ans.status >= 400) continue;
        if (ans.appliedSteps && ans.appliedSteps.length > 0) {
          recSteps = mergeStepRecords(recSteps, ans.appliedSteps);
        }
        if (ans.applyCompleted === true || ans.phase === 'applied') recCompleted = true;
        if (ans.method === 'POST' && ans.action === 'cancel' && ans.status === 200) {
          recSawCancel = true;
        }
        if (ans.method === 'GET' && ans.action === '' && ans.phase === 'failed') {
          recSawFailed = true;
        }
      }
      const recZeroWrite = recSteps.length === 0 && !recCompleted && (recSawCancel || recSawFailed);
      return {
        status: recZeroWrite ? (recSawCancel ? 'cancelled' : 'failed') : 'partial_apply',
        steps: recSteps,
        applyCompleted: recCompleted,
        evidenceComplete: recCompleted || recSawCancel || recSawFailed,
        errorCode: recZeroWrite
          ? recSawFailed
            ? 'INTERNAL_ERROR'
            : 'CLOUD_PARTIAL_APPLY'
          : recSawLost
            ? 'CLOUD_SIDECAR_LOST'
            : 'CLOUD_PARTIAL_APPLY',
      };
    };

    const deriveExpected = (
      history: ModelHistory,
      point: Point,
      interruption: Interruption,
    ): {
      status: string;
      errorCode: string | null;
      steps: AppliedStepRecord[];
      applyCompleted: boolean;
      evidenceComplete: boolean;
      staysActive: boolean;
      checkRestored003Overwrite: boolean;
    } => {
      let steps: AppliedStepRecord[] = [];
      let applyCompleted = false;
      let sawConfirmedCancel = false;
      let sawTerminalFailed = false;
      let sawSidecarLost = false;
      let sawZeroWriteConflict = false;
      for (const ans of history.answersArrived) {
        if (ans.status >= 400) {
          if (ans.status === 404 && ans.method === 'GET' && ans.action === '') {
            sawSidecarLost = true;
          }
          continue;
        }
        if (ans.blockedWrite === 'apply_completed') break;
        if (ans.appliedSteps && ans.appliedSteps.length > 0) {
          steps = mergeStepRecords(steps, ans.appliedSteps);
        }
        if (ans.applyCompleted === true || ans.phase === 'applied') {
          applyCompleted = true;
        }
        if (ans.method === 'POST' && ans.action === 'cancel' && ans.status === 200) {
          sawConfirmedCancel = true;
        }
        if (ans.method === 'GET' && ans.action === '' && ans.phase === 'failed') {
          sawTerminalFailed = true;
        }
        if (sawTerminalFailed && steps.length === 0 && !applyCompleted) {
          sawZeroWriteConflict = true;
        }
      }
      const staysActive =
        (interruption === 'db_err_settlement' && history.dbErrSettlementCount > 0) ||
        (interruption === 'db_err_apply_completed' && history.dbErrApplyCompletedCount > 0) ||
        (interruption === 'api_restart' &&
          !sawConfirmedCancel &&
          !sawTerminalFailed &&
          !sawSidecarLost);
      const evidenceComplete =
        applyCompleted || (!staysActive && (sawConfirmedCancel || sawTerminalFailed));
      let status: string;
      let errorCode: string | null;
      if (staysActive) {
        status = 'applying';
        errorCode = null;
      } else if (
        steps.length === 0 &&
        !applyCompleted &&
        (sawConfirmedCancel || sawZeroWriteConflict)
      ) {
        // Only authoritative cancel or terminal failed with 0 steps proves zero portal writes.
        status = sawConfirmedCancel ? 'cancelled' : 'failed';
        errorCode = sawZeroWriteConflict ? 'INTERNAL_ERROR' : 'CLOUD_PARTIAL_APPLY';
      } else {
        // Lost/unreachable sidecar after POST /apply fails closed as partial_apply.
        status = 'partial_apply';
        errorCode = sawSidecarLost ? 'CLOUD_SIDECAR_LOST' : 'CLOUD_PARTIAL_APPLY';
      }
      const deleted003 = history.dispatched.some(
        (d) =>
          history.planSteps.find((s) => s.stepId === d.stepId)?.kind === 'delete_resident' &&
          (history.planSteps.find((s) => s.stepId === d.stepId) as { directoryCode?: string })
            ?.directoryCode === '003',
      );
      const checkRestored003Overwrite =
        applyCompleted && !staysActive && point === 'last_step_skipped' && deleted003;
      return {
        status,
        errorCode,
        steps,
        applyCompleted,
        evidenceComplete,
        staysActive,
        checkRestored003Overwrite,
      };
    };

    const isApplyCompletedWriteSql = (sql: string): boolean =>
      sql.includes('UPDATE gate_cloud_operations') &&
      sql.includes('apply_completed = TRUE') &&
      sql.includes("status = 'applying'") &&
      !sql.includes("SET status = 'transmit_pending'") &&
      !sql.includes("SET status = 'partial_apply'");

    const isSettlementWriteSql = (sql: string, params: unknown): boolean =>
      sql.includes('UPDATE gate_cloud_operations') &&
      (/SET status = '(?:partial_apply|cancelled|failed|conflict)'/.test(sql) ||
        (/SET status = \$3\b/.test(sql) &&
          Array.isArray(params) &&
          (params[2] === 'partial_apply' ||
            params[2] === 'cancelled' ||
            params[2] === 'failed' ||
            params[2] === 'conflict')));

    let executedRows = 0;
    for (const point of POINTS) {
      for (const interruption of INTERRUPTIONS) {
        const key = `${point}:${interruption}`;
        if (EXCLUDED.has(key)) continue;
        executedRows += 1;
        const defensiveTag = DEFENSIVE_POINTS.has(point) ? ' [defensive]' : '';

        await run(store, 'DELETE FROM gate_cloud_operations WHERE phone = $1', [GATE_PHONE]);
        await run(store, 'DELETE FROM managed_gates WHERE phone = $1', [GATE_PHONE]);
        const gate = await seedCloudGate(store, baseFiles);
        await saveCacheFiles(store, GATE_PHONE, workFiles, 255);

        const history: ModelHistory = {
          planSteps: [],
          dispatched: [],
          skipped: [],
          portal: portalBefore,
          answersSent: [],
          answersArrived: [],
          applyGetArrivedCount: 0,
          checkpointReached: false,
          interruptionReached: false,
          cancel409Seen: false,
          cancel409GetSeen: false,
          dbErrApplyCompletedCount: 0,
          dbErrSettlementCount: 0,
        };

        const t0 = 1_800_000_000_000;
        let fakeNow = t0;
        const controller = new AbortController();
        let activeOpId = '';
        let applySent = false;
        let cancelCount = 0;
        let lastGrant = t0 + 300_000;
        let dropAll = false;
        let return404All = false;
        let crashArm = false;
        let sidecarPhase: 'preflight' | 'preflight_ready' | 'applying' | 'applied' | 'failed' =
          'preflight';
        let sidecarApplyCompleted = false;
        let lastArrivedAnswer: RecordedAnswer | null = null;
        let dbErrInjected = false;

        /** Executes the REAL submitted plan steps in order according to `point`. */
        const applyPointExecution = (steps: CloudStep[]) => {
          if (history.planSteps.length > 0) return;
          history.planSteps = [...steps];
          assert.ok(steps.length >= 2, `expected real plan with >=2 steps, got ${steps.length}`);
          let runCount: number;
          if (point === 'before_apply') {
            runCount = 0;
            sidecarPhase = 'applying';
            sidecarApplyCompleted = false;
          } else if (point === 'after_step_1') {
            runCount = 1;
            sidecarPhase = 'applying';
            sidecarApplyCompleted = false;
          } else if (point === 'last_step_skipped') {
            runCount = steps.length - 1;
            sidecarPhase = 'applied';
            sidecarApplyCompleted = true;
          } else if (point === 'during_cancel_409_get') {
            // Defensive: skip final step, initially report empty appliedSteps & applyCompleted:false.
            runCount = steps.length - 1;
            sidecarPhase = 'applied';
            sidecarApplyCompleted = false;
          } else {
            runCount = steps.length;
            sidecarPhase = 'applied';
            sidecarApplyCompleted = true;
          }
          for (let i = 0; i < steps.length; i += 1) {
            const st = must(steps[i]);
            if (i < runCount) {
              history.portal = executeStepOnPortal(history.portal, st);
              history.dispatched.push({
                stepId: st.stepId,
                kind: st.kind,
                status: 'applied',
                at: new Date(t0 + (i + 1) * 1000).toISOString(),
              });
            } else if (sidecarPhase === 'applied') {
              history.skipped.push(st.stepId);
            }
          }
        };

        const rowStore: Store = {
          ...store,
          db: {
            ...store.db,
            query: (sql, params) => {
              if (typeof sql === 'string') {
                if (crashArm && sql.includes('UPDATE gate_cloud_operations')) {
                  crashArm = false;
                  history.interruptionReached = true;
                  return Promise.reject(
                    Object.assign(new Error('simulated api restart'), { code: '57P01' }),
                  );
                }
                if (!dbErrInjected && interruption === 'db_err_apply_completed') {
                  const armed = point !== 'during_cancel_409_get' || history.cancel409GetSeen;
                  if (armed && isApplyCompletedWriteSql(sql)) {
                    dbErrInjected = true;
                    history.dbErrApplyCompletedCount += 1;
                    history.interruptionReached = true;
                    if (
                      (point === 'last_step_skipped' || point === 'applied_just_read') &&
                      history.applyGetArrivedCount >= 1
                    ) {
                      history.checkpointReached = true;
                    }
                    if (lastArrivedAnswer) lastArrivedAnswer.blockedWrite = 'apply_completed';
                    return Promise.reject(
                      Object.assign(new Error(`injected ${interruption}`), { code: '57P01' }),
                    );
                  }
                }
                if (!dbErrInjected && interruption === 'db_err_settlement') {
                  if (isSettlementWriteSql(sql, params)) {
                    dbErrInjected = true;
                    history.dbErrSettlementCount += 1;
                    history.interruptionReached = true;
                    if (
                      (point === 'last_step_skipped' || point === 'applied_just_read') &&
                      history.applyGetArrivedCount >= 1
                    ) {
                      history.checkpointReached = true;
                    }
                    if (lastArrivedAnswer) lastArrivedAnswer.blockedWrite = 'settlement';
                    return Promise.reject(
                      Object.assign(new Error(`injected ${interruption}`), { code: '57P01' }),
                    );
                  }
                }
              }
              return store.db.query(sql, params);
            },
          },
        };

        const currentSidecarSteps = (): AppliedStepRecord[] =>
          point === 'during_cancel_409_get' && !history.cancel409GetSeen
            ? []
            : [...history.dispatched];

        const makeState = (opId: string): SidecarOperationState => {
          const steps = currentSidecarSteps();
          const completedFlag =
            point === 'during_cancel_409_get' ? history.cancel409GetSeen : sidecarApplyCompleted;
          const total = history.planSteps.length || 1;
          const st = makeSidecarOperationState({
            operationId: opId,
            phase: sidecarPhase,
            progress: {
              completed: steps.length,
              total,
              ...(history.skipped.length > 0 ? { skipped: history.skipped.length } : {}),
            },
            appliedSteps: steps,
            applyCompleted: completedFlag,
            grantUntil: lastGrant,
          });
          if (sidecarPhase === 'failed') {
            return withSidecarTerminalState(st, {
              phase: 'failed',
              terminalStatus: 'failed',
              error: {
                code: steps.length > 0 ? 'CLOUD_PARTIAL_APPLY' : 'INTERNAL_ERROR',
                message: 'failed on sidecar',
              },
            });
          }
          return st;
        };

        let inRecoveryPhase = false;
        const server = http.createServer((req, res) => {
          const chunks: Buffer[] = [];
          req.on('data', (c: Buffer) => chunks.push(c));
          req.on('end', () => {
            const url = new URL(req.url ?? '/', 'http://127.0.0.1');
            const body = chunks.length
              ? (JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>)
              : {};
            const m =
              /^\/internal\/v1\/operations\/([^/]+)(?:\/(apply|transmit|projection|card-notes|lease|cancel))?$/.exec(
                url.pathname,
              );
            const action = m?.[2] ?? '';
            const send = (status: number, payload: unknown) => {
              history.answersSent.push({ method: req.method ?? 'GET', action, status });
              res.writeHead(status, { 'content-type': 'application/json' });
              res.end(JSON.stringify(payload));
            };
            const drop = () => {
              history.answersSent.push({ method: req.method ?? 'GET', action, status: 0 });
              req.socket.destroy();
            };

            if (req.method === 'GET' && url.pathname === '/health') {
              return send(200, makeSidecarHealthResponse());
            }
            if (dropAll) {
              drop();
              return;
            }
            if (req.method === 'POST' && url.pathname === '/internal/v1/operations') {
              activeOpId = String(body.operationId);
              lastGrant = Number(body.grantUntil ?? lastGrant);
              sidecarPhase = 'preflight_ready';
              return send(202, makeSidecarAcceptedResponse(activeOpId, 'preflight', false, []));
            }
            if (!m?.[1]) return send(404, makeSidecarErrorResponse('NOT_FOUND', 'missing'));
            const opId = decodeURIComponent(m[1]);
            if (return404All && (action === '' || action === 'cancel' || action === 'card-notes')) {
              return send(404, makeSidecarErrorResponse('OPERATION_NOT_FOUND', 'lost'));
            }
            if (req.method === 'GET' && action === '') {
              if (!applySent) {
                return send(
                  200,
                  makeSidecarOperationState({
                    operationId: opId,
                    phase: 'preflight_ready',
                    progress: { completed: 1, total: 1 },
                    grantUntil: lastGrant,
                  }),
                );
              }
              if (inRecoveryPhase) {
                return send(200, makeState(opId));
              }
              if (history.cancel409Seen && !history.cancel409GetSeen) {
                history.cancel409GetSeen = true;
                history.checkpointReached = true;
                if (interruption === 'lost_claim') {
                  history.interruptionReached = true;
                  controller.abort(new Error('Gate job lease was lost'));
                }
                return send(200, makeState(opId));
              }
              const isApplyPollPoint =
                point === 'before_apply' ||
                point === 'after_step_1' ||
                point === 'last_step_skipped' ||
                point === 'applied_just_read';
              if (isApplyPollPoint) {
                const needFirstArrival =
                  point === 'applied_just_read' || point === 'last_step_skipped';
                const canTriggerHere = !needFirstArrival || history.applyGetArrivedCount >= 1;
                if (canTriggerHere) {
                  history.checkpointReached = true;
                  if (interruption === 'sidecar_404') {
                    return404All = true;
                    history.interruptionReached = true;
                    return send(404, makeSidecarErrorResponse('OPERATION_NOT_FOUND', 'lost'));
                  }
                  if (interruption === 'sidecar_unreachable') {
                    dropAll = true;
                    history.interruptionReached = true;
                    fakeNow = lastGrant + 600_000;
                    drop();
                    return;
                  }
                  if (interruption === 'lost_claim') {
                    history.interruptionReached = true;
                    controller.abort(new Error('Gate job lease was lost'));
                    fakeNow = lastGrant + 1_000;
                  }
                  if (interruption === 'api_restart') {
                    crashArm = true;
                    fakeNow =
                      point === 'before_apply' || point === 'after_step_1'
                        ? lastGrant + 1_000
                        : fakeNow;
                  }
                  if (
                    (point === 'before_apply' || point === 'after_step_1') &&
                    interruption === 'db_err_settlement'
                  ) {
                    sidecarPhase = 'failed';
                  }
                }
              }
              return send(200, makeState(opId));
            }
            if (req.method === 'GET' && action === 'projection') {
              const phase = url.searchParams.get('phase') === 'applied' ? 'applied' : 'preflight';
              if (phase === 'preflight') {
                return send(200, makeSidecarProjectionResponse(opId, 'preflight', portalBefore));
              }
              if (
                (point === 'applied_just_read' || point === 'last_step_skipped') &&
                history.applyGetArrivedCount >= 1 &&
                (interruption === 'sidecar_404' ||
                  interruption === 'sidecar_unreachable' ||
                  interruption === 'lost_claim')
              ) {
                history.checkpointReached = true;
                history.interruptionReached = true;
                if (interruption === 'sidecar_404') {
                  return404All = true;
                  return send(404, makeSidecarErrorResponse('OPERATION_NOT_FOUND', 'lost'));
                }
                if (interruption === 'sidecar_unreachable') {
                  dropAll = true;
                  fakeNow = lastGrant + 600_000;
                  drop();
                  return;
                }
                controller.abort(new Error('Gate job lease was lost'));
                return send(409, makeSidecarErrorResponse('PROJECTION_NOT_READY', 'lost claim'));
              }
              if (
                point === 'during_cancel_409_get' ||
                ((point === 'last_step_skipped' || point === 'applied_just_read') &&
                  (interruption === 'db_err_settlement' || interruption === 'api_restart'))
              ) {
                if (interruption === 'api_restart' && point !== 'during_cancel_409_get') {
                  crashArm = true;
                  history.checkpointReached = true;
                }
                return send(409, makeSidecarErrorResponse('PROJECTION_NOT_READY', 'retry cancel'));
              }
              if (point === 'during_projection') {
                history.checkpointReached = true;
                if (interruption === 'sidecar_404') {
                  return404All = true;
                  history.interruptionReached = true;
                  return send(404, makeSidecarErrorResponse('OPERATION_NOT_FOUND', 'lost'));
                }
                if (interruption === 'sidecar_unreachable') {
                  dropAll = true;
                  history.interruptionReached = true;
                  fakeNow = lastGrant + 600_000;
                  drop();
                  return;
                }
                if (interruption === 'lost_claim') {
                  history.interruptionReached = true;
                  controller.abort(new Error('Gate job lease was lost'));
                }
                if (interruption === 'api_restart') {
                  crashArm = true;
                }
                return send(409, makeSidecarErrorResponse('PROJECTION_NOT_READY', 'fail proj'));
              }
              return send(200, makeSidecarProjectionResponse(opId, 'applied', history.portal));
            }
            if (req.method === 'POST' && action === 'lease') {
              lastGrant = Math.max(lastGrant, Number(body.grantUntil ?? lastGrant));
              const st = makeState(opId);
              return send(
                200,
                makeSidecarLeaseResponse(
                  opId,
                  st.phase,
                  lastGrant,
                  st.applyCompleted,
                  st.appliedSteps,
                ),
              );
            }
            if (req.method === 'POST' && action === 'apply') {
              applySent = true;
              lastGrant = Math.max(lastGrant, Number(body.grantUntil ?? lastGrant));
              applyPointExecution((body.steps as CloudStep[]) ?? []);
              if (point === 'before_apply' && interruption === 'lost_claim') {
                history.checkpointReached = true;
                history.interruptionReached = true;
                controller.abort(new Error('Gate job lease was lost'));
              }
              return send(202, makeSidecarAcceptedResponse(opId, 'applying', false, []));
            }
            if (req.method === 'POST' && action === 'card-notes') {
              const phase = applySent ? 'applied' : 'preflight_ready';
              if (phase === 'applied' && point === 'during_post_apply_card_notes') {
                history.checkpointReached = true;
                if (interruption === 'sidecar_404') {
                  return404All = true;
                  history.interruptionReached = true;
                  return send(404, makeSidecarErrorResponse('OPERATION_NOT_FOUND', 'lost'));
                }
                if (interruption === 'sidecar_unreachable') {
                  dropAll = true;
                  history.interruptionReached = true;
                  fakeNow = lastGrant + 600_000;
                  drop();
                  return;
                }
                if (interruption === 'lost_claim') {
                  history.interruptionReached = true;
                  controller.abort(new Error('Gate job lease was lost'));
                }
                if (interruption === 'api_restart') {
                  crashArm = true;
                }
                return send(409, makeSidecarErrorResponse('INVALID_PHASE', 'fail card notes'));
              }
              const steps = currentSidecarSteps();
              const completed = phase === 'applied' ? sidecarApplyCompleted : false;
              return send(202, makeSidecarAcceptedResponse(opId, phase, completed, steps));
            }
            if (req.method === 'GET' && action === 'card-notes') {
              const phase = applySent ? 'applied' : 'preflight_ready';
              const src = phase === 'applied' ? history.portal : portalBefore;
              const steps = currentSidecarSteps();
              const completed = phase === 'applied' ? sidecarApplyCompleted : false;
              return send(
                200,
                makeSidecarCardNotesResponse({
                  operationId: opId,
                  phase,
                  status: 'done',
                  completed: 1,
                  total: 1,
                  grantUntil: lastGrant,
                  applyCompleted: completed,
                  appliedSteps: steps,
                  owners: src.residents
                    .filter((r) => r.cards.length > 0)
                    .map((r) => ({
                      tab: 'resident',
                      directoryCode: r.directoryCode,
                      cards: r.cards,
                    })),
                }),
              );
            }
            if (req.method === 'POST' && action === 'cancel') {
              cancelCount += 1;
              if (point === 'during_cancel_409_get' && cancelCount === 1) {
                history.cancel409Seen = true;
                return send(409, makeSidecarErrorResponse('INVALID_PHASE', 'transitioning'));
              }
              if (point === 'during_cancel_409_get' && history.cancel409GetSeen) {
                if (interruption === 'api_restart') {
                  crashArm = true;
                }
                if (interruption === 'sidecar_404') {
                  return404All = true;
                  history.interruptionReached = true;
                  return send(404, makeSidecarErrorResponse('OPERATION_NOT_FOUND', 'lost'));
                }
                if (interruption === 'sidecar_unreachable') {
                  dropAll = true;
                  history.interruptionReached = true;
                  fakeNow = lastGrant + 600_000;
                  drop();
                  return;
                }
              }
              const st = makeState(opId);
              return send(200, makeSidecarCancelResponse(opId, st.appliedSteps, st.applyCompleted));
            }
            return send(500, makeSidecarErrorResponse('INTERNAL_ERROR', 'unexpected'));
          });
        });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
        const addr = server.address();
        if (!addr || typeof addr === 'string') throw new Error('Expected TCP address');
        const url = `http://127.0.0.1:${addr.port}`;
        try {
          const rawClient = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
          const recordArrival = (rec: RecordedAnswer) => {
            history.answersArrived.push(rec);
            lastArrivedAnswer = rec;
          };
          const recordErr = (method: string, action: string, err: unknown) => {
            if (err instanceof CloudSidecarLostStateError) {
              recordArrival({ method, action, status: 404 });
            } else if (err instanceof CloudSidecarError && err.statusCode) {
              recordArrival({ method, action, status: err.statusCode });
            }
          };
          // Wrap client so `answersArrived` is recorded at the real client boundary (HH-5).
          const client: CloudSidecarClient = Object.assign(
            Object.create(rawClient) as CloudSidecarClient,
            {
              startPreflight: async (
                input: Parameters<CloudSidecarClient['startPreflight']>[0],
              ) => {
                try {
                  const res = await rawClient.startPreflight(input);
                  recordArrival({
                    method: 'POST',
                    action: '',
                    status: 202,
                    phase: res.phase,
                    applyCompleted: res.applyCompleted,
                    appliedSteps: res.appliedSteps,
                  });
                  return res;
                } catch (err) {
                  recordErr('POST', '', err);
                  throw err;
                }
              },
              getOperation: async (opId: string) => {
                try {
                  const res = await rawClient.getOperation(opId);
                  if (applySent && !inRecoveryPhase) history.applyGetArrivedCount += 1;
                  recordArrival({
                    method: 'GET',
                    action: '',
                    status: 200,
                    phase: res.phase,
                    applyCompleted: res.applyCompleted,
                    appliedSteps: res.appliedSteps,
                  });
                  return res;
                } catch (err) {
                  recordErr('GET', '', err);
                  throw err;
                }
              },
              apply: async (opId: string, input: Parameters<CloudSidecarClient['apply']>[1]) => {
                try {
                  const res = await rawClient.apply(opId, input);
                  recordArrival({
                    method: 'POST',
                    action: 'apply',
                    status: 202,
                    phase: res.phase,
                    applyCompleted: res.applyCompleted,
                    appliedSteps: res.appliedSteps,
                  });
                  return res;
                } catch (err) {
                  recordErr('POST', 'apply', err);
                  throw err;
                }
              },
              renewLease: async (
                opId: string,
                grantUntil: number,
                opts?: Parameters<CloudSidecarClient['renewLease']>[2],
              ) => {
                try {
                  const res = await rawClient.renewLease(opId, grantUntil, opts);
                  recordArrival({
                    method: 'POST',
                    action: 'lease',
                    status: 200,
                    phase: res.phase,
                    applyCompleted: res.applyCompleted,
                    appliedSteps: res.appliedSteps,
                  });
                  return res;
                } catch (err) {
                  recordErr('POST', 'lease', err);
                  throw err;
                }
              },
              startCardNotes: async (
                opId: string,
                phase: Parameters<CloudSidecarClient['startCardNotes']>[1],
                owners: Parameters<CloudSidecarClient['startCardNotes']>[2],
                ownerTimeoutMs: number,
                grantUntil: number,
                opts?: Parameters<CloudSidecarClient['startCardNotes']>[5],
              ) => {
                try {
                  const res = await rawClient.startCardNotes(
                    opId,
                    phase,
                    owners,
                    ownerTimeoutMs,
                    grantUntil,
                    opts,
                  );
                  recordArrival({
                    method: 'POST',
                    action: 'card-notes',
                    status: 202,
                    phase: res.phase,
                    applyCompleted: res.applyCompleted,
                    appliedSteps: res.appliedSteps,
                  });
                  return res;
                } catch (err) {
                  recordErr('POST', 'card-notes', err);
                  throw err;
                }
              },
              getCardNotes: async (
                opId: string,
                phase: Parameters<CloudSidecarClient['getCardNotes']>[1],
                opts?: Parameters<CloudSidecarClient['getCardNotes']>[2],
              ) => {
                try {
                  const res = await rawClient.getCardNotes(opId, phase, opts);
                  recordArrival({
                    method: 'GET',
                    action: 'card-notes',
                    status: 200,
                    phase: res.phase,
                    applyCompleted: res.applyCompleted,
                    appliedSteps: res.appliedSteps,
                  });
                  return res;
                } catch (err) {
                  recordErr('GET', 'card-notes', err);
                  throw err;
                }
              },
              cancel: async (opId: string) => {
                try {
                  const res = await rawClient.cancel(opId);
                  recordArrival({
                    method: 'POST',
                    action: 'cancel',
                    status: 200,
                    phase: res.phase,
                    applyCompleted: res.applyCompleted,
                    appliedSteps: res.appliedSteps,
                  });
                  return res;
                } catch (err) {
                  recordErr('POST', 'cancel', err);
                  throw err;
                }
              },
            },
          );

          const transport = createDkCloudOverlayTransport(gate, makeDummyInner(), {
            config: makeCloudConfig(url),
            store: rowStore,
            client,
            decodeWorking: decodeS30,
            vocab: CAPTURED_VOCAB,
            pollIntervalMs: 1,
            now: () => fakeNow,
          });
          const plan = await transport.planSend({
            store,
            phone: GATE_PHONE,
            caps: CLOUD_CAPS,
            prefs: {},
            prepareSend,
            decodeWorking: decodeS30,
          });
          await assert.rejects(() =>
            transport.push(dummyReq, {
              files: plan.files,
              plan,
              actor: 'admin',
              forceOverwrite: true,
              signal: controller.signal,
            }),
          );

          assert.equal(
            history.checkpointReached,
            true,
            `${key}${defensiveTag}: named checkpoint was never reached`,
          );
          assert.equal(
            history.interruptionReached,
            true,
            `${key}${defensiveTag}: named interruption never triggered`,
          );

          const loadRow = () =>
            one<{
              operation_id: string;
              status: string;
              transfer_mode: string | null;
              force_overwrite: boolean;
              account_fence_until: Date;
              prepared_at: Date;
              base_mode: number | null;
              working_mode: number | null;
              non_binary_intent: Record<string, unknown>;
              step_plan: CloudStep[];
              applied_steps: AppliedStepRecord[];
              carried_notes: Record<string, unknown>;
              before_chain_tracker: Record<string, unknown>;
              apply_completed: boolean;
              evidence_complete: boolean;
              transmit_completed: boolean;
              data_comm_session_id: string | null;
              error_code: string | null;
              error_detail: Record<string, unknown> | null;
            }>(
              store,
              `SELECT operation_id, status, transfer_mode, force_overwrite, account_fence_until,
                      prepared_at, base_mode, working_mode, non_binary_intent, step_plan,
                      applied_steps, carried_notes, before_chain_tracker, apply_completed,
                      evidence_complete, transmit_completed, data_comm_session_id, error_code,
                      error_detail
               FROM gate_cloud_operations WHERE phone = $1 ORDER BY created_at DESC LIMIT 1`,
              [GATE_PHONE],
            );

          if (interruption === 'api_restart') {
            inRecoveryPhase = true;
            const rowBefore = must(await getCloudOperation(store, activeOpId));
            await recoverCloudOperation({
              store,
              operation: rowBefore,
              client,
              now: () => fakeNow,
              pollIntervalMs: 1,
              retireTrackerZeroSent: (tx, id) => retireTrackerZeroSent(tx, GATE_PHONE, id),
              verifyWithSoapPull: async () => {},
            });
          }

          let row = must(await loadRow());
          const exp = deriveExpected(history, point, interruption);

          assert.equal(
            row.status,
            exp.status,
            `${key}${defensiveTag}: exact status mismatch (got ${row.status}, expected ${exp.status})`,
          );
          assert.deepEqual(
            row.applied_steps.map((s) => ({ stepId: s.stepId, status: s.status })),
            exp.steps.map((s) => ({ stepId: s.stepId, status: s.status })),
            `${key}${defensiveTag}: exact applied_steps mismatch; answers=${JSON.stringify(history.answersArrived)}`,
          );
          assert.equal(
            row.apply_completed,
            exp.applyCompleted,
            `${key}${defensiveTag}: exact apply_completed mismatch`,
          );
          assert.equal(
            row.evidence_complete,
            exp.evidenceComplete,
            `${key}${defensiveTag}: exact evidence_complete mismatch`,
          );
          if (exp.staysActive) {
            // HH-5/II-8: recover rows left active by DB errors and verify exact recovered state!
            assert.equal(row.error_code, null, `${key}${defensiveTag}: active row has error_code`);
            inRecoveryPhase = true;
            const recStartLen = history.answersArrived.length;
            const rowBefore = must(await getCloudOperation(store, row.operation_id));
            await recoverCloudOperation({
              store,
              operation: rowBefore,
              client,
              now: () => lastGrant + 600_000,
              pollIntervalMs: 1,
              retireTrackerZeroSent: (tx, id) => retireTrackerZeroSent(tx, GATE_PHONE, id),
              verifyWithSoapPull: async () => {},
            });
            row = must(await loadRow());
            const recExp = deriveRecoveryExpected(
              rowBefore,
              history.answersArrived.slice(recStartLen),
            );
            assert.equal(
              row.status,
              recExp.status,
              `${key}${defensiveTag}: exact recovered status mismatch`,
            );
            assert.deepEqual(
              row.applied_steps.map((s) => ({ stepId: s.stepId, status: s.status })),
              recExp.steps.map((s) => ({ stepId: s.stepId, status: s.status })),
              `${key}${defensiveTag}: exact recovered applied_steps mismatch`,
            );
            assert.equal(
              row.apply_completed,
              recExp.applyCompleted,
              `${key}${defensiveTag}: exact recovered apply_completed mismatch`,
            );
            assert.equal(
              row.evidence_complete,
              recExp.evidenceComplete,
              `${key}${defensiveTag}: exact recovered evidence_complete mismatch`,
            );
            assert.equal(
              row.error_code,
              recExp.errorCode,
              `${key}${defensiveTag}: exact recovered error_code mismatch`,
            );
          } else {
            assert.ok(
              row.error_code !== null,
              `${key}${defensiveTag}: settled row must record error_code`,
            );
          }

          const savedOpFiles = (
            await store.db.query(
              `SELECT role, name, data FROM gate_cloud_operation_files WHERE operation_id = $1`,
              [row.operation_id],
            )
          ).rows as Array<{ role: string; name: string; data: Buffer }>;

          await withFakeSidecar(history.portal, async (retryUrl, retryFake) => {
            // II-8: execute the retry's actual submitted plan instead of hardcoding portalAfterFull.
            retryFake.onApply = (steps, preflight) => steps.reduce(executeStepOnPortal, preflight);
            const retryClient = createCloudSidecarClient({
              sidecarUrl: retryUrl,
              sidecarToken: TEST_TOKEN,
            });
            const retryTransport = createDkCloudOverlayTransport(gate, makeDummyInner(), {
              config: makeCloudConfig(retryUrl),
              store,
              client: retryClient,
              decodeWorking: decodeS30,
              vocab: CAPTURED_VOCAB,
              pollIntervalMs: 1,
            });
            const retryPlan = await retryTransport.planSend({
              store,
              phone: GATE_PHONE,
              caps: CLOUD_CAPS,
              prefs: {},
              prepareSend,
              decodeWorking: decodeS30,
            });
            const retryRes = await retryTransport.push(dummyReq, {
              files: retryPlan.files,
              plan: retryPlan,
              actor: 'admin',
              forceOverwrite: point === 'before_apply',
            });
            assert.equal(
              retryRes.status,
              'Complete',
              `${key}${defensiveTag}: retry against actual portal must succeed`,
            );
          });

          if (!exp.checkRestored003Overwrite) continue;
          await run(store, 'DELETE FROM gate_cloud_operations WHERE phone = $1', [GATE_PHONE]);
          await run(store, 'DELETE FROM managed_gates WHERE phone = $1', [GATE_PHONE]);
          const gateOv = await seedCloudGate(store, baseFiles);
          await saveCacheFiles(store, GATE_PHONE, workFiles, 255);
          await run(
            store,
            `INSERT INTO gate_cloud_operations (
               operation_id, phone, account_lock_key, entry_system_id, status, transfer_mode,
               force_overwrite, account_fence_until, prepared_at, actor, job_origin, base_mode,
               working_mode, non_binary_intent, step_plan, applied_steps, carried_notes,
               before_chain_tracker, apply_completed, evidence_complete, transmit_completed,
               data_comm_session_id, error_code, error_detail
             ) VALUES (
               $1, $2, $3, $4, $5, $6,
               $7, $8, $9, 'admin', 'manual', $10,
               $11, $12::jsonb, $13::jsonb, $14::jsonb, $15::jsonb,
               $16::jsonb, $17, $18, $19,
               $20, $21, $22::jsonb
             )`,
            [
              row.operation_id,
              GATE_PHONE,
              ACCOUNT_KEY,
              ENTRY_ID,
              row.status,
              row.transfer_mode,
              row.force_overwrite,
              row.account_fence_until,
              row.prepared_at,
              row.base_mode,
              row.working_mode,
              JSON.stringify(row.non_binary_intent),
              JSON.stringify(row.step_plan),
              JSON.stringify(row.applied_steps),
              JSON.stringify(row.carried_notes),
              JSON.stringify(row.before_chain_tracker),
              row.apply_completed,
              row.evidence_complete,
              row.transmit_completed,
              row.data_comm_session_id,
              row.error_code,
              row.error_detail ? JSON.stringify(row.error_detail) : null,
            ],
          );
          for (const f of savedOpFiles) {
            await run(
              store,
              `INSERT INTO gate_cloud_operation_files (operation_id, role, name, data)
               VALUES ($1, $2, $3, $4)`,
              [row.operation_id, f.role, f.name, f.data],
            );
          }
          await withFakeSidecar(portalWith003Restored, async (ovUrl) => {
            const ovClient = createCloudSidecarClient({
              sidecarUrl: ovUrl,
              sidecarToken: TEST_TOKEN,
            });
            const ovTransport = createDkCloudOverlayTransport(gateOv, makeDummyInner(), {
              config: makeCloudConfig(ovUrl),
              store,
              client: ovClient,
              decodeWorking: decodeS30,
              vocab: CAPTURED_VOCAB,
              pollIntervalMs: 1,
            });
            const ovPlan = await ovTransport.planSend({
              store,
              phone: GATE_PHONE,
              caps: CLOUD_CAPS,
              prefs: {},
              prepareSend,
              decodeWorking: decodeS30,
            });
            await assert.rejects(
              () =>
                ovTransport.push(dummyReq, {
                  files: ovPlan.files,
                  plan: ovPlan,
                  actor: 'admin',
                }),
              (err: unknown) =>
                err instanceof DkCloudOperationError &&
                err.code === 'CLOUD_STATE_CONFLICT' &&
                err.recovery === 'overwrite',
              `${key}${defensiveTag}: restored 003 after completed apply must require overwrite`,
            );
          });
        } finally {
          server.close();
        }
      }
    }

    assert.equal(executedRows, POINTS.length * INTERRUPTIONS.length - EXCLUDED.size);
  }),
);

test(
  'GG-3: apply finishes between GET and /lease answer, then sidecar 404s; stored applied_steps is complete',
  withStore(async (store) => {
    const baseBufs = makeSynthBuffers();
    baseBufs.cards.fill(0xff);
    writeResidentEntry(baseBufs, 0, {
      code: '101',
      name: 'ALICE',
      phone: '5550100',
      sec: 1,
      elev: 1,
      cards: [101],
    });
    const workBufs = cloneBuffers(baseBufs);
    workBufs.cards.fill(0xff);
    writeResidentEntry(workBufs, 0, {
      code: '101',
      name: 'ALICE',
      phone: '5550100',
      sec: 1,
      elev: 1,
      cards: [202],
    });
    const baseFiles = buffersToFiles(baseBufs);
    const workFiles = buffersToFiles(workBufs);
    const portalStart = makeSynthPortal({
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
            cards: [{ device: '00101', notes: '' }],
          }),
        ],
      },
    });
    await run(store, 'DELETE FROM gate_cloud_operations WHERE phone = $1', [GATE_PHONE]);
    await run(store, 'DELETE FROM managed_gates WHERE phone = $1', [GATE_PHONE]);
    const gate = await seedCloudGate(store, baseFiles);
    await saveCacheFiles(store, GATE_PHONE, workFiles, 255);

    const t0 = 1_800_000_000_000;
    let fakeNow = t0;
    let capturedSteps: CloudStep[] = [];
    let getCount = 0;
    let leaseSeen = false;
    let lost = false;

    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        const body = chunks.length
          ? (JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>)
          : {};
        const send = (status: number, payload: unknown) => {
          assertMatchesContractResponse(
            req.method ?? 'GET',
            `${url.pathname}${url.search}`,
            status,
            payload,
          );
          res.writeHead(status, { 'content-type': 'application/json' });
          res.end(JSON.stringify(payload));
        };
        if (req.method === 'GET' && url.pathname === '/health') {
          return send(200, makeSidecarHealthResponse());
        }
        if (req.method === 'POST' && url.pathname === '/internal/v1/operations') {
          return send(
            202,
            makeSidecarAcceptedResponse(String(body.operationId), 'preflight', false, []),
          );
        }
        const m =
          /^\/internal\/v1\/operations\/([^/]+)(?:\/(apply|projection|lease|cancel|card-notes))?$/.exec(
            url.pathname,
          );
        if (!m?.[1]) return send(404, makeSidecarErrorResponse('NOT_FOUND', 'missing'));
        const opId = decodeURIComponent(m[1]);
        const action = m[2];
        if (lost) {
          return send(404, makeSidecarErrorResponse('OPERATION_NOT_FOUND', 'gone'));
        }
        if (req.method === 'GET' && action === 'projection') {
          return send(200, makeSidecarProjectionResponse(opId, 'preflight', portalStart));
        }
        if (req.method === 'POST' && action === 'card-notes') {
          return send(202, makeSidecarAcceptedResponse(opId, 'preflight_ready', false, []));
        }
        if (req.method === 'GET' && action === 'card-notes') {
          return send(
            200,
            makeSidecarCardNotesResponse({
              operationId: opId,
              phase: 'preflight_ready',
              status: 'done',
              completed: 1,
              total: 1,
              grantUntil: t0 + 300_000,
              owners: [],
            }),
          );
        }
        if (req.method === 'POST' && action === 'apply') {
          capturedSteps = (body.steps as CloudStep[]) ?? [];
          assert.equal(capturedSteps.length, 2, 'expected delete_device + add_device');
          return send(202, makeSidecarAcceptedResponse(opId, 'applying', false, []));
        }
        if (req.method === 'GET' && !action) {
          if (capturedSteps.length === 0) {
            return send(
              200,
              makeSidecarOperationState({
                operationId: opId,
                phase: 'preflight_ready',
                progress: { completed: 1, total: 1 },
                grantUntil: t0 + 300_000,
              }),
            );
          }
          getCount += 1;
          if (getCount === 1) {
            // Advance clock inside the renew window (above 0 left, below renewThresholdMs).
            fakeNow = t0 + 1_000;
            return send(
              200,
              makeSidecarOperationState({
                operationId: opId,
                phase: 'applying',
                progress: { completed: 1, total: 2 },
                appliedSteps: [
                  {
                    stepId: must(capturedSteps[0]).stepId,
                    kind: must(capturedSteps[0]).kind,
                    status: 'applied',
                    at: new Date(t0).toISOString(),
                  },
                ],
                applyCompleted: false,
                // Low reported grantUntil (< renewThresholdMs left) triggers POST /lease immediately.
                grantUntil: t0 + 2_000,
              }),
            );
          }
          lost = true;
          return send(404, makeSidecarErrorResponse('OPERATION_NOT_FOUND', 'gone'));
        }
        if (req.method === 'POST' && action === 'lease') {
          leaseSeen = true;
          const allSteps: AppliedStepRecord[] = capturedSteps.map((s, i) => ({
            stepId: s.stepId,
            kind: s.kind,
            status: 'applied',
            at: new Date(t0 + i * 1000).toISOString(),
          }));
          return send(
            200,
            makeSidecarLeaseResponse(opId, 'applied', Number(body.grantUntil), true, allSteps),
          );
        }
        return send(404, makeSidecarErrorResponse('OPERATION_NOT_FOUND', 'gone'));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected TCP address');
    try {
      const url = `http://127.0.0.1:${addr.port}`;
      const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
      const transport = createDkCloudOverlayTransport(gate, makeDummyInner(), {
        config: makeCloudConfig(url),
        store,
        client,
        decodeWorking: decodeS30,
        vocab: CAPTURED_VOCAB,
        pollIntervalMs: 1,
        now: () => fakeNow,
      });
      const plan = await transport.planSend({
        store,
        phone: GATE_PHONE,
        caps: CLOUD_CAPS,
        prefs: {},
        prepareSend,
        decodeWorking: decodeS30,
      });
      let pushErr: unknown;
      try {
        await transport.push(dummyReq, { files: plan.files, plan, actor: 'admin' });
      } catch (err) {
        pushErr = err;
      }
      assert.ok(pushErr, 'push must reject after sidecar 404');
      assert.equal(leaseSeen, true, 'POST /lease must have fired between GET and 404');
      assert.equal(lost, true, 'sidecar must have returned 404 after /lease');
      assert.ok(
        pushErr instanceof DkCloudOperationError,
        `expected DkCloudOperationError, got: ${pushErr instanceof Error ? pushErr.message : typeof pushErr}`,
      );

      const op = must(
        await one<{
          status: string;
          apply_completed: boolean;
          evidence_complete: boolean;
          applied_steps: AppliedStepRecord[];
        }>(
          store,
          `SELECT status, apply_completed, evidence_complete, applied_steps
           FROM gate_cloud_operations WHERE phone = $1 ORDER BY created_at DESC LIMIT 1`,
          [GATE_PHONE],
        ),
      );
      assert.equal(op.status, 'partial_apply');
      assert.equal(op.apply_completed, true);
      assert.equal(op.evidence_complete, true);
      assert.deepEqual(
        op.applied_steps.map((s) => ({ stepId: s.stepId, status: s.status })),
        capturedSteps.map((s) => ({ stepId: s.stepId, status: 'applied' })),
      );
    } finally {
      server.close();
    }
  }),
);

test(
  'HH-1 (Astra R3-1): partial /lease and repeated /apply persist newly reported steps while still applying; restored resident 003 requires overwrite after 404',
  withStore(async (store) => {
    for (const source of ['lease', 'repeat_apply'] as const) {
      const baseBufs = makeSynthBuffers();
      baseBufs.cards.fill(0xff);
      writeResidentEntry(baseBufs, 0, {
        code: '101',
        name: 'ALICE',
        phone: '5550100',
        sec: 1,
        elev: 1,
        cards: [],
      });
      const workBufs = cloneBuffers(baseBufs);
      writeResidentEntry(workBufs, 0, {
        code: '101',
        name: 'ALICE',
        phone: '5550199',
        sec: 1,
        elev: 1,
        cards: [],
      });
      const baseFiles = buffersToFiles(baseBufs);
      const workFiles = buffersToFiles(workBufs);
      const makePortal = (codes: string[]) =>
        makeSynthPortal({
          overrides: {
            residents: codes.map((code) =>
              makePortalResident({
                id: `res-${code}`,
                directoryCode: code,
                name: code === '101' ? 'ALICE' : `EXTRA${code}`,
                areaCode: '',
                phone: '555-0100',
                entryCode: '',
                securityLevel: '01',
                elevatorRefno: '1',
                cards: [],
              }),
            ),
          },
        });
      const portalStart = makePortal(['101', '002', '003', '004']);
      const portalWith003Restored = makePortal(['101', '003', '004']);

      await run(store, 'DELETE FROM gate_cloud_operations WHERE phone = $1', [GATE_PHONE]);
      await run(store, 'DELETE FROM managed_gates WHERE phone = $1', [GATE_PHONE]);
      const gate = await seedCloudGate(store, baseFiles);
      await saveCacheFiles(store, GATE_PHONE, workFiles, 255);

      const t0 = 1_800_000_000_000;
      let fakeNow = t0;
      let capturedSteps: CloudStep[] = [];
      let applyCalls = 0;
      let applyGetCount = 0;
      let sourceFired = false;
      let lost = false;

      const server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          const url = new URL(req.url ?? '/', 'http://127.0.0.1');
          const body = chunks.length
            ? (JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>)
            : {};
          const send = (status: number, payload: unknown) => {
            assertMatchesContractResponse(
              req.method ?? 'GET',
              `${url.pathname}${url.search}`,
              status,
              payload,
            );
            res.writeHead(status, { 'content-type': 'application/json' });
            res.end(JSON.stringify(payload));
          };
          if (req.method === 'GET' && url.pathname === '/health') {
            return send(200, makeSidecarHealthResponse());
          }
          if (req.method === 'POST' && url.pathname === '/internal/v1/operations') {
            return send(
              202,
              makeSidecarAcceptedResponse(String(body.operationId), 'preflight', false, []),
            );
          }
          const m =
            /^\/internal\/v1\/operations\/([^/]+)(?:\/(apply|projection|lease|cancel|card-notes))?$/.exec(
              url.pathname,
            );
          if (!m?.[1]) return send(404, makeSidecarErrorResponse('NOT_FOUND', 'missing'));
          const opId = decodeURIComponent(m[1]);
          const action = m[2];
          if (lost) {
            return send(404, makeSidecarErrorResponse('OPERATION_NOT_FOUND', 'gone'));
          }
          if (req.method === 'GET' && action === 'projection') {
            return send(200, makeSidecarProjectionResponse(opId, 'preflight', portalStart));
          }
          if (req.method === 'POST' && action === 'apply') {
            applyCalls += 1;
            capturedSteps = (body.steps as CloudStep[]) ?? [];
            assert.ok(
              capturedSteps.length >= 3,
              'expected >= 3 steps (deletes 002/003/004 + update 101)',
            );
            if (source === 'repeat_apply') {
              // Simulate lost first 202 so client retries POST /apply idempotently.
              if (applyCalls === 1) {
                req.socket.destroy();
                return;
              }
              sourceFired = true;
              const twoSteps: AppliedStepRecord[] = [0, 1].map((i) => ({
                stepId: must(capturedSteps[i]).stepId,
                kind: must(capturedSteps[i]).kind,
                status: 'applied',
                at: new Date(t0 + i * 1000).toISOString(),
              }));
              return send(202, makeSidecarAcceptedResponse(opId, 'applying', false, twoSteps));
            }
            return send(202, makeSidecarAcceptedResponse(opId, 'applying', false, []));
          }
          if (req.method === 'GET' && !action) {
            if (capturedSteps.length === 0) {
              return send(
                200,
                makeSidecarOperationState({
                  operationId: opId,
                  phase: 'preflight_ready',
                  progress: { completed: 1, total: 1 },
                  grantUntil: t0 + 300_000,
                }),
              );
            }
            applyGetCount += 1;
            if (source === 'lease' && applyGetCount === 1) {
              fakeNow = t0 + 1_000;
              return send(
                200,
                makeSidecarOperationState({
                  operationId: opId,
                  phase: 'applying',
                  progress: { completed: 1, total: 3 },
                  appliedSteps: [
                    {
                      stepId: must(capturedSteps[0]).stepId,
                      kind: must(capturedSteps[0]).kind,
                      status: 'applied',
                      at: new Date(t0).toISOString(),
                    },
                  ],
                  applyCompleted: false,
                  grantUntil: t0 + 2_000,
                }),
              );
            }
            lost = true;
            return send(404, makeSidecarErrorResponse('OPERATION_NOT_FOUND', 'gone'));
          }
          if (req.method === 'POST' && action === 'lease') {
            sourceFired = true;
            // Still applying (applyCompleted: false), reporting steps 0 and 1 of 3.
            const twoSteps: AppliedStepRecord[] = [0, 1].map((i) => ({
              stepId: must(capturedSteps[i]).stepId,
              kind: must(capturedSteps[i]).kind,
              status: 'applied',
              at: new Date(t0 + i * 1000).toISOString(),
            }));
            return send(
              200,
              makeSidecarLeaseResponse(opId, 'applying', Number(body.grantUntil), false, twoSteps),
            );
          }
          return send(404, makeSidecarErrorResponse('OPERATION_NOT_FOUND', 'gone'));
        });
      });
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
      const addr = server.address();
      if (!addr || typeof addr === 'string') throw new Error('Expected TCP address');
      try {
        const url = `http://127.0.0.1:${addr.port}`;
        const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
        const transport = createDkCloudOverlayTransport(gate, makeDummyInner(), {
          config: makeCloudConfig(url),
          store,
          client,
          decodeWorking: decodeS30,
          vocab: CAPTURED_VOCAB,
          pollIntervalMs: 1,
          now: () => fakeNow,
        });
        const plan = await transport.planSend({
          store,
          phone: GATE_PHONE,
          caps: CLOUD_CAPS,
          prefs: {},
          prepareSend,
          decodeWorking: decodeS30,
        });
        await assert.rejects(
          () =>
            transport.push(dummyReq, {
              files: plan.files,
              plan,
              actor: 'admin',
              forceOverwrite: true,
            }),
          (err: unknown) => err instanceof DkCloudOperationError,
        );
        assert.equal(sourceFired, true, `${source}: partial source response must have fired`);
        assert.equal(lost, true, `${source}: sidecar must have returned 404 afterward`);

        const op = must(
          await one<{
            status: string;
            apply_completed: boolean;
            evidence_complete: boolean;
            applied_steps: AppliedStepRecord[];
          }>(
            store,
            `SELECT status, apply_completed, evidence_complete, applied_steps
             FROM gate_cloud_operations WHERE phone = $1 ORDER BY created_at DESC LIMIT 1`,
            [GATE_PHONE],
          ),
        );
        assert.equal(op.status, 'partial_apply', `${source}: expected partial_apply`);
        assert.equal(op.apply_completed, false, `${source}: apply was NOT completed`);
        assert.equal(op.evidence_complete, false, `${source}: sidecar 404 lost evidence`);
        assert.deepEqual(
          op.applied_steps.map((s) => ({ stepId: s.stepId, status: s.status })),
          [0, 1].map((i) => ({ stepId: must(capturedSteps[i]).stepId, status: 'applied' })),
          `${source}: both confirmed partial steps must survive 404`,
        );

        // Resident 003 (step 1) was deleted and then restored externally; retry MUST require overwrite.
        await withFakeSidecar(portalWith003Restored, async (retryUrl) => {
          const retryClient = createCloudSidecarClient({
            sidecarUrl: retryUrl,
            sidecarToken: TEST_TOKEN,
          });
          const retryTransport = createDkCloudOverlayTransport(gate, makeDummyInner(), {
            config: makeCloudConfig(retryUrl),
            store,
            client: retryClient,
            decodeWorking: decodeS30,
            vocab: CAPTURED_VOCAB,
            pollIntervalMs: 1,
          });
          const retryPlan = await retryTransport.planSend({
            store,
            phone: GATE_PHONE,
            caps: CLOUD_CAPS,
            prefs: {},
            prepareSend,
            decodeWorking: decodeS30,
          });
          await assert.rejects(
            () =>
              retryTransport.push(dummyReq, {
                files: retryPlan.files,
                plan: retryPlan,
                actor: 'admin',
              }),
            (err: unknown) =>
              err instanceof DkCloudOperationError &&
              err.code === 'CLOUD_STATE_CONFLICT' &&
              err.recovery === 'overwrite',
            `${source}: restored resident 003 must require overwrite`,
          );
        });
      } finally {
        server.close();
      }
    }
  }),
);

test(
  'HH-1 (Astra R3-5): already-persisted apply_completed is written strictly once even when post-apply card-notes fails and cancels',
  withStore(async (store) => {
    const baseBufs = makeSynthBuffers();
    baseBufs.cards.fill(0xff);
    writeResidentEntry(baseBufs, 0, {
      code: '101',
      name: 'ALICE',
      phone: '5550100',
      sec: 1,
      elev: 1,
      cards: [101],
    });
    const workBufs = cloneBuffers(baseBufs);
    workBufs.cards.fill(0xff);
    writeResidentEntry(workBufs, 0, {
      code: '101',
      name: 'ALICE',
      phone: '5550100',
      sec: 1,
      elev: 1,
      cards: [202],
    });
    const baseFiles = buffersToFiles(baseBufs);
    const workFiles = buffersToFiles(workBufs);
    const portalStart = makeSynthPortal({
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
            cards: [{ device: '00101', notes: 'keep' }],
          }),
        ],
      },
    });
    const portalAfter = makeSynthPortal({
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
            cards: [{ device: '00202', notes: 'keep' }],
          }),
        ],
      },
    });
    await run(store, 'DELETE FROM gate_cloud_operations WHERE phone = $1', [GATE_PHONE]);
    await run(store, 'DELETE FROM managed_gates WHERE phone = $1', [GATE_PHONE]);
    const gate = await seedCloudGate(store, baseFiles);
    await saveCacheFiles(store, GATE_PHONE, workFiles, 255);

    let applyCompletedWrites = 0;
    const origQuery = store.db.query.bind(store.db);
    const countingStore: Store = {
      ...store,
      db: {
        ...store.db,
        query: (sql, params) => {
          if (
            typeof sql === 'string' &&
            sql.includes('UPDATE gate_cloud_operations') &&
            sql.includes('apply_completed = TRUE') &&
            sql.includes("status = 'applying'") &&
            !sql.includes("SET status = 'partial_apply'")
          ) {
            applyCompletedWrites += 1;
          }
          return origQuery(sql, params);
        },
      },
    };

    let applySent = false;
    let appliedSteps: AppliedStepRecord[] = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        const body = chunks.length
          ? (JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>)
          : {};
        const send = (status: number, payload: unknown) => {
          res.writeHead(status, { 'content-type': 'application/json' });
          res.end(JSON.stringify(payload));
        };
        if (req.method === 'GET' && url.pathname === '/health') {
          return send(200, makeSidecarHealthResponse());
        }
        if (req.method === 'POST' && url.pathname === '/internal/v1/operations') {
          return send(
            202,
            makeSidecarAcceptedResponse(String(body.operationId), 'preflight', false, []),
          );
        }
        const m =
          /^\/internal\/v1\/operations\/([^/]+)(?:\/(apply|projection|lease|cancel|card-notes))?$/.exec(
            url.pathname,
          );
        if (!m?.[1]) return send(404, makeSidecarErrorResponse('NOT_FOUND', 'missing'));
        const opId = decodeURIComponent(m[1]);
        const action = m[2];
        if (req.method === 'GET' && action === 'projection') {
          const phase = url.searchParams.get('phase') === 'applied' ? 'applied' : 'preflight';
          return send(
            200,
            makeSidecarProjectionResponse(
              opId,
              phase,
              phase === 'applied' ? portalAfter : portalStart,
            ),
          );
        }
        if (req.method === 'POST' && action === 'card-notes') {
          if (applySent) {
            return send(409, makeSidecarErrorResponse('INVALID_PHASE', 'notes failed'));
          }
          return send(202, makeSidecarAcceptedResponse(opId, 'preflight_ready', false, []));
        }
        if (req.method === 'GET' && action === 'card-notes') {
          return send(
            200,
            makeSidecarCardNotesResponse({
              operationId: opId,
              phase: 'preflight_ready',
              status: 'done',
              completed: 1,
              total: 1,
              grantUntil: Date.now() + 300_000,
              owners: [],
            }),
          );
        }
        if (req.method === 'POST' && action === 'apply') {
          applySent = true;
          const steps = (body.steps as CloudStep[]) ?? [];
          appliedSteps = steps.map((s) => ({
            stepId: s.stepId,
            kind: s.kind,
            status: 'applied',
            at: new Date().toISOString(),
          }));
          return send(202, makeSidecarAcceptedResponse(opId, 'applying', false, []));
        }
        if (req.method === 'GET' && !action) {
          return send(
            200,
            makeSidecarOperationState({
              operationId: opId,
              phase: applySent ? 'applied' : 'preflight_ready',
              progress: {
                completed: applySent ? appliedSteps.length : 1,
                total: applySent ? appliedSteps.length : 1,
              },
              appliedSteps: applySent ? appliedSteps : [],
              applyCompleted: applySent,
              grantUntil: Date.now() + 300_000,
            }),
          );
        }
        if (req.method === 'POST' && action === 'cancel') {
          return send(200, makeSidecarCancelResponse(opId, appliedSteps, true));
        }
        return send(404, makeSidecarErrorResponse('OPERATION_NOT_FOUND', 'gone'));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected TCP address');
    try {
      const url = `http://127.0.0.1:${addr.port}`;
      const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
      const transport = createDkCloudOverlayTransport(gate, makeDummyInner(), {
        config: makeCloudConfig(url),
        store: countingStore,
        client,
        decodeWorking: decodeS30,
        vocab: CAPTURED_VOCAB,
        pollIntervalMs: 1,
      });
      const plan = await transport.planSend({
        store,
        phone: GATE_PHONE,
        caps: CLOUD_CAPS,
        prefs: {},
        prepareSend,
        decodeWorking: decodeS30,
      });
      await assert.rejects(() =>
        transport.push(dummyReq, { files: plan.files, plan, actor: 'admin' }),
      );
      assert.equal(
        applyCompletedWrites,
        1,
        'recordApplyCompleted must be issued exactly once (never re-written during failed card-notes/cancel)',
      );
    } finally {
      server.close();
    }
  }),
);

test(
  'II-5: cancel-409 handler lets non-SQLSTATE DB errors escape instead of swallowing them as sidecar failures',
  withStore(async (store) => {
    const baseBufs = makeSynthBuffers();
    baseBufs.cards.fill(0xff);
    writeResidentEntry(baseBufs, 0, {
      code: '101',
      name: 'ALICE',
      phone: '5550100',
      sec: 1,
      elev: 1,
      cards: [],
    });
    const workBufs = cloneBuffers(baseBufs);
    writeResidentEntry(workBufs, 0, {
      code: '101',
      name: 'ALICE',
      phone: '5550199',
      sec: 1,
      elev: 1,
      cards: [],
    });
    const baseFiles = buffersToFiles(baseBufs);
    const workFiles = buffersToFiles(workBufs);
    const portalStart = makeSynthPortal({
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
            cards: [],
          }),
        ],
      },
    });
    await run(store, 'DELETE FROM gate_cloud_operations WHERE phone = $1', [GATE_PHONE]);
    await run(store, 'DELETE FROM managed_gates WHERE phone = $1', [GATE_PHONE]);
    const gate = await seedCloudGate(store, baseFiles);
    await saveCacheFiles(store, GATE_PHONE, workFiles, 255);

    let cancel409Fired = false;
    let dbFaultFired = false;
    const origQuery = store.db.query.bind(store.db);
    const faultStore: Store = {
      ...store,
      db: {
        ...store.db,
        query: (sql, params) => {
          if (
            cancel409Fired &&
            !dbFaultFired &&
            typeof sql === 'string' &&
            sql.includes('UPDATE gate_cloud_operations') &&
            sql.includes('applied_steps = $2::jsonb')
          ) {
            dbFaultFired = true;
            // Non-SQLSTATE error (like pool timeout / ECONNRESET without Postgres code).
            return Promise.reject(new Error('pool connection timeout'));
          }
          return origQuery(sql, params);
        },
      },
    };
    let capturedSteps: CloudStep[] = [];
    let cancelCount = 0;
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        const body = chunks.length
          ? (JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>)
          : {};
        const send = (status: number, payload: unknown) => {
          res.writeHead(status, { 'content-type': 'application/json' });
          res.end(JSON.stringify(payload));
        };
        if (req.method === 'GET' && url.pathname === '/health') {
          return send(200, makeSidecarHealthResponse());
        }
        if (req.method === 'POST' && url.pathname === '/internal/v1/operations') {
          return send(
            202,
            makeSidecarAcceptedResponse(String(body.operationId), 'preflight', false, []),
          );
        }
        const m =
          /^\/internal\/v1\/operations\/([^/]+)(?:\/(apply|projection|cancel|card-notes|lease))?$/.exec(
            url.pathname,
          );
        if (!m?.[1]) return send(404, makeSidecarErrorResponse('NOT_FOUND', 'missing'));
        const opId = decodeURIComponent(m[1]);
        const action = m[2];
        if (req.method === 'GET' && action === 'projection') {
          const phase = url.searchParams.get('phase') === 'applied' ? 'applied' : 'preflight';
          if (phase === 'preflight') {
            return send(200, makeSidecarProjectionResponse(opId, 'preflight', portalStart));
          }
          return send(409, makeSidecarErrorResponse('PROJECTION_NOT_READY', 'force cancel'));
        }
        if (req.method === 'POST' && action === 'apply') {
          capturedSteps = (body.steps as CloudStep[]) ?? [];
          return send(202, makeSidecarAcceptedResponse(opId, 'applying', false, []));
        }
        if (req.method === 'GET' && !action) {
          if (capturedSteps.length === 0) {
            return send(
              200,
              makeSidecarOperationState({
                operationId: opId,
                phase: 'preflight_ready',
                progress: { completed: 1, total: 1 },
                grantUntil: Date.now() + 300_000,
              }),
            );
          }
          if (cancel409Fired) {
            // Different phase triggers resolveCommand inside cancel-409 handler, carrying new step.
            return send(
              200,
              makeSidecarOperationState({
                operationId: opId,
                phase: 'applying',
                progress: { completed: 1, total: capturedSteps.length },
                appliedSteps: [
                  {
                    stepId: must(capturedSteps[0]).stepId,
                    kind: must(capturedSteps[0]).kind,
                    status: 'applied',
                    at: new Date().toISOString(),
                  },
                ],
                applyCompleted: false,
                grantUntil: Date.now() + 300_000,
              }),
            );
          }
          return send(
            200,
            makeSidecarOperationState({
              operationId: opId,
              phase: 'applied',
              progress: { completed: 0, total: capturedSteps.length },
              appliedSteps: [],
              applyCompleted: false,
              grantUntil: Date.now() + 300_000,
            }),
          );
        }
        if (req.method === 'POST' && action === 'cancel') {
          cancelCount += 1;
          if (cancelCount === 1) {
            cancel409Fired = true;
            return send(409, makeSidecarErrorResponse('INVALID_PHASE', 'moving'));
          }
          return send(200, makeSidecarCancelResponse(opId, [], false));
        }
        return send(404, makeSidecarErrorResponse('OPERATION_NOT_FOUND', 'gone'));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected TCP address');
    try {
      const url = `http://127.0.0.1:${addr.port}`;
      const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
      const transport = createDkCloudOverlayTransport(gate, makeDummyInner(), {
        config: makeCloudConfig(url),
        store: faultStore,
        client,
        decodeWorking: decodeS30,
        vocab: CAPTURED_VOCAB,
        pollIntervalMs: 1,
      });
      const plan = await transport.planSend({
        store,
        phone: GATE_PHONE,
        caps: CLOUD_CAPS,
        prefs: {},
        prepareSend,
        decodeWorking: decodeS30,
      });
      await assert.rejects(
        () => transport.push(dummyReq, { files: plan.files, plan, actor: 'admin' }),
        (err: unknown) => err instanceof Error && err.message === 'pool connection timeout',
      );
      assert.equal(dbFaultFired, true, 'non-SQLSTATE DB fault must have fired');
      const op = must(
        await one<{ status: string }>(
          store,
          `SELECT status FROM gate_cloud_operations WHERE phone = $1 ORDER BY created_at DESC LIMIT 1`,
          [GATE_PHONE],
        ),
      );
      assert.equal(op.status, 'applying', 'row must remain active for recovery after DB fault');
    } finally {
      server.close();
    }
  }),
);

test(
  'II-5: readCardNotesAsync lets a DB error in lease renewal beat an aborted claim signal',
  withStore(async (store) => {
    const baseBufs = makeSynthBuffers();
    baseBufs.cards.fill(0xff);
    writeResidentEntry(baseBufs, 0, {
      code: '101',
      name: 'ALICE',
      phone: '5550100',
      sec: 1,
      elev: 1,
      cards: [101],
    });
    const workBufs = cloneBuffers(baseBufs);
    workBufs.cards.fill(0xff);
    writeResidentEntry(workBufs, 0, {
      code: '101',
      name: 'ALICE',
      phone: '5550100',
      sec: 1,
      elev: 1,
      cards: [202],
    });
    const baseFiles = buffersToFiles(baseBufs);
    const workFiles = buffersToFiles(workBufs);
    const portalStart = makeSynthPortal({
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
            cards: [{ device: '00101', notes: null }],
          }),
        ],
      },
    });
    await run(store, 'DELETE FROM gate_cloud_operations WHERE phone = $1', [GATE_PHONE]);
    await run(store, 'DELETE FROM managed_gates WHERE phone = $1', [GATE_PHONE]);
    const gate = await seedCloudGate(store, baseFiles);
    await saveCacheFiles(store, GATE_PHONE, workFiles, 255);

    const controller = new AbortController();
    const injectedErr = new Error('pool timeout during fence extend');
    let notesPollSeen = false;
    let fenceFaultFired = false;
    let lastCommittedFenceMs = 0;
    const origQuery = store.db.query.bind(store.db);
    const faultStore: Store = {
      ...store,
      db: {
        ...store.db,
        query: (sql, params) => {
          if (
            notesPollSeen &&
            !fenceFaultFired &&
            typeof sql === 'string' &&
            sql.includes('UPDATE gate_cloud_operations') &&
            sql.includes('SET account_fence_until = GREATEST(')
          ) {
            fenceFaultFired = true;
            // Abort INSIDE the exact fence UPDATE interceptor (after syncOnPoll passed its entry abort check).
            controller.abort(new Error('Gate job lease was lost'));
            return Promise.reject(injectedErr);
          }
          return origQuery(sql, params);
        },
      },
    };
    const t0 = 1_800_000_000_000;
    let fakeNow = t0;
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        const body = chunks.length
          ? (JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>)
          : {};
        const send = (status: number, payload: unknown) => {
          res.writeHead(status, { 'content-type': 'application/json' });
          res.end(JSON.stringify(payload));
        };
        if (req.method === 'GET' && url.pathname === '/health') {
          return send(200, makeSidecarHealthResponse());
        }
        if (req.method === 'POST' && url.pathname === '/internal/v1/operations') {
          lastCommittedFenceMs = Number(body.grantUntil ?? t0 + 300_000);
          return send(
            202,
            makeSidecarAcceptedResponse(String(body.operationId), 'preflight', false, []),
          );
        }
        const m =
          /^\/internal\/v1\/operations\/([^/]+)(?:\/(projection|card-notes|cancel|lease))?$/.exec(
            url.pathname,
          );
        if (!m?.[1]) return send(404, makeSidecarErrorResponse('NOT_FOUND', 'missing'));
        const opId = decodeURIComponent(m[1]);
        const action = m[2];
        if (req.method === 'GET' && !action) {
          return send(
            200,
            makeSidecarOperationState({
              operationId: opId,
              phase: 'preflight_ready',
              progress: { completed: 1, total: 1 },
              grantUntil: lastCommittedFenceMs,
            }),
          );
        }
        if (req.method === 'GET' && action === 'projection') {
          return send(200, makeSidecarProjectionResponse(opId, 'preflight', portalStart));
        }
        if (req.method === 'POST' && action === 'card-notes') {
          lastCommittedFenceMs = Number(body.grantUntil ?? lastCommittedFenceMs);
          return send(202, makeSidecarAcceptedResponse(opId, 'preflight_ready', false, []));
        }
        if (req.method === 'GET' && action === 'card-notes') {
          notesPollSeen = true;
          // Advance clock into the renewal window (still < committedFenceMs, remaining < renewThresholdMs)
          // so syncOnPoll calls commitFence -> SET account_fence_until = GREATEST(...).
          fakeNow = lastCommittedFenceMs - 1_000;
          return send(
            200,
            makeSidecarCardNotesResponse({
              operationId: opId,
              phase: 'preflight_ready',
              status: 'running',
              completed: 0,
              total: 1,
              grantUntil: lastCommittedFenceMs,
            }),
          );
        }
        if (req.method === 'POST' && action === 'cancel') {
          return send(200, makeSidecarCancelResponse(opId, [], false));
        }
        return send(404, makeSidecarErrorResponse('OPERATION_NOT_FOUND', 'gone'));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected TCP address');
    try {
      const url = `http://127.0.0.1:${addr.port}`;
      const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
      const transport = createDkCloudOverlayTransport(gate, makeDummyInner(), {
        config: makeCloudConfig(url),
        store: faultStore,
        client,
        decodeWorking: decodeS30,
        vocab: CAPTURED_VOCAB,
        pollIntervalMs: 1,
        now: () => fakeNow,
      });
      const plan = await transport.planSend({
        store,
        phone: GATE_PHONE,
        caps: CLOUD_CAPS,
        prefs: {},
        prepareSend,
        decodeWorking: decodeS30,
      });
      let thrown: unknown;
      try {
        await transport.push(dummyReq, {
          files: plan.files,
          plan,
          actor: 'admin',
          signal: controller.signal,
        });
      } catch (err) {
        thrown = err;
      }
      assert.equal(fenceFaultFired, true, 'exact GREATEST fence UPDATE must have been hit');
      assert.strictEqual(thrown, injectedErr, 'same DB error object must propagate over abort');
      const op = must(
        await one<{ status: string }>(
          store,
          `SELECT status FROM gate_cloud_operations WHERE phone = $1 ORDER BY created_at DESC LIMIT 1`,
          [GATE_PHONE],
        ),
      );
      assert.equal(op.status, 'preflight', 'DB fault must leave row active instead of cancelling');
    } finally {
      server.close();
    }
  }),
);

test(
  'II-5: recoverCloudOperation ignores CloudOperationStateError when another worker settles the row during markTransmitting',
  withStore(async (store) => {
    const baseBufs = makeSynthBuffers();
    baseBufs.cards.fill(0xff);
    writeResidentEntry(baseBufs, 0, {
      code: '101',
      name: 'ALICE',
      phone: '5550100',
      sec: 1,
      elev: 1,
      cards: [],
    });
    const baseFiles = buffersToFiles(baseBufs);
    await run(store, 'DELETE FROM gate_cloud_operations WHERE phone = $1', [GATE_PHONE]);
    await run(store, 'DELETE FROM managed_gates WHERE phone = $1', [GATE_PHONE]);
    await seedCloudGate(store, baseFiles);

    const opId = crypto.randomUUID();
    const fence = new Date(Date.now() + 60_000);
    await createPreflightOperation(store, {
      operationId: opId,
      phone: GATE_PHONE,
      accountLockKey: ACCOUNT_KEY,
      entrySystemId: ENTRY_ID,
      accountFenceUntil: fence,
      actor: 'admin',
      jobOrigin: 'manual',
    });
    await beginApplying(store, {
      operationId: opId,
      transferMode: 'delta',
      accountFenceUntil: fence,
      preparedAt: new Date(),
      actor: 'admin',
      jobOrigin: 'manual',
      baseMode: 255,
      workingMode: 255,
      nonBinaryIntent: null,
      stepPlan: [],
      baseFiles,
      workingFiles: baseFiles,
      snapshot: { reason: 'pre_apply', projection: makeSynthPortal() },
    });
    await recordApplyCompleted(store, opId, []);
    await settleFromEvidence(store, {
      operationId: opId,
      expectedStatus: 'applying',
      evidence: { kind: 'authoritative', phase: 'applied', appliedSteps: [], applyCompleted: true },
      transmitFenceUntil: fence,
    });
    const rowBefore = must(await getCloudOperation(store, opId));
    assert.equal(rowBefore.status, 'transmit_pending');

    let raced = false;
    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const send = (status: number, payload: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      if (req.method === 'GET' && url.pathname.startsWith('/internal/v1/operations/')) {
        if (!raced) {
          raced = true;
          // Another worker settles the row concurrently right as recovery receives sendTriggered: true.
          void run(
            store,
            `UPDATE gate_cloud_operations SET status = 'verified', transmit_completed = TRUE WHERE operation_id = $1`,
            [opId],
          ).then(() =>
            send(
              200,
              makeSidecarOperationState({
                operationId: opId,
                phase: 'transmitting',
                progress: { completed: 1, total: 1 },
                sendTriggered: true,
                applyCompleted: true,
                grantUntil: fence.getTime(),
              }),
            ),
          );
          return;
        }
        return send(
          200,
          makeSidecarOperationState({
            operationId: opId,
            phase: 'transmitting',
            progress: { completed: 1, total: 1 },
            sendTriggered: true,
            applyCompleted: true,
            grantUntil: fence.getTime(),
          }),
        );
      }
      return send(404, makeSidecarErrorResponse('NOT_FOUND', 'missing'));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected TCP address');
    try {
      const client = createCloudSidecarClient({
        sidecarUrl: `http://127.0.0.1:${addr.port}`,
        sidecarToken: TEST_TOKEN,
      });
      const recovered = await recoverCloudOperation({
        store,
        operation: rowBefore,
        client,
        pollIntervalMs: 1,
        retireTrackerZeroSent: (tx, id) => retireTrackerZeroSent(tx, GATE_PHONE, id),
        verifyWithSoapPull: async () => {},
      });
      assert.equal(recovered?.status, 'verified', 'must accept row settled by another worker');
    } finally {
      server.close();
    }
  }),
);

test(
  'JJ-4: confirmOwner DB failure leaves row active for recovery while lost lease settles it',
  withStore(async (store) => {
    const baseBufs = makeSynthBuffers();
    baseBufs.cards.fill(0xff);
    writeResidentEntry(baseBufs, 0, {
      code: '101',
      name: 'ALICE',
      phone: '5550100',
      sec: 1,
      elev: 1,
      cards: [],
    });
    const workBufs = cloneBuffers(baseBufs);
    writeResidentEntry(workBufs, 0, {
      code: '101',
      name: 'ALICE',
      phone: '5550199',
      sec: 1,
      elev: 1,
      cards: [],
    });
    const baseFiles = buffersToFiles(baseBufs);
    const workFiles = buffersToFiles(workBufs);
    const portalStart = makeSynthPortal({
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
            cards: [],
          }),
        ],
      },
    });
    const portalAfter = makeSynthPortal({
      overrides: {
        residents: [
          makePortalResident({
            id: 'res-101',
            directoryCode: '101',
            name: 'ALICE',
            areaCode: '',
            phone: '555-0199',
            entryCode: '',
            securityLevel: '01',
            elevatorRefno: '1',
            cards: [],
          }),
        ],
      },
    });

    // Case 1: marked DB error from confirmOwner leaves row active ('applying').
    await run(store, 'DELETE FROM gate_cloud_operations WHERE phone = $1', [GATE_PHONE]);
    await run(store, 'DELETE FROM managed_gates WHERE phone = $1', [GATE_PHONE]);
    const gateDb = await seedCloudGate(store, baseFiles);
    await saveCacheFiles(store, GATE_PHONE, workFiles, 255);
    await withFakeSidecar(portalStart, async (url, fake) => {
      fake.appliedProjection = portalAfter;
      const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
      const transport = createDkCloudOverlayTransport(gateDb, makeDummyInner(), {
        config: makeCloudConfig(url),
        store,
        client,
        decodeWorking: decodeS30,
        vocab: CAPTURED_VOCAB,
        pollIntervalMs: 1,
      });
      const plan = await transport.planSend({
        store,
        phone: GATE_PHONE,
        caps: CLOUD_CAPS,
        prefs: {},
        prepareSend,
        decodeWorking: decodeS30,
      });
      const confirmDbErr = markDbError(new Error('Gate job lease confirmation failed: pool down'));
      let calls = 0;
      let thrown: unknown;
      try {
        await transport.push(dummyReq, {
          files: plan.files,
          plan,
          actor: 'admin',
          confirmOwner: () => {
            calls += 1;
            return calls === 2 ? Promise.reject(confirmDbErr) : Promise.resolve();
          },
        });
      } catch (err) {
        thrown = err;
      }
      assert.equal(calls, 2);
      assert.strictEqual(thrown, confirmDbErr);
      const op = must(
        await one<{ status: string }>(
          store,
          `SELECT status FROM gate_cloud_operations WHERE phone = $1 ORDER BY created_at DESC LIMIT 1`,
          [GATE_PHONE],
        ),
      );
      assert.equal(op.status, 'applying', 'DB failure in confirmOwner must leave row active');
    });

    // Case 2: unmarked lost-lease error from confirmOwner settles the row ('partial_apply').
    await run(store, 'DELETE FROM gate_cloud_operations WHERE phone = $1', [GATE_PHONE]);
    await run(store, 'DELETE FROM managed_gates WHERE phone = $1', [GATE_PHONE]);
    const gateLost = await seedCloudGate(store, baseFiles);
    await saveCacheFiles(store, GATE_PHONE, workFiles, 255);
    await withFakeSidecar(portalStart, async (url, fake) => {
      fake.appliedProjection = portalAfter;
      const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
      const transport = createDkCloudOverlayTransport(gateLost, makeDummyInner(), {
        config: makeCloudConfig(url),
        store,
        client,
        decodeWorking: decodeS30,
        vocab: CAPTURED_VOCAB,
        pollIntervalMs: 1,
      });
      const plan = await transport.planSend({
        store,
        phone: GATE_PHONE,
        caps: CLOUD_CAPS,
        prefs: {},
        prepareSend,
        decodeWorking: decodeS30,
      });
      const lostErr = new Error('Gate job lease was lost');
      let calls = 0;
      let thrown: unknown;
      try {
        await transport.push(dummyReq, {
          files: plan.files,
          plan,
          actor: 'admin',
          confirmOwner: () => {
            calls += 1;
            return calls === 2 ? Promise.reject(lostErr) : Promise.resolve();
          },
        });
      } catch (err) {
        thrown = err;
      }
      assert.equal(calls, 2);
      assert.strictEqual(thrown, lostErr);
      const op = must(
        await one<{ status: string }>(
          store,
          `SELECT status FROM gate_cloud_operations WHERE phone = $1 ORDER BY created_at DESC LIMIT 1`,
          [GATE_PHONE],
        ),
      );
      assert.equal(op.status, 'partial_apply', 'lost lease in confirmOwner must settle the row');
    });
  }),
);

test(
  'JJ-1: extra card appearing in post-apply card-notes stops send before transmit with conflict naming the owner',
  withStore(async (store) => {
    const baseBufs = makeSynthBuffers();
    baseBufs.cards.fill(0xff);
    writeResidentEntry(baseBufs, 0, {
      code: '101',
      name: 'ALICE',
      phone: '5550100',
      sec: 1,
      elev: 1,
      cards: [101],
    });
    const workBufs = cloneBuffers(baseBufs);
    workBufs.cards.fill(0xff);
    writeResidentEntry(workBufs, 0, {
      code: '101',
      name: 'ALICE',
      phone: '5550100',
      sec: 1,
      elev: 1,
      cards: [202],
    });
    const baseFiles = buffersToFiles(baseBufs);
    const workFiles = buffersToFiles(workBufs);
    const portalStart = makeSynthPortal({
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
            cards: [{ device: '00101', notes: 'keep' }],
          }),
        ],
      },
    });
    const portalAfterGrid = makeSynthPortal({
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
            cards: [{ device: '00202', notes: null }],
          }),
        ],
      },
    });
    await run(store, 'DELETE FROM gate_cloud_operations WHERE phone = $1', [GATE_PHONE]);
    await run(store, 'DELETE FROM managed_gates WHERE phone = $1', [GATE_PHONE]);
    const gate = await seedCloudGate(store, baseFiles);
    await saveCacheFiles(store, GATE_PHONE, workFiles, 255);

    let transmitCalled = false;
    let applySent = false;
    let appliedSteps: AppliedStepRecord[] = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        const body = chunks.length
          ? (JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>)
          : {};
        const send = (status: number, payload: unknown) => {
          res.writeHead(status, { 'content-type': 'application/json' });
          res.end(JSON.stringify(payload));
        };
        if (req.method === 'GET' && url.pathname === '/health') {
          return send(200, makeSidecarHealthResponse());
        }
        if (req.method === 'POST' && url.pathname === '/internal/v1/operations') {
          return send(
            202,
            makeSidecarAcceptedResponse(String(body.operationId), 'preflight', false, []),
          );
        }
        const m =
          /^\/internal\/v1\/operations\/([^/]+)(?:\/(apply|transmit|projection|card-notes|cancel|lease))?$/.exec(
            url.pathname,
          );
        if (!m?.[1]) return send(404, makeSidecarErrorResponse('NOT_FOUND', 'missing'));
        const opId = decodeURIComponent(m[1]);
        const action = m[2];
        if (req.method === 'POST' && action === 'transmit') {
          transmitCalled = true;
          return send(202, makeSidecarAcceptedResponse(opId, 'transmitting', true, appliedSteps));
        }
        if (req.method === 'GET' && action === 'projection') {
          const phase = url.searchParams.get('phase') === 'applied' ? 'applied' : 'preflight';
          return send(
            200,
            makeSidecarProjectionResponse(
              opId,
              phase,
              phase === 'applied' ? portalAfterGrid : portalStart,
            ),
          );
        }
        if (req.method === 'POST' && action === 'apply') {
          applySent = true;
          const steps = (body.steps as CloudStep[]) ?? [];
          appliedSteps = steps.map((s) => ({
            stepId: s.stepId,
            kind: s.kind,
            status: 'applied',
            at: new Date().toISOString(),
          }));
          return send(202, makeSidecarAcceptedResponse(opId, 'applying', false, []));
        }
        if (req.method === 'GET' && !action) {
          return send(
            200,
            makeSidecarOperationState({
              operationId: opId,
              phase: applySent ? 'applied' : 'preflight_ready',
              progress: {
                completed: applySent ? appliedSteps.length : 1,
                total: applySent ? appliedSteps.length : 1,
              },
              appliedSteps: applySent ? appliedSteps : [],
              applyCompleted: applySent,
              grantUntil: Date.now() + 300_000,
            }),
          );
        }
        if (req.method === 'POST' && action === 'card-notes') {
          return send(
            202,
            makeSidecarAcceptedResponse(
              opId,
              applySent ? 'applied' : 'preflight_ready',
              applySent,
              applySent ? appliedSteps : [],
            ),
          );
        }
        if (req.method === 'GET' && action === 'card-notes') {
          return send(
            200,
            makeSidecarCardNotesResponse({
              operationId: opId,
              phase: applySent ? 'applied' : 'preflight_ready',
              status: 'done',
              completed: 1,
              total: 1,
              grantUntil: Date.now() + 300_000,
              applyCompleted: applySent,
              appliedSteps: applySent ? appliedSteps : [],
              owners: [
                {
                  tab: 'resident',
                  directoryCode: '101',
                  // Owner's live panel shows extra card 00999 alongside expected 00202 (JJ-1).
                  cards: applySent
                    ? [
                        { device: '00202', notes: 'keep' },
                        { device: '00999', notes: 'concurrent' },
                      ]
                    : [{ device: '00101', notes: 'keep' }],
                },
              ],
            }),
          );
        }
        if (req.method === 'POST' && action === 'cancel') {
          return send(200, makeSidecarCancelResponse(opId, appliedSteps, applySent));
        }
        return send(404, makeSidecarErrorResponse('OPERATION_NOT_FOUND', 'gone'));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected TCP address');
    try {
      const url = `http://127.0.0.1:${addr.port}`;
      const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
      const transport = createDkCloudOverlayTransport(gate, makeDummyInner(), {
        config: makeCloudConfig(url),
        store,
        client,
        decodeWorking: decodeS30,
        vocab: CAPTURED_VOCAB,
        pollIntervalMs: 1,
      });
      const plan = await transport.planSend({
        store,
        phone: GATE_PHONE,
        caps: CLOUD_CAPS,
        prefs: {},
        prepareSend,
        decodeWorking: decodeS30,
      });
      await assert.rejects(
        () => transport.push(dummyReq, { files: plan.files, plan, actor: 'admin' }),
        (err: unknown) =>
          err instanceof DkCloudOperationError &&
          err.conflicts?.some(
            (c) => c.kind === 'resident' && c.directoryCode === '101' && c.fields.includes('cards'),
          ) === true,
      );
      assert.equal(transmitCalled, false, 'POST /transmit must NOT fire when extra card appeared');
    } finally {
      server.close();
    }
  }),
);

test(
  'KK-3: repeated POST /transmit returning transmit_complete then GET 404 preserves completion for changed Tracker',
  withStore(async (store) => {
    const baseBufs = makeSynthBuffers();
    const workBufs = applyBoardSettings(cloneBuffers(baseBufs), {
      talkTime: '2:00',
      relay2Time: '0',
    });
    const baseFiles = buffersToFiles(baseBufs);
    const workFiles = buffersToFiles(workBufs);
    const gate = await seedCloudGate(store, baseFiles);
    await saveCacheFiles(store, GATE_PHONE, workFiles, 255);
    await setPrefs(store, GATE_PHONE, {
      tracker: { enabled: true, tracker1: false, tracker2: true },
    });
    const portalStart = makeSynthPortal();
    let applySent = false;
    let transmitSent = false;
    let appliedSteps: AppliedStepRecord[] = [];
    let appliedPortal: PortalContent = portalStart;
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        const m =
          /^\/internal\/v1\/operations\/([^/]+)(?:\/(apply|transmit|projection|card-notes|lease|cancel))?$/.exec(
            url.pathname,
          );
        const action = m?.[2] ?? '';
        const send = (status: number, payload: unknown) => {
          res.writeHead(status, { 'content-type': 'application/json' });
          res.end(JSON.stringify(payload));
        };
        if (req.method === 'GET' && url.pathname === '/health') {
          return send(200, makeSidecarHealthResponse());
        }
        if (req.method === 'POST' && url.pathname === '/internal/v1/operations') {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
            operationId: string;
          };
          return send(202, makeSidecarAcceptedResponse(body.operationId, 'preflight', false, []));
        }
        const opId = decodeURIComponent(m?.[1] ?? 'op');
        if (req.method === 'POST' && action === 'apply') {
          applySent = true;
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
            steps: CloudStep[];
          };
          appliedPortal = expectedPortalAfter(portalStart, body.steps);
          appliedSteps = body.steps.map((s) => ({
            stepId: s.stepId,
            kind: s.kind,
            status: 'applied',
            at: new Date().toISOString(),
          }));
          return send(202, makeSidecarAcceptedResponse(opId, 'applying', false, []));
        }
        if (req.method === 'GET' && action === 'projection') {
          const phase = url.searchParams.get('phase') === 'applied' ? 'applied' : 'preflight';
          return send(
            200,
            makeSidecarProjectionResponse(
              opId,
              phase,
              phase === 'applied' ? appliedPortal : portalStart,
            ),
          );
        }
        if (req.method === 'POST' && action === 'card-notes') {
          return send(202, makeSidecarAcceptedResponse(opId, 'applied', true, appliedSteps));
        }
        if (req.method === 'GET' && action === 'card-notes') {
          return send(
            200,
            makeSidecarCardNotesResponse({
              operationId: opId,
              phase: 'applied',
              status: 'done',
              completed: 0,
              total: 0,
              grantUntil: Date.now() + 300_000,
              applyCompleted: true,
              appliedSteps,
              owners: [
                ...portalStart.residents.map((r) => ({
                  tab: 'resident' as const,
                  directoryCode: r.directoryCode,
                  cards: r.cards,
                })),
                ...portalStart.vendors.map((v) => ({
                  tab: 'vendor' as const,
                  directoryCode: v.directoryCode,
                  cards: v.cards,
                })),
              ],
            }),
          );
        }
        if (req.method === 'POST' && action === 'transmit') {
          transmitSent = true;
          // Simulate idempotent repeat returning authoritative transmit_complete.
          return send(
            202,
            makeSidecarAcceptedResponse(opId, 'transmit_complete', true, appliedSteps),
          );
        }
        if (req.method === 'GET' && !action) {
          if (transmitSent) {
            return send(404, makeSidecarErrorResponse('OPERATION_NOT_FOUND', 'gone'));
          }
          return send(
            200,
            makeSidecarOperationState({
              operationId: opId,
              phase: applySent ? 'applied' : 'preflight_ready',
              progress: { completed: 1, total: 1 },
              appliedSteps: applySent ? appliedSteps : [],
              applyCompleted: applySent,
              grantUntil: Date.now() + 300_000,
            }),
          );
        }
        if (req.method === 'POST' && action === 'cancel') {
          return send(200, makeSidecarCancelResponse(opId, appliedSteps, applySent));
        }
        return send(404, makeSidecarErrorResponse('OPERATION_NOT_FOUND', 'gone'));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected TCP address');
    try {
      const url = `http://127.0.0.1:${addr.port}`;
      const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
      const transport = createDkCloudOverlayTransport(gate, makeDummyInner(), {
        config: makeCloudConfig(url),
        store,
        client,
        decodeWorking: decodeS30,
        vocab: CAPTURED_VOCAB,
        pollIntervalMs: 1,
      });
      const plan = await transport.planSend({
        store,
        phone: GATE_PHONE,
        caps: CLOUD_CAPS,
        prefs: { tracker: { enabled: true, tracker1: false, tracker2: true } },
        prepareSend,
        decodeWorking: decodeS30,
      });
      // LL-6: transmit_completed already persisted moves transmitting -> verifying even after GET 404.
      const pushed = await transport.push(dummyReq, {
        files: plan.files,
        plan,
        actor: 'admin',
        forceOverwrite: true,
      });
      assert.equal(pushed.status, 'Verifying');
      const op = must(
        await one<{
          operation_id: string;
          status: string;
          transmit_completed: boolean;
          evidence_complete: boolean;
        }>(
          store,
          `SELECT operation_id, status, transmit_completed, evidence_complete
           FROM gate_cloud_operations WHERE phone = $1 ORDER BY created_at DESC LIMIT 1`,
          [GATE_PHONE],
        ),
      );
      assert.equal(op.status, 'verifying');
      assert.equal(op.transmit_completed, true);
      assert.equal(op.evidence_complete, true);

      // Matching SOAP check-pull settles verified even with changed Tracker intent.
      const settled = await settleVerified(store, {
        operationId: op.operation_id,
        phone: GATE_PHONE,
        expectedStatus: 'verifying',
      });
      assert.equal(settled.status, 'verified');
    } finally {
      server.close();
    }
  }),
);

test(
  'KK-3: receipt null -> known -> unreachable preserves receipt without overwriting (live and recovery)',
  withStore(async (store) => {
    const baseBufs = makeSynthBuffers();
    const workBufs = applyBoardSettings(cloneBuffers(baseBufs), { talkTime: '2:00' });
    const baseFiles = buffersToFiles(baseBufs);
    const workFiles = buffersToFiles(workBufs);
    const gate = await seedCloudGate(store, baseFiles);
    await saveCacheFiles(store, GATE_PHONE, workFiles, 255);
    const portalStart = makeSynthPortal();
    const baseState = projectBoardToCloudState(
      {
        names: baseBufs.names,
        phone: baseBufs.phone,
        cards: baseBufs.cards,
        areaCodeMode: 255,
      },
      decodeS30(baseFiles, 255),
    );
    const workState = projectBoardToCloudState(
      {
        names: workBufs.names,
        phone: workBufs.phone,
        cards: workBufs.cards,
        areaCodeMode: 255,
      },
      decodeS30(workFiles, 255),
    );
    const planSteps = planCloudSteps(baseState, workState, portalStart, {
      vocab: CAPTURED_VOCAB,
    }).steps;

    let fakeNow = Date.now();
    let applySent = false;
    let transmitSent = false;
    let txGetCount = 0;
    let appliedSteps: AppliedStepRecord[] = [];
    let currentOpId = '';
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        const m =
          /^\/internal\/v1\/operations\/([^/]+)(?:\/(apply|transmit|projection|card-notes|lease|cancel))?$/.exec(
            url.pathname,
          );
        const action = m?.[2] ?? '';
        const send = (status: number, payload: unknown) => {
          res.writeHead(status, { 'content-type': 'application/json' });
          res.end(JSON.stringify(payload));
        };
        if (req.method === 'GET' && url.pathname === '/health') {
          return send(200, makeSidecarHealthResponse());
        }
        if (req.method === 'POST' && url.pathname === '/internal/v1/operations') {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
            operationId: string;
          };
          currentOpId = body.operationId;
          return send(202, makeSidecarAcceptedResponse(body.operationId, 'preflight', false, []));
        }
        const opId = decodeURIComponent(m?.[1] ?? currentOpId);
        if (req.method === 'POST' && action === 'apply') {
          applySent = true;
          appliedSteps = planSteps.map((s) => ({
            stepId: s.stepId,
            kind: s.kind,
            status: 'applied',
            at: new Date().toISOString(),
          }));
          return send(202, makeSidecarAcceptedResponse(opId, 'applying', false, []));
        }
        if (req.method === 'GET' && action === 'projection') {
          const phase = url.searchParams.get('phase') === 'applied' ? 'applied' : 'preflight';
          const portal =
            phase === 'applied'
              ? makeSynthPortal({
                  overrides: {
                    systemInfo: { ...portalStart.systemInfo, talkTime: '2:00' },
                  },
                })
              : portalStart;
          return send(200, makeSidecarProjectionResponse(opId, phase, portal));
        }
        if (req.method === 'POST' && action === 'card-notes') {
          return send(202, makeSidecarAcceptedResponse(opId, 'applied', true, appliedSteps));
        }
        if (req.method === 'GET' && action === 'card-notes') {
          return send(
            200,
            makeSidecarCardNotesResponse({
              operationId: opId,
              phase: 'applied',
              status: 'done',
              completed: 0,
              total: 0,
              grantUntil: fakeNow + 300_000,
              applyCompleted: true,
              appliedSteps,
              owners: [
                ...portalStart.residents.map((r) => ({
                  tab: 'resident' as const,
                  directoryCode: r.directoryCode,
                  cards: r.cards,
                })),
                ...portalStart.vendors.map((v) => ({
                  tab: 'vendor' as const,
                  directoryCode: v.directoryCode,
                  cards: v.cards,
                })),
              ],
            }),
          );
        }
        if (req.method === 'POST' && action === 'transmit') {
          transmitSent = true;
          return send(202, makeSidecarAcceptedResponse(opId, 'transmitting', true, appliedSteps));
        }
        if (req.method === 'GET' && !action) {
          if (!transmitSent) {
            return send(
              200,
              makeSidecarOperationState({
                operationId: opId,
                phase: applySent ? 'applied' : 'preflight_ready',
                progress: { completed: 1, total: 1 },
                appliedSteps: applySent ? appliedSteps : [],
                applyCompleted: applySent,
                grantUntil: fakeNow + 300_000,
              }),
            );
          }
          txGetCount += 1;
          if (txGetCount === 1) {
            return send(
              200,
              makeSidecarOperationState({
                operationId: opId,
                phase: 'transmitting',
                sendTriggered: true,
                dataCommSessionId: null,
                progress: { completed: 0, total: 1 },
                appliedSteps,
                applyCompleted: true,
                grantUntil: fakeNow + 300_000,
              }),
            );
          }
          if (txGetCount === 2) {
            return send(
              200,
              makeSidecarOperationState({
                operationId: opId,
                phase: 'transmitting',
                sendTriggered: true,
                dataCommSessionId: 'DCS-LIVE-42',
                progress: { completed: 0, total: 1 },
                appliedSteps,
                applyCompleted: true,
                grantUntil: fakeNow + 300_000,
              }),
            );
          }
          if (txGetCount === 3) {
            return send(
              200,
              makeSidecarOperationState({
                operationId: opId,
                phase: 'transmitting',
                sendTriggered: true,
                dataCommSessionId: 'DCS-OTHER-99',
                progress: { completed: 0, total: 1 },
                appliedSteps,
                applyCompleted: true,
                grantUntil: fakeNow + 300_000,
              }),
            );
          }
          fakeNow += 3_600_000;
          req.socket.destroy();
          return;
        }
        return send(404, makeSidecarErrorResponse('OPERATION_NOT_FOUND', 'gone'));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected TCP address');
    try {
      const url = `http://127.0.0.1:${addr.port}`;
      const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
      const transport = createDkCloudOverlayTransport(gate, makeDummyInner(), {
        config: makeCloudConfig(url),
        store,
        client,
        decodeWorking: decodeS30,
        vocab: CAPTURED_VOCAB,
        pollIntervalMs: 1,
        now: () => fakeNow,
      });
      const plan = await transport.planSend({
        store,
        phone: GATE_PHONE,
        caps: CLOUD_CAPS,
        prefs: {},
        prepareSend,
        decodeWorking: decodeS30,
      });
      await assert.rejects(
        () => transport.push(dummyReq, { files: plan.files, plan, actor: 'admin' }),
        (err: unknown) =>
          err instanceof DkCloudOperationError && err.code === 'CLOUD_TRANSMIT_UNKNOWN',
      );
      const liveOp = must(await getCloudOperation(store, currentOpId));
      assert.equal(liveOp.status, 'transmit_unknown');
      assert.equal(liveOp.dataCommSessionId, 'DCS-LIVE-42');

      // Recovery: null -> DCS-REC-77 -> unreachable keeps DCS-REC-77.
      const recId = crypto.randomUUID();
      await run(store, `DELETE FROM gate_cloud_operations WHERE phone = $1`, [GATE_PHONE]);
      await createPreflightOperation(store, {
        operationId: recId,
        phone: GATE_PHONE,
        accountLockKey: ACCOUNT_KEY,
        entrySystemId: ENTRY_ID,
        accountFenceUntil: new Date(fakeNow + 60_000),
        actor: 'admin',
        jobOrigin: 'web',
        preparedAt: new Date(fakeNow),
        baseMode: 255,
        workingMode: 255,
        nonBinaryIntent: { enabled: true, tracker1: true, tracker2: false },
      });
      await beginApplying(store, {
        operationId: recId,
        transferMode: 'full',
        accountFenceUntil: new Date(fakeNow + 60_000),
        preparedAt: new Date(fakeNow),
        actor: 'admin',
        jobOrigin: 'web',
        baseMode: 255,
        workingMode: 255,
        nonBinaryIntent: { enabled: true, tracker1: true, tracker2: false },
        stepPlan: planSteps,
        baseFiles,
        workingFiles: workFiles,
        snapshot: { reason: 'pre_apply', projection: portalStart },
      });
      await settleFromEvidence(store, {
        operationId: recId,
        expectedStatus: 'applying',
        evidence: {
          kind: 'authoritative',
          phase: 'applied',
          appliedSteps,
          applyCompleted: true,
        },
        transmitFenceUntil: new Date(fakeNow + 60_000),
      });

      let recGet = 0;
      const recServer = http.createServer((req, res) => {
        req.resume();
        req.on('end', () => {
          recGet += 1;
          const send = (status: number, payload: unknown) => {
            res.writeHead(status, { 'content-type': 'application/json' });
            res.end(JSON.stringify(payload));
          };
          if (recGet === 1) {
            return send(
              200,
              makeSidecarOperationState({
                operationId: recId,
                phase: 'transmitting',
                sendTriggered: true,
                dataCommSessionId: null,
                progress: { completed: 0, total: 1 },
                appliedSteps,
                applyCompleted: true,
                grantUntil: fakeNow + 60_000,
              }),
            );
          }
          if (recGet === 2) {
            return send(
              200,
              makeSidecarOperationState({
                operationId: recId,
                phase: 'transmitting',
                sendTriggered: true,
                dataCommSessionId: 'DCS-REC-77',
                progress: { completed: 0, total: 1 },
                appliedSteps,
                applyCompleted: true,
                grantUntil: fakeNow + 60_000,
              }),
            );
          }
          fakeNow += 120_000;
          req.socket.destroy();
        });
      });
      await new Promise<void>((r) => recServer.listen(0, '127.0.0.1', () => r()));
      const recAddr = recServer.address();
      if (!recAddr || typeof recAddr === 'string') throw new Error('Expected TCP address');
      try {
        const recClient = createCloudSidecarClient({
          sidecarUrl: `http://127.0.0.1:${recAddr.port}`,
          sidecarToken: TEST_TOKEN,
        });
        const recOp1 = await recoverCloudOperation({
          store,
          operation: must(await getCloudOperation(store, recId)),
          client: recClient,
          now: () => fakeNow,
          pollIntervalMs: 1,
          retireTrackerZeroSent: (tx, id) => retireTrackerZeroSent(tx, GATE_PHONE, id),
          verifyWithSoapPull: async () => {},
        });
        assert.equal(recOp1?.status, 'transmitting');
        assert.equal(recOp1?.dataCommSessionId, null);

        const recOp2 = await recoverCloudOperation({
          store,
          operation: must(recOp1),
          client: recClient,
          now: () => fakeNow,
          pollIntervalMs: 1,
          retireTrackerZeroSent: (tx, id) => retireTrackerZeroSent(tx, GATE_PHONE, id),
          verifyWithSoapPull: async () => {},
        });
        assert.equal(recOp2?.status, 'transmitting');
        assert.equal(recOp2?.dataCommSessionId, 'DCS-REC-77');

        const recOp3 = await recoverCloudOperation({
          store,
          operation: must(recOp2),
          client: recClient,
          now: () => fakeNow,
          pollIntervalMs: 1,
          retireTrackerZeroSent: (tx, id) => retireTrackerZeroSent(tx, GATE_PHONE, id),
          verifyWithSoapPull: async () => {},
        });
        assert.equal(recOp3?.status, 'transmit_unknown');
        assert.equal(recOp3?.dataCommSessionId, 'DCS-REC-77');

        // Recovery transmit_complete with changed Tracker: stored before SOAP pull fails.
        const recDoneId = crypto.randomUUID();
        await run(store, `DELETE FROM gate_cloud_operations WHERE phone = $1`, [GATE_PHONE]);
        await createPreflightOperation(store, {
          operationId: recDoneId,
          phone: GATE_PHONE,
          accountLockKey: ACCOUNT_KEY,
          entrySystemId: ENTRY_ID,
          accountFenceUntil: new Date(fakeNow + 60_000),
          actor: 'admin',
          jobOrigin: 'web',
          preparedAt: new Date(fakeNow),
          baseMode: 255,
          workingMode: 255,
          nonBinaryIntent: { enabled: true, tracker1: true, tracker2: false },
        });
        await beginApplying(store, {
          operationId: recDoneId,
          transferMode: 'full',
          accountFenceUntil: new Date(fakeNow + 60_000),
          preparedAt: new Date(fakeNow),
          actor: 'admin',
          jobOrigin: 'web',
          baseMode: 255,
          workingMode: 255,
          nonBinaryIntent: { enabled: true, tracker1: true, tracker2: false },
          stepPlan: planSteps,
          baseFiles,
          workingFiles: workFiles,
          snapshot: { reason: 'pre_apply', projection: portalStart },
        });
        await settleFromEvidence(store, {
          operationId: recDoneId,
          expectedStatus: 'applying',
          evidence: {
            kind: 'authoritative',
            phase: 'applied',
            appliedSteps,
            applyCompleted: true,
          },
          transmitFenceUntil: new Date(fakeNow + 60_000),
        });
        const doneServer = http.createServer((req, res) => {
          req.resume();
          req.on('end', () => {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify(
                makeSidecarOperationState({
                  operationId: recDoneId,
                  phase: 'transmit_complete',
                  sendTriggered: true,
                  dataCommSessionId: 'DCS-REC-DONE',
                  progress: { completed: 1, total: 1 },
                  appliedSteps,
                  applyCompleted: true,
                  grantUntil: fakeNow + 60_000,
                }),
              ),
            );
          });
        });
        await new Promise<void>((r) => doneServer.listen(0, '127.0.0.1', () => r()));
        const doneAddr = doneServer.address();
        if (!doneAddr || typeof doneAddr === 'string') throw new Error('Expected TCP address');
        try {
          const doneClient = createCloudSidecarClient({
            sidecarUrl: `http://127.0.0.1:${doneAddr.port}`,
            sidecarToken: TEST_TOKEN,
          });
          let sawPersistedDone = false;
          const settledUnknown = await recoverCloudOperation({
            store,
            operation: must(await getCloudOperation(store, recDoneId)),
            client: doneClient,
            now: () => fakeNow,
            pollIntervalMs: 1,
            retireTrackerZeroSent: (tx, id) => retireTrackerZeroSent(tx, GATE_PHONE, id),
            verifyWithSoapPull: async (op) => {
              sawPersistedDone = op.transmitCompleted && op.dataCommSessionId === 'DCS-REC-DONE';
              throw new Error('soap pull offline');
            },
          });
          assert.equal(sawPersistedDone, true);
          assert.equal(settledUnknown?.status, 'transmit_unknown');
          assert.equal(settledUnknown?.transmitCompleted, true);
          assert.equal(settledUnknown?.dataCommSessionId, 'DCS-REC-DONE');

          const verified = await settleVerified(store, {
            operationId: recDoneId,
            phone: GATE_PHONE,
            expectedStatus: 'transmit_unknown',
          });
          assert.equal(verified.status, 'verified');
        } finally {
          doneServer.close();
        }
      } finally {
        recServer.close();
      }
    } finally {
      server.close();
    }
  }),
);

test('KK-4: startJobHeartbeat marks DB renewal errors on signal.reason and session leaves CloudOperationStateError unmarked', async (t) => {
  await withStore(async (store) => {
    const gate = await seedCloudGate(store, synthFiles());
    const origQuery = store.db.query.bind(store.db);
    let failRenew = false;
    const dbFailure = new Error('transient pool timeout');
    const faultStore: Store = {
      ...store,
      db: {
        ...store.db,
        query: (sql, params) => {
          if (
            failRenew &&
            typeof sql === 'string' &&
            sql.includes('UPDATE gate_jobs') &&
            sql.includes('locked_until')
          ) {
            return Promise.reject(dbFailure);
          }
          return origQuery(sql, params);
        },
      },
    };
    const locks = createLockManager({
      store: faultStore,
      siteNameOf: async () => 'Synthetic Gate',
    });
    t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.now() });
    try {
      const claim = await locks.acquireAccount(gate, { send: true });
      const owner = locks.adoptClaim(claim);
      const abortObserved = new Promise<void>((resolve) => {
        if (owner.signal.aborted) return resolve();
        owner.signal.addEventListener('abort', () => resolve(), { once: true });
      });
      failRenew = true;
      // Advance past DEFAULT_JOB_LEASE_MS - intervalMs so the heartbeat treats the DB failure as fatal.
      t.mock.timers.tick(210_000);
      await abortObserved;
      assert.equal(isDbError(owner.signal.reason), true, 'heartbeat DB failure must be marked');
      await owner.release('failed');
    } finally {
      t.mock.timers.reset();
    }

    // CloudOperationStateError from session progress write must NOT be marked as a DB error.
    const opId = crypto.randomUUID();
    await createPreflightOperation(store, {
      operationId: opId,
      phone: GATE_PHONE,
      accountLockKey: ACCOUNT_KEY,
      entrySystemId: ENTRY_ID,
      accountFenceUntil: new Date(Date.now() + 60_000),
      actor: 'admin',
      jobOrigin: 'web',
      preparedAt: new Date(),
    });
    const session = createCloudOperationSession({
      store,
      client: {
        startPreflight: async () => makeSidecarAcceptedResponse(opId, 'preflight', false, []),
        getOperation: async () =>
          makeSidecarOperationState({
            operationId: opId,
            phase: 'applying',
            progress: { completed: 1, total: 1 },
            appliedSteps: [
              {
                stepId: 's1',
                kind: 'update_resident',
                status: 'applied',
                at: new Date().toISOString(),
              },
            ],
            applyCompleted: false,
            grantUntil: Date.now() + 60_000,
          }),
        getProjection: async () =>
          makeSidecarProjectionResponse(opId, 'preflight', makeSynthPortal()),
        startCardNotes: async () => makeSidecarAcceptedResponse(opId, 'applying', false, []),
        getCardNotes: async () =>
          makeSidecarCardNotesResponse({
            operationId: opId,
            phase: 'applying',
            status: 'done',
            completed: 0,
            total: 0,
            grantUntil: Date.now() + 60_000,
            applyCompleted: false,
            appliedSteps: [],
            owners: [],
          }),
        apply: async () => makeSidecarAcceptedResponse(opId, 'applying', false, []),
        transmit: async () => makeSidecarAcceptedResponse(opId, 'transmitting', true, []),
        renewLease: async () => makeSidecarLeaseResponse(opId, 'applying', Date.now() + 60_000),
        cancel: async () => makeSidecarCancelResponse(opId, [], false),
      },
      operationId: opId,
      initialStatus: 'applying',
    });
    await assert.rejects(
      () => session.get(),
      (err: unknown) => err instanceof CloudOperationStateError && !isDbError(err),
    );
  })();
});

test(
  'KK-5: post-apply card-note failure surfaces owner conflicts and preflight card mismatch uses recovery retry',
  withStore(async (store) => {
    const baseBufs = makeSynthBuffers();
    baseBufs.cards.fill(0xff);
    writeResidentEntry(baseBufs, 0, {
      code: '101',
      name: 'ALICE',
      phone: '5550100',
      sec: 1,
      elev: 1,
      cards: [101],
    });
    const workBufs = cloneBuffers(baseBufs);
    workBufs.cards.fill(0xff);
    writeResidentEntry(workBufs, 0, {
      code: '101',
      name: 'ALICE',
      phone: '5550100',
      sec: 1,
      elev: 1,
      cards: [202],
    });
    const baseFiles = buffersToFiles(baseBufs);
    const workFiles = buffersToFiles(workBufs);
    const portalStart = makeSynthPortal({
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
            cards: [{ device: '00101', notes: 'keep' }],
          }),
        ],
      },
    });
    const portalAfterGrid = makeSynthPortal({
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
            cards: [{ device: '00202', notes: null }],
          }),
        ],
      },
    });
    const gate = await seedCloudGate(store, baseFiles);
    await saveCacheFiles(store, GATE_PHONE, workFiles, 255);

    let mode: 'preflight_mismatch' | 'post_apply_failed' = 'preflight_mismatch';
    let applySent = false;
    let appliedSteps: AppliedStepRecord[] = [];
    let transmitCalled = false;
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        const body = chunks.length
          ? (JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>)
          : {};
        const m =
          /^\/internal\/v1\/operations\/([^/]+)(?:\/(apply|transmit|projection|card-notes|lease|cancel))?$/.exec(
            url.pathname,
          );
        const action = m?.[2] ?? '';
        const send = (status: number, payload: unknown) => {
          res.writeHead(status, { 'content-type': 'application/json' });
          res.end(JSON.stringify(payload));
        };
        if (req.method === 'GET' && url.pathname === '/health') {
          return send(200, makeSidecarHealthResponse());
        }
        if (req.method === 'POST' && url.pathname === '/internal/v1/operations') {
          applySent = false;
          appliedSteps = [];
          return send(
            202,
            makeSidecarAcceptedResponse(String(body.operationId), 'preflight', false, []),
          );
        }
        const opId = decodeURIComponent(m?.[1] ?? 'op');
        if (req.method === 'POST' && action === 'transmit') {
          transmitCalled = true;
          return send(202, makeSidecarAcceptedResponse(opId, 'transmitting', true, appliedSteps));
        }
        if (req.method === 'GET' && action === 'projection') {
          const phase = url.searchParams.get('phase') === 'applied' ? 'applied' : 'preflight';
          return send(
            200,
            makeSidecarProjectionResponse(
              opId,
              phase,
              phase === 'applied' ? portalAfterGrid : portalStart,
            ),
          );
        }
        if (req.method === 'POST' && action === 'apply') {
          applySent = true;
          const steps = (body.steps as CloudStep[]) ?? [];
          appliedSteps = steps.map((s) => ({
            stepId: s.stepId,
            kind: s.kind,
            status: 'applied',
            at: new Date().toISOString(),
          }));
          return send(202, makeSidecarAcceptedResponse(opId, 'applying', false, []));
        }
        if (req.method === 'GET' && !action) {
          return send(
            200,
            makeSidecarOperationState({
              operationId: opId,
              phase: applySent ? 'applied' : 'preflight_ready',
              progress: { completed: 1, total: 1 },
              appliedSteps: applySent ? appliedSteps : [],
              applyCompleted: applySent,
              grantUntil: Date.now() + 300_000,
            }),
          );
        }
        if (req.method === 'POST' && action === 'card-notes') {
          return send(
            202,
            makeSidecarAcceptedResponse(
              opId,
              applySent ? 'applied' : 'preflight_ready',
              applySent,
              applySent ? appliedSteps : [],
            ),
          );
        }
        if (req.method === 'GET' && action === 'card-notes') {
          if (mode === 'preflight_mismatch') {
            return send(
              200,
              makeSidecarCardNotesResponse({
                operationId: opId,
                phase: 'preflight_ready',
                status: 'done',
                completed: 1,
                total: 1,
                grantUntil: Date.now() + 300_000,
                applyCompleted: false,
                appliedSteps: [],
                owners: [
                  {
                    tab: 'resident',
                    directoryCode: '101',
                    cards: [
                      { device: '00101', notes: 'keep' },
                      { device: '00888', notes: 'new' },
                    ],
                  },
                ],
              }),
            );
          }
          if (!applySent) {
            return send(
              200,
              makeSidecarCardNotesResponse({
                operationId: opId,
                phase: 'preflight_ready',
                status: 'done',
                completed: 1,
                total: 1,
                grantUntil: Date.now() + 300_000,
                applyCompleted: false,
                appliedSteps: [],
                owners: [
                  {
                    tab: 'resident',
                    directoryCode: '101',
                    cards: [{ device: '00101', notes: 'keep' }],
                  },
                ],
              }),
            );
          }
          return send(
            200,
            makeSidecarCardNotesResponse({
              operationId: opId,
              phase: 'applied',
              status: 'failed',
              completed: 0,
              total: 1,
              grantUntil: Date.now() + 300_000,
              applyCompleted: true,
              appliedSteps,
              error: {
                code: 'CLOUD_STATE_CONFLICT',
                message: 'Owner fields changed while reading card notes.',
                details: {
                  conflicts: [{ kind: 'resident', directoryCode: '101', fields: ['phone'] }],
                },
              },
            }),
          );
        }
        if (req.method === 'POST' && action === 'cancel') {
          return send(200, makeSidecarCancelResponse(opId, appliedSteps, applySent));
        }
        return send(404, makeSidecarErrorResponse('OPERATION_NOT_FOUND', 'gone'));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected TCP address');
    try {
      const url = `http://127.0.0.1:${addr.port}`;
      const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
      const transport = createDkCloudOverlayTransport(gate, makeDummyInner(), {
        config: makeCloudConfig(url),
        store,
        client,
        decodeWorking: decodeS30,
        vocab: CAPTURED_VOCAB,
        pollIntervalMs: 1,
      });
      const plan = await transport.planSend({
        store,
        phone: GATE_PHONE,
        caps: CLOUD_CAPS,
        prefs: {},
        prepareSend,
        decodeWorking: decodeS30,
      });

      // Part 1: preflight card mismatch must advertise recovery: 'retry' (not 'overwrite').
      await assert.rejects(
        () => transport.push(dummyReq, { files: plan.files, plan, actor: 'admin' }),
        (err: unknown) =>
          err instanceof DkCloudOperationError &&
          err.code === 'CLOUD_STATE_CONFLICT' &&
          err.recovery === 'retry',
      );
      const preOp = must(
        await one<{ error_detail: { recovery?: string } | null }>(
          store,
          `SELECT error_detail FROM gate_cloud_operations WHERE phone = $1 ORDER BY created_at DESC LIMIT 1`,
          [GATE_PHONE],
        ),
      );
      assert.equal(preOp.error_detail?.recovery, 'retry');

      // Part 2: post-apply failed card-notes read must pass sanitized owner field conflicts through.
      mode = 'post_apply_failed';
      await assert.rejects(
        () => transport.push(dummyReq, { files: plan.files, plan, actor: 'admin' }),
        (err: unknown) =>
          err instanceof DkCloudOperationError &&
          err.conflicts?.some(
            (c) => c.kind === 'resident' && c.directoryCode === '101' && c.fields.includes('phone'),
          ) === true,
      );
      assert.equal(transmitCalled, false);
    } finally {
      server.close();
    }
  }),
);

test(
  'LL-5: /apply catch lets CloudOperationStateError escape without polling, and lost cancel keeps card-note conflicts',
  withStore(async (store) => {
    // Part 1: /apply catch lets CloudOperationStateError escape immediately when sidecar is unreachable.
    const baseBufs = makeSynthBuffers();
    baseBufs.cards.fill(0xff);
    writeResidentEntry(baseBufs, 0, {
      code: '101',
      name: 'ALICE',
      phone: '5550100',
      sec: 1,
      elev: 1,
      cards: [101],
    });
    const workBufs = cloneBuffers(baseBufs);
    workBufs.cards.fill(0xff);
    writeResidentEntry(workBufs, 0, {
      code: '101',
      name: 'ALICE',
      phone: '5550100',
      sec: 1,
      elev: 1,
      cards: [202],
    });
    const baseFiles = buffersToFiles(baseBufs);
    const workFiles = buffersToFiles(workBufs);
    const portalStart = makeSynthPortal({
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
            cards: [{ device: '00101', notes: 'keep' }],
          }),
        ],
      },
    });
    const portalAfterGrid = makeSynthPortal({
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
            cards: [{ device: '00202', notes: null }],
          }),
        ],
      },
    });
    const gate = await seedCloudGate(store, baseFiles);
    await saveCacheFiles(store, GATE_PHONE, workFiles, 255);

    let mode: 'apply_state_err' | 'lost_cancel_conflicts' = 'apply_state_err';
    let applySent = false;
    let getsAfterApply = 0;
    let appliedSteps: AppliedStepRecord[] = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        const body = chunks.length
          ? (JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>)
          : {};
        const m =
          /^\/internal\/v1\/operations\/([^/]+)(?:\/(apply|transmit|projection|card-notes|lease|cancel))?$/.exec(
            url.pathname,
          );
        const action = m?.[2] ?? '';
        const send = (status: number, payload: unknown) => {
          res.writeHead(status, { 'content-type': 'application/json' });
          res.end(JSON.stringify(payload));
        };
        if (req.method === 'GET' && url.pathname === '/health') {
          return send(200, makeSidecarHealthResponse());
        }
        if (req.method === 'POST' && url.pathname === '/internal/v1/operations') {
          applySent = false;
          getsAfterApply = 0;
          appliedSteps = [];
          return send(
            202,
            makeSidecarAcceptedResponse(String(body.operationId), 'preflight', false, []),
          );
        }
        const opId = decodeURIComponent(m?.[1] ?? 'op');
        if (req.method === 'GET' && action === 'projection') {
          const phase = url.searchParams.get('phase') === 'applied' ? 'applied' : 'preflight';
          return send(
            200,
            makeSidecarProjectionResponse(
              opId,
              phase,
              phase === 'applied' ? portalAfterGrid : portalStart,
            ),
          );
        }
        if (req.method === 'POST' && action === 'apply') {
          applySent = true;
          const steps = (body.steps as CloudStep[]) ?? [];
          appliedSteps = steps.map((s) => ({
            stepId: s.stepId,
            kind: s.kind,
            status: 'applied',
            at: new Date().toISOString(),
          }));
          if (mode === 'apply_state_err') {
            void run(
              store,
              `UPDATE gate_cloud_operations SET status = 'conflict' WHERE operation_id = $1`,
              [opId],
            ).then(() =>
              send(202, makeSidecarAcceptedResponse(opId, 'applying', false, appliedSteps)),
            );
            return;
          }
          return send(202, makeSidecarAcceptedResponse(opId, 'applying', false, []));
        }
        if (req.method === 'GET' && !action) {
          if (applySent && mode === 'apply_state_err') {
            getsAfterApply += 1;
            req.socket.destroy();
            return;
          }
          return send(
            200,
            makeSidecarOperationState({
              operationId: opId,
              phase: applySent ? 'applied' : 'preflight_ready',
              progress: { completed: 1, total: 1 },
              appliedSteps: applySent ? appliedSteps : [],
              applyCompleted: applySent,
              grantUntil: Date.now() + 300_000,
            }),
          );
        }
        if (req.method === 'POST' && action === 'card-notes') {
          return send(
            202,
            makeSidecarAcceptedResponse(
              opId,
              applySent ? 'applied' : 'preflight_ready',
              applySent,
              applySent ? appliedSteps : [],
            ),
          );
        }
        if (req.method === 'GET' && action === 'card-notes') {
          if (!applySent) {
            return send(
              200,
              makeSidecarCardNotesResponse({
                operationId: opId,
                phase: 'preflight_ready',
                status: 'done',
                completed: 1,
                total: 1,
                grantUntil: Date.now() + 300_000,
                applyCompleted: false,
                appliedSteps: [],
                owners: [
                  {
                    tab: 'resident',
                    directoryCode: '101',
                    cards: [{ device: '00101', notes: 'keep' }],
                  },
                ],
              }),
            );
          }
          return send(
            200,
            makeSidecarCardNotesResponse({
              operationId: opId,
              phase: 'applied',
              status: 'failed',
              completed: 0,
              total: 1,
              grantUntil: Date.now() + 300_000,
              applyCompleted: true,
              appliedSteps,
              error: {
                code: 'CLOUD_STATE_CONFLICT',
                message: 'Owner fields changed while reading card notes.',
                details: {
                  conflicts: [{ kind: 'resident', directoryCode: '101', fields: ['phone'] }],
                },
              },
            }),
          );
        }
        if (req.method === 'POST' && action === 'cancel') {
          if (mode === 'lost_cancel_conflicts' && applySent) {
            return send(404, makeSidecarErrorResponse('OPERATION_NOT_FOUND', 'gone'));
          }
          return send(200, makeSidecarCancelResponse(opId, appliedSteps, applySent));
        }
        return send(404, makeSidecarErrorResponse('OPERATION_NOT_FOUND', 'gone'));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected TCP address');
    try {
      const url = `http://127.0.0.1:${addr.port}`;
      const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
      const transport = createDkCloudOverlayTransport(gate, makeDummyInner(), {
        config: makeCloudConfig(url),
        store,
        client,
        decodeWorking: decodeS30,
        vocab: CAPTURED_VOCAB,
        pollIntervalMs: 1,
      });
      const plan = await transport.planSend({
        store,
        phone: GATE_PHONE,
        caps: CLOUD_CAPS,
        prefs: {},
        prepareSend,
        decodeWorking: decodeS30,
      });

      await assert.rejects(
        () => transport.push(dummyReq, { files: plan.files, plan, actor: 'admin' }),
        (err: unknown) => err instanceof CloudOperationStateError && !isDbError(err),
      );
      assert.equal(getsAfterApply, 0, '/apply state mismatch must exit without polling');

      // Part 2: lost evidence after post-apply card-notes failure keeps sanitized conflicts.
      mode = 'lost_cancel_conflicts';
      await assert.rejects(
        () => transport.push(dummyReq, { files: plan.files, plan, actor: 'admin' }),
        (err: unknown) =>
          err instanceof DkCloudOperationError &&
          err.conflicts?.some(
            (c) => c.kind === 'resident' && c.directoryCode === '101' && c.fields.includes('phone'),
          ) === true,
      );
    } finally {
      server.close();
    }
  }),
);

test(
  'LL-6: recovery of transmitting row with transmit_completed=true moves straight to verifying and requires matching pull even with sidecar gone',
  withStore(async (store) => {
    const baseBufs = makeSynthBuffers();
    const workBufs = applyBoardSettings(cloneBuffers(baseBufs), { talkTime: '2:00' });
    const baseFiles = buffersToFiles(baseBufs);
    const workFiles = buffersToFiles(workBufs);
    await seedCloudGate(store, baseFiles);
    await saveCacheFiles(store, GATE_PHONE, workFiles, 255);
    const portalStart = makeSynthPortal();
    const opId = crypto.randomUUID();
    const nowMs = Date.now();
    await createPreflightOperation(store, {
      operationId: opId,
      phone: GATE_PHONE,
      accountLockKey: ACCOUNT_KEY,
      entrySystemId: ENTRY_ID,
      accountFenceUntil: new Date(nowMs + 60_000),
      actor: 'admin',
      jobOrigin: 'web',
      preparedAt: new Date(nowMs),
      baseMode: 255,
      workingMode: 255,
      nonBinaryIntent: { enabled: true, tracker1: true, tracker2: false },
    });
    await beginApplying(store, {
      operationId: opId,
      transferMode: 'full',
      accountFenceUntil: new Date(nowMs + 60_000),
      preparedAt: new Date(nowMs),
      actor: 'admin',
      jobOrigin: 'web',
      baseMode: 255,
      workingMode: 255,
      nonBinaryIntent: { enabled: true, tracker1: true, tracker2: false },
      stepPlan: [],
      baseFiles,
      workingFiles: workFiles,
      snapshot: { reason: 'pre_apply', projection: portalStart },
    });
    await settleFromEvidence(store, {
      operationId: opId,
      expectedStatus: 'applying',
      evidence: {
        kind: 'authoritative',
        phase: 'applied',
        appliedSteps: [],
        applyCompleted: true,
      },
      transmitFenceUntil: new Date(nowMs + 60_000),
    });
    await markTransmitting(store, opId, {
      dataCommSessionId: 'DCS-LL6',
      transmitCompleted: true,
    });

    // Sidecar is completely absent (client: null); recovery moves straight to verifying and runs check pull.
    let pullRan = false;
    const failedPullOp = await recoverCloudOperation({
      store,
      operation: must(await getCloudOperation(store, opId)),
      client: null,
      now: () => nowMs,
      pollIntervalMs: 1,
      retireTrackerZeroSent: (tx, id) => retireTrackerZeroSent(tx, GATE_PHONE, id),
      verifyWithSoapPull: async (op) => {
        pullRan = true;
        assert.equal(op.status, 'verifying');
        assert.equal(op.transmitCompleted, true);
        assert.equal(op.dataCommSessionId, 'DCS-LL6');
        throw new Error('soap pull failed');
      },
    });
    assert.equal(pullRan, true);
    assert.equal(failedPullOp?.status, 'transmit_unknown');
    assert.equal(failedPullOp?.transmitCompleted, true);
    assert.equal(failedPullOp?.dataCommSessionId, 'DCS-LL6');

    // Only a matching SOAP pull settles verified.
    const verified = await settleVerified(store, {
      operationId: opId,
      phone: GATE_PHONE,
      expectedStatus: 'transmit_unknown',
    });
    assert.equal(verified.status, 'verified');
  }),
);

test(
  'cancelled card delete and statistics mismatch emit scoped admin messages and repair_in_portal recovery',
  withStore(async (store) => {
    const baseFiles = synthFiles();
    const work = makeSynthBuffers();
    writeResidentEntry(work, 0, {
      code: '101',
      name: 'ALICE',
      phone: '5550100',
      sec: 1,
      elev: 1,
      cards: [],
    });
    const workFiles = buffersToFiles(work);
    const gate = await seedCloudGate(store, baseFiles);
    await saveCacheFiles(store, GATE_PHONE, workFiles, 255);
    await setPrefs(store, GATE_PHONE, {
      tracker: { enabled: false, tracker1: false, tracker2: false },
    });
    const portal = makeSynthPortal();
    await withFakeSidecar(portal, async (url, fake) => {
      const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
      const transport = createDkCloudOverlayTransport(gate, makeDummyInner(), {
        config: makeCloudConfig(url),
        store,
        client,
        decodeWorking: decodeS30,
        vocab: CAPTURED_VOCAB,
        pollIntervalMs: 5,
      });

      // 1) Single cancelled card delete (stillPresent: true).
      fake.customApplyError = {
        code: 'CLOUD_PARTIAL_APPLY',
        message: 'raw sdk message with 101 and 77666',
        details: {
          reason: 'unexpected_device_delete_panel',
          tab: 'resident',
          directoryCode: '101',
          deviceNumber: '77666',
          stillPresent: true,
        },
        appliedSteps: [
          {
            stepId: 'del-1',
            kind: 'delete_device',
            status: 'indeterminate',
            at: new Date().toISOString(),
          },
        ],
      };
      const plan1 = await transport.planSend({
        store,
        phone: GATE_PHONE,
        caps: CLOUD_CAPS,
        prefs: { tracker: { enabled: false, tracker1: false, tracker2: false } },
        prepareSend: allowUneditedSend,
        decodeWorking: decodeS30,
      });
      await assert.rejects(
        () =>
          transport.push(dummyReq, {
            files: plan1.files,
            plan: plan1,
            actor: 'admin',
            jobOrigin: 'web',
          }),
        (err: unknown) => {
          assert.ok(err instanceof DkCloudOperationError);
          assert.equal(err.recovery, 'repair_in_portal');
          assert.match(err.message, /Not sent, nothing changed/i);
          assert.equal(err.message.includes('101'), false);
          assert.equal(err.message.includes('77666'), false);
          assert.equal(err.conflicts, undefined);
          assert.match(err.adminMessage ?? '', /101/);
          assert.match(err.adminMessage ?? '', /77666/);
          assert.match(err.adminMessage ?? '', /by hand on the DoorKing website/i);
          assert.deepEqual(err.adminConflicts, [
            { kind: 'card', directoryCode: '101', fields: ['device'] },
          ]);
          return true;
        },
      );

      // 2) Earlier write already saved + later cancelled card delete.
      fake.customApplyError = {
        code: 'CLOUD_PARTIAL_APPLY',
        message: 'raw sdk message',
        details: {
          reason: 'unexpected_device_delete_panel',
          tab: 'resident',
          directoryCode: '101',
          deviceNumber: '77666',
          stillPresent: true,
        },
        appliedSteps: [
          {
            stepId: 'upd-1',
            kind: 'update_resident',
            status: 'applied',
            at: new Date().toISOString(),
          },
          {
            stepId: 'del-1',
            kind: 'delete_device',
            status: 'indeterminate',
            at: new Date().toISOString(),
          },
        ],
      };
      const plan2 = await transport.planSend({
        store,
        phone: GATE_PHONE,
        caps: CLOUD_CAPS,
        prefs: { tracker: { enabled: false, tracker1: false, tracker2: false } },
        prepareSend,
        decodeWorking: decodeS30,
      });
      await assert.rejects(
        () =>
          transport.push(dummyReq, {
            files: plan2.files,
            plan: plan2,
            actor: 'admin',
            jobOrigin: 'web',
          }),
        (err: unknown) => {
          assert.ok(err instanceof DkCloudOperationError);
          assert.equal(err.recovery, 'repair_in_portal');
          assert.match(err.message, /Earlier changes were saved in DK Cloud/i);
          assert.equal(err.message.includes('77666'), false);
          assert.match(err.adminMessage ?? '', /Earlier changes were saved in DK Cloud/i);
          assert.match(err.adminMessage ?? '', /77666/);
          return true;
        },
      );

      // 3) Post-apply statistics mismatch keeps clear totals message (not "applied only part").
      fake.customApplyError = {
        code: 'CLOUD_PARTIAL_APPLY',
        message: 'raw stats',
        details: {
          reason: 'statistics_count_mismatch',
          actualResidents: 10,
          expectedResidents: 11,
          actualVendors: 2,
          expectedVendors: 2,
          actualDevices: 20,
          expectedDevices: 21,
        },
        appliedSteps: [
          {
            stepId: 'upd-1',
            kind: 'update_resident',
            status: 'applied',
            at: new Date().toISOString(),
          },
        ],
      };
      const plan3 = await transport.planSend({
        store,
        phone: GATE_PHONE,
        caps: CLOUD_CAPS,
        prefs: { tracker: { enabled: false, tracker1: false, tracker2: false } },
        prepareSend,
        decodeWorking: decodeS30,
      });
      await assert.rejects(
        () =>
          transport.push(dummyReq, {
            files: plan3.files,
            plan: plan3,
            actor: 'admin',
            jobOrigin: 'web',
          }),
        (err: unknown) => {
          assert.ok(err instanceof DkCloudOperationError);
          assert.equal(err.message.includes('applied only part'), false);
          assert.match(err.message, /do not match DoorKing's own totals/i);
          assert.equal(err.message.includes('10/11'), false);
          assert.match(err.adminMessage ?? '', /residents 10\/11, vendors 2\/2, devices 20\/21/);
          return true;
        },
      );
    });
  }),
);

test(
  'transmit progress streams deduplicated redacted DoorKing lines, heartbeats, failure last line, and no-row timeout',
  withStore(async (store) => {
    const files = synthFiles();
    const gate = await seedCloudGate(store, files);
    const portal = makeSynthPortal();

    const runScenario = async (
      polls: Array<(opId: string, now: number) => SidecarOperationState>,
      advanceClock: (pollIdx: number, current: number) => number,
    ): Promise<{
      statusLines: string[];
      result?: PushResult;
      error?: unknown;
    }> => {
      await run(store, `DELETE FROM gate_cloud_operations WHERE phone = $1`, [GATE_PHONE]);
      let fakeNow = Date.now();
      let currentOpId = '';
      let txPoll = 0;
      const server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          const urlPath = (req.url ?? '/').split('?')[0] ?? '/';
          const send = (status: number, body: unknown) => {
            res.writeHead(status, { 'content-type': 'application/json' });
            res.end(JSON.stringify(body));
          };
          if (req.method === 'POST' && urlPath === '/internal/v1/operations') {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
              operationId: string;
            };
            currentOpId = parsed.operationId;
            return send(202, makeSidecarAcceptedResponse(currentOpId, 'preflight'));
          }
          if (urlPath.endsWith('/projection')) {
            const phase = (req.url ?? '').includes('applied') ? 'applied' : 'preflight';
            return send(200, makeSidecarProjectionResponse(currentOpId, phase, portal));
          }
          if (req.method === 'POST' && urlPath.endsWith('/apply')) {
            return send(202, makeSidecarAcceptedResponse(currentOpId, 'applied'));
          }
          if (urlPath.endsWith('/card-notes')) {
            if (req.method === 'POST') {
              return send(202, makeSidecarAcceptedResponse(currentOpId, 'applied'));
            }
            return send(200, {
              operationId: currentOpId,
              phase: 'applied',
              status: 'done',
              completed: 1,
              total: 1,
              applyCompleted: true,
              appliedSteps: [],
              grantUntil: fakeNow + 300_000,
              owners: [
                {
                  tab: 'resident',
                  directoryCode: '101',
                  cards: [{ device: '00508', notes: '' }],
                },
              ],
            });
          }
          if (req.method === 'POST' && urlPath.endsWith('/transmit')) {
            return send(202, makeSidecarAcceptedResponse(currentOpId, 'transmitting'));
          }
          if (req.method === 'GET' && urlPath === `/internal/v1/operations/${currentOpId}`) {
            const next = polls[Math.min(txPoll, polls.length - 1)];
            if (!next) return send(404, makeSidecarErrorResponse('OPERATION_NOT_FOUND', 'gone'));
            if (txPoll > 0) fakeNow = advanceClock(txPoll, fakeNow);
            const state = next(currentOpId, fakeNow);
            txPoll += 1;
            return send(200, state);
          }
          return send(404, makeSidecarErrorResponse('OPERATION_NOT_FOUND', 'gone'));
        });
      });
      const listened = Promise.withResolvers<void>();
      server.listen(0, '127.0.0.1', () => listened.resolve());
      await listened.promise;
      const addr = server.address();
      if (!addr || typeof addr === 'string') throw new Error('Expected TCP address');
      const statusLines: string[] = [];
      try {
        const url = `http://127.0.0.1:${addr.port}`;
        const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
        const transport = createDkCloudOverlayTransport(gate, makeDummyInner(), {
          config: makeCloudConfig(url),
          store,
          client,
          decodeWorking: decodeS30,
          vocab: CAPTURED_VOCAB,
          pollIntervalMs: 1,
          now: () => fakeNow,
        });
        const plan = await transport.planSend({
          store,
          phone: GATE_PHONE,
          caps: CLOUD_CAPS,
          prefs: {},
          prepareSend: allowUneditedSend,
          decodeWorking: decodeS30,
        });
        try {
          const result = await transport.push(dummyReq, {
            files: plan.files,
            plan,
            actor: 'admin',
            onStatus: (line) => statusLines.push(line),
          });
          return { statusLines, result };
        } catch (error) {
          return { statusLines, error };
        }
      } finally {
        const closed = Promise.withResolvers<void>();
        server.close(() => closed.resolve());
        await closed.promise;
      }
    };

    const baseState = (opId: string, now: number, overrides: Partial<SidecarOperationState>) =>
      makeSidecarOperationState({
        operationId: opId,
        phase: 'transmitting',
        sendTriggered: true,
        applyCompleted: true,
        appliedSteps: [],
        progress: { completed: 0, total: 1 },
        grantUntil: now + 300_000,
        ...overrides,
      });

    // 1. Waiting heartbeat + growing multi-line CRLF/LF log + dedupe + redaction + Succeeded
    const preflightReady: (opId: string, now: number) => SidecarOperationState = (opId, now) =>
      baseState(opId, now, {
        phase: 'preflight_ready',
        sendTriggered: false,
        applyCompleted: false,
      });
    const appliedReady: (opId: string, now: number) => SidecarOperationState = (opId, now) =>
      baseState(opId, now, { phase: 'applied', sendTriggered: false, applyCompleted: true });
    const ok = await runScenario(
      [
        preflightReady,
        appliedReady,
        (opId, now) => baseState(opId, now, { sendReceiptId: '7000001', dataCommSessionId: null }),
        (opId, now) => baseState(opId, now, { sendReceiptId: '7000001', dataCommSessionId: null }),
        (opId, now) =>
          baseState(opId, now, {
            sendReceiptId: '7000001',
            dataCommSessionId: '900000010',
            sessionLog: 'Sending All Data: 1-2-3\r\nToken dkg_0123456789ab_example_token\n',
          }),
        (opId, now) =>
          baseState(opId, now, {
            phase: 'transmit_complete',
            terminalStatus: 'completed',
            grantUntil: null,
            sendReceiptId: '7000001',
            dataCommSessionId: '900000010',
            sessionLog:
              'Sending All Data: 1-2-3\r\nToken dkg_0123456789ab_example_token\nSession Complete: Success',
          }),
      ],
      (idx, cur) => (idx === 3 ? cur + 31_000 : cur),
    );
    assert.equal(ok.error, undefined);
    assert.equal(ok.result?.status, 'Complete');
    assert.equal(
      ok.statusLines.filter((l) => l === 'DoorKing accepted the send. Waiting for DoorKing log…')
        .length,
      1,
    );
    assert.equal(
      ok.statusLines.some((l) => /Still waiting for DoorKing \(31 s\)/.test(l)),
      true,
    );
    assert.equal(ok.statusLines.filter((l) => l === 'Sending All Data: 1-2-3').length, 1);
    assert.equal(
      ok.statusLines.some((l) => l.includes('dkg_0123456789ab_example_token')),
      false,
    );
    assert.equal(ok.statusLines.includes('Session Complete: Success'), true);
    assert.equal(ok.result?.transmitTerminalRowEnded, true);

    // 2. Failure shows DoorKing's own last line in message
    const failed = await runScenario(
      [
        preflightReady,
        appliedReady,
        (opId, now) =>
          baseState(opId, now, {
            phase: 'failed',
            terminalStatus: 'failed',
            grantUntil: null,
            sendReceiptId: '7000002',
            dataCommSessionId: '900000011',
            sessionLog: 'Sending All Data: 1-2-3\r\nBusy signal',
            error: {
              code: 'CLOUD_TRANSPORT_ERROR',
              message: 'Failed to communicate with DK Cloud.',
              details: { reason: 'session_log_failed', sessionLogLastLine: 'Busy signal' },
            },
          }),
      ],
      (_idx, cur) => cur,
    );
    assert.equal(failed.error, undefined);
    assert.equal(failed.result?.status, 'Verifying');
    assert.equal(failed.result?.cloudOperation?.status, 'verifying');
    assert.match(failed.result?.transmitWarning ?? '', /DoorKing accepted the send/);
    assert.match(failed.result?.transmitWarning ?? '', /Busy signal/);
    assert.equal(failed.result?.transmitTerminalRowEnded, true);

    // 3. Timeout without a row returns Verifying with unknown-result warning so auto check-pull runs
    const timedOut = await runScenario(
      [
        preflightReady,
        appliedReady,
        (opId, now) =>
          baseState(opId, now, {
            phase: 'failed',
            terminalStatus: 'failed',
            grantUntil: null,
            sendReceiptId: '7000003',
            dataCommSessionId: null,
            error: {
              code: 'TIMEOUT',
              message: 'DK Cloud operation timed out.',
              details: { sessionLogMatched: false },
            },
          }),
      ],
      (_idx, cur) => cur,
    );
    assert.equal(timedOut.error, undefined);
    assert.equal(timedOut.result?.status, 'Verifying');
    assert.equal(timedOut.result?.cloudOperation?.status, 'verifying');
    assert.match(timedOut.result?.transmitWarning ?? '', /DoorKing accepted the send/);
    assert.match(timedOut.result?.transmitWarning ?? '', /result is unknown/);
    assert.equal(timedOut.result?.transmitTerminalRowEnded, undefined);

    // 4. Missing receipt + unrecognized post-trigger failed error uses neutral wording and default warning
    const noReceipt = await runScenario(
      [
        preflightReady,
        appliedReady,
        (opId, now) => baseState(opId, now, { sendReceiptId: null, dataCommSessionId: null }),
        (opId, now) =>
          baseState(opId, now, {
            phase: 'failed',
            terminalStatus: 'failed',
            grantUntil: null,
            sendReceiptId: null,
            dataCommSessionId: null,
            error: {
              code: 'CLOUD_INCOMPLETE_READ',
              message: 'Session log grid missing',
            },
          }),
      ],
      (_idx, cur) => cur,
    );
    assert.equal(noReceipt.error, undefined);
    assert.equal(noReceipt.result?.status, 'Verifying');
    assert.equal(
      noReceipt.statusLines.some((l) =>
        /Send was started; DoorKing has not confirmed it yet/.test(l),
      ),
      true,
    );
    assert.equal(
      noReceipt.statusLines.some((l) => /DoorKing accepted the send/.test(l)),
      false,
    );
    assert.match(
      noReceipt.result?.transmitWarning ?? '',
      /Send was started; DoorKing has not confirmed it yet, and the result of the send is unknown\./,
    );

    // 5. Matched row with empty text emits sending line and 30s heartbeats until text arrives, then Failure (Connection).
    const emptyRunning = await runScenario(
      [
        preflightReady,
        appliedReady,
        (opId, now) =>
          baseState(opId, now, {
            sendReceiptId: '7000005',
            dataCommSessionId: '12-34-567',
            sessionLog: '',
          }),
        (opId, now) =>
          baseState(opId, now, {
            sendReceiptId: '7000005',
            dataCommSessionId: '12-34-567',
            sessionLog: '',
          }),
        (opId, now) =>
          baseState(opId, now, {
            sendReceiptId: '7000005',
            dataCommSessionId: '12-34-567',
            sessionLog: '',
          }),
        (opId, now) =>
          baseState(opId, now, {
            phase: 'failed',
            terminalStatus: 'failed',
            grantUntil: null,
            sendReceiptId: '7000005',
            dataCommSessionId: '12-34-567',
            sessionLog:
              '192.0.2.1:2000 is not open\r\nCOM done: 01/01/27\r\nSession Complete: Failure (Connection)',
            error: {
              code: 'CLOUD_TRANSPORT_ERROR',
              message: 'Failed to communicate with DK Cloud.',
              details: {
                reason: 'session_log_failed',
                sessionLogLastLine: 'Session Complete: Failure (Connection)',
                sessionLogMatched: true,
              },
            },
          }),
      ],
      (idx, cur) => (idx === 3 ? cur + 31_000 : idx === 4 ? cur + 60_000 : cur),
    );
    assert.equal(emptyRunning.error, undefined);
    assert.equal(emptyRunning.result?.status, 'Verifying');
    assert.equal(emptyRunning.result?.transmitConnectionFailed, true);
    assert.equal(
      emptyRunning.statusLines.filter(
        (l) => l === 'DoorKing is sending the data to the gate (session 12-34-567).',
      ).length,
      1,
    );
    assert.equal(emptyRunning.statusLines.includes('DoorKing is still sending (31 s).'), true);
    assert.equal(emptyRunning.statusLines.includes('DoorKing is still sending (91 s).'), true);
    assert.equal(
      emptyRunning.statusLines.some((l) => /has not confirmed it yet/.test(l)),
      false,
    );
    assert.equal(
      emptyRunning.result?.transmitWarning?.includes('192.0.2.1:2000 is not open'),
      false,
    );
    assert.match(emptyRunning.result?.transmitWarning ?? '', /Failure \(Connection\)/);
    assert.equal(emptyRunning.result?.transmitTerminalRowEnded, true);

    // 6. Malformed session ID is omitted from the progress line; running timeout keeps account fence.
    const malformedId = await runScenario(
      [
        preflightReady,
        appliedReady,
        (opId, now) =>
          baseState(opId, now, {
            sendReceiptId: '7000006',
            dataCommSessionId: 'bad\nsecret',
            sessionLog: '',
          }),
        (opId, now) =>
          baseState(opId, now, {
            phase: 'failed',
            terminalStatus: 'failed',
            grantUntil: null,
            sendReceiptId: '7000006',
            dataCommSessionId: 'bad\nsecret',
            error: {
              code: 'TIMEOUT',
              message: 'Timed out while running.',
              details: { sessionLogMatched: true },
            },
          }),
      ],
      (_idx, cur) => cur,
    );
    assert.equal(
      malformedId.statusLines.includes('DoorKing is sending the data to the gate.'),
      true,
    );
    assert.equal(
      malformedId.statusLines.some((l) => l.includes('bad') || l.includes('secret')),
      false,
    );
    assert.equal(malformedId.result?.transmitTerminalRowEnded, undefined);
  }),
);

test(
  'two consecutive verified DK Cloud sends both plan full, and matching preflight clears trackerUnsent even without transmit proof',
  withStore(async (store) => {
    const files = synthFiles();
    const gate = await seedCloudGate(store, files);
    const off = { enabled: false, tracker1: false, tracker2: false };
    await setPrefs(store, GATE_PHONE, { tracker: off, trackerUnsent: true });

    const state1 = series30Adapter.directory.decodeWorking(files, 255);
    const edit1 = series30Adapter.directory.buildFiles(files, 255, {
      ...state1,
      residents: state1.residents.map((r) =>
        r.directoryCode === '101' ? { ...r, name: 'ALICE ONE' } : r,
      ),
    });
    await saveCacheFiles(store, GATE_PHONE, edit1, 255);
    const portal1 = makeSynthPortal();
    const portalAfter1 = makeSynthPortal({
      overrides: {
        residents: [
          makePortalResident({
            id: 'res-101',
            directoryCode: '101',
            name: 'ALICE ONE',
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
    await withFakeSidecar(portal1, async (url, fake) => {
      fake.appliedProjection = portalAfter1;
      const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
      const transport = createDkCloudOverlayTransport(gate, makeDummyInner(), {
        config: makeCloudConfig(url),
        store,
        client,
        decodeWorking: decodeS30,
        vocab: CAPTURED_VOCAB,
        pollIntervalMs: 5,
      });
      const plan1 = await transport.planSend({
        store,
        phone: GATE_PHONE,
        caps: CLOUD_CAPS,
        prefs: await getPrefs(store, GATE_PHONE),
        prepareSend,
        decodeWorking: decodeS30,
      });
      const pushed1 = await transport.push(dummyReq, {
        files: plan1.files,
        plan: plan1,
        actor: 'admin',
      });
      const op1 = must(pushed1.cloudOperation);
      assert.equal(op1.transferMode, 'full');
      const s1 = await settleS30({
        store,
        operation: op1,
        expectedStatus: 'verifying',
        pulledFiles: edit1,
        modeEvidence: (f) => series30Adapter.directory.modeEvidence?.(f) ?? null,
        checkRoundTrip: (f, m) => series30Adapter.directory.checkRoundTrip(f, m),
      });
      assert.equal(s1.ok, true);
      assert.equal((await getCloudOperation(store, op1.operationId))?.status, 'verified');
      assert.equal((await getPrefs(store, GATE_PHONE)).trackerUnsent, undefined);

      // Re-set trackerUnsent for a second send whose preflight matches portal Off; second send must still plan full.
      await setPrefs(store, GATE_PHONE, { tracker: off, trackerUnsent: true });
      const edit2 = series30Adapter.directory.buildFiles(edit1, 255, {
        ...series30Adapter.directory.decodeWorking(edit1, 255),
        residents: series30Adapter.directory
          .decodeWorking(edit1, 255)
          .residents.map((r) => (r.directoryCode === '101' ? { ...r, name: 'ALICE TWO' } : r)),
      });
      await saveCacheFiles(store, GATE_PHONE, edit2, 255);
      fake.preflightProjection = portalAfter1;
      fake.appliedProjection = makeSynthPortal({
        overrides: {
          residents: [
            makePortalResident({
              id: 'res-101',
              directoryCode: '101',
              name: 'ALICE TWO',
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
      const plan2 = await transport.planSend({
        store,
        phone: GATE_PHONE,
        caps: CLOUD_CAPS,
        prefs: await getPrefs(store, GATE_PHONE),
        prepareSend,
        decodeWorking: decodeS30,
      });
      assert.equal(plan2.cloud?.clockWarning, true);
      const pushed2 = await transport.push(dummyReq, {
        files: plan2.files,
        plan: plan2,
        actor: 'admin',
      });
      const op2 = must(pushed2.cloudOperation);
      assert.equal(op2.transferMode, 'full');
      await run(
        store,
        'UPDATE gate_cloud_operations SET transmit_completed = FALSE WHERE operation_id = $1',
        [op2.operationId],
      );
      const op2Reloaded = must(await getCloudOperation(store, op2.operationId));
      const s2 = await settleS30({
        store,
        operation: op2Reloaded,
        expectedStatus: 'verifying',
        pulledFiles: edit2,
        modeEvidence: (f) => series30Adapter.directory.modeEvidence?.(f) ?? null,
        checkRoundTrip: (f, m) => series30Adapter.directory.checkRoundTrip(f, m),
      });
      assert.equal(s2.ok, true);
      assert.equal((await getCloudOperation(store, op2.operationId))?.status, 'verified');
      assert.equal((await getPrefs(store, GATE_PHONE)).trackerUnsent, undefined);
    });
  }),
);

test(
  'DK Cloud transport: switch-on + relay 0 time transmits once; Tracker 1, missing-control, M-3, and midnight refusals do 0 writes with ± forceOverwrite',
  withStore(async (store) => {
    const baseBufs = makeSynthBuffers();
    const baseFiles = buffersToFiles(baseBufs);
    const gate = await seedCloudGate(store, baseFiles);

    // 1. Switch-on + changed relay 0 time through one successful transmit, with default names and
    // with custom names of relays 3..10 that the website kept while Tracker was off.
    const onBufs = applyBoardSettings(cloneBuffers(baseBufs), {
      relay0Time: '9',
      relay2Time: '0',
    });
    await saveCacheFiles(store, GATE_PHONE, buffersToFiles(onBufs), 255);
    await setPrefs(store, GATE_PHONE, {
      tracker: { enabled: true, tracker1: false, tracker2: true },
    });
    const portalOff = makeSynthPortal({ trackerEnabled: false });
    for (const keptCustomNames of [false, true]) {
      await run(store, 'DELETE FROM gate_cloud_operations WHERE phone = $1', [GATE_PHONE]);
      await withFakeSidecar(portalOff, async (url, fake) => {
        const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
        const transport = createDkCloudOverlayTransport(gate, makeDummyInner(), {
          config: makeCloudConfig(url),
          store,
          client,
          decodeWorking: decodeS30,
          vocab: CAPTURED_VOCAB,
          pollIntervalMs: 1,
        });
        const plan = await transport.planSend({
          store,
          phone: GATE_PHONE,
          caps: CLOUD_CAPS,
          prefs: await getPrefs(store, GATE_PHONE),
          prepareSend,
          decodeWorking: decodeS30,
        });
        const switchedOn = expectedPortalAfter(
          portalOff,
          planCloudSteps(
            projectBoardToCloudState(baseBufs, decodeS30(baseFiles, 255), {
              tracker: { enabled: false, tracker1: false, tracker2: false },
            }),
            projectBoardToCloudState(onBufs, decodeS30(buffersToFiles(onBufs), 255), {
              tracker: { enabled: true, tracker1: false, tracker2: true },
            }),
            portalOff,
            { blankLevel: '1', vocab: CAPTURED_VOCAB },
          ).steps,
        );
        if (keptCustomNames) {
          const expansion = switchedOn.relaysConfig.relays.filter((r) => r.index >= 3);
          assert.equal(expansion.length, 8);
          for (const relay of expansion) {
            relay.header = `Custom ${relay.index}`;
            relay.description = `Door ${relay.index}`;
          }
        }
        fake.appliedProjection = switchedOn;
        const pushed = await transport.push(dummyReq, {
          files: plan.files,
          plan,
          actor: 'admin',
          forceOverwrite: true,
        });
        assert.equal(pushed.status, 'Complete');
        assert.equal(fake.applyCount, 1);
        assert.equal(fake.transmitCount, 1);
        assert.deepEqual(
          fake.lastReceivedSteps.map((s) => s.kind),
          ['update_relays', 'update_system_info', 'update_relays'],
        );
        assert.equal(
          fake.lastReceivedSteps.some(
            (s) => s.kind === 'update_relays' && s.relays.some((r) => r.description !== undefined),
          ),
          false,
        );
      });
    }

    await run(store, 'DELETE FROM gate_cloud_operations WHERE phone = $1', [GATE_PHONE]);

    // 2. Tracker 1 website {true,true,true} and {true,true,false} -> off mixed with resident edit -> 0 writes ± forceOverwrite.
    const resBufs = cloneBuffers(baseBufs);
    writeResidentEntry(resBufs, 0, { code: '101', name: 'ALICE EDIT', phone: '5550100' });
    await saveCacheFiles(store, GATE_PHONE, buffersToFiles(resBufs), 255);
    await setPrefs(store, GATE_PHONE, {
      tracker: { enabled: false, tracker1: false, tracker2: false },
    });
    for (const tracker2Enabled of [true, false]) {
      const portalT1On = makeSynthPortal({
        trackerEnabled: true,
        tracker1Enabled: true,
        tracker2Enabled,
      });
      for (const forceOverwrite of [false, true]) {
        await withFakeSidecar(portalT1On, async (url, fake) => {
          const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
          const transport = createDkCloudOverlayTransport(gate, makeDummyInner(), {
            config: makeCloudConfig(url),
            store,
            client,
            decodeWorking: decodeS30,
            vocab: CAPTURED_VOCAB,
            pollIntervalMs: 1,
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
            () =>
              transport.push(dummyReq, { files: plan.files, plan, actor: 'admin', forceOverwrite }),
            /Tracker 1 is set differently on DoorKing's website/,
          );
          assert.equal(fake.applyCount, 0);
          assert.equal(fake.transmitCount, 0);
        });
      }
    }

    // 3. Tracker 2 already on, no saved switch, relay2Time '5' -> 0 writes ± forceOverwrite.
    const r5Bufs = applyBoardSettings(cloneBuffers(baseBufs), { relay2Time: '5' });
    await saveCacheFiles(store, GATE_PHONE, buffersToFiles(r5Bufs), 255);
    await setPrefs(store, GATE_PHONE, { tracker: undefined });
    const portalT2On = makeSynthPortal({
      trackerEnabled: true,
      tracker1Enabled: false,
      tracker2Enabled: true,
    });
    for (const forceOverwrite of [false, true]) {
      await withFakeSidecar(portalT2On, async (url, fake) => {
        const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
        const transport = createDkCloudOverlayTransport(gate, makeDummyInner(), {
          config: makeCloudConfig(url),
          store,
          client,
          decodeWorking: decodeS30,
          vocab: CAPTURED_VOCAB,
          pollIntervalMs: 1,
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
          () =>
            transport.push(dummyReq, { files: plan.files, plan, actor: 'admin', forceOverwrite }),
          /Turn Tracker 2 on in Gate Config, then send again\./,
        );
        assert.equal(fake.applyCount, 0);
        assert.equal(fake.transmitCount, 0);
      });
    }

    // 4. Midnight-crossing hold-open window the website lacks -> 0 writes ± forceOverwrite.
    const midnightBufs = applyBoardSettings(cloneBuffers(baseBufs), {
      holdOpen1Begin: '22:00',
      holdOpen1End: '06:00',
      holdOpen1Days: '0111110',
    });
    await saveCacheFiles(store, GATE_PHONE, buffersToFiles(midnightBufs), 255);
    for (const forceOverwrite of [false, true]) {
      await withFakeSidecar(portalOff, async (url, fake) => {
        const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
        const transport = createDkCloudOverlayTransport(gate, makeDummyInner(), {
          config: makeCloudConfig(url),
          store,
          client,
          decodeWorking: decodeS30,
          vocab: CAPTURED_VOCAB,
          pollIntervalMs: 1,
        });
        const plan = await transport.planSend({
          store,
          phone: GATE_PHONE,
          caps: CLOUD_CAPS,
          prefs: await getPrefs(store, GATE_PHONE),
          prepareSend,
          decodeWorking: decodeS30,
        });
        assert.deepEqual(plan.sendBlockers, []);
        await assert.rejects(
          () =>
            transport.push(dummyReq, { files: plan.files, plan, actor: 'admin', forceOverwrite }),
          /DK Cloud cannot save a time window that crosses midnight\./,
        );
        assert.equal(fake.applyCount, 0);
        assert.equal(fake.transmitCount, 0);
      });
    }

    await run(store, 'DELETE FROM gate_cloud_operations WHERE phone = $1', [GATE_PHONE]);

    // 5. Missing Tracker 1 control with unchanged target {true, false, true} + relay 0 time edit -> 0 writes.
    const missingCtrlBufs = applyBoardSettings(cloneBuffers(baseBufs), {
      relay0Time: '8',
      relay2Time: '0',
    });
    await saveCacheFiles(store, GATE_PHONE, buffersToFiles(missingCtrlBufs), 255);
    await setPrefs(store, GATE_PHONE, {
      tracker: { enabled: true, tracker1: false, tracker2: true },
    });
    const portalMissingT1 = makeSynthPortal({ trackerEnabled: true });
    portalMissingT1.relaysConfig.tracker1Available = false;
    portalMissingT1.relaysConfig.tracker1Enabled = false;
    portalMissingT1.relaysConfig.tracker2Available = true;
    portalMissingT1.relaysConfig.tracker2Enabled = true;
    await withFakeSidecar(portalMissingT1, async (url, fake) => {
      const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
      const transport = createDkCloudOverlayTransport(gate, makeDummyInner(), {
        config: makeCloudConfig(url),
        store,
        client,
        decodeWorking: decodeS30,
        vocab: CAPTURED_VOCAB,
        pollIntervalMs: 1,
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
        () =>
          transport.push(dummyReq, {
            files: plan.files,
            plan,
            actor: 'admin',
            forceOverwrite: true,
          }),
        /Tracker switches aren't available in DK Cloud/,
      );
      assert.equal(fake.applyCount, 0);
      assert.equal(fake.transmitCount, 0);
    });

    await run(store, 'DELETE FROM gate_cloud_operations WHERE phone = $1', [GATE_PHONE]);

    // 6. The website already has the midnight-crossing row, so an unrelated talk time edit is sent.
    const untouchedBufs = applyBoardSettings(cloneBuffers(midnightBufs), { talkTime: '2:00' });
    const off = { enabled: false, tracker1: false, tracker2: false };
    await saveCacheFiles(store, GATE_PHONE, buffersToFiles(untouchedBufs), 255);
    await setPrefs(store, GATE_PHONE, { tracker: off });
    const portalMidnight = structuredClone(portalOff);
    const midnightRow = portalMidnight.holdOpen[0];
    assert.ok(midnightRow);
    midnightRow.beginTime = '10:00 PM';
    midnightRow.endTime = '06:00 AM';
    midnightRow.days = {
      sun: false,
      mon: true,
      tue: true,
      wed: true,
      thu: true,
      fri: true,
      sat: false,
    };
    await withFakeSidecar(portalMidnight, async (url, fake) => {
      const client = createCloudSidecarClient({ sidecarUrl: url, sidecarToken: TEST_TOKEN });
      const transport = createDkCloudOverlayTransport(gate, makeDummyInner(), {
        config: makeCloudConfig(url),
        store,
        client,
        decodeWorking: decodeS30,
        vocab: CAPTURED_VOCAB,
        pollIntervalMs: 1,
      });
      const plan = await transport.planSend({
        store,
        phone: GATE_PHONE,
        caps: CLOUD_CAPS,
        prefs: await getPrefs(store, GATE_PHONE),
        prepareSend,
        decodeWorking: decodeS30,
      });
      assert.deepEqual(plan.sendBlockers, []);
      fake.appliedProjection = expectedPortalAfter(
        portalMidnight,
        planCloudSteps(
          projectBoardToCloudState(baseBufs, decodeS30(baseFiles, 255), { tracker: off }),
          projectBoardToCloudState(untouchedBufs, decodeS30(buffersToFiles(untouchedBufs), 255), {
            tracker: off,
          }),
          portalMidnight,
          { blankLevel: '1', vocab: CAPTURED_VOCAB },
        ).steps,
      );
      const pushed = await transport.push(dummyReq, { files: plan.files, plan, actor: 'admin' });
      assert.equal(pushed.status, 'Complete');
      assert.equal(fake.applyCount, 1);
      assert.equal(fake.transmitCount, 1);
      assert.equal(
        fake.lastReceivedSteps.some((s) => s.kind === 'update_hold_open'),
        false,
      );
    });
  }),
);
