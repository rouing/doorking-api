import { XMLBuilder, XMLParser } from 'fast-xml-parser';
import { decodeFileText, encodeFileText } from './board-files.ts';
import { httpError } from './errors.ts';

/**
 * Client for the DKS Cloud SOAP service (DkWebService.asmx). Covers Series-30 / 4E sessions and relays
 * (SendResidentData, GetRelays, SetRelays) plus DoorKing 1812 sessions and relays (StartSessionSystem1812*,
 * Send1812, GetRelays1812, SetRelays1812). SetAmazonRelays1800 and other unrelated families are not exposed.
 */
const NAMESPACE = 'http://offbyone.org/DkRemoteModemWebService';
/**
 * HTTPS, so the DKS password and master code are encrypted on the way (the service answers on http and https).
 */
export const DEFAULT_URL = 'https://dksdb.dksoftware.com/DkWebService.asmx';
const DATA_FILES = [
  'rcv_out.bin',
  'names.bin',
  'phone.bin',
  'cards.bin',
  'data1812.BIN',
  'RCV_OUT.BIN',
];
const DATA1812_BYTE_LENGTH = 6_144;
const MAX_SOAP_RESPONSE_BYTES = 16 * 1024 * 1024;
const MAX_XML_NODES = 10_000;

type Param = string | number | null | undefined;
type ResidentFile = 'names.bin' | 'phone.bin' | 'cards.bin';

export interface SessionSeries30Params {
  userId: Param;
  password: Param;
  userTime: Param;
  dialDelay: Param;
  masterCode: Param;
  memorySize: Param;
  phoneNumber: Param;
  relay012Hold: Param;
  interface1816: Param;
  antiPassBack: Param;
  modelNumber: Param;
  areaCodes: Param;
}

/** StartSessionSeries4e parameters: no AntiPassBack, ModelNumber or AreaCodes; MemPlus last. */
export interface SessionSeries4eParams {
  userId: Param;
  password: Param;
  userTime: Param;
  dialDelay: Param;
  masterCode: Param;
  memorySize: Param;
  phoneNumber: Param;
  relay012Hold: Param;
  interface1816: Param;
  memPlus: Param;
}

// StartSessionSystem1812 / StartSessionSystem1812Cell parameters (raw UserID, lowercase password, unpadded decimal MasterCode).
export interface Session1812Params {
  userId: Param;
  password: Param;
  userTime: Param;
  dialDelay?: Param;
  masterCode: Param;
  modelNumber: Param;
  phoneNumber: Param;
}

const xmlBuilder = new XMLBuilder({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  processEntities: true,
  suppressEmptyNode: false,
});
const xmlParser = new XMLParser({
  ignoreAttributes: true,
  parseTagValue: false,
  trimValues: false,
  removeNSPrefix: true,
  htmlEntities: true,
});

/**
 * Walks a parsed XML object for the first element with the given local tag name.
 *
 * @param node - `unknown` value.
 * @param tag - `string` value.
 * @returns `string | undefined` result.
 */
function findTag(node: unknown, tag: string): string | undefined {
  if (!node || typeof node !== 'object') return undefined;
  const stack: unknown[] = [node];
  let visited = 0;
  while (stack.length > 0 && visited < MAX_XML_NODES) {
    const current = stack.pop();
    if (!current || typeof current !== 'object') continue;
    visited += 1;
    if (Array.isArray(current)) {
      for (let i = current.length - 1; i >= 0; i--) stack.push(current[i]);
      continue;
    }
    const obj = current as Record<string, unknown>;
    if (Object.hasOwn(obj, tag)) {
      const val = obj[tag];
      if (typeof val === 'string') return val;
      if (val === null || val === undefined) return '';
      if (typeof val === 'number' || typeof val === 'boolean') return String(val);
      return undefined;
    }
    const values = Object.values(obj);
    for (let i = values.length - 1; i >= 0; i--) stack.push(values[i]);
  }
  return undefined;
}

