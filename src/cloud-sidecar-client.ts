/**
 * @module src/cloud-sidecar-client
 *
 * Typed HTTP client for the internal `doorking-cloud` sidecar (`/health` and `/internal/v1/*`).
 * Enforces 64-hex `X-Internal-Token` auth, `redirect: 'error'`, bounded timeouts, strict Zod 4
 * response validation against `src/cloud-wire.ts`, secret redaction in errors, single retry of
 * identical staged commands after lost responses, and `404` lost-state reporting.
 */

import { z } from 'zod';
import type {
  AppliedStepRecord,
  CancelOperationResponse,
  CloudStep,
  DiscoverResponse,
  DkCloudCredentials,
  GateBinding,
  OperationAcceptedResponse,
  OperationPhase,
  OperationProjectionResponse,
  PlannedOwnerBefore,
  PortalCard,
  PortalProjection,
  SidecarHealthResponse,
  SidecarOperationState,
} from './cloud-wire.ts';

/** Target owner passed to `POST /internal/v1/operations/:id/card-notes`. */
export interface CardNotesOwnerRequest {
  tab: 'resident' | 'vendor';
  directoryCode: string;
}

/** Response returned by `GET /internal/v1/operations/:id/card-notes`. */
export interface OperationCardNotesResponse {
  operationId: string;
  phase: OperationPhase;
  status: 'running' | 'done' | 'failed';
  completed: number;
  total: number;
  applyCompleted: boolean;
  appliedSteps: AppliedStepRecord[];
  /** Epoch-ms timestamp held by the sidecar; `null` once released. Informational only (never extends DB fences). */
  grantUntil: number | null;
  owners?: Array<{
    tab: 'resident' | 'vendor';
    directoryCode: string;
    cards: PortalCard[];
  }>;
  error?: {
    code: string;
    message: string;
    details?: Record<string, unknown>;
  };
}

/** Response returned by `POST /internal/v1/operations/:id/lease`. */
export interface OperationLeaseResponse {
  operationId: string;
  phase: OperationPhase;
  applyCompleted: boolean;
  appliedSteps: AppliedStepRecord[];
  grantUntil: number;
}

const CLOUD_SIDECAR_TOKEN_RE = /^[0-9a-fA-F]{64}$/;
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_HEALTH_TIMEOUT_MS = 5_000;
const DEFAULT_COMMAND_RETRIES = 1;
const MAX_OPERATION_ID_LENGTH = 128;

const OPERATION_PHASES = [
  'preflight',
  'preflight_ready',
  'applying',
  'applied',
  'transmitting',
  'transmit_complete',
  'failed',
  'cancelled',
] as const;

const STEP_KINDS = [
  'delete_resident',
  'delete_vendor',
  'add_resident',
  'add_vendor',
  'update_resident',
  'update_vendor',
  'delete_device',
  'add_device',
  'update_system_info',
  'update_relays',
  'update_hold_open',
  'update_security_level',
  'update_anti_pass_back',
  'update_facility_codes',
  'update_holidays',
  'update_system_message',
  'update_relay_elevator',
  'update_elevator_references',
] as const;

const SENSITIVE_DETAIL_KEY_RE = /^(password|dksPassword|token|authorization|secret|cookie)$/i;

const healthResponseSchema: z.ZodType<SidecarHealthResponse> = z.strictObject({
  ok: z.boolean(),
  uptimeMs: z.number().nonnegative(),
  activeSessions: z.number().int().nonnegative(),
  maxSessions: z.number().int().positive(),
  browserConnected: z.boolean(),
});

const discoverSystemSchema = z
  .strictObject({
    id: z.string(),
    entrySystemName: z.string(),
    systemPhone: z.string(),
    masterCode: z.string(),
    permission: z.string(),
    status: z.string(),
    usable: z.boolean(),
    unusableReason: z.enum(['permission', 'status']).nullable(),
  })
  .refine((sys) => (sys.usable ? sys.unusableReason === null : sys.unusableReason !== null), {
    message: 'usable and unusableReason must agree',
  });

const discoverResponseSchema: z.ZodType<DiscoverResponse> = z.strictObject({
  systems: z.array(discoverSystemSchema),
});

const operationPhaseSchema: z.ZodType<OperationPhase> = z.enum(OPERATION_PHASES);

/** Strict schema for a single applied step record (shared with contract matcher for empty-array checks). */
export const appliedStepRecordSchema = z.strictObject({
  stepId: z.string().min(1),
  kind: z.enum(STEP_KINDS),
  status: z.enum(['applied', 'indeterminate']),
  at: z.string().min(1),
});

/** Strict schema for `202` accepted responses on `/operations`, `/apply`, `/transmit`, and `/card-notes`. */
export const operationAcceptedResponseSchema: z.ZodType<OperationAcceptedResponse> = z.strictObject(
  {
    operationId: z.string().min(1),
    phase: operationPhaseSchema,
    applyCompleted: z.boolean(),
    appliedSteps: z.array(appliedStepRecordSchema),
  },
);

