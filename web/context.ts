/**
 * @module web/context
 *
 * Shared server state: settings, database, log, and gate access for a signed-in user.
 */
import diagnosticsChannel from 'node:diagnostics_channel';
import path from 'node:path';
import * as dk from '../index.ts';
import type { RecordChange } from '../src/audit.ts';
import type { SnapshotProgress, SnapshotResult } from '../src/cameras.ts';
import { createCloudSidecarClient, type CloudSidecarClient } from '../src/cloud-sidecar-client.ts';
import type {
  ApiKeyScope,
  CloudConflictItem,
  CloudRecoveryAction,
  GatePrefs,
  GateRole,
  JobErrorCode,
} from '../src/types.ts';
import { logger, logMessages } from '../src/logging.ts';
import { assert1812WritesEnabled, WRITES_1812_DISABLED_MESSAGE } from '../src/gate-pull.ts';
import { attachBoardNotices } from '../src/families/index.ts';
import { buildAlexaFriendlyName } from '../src/alexa-endpoints.ts';
import { computeLoginRevision } from './jobs/helpers.ts';

export type Body = Record<string, unknown>; // request JSON, checked by each handler
export type Reply = readonly [number, unknown];
const PHONE_QUEUE_HOLD: unique symbol = Symbol('PhoneQueueHold');
/** Unforgeable proof that the caller currently holds `serial(phone)` for `phone`. */
export interface PhoneQueueHold {
  readonly phone: string;
  readonly [PHONE_QUEUE_HOLD]: true;
}
/** Published with the phone when work has to wait behind earlier work in that phone's queue. */
const phoneQueueWait = diagnosticsChannel.channel('doorking:phone-queue-wait');

/**
 * Creates the per-phone queue: changes to a gate's working copy and prefs run one at a time, so each History entry
 * holds exactly its own change. The returned function runs `fn` after the phone's earlier queued work, even when that
 * work failed, and hands it the hold that already-serialized functions require.
 */
export function createPhoneQueue() {
  const gateQueues = new Map<string, Promise<unknown>>();
  return function serial<T>(phone: string, fn: (hold: PhoneQueueHold) => Promise<T>): Promise<T> {
    const prior = gateQueues.get(phone);
    if (prior) phoneQueueWait.publish(phone);
    const hold: PhoneQueueHold = { phone, [PHONE_QUEUE_HOLD]: true };
    const queued = (prior || Promise.resolve()).catch(() => {}).then(() => fn(hold));
    gateQueues.set(phone, queued);
    queued
      .catch(() => {})
      .finally(() => {
        if (gateQueues.get(phone) === queued) gateQueues.delete(phone);
      });
    return queued;
  };
}

/** Shared HTTP 409 message when Series 1812 flash writes are disabled (`dks.enable1812Writes = false`). */
export const WRITES_1812_DISABLED = WRITES_1812_DISABLED_MESSAGE;
export { assert1812WritesEnabled };
/**
 * tokenHash identifies the session row; gate: the phone number the web UI has open. apiKey: the request came with an
 * API key (then user is "api:<key name>" and there is no session row). strongAt: last passkey confirmation (ms) or null.
 */
export interface Session {
  tokenHash: string;
  user: string;
  gate: string | null;
  mustChangePassword: boolean;
  strongAt: number | null;
  signedInAt: number;
  passwordStepUpUntil?: number | null;
  authClass: dk.SessionAuthClass;
  apiKey?: {
    id: string;
    name: string;
    phone: string;
    role: GateRole;
    scopes: ApiKeyScope[] | null;
  };
  mcpGrant?: dk.McpGrant | null;
  oauthGrantId: string | null;
  oauthClientType: 'alexa' | 'mcp' | null;
  oauthOrigin: string | null;
  client?: dk.SessionClient;
}

export type AlexaActuationPath = 'resident' | 'staff';

export type AlexaDisabledReason =
  | 'passkey_required'
  | 'strong_auth_required'
  | 'live_relays_unavailable'
  | 'buzz_disabled'
  | 'physical_scope_required';

export interface AlexaRelayEligibility {
  relay: number;
  label: string;
  friendlyName: string;
  eligible: boolean;
  disabledReason: AlexaDisabledReason | null;
  disabledMessage: string | null;
}

export interface AlexaGateAuthorization {
  phone: string;
  siteName: string;
  role: GateRole;
  actuationPath: AlexaActuationPath;
  requiredScope: 'doorking:portal' | 'doorking:physical';
  directoryCode: string | null;
  caps: dk.GateCapabilities;
  portal: ReturnType<typeof dk.normalizeResidentPortalPrefs>;
  prefs: GatePrefs;
  eligibleRelays: number[];
  relays: AlexaRelayEligibility[];
  disabledReason: AlexaDisabledReason | null;
  disabledMessage: string | null;
}

export type AlexaRelayAuthResult =
  | {
      allowed: true;
      gate: dk.GateRecord;
      role: GateRole;
      actuationPath: AlexaActuationPath;
      directoryCode: string | null;
      portal: ReturnType<typeof dk.normalizeResidentPortalPrefs>;
      prefs: GatePrefs;
      caps: dk.GateCapabilities;
    }
  | {
      allowed: false;
      status: number;
      code:
        | 'ENDPOINT_NOT_FOUND'
        | 'RELAY_NOT_GRANTED'
        | 'STEP_UP_REQUIRED'
        | 'LIVE_RELAYS_UNAVAILABLE'
        | 'BUZZ_DISABLED';
      error: string;
    };
/**
 * A managed gate as seen by one user: role is theirs, actor their username (for History); user/password are the
 * gate's DKS login (what buildSessionRequest and the relay calls read).
 */
