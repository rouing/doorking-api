/**
 * @module src/portal
 *
 * Resident Self-Service Portal & "Buzz Me In" backend logic:
 * - Per-unit email + portal toggle lifecycle (`syncResidentPortal`) with existing-user binding and zero-residue
 *   turnover wipe (clearing sessions, passkeys, push subscriptions, email tokens, and password when no access remains)
 * - Synthetic "Portal Open" events (`portal_events`) merged on read without altering hardware `tx_history`
 * - Daily-capped entry-code rerolls (`resident_code_rerolls`) + next scheduled send ETA
 * - Resident self-service change requests (`resident_requests`) and suspicious-activity reports (`suspicious_reports`)
 * - Admin login audit log (`login_audit`)
 */
import { all, one, phoneDigits, run, transaction, type Store } from './db.ts';
import { httpError } from './errors.ts';
import { bodyText } from './text.ts';
import { getFamilyAdapter } from './families/index.ts';
import { getGate } from './gate-list.ts';
import { getResidentCredentials, type ResidentCredentials } from './gate-state.ts';
import { capabilitiesFor, maxRelaysForFamily } from './gate-pull.ts';
import { minuteKey } from './camera-log.ts';
import { noteKey } from './notes.ts';
import { listSchedules } from './schedules.ts';
import {
  createShareInvite,
  revokePendingPortalInvites,
  type GateShareInvite,
  type InviteActor,
} from './share-invites.ts';
import { DEFAULT_RESIDENT_PORTAL_PREFS, pad2 } from './shared.ts';
import {
  checkEmail,
  createUser,
  deleteUserCompletely,
  findUserByEmail,
  uniqueUsernameForEmail,
  userKey,
} from './users.ts';
import type {
  LoginAuditEntry,
  PortalEvent,
  ResidentPortalPrefs,
  ResidentRequest,
  ResidentRow,
  SuspiciousReport,
  SystemFamily,
  TransactionRow,
} from './types.ts';

interface ResidentPortalRecord {
  phone: string;
  code: string;
  email: string;
  enabled: boolean;
  username: string | null;
  invited: boolean;
  updatedBy: string;
  updatedAt: string;
}

export interface SyncResidentPortalParams {
  phone: string;
  code: string;
  email?: unknown;
  enabled?: boolean;
  actor: InviteActor;
  actorIsServerAdmin?: boolean;
  remove?: boolean;
}

export interface SyncResidentPortalResult {
  record: ResidentPortalRecord | null;
  action: 'none' | 'saved' | 'invited' | 'pending' | 'revoked' | 'replaced';
  inviteUsername?: string;
  shareInvite?: GateShareInvite;
  wipedPrevious: boolean;
}

interface RecordPortalEventParams {
  phone: string;
  directoryCode: string;
  username: string;
  relay: number;
  eventType?: string;
  result: string;
  error?: string;
  ts?: Date;
}

interface CreateResidentRequestParams {
  phone: string;
  directoryCode: string;
  username: string;
  kind: unknown;
  payload?: unknown;
  note?: unknown;
}

interface ReportSuspiciousParams {
  phone: string;
  directoryCode: string;
  username: string;
  txSource: 'gate' | 'portal';
  txKey: string;
  txTs: string;
  txSummary: string;
  note?: string;
}

export interface RecordLoginAuditParams {
  username?: string | null;
  identifier: string;
  role?: string | null;
  method: string;
  outcome: string;
  reason?: string | null;
  ip: string;
  userAgent?: string;
  gatePhone?: string | null;
}

interface PortalRow {
  phone: string;
  code: string;
  email: string;
  enabled: boolean;
  username: string | null;
  invited: boolean;
  updated_by: string;
  updated_at: string;
}

interface PortalEventRow {
  id: number;
  phone: string;
  directory_code: string;
  username: string;
  relay: number;
  event_type: string;
  access: string;
  ts: string;
  result: string;
  error: string | null;
}

interface ResidentRequestRow {
  id: number;
  phone: string;
  directory_code: string;
  username: string;
  kind: ResidentRequest['kind'];
  payload: Record<string, unknown>;
  note: string;
  status: ResidentRequest['status'];
  created_at: string;
  reviewed_by: string | null;
  reviewed_at: string | null;
  review_note: string | null;
}

interface SuspiciousReportRow {
  id: number;
  phone: string;
  directory_code: string;
  username: string;
  tx_source: 'gate' | 'portal';
  tx_key: string;
  tx_ts: string;
  tx_summary: string;
  note: string;
  status: 'open' | 'resolved';
  created_at: string;
  reviewed_by: string | null;
  reviewed_at: string | null;
  review_note: string | null;
}

interface LoginAuditRow {
  id: number;
  username: string | null;
  identifier: string;
  role: string | null;
  method: string;
  outcome: string;
  reason: string | null;
  ip: string;
  user_agent: string;
  gate_phone?: string | null;
  created_at: string;
}

const fromPortalRow = (row: PortalRow): ResidentPortalRecord => ({
  phone: row.phone,
  code: row.code,
  email: row.email || '',
  enabled: row.enabled,
  username: row.username,
  invited: Boolean(row.invited),
  updatedBy: row.updated_by || '',
  updatedAt: row.updated_at,
});

const fromPortalEventRow = (row: PortalEventRow): PortalEvent => ({
  id: Number(row.id),
  phone: row.phone,
  directoryCode: row.directory_code,
  username: row.username,
  relay: row.relay,
  eventType: row.event_type,
  access: row.access,
  ts: row.ts,
  result: row.result,
  error: row.error,
});

const fromRequestRow = (row: ResidentRequestRow): ResidentRequest => ({
  id: Number(row.id),
  phone: row.phone,
  directoryCode: row.directory_code,
  username: row.username,
  kind: row.kind,
  payload: row.payload || {},
  note: row.note || '',
  status: row.status,
  createdAt: row.created_at,
  reviewedBy: row.reviewed_by,
  reviewedAt: row.reviewed_at,
  reviewNote: row.review_note,
});

const fromReportRow = (row: SuspiciousReportRow): SuspiciousReport => ({
  id: Number(row.id),
  phone: row.phone,
  directoryCode: row.directory_code,
  username: row.username,
  txSource: row.tx_source,
  txKey: row.tx_key,
  txTs: row.tx_ts,
  txSummary: row.tx_summary,
  note: row.note || '',
  status: row.status,
  createdAt: row.created_at,
  reviewedBy: row.reviewed_by,
  reviewedAt: row.reviewed_at,
  reviewNote: row.review_note,
});

