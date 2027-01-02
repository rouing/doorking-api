/**
 * @module web/jobs/helpers
 *
 * Shared constants, types and pure helpers for gate job coordination.
 */
import crypto from 'node:crypto';
import * as dk from '../../index.ts';
import type { RecordChange } from '../../src/audit.ts';
import { publicTrackerSwitches } from '../../src/cloud-state.ts';
import { collectPrefsDormancyNotes } from '../../src/prefs.ts';
import type { CloudSendMeta } from '../../src/transports/dk-cloud.ts';
import type {
  GateConfig,
  GatePrefs,
  JobErrorCode,
  SendBlocker,
  SendChange,
} from '../../src/types.ts';

export const MAX_JOB_LOG = 500;

/** Normalized session options frozen at `prepareGateSend` and reused verbatim by `startSend`. */
export interface FrozenSessionConfig {
  siteName: string;
  memorySize: string;
  areaCodes: string;
  antiPassBack: string;
  interface1816: string;
  dialDelay: string;
  modelNumber: string;
  memPlus: dk.MemPlus;
}

/**
 * Computes the exact normalized SOAP session options that `sessionRequest` sends
 * (`StartSessionSeries30` / `StartSessionSeries4e` / `StartSessionSystem1812`).
 */
export function normalizeSessionConfig(
  gate: Pick<dk.GateRecord, 'connType' | 'boardModel' | 'memPlus'>,
  prefs: Partial<{ gateConfig?: Partial<GateConfig> }>,
  defaults: Partial<Record<keyof typeof dk.GATE_DEFAULTS, string>>,
  caps: Pick<dk.GateCapabilities, 'supportsApb'>,
): FrozenSessionConfig {
  const cfg = prefs.gateConfig ?? {};
  const chosen: Record<string, string> = {};
  for (const key of dk.GATE_CONFIG_KEYS) {
    const value = cfg[key];
    if (typeof value === 'string' && value.trim()) chosen[key] = value.trim();
  }
  const { dialDelay: defaultDialDelay, ...base } = defaults;
  const meta = dk.CONN_TYPE_META[gate.connType];
  const modelNumber = dk.soapModelNumber(gate.boardModel);
  const merged: Record<string, string> = {
    ...dk.GATE_DEFAULTS,
    dialDelay: meta.defaultDialDelay,
    ...base,
    ...(defaultDialDelay && defaultDialDelay !== dk.GATE_DEFAULTS.dialDelay
      ? { dialDelay: defaultDialDelay }
      : {}),
    ...chosen,
    ...(modelNumber && { modelNumber }),
  };
  return {
    siteName: merged.siteName ?? dk.GATE_DEFAULTS.siteName,
    memorySize: merged.memorySize ?? dk.GATE_DEFAULTS.memorySize,
    areaCodes: merged.areaCodes ?? dk.GATE_DEFAULTS.areaCodes,
    antiPassBack: caps.supportsApb ? (merged.antiPassBack ?? dk.GATE_DEFAULTS.antiPassBack) : 'N',
    interface1816: merged.interface1816 ?? dk.GATE_DEFAULTS.interface1816,
    dialDelay: merged.dialDelay ?? meta.defaultDialDelay,
    modelNumber: merged.modelNumber ?? dk.GATE_DEFAULTS.modelNumber,
    memPlus: dk.soapMemPlus(gate.memPlus),
  };
}

/** sendBlockers: reasons a send is currently blocked (board profile or DK Cloud; refused while any). */
export type PreparedSend = dk.PreparedSendFiles & {
  connType: dk.ConnType;
  counts: number[];
  preparedAt: Date;
  sendBlockers: SendBlocker[];
  changes: RecordChange[];
  sessionConfig: FrozenSessionConfig;
  diffHash: string;
  notes?: dk.DormantNote[];
  cloud?: CloudSendMeta;
};