export type Gate = dk.GateRecord & {
  role: GateRole;
  actor: string;
  user: string;
  password: string;
  dir: string;
};
export type LocalSyncPhase = 'connecting' | 'reading' | 'writing' | 'verifying';
export type LocalSyncWhat = 'residents' | 'transactions' | 'send' | 'relays';
export interface LocalSyncLease {
  leaseId: string;
  what: LocalSyncWhat;
  actor: string;
  tokenHash: string;
  phase: LocalSyncPhase;
  createdAt: number;
  expiresAt: number;
  hardDeadline: number;
  completing?: boolean;
  preparedSend?: Awaited<ReturnType<typeof dk.prepareSend>> & {
    counts: number[];
    preparedAt: Date;
  };
  cutoff?: Date;
}
/** Outcome classification for a DK Cloud send job (`what: 'send'`). Absent for non-cloud sends or failures after portal writes began. */
export type SendResult =
  'sent' | 'earlierSendArrived' | 'earlierSendArrivedChangesLeft' | 'stoppedBeforeSend';

export interface JobState {
  id?: string;
  state: 'idle' | 'running' | 'done' | 'failed';
  what?: string;
  phoneNumber?: string;
  user?: string;
  account?: string; // account: the DKS login (lower case)
  startedAt?: Date;
  finishedAt?: Date;
  log: string[];
  error?: string;
  adminError?: string;
  errorCode?: JobErrorCode;
  recovery?: CloudRecoveryAction;
  accountFenceUntil?: string;
  conflicts?: CloudConflictItem[];
  adminConflicts?: CloudConflictItem[];
  adding?: boolean;
  sendResult?: SendResult;
  localSync?: boolean;
  lease?: LocalSyncLease;
}
/** adding: the first pull of a gate being added; it is saved as a managed gate only when that pull succeeds. */
export interface JobInfo {
  id?: string;
  scheduled?: boolean;
  details?: RecordChange[];
  adding?: boolean;
  residentSelfService?: boolean;
  initialSendResult?: SendResult;
  jobOrigin?: 'web' | 'api_key' | 'mcp' | 'schedule';
}
export interface PullSteps {
  prepare?: () => Promise<unknown>;
  afterPull?: (log: (line: string) => void) => Promise<void>;
}
export interface SnapRun {
  state: 'running' | 'done' | 'stopped' | 'failed';
  startedAt: Date;
  finishedAt?: Date;
  log: string[];
  minute?: string;
  progress?: SnapshotProgress;
  result?: SnapshotResult | null;
  error?: string;
  again?: boolean;
  stopping?: boolean;
  done: Promise<SnapRun>;
}
export interface AlexaTimingOptions {
  syncCutoffMs?: number;
  deferredWriteDeadlineMs?: number;
  syncWriteDeadlineMs?: number;
  syncReplyDeadlineMs?: number;
  eventRetryDelayMs?: number;
  eventTimeoutMs?: number;
}
/** What the server is built from (created by web/server.ts, the entry point). */
export interface Services {
  config: dk.ServerConfig;
  store: dk.Store;
  pgLocks?: dk.PgLockPool;
  cameras: ReturnType<typeof dk.createCameraRunner>;
  mailer: dk.Mailer | null;
  ssoFlowsOptions?: dk.SsoFlowsOptions;
  socialFlowsOptions?: dk.SocialFlowsOptions;
  domainResolver?: dk.DomainDnsResolver;
  gateEmailOptions?: dk.GateEmailOptions;
  /** Test seams for direct gate links (src/transports); none in production. */
  transportHooks?: dk.TransportHooks;
  /** Test seam overriding local-sync lease TTL in ms; omitted in production. */
  localSyncLeaseMs?: number;
  /** Test seam overriding outbound webhook fetch transport; omitted in production. */
  webhookFetch?: typeof fetch;
  /** Test seam overriding outbound Alexa Event Gateway fetch transport; omitted in production. */
  alexaEventFetch?: typeof fetch;
  /** Test seam overriding outbound DK Cloud sidecar fetch transport; omitted in production. */
  cloudSidecarFetch?: typeof fetch;
  /** Test seam overriding Alexa unlock and event deadlines/retry delays; omitted in production. */
  alexaTiming?: AlexaTimingOptions;
}
export interface PrefsChange {
  before: Record<string, unknown>;
  after: Record<string, unknown>;
}
export type SessionRequest = ReturnType<typeof dk.buildSessionRequest>;

export interface PortalStatus {
  available: boolean;
  busyReason?: string;
  percent: number | null;
  phase?: string | null;
}

export interface JobEventPayload {
  id?: string;
  state: JobState['state'];
  what?: string;
  phoneNumber?: string;
  user?: string;
  startedAt?: Date;
  finishedAt?: Date;
  log: string[];
  error?: string;
  errorCode?: JobErrorCode;
  recovery?: CloudRecoveryAction;
  accountFenceUntil?: string;
  conflicts?: CloudConflictItem[];
  adding?: boolean;
  sendResult?: SendResult;
  busyElsewhere?: boolean;
  localSync?: boolean;
  linkOffline?: true;
  percent?: number | null;
  phase?: string | null;
}

interface SnapshotRunEventPayload {
  state: SnapRun['state'];
  startedAt: Date;
  finishedAt?: Date;
  log: string[];
  minute?: string;
  progress?: SnapshotProgress;
  result?: SnapshotResult | null;
  error?: string;
  again?: boolean;
  stopping?: boolean;
}

export interface GateBindingEventPayload {
  connType: dk.ConnType;
  dkCloudEnabled: boolean;
  capabilities: dk.GateCapabilities;
}

export type GateSseEvent =
  | { type: 'gate'; gate: GateBindingEventPayload }
  | { type: 'job'; job: JobEventPayload; status: PortalStatus }
  | { type: 'snapshot'; run: SnapshotRunEventPayload }
  | { type: 'status'; status: PortalStatus }
  | { type: 'relay'; reason: string };

type GateEventListener = (ev: GateSseEvent) => void;

interface GateSubscriber {
  listener: GateEventListener;
  account?: string;
  accountUpdated?: boolean;
  user?: string;
  close?: () => void;
}

