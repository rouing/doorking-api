/**
 * @module src/gate-list
 *
 * Gates managed by this server (table managed_gates) and who may use them (table gate_access), see db.ts. A gate
 * is added once, after a successful connection with its DKS login and master code (the server checks that before
 * calling registerGate), by a user who becomes its first admin. Its DKS login and master code are encrypted.
 * Roles: 'admin' (everything, including the gate's users and login) and 'readonly' (view, pull, cameras). A gate
 * always keeps at least one admin.
 */
import { all, encrypt, decrypt, one, run, transaction, phoneDigits } from './db.ts';
import type { Store } from './db.ts';
import { noteKey } from './notes.ts';
import { ALERT_CATEGORIES, deleteUserCompletely, normalizeAlertPrefs, userKey, type AlertCategory } from './users.ts';
import type { GateRole, GateUser, SsoAccessMode } from './types.ts';
import { httpError } from './errors.ts';

export type { GateRole, GateUser };
const GATE_ROLES: GateRole[] = ['admin', 'editor', 'readonly'];

export interface GateRecord {
  phoneNumber: string; masterCode: string; dksUser: string; dksPassword: string; addedBy: string; addedAt: string;
}

interface GateUserRow {
  username: string; email: string | null; pending_email: string | null; phone: string | null; invited: boolean; role: GateRole;
  granted_by: string; granted_at: string; last_sign_in: string | null;
  sso_provider_id: string | null; sso_mode: SsoAccessMode;
}
interface GateRow { phone: string; master_code: string; dks_user: string; dks_password: string; added_by: string; added_at: string }

export const ALREADY_ADDED = 'This gate is already managed here. Ask one of its gate admins to add you to it.';
const LAST_ADMIN = 'A gate must keep at least one admin. Make someone else an admin first.';

/**
 * Check phone.
 *
 * @param phone - Gate system phone number (digits or formatted).
 * @returns `string` result.
 * @throws HTTP 400 error on invalid input or conflict.
 */
export function checkPhone(phone: unknown): string {
  const phoneKey = phoneDigits(phone);
  if (!/^\d{4,15}$/.test(phoneKey)) throw httpError('Gate phone number must be 4-15 digits');
  return phoneKey;
}
/**
 * Check master code.
 *
 * @param code - Directory code, HTTP status code, or verification code.
 * @returns `string` result.
 * @throws HTTP 400 error on invalid input or conflict.
 */
export function checkMasterCode(code: unknown): string {
  const trimmed = String(code ?? '').trim();
  if (!/^\d{4}$/.test(trimmed)) throw httpError('Master code must be 4 digits');
  return trimmed;
}
/**
 * Check role.
 *
 * @param role - Gate access role (`admin` or `readonly`).
 * @returns `GateRole` result.
 * @throws HTTP 400 error on invalid input or conflict.
 */
export function checkRole(role: unknown): GateRole {
  if (!GATE_ROLES.includes(role as GateRole)) throw httpError('Role must be admin, editor or readonly');
  return role as GateRole;
}
const checkDksLogin = (user: unknown, password: unknown) => {
  const name = String(user ?? '').trim();
  const secret = String(password ?? '');
  if (!name || !secret) throw httpError('The gate\'s DKS user and password are required');
  return { u: name, pw: secret };
};

const fromRow = (store: Store, row: GateRow): GateRecord => ({
  phoneNumber: row.phone, masterCode: decrypt(store, row.master_code), dksUser: row.dks_user,
  dksPassword: row.dks_password ? decrypt(store, row.dks_password) : '', addedBy: row.added_by, addedAt: row.added_at,
});

/**
 * Get gate.
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @returns Promise resolving to `GateRecord | null`.
 */
export async function getGate(store: Store, phone: string): Promise<GateRecord | null> {
  const row = await one<GateRow>(store, 'SELECT * FROM managed_gates WHERE phone = $1 AND verified = true', [phoneDigits(phone)]);
  return row ? fromRow(store, row) : null;
}

/**
 * Gate exists.
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @returns Promise resolving to `true` when the condition holds.
 */