/** Deduplicates sanitized dormancy/operational notes while preserving insertion order. */
export function mergeDormantNotes(
  ...groups: (readonly dk.DormantNote[] | undefined)[]
): dk.DormantNote[] {
  const seen = new Set<string>();
  const out: dk.DormantNote[] = [];
  for (const group of groups) {
    if (!group) continue;
    for (const note of group) {
      const key = `${note.scope}:${note.code}:${note.key}:${note.message}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(note);
    }
  }
  return out;
}

/** Projects non-secret decoded settings for dormancy checks, treating erased 1812 `0xFF` `emailDisabled` as `'1'`. */
export function projectDormancySettings(
  layout: dk.GateFamilyAdapter['layout'],
  rawSettings: readonly dk.GateSetting[],
  override?: (setting: dk.GateSetting) => string | undefined,
): Record<string, string> {
  const settings: Record<string, string> = {};
  for (const setting of rawSettings) {
    if (setting.secret) continue;
    const custom = override?.(setting);
    if (custom !== undefined) {
      settings[setting.key] = custom;
    } else if (
      layout === '1812-flat' &&
      setting.key === 'emailDisabled' &&
      setting.value === '? (0xff)'
    ) {
      // Wave 1 Decoder Note #1: preserve '? (0xff)' on the field while treating erased 0xFF as disabled for dormancy.
      settings[setting.key] = '1';
    } else {
      settings[setting.key] = setting.value;
    }
  }
  return settings;
}

/** Collects board and prefs dormancy notes for sends (no secrets, no portal network calls). */
export function collectSendDormancyNotes(input: {
  systemFamily: dk.SystemFamily;
  adapter: dk.GateFamilyAdapter;
  intendedFiles: dk.BoardFiles;
  baseFiles: dk.BoardFiles;
  caps: dk.GateCapabilities;
  prefs: GatePrefs;
}): dk.DormantNote[] {
  const settings = projectDormancySettings(
    input.adapter.layout,
    input.adapter.settings.decodeSettings(input.intendedFiles),
  );
  const savedBuzz = input.prefs.residentPortal?.buzzRelays;
  const openableRelays =
    Array.isArray(savedBuzz) && savedBuzz.length > 0
      ? input.adapter.relays.openableRelays(input.baseFiles, input.prefs, input.caps)
      : undefined;
  return mergeDormantNotes(
    dk.collectSettingDormancyNotes({
      systemFamily: input.systemFamily,
      settings,
      capabilities: input.caps,
      prefs: input.prefs,
    }),
    collectPrefsDormancyNotes({
      caps: input.caps,
      prefs: input.prefs,
      openableRelays,
    }),
  );
}

const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;
const MAX_CLIENT_LOG_LINES = 200;
const MAX_CLIENT_LOG_LINE_LEN = 200;
export const LOCAL_SYNC_HARD_DEADLINE_MS = 15 * 60_000;
export const LOCAL_SYNC_HEARTBEAT_EXTEND_MS = 3 * 60_000;
export const LOCAL_SYNC_RELAY_TTL_MS = 60_000;
export const LOCAL_SYNC_RELAY_HARD_DEADLINE_MS = 5 * 60_000;
/** The send was refused because the board's download stamps are not those of the last pull. */
export const BOARD_CHANGED_OUT_OF_BAND: JobErrorCode = 'BOARD_CHANGED_OUT_OF_BAND';
/** A local RS-232 relay command was dispatched before abort/failure and its outcome could not be confirmed. */
export const LOCAL_RELAY_UNCONFIRMED: JobErrorCode = 'LOCAL_RELAY_UNCONFIRMED';
export const OUT_OF_BAND_NOTICE = 'This system was programmed from another PC since the last pull.';
const memoryChipsField = dk.GATE_SETTING_FIELDS.find((field) => field.key === 'memoryChips');
if (!memoryChipsField) throw new Error('GATE_SETTING_FIELDS missing memoryChips');
export const MEMORY_CHIPS_FIELD = memoryChipsField;
export const LOCAL_SYNC_HEARTBEAT_INTERVAL_MS = 30_000;
export const SEND_DIFF_HASH_RE = /^[0-9a-f]{64}$/;
export const REVISION_RE = /^[0-9a-f]{64}$/;
export const SEND_PREVIEW_CHANGED_CODE = 'SEND_PREVIEW_CHANGED';
export const SEND_PREVIEW_CHANGED_MESSAGE =
  'Pending changes changed since preview; re-preview before sending.';
export const SETTINGS_CHANGED_CODE = 'SETTINGS_CHANGED';
export const SETTINGS_CHANGED_MESSAGE =
  'These settings changed since you loaded them; review the latest values and save again.';

/** Validates optional `expectedRevision` from a PUT/POST body (400 if present and malformed). */
export function parseExpectedRevision(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || !REVISION_RE.test(raw)) {
    throw dk.httpError('expectedRevision must be a 64-char hex revision string', 400);
  }
  return raw;
}

/** Throws 409 `SETTINGS_CHANGED` when `expected` is provided and differs from `actual`. */
export function checkExpectedRevision(expected: string | undefined, actual: string): void {
  if (expected === undefined) return;
  const expectedBuf = Buffer.from(expected, 'utf8');
  const actualBuf = Buffer.from(actual, 'utf8');
  if (expectedBuf.length !== actualBuf.length || !crypto.timingSafeEqual(expectedBuf, actualBuf)) {
    throw dk.httpError(SETTINGS_CHANGED_MESSAGE, 409, SETTINGS_CHANGED_CODE);
  }
}

/** Deterministic canonical JSON serialization with sorted object keys for diff hashing. */
function canonicalJson(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
}

export interface SendDiffHashInput {
  /** Complete prepared working copy bytes keyed by filename (never capped rows or block indices). */
  files: Record<string, Buffer>;
  /** Complete base copy bytes keyed by filename. */
  baseFiles: Record<string, Buffer>;
  /** Working and base area-code/layout modes. */
  mode: dk.AreaCodeMode | null;
  baseMode: dk.AreaCodeMode | null;
  /** Gate connection identity, profile, and binding read from the same snapshot (no timestamps or live status). */
  gate: Pick<
    dk.GateRecord,
    | 'phoneNumber'
    | 'systemFamily'
    | 'connType'
    | 'dksPhone'
    | 'dksUser'
    | 'netHost'
    | 'netPort'
    | 'serialDevice'
    | 'serialBaud'
    | 'bridgeDevice'
    | 'masterCode'
    | 'boardModel'
    | 'boardRevision'
    | 'memPlus'
    | 'dkCloudEnabled'
  >;
  /** Normalized session options frozen inside `prepareGateSend` from `prefs.gateConfig`, defaults, and board profile. */
  sessionConfig: FrozenSessionConfig;
  /** DK Cloud-only fields (present only for cloud sends). */
  cloud?: Pick<
    CloudSendMeta,
    | 'entrySystemId'
    | 'savedTracker'
    | 'lastVerifiedTracker'
    | 'pendingRepairOperationId'
    | 'latestWriterStatus'
    | 'repairTrackerTarget'
    | 'nonBinaryPending'
  >;
}

function digestFiles(files: Record<string, Buffer>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of Object.keys(files).sort()) {
    const buf = files[name];
    if (buf) out[name] = crypto.createHash('sha256').update(buf).digest('hex');
  }
  return out;
}

/**
 * Computes a keyed HMAC-SHA-256 send preview hash using a subkey derived from `secretKey`
 * (`store.key`, matching `src/oauth-mcp.ts`). Covers complete working and base file digests,
 * modes, gate phone key (covering the default SOAP wire destination), connection identity, board
 * profile, and (for DK Cloud gates) the bound entry system ID, pending repair operation, and
 * Tracker intent — independent of masked/capped display rows and never revealing the entry system
 * ID offline.
 */
function computeKeyedHash(secretKey: Buffer, domain: string, payload: unknown): string {
  const subkey = crypto.createHmac('sha256', secretKey).update(domain).digest();
  return crypto.createHmac('sha256', subkey).update(canonicalJson(payload)).digest('hex');
}

/**
 * Computes an opaque keyed HMAC-SHA-256 revision over every column a login or board-profile save
 * can write (including secrets, board profile, and DK Cloud binding) and nothing that changes
 * without a save (no board_info, pull timestamps, profileCheck, relayHolds, or bridge status).
 */
export function computeLoginRevision(
  secretKey: Buffer,
  gate: Pick<
    dk.GateRecord,
    | 'masterCode'
    | 'dksUser'
    | 'dksPassword'
    | 'connType'
    | 'dksPhone'
    | 'netHost'
    | 'netPort'
    | 'serialDevice'
    | 'serialBaud'
    | 'bridgeDevice'
    | 'boardModel'
    | 'boardRevision'
    | 'memPlus'
    | 'dkCloudEnabled'
    | 'dkCloudEntrySystemId'
  >,
): string {
  return computeKeyedHash(secretKey, 'login-revision-v1', {
    masterCode: gate.masterCode,
    dksUser: gate.dksUser,
    dksPassword: gate.dksPassword,
    connType: gate.connType,
    dksPhone: gate.dksPhone ?? null,
    netHost: gate.netHost ?? null,
    netPort: gate.netPort ?? null,
    serialDevice: gate.serialDevice ?? null,
    serialBaud: gate.serialBaud ?? null,
    bridgeDevice: gate.bridgeDevice ?? null,
    boardModel: gate.boardModel ?? null,
    boardRevision: gate.boardRevision ?? null,
    memPlus: gate.memPlus ?? null,
    dkCloudEnabled: gate.dkCloudEnabled,
    dkCloudEntrySystemId: gate.dkCloudEntrySystemId ?? null,
  });
}

/**
 * Computes an opaque keyed HMAC-SHA-256 revision over the raw stored `prefs.data` object.
 * Excludes synthesized read-time defaults (such as 1812 effective relay labels from working files).
 */
export function computePrefsRevision(secretKey: Buffer, prefs: GatePrefs): string {
  const revisionPrefs = { ...prefs };
  delete revisionPrefs.trackerUnsent;
  const trackerSwitches = publicTrackerSwitches(revisionPrefs.tracker);
  if (trackerSwitches) revisionPrefs.tracker = trackerSwitches;
  else delete revisionPrefs.tracker;
  return computeKeyedHash(secretKey, 'prefs-revision-v1', revisionPrefs);
}

/**
 * Computes an opaque keyed HMAC-SHA-256 revision over the given `{ key, value }` pairs: the decoded
 * settings (including unmasked secrets and Tracker strike times) and the relays the gate offers to
 * open. Unrelated resident, card, code, schedule, or holiday changes do not invalidate an open
 * settings form.
 */
export function computeSettingsRevision(
  secretKey: Buffer,
  systemFamily: dk.SystemFamily,
  settings: ReadonlyArray<Pick<dk.GateSetting, 'key' | 'value'>>,
): string {
  const entries = settings
    .map((setting) => [setting.key, setting.value] as const)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return computeKeyedHash(secretKey, 'settings-revision-v1', {
    systemFamily,
    entries,
  });
}

export function computeSendDiffHash(secretKey: Buffer, input: SendDiffHashInput): string {
  const subkey = crypto.createHmac('sha256', secretKey).update('send-diff-hash-v1').digest();
  const g = input.gate;
  const payload = {
    files: digestFiles(input.files),
    baseFiles: digestFiles(input.baseFiles),
    mode: input.mode,
    baseMode: input.baseMode,
    connection: {
      phoneNumber: g.phoneNumber,
      systemFamily: g.systemFamily,
      connType: g.connType,
      dksPhone: g.dksPhone ?? '',
      dksUser: g.dksUser ?? '',
      netHost: g.netHost ?? '',
      netPort: g.netPort ?? null,
      serialDevice: g.serialDevice ?? '',
      serialBaud: g.serialBaud ?? null,
      bridgeDevice: g.bridgeDevice ?? '',
      masterCode: g.masterCode ?? '',
    },
    profile: {
      boardModel: g.boardModel ?? null,
      boardRevision: g.boardRevision ?? null,
      memPlus: g.memPlus ?? null,
    },
    sessionConfig: input.sessionConfig,
    dkCloudEnabled: g.dkCloudEnabled === true,
    ...(input.cloud
      ? {
          cloud: {
            entrySystemId: input.cloud.entrySystemId,
            nonBinaryIntent: input.cloud.savedTracker,
            lastVerifiedTracker: input.cloud.lastVerifiedTracker,
            nonBinaryPending: input.cloud.nonBinaryPending,
            pendingRepairOperationId: input.cloud.pendingRepairOperationId,
            // Treat transmit_unknown and verify_mismatch of the same operation as one state so
            // settling unknown -> mismatch inside the send job does not invalidate the preview.
            latestWriterStatus:
              input.cloud.latestWriterStatus === 'transmit_unknown' ||
              input.cloud.latestWriterStatus === 'verify_mismatch'
                ? 'unfinished_check'
                : input.cloud.latestWriterStatus,
            repairTrackerTarget: input.cloud.repairTrackerTarget ?? null,
          },
        }
      : {}),
  };
  return crypto.createHmac('sha256', subkey).update(canonicalJson(payload)).digest('hex');
}

/** Appends the synthetic Tracker expansion preview row when a non-binary Tracker intent is pending. */
export function appendTrackerPreviewRow(
  changes: SendChange[],
  cloud:
    | Pick<
        CloudSendMeta,
        | 'nonBinaryPending'
        | 'lastVerifiedTracker'
        | 'savedTracker'
        | 'repairTrackerTarget'
        | 'latestWriterStatus'
      >
    | undefined,
): SendChange[] {
  const toTracker = cloud?.savedTracker ?? cloud?.repairTrackerTarget ?? null;
  if (!cloud?.nonBinaryPending || !toTracker) return changes;
  const formatTracker = (
    t: { enabled: boolean; tracker1: boolean; tracker2: boolean } | null,
  ): string =>
    t
      ? t.enabled
        ? `Enabled: On, Tracker 1: ${t.tracker1 ? 'On' : 'Off'}, Tracker 2: ${t.tracker2 ? 'On' : 'Off'}`
        : 'Off'
      : 'Not checked yet';
  const fromTracker =
    cloud.latestWriterStatus === 'partial_apply' ? null : cloud.lastVerifiedTracker;
  return [
    ...changes,
    {
      key: 'tracker',
      label: 'Tracker expansion switches',
      change: 'changed',
      fields: [
        {
          field: 'Tracker',
          from: formatTracker(fromTracker),
          to: formatTracker(toTracker),
        },
      ],
    },
  ];
}
// eslint-disable-next-line security/detect-unsafe-regex -- bounded fixed-count (3+1) hex-byte config mask
const CONFIG_MASTER_CODE_RE = /(\bconfig\s+)(?:(?:0x)?[0-9a-f]{2}\s+){3}(?:0x)?[0-9a-f]{2}\b/gi;

/**
 * Strictly decodes a canonical base64 string and verifies its decoded length equals `expectedBytes`.
 * Rejects whitespace, non-base64 characters, wrong padding, and wrong decoded lengths with HTTP 400.
 */
export function decodeStrictBase64(
  value: unknown,
  expectedBytes: number,
  fieldName: string,
): Buffer {
  if (typeof value !== 'string' || !value.length) {
    throw dk.httpError(`${fieldName} is required`, 400);
  }
  const expectedB64Len = Math.ceil(expectedBytes / 3) * 4;
  if (value.length !== expectedB64Len || !BASE64_RE.test(value)) {
    throw dk.httpError(
      `${fieldName} must be valid base64 encoding exactly ${expectedBytes} bytes`,
      400,
    );
  }
  const buf = Buffer.from(value, 'base64');
  if (buf.length !== expectedBytes || buf.toString('base64') !== value) {
    throw dk.httpError(
      `${fieldName} must be valid base64 encoding exactly ${expectedBytes} bytes`,
      400,
    );
  }
  return buf;
}

/** The files with a 63,104-byte names.bin in its wire shape, so a send check compares wire offsets (as its ignore ranges are). */
export function namesInWireShape<T extends Record<string, Buffer | undefined>>(
  adapter: dk.GateFamilyAdapter,
  files: T,
): T {
  const names = files['names.bin'];
  if (adapter.layout !== 'series30-triad' || names?.length !== dk.NAMES_10_LENGTH) return files;
  return { ...files, 'names.bin': dk.namesToWire(names) };
}

/**
 * The 409 text of a send refused for board-profile blockers: what they are (the configuration rows first, so they are
 * not cut off), and why: the first record row's reason, then each configuration row's, each sentence once.
 */
export function sendBlockersText(
  recordBlockers: readonly SendBlocker[],
  configBlockers: readonly SendBlocker[],
  cloudBlockers: readonly SendBlocker[] = [],
): string {
  const parts: string[] = [];
  if (recordBlockers.length || configBlockers.length) {
    const labels = [
      ...new Set(
        [...configBlockers, ...recordBlockers].map(
          (blocker) => blocker.change?.label ?? blocker.message,
        ),
      ),
    ];
    const shown =
      labels.length > 10
        ? `${labels.slice(0, 10).join('; ')}; and ${labels.length - 10} more`
        : labels.join('; ');
    const reasons = [recordBlockers[0]?.message ?? '', ...configBlockers.map((b) => b.message)];
    // A reason may end without a full stop, and reasons share sentences ("If the model is wrong, ...").
    const sentences = new Set(
      reasons
        .flatMap((reason) => reason.split(/(?<=\.)\s+/))
        .filter(Boolean)
        .map((sentence) => (sentence.endsWith('.') ? sentence : `${sentence}.`)),
    );
    parts.push(
      `These unsent changes need what this gate's board does not have: ${shown}. ${[...sentences].join(' ')} Undo them before sending.`,
    );
  }
  if (cloudBlockers.length) {
    const messages = [...new Set(cloudBlockers.map((b) => b.message))];
    parts.push(
      `DK Cloud cannot send these changes: ${messages.slice(0, 10).join(' ')}${messages.length > 10 ? ` (and ${messages.length - 10} more)` : ''}`,
    );
  }
  return parts.join(' ');
}