const fromLoginAuditRow = (row: LoginAuditRow): LoginAuditEntry => ({
  id: Number(row.id),
  username: row.username,
  identifier: row.identifier,
  role: row.role,
  method: row.method,
  outcome: row.outcome,
  reason: row.reason,
  ip: row.ip,
  userAgent: row.user_agent || '',
  gatePhone: row.gate_phone ?? null,
  createdAt: row.created_at,
});

/**
 * Normalizes gate `residentPortal` preferences with safe family-aware bounds. An explicit `buzzRelays` list is
 * range-checked (`0..maxRelay`), deduplicated, and sorted without stripping relays absent from `openable`
 * (use-time filtering still governs which relays can be pulsed).
 *
 * @param raw - The stored or submitted preferences.
 * @param [systemFamily] - The gate's family (bounds the relay numbers).
 * @param [openable] - The gate's openable relays: when `buzzRelays` is omitted, defaults to the first openable relay.
 * @returns The normalized preferences.
 */
export function normalizeResidentPortalPrefs(
  raw: unknown,
  systemFamily: SystemFamily,
  openable?: readonly number[],
): ResidentPortalPrefs {
  const input = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const maxRelay = maxRelaysForFamily(systemFamily) - 1;
  const relays = Array.isArray(input.buzzRelays)
    ? [
        ...new Set(
          input.buzzRelays
            .map(Number)
            .filter((n) => Number.isInteger(n) && n >= 0 && n <= maxRelay),
        ),
      ].sort((a, b) => a - b)
    : openable
      ? openable.slice(0, 1)
      : DEFAULT_RESIDENT_PORTAL_PREFS.buzzRelays;
  const pulse = Number(input.pulseSeconds);
  const rerolls = Number(input.maxRerollsPerDay);
  return {
    enabled: input.enabled === true,
    buzzEnabled: input.buzzEnabled === true,
    buzzRelays: relays,
    pulseSeconds: Number.isFinite(pulse)
      ? Math.min(15, Math.max(2, Math.round(pulse)))
      : DEFAULT_RESIDENT_PORTAL_PREFS.pulseSeconds,
    maxRerollsPerDay: Number.isFinite(rerolls)
      ? Math.min(10, Math.max(0, Math.round(rerolls)))
      : DEFAULT_RESIDENT_PORTAL_PREFS.maxRerollsPerDay,
    autoSendReroll: input.autoSendReroll === true,
    autoSendVisibility: input.autoSendVisibility === true,
    showSnapshots: input.showSnapshots === true,
    allowRequests: input.allowRequests !== false,
    requirePasskeyForBuzz: input.requirePasskeyForBuzz === true,
    allowSocialLogin: input.allowSocialLogin !== false,
  };
}

/** Loads all resident portal bindings for `phone`, keyed by `noteKey(code)`. */
export async function getResidentPortals(
  store: Store,
  phone: string,
): Promise<Record<string, ResidentPortalRecord>> {
  const rows = await all<PortalRow>(
    store,
    `
    SELECT p.phone, p.code, COALESCE(NULLIF(p.email, ''), NULLIF(u.email, ''), NULLIF(u.pending_email, ''), '') AS email, p.enabled, p.username, (u.password_hash = '!') AS invited, p.updated_by, p.updated_at
    FROM resident_portal p
    LEFT JOIN users u ON u.username = p.username
    WHERE p.phone = $1`,
    [phoneDigits(phone)],
  );
  return Object.fromEntries(rows.map((row) => [noteKey(row.code), fromPortalRow(row)]));
}

/** Loads one resident portal record for `(phone, code)` or `null`. */
export async function getResidentPortal(
  store: Store,
  phone: string,
  code: string,
): Promise<ResidentPortalRecord | null> {
  const row = await one<PortalRow>(
    store,
    `
    SELECT p.phone, p.code, COALESCE(NULLIF(p.email, ''), NULLIF(u.email, ''), NULLIF(u.pending_email, ''), '') AS email, p.enabled, p.username, (u.password_hash = '!') AS invited, p.updated_by, p.updated_at
    FROM resident_portal p
    LEFT JOIN users u ON u.username = p.username
    WHERE p.phone = $1 AND p.code = $2`,
    [phoneDigits(phone), noteKey(code)],
  );
  return row ? fromPortalRow(row) : null;
}

/** Returns every enabled directory code (`noteKey`) bound to `username` on `phone`. */
export async function ownedPortalUnits(
  store: Store,
  phone: string,
  username: string,
): Promise<string[]> {
  const rows = await all<{ code: string }>(
    store,
    'SELECT code FROM resident_portal WHERE phone = $1 AND username = $2 AND enabled = TRUE ORDER BY code',
    [phoneDigits(phone), userKey(username)],
  );
  return rows.map((row) => row.code);
}

/** Returns the first enabled portal unit for `(phone, username)` that also has a live `gate_residents` row. */
export async function resolveRealOwnedPortalUnit(
  store: Store,
  phone: string,
  username: string,
  candidateCodes?: readonly string[],
): Promise<ResidentCredentials | null> {
  const codes = candidateCodes ?? (await ownedPortalUnits(store, phone, username));
  for (const codeKey of codes) {
    const found = await getResidentCredentials(store, phone, codeKey);
    if (found) return found;
  }
  return null;
}

/** Returns every `(phone, code)` resident portal unit enabled for `username` across all gates where they retain `gate_access`. */
export async function ownedPortalUnitsAllGates(
  store: Store,
  username: string,
): Promise<Array<{ phone: string; code: string }>> {
  return all<{ phone: string; code: string }>(
    store,
    `SELECT p.phone, p.code
      FROM resident_portal p
      JOIN gate_access a ON a.phone = p.phone AND a.username = p.username
      WHERE p.username = $1 AND p.enabled = TRUE
      ORDER BY p.phone, p.code`,
    [userKey(username)],
  );
}

/**
 * Revokes `oldUsername`'s resident link on `(phone, code)` and wipes their entire account if no gate/unit access remains.
 */