export async function gateExists(store: Store, phone: string): Promise<boolean> {
  return Boolean(await one(store, 'SELECT 1 AS x FROM managed_gates WHERE phone = $1 AND verified = true', [phoneDigits(phone)]));
}

/**
 * Stages a gate in `managed_gates` with `verified = false` (no `gate_access` row yet) so initial pull writes
 * satisfy `managed_gates(phone)` foreign keys while the gate stays invisible to readers until `confirmGate`.
 *
 * @param store - Database store handle.
 * @param gate - Candidate gate credentials and phone number.
 * @param admin - Username of the user adding the gate.
 * @throws HTTP 400 on invalid input, or 409 if the gate is already managed or currently being added.
 */
export async function beginAddGate(store: Store, gate: { phoneNumber: unknown; masterCode: unknown; dksUser: unknown; dksPassword: unknown },
  admin: string): Promise<void> {
  const phone = checkPhone(gate.phoneNumber);
  const code = checkMasterCode(gate.masterCode);
  const { u: user, pw: password } = checkDksLogin(gate.dksUser, gate.dksPassword);
  const now = new Date().toISOString();
  const added = await run(store, `INSERT INTO managed_gates (phone, master_code, dks_user, dks_password, added_by, added_at, verified)
    VALUES ($1, $2, $3, $4, $5, $6, false) ON CONFLICT (phone) DO NOTHING`,
  [phone, encrypt(store, code), user, encrypt(store, password), userKey(admin), now]);
  if (!added) {
    const existing = await one<{ verified: boolean }>(store, 'SELECT verified FROM managed_gates WHERE phone = $1', [phone]);
    throw httpError(existing?.verified ? ALREADY_ADDED : 'This gate is already being added. Try again in a moment.', 409);
  }
}

/**
 * Marks a staged (`verified = false`) gate as verified and grants `admin` role in one transaction.
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number.
 * @param admin - Username of the user who added the gate.
 * @returns Promise resolving to the confirmed `GateRecord`.
 * @throws HTTP 409 when no pending gate exists for `phone`.
 */
export async function confirmGate(store: Store, phone: string, admin: string): Promise<GateRecord> {
  const phoneKey = checkPhone(phone);
  const name = userKey(admin);
  const now = new Date().toISOString();
  await transaction(store, async (tx) => {
    const updated = await run(tx, 'UPDATE managed_gates SET verified = true, added_at = $2 WHERE phone = $1 AND verified = false', [phoneKey, now]);
    if (!updated) throw httpError('Gate add was cancelled or already completed.', 409);
    await run(tx, `INSERT INTO gate_access (phone, username, role, granted_by, granted_at) VALUES ($1, $2, 'admin', $2, $3)
      ON CONFLICT (phone, username) DO UPDATE SET role = 'admin'`, [phoneKey, name, now]);
  });
  return (await getGate(store, phoneKey))!;
}

/**
 * Deletes a staged (`verified = false`) gate row, cascading any staged prefs/board rows. Never touches verified gates.
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number.
 * @returns Promise resolving to `true` if a pending gate row was removed.
 */
export async function deletePendingGate(store: Store, phone: string): Promise<boolean> {
  const phoneKey = phoneDigits(phone);
  if (!phoneKey) return false;
  return (await run(store, 'DELETE FROM managed_gates WHERE phone = $1 AND verified = false', [phoneKey])) > 0;
}

/**
 * Deletes all abandoned staged (`verified = false`) gate rows (cascading staged child rows) and returns their phone numbers.
 *
 * @param store - Database store handle.
 * @returns Promise resolving to the cleaned phone numbers.
 */
export async function cleanupPendingGates(store: Store): Promise<string[]> {
  const rows = await all<{ phone: string }>(store, 'DELETE FROM managed_gates WHERE verified = false RETURNING phone');
  return rows.map((row) => row.phone).sort();
}