const sidecarErrorBodySchema = z.strictObject({
  code: z.string().min(1),
  message: z.string().optional(),
  details: z.record(z.string(), z.unknown()).optional(),
});

const sidecarOperationErrorSchema = z.strictObject({
  code: z.string().min(1),
  message: z.string(),
  details: z.record(z.string(), z.unknown()).optional(),
});

/** Strict schema for `POST /internal/v1/operations/:id/lease` responses. */
export const operationLeaseResponseSchema: z.ZodType<OperationLeaseResponse> = z.strictObject({
  operationId: z.string().min(1),
  phase: operationPhaseSchema,
  applyCompleted: z.boolean(),
  appliedSteps: z.array(appliedStepRecordSchema),
  grantUntil: z.number().int().positive(),
});

/** Strict schema for `GET /internal/v1/operations/:id` responses. */
export const operationStateResponseSchema: z.ZodType<SidecarOperationState> = z.strictObject({
  operationId: z.string().min(1),
  phase: operationPhaseSchema,
  progress: z.strictObject({
    completed: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(),
    skipped: z.number().int().nonnegative().optional(),
    currentStep: z.string().optional(),
  }),
  appliedSteps: z.array(appliedStepRecordSchema),
  dataCommSessionId: z.string().nullable(),
  sendReceiptId: z.string().nullable(),
  sessionLog: z.string().nullable(),
  sendTriggered: z.boolean(),
  activeSendSlots: z.array(z.string()),
  applyCompleted: z.boolean(),
  terminalStatus: z.enum(['completed', 'failed', 'cancelled']).nullable(),
  grantUntil: z.number().int().positive().nullable(),
  error: sidecarOperationErrorSchema.nullable(),
});

/** Strict schema for `POST /internal/v1/operations/:id/cancel` responses. */
export const cancelOperationResponseSchema: z.ZodType<CancelOperationResponse> = z.strictObject({
  operationId: z.string().min(1),
  phase: z.literal('cancelled'),
  appliedSteps: z.array(appliedStepRecordSchema),
  applyCompleted: z.boolean(),
});

const daysOfWeekSchema = z.object({
  sun: z.boolean(),
  mon: z.boolean(),
  tue: z.boolean(),
  wed: z.boolean(),
  thu: z.boolean(),
  fri: z.boolean(),
  sat: z.boolean(),
});

const boolByIndexSchema = z.record(z.string().regex(/^\d+$/), z.boolean());

const portalCardSchema = z.strictObject({
  device: z.string().min(1),
  notes: z.string().nullable(),
});