async function revokeOldResident(
  tx: Store,
  phoneKey: string,
  codeKey: string,
  oldUsername: string,
  actorIsServerAdmin = false,
): Promise<{ wiped: boolean }> {
  const name = userKey(oldUsername);
  const targetUser = await one<{ username: string; is_server_admin: boolean }>(
    tx,
    'SELECT username, is_server_admin FROM users WHERE username = $1 FOR UPDATE',
    [name],
  );
  const otherUnitsOnGate = await one(
    tx,
    'SELECT 1 AS x FROM resident_portal WHERE phone = $1 AND username = $2 AND enabled = TRUE AND code <> $3 LIMIT 1',
    [phoneKey, name, codeKey],
  );
  const otherAccess = await one(
    tx,
    "SELECT 1 AS x FROM gate_access WHERE username = $1 AND NOT (phone = $2 AND role = 'resident') LIMIT 1",
    [name, phoneKey],
  );
  const anyOtherUnit = await one(
    tx,
    'SELECT 1 AS x FROM resident_portal WHERE username = $1 AND enabled = TRUE AND NOT (phone = $2 AND code = $3) LIMIT 1',
    [name, phoneKey, codeKey],
  );
  const willWipe = !otherUnitsOnGate && !otherAccess && !anyOtherUnit;
  if (willWipe && targetUser?.is_server_admin && !actorIsServerAdmin) {
    throw httpError(
      'Only a server administrator can remove or delete a server administrator account.',
      403,
      'SERVER_ADMIN_REQUIRED',
    );
  }
  if (!otherUnitsOnGate) {
    await run(
      tx,
      "DELETE FROM gate_access WHERE phone = $1 AND username = $2 AND role = 'resident'",
      [phoneKey, name],
    );
    if (!willWipe) {
      await run(tx, 'UPDATE sessions SET gate = NULL WHERE username = $1 AND gate = $2', [
        name,
        phoneKey,
      ]);
    }
  }
  if (willWipe) {
    await deleteUserCompletely(tx, name);
    return { wiped: true };
  }
  return { wiped: false };
}

/**
 * Resolves a resident portal email target:
 * - For an existing confirmed active account (`users.email`), does NOT immediately bind `resident_portal.username`
 *   or grant `gate_access`; creates a pending per-unit share invite (`action: 'pending'`).
 * - Otherwise creates a new invited account and ensures `'resident'` `gate_access`.
 */
async function resolveOrCreateResidentUser(
  tx: Store,
  {
    phoneKey,
    codeKey,
    email,
    actor,
    actorLabel,
    now,
    replaced,
  }: {
    phoneKey: string;
    codeKey: string;
    email: string;
    actor: InviteActor;
    actorLabel: string;
    now: string;
    replaced: boolean;
  },
): Promise<{
  username: string | null;
  action: SyncResidentPortalResult['action'];
  inviteUsername?: string;
  shareInvite?: GateShareInvite;
}> {
  const matched = await findUserByEmail(tx, email);
  if (matched) {
    const shareInvite = await createShareInvite(
      tx,
      {
        phone: phoneKey,
        targetUsername: matched.username,
        role: 'resident',
        portalCode: codeKey,
        actor,
      },
      { inTx: true },
    );
    return { username: null, action: 'pending', shareInvite };
  }
  // Reuse an unaccepted invited account bound to another unit on this same gate only (keeps M-03 cross-gate isolation).
  const sameGateInvited = await one<{ username: string }>(
    tx,
    `SELECT u.username
     FROM users u
     JOIN resident_portal rp ON rp.username = u.username
     WHERE rp.phone = $1
       AND rp.enabled = TRUE
       AND u.password_hash = '!'
       AND u.pending_email = $2
     ORDER BY u.username
     LIMIT 1`,
    [phoneKey, userKey(email)],
  );
  if (sameGateInvited) {
    return {
      username: sameGateInvited.username,
      action: replaced ? 'replaced' : 'invited',
      inviteUsername: sameGateInvited.username,
    };
  }
  const unique = await uniqueUsernameForEmail(tx, email);
  const created = await createUser(tx, {
    username: unique,
    email,
    createdBy: actorLabel,
    invite: true,
    isServerAdmin: false,
  });
  await run(
    tx,
    `INSERT INTO gate_access (phone, username, role, granted_by, granted_at)
    VALUES ($1, $2, 'resident', $3, $4) ON CONFLICT (phone, username) DO NOTHING`,
    [phoneKey, created.username, actorLabel, now],
  );
  return {
    username: created.username,
    action: replaced ? 'replaced' : 'invited',
    inviteUsername: created.username,
  };
}

// Rejects linking a family's device-only slot (e.g. 1812 slots `50..99` / `'dev-51'..'dev-100'`) to a Resident Portal account.
async function assertPortalBindableSlot(
  tx: Store,
  phoneKey: string,
  codeKey: string,
  rawCode: string,
): Promise<void> {
  const gate = await getGate(tx, phoneKey);
  if (!gate) return;
  const { portalEligibility } = getFamilyAdapter(gate.systemFamily).directory;
  if (!portalEligibility.isBindableKey(rawCode, codeKey)) {
    throw httpError('Device-only slots cannot be linked to a Resident Portal account.', 400);
  }
  if (!portalEligibility.hasDeviceOnlySlots) return;
  const trimmed = rawCode.trim();
  const row = await one<{
    type: string;
    slot_meta: { deviceOnly?: boolean; slotIndex?: number } | null;
  }>(
    tx,
    `SELECT type, slot_meta FROM gate_residents
      WHERE phone = $1
        AND (directory_code = $2
          OR COALESCE(NULLIF(ltrim(regexp_replace(directory_code, '[^0-9]', '', 'g'), '0'), ''), '0') = $3)
      ORDER BY seq LIMIT 1`,
    [phoneKey, trimmed, codeKey],
  );
  if (!row) return;
  if (
    !portalEligibility.isRowEligible({
      type: row.type as ResidentRow['type'],
      deviceOnly: row.slot_meta?.deviceOnly,
      slotIndex: row.slot_meta?.slotIndex,
    })
  ) {
    throw httpError('Device-only slots cannot be linked to a Resident Portal account.', 400);
  }
}

/**
 * Synchronizes a resident's email and Resident Portal access in one atomic transaction.
 */