async function readBoundedText(res: Response, operation: string): Promise<string> {
  const declared = Number(res.headers.get('content-length') || 0);
  if (Number.isFinite(declared) && declared > MAX_SOAP_RESPONSE_BYTES) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`${operation}: SOAP response exceeded ${MAX_SOAP_RESPONSE_BYTES} bytes`);
  }
  if (!res.body) return '';
  const reader = (res.body as ReadableStream<Uint8Array>).getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const step = await reader.read();
      if (step.done) break;
      const chunk = step.value;
      if (!(chunk instanceof Uint8Array)) continue;
      total += chunk.byteLength;
      if (total > MAX_SOAP_RESPONSE_BYTES) {
        await reader.cancel().catch(() => {});
        throw new Error(`${operation}: SOAP response exceeded ${MAX_SOAP_RESPONSE_BYTES} bytes`);
      }
      chunks.push(chunk);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString('utf8');
}

function sleepAbortableMs(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(
      signal.reason instanceof Error ? signal.reason : new Error('Session wait cancelled'),
    );
  }
  const delay = Math.max(0, ms);
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  if (!signal) {
    setTimeout(resolve, delay);
    return promise;
  }
  const onAbort = () => {
    clearTimeout(timer);
    reject(signal.reason instanceof Error ? signal.reason : new Error('Session wait cancelled'));
  };
  const timer = setTimeout(() => {
    signal.removeEventListener('abort', onAbort);
    resolve();
  }, delay);
  signal.addEventListener('abort', onAbort, { once: true });
  return promise;
}

/** Operations polled while a session runs; only their failures are logged. */
const POLLED = new Set(['GetSessionStatus']);

/** Replies and errors that will not go away by trying again (wrong login, master code, expired session or communication type). */
const PERMANENT =
  /invalid|not authori[sz]ed|unauthori[sz]ed|access denied|forbidden|login failed|incorrect|wrong password|bad master|wrong master|session not found|account disabled|expired/i;

/**
 * Whether a failed call may succeed when tried again: network trouble, timeouts, HTTP 5xx and SOAP faults, unless the
 * message names a credential or configuration problem. HTTP 4xx is never retried.
 *
 * @param err - The error the call threw.
 * @returns True when the call is worth repeating.
 */
export function isTransientDksError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  if (PERMANENT.test(message)) return false;
  const http = / HTTP (\d{3})\b/.exec(message);
  if (http) return Number(http[1]) >= 500;
  return true;
}

/**
 * Whether a call's text reply asks for another try (DoorKing32 retries "Error" replies and "already in progress").
 *
 * @param reply - The call's result text.
 * @returns True when the reply is a transient error.
 */
export const isTransientDksReply = (reply: string): boolean =>
  /already in progress/i.test(reply) || (/error|fail/i.test(reply) && !PERMANENT.test(reply));

interface DksCloudClientOptions {
  url?: string;
  timeoutMs?: number;
  log?: (message: string) => void;
  /** Tries in all for session start and resident/transaction requests (default 5). */
  maxRetries?: number;
  /** Wait between those tries in milliseconds (default 1000). */
  retryDelayMs?: number;
}

interface SendResidentDataOptions {
  files: Partial<Record<ResidentFile, Uint8Array>>;
  maps?: Partial<Record<ResidentFile, Uint8Array>>;
  oldSendStamp?: string;
  /** A FULLHTTP.BIN board image (client mode): sent as names_bin, with every other file and map left empty. */
  fullImage?: Uint8Array;
}

export class DksCloudClient {
  private readonly url: string;
  private readonly timeoutMs: number;
  private readonly log: (message: string) => void;
  private readonly maxRetries: number;
  private readonly retryDelayMs: number;

  /**
   * log(message): each call's operation, time and outcome (never its parameters, which hold credentials).
   *
   * @param [options] - Options object.
   * @param [options.url] - Target URL.
   * @param [options.timeoutMs] - Timeout in milliseconds.
   * @param [options.log] - Callback receiving progress or diagnostic messages.
   * @param [options.maxRetries] - Tries in all for retried operations.
   * @param [options.retryDelayMs] - Wait between tries in milliseconds.
   */
  constructor({
    url = DEFAULT_URL,
    timeoutMs = 60000,
    log = () => {},
    maxRetries = 5,
    retryDelayMs = 1000,
  }: DksCloudClientOptions = {}) {
    this.url = url;
    this.timeoutMs = timeoutMs;
    this.log = log;
    this.maxRetries = Math.max(1, Math.floor(maxRetries));
    this.retryDelayMs = Math.max(0, retryDelayMs);
  }