/** Zod schema validating and normalizing sidecar {@link PortalProjection} payloads. */
export const portalProjectionSchema: z.ZodType<PortalProjection> = z.object({
  residents: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      hide: z.boolean(),
      areaCode: z.string(),
      phone: z.string(),
      directoryCode: z.string(),
      entryCode: z.string(),
      securityLevel: z.string(),
      deviceType: z.string(),
      device: z.string(),
      multiDevice: z.string(),
      floor: z.string(),
      elevatorRefno: z.union([z.string(), z.number()]).transform((v) => String(v).trim()),
      notes: z.string(),
      extraDevices: z.string(),
      cards: z.array(portalCardSchema),
    }),
  ),
  vendors: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      directoryCode: z.string(),
      entryCode: z.string(),
      securityLevel: z.string(),
      deviceType: z.string(),
      device: z.string(),
      multiDevice: z.string(),
      floor: z.string(),
      elevatorRefno: z.union([z.string(), z.number()]).transform((v) => String(v).trim()),
      notes: z.string(),
      extraDevices: z.string(),
      cards: z.array(portalCardSchema),
    }),
  ),
  residentSettings: z.object({
    residentHeader: z.string(),
    vendorHeader: z.string(),
  }),
  systemInfo: z.object({
    memory: z.string(),
    talkTime: z.string(),
    digitsInDirCode: z.string(),
    antiPassBackEnabled: z.boolean(),
    serviceType: z.string(),
    modelNumber: z.string(),
    areaCodes: z.string(),
    areaCodesOptions: z.array(z.string()),
    dialFirst: z.string(),
    relays: z.array(
      z.object({
        relayIndex: z.union([z.literal(0), z.literal(1), z.literal(2)]),
        momentary: z.string(),
        hold: z.string(),
        release: z.string(),
        hold1Hr: z.string(),
        postal: z.boolean(),
        rotary: z.boolean(),
        entryCodeFrom: z.string(),
        entryCodeTo: z.string(),
      }),
    ),
    transactionsEnabled: z.boolean(),
    interfaceWith: z.boolean(),
    trackerEnabled: z.boolean(),
    multipleSystems: z.boolean(),
    baudRate: z.string(),
    timeZone: z.string(),
  }),
  holdOpen: z.array(
    z.object({
      slot: z.union([
        z.literal(1),
        z.literal(2),
        z.literal(3),
        z.literal(4),
        z.literal(5),
        z.literal(6),
        z.literal(7),
        z.literal(999),
      ]),
      beginTime: z.string(),
      endTime: z.string(),
      days: daysOfWeekSchema,
      relays: boolByIndexSchema,
    }),
  ),
  securityLevels: z.record(
    z.string(),
    z.object({
      level: z.string(),
      timeZone: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]),
      timeZoneLabel: z.string().optional(),
      isHolidayMode: z.boolean().optional(),
      description: z.string(),
      beginTime: z.string(),
      endTime: z.string(),
      days: daysOfWeekSchema,
      relays: boolByIndexSchema,
      floors: z.record(
        z.string().regex(/^\d+$/),
        z.object({
          label: z.string(),
          enabled: z.boolean(),
        }),
      ),
    }),
  ),
  antiPassBack: z.object({
    mode: z.string(),
    modeOptions: z.array(z.string()),
    recordFacilityCounterEvery: z.string(),
    recordFacilityCounterEveryOptions: z.array(z.string()),
    relaysIn: boolByIndexSchema,
    relaysOut: boolByIndexSchema,
    resyncAllDevices: z.boolean(),
    enableResyncList: z.boolean(),
    resyncList: z.tuple([z.string(), z.string(), z.string(), z.string(), z.string()]),
    resetFacilityCounter: z.boolean(),
    facilityCounter: z.string(),
    enableScheduledResyncAll: z.boolean(),
    scheduledResyncDays: daysOfWeekSchema,
    scheduledResyncTime: z.string(),
  }),
  relaysConfig: z.object({
    relays: z.array(
      z.object({
        index: z.number().int().min(0).max(18),
        header: z.string(),
        holdOpen: z.boolean(),
        description: z.string(),
        time: z.string(),
      }),
    ),
    tracker1Available: z.boolean(),
    tracker1Enabled: z.boolean(),
    tracker2Available: z.boolean(),
    tracker2Enabled: z.boolean(),
  }),
  deviceAssociations: z.array(
    z.object({
      index: z.number().int(),
      device: z.string(),
      from: z.string(),
      to: z.string(),
    }),
  ),
  facilityCodes: z.object({
    enabled: z.boolean(),
    codes: z.array(z.object({ index: z.number().int(), value: z.string() })),
  }),
  holidays: z.object({
    holidaysForSecurityLevels: z.boolean(),
    holidays: z.array(
      z.object({
        seq: z.number().int().min(1).max(32),
        name: z.string(),
        month: z.string(),
        day: z.string(),
      }),
    ),
  }),
  systemMessage: z.object({
    mode: z.enum(['Single Line', '8 Line']),
    singleLineMessage: z.string(),
    singleLineInstructions: z.string(),
    eightLineMessages: z.tuple([z.string(), z.string(), z.string(), z.string()]),
    eightLineInstructions: z.tuple([z.string(), z.string(), z.string(), z.string()]),
  }),
  relayElevator: z.object({
    matrix: z.record(z.string().regex(/^\d+$/), boolByIndexSchema),
  }),
  elevatorReferences: z.array(
    z.object({
      index: z.number().int(),
      text: z.string(),
      elevators: boolByIndexSchema,
    }),
  ),
  fetchedAt: z.string().min(1),
});

/** Strict schema for `GET /internal/v1/operations/:id/projection` responses. */
export const projectionResponseSchema: z.ZodType<OperationProjectionResponse> = z.strictObject({
  operationId: z.string().min(1),
  phase: z.enum(['preflight', 'applied']),
  fetchedAt: z.string().min(1),
  // portalProjectionSchema intentionally uses z.object to strip unexpected entrySystem/scheduledTransfers keys.
  projection: portalProjectionSchema,
});

/** Strict schema for `GET /internal/v1/operations/:id/card-notes` responses. */
export const cardNotesResponseSchema: z.ZodType<OperationCardNotesResponse> = z
  .strictObject({
    operationId: z.string().min(1),
    phase: operationPhaseSchema,
    status: z.enum(['running', 'done', 'failed']),
    completed: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(),
    applyCompleted: z.boolean(),
    appliedSteps: z.array(appliedStepRecordSchema),
    grantUntil: z.number().int().positive().nullable(),
    owners: z
      .array(
        z.strictObject({
          tab: z.enum(['resident', 'vendor']),
          directoryCode: z.string().min(1),
          cards: z.array(portalCardSchema),
        }),
      )
      .optional(),
    error: sidecarOperationErrorSchema.optional(),
  })
  .superRefine((val, ctx) => {
    if (val.status === 'done' && val.owners === undefined) {
      ctx.addIssue({ code: 'custom', message: 'owners is required when status is done' });
    }
    if (val.status !== 'done' && val.owners !== undefined) {
      ctx.addIssue({ code: 'custom', message: 'owners is only allowed when status is done' });
    }
    if (val.status === 'failed' && val.error === undefined) {
      ctx.addIssue({ code: 'custom', message: 'error is required when status is failed' });
    }
    if (val.status !== 'failed' && val.error !== undefined) {
      ctx.addIssue({ code: 'custom', message: 'error is only allowed when status is failed' });
    }
  });

