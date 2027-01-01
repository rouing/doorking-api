/**
 * @module test/helpers/sidecar-contract
 *
 * Shared builders for fake DK Cloud sidecar HTTP responses used across `api/test/`.
 * Keeps every fake payload aligned with `src/cloud-wire.ts` and `src/cloud-sidecar-client.ts`,
 * including `grantUntil: number | null` on both operation status and card-notes responses.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  AppliedStepRecord,
  CancelOperationResponse,
  OperationAcceptedResponse,
  OperationPhase,
  OperationProjectionResponse,
  PortalCard,
  PortalProjection,
  SidecarHealthResponse,
  SidecarOperationError,
  SidecarOperationState,
} from '../../src/cloud-wire.ts';
import { z } from 'zod';
import {
  appliedStepRecordSchema,
  cardNotesResponseSchema,
  cancelOperationResponseSchema,
  operationAcceptedResponseSchema,
  operationLeaseResponseSchema,
  operationStateResponseSchema,
  projectionResponseSchema,
  type OperationCardNotesResponse,
  type OperationLeaseResponse,
} from '../../src/cloud-sidecar-client.ts';

/** Fallback positive epoch-ms grant used by fake non-terminal sidecar states when none is passed. */
export const DEFAULT_FAKE_GRANT_UNTIL = 1_900_000_000_000;

/** Builds a `GET /health` response. */
export function makeSidecarHealthResponse(
  overrides: Partial<SidecarHealthResponse> = {},
): SidecarHealthResponse {
  return {
    ok: true,
    uptimeMs: 1_000,
    activeSessions: 0,
    maxSessions: 1,
    browserConnected: true,
    ...overrides,
  };
}

const DEFAULT_APPLY_COMPLETED_PHASES = new Set<OperationPhase>([
  'applied',
  'transmitting',
  'transmit_complete',
]);

/** Builds a `202` accepted response for `/operations`, `/apply`, `/transmit`, or `/card-notes`. */
export function makeSidecarAcceptedResponse(
  operationId: string,
  phase: OperationPhase,
  applyCompleted = DEFAULT_APPLY_COMPLETED_PHASES.has(phase),
  appliedSteps: AppliedStepRecord[] = [],
): OperationAcceptedResponse {
  return { operationId, phase, applyCompleted, appliedSteps };
}

/** Builds a `POST /internal/v1/operations/:id/lease` response. */
export function makeSidecarLeaseResponse(
  operationId: string,
  phase: OperationPhase,
  grantUntil: number,
  applyCompleted = DEFAULT_APPLY_COMPLETED_PHASES.has(phase),
  appliedSteps: AppliedStepRecord[] = [],
): OperationLeaseResponse {
  return { operationId, phase, applyCompleted, appliedSteps, grantUntil };
}

/** Input accepted by {@link makeSidecarOperationState}. */
export interface FakeOperationStateInput {
  operationId: string;
  phase: OperationPhase;
  progress?: SidecarOperationState['progress'];
  appliedSteps?: AppliedStepRecord[];
  dataCommSessionId?: string | null;
  sendTriggered?: boolean;
  activeSendSlots?: string[];
  sendReceiptId?: string | null;
  sessionLog?: string | null;
  applyCompleted?: boolean;
  terminalStatus?: SidecarOperationState['terminalStatus'];
  grantUntil?: number | null;
  error?: SidecarOperationError | null;
}

/**
 * Builds a `GET /internal/v1/operations/:id` response.
 * Mirrors the real sidecar invariant: `grantUntil` is a positive epoch-ms while non-terminal
 * and `null` once `terminalStatus !== null`.
 */
export function makeSidecarOperationState(input: FakeOperationStateInput): SidecarOperationState {
  const terminalStatus = input.terminalStatus ?? null;
  const grantUntil =
    input.grantUntil !== undefined
      ? input.grantUntil
      : terminalStatus === null
        ? DEFAULT_FAKE_GRANT_UNTIL
        : null;
  return {
    operationId: input.operationId,
    phase: input.phase,
    progress: input.progress ?? { completed: 0, total: 0 },
    appliedSteps: input.appliedSteps ?? [],
    dataCommSessionId: input.dataCommSessionId ?? null,
    sendReceiptId: input.sendReceiptId ?? null,
    sessionLog: input.sessionLog ?? null,
    sendTriggered: input.sendTriggered ?? false,
    activeSendSlots: input.activeSendSlots ?? [],
    applyCompleted: input.applyCompleted ?? DEFAULT_APPLY_COMPLETED_PHASES.has(input.phase),
    terminalStatus,
    grantUntil,
    error: input.error ?? null,
  };
}