/**
 * Adds a gate with `admin` as its first admin. Throws 409 ALREADY_ADDED when it is managed here already.
 *
 * @param store - Database store handle.
 * @param gate - Resolved managed gate record with role and DKS credentials.
 * @param admin - PostgreSQL admin connection config.
 * @returns Promise resolving to `GateRecord`.
 */
export async function registerGate(store: Store, gate: { phoneNumber: unknown; masterCode: unknown; dksUser: unknown; dksPassword: unknown },
  admin: string): Promise<GateRecord> {
  const phone = checkPhone(gate.phoneNumber);
  const code = checkMasterCode(gate.masterCode);
  const { u: user, pw: password } = checkDksLogin(gate.dksUser, gate.dksPassword);
  const now = new Date().toISOString();
  await transaction(store, async (tx) => {
    const added = await run(tx, `INSERT INTO managed_gates (phone, master_code, dks_user, dks_password, added_by, added_at)
      VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (phone) DO NOTHING`, [phone, encrypt(tx, code), user, encrypt(tx, password), userKey(admin), now]);
    if (!added) throw httpError(ALREADY_ADDED, 409);
    await run(tx, `INSERT INTO gate_access (phone, username, role, granted_by, granted_at) VALUES ($1, $2, 'admin', $2, $3)`,
      [phone, userKey(admin), now]);
  });
  return (await getGate(store, phone))!;
}

/**
 * Changes the gate's master code and/or DKS login (only the values given; a blank password keeps the saved one).
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @param options - Options object.
 * @param options.masterCode - 4-digit gate master code.
 * @param options.dksUser - DKS Cloud account username.
 * @param options.dksPassword - DKS Cloud account password.
 * @returns Promise resolving to `GateRecord`.
 * @throws HTTP 404 error on invalid input or conflict.
 */
export async function updateGateLogin(store: Store, phone: string, { masterCode, dksUser, dksPassword }:
  { masterCode?: unknown; dksUser?: unknown; dksPassword?: unknown }): Promise<GateRecord> {
  const gate = await getGate(store, phone);
  if (!gate) throw httpError('Gate not found', 404);
  const code = masterCode !== undefined && masterCode !== '' ? checkMasterCode(masterCode) : gate.masterCode;
  const user = dksUser !== undefined ? String(dksUser).trim() : gate.dksUser;
  const password = dksPassword ? String(dksPassword) : gate.dksPassword;
  checkDksLogin(user, password);
  await run(store, 'UPDATE managed_gates SET master_code = $2, dks_user = $3, dks_password = $4 WHERE phone = $1',
    [gate.phoneNumber, encrypt(store, code), user, encrypt(store, password)]);
  return (await getGate(store, gate.phoneNumber))!;
}

/**
 * The user's role on the gate, or null.
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @param username - Local account username.
 * @returns Promise resolving to `GateRole | null`.
 */
export async function accessOf(store: Store, phone: string, username: string): Promise<GateRole | null> {
  const row = await one<{ role: GateRole }>(store, 'SELECT role FROM gate_access WHERE phone = $1 AND username = $2',
    [phoneDigits(phone), userKey(username)]);
  return row ? row.role : null;
}

/**
 * The gates the user may open, oldest first: [{ phoneNumber, role, addedAt }].
 *
 * @param store - Database store handle.
 * @param username - Local account username.
 * @returns Promise resolving to `{ phoneNumber: string; role: GateRole; addedAt: string }[]`.
 */
export async function userGates(store: Store, username: string): Promise<{ phoneNumber: string; role: GateRole; addedAt: string }[]> {
  return (await all<{ phone: string; role: GateRole; added_at: string }>(store, `SELECT a.phone, a.role, g.added_at FROM gate_access a
    JOIN managed_gates g ON g.phone = a.phone WHERE a.username = $1 AND g.verified = true ORDER BY g.added_at, a.phone`, [userKey(username)]))
    .map((row) => ({ phoneNumber: row.phone, role: row.role, addedAt: row.added_at }));
}

function formatResidentPhone(areaCode: string, phoneNumber: string): string {
  if (!phoneNumber.trim()) return '';
  const digits = `${areaCode}${phoneNumber}`.replace(/\D/g, '');
  if (!digits) return '';
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  return digits;
}