/** Whether two names.bin copies hold different download stamps (0x15-0x1C). */
export function stampsDiffer(before: Buffer, after: Buffer | undefined): boolean {
  if (!Buffer.isBuffer(after) || before.length < dk.STAMPS_END || after.length < dk.STAMPS_END)
    return false;
  const a = dk.readDownloadStamps(before);
  const b = dk.readDownloadStamps(after);
  return a.stamp1 !== b.stamp1 || a.stamp2 !== b.stamp2;
}

/** Sanitizes a single client-supplied log or error line (strips control chars, scrubs targets, masks config master-code bytes). */
export function sanitizeClientLine(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  // eslint-disable-next-line no-control-regex -- intentionally strips ASCII control chars from untrusted client logs
  const noControl = raw.replace(/[\x00-\x1f\x7f]/g, ' ').trim();
  return dk
    .scrubLinkTargets(noControl)
    .replace(CONFIG_MASTER_CODE_RE, '$1** ** ** **')
    .slice(0, MAX_CLIENT_LOG_LINE_LEN);
}

/** Sanitizes client-supplied local-sync log lines (max 200 lines x 200 chars, strips control chars, scrubs targets). */
export function sanitizeClientLog(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw.slice(0, MAX_CLIENT_LOG_LINES)) {
    const cleaned = sanitizeClientLine(item);
    if (cleaned) out.push(cleaned);
  }
  return out;
}

/**
 * The relayCalls keys one acquireAccount counted: the gate's own key and, when it has one, its lock key; for a send,
 * also the gate's send key.
 */
export type AccountHold = readonly string[];

/** The refusal of Reset to gate and of a pull-archive restore while a send of the gate is claimed or runs. */
export const SEND_RUNNING_TEXT =
  'A send to this gate is running. Reset the working copy or restore a pull after it has finished.';
/** The refusal of a History revert that replaces the working copy as a whole while a send of the gate is claimed or runs. */
export const REVERT_SEND_RUNNING_TEXT =
  'A send to this gate is running. Revert this change after it has finished.';
/** The busy text while a send of the gate holds its claim and no job runs yet. */
export const SEND_STARTING_TEXT = 'A send to this gate is starting. Try again in a moment.';
/** The refusal of a send given the gate record before a Gate login save changed its connection or board profile. */
export const STALE_SEND_TEXT =
  "This gate's connection or board profile was changed while the send was being prepared. Reload the gate and try again.";