/** Configuration accepted by {@link CloudSidecarClient}. */
export interface CloudSidecarClientConfig {
  sidecarUrl: string;
  sidecarToken: string;
  timeoutMs?: number;
  healthTimeoutMs?: number;
  /** Number of retries for identical staged commands after a lost response (default: `1`). */
  commandRetries?: number;
  /** Custom `fetch` implementation for tests. */
  fetchImpl?: typeof fetch;
}

/** Per-call timeout and abort overrides. */
export interface SidecarCallOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

/** Request payload for `POST /internal/v1/operations`. */
export interface StartPreflightInput {
  operationId: string;
  credentials: DkCloudCredentials;
  binding: GateBinding;
  gridReadTimeoutMs: number;
  grantUntil: number | Date;
}

/** Request payload for `POST /internal/v1/operations/:id/apply`. */
export interface ApplyOperationInput {
  credentials: DkCloudCredentials;
  binding: GateBinding;
  owners: PlannedOwnerBefore[];
  steps: CloudStep[];
  transferMode: 'delta' | 'full';
  stepTimeoutMs: number;
  grantUntil: number | Date;
}

/** Request payload for `POST /internal/v1/operations/:id/transmit`. */
export interface TransmitOperationInput {
  credentials: DkCloudCredentials;
  binding: GateBinding;
  transferMode: 'delta' | 'full';
  deadlineAt: number | Date;
  settleDeadlineAt: number | Date;
  grantUntil: number | Date;
}

/** Options for {@link CloudSidecarError}. */
export interface CloudSidecarErrorOptions {
  code: string;
  statusCode?: number;
  details?: Record<string, unknown>;
  retryable?: boolean;
}

/** Typed error preserving the sidecar's machine-readable `code` with secrets stripped. */
export class CloudSidecarError extends Error {
  readonly code: string;
  readonly statusCode: number | undefined;
  readonly details: Record<string, unknown> | undefined;
  readonly retryable: boolean;

  constructor(message: string, options: CloudSidecarErrorOptions) {
    super(message);
    this.name = new.target.name;
    this.code = options.code;
    this.statusCode = options.statusCode;
    this.details = options.details;
    this.retryable = options.retryable ?? false;
  }
}

/**
 * Thrown when an operation-scoped endpoint returns HTTP `404`.
 * Signals lost in-memory sidecar state (for example after a restart), not an ordinary failure.
 */
export class CloudSidecarLostStateError extends CloudSidecarError {
  readonly operationId: string;

  constructor(
    operationId: string,
    code = 'OPERATION_NOT_FOUND',
    details?: Record<string, unknown>,
  ) {
    super(`DK Cloud sidecar lost operation state (${code}).`, {
      code,
      statusCode: 404,
      details,
      retryable: false,
    });
    this.operationId = operationId;
  }
}

function throwRequestAbortOrTransportError(
  callerSignal: AbortSignal | undefined,
  timeoutSignal: AbortSignal,
  timeoutMessage: string,
  transportMessage: string,
  statusCode?: number,
): never {
  if (callerSignal?.aborted) {
    if (callerSignal.reason !== undefined) {
      throw callerSignal.reason;
    }
    throw new CloudSidecarError('DK Cloud sidecar request was aborted.', {
      code: 'SIDECAR_ABORTED',
      statusCode,
      retryable: false,
    });
  }
  if (timeoutSignal.aborted) {
    throw new CloudSidecarError(timeoutMessage, {
      code: 'SIDECAR_TIMEOUT',
      statusCode,
      retryable: true,
    });
  }
  throw new CloudSidecarError(transportMessage, {
    code: 'SIDECAR_TRANSPORT_ERROR',
    statusCode,
    retryable: true,
  });
}

function redactText(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret.length > 0 && out.includes(secret)) {
      out = out.split(secret).join('[REDACTED]');
    }
  }
  return out;
}

function redactValue(value: unknown, secrets: readonly string[]): unknown {
  if (typeof value === 'string') return redactText(value, secrets);
  if (Array.isArray(value)) return value.map((item) => redactValue(item, secrets));
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = SENSITIVE_DETAIL_KEY_RE.test(key) ? '[REDACTED]' : redactValue(item, secrets);
    }
    return out;
  }
  return value;
}

function toEpochMs(value: number | Date): number {
  const ms = value instanceof Date ? value.getTime() : value;
  if (!Number.isInteger(ms) || ms <= 0) {
    throw new CloudSidecarError('Invalid sidecar deadline timestamp.', {
      code: 'SIDECAR_INVALID_REQUEST',
    });
  }
  return ms;
}

function normalizeBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) {
    throw new CloudSidecarError('DK Cloud sidecar URL is required.', {
      code: 'SIDECAR_INVALID_CONFIG',
    });
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new CloudSidecarError('DK Cloud sidecar URL is invalid.', {
      code: 'SIDECAR_INVALID_CONFIG',
    });
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new CloudSidecarError('DK Cloud sidecar URL must use http or https.', {
      code: 'SIDECAR_INVALID_CONFIG',
    });
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new CloudSidecarError('DK Cloud sidecar URL must not contain embedded credentials.', {
      code: 'SIDECAR_INVALID_CONFIG',
    });
  }
  return trimmed;
}