export async function syncResidentPortal(
  store: Store,
  options: SyncResidentPortalParams,
): Promise<SyncResidentPortalResult> {
  const phoneKey = phoneDigits(options.phone);
  const codeKey = noteKey(options.code);
  if (!codeKey) throw httpError('Directory code is required');
  const actorLabel =
    options.actor.kind === 'user'
      ? userKey(options.actor.username)
      : String(options.actor.label || options.actor.apiKeyId).trim();
  const actorIsServerAdmin = Boolean(options.actorIsServerAdmin);
  const now = new Date().toISOString();

  return transaction(store, async (tx) => {
    // Global lock order (A4-04): managed_gates FOR KEY SHARE before resident_portal FOR UPDATE.
    await one(tx, 'SELECT 1 AS x FROM managed_gates WHERE phone = $1 FOR KEY SHARE', [phoneKey]);
    const existing = await one<{ email: string; enabled: boolean; username: string | null }>(
      tx,
      'SELECT email, enabled, username FROM resident_portal WHERE phone = $1 AND code = $2 FOR UPDATE',
      [phoneKey, codeKey],
    );

    const oldUsername = existing?.username || null;

    if (options.remove) {
      // A4-04: lock users before touching gate_share_invites.
      if (oldUsername) {
        await one(tx, 'SELECT username FROM users WHERE username = $1 FOR UPDATE', [
          userKey(oldUsername),
        ]);
      }
      // Always revoke pending invites for this slot, even when resident_portal.username is NULL (A3-08, A4-02).
      await revokePendingPortalInvites(tx, phoneKey, [codeKey]);
      await run(tx, 'DELETE FROM resident_portal WHERE phone = $1 AND code = $2', [
        phoneKey,
        codeKey,
      ]);
      if (!oldUsername) return { record: null, action: 'none', wipedPrevious: false };
      const { wiped } = await revokeOldResident(
        tx,
        phoneKey,
        codeKey,
        oldUsername,
        actorIsServerAdmin,
      );
      return { record: null, action: 'revoked', wipedPrevious: wiped };
    }

    const nextEmail =
      options.email !== undefined ? checkEmail(options.email) : existing?.email || '';
    const wantsEnabled = !nextEmail
      ? false
      : options.enabled !== undefined
        ? Boolean(options.enabled)
        : Boolean(existing?.enabled);
    if (wantsEnabled || (options.email !== undefined && nextEmail)) {
      await assertPortalBindableSlot(tx, phoneKey, codeKey, options.code);
    }
    const emailChanged = Boolean(existing?.email && nextEmail && existing.email !== nextEmail);
    const willRevokeOld = Boolean(oldUsername && (!wantsEnabled || emailChanged));
    const willResolveNew = Boolean(wantsEnabled && (!oldUsername || emailChanged));
    const matchedTarget = willResolveNew ? await findUserByEmail(tx, nextEmail) : null;

    // A4-04: lock all affected users in ascending username order, then api_keys, before any gate_share_invites write.
    const forUpdateUsers = new Set<string>();
    const forKeyShareUsers = new Set<string>();
    if (willRevokeOld && oldUsername) forUpdateUsers.add(userKey(oldUsername));
    if (matchedTarget) {
      forUpdateUsers.add(userKey(matchedTarget.username));
      if (options.actor.kind === 'user') {
        const actorName = userKey(options.actor.username);
        if (!forUpdateUsers.has(actorName)) forKeyShareUsers.add(actorName);
      }
    }
    const orderedUsers = [...new Set([...forUpdateUsers, ...forKeyShareUsers])].sort();
    for (const uname of orderedUsers) {
      await one(
        tx,
        forUpdateUsers.has(uname)
          ? 'SELECT username FROM users WHERE username = $1 FOR UPDATE'
          : 'SELECT username FROM users WHERE username = $1 FOR KEY SHARE',
        [uname],
      );
    }
    if (matchedTarget && options.actor.kind === 'api_key') {
      const keyRow = await one<{ id: string }>(
        tx,
        'SELECT id FROM api_keys WHERE phone = $1 AND id = $2 FOR KEY SHARE',
        [phoneKey, options.actor.apiKeyId],
      );
      if (!keyRow) throw httpError('Inviting API key no longer exists', 409);
    }

    // Revoke pending invites whenever the slot is disabled, email cleared, or email changed (even if unbound).
    if (!wantsEnabled || emailChanged) {
      await revokePendingPortalInvites(tx, phoneKey, [codeKey]);
    }

    let wipedPrevious = false;
    let action: SyncResidentPortalResult['action'] = 'none';
    if (oldUsername && (!wantsEnabled || emailChanged)) {
      await run(
        tx,
        'UPDATE resident_portal SET enabled = FALSE, username = NULL, updated_by = $3, updated_at = $4 WHERE phone = $1 AND code = $2',
        [phoneKey, codeKey, actorLabel, now],
      );
      wipedPrevious = (
        await revokeOldResident(tx, phoneKey, codeKey, oldUsername, actorIsServerAdmin)
      ).wiped;
      if (!wantsEnabled) action = 'revoked';
    }

    let nextUsername: string | null = wantsEnabled && !emailChanged ? oldUsername : null;
    let inviteUsername: string | undefined;
    let shareInvite: GateShareInvite | undefined;
    if (wantsEnabled && !nextUsername) {
      const resolved = await resolveOrCreateResidentUser(tx, {
        phoneKey,
        codeKey,
        email: nextEmail,
        actor: options.actor,
        actorLabel,
        now,
        replaced: Boolean(emailChanged && oldUsername),
      });
      nextUsername = resolved.username;
      action = resolved.action;
      inviteUsername = resolved.inviteUsername;
      shareInvite = resolved.shareInvite;
    }

    if (!nextEmail && !wantsEnabled) {
      await run(tx, 'DELETE FROM resident_portal WHERE phone = $1 AND code = $2', [
        phoneKey,
        codeKey,
      ]);
      return {
        record: null,
        action: action === 'none' && existing ? 'saved' : action,
        wipedPrevious,
      };
    }

    await run(
      tx,
      `INSERT INTO resident_portal (phone, code, email, enabled, username, updated_by, updated_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7)
      ON CONFLICT (phone, code) DO UPDATE SET email = excluded.email, enabled = excluded.enabled,
      username = excluded.username, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
      [phoneKey, codeKey, nextEmail, wantsEnabled, nextUsername, actorLabel, now],
    );

    if (action === 'none' && (existing?.email !== nextEmail || existing?.enabled !== wantsEnabled))
      action = 'saved';
    return {
      record: await getResidentPortal(tx, phoneKey, codeKey),
      action,
      inviteUsername,
      ...(shareInvite ? { shareInvite } : {}),
      wipedPrevious,
    };
  });
}

/** Records a synthetic "Portal Open" transaction in `portal_events` without disturbing hardware `tx_history`. */
export async function recordPortalEvent(
  store: Store,
  entry: RecordPortalEventParams,
): Promise<PortalEvent> {
  const ts = (entry.ts || new Date()).toISOString();
  const row = await one<PortalEventRow>(
    store,
    `INSERT INTO portal_events (phone, directory_code, username, relay, event_type, access, ts, result, error)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
    [
      phoneDigits(entry.phone),
      entry.directoryCode,
      userKey(entry.username),
      entry.relay,
      entry.eventType ?? 'Portal Open',
      entry.result === 'done' ? 'Admit' : 'Denied',
      ts,
      entry.result,
      entry.error || null,
    ],
  );
  if (!row) throw new Error('Failed to insert portal event');
  return fromPortalEventRow(row);
}

/** True when `directoryCode` has a recorded `portal_events` entry inside `[startMs, endMs)`. */
export async function hasPortalEventInWindow(
  store: Store,
  phone: string,
  directoryCode: string,
  startMs: number,
  endMs: number,
): Promise<boolean> {
  return Boolean(
    await one(
      store,
      `SELECT 1 AS x FROM portal_events
      WHERE phone = $1 AND directory_code = $2 AND ts >= $3 AND ts < $4
      LIMIT 1`,
      [
        phoneDigits(phone),
        directoryCode,
        new Date(startMs).toISOString(),
        new Date(endMs).toISOString(),
      ],
    ),
  );
}

/** Lists recorded portal open events for a gate, newest first. */
export async function listPortalEvents(
  store: Store,
  phone: string,
  {
    codes,
    limit = 500,
    before,
    after,
  }: { codes?: string[]; limit?: number; before?: string; after?: string } = {},
): Promise<PortalEvent[]> {
  const phoneKey = phoneDigits(phone);
  const clauses = ['phone = $1'];
  const params: unknown[] = [phoneKey];
  if (codes && codes.length) {
    params.push(codes);
    clauses.push(`directory_code = ANY($${params.length}::text[])`);
  }
  if (after) {
    params.push(after);
    clauses.push(`ts >= $${params.length}`);
  }
  if (before) {
    params.push(before);
    clauses.push(`ts <= $${params.length}`);
  }
  params.push(limit);
  const rows = await all<PortalEventRow>(
    store,
    `SELECT * FROM portal_events WHERE ${clauses.join(' AND ')} ORDER BY ts DESC LIMIT $${params.length}`,
    params,
  );
  return rows.map(fromPortalEventRow);
}

/**
 * Converts a `PortalEvent` into a `TransactionRow` matching hardware `tx_history` date (`YYYY-MM-DD`) and time (`H:MM AM/PM`) formats.
 */
export function portalEventToTxRow(
  ev: PortalEvent,
  nameByCode: Map<string, string>,
  relayLabels: Partial<Record<string, string>> = {},
): TransactionRow {
  const date = new Date(ev.ts);
  const ts = date.getTime();
  const hh = date.getHours();
  const h12 = hh % 12 || 12;
  const ampm = hh >= 12 ? 'PM' : 'AM';
  const relayLabel = relayLabels[String(ev.relay)] || `Relay ${ev.relay}`;
  return {
    ts,
    minute: minuteKey(date),
    date: `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`,
    time: `${h12}:${pad2(date.getMinutes())} ${ampm}`,
    eventType: ev.eventType,
    number: ev.directoryCode,
    lookup: 'directory',
    name: nameByCode.get(noteKey(ev.directoryCode)) || ev.username,
    access: ev.access,
    relay: relayLabel,
    relays: [ev.relay],
    apb: '',
    directoryCode: ev.directoryCode,
    camera: true,
    raw: '',
    source: 'portal',
    txKey: `portal:${ev.id}`,
  };
}

export const PORTAL_HOLD_MATCH_WINDOW_MS = 180_000;
const PORTAL_HOLD_MAX_DURATION_MS = 120_000;

function isPortalOpenRow(row: TransactionRow): boolean {
  return row.source?.toLowerCase() === 'portal' || row.eventType.toLowerCase() === 'portal open';
}

function isHoldBeginRow(row: TransactionRow): boolean {
  const evType = row.eventType.trim().toLowerCase();
  if (evType === 'hold begin') return true;
  return evType === 'system' && row.access.trim().toLowerCase() === 'hold';
}

function isHoldEndRow(row: TransactionRow): boolean {
  const evType = row.eventType.trim().toLowerCase();
  if (evType === 'hold end') return true;
  return evType === 'system' && row.access.trim().toLowerCase() === 'rels';
}

function buildRelayLabelMap(relayLabels?: Partial<Record<string, string>>): Map<string, string> {
  const map = new Map<string, string>();
  if (!relayLabels) return map;
  for (const [key, name] of Object.entries(relayLabels)) {
    const trimmedKey = key.trim();
    const trimmedName = typeof name === 'string' ? name.trim().toLowerCase() : '';
    if (!trimmedKey || !trimmedName) continue;
    const canonicalKey = /^\d{1,2}$/.test(trimmedKey)
      ? String(Number(trimmedKey))
      : trimmedKey.toLowerCase();
    map.set(trimmedName, canonicalKey);
  }
  return map;
}

function canonicalRelayKey(label: string, relayLabelMap: Map<string, string>): string {
  const norm = label.trim().toLowerCase();
  if (!norm) return '';
  const custom = relayLabelMap.get(norm);
  if (custom !== undefined) return custom;
  if (norm === 'relay 0') return '0';
  if (norm === 'entry' || norm === 'relay 1') return '1';
  if (norm === 'exit' || norm === 'relay 2') return '2';
  const relayMatch = /^relay(?: code)? (\d{1,2})$/i.exec(norm.replace(/\s+/g, ' '));
  if (relayMatch) return String(Number(relayMatch[1]));
  if (/^\d{1,2}$/.test(norm)) return String(Number(norm));
  return norm;
}

function relaysCompatible(a: string, b: string, relayLabelMap: Map<string, string>): boolean {
  const ka = canonicalRelayKey(a, relayLabelMap);
  const kb = canonicalRelayKey(b, relayLabelMap);
  return !ka || !kb || ka === kb;
}

function withinPortalWindow(
  portal: TransactionRow,
  candidate: TransactionRow,
  relayLabelMap: Map<string, string>,
): boolean {
  if (!relaysCompatible(portal.relay, candidate.relay, relayLabelMap)) return false;
  if (portal.ts > 0 && candidate.ts > 0) {
    return Math.abs(portal.ts - candidate.ts) <= PORTAL_HOLD_MATCH_WINDOW_MS;
  }
  return Boolean(portal.minute.trim()) && portal.minute === candidate.minute;
}

interface HoldBuckets {
  byBucket: Map<number, number[]>;
  noTsByMinute: Map<string, number[]>;
  allByMinute: Map<string, number[]>;
}

function pushBucketIndex<K>(map: Map<K, number[]>, key: K, idx: number): void {
  const list = map.get(key);
  if (list) {
    list.push(idx);
    return;
  }
  map.set(key, [idx]);
}

function indexHoldRow(buckets: HoldBuckets, row: TransactionRow, idx: number): void {
  const minute = row.minute.trim();
  if (row.ts > 0)
    pushBucketIndex(buckets.byBucket, Math.floor(row.ts / PORTAL_HOLD_MATCH_WINDOW_MS), idx);
  if (row.ts <= 0 && minute) pushBucketIndex(buckets.noTsByMinute, row.minute, idx);
  if (minute) pushBucketIndex(buckets.allByMinute, row.minute, idx);
}

/**
 * Hides paired `Hold Begin` + `Hold End` (and `System` `Hold` + `Rels`) rows generated by a `Portal Open` momentary
 * buzz when both match the portal event's 3-minute window (or minute when `ts <= 0`), resolve to a compatible
 * canonical relay, and have a short hold duration (`<= 120s`). Optional `extraPortalRows` act as match anchors across
 * page boundaries without being inserted into the returned array. Runs in O(N) via 3-minute buckets.
 */
export function hidePortalHoldNoise(
  rows: TransactionRow[],
  relayLabels?: Partial<Record<string, string>>,
  extraPortalRows?: TransactionRow[],
): TransactionRow[] {
  const portalAnchors: TransactionRow[] = [];
  const seenPortalKeys = new Set<string>();
  const begins: HoldBuckets = {
    byBucket: new Map(),
    noTsByMinute: new Map(),
    allByMinute: new Map(),
  };
  const ends: HoldBuckets = {
    byBucket: new Map(),
    noTsByMinute: new Map(),
    allByMinute: new Map(),
  };

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!row) continue;
    if (isPortalOpenRow(row)) {
      portalAnchors.push(row);
      if (row.txKey) seenPortalKeys.add(row.txKey);
      continue;
    }
    if (isHoldBeginRow(row)) {
      indexHoldRow(begins, row, i);
      continue;
    }
    if (isHoldEndRow(row)) indexHoldRow(ends, row, i);
  }
  if (extraPortalRows) {
    for (const row of extraPortalRows) {
      if (!isPortalOpenRow(row)) continue;
      if (row.txKey && seenPortalKeys.has(row.txKey)) continue;
      portalAnchors.push(row);
      if (row.txKey) seenPortalKeys.add(row.txKey);
    }
  }
  if (!portalAnchors.length) return rows;

  const relayLabelMap = buildRelayLabelMap(relayLabels);
  const hidden = new Uint8Array(rows.length);
  let hiddenCount = 0;

  const collectMatches = (
    portal: TransactionRow,
    buckets: HoldBuckets,
    extraPredicate: (idx: number) => boolean,
  ): number[] => {
    const matched: number[] = [];
    const seen = new Set<number>();
    const scanList = (list: number[] | undefined) => {
      if (!list) return;
      for (const idx of list) {
        const candidate = rows[idx];
        if (!candidate || hidden[idx] || seen.has(idx)) continue;
        if (withinPortalWindow(portal, candidate, relayLabelMap) && extraPredicate(idx)) {
          seen.add(idx);
          matched.push(idx);
        }
      }
    };
    if (portal.ts > 0) {
      const bucket = Math.floor(portal.ts / PORTAL_HOLD_MATCH_WINDOW_MS);
      scanList(buckets.byBucket.get(bucket - 1));
      scanList(buckets.byBucket.get(bucket));
      scanList(buckets.byBucket.get(bucket + 1));
      if (portal.minute.trim()) scanList(buckets.noTsByMinute.get(portal.minute));
    } else if (portal.minute.trim()) {
      scanList(buckets.allByMinute.get(portal.minute));
    }
    if (matched.length > 1) {
      matched.sort((a, b) => {
        const ra = rows[a];
        const rb = rows[b];
        const da =
          portal.ts > 0 && ra && ra.ts > 0 ? Math.abs(ra.ts - portal.ts) : Number.MAX_SAFE_INTEGER;
        const db =
          portal.ts > 0 && rb && rb.ts > 0 ? Math.abs(rb.ts - portal.ts) : Number.MAX_SAFE_INTEGER;
        return da !== db ? da - db : a - b;
      });
    }
    return matched;
  };

  for (const portal of portalAnchors) {
    const beginCandidates = collectMatches(portal, begins, () => true);
    if (!beginCandidates.length) continue;
    for (const beginIdx of beginCandidates) {
      const beginRow = rows[beginIdx];
      if (!beginRow) continue;
      const beginTs = beginRow.ts;
      const endCandidates = collectMatches(portal, ends, (idx) => {
        const endRow = rows[idx];
        return (
          endRow !== undefined &&
          relaysCompatible(beginRow.relay, endRow.relay, relayLabelMap) &&
          (beginTs <= 0 ||
            endRow.ts <= 0 ||
            Math.abs(endRow.ts - beginTs) <= PORTAL_HOLD_MAX_DURATION_MS)
        );
      });
      const endIdx = endCandidates[0];
      if (endIdx === undefined) continue;
      hidden[beginIdx] = 1;
      hidden[endIdx] = 1;
      hiddenCount += 2;
      break;
    }
  }

  if (hiddenCount === 0) return rows;
  return rows.filter((_, i) => !hidden[i]);
}