/**
 * Everyone with access to the gate, admins first.
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @returns Promise resolving to `GateUser[]`.
 */
export async function gateUsers(store: Store, phone: string): Promise<GateUser[]> {
  const phoneKey = phoneDigits(phone);
  const rows = await all<GateUserRow>(store,
    `SELECT a.username, u.email, u.pending_email, u.phone, u.password_hash = '!' AS invited, a.role, a.granted_by, a.granted_at, u.last_sign_in,
        a.sso_provider_id, a.sso_mode
      FROM gate_access a JOIN users u ON u.username = a.username WHERE a.phone = $1 ORDER BY a.role, a.username`, [phoneKey]);
  const usernames = rows.map((row) => row.username);
  const ssoByUser = new Map<string, string[]>();
  const passkeyByUser = new Map<string, number>();
  const biometricByUser = new Map<string, number>();
  const portalUnitsByUser = new Map<string, string[]>();
  const residentPhoneByCode = new Map<string, string>();
  if (usernames.length) {
    const [ids, passkeys, biometrics, portals] = await Promise.all([
      all<{ username: string; provider: string }>(store,
        'SELECT username, provider FROM user_identities WHERE username = ANY($1::text[]) ORDER BY provider', [usernames]),
      all<{ username: string; n: number }>(store,
        'SELECT username, COUNT(*)::int AS n FROM passkeys WHERE username = ANY($1::text[]) GROUP BY username', [usernames]),
      all<{ username: string; n: number }>(store,
        'SELECT username, COUNT(*)::int AS n FROM biometric_keys WHERE username = ANY($1::text[]) GROUP BY username', [usernames]),
      all<{ username: string; code: string }>(store,
        'SELECT username, code FROM resident_portal WHERE phone = $1 AND enabled = TRUE AND username = ANY($2::text[]) ORDER BY code', [phoneKey, usernames]),
    ]);
    for (const id of ids) {
      const list = ssoByUser.get(id.username) || [];
      if (!list.includes(id.provider)) list.push(id.provider);
      ssoByUser.set(id.username, list);
    }
    for (const row of passkeys) passkeyByUser.set(row.username, Number(row.n) || 0);
    for (const row of biometrics) biometricByUser.set(row.username, Number(row.n) || 0);
    for (const row of portals) {
      const list = portalUnitsByUser.get(row.username) || [];
      list.push(row.code);
      portalUnitsByUser.set(row.username, list);
    }
    const portalCodes = [...new Set(portals.map((row) => row.code))];
    if (portalCodes.length) {
      const residentRows = await all<{ directory_code: string; area_code: string; phone_number: string }>(store,
        `SELECT directory_code, area_code, phone_number FROM gate_residents
          WHERE phone = $1
            AND (
              directory_code = ANY($2::text[])
              OR COALESCE(NULLIF(ltrim(regexp_replace(directory_code, '[^0-9]', '', 'g'), '0'), ''), '0') = ANY($2::text[])
            )
          ORDER BY seq`,
        [phoneKey, portalCodes]);
      for (const res of residentRows) {
        const formatted = formatResidentPhone(res.area_code || '', res.phone_number || '');
        if (!formatted) continue;
        const key = noteKey(res.directory_code);
        if (key && !residentPhoneByCode.has(key)) residentPhoneByCode.set(key, formatted);
      }
    }
  }
  return rows.map((row) => {
    const portalUnits = portalUnitsByUser.get(row.username) || [];
    const linkedPhone = !row.phone
      ? portalUnits.map((code) => residentPhoneByCode.get(code) || '').find(Boolean) || ''
      : '';
    return {
      username: row.username, email: row.email || '', pendingEmail: row.pending_email || '', phone: row.phone || linkedPhone, invited: row.invited, role: row.role,
      grantedBy: row.granted_by, grantedAt: row.granted_at, lastSignIn: row.last_sign_in,
      ssoProviders: ssoByUser.get(row.username) || [],
      ssoProviderId: row.sso_provider_id ?? null,
      ssoMode: (row.sso_mode || 'off') as SsoAccessMode,
      passkeyCount: passkeyByUser.get(row.username) ?? 0,
      biometricKeyCount: biometricByUser.get(row.username) ?? 0,
      portalUnits,
    };
  });
}