function encodeOperationId(operationId: string): string {
  const trimmed = operationId.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_OPERATION_ID_LENGTH) {
    throw new CloudSidecarError('Invalid DK Cloud operation ID.', {
      code: 'SIDECAR_INVALID_REQUEST',
    });
  }
  return encodeURIComponent(trimmed);
}

interface RequestParams<T> {
  method: 'GET' | 'POST';
  path: string;
  authenticated: boolean;
  expectedStatus: number;
  body?: unknown;
  schema: z.ZodType<T>;
  /** Enables 404 -> CloudSidecarLostStateError mapping on operation-scoped endpoints. */
  operationId?: string;
  /** Verifies response `operationId` matches the requested operation. */
  expectedOperationId?: string;
  /** Verifies projection or card-notes response `phase` matches the requested phase. */
  expectedPhase?: 'preflight' | 'preflight_ready' | 'applied';
  secrets: readonly string[];
  timeoutMs: number;
  signal?: AbortSignal;
  idempotentCommand?: boolean;
}

/**
 * Typed HTTP client for the `doorking-cloud` sidecar.
 * Does not log tokens, credentials, or response bodies.
 */
export class CloudSidecarClient {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly timeoutMs: number;
  private readonly healthTimeoutMs: number;
  private readonly commandRetries: number;
  private readonly fetchImpl: typeof fetch;

  constructor(config: CloudSidecarClientConfig) {
    this.baseUrl = normalizeBaseUrl(config.sidecarUrl);
    if (!CLOUD_SIDECAR_TOKEN_RE.test(config.sidecarToken)) {
      throw new CloudSidecarError('DK Cloud sidecar token must be 64 hex characters.', {
        code: 'SIDECAR_INVALID_CONFIG',
      });
    }
    this.token = config.sidecarToken;
    this.timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.healthTimeoutMs = config.healthTimeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS;
    this.commandRetries = config.commandRetries ?? DEFAULT_COMMAND_RETRIES;
    this.fetchImpl = config.fetchImpl ?? globalThis.fetch;
  }

  /** Calls unauthenticated `GET /health`. */
  health(options?: SidecarCallOptions): Promise<SidecarHealthResponse> {
    return this.request({
      method: 'GET',
      path: '/health',
      authenticated: false,
      expectedStatus: 200,
      schema: healthResponseSchema,
      secrets: [this.token],
      timeoutMs: options?.timeoutMs ?? this.healthTimeoutMs,
      signal: options?.signal,
    });
  }

  /** Calls `POST /internal/v1/discover` to list entry systems visible to `credentials`. */
  discover(
    credentials: DkCloudCredentials,
    options?: SidecarCallOptions,
  ): Promise<DiscoverResponse> {
    return this.request({
      method: 'POST',
      path: '/internal/v1/discover',
      authenticated: true,
      expectedStatus: 200,
      body: { credentials },
      schema: discoverResponseSchema,
      secrets: this.secretsFor(credentials),
      timeoutMs: options?.timeoutMs ?? this.timeoutMs,
      signal: options?.signal,
    });
  }

  /**
   * Calls `POST /internal/v1/operations` (`202`). Repeats the identical command body after a lost
   * response; the sidecar answers idempotently with the operation's current phase.
   */
  async startPreflight(
    input: StartPreflightInput,
    options?: SidecarCallOptions,
  ): Promise<OperationAcceptedResponse> {
    const operationId = input.operationId.trim();
    encodeOperationId(operationId);
    if (!Number.isSafeInteger(input.gridReadTimeoutMs) || input.gridReadTimeoutMs <= 0) {
      throw new CloudSidecarError('gridReadTimeoutMs must be a positive integer.', {
        code: 'SIDECAR_INVALID_REQUEST',
      });
    }
    const grantUntil = toEpochMs(input.grantUntil);
    return this.request({
      method: 'POST',
      path: '/internal/v1/operations',
      authenticated: true,
      expectedStatus: 202,
      body: {
        operationId,
        credentials: input.credentials,
        binding: input.binding,
        gridReadTimeoutMs: input.gridReadTimeoutMs,
        grantUntil,
      },
      schema: operationAcceptedResponseSchema,
      expectedOperationId: operationId,
      secrets: this.secretsFor(input.credentials),
      timeoutMs: options?.timeoutMs ?? this.timeoutMs,
      signal: options?.signal,
      idempotentCommand: true,
    });
  }