/** Counts how many entry-code rerolls this unit performed in the last 24 hours. */
export async function countRerollsToday(
  store: Store,
  phone: string,
  directoryCode: string,
): Promise<number> {
  const since = new Date(Date.now() - 86400000).toISOString();
  const row = await one<{ count: string }>(
    store,
    'SELECT COUNT(*)::text AS count FROM resident_code_rerolls WHERE phone = $1 AND directory_code = $2 AND created_at >= $3',
    [phoneDigits(phone), noteKey(directoryCode), since],
  );
  return Number(row?.count || 0);
}

/** Records an entry-code reroll by a resident. */
export async function recordCodeReroll(
  store: Store,
  entry: {
    phone: string;
    directoryCode: string;
    username: string;
    oldCode: string;
    newCode: string;
  },
): Promise<void> {
  await run(
    store,
    `INSERT INTO resident_code_rerolls (phone, directory_code, username, old_code, new_code, created_at)
    VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      phoneDigits(entry.phone),
      noteKey(entry.directoryCode),
      userKey(entry.username),
      entry.oldCode,
      entry.newCode,
      new Date().toISOString(),
    ],
  );
}

/** Marks any pending rerolls for `phone` created on or before `cutoff` (default now) as synced once a gate Send completes. */
export async function markRerollsSynced(
  store: Store,
  phone: string,
  cutoff: Date = new Date(),
): Promise<void> {
  await run(
    store,
    'UPDATE resident_code_rerolls SET synced_at = $2 WHERE phone = $1 AND synced_at IS NULL AND created_at <= $3',
    [phoneDigits(phone), new Date().toISOString(), cutoff.toISOString()],
  );
}

/** True if this unit has an entry-code reroll saved in the working copy waiting for a Send to gate. */
export async function hasPendingReroll(
  store: Store,
  phone: string,
  directoryCode: string,
): Promise<boolean> {
  return Boolean(
    await one(
      store,
      'SELECT 1 AS x FROM resident_code_rerolls WHERE phone = $1 AND directory_code = $2 AND synced_at IS NULL LIMIT 1',
      [phoneDigits(phone), noteKey(directoryCode)],
    ),
  );
}

/** Returns the earliest upcoming scheduled `send` timestamp (ISO string) for `phone`, or `null` when none is scheduled. */
export async function nextScheduledSend(
  store: Store,
  phone: string,
  opts: { enable1812Writes: boolean },
): Promise<string | null> {
  const gate = await getGate(store, phone);
  if (gate) {
    const caps = capabilitiesFor(
      {
        connType: gate.connType,
        systemFamily: gate.systemFamily,
        boardModel: gate.boardModel,
        boardRevision: gate.boardRevision,
        memPlus: gate.memPlus,
      },
      opts,
    );
    if (!caps.serverInitiated || !caps.writesEnabled) return null;
  }
  const schedules = await listSchedules(store, phone);
  const times = schedules
    .filter(
      (schedule): schedule is typeof schedule & { nextRun: string } =>
        schedule.enabled &&
        schedule.actions.includes('send') &&
        typeof schedule.nextRun === 'string' &&
        schedule.nextRun.length > 0,
    )
    .map((schedule) => schedule.nextRun)
    .sort();
  return times[0] || null;
}

/** Creates a self-service resident change request. */
export async function createResidentRequest(
  store: Store,
  entry: CreateResidentRequestParams,
): Promise<ResidentRequest> {
  const kind = bodyText(entry.kind, 'kind');
  if (!['phone', 'hidden', 'cardIssue', 'other'].includes(kind)) {
    throw httpError('Request kind must be phone, hidden, cardIssue, or other');
  }
  if (entry.payload !== undefined) {
    if (
      entry.payload === null ||
      typeof entry.payload !== 'object' ||
      Array.isArray(entry.payload)
    ) {
      throw httpError('payload must be an object', 400);
    }
  }
  const payload = (entry.payload ?? {}) as Record<string, unknown>;
  const note = bodyText(entry.note, 'note').trim().slice(0, 500);
  const row = await one<ResidentRequestRow>(
    store,
    `INSERT INTO resident_requests (phone, directory_code, username, kind, payload, note, status, created_at)
    VALUES ($1, $2, $3, $4, $5, $6, 'pending', $7) RETURNING *`,
    [
      phoneDigits(entry.phone),
      entry.directoryCode,
      userKey(entry.username),
      kind,
      JSON.stringify(payload),
      note,
      new Date().toISOString(),
    ],
  );
  if (!row) throw new Error('Failed to insert resident request');
  return fromRequestRow(row);
}

/** Lists resident change requests for a gate (optionally filtered by username). */
export async function listResidentRequests(
  store: Store,
  phone: string,
  { username, limit = 100 }: { username?: string; limit?: number } = {},
): Promise<ResidentRequest[]> {
  const phoneKey = phoneDigits(phone);
  const rows = username
    ? await all<ResidentRequestRow>(
        store,
        'SELECT * FROM resident_requests WHERE phone = $1 AND username = $2 ORDER BY created_at DESC LIMIT $3',
        [phoneKey, userKey(username), limit],
      )
    : await all<ResidentRequestRow>(
        store,
        "SELECT * FROM resident_requests WHERE phone = $1 ORDER BY (status = 'pending') DESC, created_at DESC LIMIT $2",
        [phoneKey, limit],
      );
  return rows.map(fromRequestRow);
}

/** Reads a single pending resident change request by positive integer ID (or throws 404). */
export async function getPendingResidentRequest(
  store: Store,
  phone: string,
  id: number,
): Promise<ResidentRequest> {
  if (!Number.isInteger(id) || id < 1) throw httpError('Pending request not found', 404);
  const row = await one<ResidentRequestRow>(
    store,
    "SELECT * FROM resident_requests WHERE phone = $1 AND id = $2 AND status = 'pending' FOR UPDATE",
    [phoneDigits(phone), id],
  );
  if (!row) throw httpError('Pending request not found', 404);
  return fromRequestRow(row);
}

/** Marks a resident change request approved or rejected. */
export async function reviewResidentRequest(
  store: Store,
  phone: string,
  id: number,
  decision: 'approved' | 'rejected',
  reviewer: string,
  reviewNote = '',
): Promise<ResidentRequest> {
  if (!Number.isInteger(id) || id < 1) throw httpError('Pending request not found', 404);
  const row = await one<ResidentRequestRow>(
    store,
    `
    UPDATE resident_requests SET status = $3, reviewed_by = $4, reviewed_at = $5, review_note = $6
    WHERE phone = $1 AND id = $2 AND status = 'pending' RETURNING *`,
    [
      phoneDigits(phone),
      id,
      decision,
      userKey(reviewer),
      new Date().toISOString(),
      String(reviewNote).trim().slice(0, 300),
    ],
  );
  if (!row) throw httpError('Pending request not found', 404);
  return fromRequestRow(row);
}

/** Files a suspicious-activity report for one of a resident's own transactions. */
export async function reportSuspiciousActivity(
  store: Store,
  entry: ReportSuspiciousParams,
): Promise<{ report: SuspiciousReport; created: boolean }> {
  const phoneKey = phoneDigits(entry.phone);
  const code = entry.directoryCode;
  const txKey = String(entry.txKey || '')
    .trim()
    .slice(0, 120);
  if (!txKey) throw httpError('Transaction key is required');
  const txSource = entry.txSource === 'portal' ? 'portal' : 'gate';
  const note = String(entry.note ?? '')
    .trim()
    .slice(0, 500);
  const summary = String(entry.txSummary ?? '')
    .trim()
    .slice(0, 240);
  const ts = new Date(entry.txTs);
  if (Number.isNaN(ts.getTime())) throw httpError('Invalid transaction timestamp');
  const inserted = await one<SuspiciousReportRow>(
    store,
    `
    INSERT INTO suspicious_reports (phone, directory_code, username, tx_source, tx_key, tx_ts, tx_summary, note, status, created_at)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'open', $9)
    ON CONFLICT (phone, directory_code, tx_source, tx_key) DO NOTHING RETURNING *`,
    [
      phoneKey,
      code,
      userKey(entry.username),
      txSource,
      txKey,
      ts.toISOString(),
      summary,
      note,
      new Date().toISOString(),
    ],
  );
  if (inserted) return { report: fromReportRow(inserted), created: true };
  const existing = await one<SuspiciousReportRow>(
    store,
    'SELECT * FROM suspicious_reports WHERE phone = $1 AND directory_code = $2 AND tx_source = $3 AND tx_key = $4',
    [phoneKey, code, txSource, txKey],
  );
  if (!existing) throw new Error('Failed to load existing suspicious report');
  return { report: fromReportRow(existing), created: false };
}

/** Lists suspicious-activity reports for a gate (optionally filtered to a resident's directory codes). */
export async function listSuspiciousReports(
  store: Store,
  phone: string,
  { codes, limit = 100 }: { codes?: string[]; limit?: number } = {},
): Promise<SuspiciousReport[]> {
  const phoneKey = phoneDigits(phone);
  const rows =
    codes && codes.length
      ? await all<SuspiciousReportRow>(
          store,
          'SELECT * FROM suspicious_reports WHERE phone = $1 AND directory_code = ANY($2::text[]) ORDER BY created_at DESC LIMIT $3',
          [phoneKey, codes, limit],
        )
      : await all<SuspiciousReportRow>(
          store,
          "SELECT * FROM suspicious_reports WHERE phone = $1 ORDER BY (status = 'open') DESC, created_at DESC LIMIT $2",
          [phoneKey, limit],
        );
  return rows.map(fromReportRow);
}

/** Resolves a suspicious-activity report. */
export async function resolveSuspiciousReport(
  store: Store,
  phone: string,
  id: number,
  reviewer: string,
  reviewNote = '',
): Promise<SuspiciousReport> {
  if (!Number.isInteger(id) || id < 1) throw httpError('Suspicious report not found', 404);
  const row = await one<SuspiciousReportRow>(
    store,
    `
    UPDATE suspicious_reports SET status = 'resolved', reviewed_by = $3, reviewed_at = $4, review_note = $5
    WHERE phone = $1 AND id = $2 RETURNING *`,
    [
      phoneDigits(phone),
      id,
      userKey(reviewer),
      new Date().toISOString(),
      String(reviewNote).trim().slice(0, 300),
    ],
  );
  if (!row) throw httpError('Suspicious report not found', 404);
  return fromReportRow(row);
}

/** Records a login audit event (password, passkey, SSO, invite) without ever storing passwords or tokens. */
export async function recordLoginAudit(store: Store, entry: RecordLoginAuditParams): Promise<void> {
  const gatePhone = entry.gatePhone ? phoneDigits(entry.gatePhone) || null : null;
  await run(
    store,
    `INSERT INTO login_audit (username, identifier, role, method, outcome, reason, ip, user_agent, gate_phone, created_at)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [
      entry.username ? userKey(entry.username) : null,
      String(entry.identifier || '').slice(0, 120),
      entry.role || null,
      entry.method,
      entry.outcome,
      entry.reason ? String(entry.reason).slice(0, 200) : null,
      String(entry.ip || '').slice(0, 64),
      String(entry.userAgent || '').slice(0, 200),
      gatePhone,
      new Date().toISOString(),
    ],
  );
}