/**
 * Gate admins who should receive Web Push / FCM gate alerts (push alerts enabled for `category`, or any category
 * when omitted, and at least one push subscription or FCM token).
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @param [category] - Specific alert category to filter by.
 * @returns Promise resolving to admin usernames.
 */
export async function pushAlertRecipients(store: Store, phone: string, category?: AlertCategory): Promise<string[]> {
  const rows = await all<{ username: string; notify_alerts: boolean; alert_prefs: unknown }>(store,
    `SELECT DISTINCT a.username, u.notify_alerts, u.alert_prefs FROM gate_access a
      JOIN users u ON u.username = a.username
      WHERE a.phone = $1 AND a.role = 'admin'
        AND (
          EXISTS (SELECT 1 FROM push_subscriptions p WHERE p.username = a.username)
          OR EXISTS (SELECT 1 FROM fcm_tokens f WHERE f.username = a.username)
        )`, [phoneDigits(phone)]);
  return rows
    .filter((row) => {
      const prefs = normalizeAlertPrefs(row.alert_prefs, row.notify_alerts);
      return category ? prefs[category].push : ALERT_CATEGORIES.some((cat) => prefs[cat].push);
    })
    .map((row) => row.username);
}

/**
 * Every user with access to `phone` (staff or resident) who has at least one registered Android FCM token.
 */
export async function fcmGateRecipients(store: Store, phone: string): Promise<string[]> {
  const rows = await all<{ username: string }>(store,
    `SELECT DISTINCT a.username FROM gate_access a
      WHERE a.phone = $1
        AND EXISTS (SELECT 1 FROM fcm_tokens f WHERE f.username = a.username)`,
    [phoneDigits(phone)]);
  return rows.map((row) => row.username);
}

/**
 * Shares the gate with an existing user (matched by username, confirmed email, or pending email).
 * 404 when there is no such user, 409 when they already have access.
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @param username - Local account username or email address.
 * @param role - Gate access role (`admin`, `editor`, or `readonly`).
 * @param by - Username of the user performing the action.
 * @returns Promise resolving to the matched account's canonical username.
 * @throws HTTP 400/404/409 error on invalid input or conflict.
 */
export async function grantAccess(store: Store, phone: string, username: string, role: unknown, by: string): Promise<string> {
  const phoneKey = phoneDigits(phone);
  const lookup = userKey(username);
  const checkedRole = checkRole(role);
  const found = lookup ? await one<{ username: string }>(store,
    'SELECT username FROM users WHERE username = $1 OR LOWER(email) = $1 OR LOWER(pending_email) = $1 LIMIT 1',
    [lookup]) : null;
  if (!found) throw httpError(`There is no user "${lookup}"`, 404);
  const name = found.username;
  const added = await run(store, `INSERT INTO gate_access (phone, username, role, granted_by, granted_at) VALUES ($1, $2, $3, $4, $5)
    ON CONFLICT (phone, username) DO UPDATE SET role = excluded.role, granted_by = excluded.granted_by, granted_at = excluded.granted_at
    WHERE gate_access.role = 'resident'`, [phoneKey, name, checkedRole, userKey(by), new Date().toISOString()]);
  if (!added) {
    const existing = await accessOf(store, phoneKey, name);
    throw httpError(`"${name}" already has access to this gate (${existing === 'admin' ? 'admin' : existing === 'editor' ? 'editor' : 'read only'})`, 409);
  }
  return name;
}

/**
 * Admins of the gate, locked until the transaction ends so two changes can't remove the last two admins at once.
 *
 * @param tx - Active database transaction store.
 * @param phone - Gate system phone number (digits or formatted).
 * @returns Promise resolving to the operation result.
 */