/** Lightweight per-server in-memory pub/sub for gate SSE streams (job, status, relay, snapshot). */
export function createGateEventBus() {
  const subscribers = new Map<string, Set<GateSubscriber>>();
  const entryByUnsub = new WeakMap<() => void, GateSubscriber>();
  const activeAuthChecks = new Set<Promise<unknown>>();

  function trackAuthCheck(work: Promise<unknown>): void {
    activeAuthChecks.add(work);
    void work.finally(() => {
      activeAuthChecks.delete(work);
    });
  }

  function authChecksIdle(): boolean {
    return activeAuthChecks.size === 0;
  }

  function subscribe(
    gatePhone: string,
    listener: GateEventListener,
    opts: { account?: string; user?: string; close?: () => void } = {},
  ): () => void {
    const phone = dk.phoneDigits(gatePhone);
    let set = subscribers.get(phone);
    if (!set) {
      set = new Set();
      subscribers.set(phone, set);
    }
    const entry: GateSubscriber = {
      listener,
      account: opts.account,
      user: opts.user ? dk.userKey(opts.user) : undefined,
      close: opts.close,
    };
    set.add(entry);
    const unsub = () => {
      entryByUnsub.delete(unsub);
      const current = subscribers.get(phone);
      if (!current) return;
      current.delete(entry);
      if (!current.size) subscribers.delete(phone);
    };
    entryByUnsub.set(unsub, entry);
    return unsub;
  }

  function setSubscriberAccount(unsub: () => void, account: string): void {
    const entry = entryByUnsub.get(unsub);
    if (entry && !entry.accountUpdated) entry.account = account;
  }

  function setGateAccount(gatePhone: string, account: string): void {
    const set = subscribers.get(dk.phoneDigits(gatePhone));
    if (!set) return;
    for (const entry of set) {
      entry.account = account;
      entry.accountUpdated = true;
    }
  }

  function emit(gatePhone: string, ev: GateSseEvent): void {
    const set = subscribers.get(dk.phoneDigits(gatePhone));
    if (!set) return;
    for (const entry of [...set]) {
      try {
        entry.listener(ev);
      } catch {
        /* broken client socket handled on close */
      }
    }
  }

  function emitForAccount(account: string, excludePhone: string, ev: GateSseEvent): void {
    if (!account) return;
    const skip = dk.phoneDigits(excludePhone);
    for (const [phone, set] of [...subscribers.entries()]) {
      if (phone === skip) continue;
      for (const entry of [...set]) {
        if (entry.account !== account) continue;
        try {
          entry.listener(ev);
        } catch {
          /* broken client socket handled on close */
        }
      }
    }
  }

  /** Closes all active SSE streams for `username` (optionally scoped to one `gatePhone`). */
  function closeForUser(username: string, gatePhone?: string): void {
    const target = dk.userKey(username);
    if (!target) return;
    const onlyPhone = gatePhone ? dk.phoneDigits(gatePhone) : '';
    const toClose: GateSubscriber[] = [];
    for (const [phone, set] of [...subscribers.entries()]) {
      if (onlyPhone && phone !== onlyPhone) continue;
      for (const entry of [...set]) {
        if (entry.user !== target) continue;
        set.delete(entry);
        toClose.push(entry);
      }
      if (!set.size) subscribers.delete(phone);
    }
    for (const entry of toClose) {
      try {
        entry.close?.();
      } catch {
        /* ignore socket close errors */
      }
    }
  }

  function closeAll(): void {
    const allSubs: GateSubscriber[] = [];
    for (const set of subscribers.values()) {
      for (const entry of set) allSubs.push(entry);
    }
    subscribers.clear();
    for (const entry of allSubs) {
      try {
        entry.close?.();
      } catch {
        /* ignore shutdown close errors */
      }
    }
  }

  return {
    subscribe,
    setSubscriberAccount,
    setGateAccount,
    emit,
    emitForAccount,
    closeForUser,
    closeAll,
    trackAuthCheck,
    authChecksIdle,
  };
}

/**
 * Create context.
 *
 * @param deps - Injected module dependencies.
 * @returns Operation result.
 */