  /**
   * Calls `POST /internal/v1/operations/:id/apply` (`202`). Repeats the identical command body after
   * a lost response; a `404` throws {@link CloudSidecarLostStateError}.
   */
  async apply(
    operationId: string,
    input: ApplyOperationInput,
    options?: SidecarCallOptions,
  ): Promise<OperationAcceptedResponse> {
    if (!Number.isSafeInteger(input.stepTimeoutMs) || input.stepTimeoutMs <= 0) {
      throw new CloudSidecarError('stepTimeoutMs must be a positive integer.', {
        code: 'SIDECAR_INVALID_REQUEST',
      });
    }
    const grantUntil = toEpochMs(input.grantUntil);
    const encoded = encodeOperationId(operationId);
    return this.request({
      method: 'POST',
      path: `/internal/v1/operations/${encoded}/apply`,
      authenticated: true,
      expectedStatus: 202,
      body: {
        credentials: input.credentials,
        binding: input.binding,
        owners: input.owners,
        steps: input.steps,
        transferMode: input.transferMode,
        stepTimeoutMs: input.stepTimeoutMs,
        grantUntil,
      },
      schema: operationAcceptedResponseSchema,
      operationId: operationId.trim(),
      expectedOperationId: operationId.trim(),
      secrets: this.secretsFor(input.credentials),
      timeoutMs: options?.timeoutMs ?? this.timeoutMs,
      signal: options?.signal,
      idempotentCommand: true,
    });
  }

  /**
   * Calls `POST /internal/v1/operations/:id/transmit` (`202`). Repeats the identical command body
   * after a lost response; a `404` throws {@link CloudSidecarLostStateError}.
   */
  async transmit(
    operationId: string,
    input: TransmitOperationInput,
    options?: SidecarCallOptions,
  ): Promise<OperationAcceptedResponse> {
    const encoded = encodeOperationId(operationId);
    const deadlineAt = toEpochMs(input.deadlineAt);
    const settleDeadlineAt = toEpochMs(input.settleDeadlineAt);
    const grantUntil = toEpochMs(input.grantUntil);
    if (settleDeadlineAt < deadlineAt) {
      throw new CloudSidecarError('settleDeadlineAt must be >= deadlineAt.', {
        code: 'SIDECAR_INVALID_REQUEST',
      });
    }
    if (grantUntil < settleDeadlineAt) {
      throw new CloudSidecarError('grantUntil must be >= settleDeadlineAt.', {
        code: 'SIDECAR_INVALID_REQUEST',
      });
    }
    return this.request({
      method: 'POST',
      path: `/internal/v1/operations/${encoded}/transmit`,
      authenticated: true,
      expectedStatus: 202,
      body: {
        credentials: input.credentials,
        binding: input.binding,
        transferMode: input.transferMode,
        deadlineAt,
        settleDeadlineAt,
        grantUntil,
      },
      schema: operationAcceptedResponseSchema,
      operationId: operationId.trim(),
      expectedOperationId: operationId.trim(),
      secrets: this.secretsFor(input.credentials),
      timeoutMs: options?.timeoutMs ?? this.timeoutMs,
      signal: options?.signal,
      idempotentCommand: true,
    });
  }

  /**
   * Calls idempotent `POST /internal/v1/operations/:id/lease` (`200`) to move the sidecar's
   * API-granted execution ceiling forward. Never shortens an existing grant.
   */
  async renewLease(
    operationId: string,
    grantUntil: number | Date,
    options?: SidecarCallOptions,
  ): Promise<OperationLeaseResponse> {
    const encoded = encodeOperationId(operationId);
    return this.request({
      method: 'POST',
      path: `/internal/v1/operations/${encoded}/lease`,
      authenticated: true,
      expectedStatus: 200,
      body: { grantUntil: toEpochMs(grantUntil) },
      schema: operationLeaseResponseSchema,
      operationId: operationId.trim(),
      expectedOperationId: operationId.trim(),
      secrets: [this.token],
      timeoutMs: options?.timeoutMs ?? this.timeoutMs,
      signal: options?.signal,
      idempotentCommand: true,
    });
  }

  /** Calls `GET /internal/v1/operations/:id`; a `404` throws {@link CloudSidecarLostStateError}. */
  async getOperation(
    operationId: string,
    options?: SidecarCallOptions,
  ): Promise<SidecarOperationState> {
    const encoded = encodeOperationId(operationId);
    const state = await this.request({
      method: 'GET',
      path: `/internal/v1/operations/${encoded}`,
      authenticated: true,
      expectedStatus: 200,
      schema: operationStateResponseSchema,
      operationId: operationId.trim(),
      expectedOperationId: operationId.trim(),
      secrets: [this.token],
      timeoutMs: options?.timeoutMs ?? this.timeoutMs,
      signal: options?.signal,
    });
    const secrets = [this.token];
    const sessionLog = state.sessionLog !== null ? redactText(state.sessionLog, secrets) : null;
    if (!state.error) {
      return sessionLog === state.sessionLog ? state : { ...state, sessionLog };
    }
    const details = state.error.details
      ? (redactValue(state.error.details, secrets) as Record<string, unknown>)
      : undefined;
    return {
      ...state,
      sessionLog,
      error: {
        code: state.error.code,
        message: redactText(state.error.message, secrets),
        ...(details ? { details } : {}),
      },
    };
  }