const lockedAdmins = async (tx: Store, phone: string) => {
  await one(tx, 'SELECT 1 AS x FROM managed_gates WHERE phone = $1 FOR UPDATE', [phone]);
  return (await all<{ username: string }>(tx, "SELECT username FROM gate_access WHERE phone = $1 AND role = 'admin'", [phone])).map((row) => row.username);
};

/**
 * Set role. Preserves any existing `resident_portal` bindings when converting between `resident` and staff roles.
 * Assigning `'resident'` requires the user to already have an enabled `resident_portal` unit on this gate.
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @param username - Local account username.
 * @param role - Gate access role (`admin`, `editor`, `readonly`, or `resident` for linked portal users).
 */
export async function setRole(store: Store, phone: string, username: string, role: unknown): Promise<void> {
  const phoneKey = phoneDigits(phone);
  const name = userKey(username);
  const checkedRole: GateRole = role === 'resident' ? 'resident' : checkRole(role);
  await transaction(store, async (tx) => {
    const admins = await lockedAdmins(tx, phoneKey);
    if (checkedRole !== 'admin' && admins.length === 1 && admins[0] === name) throw httpError(LAST_ADMIN, 409);
    if (checkedRole === 'resident') {
      const hasPortal = Boolean(await one(tx,
        'SELECT 1 AS x FROM resident_portal WHERE phone = $1 AND username = $2 AND enabled = TRUE LIMIT 1',
        [phoneKey, name]));
      if (!hasPortal) {
        throw httpError('Role "resident" is only available for users with an enabled resident portal unit on this gate.', 400);
      }
    }
    const updated = checkedRole === 'resident'
      ? await run(tx, "UPDATE gate_access SET role = $3, sso_provider_id = NULL, sso_mode = 'off' WHERE phone = $1 AND username = $2", [phoneKey, name, checkedRole])
      : await run(tx, 'UPDATE gate_access SET role = $3 WHERE phone = $1 AND username = $2', [phoneKey, name, checkedRole]);
    if (!updated) {
      throw httpError(`"${name}" has no access to this gate`, 404);
    }
  });
}

/**
 * Takes the user off the gate (also how a user leaves a gate).
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @param username - Local account username.
 */
export async function revokeAccess(
  store: Store,
  phone: string,
  username: string,
): Promise<{ portalDeactivated: boolean; userDeleted: boolean }> {
  const phoneKey = phoneDigits(phone);
  const name = userKey(username);
  return transaction(store, async (tx) => {
    const admins = await lockedAdmins(tx, phoneKey);
    if (admins.length === 1 && admins[0] === name) throw httpError(LAST_ADMIN, 409);
    const accessRow = await one<{ role: GateRole }>(tx, 'SELECT role FROM gate_access WHERE phone = $1 AND username = $2', [phoneKey, name]);
    const prevRole = accessRow?.role ?? null;
    const hadPortal = Boolean(await one(tx, 'SELECT 1 AS x FROM resident_portal WHERE phone = $1 AND username = $2 LIMIT 1', [phoneKey, name]));
    if (!await run(tx, 'DELETE FROM gate_access WHERE phone = $1 AND username = $2', [phoneKey, name])) {
      throw httpError(`"${name}" has no access to this gate`, 404);
    }
    const portalCleared = await run(tx, 'UPDATE resident_portal SET enabled = FALSE, username = NULL WHERE phone = $1 AND username = $2', [phoneKey, name]);
    await run(tx, 'UPDATE sessions SET gate = NULL WHERE username = $1 AND gate = $2', [name, phoneKey]);
    let userDeleted = false;
    if (prevRole === 'resident' || hadPortal || portalCleared > 0) {
      const anyAccess = await one(tx, 'SELECT 1 AS x FROM gate_access WHERE username = $1 LIMIT 1', [name]);
      const anyPortal = await one(tx, 'SELECT 1 AS x FROM resident_portal WHERE username = $1 AND enabled = TRUE LIMIT 1', [name]);
      if (!anyAccess && !anyPortal) {
        await deleteUserCompletely(tx, name);
        userDeleted = true;
      }
    }
    return { portalDeactivated: portalCleared > 0, userDeleted };
  });
}