  /**
   * Calls the operation up to maxRetries times (DoorKing32 retries session commands 5 times, a second apart): again
   * after a transient error or a reply `retryReply` accepts, never after a credential or configuration failure.
   * The last reply is returned (or the last error thrown) when every try fails.
   *
   * @param operation - DKS Cloud SOAP operation name.
   * @param params - Call parameters.
   * @param [retryReply] - Which replies to try again.
   * @returns Promise resolving to the reply text.
   */
  private async callWithRetry(
    operation: string,
    params: Record<string, Param>,
    retryReply: (reply: string) => boolean = isTransientDksReply,
  ): Promise<string> {
    for (let attempt = 1; ; attempt++) {
      let again: string;
      try {
        const reply = await this.call(operation, params);
        if (attempt >= this.maxRetries || !retryReply(reply)) return reply;
        again = reply;
      } catch (err) {
        if (attempt >= this.maxRetries || !isTransientDksError(err)) throw err;
        again = (err as Error).message;
      }
      this.log(
        `${operation}: try ${attempt} of ${this.maxRetries} failed (${again.slice(0, 120)}), trying again`,
      );
      if (this.retryDelayMs) await new Promise((resolve) => setTimeout(resolve, this.retryDelayMs));
    }
  }

  /**
   * Call.
   *
   * @param operation - DKS Cloud SOAP operation name.
   * @param params - Route path parameters or call parameters.
   * @returns Promise resolving to `string`.
   * @throws Error when validation or the underlying operation fails.
   */
  async call(
    operation: string,
    params: Record<string, Param>,
    signal?: AbortSignal,
  ): Promise<string> {
    const started = Date.now();
    try {
      const result = await this.request(operation, params, signal);
      if (!POLLED.has(operation))
        this.log(`${operation}: ok after ${Date.now() - started} ms (${result.length} characters)`);
      return result;
    } catch (err) {
      this.log(`${operation}: failed after ${Date.now() - started} ms: ${(err as Error).message}`);
      throw err;
    }
  }