/** Returns a copy of `state` with `grantUntil` and monotonic `applyCompleted` updated. */
export function withSidecarTerminalState(
  state: SidecarOperationState,
  overrides: Partial<SidecarOperationState>,
): SidecarOperationState {
  const next: SidecarOperationState = { ...state, ...overrides };
  if (overrides.applyCompleted === undefined) {
    next.applyCompleted = state.applyCompleted || DEFAULT_APPLY_COMPLETED_PHASES.has(next.phase);
  }
  if (overrides.grantUntil === undefined) {
    next.grantUntil =
      next.terminalStatus === null
        ? state.grantUntil !== null && state.grantUntil > 0
          ? state.grantUntil
          : DEFAULT_FAKE_GRANT_UNTIL
        : null;
  }
  return next;
}

/** Builds a `GET /internal/v1/operations/:id/projection` response. */
export function makeSidecarProjectionResponse(
  operationId: string,
  phase: 'preflight' | 'applied',
  projection: PortalProjection,
  fetchedAt = new Date().toISOString(),
): OperationProjectionResponse {
  return { operationId, phase, fetchedAt, projection };
}

/** Builds a `GET /internal/v1/operations/:id/card-notes` response. */
const FINAL_PHASES: Readonly<Record<OperationPhase, 'completed' | 'failed' | 'cancelled' | null>> =
  {
    preflight: null,
    preflight_ready: null,
    applying: null,
    applied: null,
    transmitting: null,
    transmit_complete: 'completed',
    failed: 'failed',
    cancelled: 'cancelled',
  };

export function makeSidecarCardNotesResponse(input: {
  operationId: string;
  phase: OperationPhase;
  status: 'running' | 'done' | 'failed';
  completed: number;
  total: number;
  applyCompleted?: boolean;
  appliedSteps?: AppliedStepRecord[];
  grantUntil?: number | null;
  owners?: Array<{
    tab: 'resident' | 'vendor';
    directoryCode: string;
    cards: PortalCard[];
  }>;
  error?: SidecarOperationError;
}): OperationCardNotesResponse {
  const isFinal = FINAL_PHASES[input.phase] !== null;
  const grantUntil =
    input.grantUntil !== undefined ? input.grantUntil : isFinal ? null : DEFAULT_FAKE_GRANT_UNTIL;
  return {
    operationId: input.operationId,
    phase: input.phase,
    status: input.status,
    completed: input.completed,
    total: input.total,
    applyCompleted: input.applyCompleted ?? DEFAULT_APPLY_COMPLETED_PHASES.has(input.phase),
    appliedSteps: input.appliedSteps ?? [],
    grantUntil,
    ...(input.status === 'done' && input.owners !== undefined ? { owners: input.owners } : {}),
    ...(input.status === 'failed' && input.error !== undefined ? { error: input.error } : {}),
  };
}

/** Builds a `POST /internal/v1/operations/:id/cancel` response. */
export function makeSidecarCancelResponse(
  operationId: string,
  appliedSteps: AppliedStepRecord[],
  applyCompleted = false,
): CancelOperationResponse {
  return { operationId, phase: 'cancelled', appliedSteps, applyCompleted };
}

/** Builds a flat sidecar error response matching `doorking-cloud/src/server/routes.ts`. */
export function makeSidecarErrorResponse(
  code: string,
  message: string,
  details?: Record<string, unknown>,
): { code: string; message: string; details?: Record<string, unknown> } {
  return {
    code,
    message,
    ...(details !== undefined ? { details } : {}),
  };
}

/** Single recorded HTTP exchange in `test/fixtures/http-contract.json`. */
export interface HttpContractEntry {
  name: string;
  method: string;
  path: string;
  requestBody: Record<string, unknown> | null;
  status: number;
  responseBody: unknown;
}

/** Top-level shape of `test/fixtures/http-contract.json` exported by `doorking-cloud/`. */
export interface HttpContractFile {
  routeErrors: Record<string, Array<{ status: number; code: string }>>;
  entries: HttpContractEntry[];
}

const CONTRACT_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../fixtures/http-contract.json',
);

let cachedContractFile: HttpContractFile | undefined;

/** Loads the unchanged `http-contract.json` recording and `routeErrors` table copied from `doorking-cloud/`. */
export function loadHttpContractFile(): HttpContractFile {
  cachedContractFile ??= JSON.parse(fs.readFileSync(CONTRACT_PATH, 'utf8')) as HttpContractFile;
  return cachedContractFile;
}