  /**
   * Calls `GET /internal/v1/operations/:id/projection?phase=preflight|applied`;
   * a `404` throws {@link CloudSidecarLostStateError}.
   */
  async getProjection(
    operationId: string,
    phase: 'preflight' | 'applied',
    options?: SidecarCallOptions,
  ): Promise<OperationProjectionResponse> {
    const encoded = encodeOperationId(operationId);
    return this.request({
      method: 'GET',
      path: `/internal/v1/operations/${encoded}/projection?phase=${encodeURIComponent(phase)}`,
      authenticated: true,
      expectedStatus: 200,
      schema: projectionResponseSchema,
      operationId: operationId.trim(),
      expectedOperationId: operationId.trim(),
      expectedPhase: phase,
      secrets: [this.token],
      timeoutMs: options?.timeoutMs ?? this.timeoutMs,
      signal: options?.signal,
    });
  }

  /**
   * Starts async `POST /internal/v1/operations/:id/card-notes` (`202`) for the specified owners
   * with a per-owner inactivity timeout; enforces operationId and phase checks.
   */
  async startCardNotes(
    operationId: string,
    phase: 'preflight_ready' | 'applied',
    owners: readonly CardNotesOwnerRequest[],
    ownerTimeoutMs: number,
    grantUntil: number | Date,
    options?: SidecarCallOptions,
  ): Promise<OperationAcceptedResponse> {
    if (owners.length === 0) {
      throw new CloudSidecarError('card-notes request requires at least one owner.', {
        code: 'SIDECAR_INVALID_REQUEST',
      });
    }
    if (!Number.isSafeInteger(ownerTimeoutMs) || ownerTimeoutMs <= 0) {
      throw new CloudSidecarError('ownerTimeoutMs must be a positive integer.', {
        code: 'SIDECAR_INVALID_REQUEST',
      });
    }
    const seen = new Set<string>();
    for (const owner of owners) {
      const key = `${owner.tab}:${owner.directoryCode}`;
      if (seen.has(key)) {
        throw new CloudSidecarError('card-notes request contains duplicate owner.', {
          code: 'SIDECAR_INVALID_REQUEST',
        });
      }
      seen.add(key);
    }
    const encoded = encodeOperationId(operationId);
    return this.request({
      method: 'POST',
      path: `/internal/v1/operations/${encoded}/card-notes`,
      authenticated: true,
      expectedStatus: 202,
      body: { owners, ownerTimeoutMs, grantUntil: toEpochMs(grantUntil) },
      schema: operationAcceptedResponseSchema,
      operationId: operationId.trim(),
      expectedOperationId: operationId.trim(),
      expectedPhase: phase,
      secrets: [this.token],
      timeoutMs: options?.timeoutMs ?? this.timeoutMs,
      signal: options?.signal,
      idempotentCommand: true,
    });
  }

  /**
   * Polls `GET /internal/v1/operations/:id/card-notes` (`200`) for async progress or result;
   * enforces operationId and phase checks.
   */
  async getCardNotes(
    operationId: string,
    phase: 'preflight_ready' | 'applied',
    options?: SidecarCallOptions,
  ): Promise<OperationCardNotesResponse> {
    const encoded = encodeOperationId(operationId);
    const res = await this.request({
      method: 'GET',
      path: `/internal/v1/operations/${encoded}/card-notes`,
      authenticated: true,
      expectedStatus: 200,
      schema: cardNotesResponseSchema,
      operationId: operationId.trim(),
      expectedOperationId: operationId.trim(),
      expectedPhase: phase,
      secrets: [this.token],
      timeoutMs: options?.timeoutMs ?? this.timeoutMs,
      signal: options?.signal,
    });
    if (!res.error) return res;
    const secrets = [this.token];
    const details = res.error.details
      ? (redactValue(res.error.details, secrets) as Record<string, unknown>)
      : undefined;
    return {
      ...res,
      error: {
        code: res.error.code,
        message: redactText(res.error.message, secrets),
        ...(details ? { details } : {}),
      },
    };
  }

  /**
   * Calls synchronous `POST /internal/v1/operations/:id/cancel`;
   * a `404` throws {@link CloudSidecarLostStateError}.
   */
  async cancel(
    operationId: string,
    options?: SidecarCallOptions,
  ): Promise<CancelOperationResponse> {
    const encoded = encodeOperationId(operationId);
    return this.request({
      method: 'POST',
      path: `/internal/v1/operations/${encoded}/cancel`,
      authenticated: true,
      expectedStatus: 200,
      schema: cancelOperationResponseSchema,
      operationId: operationId.trim(),
      expectedOperationId: operationId.trim(),
      secrets: [this.token],
      timeoutMs: options?.timeoutMs ?? this.timeoutMs,
      signal: options?.signal,
    });
  }

  private secretsFor(credentials: DkCloudCredentials): string[] {
    return [this.token, credentials.password, credentials.username];
  }