/**
 * Makes the user admin of every gate that has no admin (the first account, and the CLI's create-admin). Returns
 * the phone numbers.
 *
 * @param store - Database store handle.
 * @param username - Local account username.
 * @returns Promise resolving to `string[]`.
 */
export async function adoptAdminlessGates(store: Store, username: string): Promise<string[]> {
  const name = userKey(username);
  const now = new Date().toISOString();
  return transaction(store, async (tx) => {
    const phones = (await all<{ phone: string }>(tx, `SELECT phone FROM managed_gates g WHERE g.verified = true AND NOT EXISTS
      (SELECT 1 FROM gate_access a WHERE a.phone = g.phone AND a.role = 'admin') ORDER BY phone FOR UPDATE`)).map((row) => row.phone);
    for (const phone of phones) {
      await run(tx, `INSERT INTO gate_access (phone, username, role, granted_by, granted_at) VALUES ($1, $2, 'admin', $2, $3)
        ON CONFLICT (phone, username) DO UPDATE SET role = 'admin'`, [phone, name, now]);
    }
    return phones;
  });
}

/**
 * True when the user has no staff role (`admin`, `editor`, or `readonly`) on any gate (i.e., resident-only account).
 *
 * @param store - Database store handle.
 * @param username - Local account username.
 * @returns Promise resolving to `boolean`.
 */
export async function isResidentOnlyUser(store: Store, username: string): Promise<boolean> {
  const name = userKey(username);
  const staff = await one(store, "SELECT 1 AS x FROM gate_access WHERE username = $1 AND role IN ('admin', 'editor', 'readonly') LIMIT 1", [name]);
  if (staff) return false;
  const res = await one(store, "SELECT 1 AS x FROM gate_access WHERE username = $1 AND role = 'resident' LIMIT 1", [name]);
  return Boolean(res);
}

/**
 * Tables with rows about one gate, keyed by its phone number (see db.ts). Child tables referencing
 * managed_gates come before managed_gates so each table reports its own deleted row count.
 */
const GATE_TABLES = ['gate_access', 'gate_sso_providers', 'api_keys', 'prefs', 'history', 'schedules', 'cameras', 'snapshots', 'notes',
  'tx_history', 'tx_pulls', 'gate_files', 'gate_residents', 'gate_cards', 'gate_settings', 'gate_state', 'gate_working',
  'relay_timers', 'gate_pull_archive', 'webhook_deliveries', 'webhooks',
  'resident_portal', 'portal_events', 'resident_code_rerolls', 'resident_requests', 'suspicious_reports', 'gate_logos', 'gate_domains',
  'gate_email_settings', 'managed_gates'];

/**
 * Deletes every row about the gate, in one transaction: the gate itself, everyone's access to it and its API keys, prefs,
 * history, schedules, camera settings, snapshot log, notes, transaction history, board files and the tables decoded
 * from them; sessions that had it open close it. Returns the rows removed per table.
 *
 * @param store - Database store handle.
 * @param phoneNumber - Gate system phone number (digits or formatted).
 * @returns Promise resolving to `Record<string, number>`.
 * @throws HTTP 400 error on invalid input or conflict.
 */
export async function deleteGateData(store: Store, phoneNumber: string): Promise<Record<string, number>> {
  const phoneKey = phoneDigits(phoneNumber);
  if (!phoneKey) throw httpError('Gate phone number required');
  const removed: Record<string, number> = {};
  await transaction(store, async (tx) => {
    removed.user_identities = await run(tx,
      'DELETE FROM user_identities WHERE provider IN (SELECT id FROM gate_sso_providers WHERE phone = $1)',
      [phoneKey]);
    for (const table of GATE_TABLES) removed[table] = await run(tx, `DELETE FROM ${table} WHERE phone = $1`, [phoneKey]);
    await run(tx, 'UPDATE sessions SET gate = NULL WHERE gate = $1', [phoneKey]);
  });
  return removed;
}