/** Loads the recorded HTTP entries from `http-contract.json`. */
export function loadHttpContract(): HttpContractEntry[] {
  return loadHttpContractFile().entries;
}

/** Normalizes concrete operation IDs in paths to `:id` for contract matching. */
export function normalizeContractRoute(method: string, urlPath: string): string {
  const normalized = urlPath.replace(/\/operations\/[^/?]+/, '/operations/:id');
  return `${method.toUpperCase()} ${normalized}`;
}

function jsonTypeOf(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

const OPTIONAL_NESTED_KEYS: Readonly<Record<string, readonly string[]>> = {
  '': ['details'],
  progress: ['skipped', 'currentStep'],
  error: ['details'],
  securityLevelEntry: ['timeZoneLabel', 'isHolidayMode'],
  steps: ['expectedBefore', 'toggledTrackerRanges'],
};

const RECORD_MAP_FIELDS = new Set([
  'securityLevels',
  'floors',
  'matrix',
  'elevators',
  'relaysIn',
  'relaysOut',
]);

// Element validators used when a recorded exemplar array is empty so non-empty actual arrays are still checked (DD-8).
const EMPTY_ARRAY_ELEMENT_SCHEMAS: Readonly<Record<string, z.ZodType>> = {
  activeSendSlots: z.string().min(1),
  appliedSteps: appliedStepRecordSchema,
};

/**
 * Recursively asserts that `actual` matches the nested object and array shape of `expected`.
 * Allows only explicitly declared optional keys at each path and enforces exact JSON types.
 */
export function assertNestedShapeMatches(
  actual: unknown,
  expected: unknown,
  context: string,
  fieldKey = '',
  options?: {
    allowAnyDetails?: boolean;
    allowNullableFields?: ReadonlySet<string>;
    allowNullableStringFields?: ReadonlySet<string>;
  },
): void {
  const aType = jsonTypeOf(actual);
  const eType = jsonTypeOf(expected);
  if (fieldKey === 'details' && options?.allowAnyDetails && aType === 'object') {
    return;
  }
  if (options?.allowNullableFields?.has(fieldKey) && (aType === eType || aType === 'null')) {
    return;
  }
  if (
    options?.allowNullableStringFields?.has(fieldKey) &&
    (aType === 'string' || aType === 'null')
  ) {
    return;
  }
  assert.equal(aType, eType, `${context}: expected type ${eType}, got ${aType}`);
  if (aType === 'array') {
    const aArr = actual as unknown[];
    const eArr = expected as unknown[];
    if (aArr.length === 0) return;
    if (eArr.length === 0) {
      const elemSchema = EMPTY_ARRAY_ELEMENT_SCHEMAS[fieldKey];
      if (!elemSchema) return;
      for (let i = 0; i < aArr.length; i++) {
        const parsed = elemSchema.safeParse(aArr[i]);
        if (!parsed.success) {
          assert.fail(`${context}[${i}]: invalid element: ${parsed.error.message}`);
        }
      }
      return;
    }
    // Match heterogeneous arrays (e.g. mixed CloudStep kinds) when every recorded element shares one key set only if length 1;
    // otherwise match by `kind` when present.
    for (let i = 0; i < aArr.length; i++) {
      const aItem = aArr[i];
      const aRec =
        typeof aItem === 'object' && aItem !== null && !Array.isArray(aItem)
          ? (aItem as Record<string, unknown>)
          : null;
      const byKind =
        aRec && typeof aRec.kind === 'string'
          ? eArr.find(
              (e) =>
                typeof e === 'object' &&
                e !== null &&
                !Array.isArray(e) &&
                (e as Record<string, unknown>).kind === aRec.kind,
            )
          : undefined;
      assertNestedShapeMatches(aItem, byKind ?? eArr[0], `${context}[${i}]`, fieldKey, options);
    }
    return;
  }
  if (aType !== 'object') return;
  const aObj = actual as Record<string, unknown>;
  const eObj = expected as Record<string, unknown>;
  // Dynamic dictionary maps (`securityLevels`, `floors`, `matrix`, boolean relay maps).
  if (RECORD_MAP_FIELDS.has(fieldKey) || (fieldKey === 'relays' && !Array.isArray(actual))) {
    const sample = Object.values(eObj)[0];
    if (sample === undefined) return;
    const entryKey = fieldKey === 'securityLevels' ? 'securityLevelEntry' : '';
    for (const [k, v] of Object.entries(aObj)) {
      assertNestedShapeMatches(v, sample, `${context}.${k}`, entryKey, options);
    }
    return;
  }
  const optional = new Set(OPTIONAL_NESTED_KEYS[fieldKey] ?? []);
  for (const key of Object.keys(eObj)) {
    if (!(key in aObj)) {
      if (optional.has(key)) continue;
      assert.fail(`${context}: missing key "${key}"`);
    }
    assertNestedShapeMatches(aObj[key], eObj[key], `${context}.${key}`, key, options);
  }
  for (const key of Object.keys(aObj)) {
    if (!(key in eObj) && !optional.has(key)) {
      assert.fail(`${context}: unexpected key "${key}"`);
    }
  }
}

function assertOperationPhaseInvariants(actual: Record<string, unknown>, context: string): void {
  const phase = actual.phase;
  assert.equal(typeof phase, 'string', `${context}.phase must be a string`);
  if (!Object.hasOwn(FINAL_PHASES, phase as string)) {
    assert.fail(`${context}.phase: unknown phase "${String(phase)}"`);
  }
  const expectedTerminal = FINAL_PHASES[phase as OperationPhase];
  if (expectedTerminal === null) {
    assert.equal(
      actual.terminalStatus,
      null,
      `${context}: live phase "${String(phase)}" must have terminalStatus: null`,
    );
    assert.ok(
      typeof actual.grantUntil === 'number' && actual.grantUntil > 0,
      `${context}: live phase "${String(phase)}" must have positive numeric grantUntil`,
    );
  } else {
    assert.equal(
      actual.terminalStatus,
      expectedTerminal,
      `${context}: final phase "${String(phase)}" must have terminalStatus: "${expectedTerminal}"`,
    );
    assert.equal(
      actual.grantUntil,
      null,
      `${context}: final phase "${String(phase)}" must have grantUntil: null`,
    );
  }
}

function assertErrorObjectShape(actual: Record<string, unknown>, context: string): void {
  assert.equal(typeof actual.code, 'string', `${context}.code must be a string`);
  assert.ok((actual.code as string).length > 0, `${context}.code must be non-empty`);
  assert.equal(typeof actual.message, 'string', `${context}.message must be a string`);
  for (const key of Object.keys(actual)) {
    if (key !== 'code' && key !== 'message' && key !== 'details') {
      assert.fail(`${context}: unexpected key "${key}"`);
    }
  }
  if ('details' in actual && actual.details !== undefined) {
    assert.equal(jsonTypeOf(actual.details), 'object', `${context}.details must be an object`);
  }
}

/**
 * Checks that a fake sidecar response matches the recorded `http-contract.json` shape for
 * `(method, urlPath, status)`, discriminating by `phase`/`status`, validating nested object and
 * array shapes, enforcing live/final `grantUntil` invariants, and matching errors against their
 * own route.
 */
export function assertMatchesContractResponse(
  method: string,
  urlPath: string,
  status: number,
  body: unknown,
): void {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    assert.fail(`${method} ${urlPath} (${status}): response body must be a JSON object`);
  }
  const actual = body as Record<string, unknown>;
  const route = normalizeContractRoute(method, urlPath);
  const contract = loadHttpContract();

  if (status >= 400) {
    assertErrorObjectShape(actual, `${route} (${status})`);
    const routeErrors = contract.filter(
      (e) => normalizeContractRoute(e.method, e.path) === route && e.status >= 400,
    );
    const exactMatch = routeErrors.find(
      (e) =>
        e.status === status && (e.responseBody as Record<string, unknown>).code === actual.code,
    );
    if (exactMatch) {
      assertNestedShapeMatches(
        actual,
        exactMatch.responseBody,
        `${route} (${status}, vs ${exactMatch.name})`,
        '',
        { allowAnyDetails: true },
      );
      return;
    }
    const code = actual.code as string;
    const routeKey = route.split('?')[0] ?? route;
    const allowedForRoute = loadHttpContractFile().routeErrors[routeKey];
    if (allowedForRoute?.some((entry) => entry.status === status && entry.code === code)) {
      return;
    }
    assert.fail(`No http-contract.json error entry for ${route} -> ${status} (${String(code)})`);
  }

  const candidates = contract.filter(
    (e) => normalizeContractRoute(e.method, e.path) === route && e.status === status,
  );
  assert.ok(candidates.length > 0, `No http-contract.json entry for ${route} -> ${status}`);

  if (route === 'GET /internal/v1/operations/:id' && status === 200) {
    assertOperationPhaseInvariants(actual, `${route} (200)`);
    const phase = actual.phase as string;
    const match =
      candidates.find((c) => {
        const rec = c.responseBody as Record<string, unknown>;
        if (rec.phase !== phase) return false;
        if (phase === 'failed') {
          const actualErr = actual.error as Record<string, unknown> | null;
          const recErr = rec.error as Record<string, unknown> | null;
          if (actualErr?.code === 'CLOUD_PARTIAL_APPLY') {
            return recErr?.code === 'CLOUD_PARTIAL_APPLY';
          }
          return recErr?.code !== 'CLOUD_PARTIAL_APPLY';
        }
        return true;
      }) ??
      (phase === 'preflight' || phase === 'transmitting'
        ? candidates.find((c) => (c.responseBody as Record<string, unknown>).phase === 'applying')
        : undefined);
    assert.ok(match, `No matching phase variant in http-contract.json for ${route} phase=${phase}`);
    assertNestedShapeMatches(
      actual,
      match.responseBody,
      `${route} (200, phase=${phase}, vs ${match.name})`,
      '',
      {
        allowAnyDetails: true,
        allowNullableStringFields: new Set(['dataCommSessionId', 'sendReceiptId', 'sessionLog']),
      },
    );
    operationStateResponseSchema.parse(actual);
    return;
  }

  if (route === 'GET /internal/v1/operations/:id/card-notes' && status === 200) {
    const phase = actual.phase;
    assert.equal(typeof phase, 'string', `${route}.phase must be a string`);
    if (!Object.hasOwn(FINAL_PHASES, phase as string)) {
      assert.fail(`${route}.phase: unknown phase "${String(phase)}"`);
    }
    const isFinal = FINAL_PHASES[phase as OperationPhase] !== null;
    if (isFinal) {
      assert.equal(actual.grantUntil, null, `${route}: final phase must have grantUntil: null`);
    } else {
      assert.ok(
        typeof actual.grantUntil === 'number' && actual.grantUntil > 0,
        `${route}: live phase "${String(phase)}" must have positive numeric grantUntil`,
      );
    }
    const jobStatus = actual.status;
    const match = candidates.find(
      (c) => (c.responseBody as Record<string, unknown>).status === jobStatus,
    );
    assert.ok(
      match,
      `No matching status variant in http-contract.json for ${route} status=${String(jobStatus)}`,
    );
    assertNestedShapeMatches(
      actual,
      match.responseBody,
      `${route} (200, status=${String(jobStatus)}, vs ${match.name})`,
      '',
      { allowAnyDetails: true, allowNullableFields: new Set(['grantUntil']) },
    );
    cardNotesResponseSchema.parse(actual);
    return;
  }

  const match = candidates.find((c) => {
    const rec = c.responseBody as Record<string, unknown>;
    if ('phase' in actual && 'phase' in rec && route.endsWith('/projection')) {
      return actual.phase === rec.phase;
    }
    return true;
  });
  assert.ok(match, `No matching variant in http-contract.json for ${route} -> ${status}`);
  if (
    route === 'GET /internal/v1/operations/:id/projection?phase=preflight' ||
    route === 'GET /internal/v1/operations/:id/projection?phase=applied'
  ) {
    const rec = match.responseBody as Record<string, unknown>;
    assertNestedShapeMatches(
      actual.projection,
      rec.projection,
      `${route}.projection`,
      'projection',
      {
        allowNullableFields: new Set(['notes']),
      },
    );
    assert.equal(actual.operationId, String(actual.operationId));
    assert.equal(actual.phase, rec.phase);
    assert.equal(typeof actual.fetchedAt, 'string');
    projectionResponseSchema.parse(actual);
    return;
  }
  assertNestedShapeMatches(
    actual,
    match.responseBody,
    `${route} (${status}, vs ${match.name})`,
    '',
    { allowAnyDetails: true },
  );
  if (route === 'POST /internal/v1/operations/:id/cancel' && status === 200) {
    cancelOperationResponseSchema.parse(actual);
  } else if (route === 'POST /internal/v1/operations/:id/lease' && status === 200) {
    operationLeaseResponseSchema.parse(actual);
  } else if (
    status === 202 &&
    (route === 'POST /internal/v1/operations' ||
      route === 'POST /internal/v1/operations/:id/apply' ||
      route === 'POST /internal/v1/operations/:id/transmit' ||
      route === 'POST /internal/v1/operations/:id/card-notes')
  ) {
    operationAcceptedResponseSchema.parse(actual);
  }
}