  private async request<T>(params: RequestParams<T>): Promise<T> {
    const maxAttempts = params.idempotentCommand ? 1 + Math.max(0, this.commandRetries) : 1;
    let lastError: CloudSidecarError | null = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        return await this.requestOnce(params);
      } catch (err) {
        if (err instanceof CloudSidecarError) {
          lastError = err;
          const callerAborted = params.signal?.aborted === true;
          if (!err.retryable || callerAborted || attempt >= maxAttempts) {
            throw err;
          }
          continue;
        }
        throw err;
      }
    }
    throw (
      lastError ??
      new CloudSidecarError('DK Cloud sidecar request failed.', {
        code: 'SIDECAR_TRANSPORT_ERROR',
      })
    );
  }

  private async requestOnce<T>(params: RequestParams<T>): Promise<T> {
    const headers: Record<string, string> = { accept: 'application/json' };
    if (params.authenticated) {
      headers['x-internal-token'] = this.token;
    }
    let bodyText: string | undefined;
    if (params.body !== undefined) {
      headers['content-type'] = 'application/json';
      bodyText = JSON.stringify(params.body);
    }

    const timeoutSignal = AbortSignal.timeout(params.timeoutMs);
    const signal = params.signal ? AbortSignal.any([params.signal, timeoutSignal]) : timeoutSignal;

    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${params.path}`, {
        method: params.method,
        headers,
        body: bodyText,
        redirect: 'error',
        signal,
      });
    } catch {
      throwRequestAbortOrTransportError(
        params.signal,
        timeoutSignal,
        'DK Cloud sidecar request timed out.',
        'Failed to reach DK Cloud sidecar.',
      );
    }

    let rawText: string;
    try {
      rawText = await response.text();
    } catch {
      throwRequestAbortOrTransportError(
        params.signal,
        timeoutSignal,
        'Timed out reading DK Cloud sidecar response.',
        'Lost DK Cloud sidecar response.',
        response.status,
      );
    }

    if (response.status === 404 && params.operationId !== undefined) {
      const parsedError = parseErrorBody(rawText, params.secrets);
      throw new CloudSidecarLostStateError(
        params.operationId,
        parsedError?.code ?? 'OPERATION_NOT_FOUND',
        parsedError?.details,
      );
    }

    if (response.status !== params.expectedStatus) {
      const parsedError = parseErrorBody(rawText, params.secrets);
      if (parsedError) {
        throw new CloudSidecarError(parsedError.message, {
          code: parsedError.code,
          statusCode: response.status,
          details: parsedError.details,
          retryable: false,
        });
      }
      throw new CloudSidecarError(`DK Cloud sidecar returned HTTP ${response.status}.`, {
        code: `SIDECAR_HTTP_${response.status}`,
        statusCode: response.status,
        retryable: false,
      });
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawText);
    } catch {
      throw new CloudSidecarError('DK Cloud sidecar returned invalid JSON.', {
        code: 'SIDECAR_INVALID_RESPONSE',
        statusCode: response.status,
        retryable: true,
      });
    }

    const validated = params.schema.safeParse(parsedJson);
    if (!validated.success) {
      throw new CloudSidecarError('DK Cloud sidecar response failed schema validation.', {
        code: 'SIDECAR_INVALID_RESPONSE',
        statusCode: response.status,
        details: {
          issues: validated.error.issues.map((issue) => ({
            path: issue.path.join('.'),
            code: issue.code,
          })),
        },
        retryable: false,
      });
    }
    const data = validated.data;
    if (params.expectedOperationId !== undefined) {
      const actualId =
        data !== null && typeof data === 'object' && 'operationId' in data
          ? data.operationId
          : undefined;
      if (actualId !== params.expectedOperationId) {
        throw new CloudSidecarError('DK Cloud sidecar returned a mismatched operation ID.', {
          code: 'SIDECAR_INVALID_RESPONSE',
          statusCode: response.status,
          retryable: false,
        });
      }
    }
    if (params.expectedPhase !== undefined) {
      const actualPhase =
        data !== null && typeof data === 'object' && 'phase' in data ? data.phase : undefined;
      if (actualPhase !== params.expectedPhase) {
        throw new CloudSidecarError('DK Cloud sidecar returned a mismatched projection phase.', {
          code: 'SIDECAR_INVALID_RESPONSE',
          statusCode: response.status,
          retryable: false,
        });
      }
    }
    return data;
  }
}

function parseErrorBody(
  rawText: string,
  secrets: readonly string[],
): { code: string; message: string; details?: Record<string, unknown> } | null {
  if (!rawText) return null;
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch {
    return null;
  }
  const parsed = sidecarErrorBodySchema.safeParse(parsedJson);
  if (!parsed.success) return null;
  const message = parsed.data.message
    ? redactText(parsed.data.message, secrets)
    : `DK Cloud sidecar error (${parsed.data.code}).`;
  const details = parsed.data.details
    ? (redactValue(parsed.data.details, secrets) as Record<string, unknown>)
    : undefined;
  return details
    ? { code: parsed.data.code, message, details }
    : { code: parsed.data.code, message };
}

/** Factory creating a {@link CloudSidecarClient} from validated `CloudWebConfig` fields. */
export function createCloudSidecarClient(config: CloudSidecarClientConfig): CloudSidecarClient {
  return new CloudSidecarClient(config);
}