  private async request(
    operation: string,
    params: Record<string, Param>,
    signal?: AbortSignal,
  ): Promise<string> {
    const opBody: Record<string, unknown> = { '@_xmlns': NAMESPACE };
    for (const [k, v] of Object.entries(params)) opBody[k] = v ?? '';
    const envelope =
      '<?xml version="1.0" encoding="utf-8"?>' +
      xmlBuilder.build({
        'soap:Envelope': {
          '@_xmlns:xsi': 'http://www.w3.org/2001/XMLSchema-instance',
          '@_xmlns:xsd': 'http://www.w3.org/2001/XMLSchema',
          '@_xmlns:soap': 'http://schemas.xmlsoap.org/soap/envelope/',
          'soap:Body': { [operation]: opBody },
        },
      });

    const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
    const res = await fetch(this.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'text/xml; charset=utf-8',
        SOAPAction: `"${NAMESPACE}/${operation}"`,
      },
      body: envelope,
      signal: signal ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal,
    });
    const xml = await readBoundedText(res, operation);
    let parsed: unknown = null;
    if (xml.trim().startsWith('<')) {
      // SOAP 1.1 forbids DOCTYPE declarations; rejecting them prevents custom entity expansion (XXE).
      if (/<!(?:DOCTYPE|ENTITY)\b/i.test(xml))
        throw new Error(`${operation}: unexpected DOCTYPE in SOAP response`);
      try {
        parsed = xmlParser.parse(xml);
      } catch {
        parsed = null;
      }
    }
    const fault = findTag(parsed, 'faultstring');
    if (fault !== undefined) throw new Error(`${operation} SOAP fault: ${fault}`);
    if (!res.ok) throw new Error(`${operation} HTTP ${res.status}`);
    const result = findTag(parsed, `${operation}Result`);
    if (result === undefined) throw new Error(`${operation}: no result in response`);
    return result;
  }

  /**
   * Check login.
   *
   * @param userId - `Param` value.
   * @param password - Plain-text password.
   * @returns Promise resolving to `string`.
   */
  checkLogin(userId: Param, password: Param): Promise<string> {
    return this.call('CheckLogin', { UserID: userId, password });
  }

  /**
   * Opens a cloud session for a Series 30 board (parameter names/order from the service's WSDL).
   *
   * @param params - Route path parameters or call parameters.
   * @returns Promise resolving to `string`.
   */
  startSessionSeries30(params: SessionSeries30Params): Promise<string> {
    return this.callWithRetry('StartSessionSeries30', {
      UserID: params.userId,
      password: params.password,
      UserTime: params.userTime,
      DialDelay: params.dialDelay,
      MasterCode: params.masterCode,
      MemorySize: params.memorySize,
      PhoneNumber: params.phoneNumber,
      Relay012Hold: params.relay012Hold,
      Interface1816: params.interface1816,
      AntiPassBack: params.antiPassBack,
      ModelNumber: params.modelNumber,
      AreaCodes: params.areaCodes,
    });
  }

  /**
   * Opens a cloud session for a Series 4E board (the elements in the order DoorKing32 sends them).
   *
   * @param params - Call parameters.
   * @returns Promise resolving to `string`.
   */
  startSessionSeries4e(params: SessionSeries4eParams): Promise<string> {
    return this.callWithRetry('StartSessionSeries4e', {
      UserID: params.userId,
      password: params.password,
      UserTime: params.userTime,
      DialDelay: params.dialDelay,
      MasterCode: params.masterCode,
      MemorySize: params.memorySize,
      PhoneNumber: params.phoneNumber,
      Relay012Hold: params.relay012Hold,
      Interface1816: params.interface1816,
      MemPlus: params.memPlus,
    });
  }

  // Opens a cloud session for a DoorKing 1812 board over IM Server Modem (includes DialDelay).
  startSessionSystem1812(params: Session1812Params): Promise<string> {
    return this.callWithRetry('StartSessionSystem1812', {
      UserID: params.userId,
      password: params.password,
      UserTime: params.userTime,
      DialDelay: params.dialDelay,
      MasterCode: params.masterCode,
      ModelNumber: params.modelNumber,
      PhoneNumber: params.phoneNumber,
    });
  }

  // Opens a cloud session for a DoorKing 1812 board over DKS Cellular (no DialDelay element).
  startSessionSystem1812Cell(params: Session1812Params): Promise<string> {
    return this.callWithRetry('StartSessionSystem1812Cell', {
      UserID: params.userId,
      password: params.password,
      UserTime: params.userTime,
      MasterCode: params.masterCode,
      ModelNumber: params.modelNumber,
      PhoneNumber: params.phoneNumber,
    });
  }

  // Uploads a 6,144-byte data1812.bin image as lowercase hex (`data1812_bin`, 12,288 chars).
  send1812(sessionId: Param, data1812Bin: Uint8Array): Promise<string> {
    if (!(data1812Bin instanceof Uint8Array) || data1812Bin.byteLength !== DATA1812_BYTE_LENGTH) {
      throw httpError(
        `data1812_bin must be ${DATA1812_BYTE_LENGTH} bytes (got ${data1812Bin?.byteLength ?? 'none'})`,
        400,
      );
    }
    const hex = Buffer.from(
      data1812Bin.buffer,
      data1812Bin.byteOffset,
      data1812Bin.byteLength,
    ).toString('hex');
    return this.callWithRetry(
      'Send1812',
      {
        SessionID: sessionId,
        data1812_bin: hex,
      },
      (reply) =>
        /error|fail/i.test(reply) && !/already in progress/i.test(reply) && !PERMANENT.test(reply),
    );
  }

  /**
   * Get session status.
   *
   * @param sessionId - Active DKS Cloud session identifier.
   * @returns Promise resolving to `string`.
   */
  getSessionStatus(sessionId: Param, signal?: AbortSignal): Promise<string> {
    return this.call('GetSessionStatus', { SessionID: sessionId }, signal);
  }

  /**
   * Asks the cloud to read transactions newer than the 12-byte marker (hex) from the board.
   *
   * @param sessionId - Active DKS Cloud session identifier.
   * @param transactionBytesHex - `Param` value.
   * @returns Promise resolving to `string`.
   */
  receiveTransactionData(sessionId: Param, transactionBytesHex: Param): Promise<string> {
    return this.callWithRetry('ReceiveTransactionData', {
      SessionID: sessionId,
      TransactionBytes: transactionBytesHex,
    });
  }

  /**
   * Asks the cloud to read names/phone/cards memory from the board.
   *
   * @param sessionId - Active DKS Cloud session identifier.
   * @returns Promise resolving to `string`.
   */
  receiveResidentData(sessionId: Param): Promise<string> {
    return this.callWithRetry('ReceiveResidentData', { SessionID: sessionId });
  }

  /**
   * Uploads names/phone/cards .bin files and their .map files (Buffers) to be written to the board. In client mode
   * (DKS Data over IP, DKS VoIP Voice + Data) the whole FULLHTTP.BIN image goes in names_bin (as `fullImage`, or as the
   * only file with no maps) and the other five fields are empty strings. "already in progress" counts as accepted.
   *
   * @param sessionId - Active DKS Cloud session identifier.
   * @param options - Options object.
   * @param options.files - Map of board filenames to binary buffers.
   * @param [options.maps] - Maps.
   * @param [options.oldSendStamp] - Old send stamp.
   * @param [options.fullImage] - FULLHTTP.BIN board image (client mode).
   * @returns Promise resolving to `string`.
   */
  sendResidentData(
    sessionId: Param,
    { files, maps = {}, oldSendStamp = '', fullImage }: SendResidentDataOptions,
  ): Promise<string> {
    const hex = (bytes: Uint8Array | undefined) => (bytes ? encodeFileText(bytes) : '');
    if (fullImage) {
      files = { 'names.bin': fullImage };
      maps = {};
    }
    return this.callWithRetry(
      'SendResidentData',
      {
        SessionID: sessionId,
        OldSendStamp: oldSendStamp,
        names_bin: hex(files['names.bin']),
        phone_bin: hex(files['phone.bin']),
        cards_bin: hex(files['cards.bin']),
        names_map: hex(maps['names.bin']),
        phone_map: hex(maps['phone.bin']),
        cards_map: hex(maps['cards.bin']),
      },
      (reply) =>
        /error|fail/i.test(reply) && !/already in progress/i.test(reply) && !PERMANENT.test(reply),
    );
  }

  /**
   * Downloads a file produced by a session; returns the decoded bytes.
   *
   * @param sessionId - Active DKS Cloud session identifier.
   * @param fileType - Board filename to download (`rcv_out.bin`, `names.bin`, `phone.bin`, `cards.bin`, `data1812.BIN`, or `RCV_OUT.BIN`).
   * @returns Promise resolving to `Buffer`.
   * @throws Error when validation or the underlying operation fails.
   */
  async getDataFile(sessionId: Param, fileType: string): Promise<Buffer> {
    if (!DATA_FILES.includes(fileType))
      throw new Error(`fileType must be one of ${DATA_FILES.join(', ')}`);
    const text = await this.call('GetDataFile', { SessionID: sessionId, fileType });
    try {
      return decodeFileText(text);
    } catch (err) {
      throw new Error(`GetDataFile ${fileType}: ${(err as Error).message}`, { cause: err });
    }
  }

  /**
   * Reads the current relay states straight from the gate (no session).
   *
   * @param userId - `Param` value.
   * @param password - Plain-text password.
   * @param phoneNumber - Gate system phone number (digits or formatted).
   * @param masterCode - 4-digit gate master code.
   * @returns Promise resolving to `string`.
   */
  getRelays(
    userId: Param,
    password: Param,
    phoneNumber: Param,
    masterCode: Param,
  ): Promise<string> {
    return this.call('GetRelays', {
      UserID: userId,
      Password: password,
      PhoneNumber: phoneNumber,
      MasterCode: masterCode,
    });
  }

  /**
   * Sets relay states (no session). `settings` is 20 characters: a mode letter, then 19 relay states ('0' off, '1' hold/active).
   * This is a live write: an active relay holds the gate open. Not part of the blocked bin-send path.
   *
   * @param userId - `Param` value.
   * @param password - Plain-text password.
   * @param phoneNumber - Gate system phone number (digits or formatted).
   * @param masterCode - 4-digit gate master code.
   * @param settings - Settings map or configuration.
   * @returns Promise resolving to `string`.
   */
  setRelays(
    userId: Param,
    password: Param,
    phoneNumber: Param,
    masterCode: Param,
    settings: Param,
  ): Promise<string> {
    return this.call('SetRelays', {
      UserID: userId,
      Password: password,
      PhoneNumber: phoneNumber,
      MasterCode: masterCode,
      Settings: settings,
    });
  }

  // Reads current DoorKing 1812 relay states straight from the gate (no session; Password capitalised).
  getRelays1812(
    userId: Param,
    password: Param,
    phoneNumber: Param,
    masterCode: Param,
  ): Promise<string> {
    return this.call('GetRelays1812', {
      UserID: userId,
      Password: password,
      PhoneNumber: phoneNumber,
      MasterCode: masterCode,
    });
  }

  // Sets DoorKing 1812 relay states (no session; Password capitalised; Settings is 10-char lowercase hex).
  setRelays1812(
    userId: Param,
    password: Param,
    phoneNumber: Param,
    masterCode: Param,
    settings: Param,
  ): Promise<string> {
    return this.call('SetRelays1812', {
      UserID: userId,
      Password: password,
      PhoneNumber: phoneNumber,
      MasterCode: masterCode,
      Settings: settings,
    });
  }

  /**
   * Asks the cloud to abandon a session still running (so a timed-out or failed transfer does not leave the account
   * locked in "Session already in progress"); EndSession is still called afterwards.
   *
   * @param sessionId - Active DKS Cloud session identifier.
   * @returns Promise resolving to `string`.
   */
  cancelSession(sessionId: Param): Promise<string> {
    return this.call('CancelSession', { SessionID: sessionId });
  }

  /**
   * End session.
   *
   * @param sessionId - Active DKS Cloud session identifier.
   * @returns Promise resolving to `string`.
   */
  endSession(sessionId: Param): Promise<string> {
    return this.call('EndSession', { SessionID: sessionId });
  }

  /**
   * Polls GetSessionStatus until it reports "Session Complete:" (as DoorKing32 does).
   *
   * @param sessionId - Active DKS Cloud session identifier.
   * @param [options] - Options object.
   * @param [options.intervalMs] - Interval ms.
   * @param [options.timeoutMs] - Timeout in milliseconds.
   * @param [options.onStatus] - Callback receiving progress lines.
   * @returns Promise resolving to `{ status: string; success: boolean }`.
   * @throws Error when validation or the underlying operation fails.
   */
  async waitForSession(
    sessionId: Param,
    {
      intervalMs = 5000,
      timeoutMs = 15 * 60000,
      onStatus,
      signal,
    }: {
      intervalMs?: number;
      timeoutMs?: number;
      onStatus?: (status: string) => void;
      signal?: AbortSignal;
    } = {},
  ): Promise<{ status: string; success: boolean }> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (signal?.aborted) {
        throw signal.reason instanceof Error ? signal.reason : new Error('Session wait cancelled');
      }
      const status = await this.getSessionStatus(sessionId, signal);
      if (onStatus) onStatus(status);
      if (status.includes('Session Complete: ')) {
        return { status, success: status.includes('Success') };
      }
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        throw new Error(`Session ${sessionId} timed out. Last status: ${status}`);
      }
      await sleepAbortableMs(Math.min(intervalMs, remainingMs), signal);
    }
  }
}
