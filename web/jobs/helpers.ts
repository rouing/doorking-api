/**
 * @module web/jobs/helpers
 *
 * Shared constants, types and pure helpers for gate job coordination.
 */
import * as dk from '../../index.ts';
import type { RecordChange } from '../../src/audit.ts';
import type { JobErrorCode } from '../../src/types.ts';
import type { Gate } from '../context.ts';

export const MAX_JOB_LOG = 500;

/** profileBlockers: unsent changes that need what the gate's board profile removes (a send is refused while any). */
export type PreparedSend = Awaited<ReturnType<typeof dk.prepareSend>> & {
  counts: number[];
  preparedAt?: Date;
  profileBlockers: RecordChange[];
};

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

/**
 * The send shape of a names.bin on a non-IP DKS Cloud link: a 64,000-byte working copy in 10-area-code mode loses
 * [0xC00, 0xF80), and is refused (409) when that range holds data; a 64,000-byte base is cut the same way, for the
 * change map only, when it reads as 10-area-code mode, and never refused. Other files, 63,104-byte files and
 * 255-mode copies are left as they are.
 */
export function namesForNonIpSend(
  name: string,
  bytes: Buffer,
  copy: 'base' | 'working',
  mode: dk.AreaCodeMode | null,
): Buffer {
  if (name !== 'names.bin' || bytes.length !== dk.FULLHTTP_NAMES_LEN) return bytes;
  if (copy === 'base')
    return dk.namesLayout(bytes, mode).areaCodeMode === 10
      ? dk.namesFromWire(bytes, dk.NAMES_10_LENGTH)
      : bytes;
  if (mode !== 10) return bytes;
  const cut = dk.namesFromWire(bytes, dk.NAMES_10_LENGTH);
  if (cut.length !== dk.NAMES_10_LENGTH) {
    throw dk.httpError(
      'The working copy holds names.bin data that a 10-area-code send over DKS Cloud cannot carry. Pull residents first.',
      409,
    );
  }
  return cut;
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
 * The 409 text of a send refused for profileBlockers: what they are (the configuration rows first, so they are not cut
 * off), and why: the first record row's reason, then each configuration row's, each sentence once.
 */
export function profileBlockersText(
  gate: Gate,
  blockers: readonly RecordChange[],
  configBlockers: readonly { row: RecordChange; capability: keyof dk.GateCapabilities }[],
  caps: dk.GateCapabilities,
  blankLevel: string,
  blankCodes: ReadonlySet<string>,
): string {
  const labels = [
    ...new Set(
      [...configBlockers.map(({ row }) => row), ...blockers].map((blocker) => blocker.label),
    ),
  ];
  const shown =
    labels.length > 10
      ? `${labels.slice(0, 10).join('; ')}; and ${labels.length - 10} more`
      : labels.join('; ');
  const reasons = [
    dk.profileChangeRefusal(gate, blockers, caps, blankLevel, blankCodes) ?? '',
    ...configBlockers.map(({ capability }) => dk.profileUnsupportedMessage(gate, capability)),
  ];
  // A reason may end without a full stop, and reasons share sentences ("If the model is wrong, ...").
  const sentences = new Set(
    reasons
      .flatMap((reason) => reason.split(/(?<=\.)\s+/))
      .filter(Boolean)
      .map((sentence) => (sentence.endsWith('.') ? sentence : `${sentence}.`)),
  );
  return (
    `These unsent changes need what this gate's board does not have: ${shown}. ${[...sentences].join(' ')}` +
    ' Undo them before sending.'
  );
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