export function createContext(deps: Services) {
  /**
   * A field of the body that is a JSON object (not an array), or null.
   *
   * @param body - Parsed JSON request body.
   * @param key - Lookup key, API key, or setting key.
   * @returns `Body | null` result.
   */
  const objectField = (body: Body, key: string): Body | null => {
    const v = body[key];
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Body) : null;
  };
  const HERE = import.meta.dirname;
  const config = deps.config;
  const HOST = config.server.host;
  const PORT = config.server.port;
  /**
   * Public name served by an HTTPS reverse proxy (Caddy) in front of this server, e.g. gate.example.com. Empty = local only.
   */
  const PUBLIC_HOST = config.server.publicHost;
  /** Configured primary public hostname as a single-element list (empty when running locally only). */
  const PUBLIC_HOSTS = PUBLIC_HOST ? [PUBLIC_HOST] : [];
  /** Canonical HTTPS origin for the hub host, or null when running locally without `publicHost`. */
  const HUB_ORIGIN = dk.hubOriginForConfig(config);
  const ROOT = config.paths.media; // one folder per gate: media/<phone digits>
  const store = deps.store;
  const pgLocks = deps.pgLocks;
  const IDLE_MS = config.security.sessionIdleMinutes * 60000;
  const MAX_AGE_MS = config.security.sessionMaxHours * 3600000;
  const STEP_UP_MS = config.security.stepUpMinutes * 60000;
  const MAX_BODY_BYTES = 10000;
  /**
   * Failed password sign-ins: after MAX_FAILED_SIGN_INS within SIGN_IN_WINDOW_MS (per user name, client address and
   * both; see signInKeys), sign-in is refused for the rest of the window, so a guessing script gets nowhere.
   */
  const MAX_FAILED_SIGN_INS = config.security.maxFailedSignIns;
  const SIGN_IN_WINDOW_MS = config.security.signInWindowMinutes * 60000;
  /** Gate-match defaults for the login form; the browser can override them in the Connect panel. */
  const defaults = config.gateDefaults;
  const client = () =>
    new dk.DksCloudClient({ url: config.dks.url, log: logMessages('dks', 'debug') });
  const cloudSidecar: CloudSidecarClient | null = config.cloudWeb.enabled
    ? createCloudSidecarClient({
        sidecarUrl: config.cloudWeb.sidecarUrl,
        sidecarToken: config.cloudWeb.sidecarToken,
        fetchImpl: deps.cloudSidecarFetch,
      })
    : null;
  /** The link to a gate: DKS Cloud, or a direct TCP / RS-232 Series-30 stream (src/transports), built by its family's adapter. */
  const transportHooks: dk.TransportHooks = deps.transportHooks ?? {};
  const localSyncLeaseMs = deps.localSyncLeaseMs;
  const transportFor = (gate: dk.TransportGate & { connType: dk.ConnType }): dk.GateTransport => {
    const adapter = dk.getFamilyAdapter(gate.systemFamily);
    return adapter.transports.createTransport(gate, {
      transports: config.transports,
      client,
      hooks: transportHooks,
      sendOldStamp: config.dks.sendOldStamp && capsOf(gate).supportsDownloadStamps,
      enable1812Writes: config.dks.enable1812Writes,
      readBaseFile: (phone, name) => dk.readBaseFile(store, phone, name),
      bridges: bridgeLinks,
      bridgeTiming: config.transports.bridge.timing,
      dkCloud: {
        config: config.cloudWeb,
        store,
        client: cloudSidecar,
        decodeWorking: (files, mode) => adapter.directory.decodeWorking(files, mode),
      },
    });
  };
  const cameras = deps.cameras;
  /**
   * Email (src/email.ts): off when config.json has no email.host. Emails go through the outbox; sendEmails() runs every
   * 30 s and right after an email is queued. APP is the address links point to.
   */
  const mailer = deps.mailer;
  const APP = config.email.appUrl;
  const NO_EMAIL =
    "Email isn't set up on this server (config.json → email). Ask the person who runs it.";
  /**
   * A .catch handler for background work: the failure goes to the log (console and file).
   *
   * @param area - `string` value.
   * @param what - Transfer kind (`residents`, `transactions`, `send`, or `snapshots`).
   * @returns Computed result.
   */
  const logged = (area: string, what: string) => (err: unknown) =>
    logger(area).error`${what}: ${(err as Error).message}`;
  const NO_GATE = 'Gate not found, or you have no access to it';
  const ADMIN_ONLY = 'Only a gate admin can do this. Your access to this gate is read only.';
  /**
   * The managed gate as `actor` sees it, with their role ('admin' for scheduled runs).
   *
   * @param rec - `dk.GateRecord` value.
   * @param role - Gate access role (`admin` or `readonly`).
   * @param actor - Username or API key identifier performing the action.
   * @returns `Gate` result.
   */
  function asGate(rec: dk.GateRecord, role: GateRole, actor: string): Gate {
    return {
      ...rec,
      role,
      actor,
      user: rec.dksUser,
      password: rec.dksPassword,
      dir: path.join(ROOT, rec.phoneNumber),
    };
  }
  /**
   * The gate named in the URL, if the signed-in user has access to it.
   *
   * @param session - Authenticated user or API-key session.
   * @param phone - Gate system phone number (digits or formatted).
   * @returns Promise resolving to `Gate`.
   * @throws HTTP 404 error on invalid input or conflict.
   */
  const SOCIAL_STAFF_FORBIDDEN =
    'Social sign-in is limited to Resident Portal access. Sign in with your password, passkey, or staff SSO to manage gates.';
  const SOCIAL_GATE_DISABLED = 'Social sign-in is not enabled for this gate.';
  /**
   * True when `username` has a `resident` role on `phone`, the gate exists, its Resident Portal is enabled,
   * and `allowSocialLogin` has not been opted out.
   */
  async function isSocialResidentGateEligible(username: string, phone: string): Promise<boolean> {
    const digits = dk.phoneDigits(phone);
    if (!digits) return false;
    const [rec, role] = await Promise.all([
      dk.getGate(store, digits),
      dk.accessOf(store, digits, username),
    ]);
    if (!rec || role !== 'resident') return false;
    const portal = dk.normalizeResidentPortalPrefs(
      (await prefsOf(rec.phoneNumber)).residentPortal,
      rec.systemFamily,
    );
    return portal.enabled && portal.allowSocialLogin !== false;
  }
  /** Returns all gates where `username` is eligible to sign in and operate via a `social_resident` session. */
  async function eligibleSocialResidentGates(username: string) {
    const gates = await dk.userGates(store, username);
    const eligible: typeof gates = [];
    for (const g of gates) {
      if (g.role !== 'resident') continue;
      const portal = dk.normalizeResidentPortalPrefs(
        (await prefsOf(g.phoneNumber)).residentPortal,
        g.systemFamily,
      );
      if (portal.enabled && portal.allowSocialLogin !== false) eligible.push(g);
    }
    return eligible;
  }
  async function gateFor(
    session: { user: string; authClass?: dk.SessionAuthClass },
    phone: string,
  ): Promise<Gate> {
    const [rec, role] = await Promise.all([
      dk.getGate(store, phone),
      dk.accessOf(store, phone, session.user),
    ]);
    if (!rec || !role) throw dk.httpError(NO_GATE, 404);
    if (session.authClass === 'social_resident') {
      if (role !== 'resident') throw dk.httpError(SOCIAL_STAFF_FORBIDDEN, 403);
      const portal = dk.normalizeResidentPortalPrefs(
        (await prefsOf(rec.phoneNumber)).residentPortal,
        rec.systemFamily,
      );
      if (!portal.enabled || portal.allowSocialLogin === false)
        throw dk.httpError(SOCIAL_GATE_DISABLED, 403);
    }
    return asGate(rec, role, session.user);
  }
  const prefsOf = (phone: string, db: dk.Store = store): Promise<GatePrefs> =>
    dk.getPrefs(db, phone);
  const capsOf = (gate: {
    connType: dk.ConnType;
    systemFamily: dk.SystemFamily;
    boardModel?: dk.BoardModel | null;
    boardRevision?: dk.BoardRevision | null;
    memPlus?: dk.MemPlus | null;
    dkCloudEnabled?: boolean;
  }): dk.GateCapabilities =>
    dk.capabilitiesFor(
      {
        connType: gate.connType,
        systemFamily: gate.systemFamily,
        boardModel: gate.boardModel,
        boardRevision: gate.boardRevision,
        memPlus: gate.memPlus,
        dkCloudEnabled: gate.dkCloudEnabled,
      },
      { enable1812Writes: config.dks.enable1812Writes },
    );
  /** The capabilities of the gate's family and connection type alone, before its board profile takes anything away. */
  const baseCapsOf = (gate: {
    connType: dk.ConnType;
    systemFamily: dk.SystemFamily;
  }): dk.GateCapabilities => capsOf({ connType: gate.connType, systemFamily: gate.systemFamily });
  /**
   * The "Area codes" setting of a gate that has none stored: the server default when the gate's family can hold it,
   * otherwise the family's first mode (255 on a family without area codes). The board profile does not change it.
   */
  const areaCodesFallback = (gate: { systemFamily: dk.SystemFamily }): string => {
    const modes = dk.familyAreaCodeModes(gate.systemFamily);
    return modes.includes(dk.areaCodeLimit(defaults.areaCodes))
      ? defaults.areaCodes
      : `${modes[0] ?? 255} Area Codes`;
  };
  /** Returns effective relay display labels for a gate (board names for 1812; prefs.relayLabels for Series-30). */
  async function effectiveRelayLabels(
    gateOrPhone: string | { phoneNumber: string; systemFamily: dk.SystemFamily },
    {
      systemFamily,
      prefs,
      db = store,
    }: { systemFamily?: dk.SystemFamily; prefs?: GatePrefs; db?: dk.Store } = {},
  ): Promise<Partial<Record<string, string>>> {
    const phone = typeof gateOrPhone === 'string' ? gateOrPhone : gateOrPhone.phoneNumber;
    const resolvedFamily =
      typeof gateOrPhone === 'string'
        ? (systemFamily ?? (await dk.getGateFamily(db, phone)))
        : gateOrPhone.systemFamily;
    const adapter = dk.getFamilyAdapter(resolvedFamily);
    const resolvedPrefs = prefs ?? (await prefsOf(phone, db));
    if (!adapter.relays.labelsNeedWorkingFiles) {
      return adapter.relays.relayLabels(null, resolvedPrefs);
    }
    let working: dk.BoardFiles | null = null;
    try {
      const cache = await dk.readCacheFiles(db, phone);
      working = dk.extractFiles(adapter, cache, 'data');
    } catch (err) {
      const status = (err as { status?: unknown } | null)?.status;
      const code = (err as { code?: unknown } | null)?.code;
      if (status !== 404 && code !== 'ENOENT') throw err;
    }
    return adapter.relays.relayLabels(working, resolvedPrefs);
  }
  /**
   * The refusal of a change to a connection type without live relay control while any relay hold is recorded for the
   * gate: the server could not release that relay after the change. A change that keeps the type is never refused.
   * Reads the hold rows only; takes no lock and contacts no board.
   *
   * @param gate - The stored gate record.
   * @param next - The checked connection type the request would save.
   * @returns The 409 text, or null when the change may go ahead.
   */
  async function connTypeChangeRefusal(
    gate: { phoneNumber: string; connType: dk.ConnType; systemFamily: dk.SystemFamily },
    next: dk.ConnType,
    db: dk.Store = store,
  ): Promise<string | null> {
    if (
      next === gate.connType ||
      baseCapsOf({ connType: next, systemFamily: gate.systemFamily }).liveRelays
    )
      return null;
    const holds = await dk.listRelayHolds(db, gate.phoneNumber);
    if (!holds.length) return null;
    const labels = await effectiveRelayLabels(gate, { db });
    return (
      `${dk.CONN_TYPE_META[next].label} has no live relay control for this gate, so the app could not release a relay after the change. ` +
      dk.relayHoldRefusal(holds, labels)
    );
  }
  /** The relays the gate offers to open: its family's list for the stored image and prefs, under its board profile. */
  async function openableRelaysFor(
    gate: Parameters<typeof capsOf>[0] & { phoneNumber: string },
    prefs: GatePrefs,
    db: dk.Store = store,
  ): Promise<number[]> {
    const adapter = dk.getFamilyAdapter(gate.systemFamily);
    const baseFile = adapter.relays.openableNeedsBaseFile;
    const baseBuf = baseFile
      ? await dk.readBaseFile(db, gate.phoneNumber, baseFile, adapter)
      : null;
    const base: dk.BoardFiles | null = baseFile && baseBuf ? { [baseFile]: baseBuf } : null;
    return adapter.relays.openableRelays(base, prefs, capsOf(gate));
  }
  /** The firmware range a family's board reports in the direct-link handshake (null for Series 1812). */
  function firmwareRangeOf(systemFamily: dk.SystemFamily): [number, number] | null {
    const range = dk.getFamilyAdapter(systemFamily).firmwareRange;
    return range ? [range[0], range[1]] : null;
  }
  /** The admin-only connection details of a gate (GET/PUT /login, POST /login/local-serial, POST /bridges assign). */
  async function loginInfo(
    gate: Pick<
      dk.GateRecord,
      | 'phoneNumber'
      | 'masterCode'
      | 'dksUser'
      | 'dksPassword'
      | 'connType'
      | 'systemFamily'
      | 'boardInfo'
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
  ): Promise<dk.GateLoginInfo> {
    const systemFamily = gate.systemFamily;
    const familyAdapter = dk.getFamilyAdapter(systemFamily);
    const baseNames =
      familyAdapter.layout === 'series30-triad'
        ? await dk.readBaseFile(store, gate.phoneNumber, 'names.bin', familyAdapter)
        : null;
    const bridgeRow =
      gate.connType === 'serial_bridge' && gate.bridgeDevice
        ? await dk.getBridgeDevice(store, gate.bridgeDevice)
        : null;
    return {
      dksUser: gate.dksUser,
      dksPasswordSet: Boolean(gate.dksPassword),
      connType: gate.connType,
      systemFamily,
      boardInfo: attachBoardNotices(gate.boardInfo ?? null, systemFamily),
      capabilities: capsOf({
        connType: gate.connType,
        systemFamily,
        boardModel: gate.boardModel,
        boardRevision: gate.boardRevision,
        memPlus: gate.memPlus,
        dkCloudEnabled: gate.dkCloudEnabled,
      }),
      boardModel: gate.boardModel,
      boardRevision: gate.boardRevision,
      memPlus: gate.memPlus,
      profileCheck: dk.profileCheck(gate, baseNames),
      relayHolds: await dk.listRelayHolds(store, gate.phoneNumber),
      firmwareRange: firmwareRangeOf(systemFamily),
      dkCloudEnabled: gate.dkCloudEnabled,
      dkCloudEntrySystemId: gate.dkCloudEntrySystemId ?? null,
      revision: computeLoginRevision(store.key, gate),
      ...(gate.dksPhone && { dksPhone: gate.dksPhone }),
      ...(gate.connType === 'network_tcp' && {
        netHost: gate.netHost,
        netPort: gate.netPort ?? dk.defaultNetPortFor(systemFamily),
      }),
      ...(gate.connType === 'rs232' && {
        serialDevice: gate.serialDevice,
        serialBaud: gate.serialBaud ?? dk.DEFAULT_SERIAL_BAUD,
      }),
      ...(gate.connType === 'local_serial' && {
        serialBaud: gate.serialBaud ?? dk.DEFAULT_SERIAL_BAUD,
      }),
      ...(bridgeRow && {
        bridge: dk.toBridgeDeviceInfo(bridgeRow, bridgeLinks.statusOf(bridgeRow.id)),
      }),
    };
  }
  /** Returns the relay numbers `username` (with gate `role`) is allowed to buzz open on `gate`. */
  async function permittedRelaysForUser(
    gate: Parameters<typeof capsOf>[0] & { phoneNumber: string },
    role: GateRole,
    username: string,
    {
      prefs,
      requireBuzzEnabled = true,
      owned,
    }: { prefs?: GatePrefs; requireBuzzEnabled?: boolean; owned?: string[] } = {},
  ): Promise<number[]> {
    const phone = gate.phoneNumber;
    const resolved = prefs ?? (await prefsOf(phone));
    const portal =
      role === 'admin'
        ? null
        : dk.normalizeResidentPortalPrefs(resolved.residentPortal, gate.systemFamily);
    if (portal) {
      if (!portal.enabled) return [];
      if (requireBuzzEnabled && !portal.buzzEnabled) return [];
      const units = owned ?? (await dk.ownedPortalUnits(store, phone, username));
      if (!units.length) return [];
    }
    const openable = await openableRelaysFor(gate, resolved);
    if (!portal) return openable;
    const openableSet = new Set(openable);
    return portal.buzzRelays.filter((r) => openableSet.has(r));
  }
  /**
   * Evaluates §1 Invariant 3 Alexa Smart Home eligibility for one gate and user.
   * Shared by consent preview, discovery, state, unlock, and Event Gateway fan-out.
   */
  async function alexaGateAuthorizationForUser(
    gate: Parameters<typeof capsOf>[0] & { phoneNumber: string },
    role: GateRole,
    username: string,
    {
      authClass,
      scopes,
      includeDisabled = false,
      prefs,
      strongAuth = false,
    }: {
      authClass: dk.SessionAuthClass;
      scopes: readonly string[];
      includeDisabled?: boolean;
      prefs?: GatePrefs;
      strongAuth?: boolean;
    },
  ): Promise<AlexaGateAuthorization | null> {
    if (role === 'readonly') return null;
    if (authClass === 'social_resident' && role !== 'resident') return null;

    const resolvedPrefs = prefs ?? (await prefsOf(gate.phoneNumber));
    const portal = dk.normalizeResidentPortalPrefs(resolvedPrefs.residentPortal, gate.systemFamily);
    const caps = capsOf(gate);
    const siteName = (resolvedPrefs.gateConfig || {}).siteName || '';
    const isStaff = role === 'admin' || role === 'editor';
    const actuationPath: AlexaActuationPath = isStaff ? 'staff' : 'resident';
    const requiredScope: 'doorking:portal' | 'doorking:physical' = isStaff
      ? 'doorking:physical'
      : 'doorking:portal';

    if (!isStaff) {
      if (!portal.enabled) return null;
      if (authClass === 'social_resident' && portal.allowSocialLogin === false) return null;
    }

    const realUnit = isStaff
      ? null
      : await dk.resolveRealOwnedPortalUnit(store, gate.phoneNumber, username);
    if (!isStaff && !realUnit) return null;
    const owned = realUnit ? [dk.noteKey(realUnit.directoryCode)] : [];

    let disabledReason: AlexaDisabledReason | null = null;
    let disabledMessage: string | null = null;
    let eligibleRelays: number[] = [];

    if (!caps.liveRelays) {
      disabledReason = 'live_relays_unavailable';
      disabledMessage =
        caps.liveRelaysMessage || 'Live relay control is not available for this gate.';
    } else if (portal.requirePasskeyForBuzz) {
      disabledReason = 'passkey_required';
      disabledMessage = 'Passkey confirmation is required to open this gate.';
    } else if (isStaff) {
      // Staff NEVER fall back to the resident buzz path (eliminates synthetic ADMIN unit bypasses).
      if (resolvedPrefs.requireStrongAdmin === true && !strongAuth) {
        disabledReason = 'strong_auth_required';
        disabledMessage =
          'Strong authentication (passkey or MFA SSO) is required for staff access to this gate.';
      } else if (!scopes.includes('doorking:physical')) {
        disabledReason = 'physical_scope_required';
        disabledMessage =
          'Physical control permission (and step-up confirmation) is required for staff gate access.';
      } else {
        eligibleRelays = await openableRelaysFor(gate, resolvedPrefs);
      }
    } else {
      if (!portal.buzzEnabled) {
        disabledReason = 'buzz_disabled';
        disabledMessage = 'Remote gate opening is not enabled for this community.';
      } else if (scopes.includes('doorking:portal')) {
        eligibleRelays = await permittedRelaysForUser(gate, 'resident', username, {
          prefs: resolvedPrefs,
          requireBuzzEnabled: true,
          owned,
        });
      }
    }

    if (!eligibleRelays.length && !includeDisabled) return null;

    let previewRelayIds: number[] = eligibleRelays;
    if (includeDisabled && !previewRelayIds.length) {
      if (isStaff) {
        previewRelayIds = caps.liveRelays ? await openableRelaysFor(gate, resolvedPrefs) : [0];
      } else {
        const candidate = caps.liveRelays
          ? await permittedRelaysForUser(gate, 'resident', username, {
              prefs: resolvedPrefs,
              requireBuzzEnabled: false,
              owned,
            })
          : portal.buzzRelays;
        previewRelayIds = candidate.length ? candidate : [0];
      }
    }

    const labels = await effectiveRelayLabels(
      { phoneNumber: gate.phoneNumber, systemFamily: gate.systemFamily },
      { systemFamily: gate.systemFamily, prefs: resolvedPrefs },
    );
    const eligibleSet = new Set(eligibleRelays);
    const relayCount = previewRelayIds.length;
    const relays: AlexaRelayEligibility[] = previewRelayIds.map((relay) => {
      const rawLabel = labels[String(relay)] ?? '';
      const friendlyName = buildAlexaFriendlyName(siteName, rawLabel, relay, relayCount);
      const eligible = eligibleSet.has(relay);
      return {
        relay,
        label: rawLabel || `Relay ${relay}`,
        friendlyName,
        eligible,
        disabledReason: eligible ? null : disabledReason,
        disabledMessage: eligible ? null : disabledMessage,
      };
    });

    return {
      phone: gate.phoneNumber,
      siteName,
      role,
      actuationPath,
      requiredScope,
      directoryCode: realUnit ? realUnit.directoryCode : null,
      caps,
      portal,
      prefs: resolvedPrefs,
      eligibleRelays,
      relays,
      disabledReason: eligibleRelays.length ? null : disabledReason,
      disabledMessage: eligibleRelays.length ? null : disabledMessage,
    };
  }
  /** Lists all gates evaluated under §1 Invariant 3 for Alexa consent, discovery, or event fan-out. */
  async function alexaEligibleGatesForUser(
    username: string,
    opts: {
      authClass: dk.SessionAuthClass;
      scopes: readonly string[];
      includeDisabled?: boolean;
      strongAuth?: boolean;
    },
  ): Promise<AlexaGateAuthorization[]> {
    const gates = await dk.userGates(store, username);
    const results: AlexaGateAuthorization[] = [];
    for (const g of gates) {
      const entry = await alexaGateAuthorizationForUser(g, g.role, username, opts);
      if (entry) results.push(entry);
    }
    return results;
  }
  /** Authorizes a single `(phone, relay)` Alexa actuation or state check against §1 Invariant 3 and consented relays. */
  async function alexaAuthorizeRelay(
    username: string,
    phone: string,
    relay: number,
    opts: {
      authClass: dk.SessionAuthClass;
      scopes: readonly string[];
      consentedRelays: Readonly<Record<string, readonly number[]>>;
      strongAuth?: boolean;
    },
  ): Promise<AlexaRelayAuthResult> {
    const digits = dk.phoneDigits(phone);
    if (!digits) {
      return {
        allowed: false,
        status: 404,
        code: 'ENDPOINT_NOT_FOUND',
        error: 'Endpoint not found.',
      };
    }
    const [rec, role] = await Promise.all([
      dk.getGate(store, digits),
      dk.accessOf(store, digits, username),
    ]);
    if (!rec || !role) {
      return {
        allowed: false,
        status: 404,
        code: 'ENDPOINT_NOT_FOUND',
        error: 'Endpoint not found.',
      };
    }
    const auth = await alexaGateAuthorizationForUser(rec, role, username, {
      authClass: opts.authClass,
      scopes: opts.scopes,
      includeDisabled: true,
      strongAuth: opts.strongAuth,
    });
    if (!auth) {
      return {
        allowed: false,
        status: 403,
        code: 'RELAY_NOT_GRANTED',
        error: 'You are not authorized to open this gate via Alexa.',
      };
    }
    const granted = opts.consentedRelays[rec.phoneNumber] ?? [];
    if (!granted.includes(relay)) {
      return {
        allowed: false,
        status: 403,
        code: 'RELAY_NOT_GRANTED',
        error: 'This entrance was not granted to Alexa.',
      };
    }
    if (auth.disabledReason === 'live_relays_unavailable') {
      return {
        allowed: false,
        status: 409,
        code: 'LIVE_RELAYS_UNAVAILABLE',
        error: auth.disabledMessage || 'Live relay control is not available for this gate.',
      };
    }
    if (
      auth.disabledReason === 'passkey_required' ||
      auth.disabledReason === 'strong_auth_required'
    ) {
      return {
        allowed: false,
        status: 403,
        code: 'STEP_UP_REQUIRED',
        error: auth.disabledMessage || 'Passkey confirmation is required to open this gate.',
      };
    }
    if (auth.disabledReason === 'buzz_disabled') {
      return {
        allowed: false,
        status: 403,
        code: 'BUZZ_DISABLED',
        error: auth.disabledMessage || 'Remote gate opening is not enabled for this community.',
      };
    }
    if (!auth.eligibleRelays.includes(relay)) {
      return {
        allowed: false,
        status: 403,
        code: 'RELAY_NOT_GRANTED',
        error: 'This entrance is not eligible for Alexa access.',
      };
    }
    return {
      allowed: true,
      gate: rec,
      role,
      actuationPath: auth.actuationPath,
      directoryCode: auth.directoryCode,
      portal: auth.portal,
      prefs: auth.prefs,
      caps: auth.caps,
    };
  }
  const siteNameOf = async (phone: string): Promise<string> =>
    ((await prefsOf(phone)).gateConfig || {}).siteName || '';
  const gateInfo = async (
    gate: {
      phoneNumber: string;
      role: GateRole;
      addedAt: string;
      connType: dk.ConnType;
      systemFamily: dk.SystemFamily;
      boardInfo?: dk.BoardInfo | null;
      boardModel: dk.BoardModel | null;
      boardRevision: dk.BoardRevision | null;
      memPlus: dk.MemPlus | null;
      dkCloudEnabled?: boolean;
    },
    logo?: dk.GateLogoMeta | null,
    customDomain?: string | null,
  ) => {
    const systemFamily = gate.systemFamily;
    const adapter = dk.getFamilyAdapter(systemFamily);
    const baseFile = adapter.relays.openableNeedsBaseFile;
    const [prefs, resolvedLogo, resolvedDomain, baseBuf] = await Promise.all([
      prefsOf(gate.phoneNumber),
      logo === undefined ? dk.getGateLogoMeta(store, gate.phoneNumber) : Promise.resolve(logo),
      customDomain === undefined
        ? dk
            .getVerifiedDomainsMap(store, [gate.phoneNumber])
            .then((m) => m.get(dk.phoneDigits(gate.phoneNumber)) ?? null)
        : Promise.resolve(customDomain),
      baseFile
        ? dk.readBaseFile(store, gate.phoneNumber, baseFile, adapter)
        : Promise.resolve(null),
    ]);
    const siteName = (prefs.gateConfig || {}).siteName || '';
    const binding = gateBindingPayload(gate);
    const base: dk.BoardFiles | null = baseFile && baseBuf ? { [baseFile]: baseBuf } : null;
    const openableRelays = adapter.relays.openableRelays(base, prefs, binding.capabilities);
    return {
      phoneNumber: gate.phoneNumber,
      siteName,
      addedAt: gate.addedAt,
      role: gate.role,
      logoUrl: resolvedLogo?.logoUrl ?? null,
      logoDarkUrl: resolvedLogo?.logoDarkUrl ?? null,
      bannerUrl: resolvedLogo?.bannerUrl ?? null,
      bannerDarkUrl: resolvedLogo?.bannerDarkUrl ?? null,
      logoMode: resolvedLogo?.logoMode ?? 'with_name',
      logoSlug: resolvedLogo?.slug ?? null,
      customDomain: resolvedDomain,
      connType: binding.connType,
      systemFamily,
      boardInfo: attachBoardNotices(gate.boardInfo ?? null, systemFamily),
      capabilities: binding.capabilities,
      openableRelays,
      boardModel: gate.boardModel,
      boardRevision: gate.boardRevision,
      memPlus: gate.memPlus,
      dkCloudEnabled: binding.dkCloudEnabled,
    };
  };
  const serial = createPhoneQueue();
  const gateEvents = createGateEventBus();
  function gateBindingPayload(
    rec: Pick<
      dk.GateRecord,
      'connType' | 'systemFamily' | 'boardModel' | 'boardRevision' | 'memPlus'
    > & { dkCloudEnabled?: boolean },
  ): GateBindingEventPayload {
    const connType = rec.connType || 'dks_cellular';
    const systemFamily = rec.systemFamily || 'series30';
    return {
      connType,
      dkCloudEnabled: rec.dkCloudEnabled === true,
      capabilities: capsOf({
        connType,
        systemFamily,
        boardModel: rec.boardModel,
        boardRevision: rec.boardRevision,
        memPlus: rec.memPlus,
        dkCloudEnabled: rec.dkCloudEnabled,
      }),
    };
  }
  async function emitGateChanged(phone: string, known?: dk.GateRecord): Promise<void> {
    const rec = known ?? (await dk.getGate(store, phone));
    if (!rec) return;
    gateEvents.setGateAccount(rec.phoneNumber, dk.lockKeyOf(rec));
    gateEvents.emit(rec.phoneNumber, { type: 'gate', gate: gateBindingPayload(rec) });
  }
  const bridgeLinks = dk.createBridgeLinks();
  const { GATE_CONFIG_KEYS } = dk;
  const AREA_CODE_SETTINGS = ['10 Area Codes', '255 Area Codes'];
  const ssoFlowsOptions = deps.ssoFlowsOptions;
  const socialFlowsOptions = deps.socialFlowsOptions;
  const domainResolver = deps.domainResolver;
  const gateEmailOptions = deps.gateEmailOptions;
  const webhookFetch = deps.webhookFetch;
  const alexaEventFetch = deps.alexaEventFetch;
  const alexaTiming = deps.alexaTiming;
  return {
    objectField,
    HERE,
    config,
    HOST,
    PORT,
    PUBLIC_HOST,
    PUBLIC_HOSTS,
    HUB_ORIGIN,
    ROOT,
    store,
    pgLocks,
    IDLE_MS,
    MAX_AGE_MS,
    STEP_UP_MS,
    MAX_BODY_BYTES,
    MAX_FAILED_SIGN_INS,
    SIGN_IN_WINDOW_MS,
    defaults,
    client,
    cloudSidecar,
    transportFor,
    transportHooks,
    localSyncLeaseMs,
    webhookFetch,
    alexaEventFetch,
    alexaTiming,
    cameras,
    mailer,
    ssoFlowsOptions,
    socialFlowsOptions,
    domainResolver,
    gateEmailOptions,
    APP,
    NO_EMAIL,
    logged,
    NO_GATE,
    ADMIN_ONLY,
    SOCIAL_STAFF_FORBIDDEN,
    SOCIAL_GATE_DISABLED,
    asGate,
    gateFor,
    isSocialResidentGateEligible,
    eligibleSocialResidentGates,
    prefsOf,
    capsOf,
    baseCapsOf,
    areaCodesFallback,
    connTypeChangeRefusal,
    effectiveRelayLabels,
    openableRelaysFor,
    permittedRelaysForUser,
    alexaGateAuthorizationForUser,
    alexaEligibleGatesForUser,
    alexaAuthorizeRelay,
    isAlexaEnabled: () => dk.isAlexaEnabled(config),
    isAlexaEventsConfigured: () => dk.isAlexaEventsConfigured(config),
    siteNameOf,
    gateInfo,
    firmwareRangeOf,
    loginInfo,
    emitGateChanged,
    gateBindingPayload,
    serial,
    gateEvents,
    bridgeLinks,
    GATE_CONFIG_KEYS,
    AREA_CODE_SETTINGS,
  };
}

export type ContextModule = ReturnType<typeof createContext>;