/** Lists login audit entries strictly scoped to `gate_phone = phone` (`M-04`). */
export async function listLoginAudit(
  store: Store,
  phone: string,
  { limit = 100, outcome = '' }: { limit?: number; outcome?: string } = {},
): Promise<LoginAuditEntry[]> {
  const phoneKey = phoneDigits(phone);
  const clamped = Math.min(500, Math.max(1, Number(limit) || 100));
  const rows = await all<LoginAuditRow>(
    store,
    `
    SELECT l.* FROM login_audit l
    WHERE l.gate_phone = $1
    ${outcome === 'failed' ? "AND l.outcome <> 'success'" : ''}
    ORDER BY l.created_at DESC
    LIMIT $2`,
    [phoneKey, clamped],
  );
  return rows.map(fromLoginAuditRow);
}

/** Lists server-wide login audit entries including unscoped (`gate_phone IS NULL`) rows (`isServerAdmin` only, `M-04`). */
export async function listServerLoginAudit(
  store: Store,
  {
    limit = 100,
    outcome = '',
    gatePhone = '',
  }: { limit?: number; outcome?: string; gatePhone?: string } = {},
): Promise<LoginAuditEntry[]> {
  const clamped = Math.min(500, Math.max(1, Number(limit) || 100));
  const phoneKey = gatePhone ? phoneDigits(gatePhone) : '';
  const where: string[] = [];
  const params: unknown[] = [];
  if (phoneKey) {
    params.push(phoneKey);
    where.push(`l.gate_phone = $${params.length}`);
  }
  if (outcome === 'failed') {
    where.push("l.outcome <> 'success'");
  }
  params.push(clamped);
  const rows = await all<LoginAuditRow>(
    store,
    `SELECT l.* FROM login_audit l
     ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
     ORDER BY l.created_at DESC
     LIMIT $${params.length}`,
    params,
  );
  return rows.map(fromLoginAuditRow);
}

/** Prunes login audit entries older than `keepDays` (default 180). */
export async function pruneLoginAudit(store: Store, keepDays = 180): Promise<number> {
  const cutoff = new Date(Date.now() - keepDays * 86400000).toISOString();
  return run(store, 'DELETE FROM login_audit WHERE created_at < $1', [cutoff]);
}

/** Returns the resident's linked username and confirmed email when their portal is enabled (for Push + Email alerts). */
export async function residentNotifyTarget(
  store: Store,
  phone: string,
  code: string,
): Promise<{ username: string; email: string } | null> {
  const row = await one<{ username: string; email: string | null }>(
    store,
    `
    SELECT p.username, u.email FROM resident_portal p
    JOIN users u ON u.username = p.username
    WHERE p.phone = $1 AND p.code = $2 AND p.enabled = TRUE AND p.username IS NOT NULL`,
    [phoneDigits(phone), noteKey(code)],
  );
  return row ? { username: row.username, email: row.email || '' } : null;
}
