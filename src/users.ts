/**
 * @module src/users
 *
 * Local accounts and their sign-in sessions (tables users and sessions, see db.ts). Usernames and emails are
 * case-insensitive (stored lower case) and unique. Passwords are kept as scrypt hashes; nobody can read or set
 * another user's password from the web (the CLI's reset-password is for whoever runs the server). Sessions are
 * random tokens kept as SHA-256 hashes, so a copy of the database can't be used to sign in.
 */
import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { parsePhoneNumberFromString } from 'libphonenumber-js';
import { addEvent } from './audit.ts';
import { all, one, phoneDigits, run, transaction, type Store } from './db.ts';
import { httpError } from './errors.ts';
import { bodyInt, bodyText, checkEmail, toText, userKey } from './text.ts';
export { checkEmail, userKey };
import { PASSWORD_MIN } from './shared.ts';
import type { AlertCategory, AlertChannelPref, AlertPrefs, SessionAuthClass } from './types.ts';

export type { AlertCategory, AlertChannelPref, AlertPrefs, SessionAuthClass };

export const ALERT_CATEGORIES: readonly AlertCategory[] = [
  'gateFailures',
  'suspiciousReports',
  'residentRequests',
  'residentChanges',
  'repeatedDenied',
  'adminAudit',
] as const;

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  Boolean(v && typeof v === 'object' && !Array.isArray(v));

/**
 * Normalizes per-category email/push alert preferences.
 * When a category is omitted: `adminAudit` defaults to `{ email: false, push: false }`;
 * all other 5 categories default to `{ email: notifyAlerts, push: notifyAlerts }`.
 */
export function normalizeAlertPrefs(raw: unknown, notifyAlerts: boolean): AlertPrefs {
  const src = isPlainObject(raw) ? raw : {};
  const fallback = Boolean(notifyAlerts);
  const out = {} as AlertPrefs;
  for (const cat of ALERT_CATEGORIES) {
    const def = cat === 'adminAudit' ? false : fallback;
    const entry = isPlainObject(src[cat]) ? src[cat] : null;
    out[cat] = {
      email: typeof entry?.email === 'boolean' ? entry.email : def,
      push: typeof entry?.push === 'boolean' ? entry.push : def,
    };
  }
  return out;
}

const PASSWORD_MAX = 200;
const SCRYPT = { N: 32768, r: 8, p: 1, keylen: 64 };
const scrypt = promisify(crypto.scrypt) as (
  password: string,
  salt: Buffer,
  len: number,
  options: crypto.ScryptOptions,
) => Promise<Buffer>;

/**
 * email: the verified address ('' none); pendingEmail: an address waiting for its confirmation link. phone: E.164
 * ('' none; not verified). invited: the
 * account was created with an email invitation that hasn't been accepted yet (it has no password). hasPassword: it has a
 * password (accounts created or accepted through single sign-on have none until they set one with a reset link).
 */
export interface User {
  username: string;
  email: string;
  pendingEmail: string;
  phone: string;
  dark: boolean;
  mustChangePassword: boolean;
  notifyAccess: boolean;
  notifyAlerts: boolean;
  alertPrefs: AlertPrefs;
  hiddenRelays: Record<string, number[]>;
  invited: boolean;
  hasPassword: boolean;
  isServerAdmin: boolean;
  createdAt: string;
  createdBy: string;
  lastSignIn: string | null;
  signIns: number;
  resetAt: string | null; // the last password reset by email link
}
interface UserRow {
  username: string;
  password_hash: string;
  email: string | null;
  pending_email: string | null;
  phone: string | null;
  dark: boolean;
  must_change: boolean;
  notify_access: boolean;
  notify_alerts: boolean;
  alert_prefs?: unknown;
  hidden_relays?: Record<string, unknown> | null;
  is_server_admin?: boolean;
  created_at: string;
  created_by: string;
  last_sign_in: string | null;
  sign_ins: number;
  reset_at: string | null;
}
/**
 * The password hash of an invited account that hasn't chosen a password yet: nothing can match it.
 * The password hash of an account that signs in with single sign-on and has no password: nothing can match it either.
 */
const SSO_ONLY = '!sso';
const hasPasswordHash = (hash: string): boolean => hash !== NO_PASSWORD && hash !== SSO_ONLY;
const NO_PASSWORD = '!';

/**
 * User key.
 *
 * @param user - Local account username (or actor name for audit logs).
 * @returns `string` result.
 */
function normalizeGateRelayMap(raw: unknown): Record<string, number[]> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, number[]> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const phone = String(k).replace(/\D/g, '');
    if (!phone || !Array.isArray(v)) continue;
    const list = [
      ...new Set(
        v.filter(
          (n): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= 18,
        ),
      ),
    ].sort((a, b) => a - b);
    if (list.length) out[phone] = list;
  }
  return out;
}

const fromRow = (row: UserRow): User => ({
  username: row.username,
  email: row.email || '',
  pendingEmail: row.pending_email || '',
  phone: row.phone || '',
  dark: row.dark,
  mustChangePassword: row.must_change,
  notifyAccess: row.notify_access,
  notifyAlerts: row.notify_alerts,
  alertPrefs: normalizeAlertPrefs(row.alert_prefs, row.notify_alerts),
  hiddenRelays: normalizeGateRelayMap(row.hidden_relays),
  invited: row.password_hash === NO_PASSWORD,
  hasPassword: hasPasswordHash(row.password_hash),
  isServerAdmin: Boolean(row.is_server_admin),
  createdAt: row.created_at,
  createdBy: row.created_by,
  lastSignIn: row.last_sign_in,
  signIns: row.sign_ins,
  resetAt: row.reset_at ? new Date(row.reset_at).toISOString() : null,
});

/**
 * 3-32 letters, digits, '.', '_' or '-', starting with a letter or digit; returned lower case.
 *
 * @param given - Unvalidated caller input.
 * @returns `string` result.
 * @throws HTTP 400 error on invalid input or conflict.
 */
export function checkUsername(given: unknown): string {
  const name = userKey(given);
  if (!/^[a-z0-9][a-z0-9._-]{2,31}$/.test(name)) {
    throw httpError(
      'Username must be 3-32 letters, digits, dots, dashes or underscores, starting with a letter or digit',
    );
  }
  return name;
}

export function checkPassword(password: unknown): string {
  const text = bodyText(password, 'password');
  if (text.length < PASSWORD_MIN)
    throw httpError(`Password must be at least ${PASSWORD_MIN} characters`);
  if (text.length > PASSWORD_MAX)
    throw httpError(`Password must be at most ${PASSWORD_MAX} characters`);
  return text;
}

/**
 * The user's phone number in international form (E.164: + country code and digits), or '' for none.
 * Validated and normalized via libphonenumber-js; numbers without a leading + default to US/Canada (+1).
 */
export function checkUserPhone(given: unknown): string {
  const raw = bodyText(given, 'phone').trim();
  if (!raw) return '';
  if (!/^\+?[\d\s().-]+$/.test(raw)) {
    throw httpError(
      'A phone number may only have digits, spaces, dashes, brackets and a leading +',
    );
  }
  const parsed = parsePhoneNumberFromString(raw, raw.startsWith('+') ? undefined : 'US');
  if (!parsed || !parsed.isPossible()) {
    throw httpError(
      'Enter a 10-digit US/Canada number, or + and the country code (for example +44 20 7946 0958)',
    );
  }
  return parsed.number;
}

// scrypt$N$r$p$salt$hash (base64).
async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(16);
  const { N, r, p, keylen } = SCRYPT;
  const hash = await scrypt(password, salt, keylen, { N, r, p, maxmem: 128 * N * r * 2 });
  return ['scrypt', N, r, p, salt.toString('base64'), hash.toString('base64')].join('$');
}

async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [kind, n, r, p, salt, hash] = String(stored).split('$');
  if (kind !== 'scrypt' || !salt || !hash) return false;
  const want = Buffer.from(hash, 'base64');
  const got = await scrypt(password, Buffer.from(salt, 'base64'), want.length, {
    N: Number(n),
    r: Number(r),
    p: Number(p),
    maxmem: 128 * Number(n) * Number(r) * 2,
  });
  return crypto.timingSafeEqual(got, want);
}
/** Compared against when the username is unknown, so a wrong username takes as long as a wrong password. */
const DUMMY_HASH = hashPassword(crypto.randomBytes(16).toString('hex'));

export async function userCount(store: Store): Promise<number> {
  const row = await one<{ n: number }>(store, 'SELECT COUNT(*) AS n FROM users');
  return Number(row?.n ?? 0);
}

/**
 * Get user.
 *
 * @param store - Database store handle.
 * @param username - Local account username.
 * @returns Promise resolving to `User | null`.
 */
export async function getUser(store: Store, username: string): Promise<User | null> {
  const row = await one<UserRow>(store, 'SELECT * FROM users WHERE username = $1', [
    userKey(username),
  ]);
  return row ? fromRow(row) : null;
}

const emailTaken = async (store: Store, email: string, except = '') =>
  Boolean(
    email &&
    (await one(store, 'SELECT 1 AS x FROM users WHERE LOWER(email) = $1 AND username <> $2', [
      email,
      except,
    ])),
  );

/**
 * Drops the "choose a new password" requirement (the account can't use a password: a linked provider turns them off).
 *
 * @param store - Database store handle.
 * @param username - Local account username.
 */
export async function clearMustChangePassword(store: Store, username: string): Promise<void> {
  await run(store, 'UPDATE users SET must_change = false WHERE username = $1', [userKey(username)]);
}

/**
 * Creates an account. The email given starts unconfirmed (pendingEmail). mustChangePassword: the password was set by
 * someone else (a gate admin or the CLI), so the user picks their own at the next sign-in. invite: no password yet;
 * the user sets one through their invitation link (acceptInvite). Throws 409 when the username or email is taken.
 */
interface CreateUserParams {
  username: unknown;
  password?: unknown;
  email?: unknown;
  createdBy: string;
  mustChangePassword?: boolean;
  invite?: boolean;
  isServerAdmin?: boolean;
}
export async function createUser(
  store: Store,
  {
    username,
    password,
    email = '',
    createdBy,
    mustChangePassword = true,
    invite = false,
    isServerAdmin,
  }: CreateUserParams,
): Promise<User> {
  const name = checkUsername(username);
  const mail = checkEmail(email);
  if (invite && !mail) throw httpError('An invitation needs an email address');
  const hash = invite ? NO_PASSWORD : await hashPassword(checkPassword(password));
  const creator = userKey(createdBy);
  if (await getUser(store, name)) throw httpError(`The username "${name}" is already taken`, 409);
  if (await emailTaken(store, mail))
    throw httpError('That email address is already used by another account', 409);
  const grantServerAdmin = isServerAdmin === true;
  const added = await run(
    store,
    `INSERT INTO users (username, password_hash, pending_email, dark, must_change, created_at, created_by, sign_ins, is_server_admin)
    VALUES ($1, $2, $3, false, $4, $5, $6, 0, $7) ON CONFLICT (username) DO NOTHING`,
    [
      name,
      hash,
      mail || null,
      invite ? false : mustChangePassword,
      new Date().toISOString(),
      creator,
      grantServerAdmin,
    ],
  );
  if (!added) throw httpError(`The username "${name}" is already taken`, 409); // created at the same moment
  const created = await getUser(store, name);
  if (!created) throw new Error(`Failed to load created user "${name}"`);
  return created;
}

/** Lists all server administrator accounts ordered by username. */
export async function listServerAdmins(store: Store): Promise<User[]> {
  const rows = await all<UserRow>(
    store,
    'SELECT * FROM users WHERE is_server_admin = true ORDER BY username',
  );
  return rows.map(fromRow);
}

/** Grants or revokes `is_server_admin`, refusing to revoke the last remaining server administrator. */
export async function setServerAdmin(
  store: Store,
  username: string,
  isServerAdmin: boolean,
): Promise<User> {
  const name = userKey(username);
  return transaction(store, async (tx) => {
    const locked = await all<{ username: string; is_server_admin: boolean }>(
      tx,
      'SELECT username, is_server_admin FROM users WHERE is_server_admin = true OR username = $1 ORDER BY username FOR UPDATE',
      [name],
    );
    const target = locked.find((r) => r.username === name);
    if (!target) throw httpError(`There is no user "${name}"`, 404);
    if (!isServerAdmin && target.is_server_admin) {
      const serverAdmins = locked.filter((r) => r.is_server_admin);
      if (serverAdmins.length <= 1) {
        throw httpError('Cannot revoke the last server administrator.', 409, 'LAST_SERVER_ADMIN');
      }
    }
    await run(tx, 'UPDATE users SET is_server_admin = $2 WHERE username = $1', [
      name,
      isServerAdmin,
    ]);
    const updated = await getUser(tx, name);
    if (!updated) throw new Error(`Failed to load user "${name}"`);
    return updated;
  });
}

/**
 * Sets the password of an invited account and confirms its email (the invitation went to it). Returns the user.
 *
 * @param store - Database store handle.
 * @param username - Local account username.
 * @param password - Plain-text password.
 * @returns Promise resolving to `User`.
 */
export async function acceptInvite(
  store: Store,
  username: string,
  password: unknown,
  expectedEmail = '',
): Promise<User> {
  const name = userKey(username);
  const hash = await hashPassword(checkPassword(password));
  return takeInvite(store, name, hash, expectedEmail);
}
// Sets the password hash only while it still has none (single UPDATE so concurrent accepts can't both win).
async function takeInvite(
  store: Store,
  name: string,
  hash: string,
  expectedEmail = '',
): Promise<User> {
  return transaction(store, async (tx) => {
    const row = await one<{ pending_email: string | null }>(
      tx,
      'UPDATE users SET password_hash = $2, must_change = false WHERE username = $1 AND password_hash = $3 RETURNING pending_email',
      [name, hash, NO_PASSWORD],
    );
    if (!row) throw httpError('This invitation was already used. Sign in instead.', 409);
    const expected = userKey(expectedEmail);
    const mail =
      row.pending_email && (!expected || expected === row.pending_email) ? row.pending_email : null;
    if (mail && !(await emailTaken(tx, mail, name))) await confirmEmail(tx, name, mail);
    const accepted = await getUser(tx, name);
    if (!accepted) throw new Error(`Failed to load invited user "${name}"`);
    return accepted;
  });
}

/**
 * Accepts an invitation through single sign-on: the account gets no password (it signs in with SSO) and its email, which
 * the invitation went to, is confirmed. Returns the user; 409 when the invitation was already used.
 *
 * @param store - Database store handle.
 * @param username - Local account username.
 * @param [expectedEmail] - Optional invited email from the token to verify against `pending_email`.
 * @returns Promise resolving to `User`.
 */
export async function acceptInviteWithSso(
  store: Store,
  username: string,
  expectedEmail = '',
): Promise<User> {
  return takeInvite(store, userKey(username), SSO_ONLY, expectedEmail);
}

/**
 * Creates an account for someone signing in with single sign-on (no password; email confirmed by the provider). The
 * username comes from the email's part before @, made valid and unique (smith.j, smith.j-2, …). 409 when the email
 * belongs to another account.
 *
 * @param store - Database store handle.
 * @param options - Options object.
 * @param options.email - Email address.
 * @param options.createdBy - Username of the creator.
 * @returns Promise resolving to `User`.
 * @throws HTTP 400/409 error on invalid input or conflict.
 */
/** Normalizes an email local-part into a valid 3–28 character username base, appending `-{attempt}` safely within 32 chars. */
function usernameCandidate(email: string, attempt: number): string {
  let base = (email.split('@')[0] ?? '')
    .replace(/[^a-z0-9._-]+/g, '.')
    .replace(/^[^a-z0-9]+/, '')
    .slice(0, 28)
    .replace(/[._-]+$/, '');
  if (base.length < 3) base = `${base || 'user'}${'000'.slice(base.length)}`.slice(0, 28);
  if (attempt === 1) return base;
  const suffix = `-${attempt}`;
  return `${base.slice(0, Math.max(3, 32 - suffix.length))}${suffix}`;
}

export async function createSsoUser(
  store: Store,
  { email, createdBy }: { email: unknown; createdBy: string },
): Promise<User> {
  const mail = checkEmail(email);
  if (!mail) throw httpError('An email address is needed');
  if (await emailTaken(store, mail))
    throw httpError('That email address is already used by another account', 409);
  for (;;) {
    const name = await uniqueUsernameForEmail(store, mail);
    const added = await run(
      store,
      `INSERT INTO users (username, password_hash, email, dark, must_change, created_at, created_by, sign_ins)
      VALUES ($1, $2, $3, false, false, $4, $5, 0) ON CONFLICT (username) DO NOTHING`,
      [name, SSO_ONLY, mail, new Date().toISOString(), userKey(createdBy)],
    );
    if (added) {
      const created = await getUser(store, name);
      if (!created) throw new Error(`Failed to load created SSO user "${name}"`);
      return created;
    }
  }
}

/**
 * Makes `address` the user's confirmed email, if it is still their pending one and no other account has confirmed
 * it meanwhile. Throws 409 when taken, 400 when no longer pending.
 */
export async function confirmEmail(store: Store, username: string, address: string): Promise<User> {
  const name = userKey(username);
  const mail = userKey(address);
  await transaction(store, async (tx) => {
    const row = await one<{ pending_email: string | null }>(
      tx,
      'SELECT pending_email FROM users WHERE username = $1 FOR UPDATE',
      [name],
    );
    if (!row || row.pending_email !== mail)
      throw httpError('This link is for an address that is no longer waiting to be confirmed');
    if (await emailTaken(tx, mail, name))
      throw httpError('That email address is already used by another account', 409);
    await run(tx, 'UPDATE users SET email = $2, pending_email = NULL WHERE username = $1', [
      name,
      mail,
    ]);
    await run(tx, "DELETE FROM email_tokens WHERE username = $1 AND kind = 'reset'", [name]); // links sent to the old address
  });
  const updated = await getUser(store, name);
  if (!updated) throw new Error(`Failed to load user "${name}" after email confirmation`);
  return updated;
}

/**
 * The account for a password reset: by username or confirmed email; null when there is none, or it has no confirmed email.
 *
 * @param store - Database store handle.
 * @param identifier - `unknown` value.
 * @returns Promise resolving to `User | null`.
 */
export async function userForReset(store: Store, identifier: unknown): Promise<User | null> {
  const id = userKey(identifier);
  if (!id) return null;
  const row = await one<UserRow>(
    store,
    'SELECT * FROM users WHERE (username = $1 OR email = $1) AND email IS NOT NULL',
    [id],
  );
  return row && row.password_hash !== NO_PASSWORD ? fromRow(row) : null;
}

/**
 * The accounts that should get this gate's email alerts: its admins with a confirmed email and email alerts on
 * for `category` (or any category when `category` is omitted).
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @param [category] - Specific alert category to filter by.
 * @returns Promise resolving to `{ username: string; email: string }[]`.
 */
export async function alertRecipients(
  store: Store,
  phone: string,
  category?: AlertCategory,
): Promise<{ username: string; email: string }[]> {
  const rows = await all<{
    username: string;
    email: string;
    notify_alerts: boolean;
    alert_prefs: unknown;
  }>(
    store,
    `SELECT u.username, u.email, u.notify_alerts, u.alert_prefs FROM gate_access a JOIN users u ON u.username = a.username
      WHERE a.phone = $1 AND a.role = 'admin' AND u.email IS NOT NULL`,
    [phoneDigits(phone)],
  );
  return rows
    .filter((row) => {
      const prefs = normalizeAlertPrefs(row.alert_prefs, row.notify_alerts);
      return category ? prefs[category].email : ALERT_CATEGORIES.some((cat) => prefs[cat].email);
    })
    .map(({ username, email }) => ({ username, email }));
}

/**
 * The user when the password is right (and records the sign-in), else null. refuse: asked before the password is
 * checked; when it returns a reason, the password counts as wrong (null, like any wrong password, so the answer doesn't
 * tell whether the password was right).
 *
 * @param store - Database store handle.
 * @param username - Local account username.
 * @param password - Plain-text password.
 * @param [refuse] - Asked before the password is checked.
 * @returns Promise resolving to `User | null`.
 */
export async function authenticate(
  store: Store,
  username: string,
  password: unknown,
  refuse?: (name: string) => Promise<string | null>,
): Promise<User | null> {
  const row = await one<UserRow>(
    store,
    'SELECT * FROM users WHERE username = $1 OR (email = $1 AND email IS NOT NULL)',
    [userKey(username)],
  );
  /**
   * An account whose password sign-in is refused is checked against the dummy hash too, so the answer is the same
   * whether or not the old password was right.
   */
  const why = row && refuse ? await refuse(row.username) : null;
  const usable = row && !why && hasPasswordHash(row.password_hash);
  const ok =
    (await verifyPassword(toText(password), usable ? row.password_hash : await DUMMY_HASH)) &&
    usable;
  if (!row || !ok) return null;
  await recordSignIn(store, row.username);
  return getUser(store, row.username);
}

/**
 * Counts a sign-in (password or passkey).
 *
 * @param store - Database store handle.
 * @param username - Local account username.
 */
export async function recordSignIn(store: Store, username: string): Promise<void> {
  await run(
    store,
    'UPDATE users SET last_sign_in = $2, sign_ins = sign_ins + 1 WHERE username = $1',
    [userKey(username), new Date().toISOString()],
  );
}

/**
 * Finds an existing active account by its confirmed email address (case-insensitive).
 * Ignores unverified `pending_email` and unaccepted invited accounts (`M-03`).
 *
 * @param store - Database store handle.
 * @param email - Email address.
 * @returns Promise resolving to `User | null`.
 */
export async function findUserByEmail(store: Store, email: string): Promise<User | null> {
  const mail = userKey(email);
  if (!mail) return null;
  const row = await one<UserRow>(
    store,
    'SELECT * FROM users WHERE email = $1 AND email IS NOT NULL AND password_hash <> $2 LIMIT 1',
    [mail, NO_PASSWORD],
  );
  return row ? fromRow(row) : null;
}

/**
 * Generates an unused local username derived from an email address (e.g. `jane.smith`, `jane.smith-2`).
 */
export async function uniqueUsernameForEmail(store: Store, email: string): Promise<string> {
  const mail = checkEmail(email);
  if (!mail) throw httpError('An email address is needed');
  for (let i = 1; ; i++) {
    const candidate = usernameCandidate(mail, i);
    if (!(await getUser(store, candidate))) return candidate;
  }
}

/**
 * Acquires the global OAuth owner lock (`FOR NO KEY UPDATE`) on `users(username)` inside an active transaction.
 * Returns `false` when the user row does not exist.
 */
export async function lockOAuthOwner(tx: Store, username: string): Promise<boolean> {
  const name = userKey(username);
  if (!name) return false;
  return Boolean(
    await one(tx, 'SELECT 1 FROM users WHERE username = $1 FOR NO KEY UPDATE', [name]),
  );
}

/**
 * Re-reads bound session step-up proof under the owner lock. Call after `lockOAuthOwner`.
 * Returns `null` when the session is missing or expired (`expires_at IS NULL` counts as unexpired).
 */
export async function readSessionStepUp(
  tx: Store,
  params: {
    username: string;
    sessionHash: string;
    authClass: SessionAuthClass;
    stepUpMs: number;
    nowMs: number;
  },
): Promise<{ strongAt: string | null; stepUpFresh: boolean } | null> {
  const sessionRow = await one<{
    strong_at: string | Date | null;
    password_step_up_until: string | Date | null;
    expires_at: string | Date | null;
  }>(
    tx,
    'SELECT strong_at, password_step_up_until, expires_at FROM sessions WHERE token_hash = $1 AND username = $2',
    [params.sessionHash, params.username],
  );
  if (!sessionRow) return null;
  if (sessionRow.expires_at !== null && new Date(sessionRow.expires_at).getTime() <= params.nowMs) {
    return null;
  }
  const rawStrongMs = sessionRow.strong_at ? new Date(sessionRow.strong_at).getTime() : null;
  const strongFresh = rawStrongMs !== null && rawStrongMs + params.stepUpMs > params.nowMs;
  const strongAt =
    params.authClass === 'social_resident' || !strongFresh || rawStrongMs === null
      ? null
      : new Date(rawStrongMs).toISOString();
  const rawPwUntilMs = sessionRow.password_step_up_until
    ? new Date(sessionRow.password_step_up_until).getTime()
    : null;
  const stepUpFresh = strongAt !== null || (rawPwUntilMs !== null && rawPwUntilMs > params.nowMs);
  return { strongAt, stepUpFresh };
}

/**
 * Deletes a user's OAuth rows in global lock order: grants → auth codes → device codes → consents.
 * Leaves anonymous pending device authorizations untouched.
 */
export async function wipeUserOAuth(tx: Store, username: string): Promise<void> {
  const name = userKey(username);
  if (!name) return;
  await run(tx, 'DELETE FROM oauth_grants WHERE username = $1', [name]);
  await run(tx, 'DELETE FROM oauth_auth_codes WHERE username = $1', [name]);
  await run(tx, 'DELETE FROM oauth_device_codes WHERE username = $1', [name]);
  await run(tx, 'DELETE FROM oauth_consents WHERE username = $1', [name]);
}

/**
 * Permanently wipes a user account along with all sessions, passkeys, push subscriptions, email tokens,
 * SSO identities, and resident requests (used when revoking a resident-only account with no remaining access).
 *
 * @param store - Database store handle (or active transaction).
 * @param username - Local account username.
 */
export async function deleteUserCompletely(store: Store, username: string): Promise<void> {
  const name = userKey(username);
  if (!name) return;
  await transaction(store, async (tx) => {
    const locked = await one<{ username: string }>(
      tx,
      'SELECT username FROM users WHERE username = $1 FOR UPDATE',
      [name],
    );
    if (!locked) return;
    await run(
      tx,
      `UPDATE gate_share_invites
       SET status = 'revoked', responded_at = now(), invited_by_user = NULL
       WHERE status = 'pending' AND invited_by_user = $1`,
      [name],
    );
    await wipeUserOAuth(tx, name);
    // Remaining child tables cascade via ON DELETE CASCADE on users(username).
    await run(tx, 'DELETE FROM users WHERE username = $1', [name]);
  });
}

/**
 * Self-service account deletion (`R-7=B`, `A4-04`).
 * Locks `managed_gates` -> `resident_portal` -> `users` in global canonical order, refuses if caller is
 * the sole admin of any gate (`LAST_GATE_ADMIN`) or sole server admin (`LAST_SERVER_ADMIN`), disables and
 * clears caller's `resident_portal` bindings, revokes pending invites they sent, and deletes the user.
 */
export async function deleteSelfAccount(store: Store, username: string): Promise<void> {
  const name = userKey(username);
  if (!name) throw httpError('Account not found', 404);
  for (let attempt = 0; attempt < 3; attempt++) {
    const retried = await transaction(store, async (tx): Promise<boolean> => {
      const accessGates = await all<{ phone: string; role: string }>(
        tx,
        'SELECT phone, role FROM gate_access WHERE username = $1',
        [name],
      );
      const portalGates = await all<{ phone: string }>(
        tx,
        'SELECT DISTINCT phone FROM resident_portal WHERE username = $1',
        [name],
      );
      const adminPhoneSet = new Set(
        accessGates.filter((r) => r.role === 'admin').map((r) => r.phone),
      );
      const allPhones = [
        ...new Set([...accessGates.map((r) => r.phone), ...portalGates.map((r) => r.phone)]),
      ].sort();
      const lockedPhoneSet = new Set<string>();

      // 1. managed_gates in ascending phone order (FOR UPDATE for admin gates, FOR KEY SHARE for all others)
      // so history FK locks taken by addEvent never follow the users lock.
      for (const phone of allPhones) {
        const locked = adminPhoneSet.has(phone)
          ? await one(tx, 'SELECT 1 AS x FROM managed_gates WHERE phone = $1 FOR UPDATE', [phone])
          : await one(tx, 'SELECT 1 AS x FROM managed_gates WHERE phone = $1 FOR KEY SHARE', [
              phone,
            ]);
        if (locked) lockedPhoneSet.add(phone);
      }

      // 2. resident_portal in (phone, code) order FOR UPDATE, restricted to gates locked in step 1
      // so a racing portal-only gate cannot enter lockedPortalSet without a managed_gates lock.
      const portalRows = lockedPhoneSet.size
        ? await all<{ phone: string; code: string }>(
            tx,
            'SELECT phone, code FROM resident_portal WHERE username = $1 AND phone = ANY($2::text[]) ORDER BY phone, code FOR UPDATE',
            [name, [...lockedPhoneSet]],
          )
        : [];
      const lockedPortalSet = new Set(portalRows.map((r) => `${r.phone}:${r.code}`));

      // 3. users (caller + all server admins) in ascending username order FOR UPDATE
      const lockedUsers = await all<{ username: string; is_server_admin: boolean }>(
        tx,
        'SELECT username, is_server_admin FROM users WHERE is_server_admin = true OR username = $1 ORDER BY username FOR UPDATE',
        [name],
      );
      const self = lockedUsers.find((u) => u.username === name);
      if (!self) throw httpError('Account not found', 404);

      // Re-read all gate_access and portal bindings under the user lock; retry if any new gate or slot appeared.
      const currentAccessGates = await all<{ phone: string; role: string }>(
        tx,
        'SELECT phone, role FROM gate_access WHERE username = $1 ORDER BY phone',
        [name],
      );
      const currentPortalRows = await all<{ phone: string; code: string }>(
        tx,
        'SELECT phone, code FROM resident_portal WHERE username = $1 ORDER BY phone, code',
        [name],
      );
      if (
        currentAccessGates.some(
          (r) =>
            !lockedPhoneSet.has(r.phone) || (r.role === 'admin' && !adminPhoneSet.has(r.phone)),
        ) ||
        currentPortalRows.some((r) => !lockedPortalSet.has(`${r.phone}:${r.code}`))
      ) {
        return true;
      }

      // Re-check sole gate admin under lock.
      for (const { phone, role } of currentAccessGates) {
        if (role !== 'admin') continue;
        const admins = await all<{ username: string }>(
          tx,
          "SELECT username FROM gate_access WHERE phone = $1 AND role = 'admin'",
          [phone],
        );
        if (admins.length === 1 && admins[0]?.username === name) {
          throw httpError(
            'You are the only administrator of a gate. Transfer administration before deleting your account.',
            409,
            'LAST_GATE_ADMIN',
          );
        }
      }

      // Re-check sole server admin under lock.
      if (self.is_server_admin) {
        const serverAdmins = lockedUsers.filter((u) => u.is_server_admin);
        if (serverAdmins.length <= 1) {
          throw httpError(
            'You are the only server administrator. Promote another server administrator before deleting your account.',
            409,
            'LAST_SERVER_ADMIN',
          );
        }
      }

      const disabledPortalGates = [...new Set(currentPortalRows.map((r) => r.phone))].sort();
      const portalSet = new Set(disabledPortalGates);
      const affectedGates = [
        ...new Set([...currentAccessGates.map((r) => r.phone), ...disabledPortalGates]),
      ].sort();

      const now = new Date().toISOString();
      if (currentPortalRows.length > 0) {
        await run(
          tx,
          "UPDATE resident_portal SET enabled = FALSE, username = NULL, email = '', updated_by = $2, updated_at = $3 WHERE username = $1",
          [name, name, now],
        );
      }

      await deleteUserCompletely(tx, name);
      for (const phone of affectedGates) {
        await addEvent(tx, phone, {
          user: name,
          action: 'access',
          summary: portalSet.has(phone)
            ? `${name} deleted their account (portal deactivated)`
            : `${name} deleted their account`,
        });
      }
      return false;
    });
    if (!retried) return;
  }
  throw httpError(
    'Your account access changed while deleting. Please try again.',
    409,
    'ACCOUNT_ACCESS_CHANGED',
  );
}

/** True when `password` matches the user's current password. */
export async function checkOwnPassword(
  store: Store,
  username: string,
  password: unknown,
): Promise<boolean> {
  const row = await one<UserRow>(store, 'SELECT * FROM users WHERE username = $1', [
    userKey(username),
  ]);
  return row ? verifyPassword(toText(password), row.password_hash) : false;
}

/**
 * Sets a new password and ends the user's other sessions (keepSession: the token hash to keep, or none).
 * mustChange: true when someone else set it (the CLI).
 *
 * @param store - Database store handle.
 * @param username - Local account username.
 * @param password - Plain-text password.
 * @param [options] - Options object.
 * @param [options.mustChange] - When `true`, require a password change on next sign-in (admin/CLI reset).
 * @param [options.keepSession] - The token hash to keep, or none.
 * @param [options.byEmail] - Whether the reset came from an email link (updates `reset_at`).
 */
export async function setPassword(
  store: Store,
  username: string,
  password: unknown,
  {
    mustChange = false,
    keepSession = '',
    byEmail = false,
  }: { mustChange?: boolean; keepSession?: string; byEmail?: boolean } = {},
): Promise<void> {
  const name = userKey(username);
  const hash = await hashPassword(checkPassword(password));
  await transaction(store, async (tx) => {
    if (!(await lockOAuthOwner(tx, name))) {
      throw httpError(`No user "${name}"`, 404);
    }
    await run(
      tx,
      `UPDATE users SET password_hash = $2, must_change = $3${byEmail ? ', reset_at = now()' : ''} WHERE username = $1`,
      [name, hash, mustChange],
    );
    // Always wipe delegated OAuth rows before sessions (even when keepSession is passed).
    await wipeUserOAuth(tx, name);
    await run(tx, 'DELETE FROM sessions WHERE username = $1 AND token_hash <> $2', [
      name,
      keepSession,
    ]);
    await run(tx, "DELETE FROM email_tokens WHERE username = $1 AND kind = 'reset'", [name]); // older reset links stop working
  });
}

/**
 * The user's own password change: the new password must differ from the current one, which the caller has checked
 * (web/auth.ts confirmOwnPassword, with its failed-try limits).
 */
export async function changeOwnPassword(
  store: Store,
  username: string,
  { current, next, keepSession }: { current: unknown; next: unknown; keepSession: string },
): Promise<void> {
  if (bodyText(next, 'next') === bodyText(current, 'current'))
    throw httpError('The new password must be different from the current one');
  await setPassword(store, username, next, { keepSession });
}

/**
 * '' removes the email (confirmed and pending); the confirmed address clears a pending change; any other address
 * becomes pending until its link is opened.
 *
 * @param store - Database store handle.
 * @param name - Display name or filename.
 * @param mail - `string` value.
 * @throws HTTP 409 error on invalid input or conflict.
 */
async function setOwnEmail(store: Store, name: string, mail: string): Promise<void> {
  if (!mail) {
    await run(store, 'UPDATE users SET email = NULL, pending_email = NULL WHERE username = $1', [
      name,
    ]);
    await run(
      store,
      "DELETE FROM email_tokens WHERE username = $1 AND kind IN ('reset', 'verify')",
      [name],
    );
    return;
  }
  const current = await getUser(store, name);
  if (current && mail === current.email) {
    await run(store, 'UPDATE users SET pending_email = NULL WHERE username = $1', [name]);
    return;
  }
  if (await emailTaken(store, mail, name))
    throw httpError('That email address is already used by another account', 409);
  await run(store, 'UPDATE users SET pending_email = $2 WHERE username = $1', [name, mail]);
}

/**
 * The user's own settings: dark mode, phone ('' removes it), the two email notifications, and email: '' removes it (confirmed and pending);
 * the confirmed address clears a pending change; any other address becomes pending until its link is opened.
 *
 * @param store - Database store handle.
 * @param username - Local account username.
 * @param options - Options object.
 * @param options.email - Email address.
 * @param options.dark - Dark.
 * @param options.phone - User's E.164 phone number (or blank string to remove).
 * @param options.notifyAccess - Notify access.
 * @param options.notifyAlerts - Notify alerts.
 * @returns Promise resolving to `User`.
 * @throws HTTP 404 error on invalid input or conflict.
 */
export async function updateUserSettings(
  store: Store,
  username: string,
  {
    email,
    dark,
    phone,
    notifyAccess,
    notifyAlerts,
    alertPrefs,
    hiddenRelays,
  }: {
    email?: unknown;
    dark?: unknown;
    phone?: unknown;
    notifyAccess?: unknown;
    notifyAlerts?: unknown;
    alertPrefs?: unknown;
    hiddenRelays?: unknown;
  },
): Promise<User> {
  const name = userKey(username);
  return transaction(store, async (tx) => {
    const currentRow = await one<UserRow>(
      tx,
      'SELECT * FROM users WHERE username = $1 FOR UPDATE',
      [name],
    );
    if (!currentRow) throw httpError(`No user "${name}"`, 404);
    if (phone !== undefined)
      await run(tx, 'UPDATE users SET phone = $2 WHERE username = $1', [
        name,
        checkUserPhone(phone) || null,
      ]);
    if (email !== undefined) await setOwnEmail(tx, name, checkEmail(email));
    if (dark !== undefined)
      await run(tx, 'UPDATE users SET dark = $2 WHERE username = $1', [name, dark === true]);
    if (notifyAccess !== undefined)
      await run(tx, 'UPDATE users SET notify_access = $2 WHERE username = $1', [
        name,
        notifyAccess !== false,
      ]);
    if (alertPrefs !== undefined) {
      if (!isPlainObject(alertPrefs)) throw httpError('alertPrefs must be an object');
      const cur = normalizeAlertPrefs(currentRow.alert_prefs, currentRow.notify_alerts);
      const merged: AlertPrefs = { ...cur };
      for (const cat of ALERT_CATEGORIES) {
        if (alertPrefs[cat] === undefined) continue;
        if (!isPlainObject(alertPrefs[cat])) throw httpError(`alertPrefs.${cat} must be an object`);
        const entry = alertPrefs[cat];
        merged[cat] = {
          email: typeof entry.email === 'boolean' ? entry.email : cur[cat].email,
          push: typeof entry.push === 'boolean' ? entry.push : cur[cat].push,
        };
      }
      const anyEnabled = Object.values(merged).some((p) => p.email || p.push);
      await run(
        tx,
        'UPDATE users SET alert_prefs = $2::jsonb, notify_alerts = $3 WHERE username = $1',
        [name, JSON.stringify(merged), anyEnabled],
      );
    } else if (notifyAlerts !== undefined) {
      const val = notifyAlerts !== false;
      const nextPrefs = {} as AlertPrefs;
      for (const cat of ALERT_CATEGORIES) {
        const enabled = cat === 'adminAudit' ? false : val;
        nextPrefs[cat] = { email: enabled, push: enabled };
      }
      await run(
        tx,
        'UPDATE users SET notify_alerts = $2, alert_prefs = $3::jsonb WHERE username = $1',
        [name, val, JSON.stringify(nextPrefs)],
      );
    }
    if (hiddenRelays !== undefined) {
      if (hiddenRelays && typeof hiddenRelays === 'object' && !Array.isArray(hiddenRelays)) {
        for (const list of Object.values(hiddenRelays as Record<string, unknown>)) {
          if (!Array.isArray(list)) continue;
          for (const item of list) bodyInt(item, 'hiddenRelays');
        }
      }
      const normalized = normalizeGateRelayMap(hiddenRelays);
      await run(tx, 'UPDATE users SET hidden_relays = $2::jsonb WHERE username = $1', [
        name,
        JSON.stringify(normalized),
      ]);
    }
    const updated = await getUser(tx, name);
    if (!updated) throw new Error(`Failed to load updated user "${name}"`);
    return updated;
  });
}

/**
 * Admin update of a user's contact details (confirmed email and/or E.164 phone).
 * Sets `email` directly and clears `pending_email`; rejects duplicate emails with 409 and unknown users with 404.
 */
export async function adminUpdateUserContact(
  store: Store,
  { username, email, phone }: { username: string; email?: unknown; phone?: unknown },
): Promise<User> {
  const name = userKey(username);
  return transaction(store, async (tx) => {
    const current = await getUser(tx, name);
    if (!current) throw httpError(`No user "${name}"`, 404);
    if (email !== undefined) {
      const cleaned = checkEmail(email);
      if (cleaned && (await emailTaken(tx, cleaned, name))) {
        throw httpError('That email address is already used by another account', 409);
      }
      await run(tx, 'UPDATE users SET email = $2, pending_email = NULL WHERE username = $1', [
        name,
        cleaned || null,
      ]);
      if (cleaned !== current.email) {
        await run(
          tx,
          "DELETE FROM email_tokens WHERE username = $1 AND kind IN ('reset', 'verify')",
          [name],
        );
      }
    }
    if (phone !== undefined) {
      const normalized = checkUserPhone(phone);
      await run(tx, 'UPDATE users SET phone = $2 WHERE username = $1', [name, normalized || null]);
    }
    const updated = await getUser(tx, name);
    if (!updated) throw new Error(`Failed to load updated user "${name}"`);
    return updated;
  });
}

/**
 * Forces a password reset for `username` and revokes all active sessions.
 * When `tempPassword` is a non-empty string, sets it as a temporary password requiring change on next sign-in.
 */
export async function forcePasswordReset(
  store: Store,
  username: string,
  tempPassword?: unknown,
): Promise<{ sessionsRevoked: number }> {
  const name = userKey(username);
  const hasTemp = tempPassword !== undefined && tempPassword !== null && tempPassword !== '';
  if (hasTemp && typeof tempPassword !== 'string') throw httpError('Password must be a string');
  if (hasTemp) {
    checkPassword(tempPassword);
    return transaction(store, async (tx) => {
      if (!(await lockOAuthOwner(tx, name))) {
        throw httpError(`No user "${name}"`, 404);
      }
      const before = Number(
        (
          await one<{ n: number }>(
            tx,
            'SELECT COUNT(*)::int AS n FROM sessions WHERE username = $1',
            [name],
          )
        )?.n || 0,
      );
      await setPassword(tx, name, tempPassword, { mustChange: true });
      return { sessionsRevoked: before };
    });
  }
  return transaction(store, async (tx) => {
    if (!(await lockOAuthOwner(tx, name))) {
      throw httpError(`No user "${name}"`, 404);
    }
    await run(tx, 'UPDATE users SET must_change = true, reset_at = now() WHERE username = $1', [
      name,
    ]);
    const sessionsRevoked = Number(
      (
        await one<{ n: number }>(
          tx,
          'SELECT COUNT(*)::int AS n FROM sessions WHERE username = $1',
          [name],
        )
      )?.n || 0,
    );
    await wipeUserOAuth(tx, name);
    await run(tx, 'DELETE FROM sessions WHERE username = $1', [name]);
    return { sessionsRevoked };
  });
}

/**
 * Removes all registered passkeys and hardware biometric keys for `username` and clears session strong step-up state.
 */
export async function clearUserMfa(
  store: Store,
  username: string,
): Promise<{ passkeysRemoved: number; biometricKeysRemoved: number }> {
  const name = userKey(username);
  return transaction(store, async (tx) => {
    if (!(await lockOAuthOwner(tx, name))) {
      throw httpError(`No user "${name}"`, 404);
    }
    // Clear every grant without a strong_at filter so all grants lock before their sessions.
    await run(tx, 'UPDATE oauth_grants SET strong_at = NULL WHERE username = $1', [name]);
    await run(tx, 'UPDATE oauth_auth_codes SET strong_at = NULL WHERE username = $1', [name]);
    await run(tx, 'UPDATE oauth_device_codes SET strong_at = NULL WHERE username = $1', [name]);
    await run(tx, 'UPDATE sessions SET strong_at = NULL WHERE username = $1', [name]);
    const passkeysRemoved = await run(tx, 'DELETE FROM passkeys WHERE username = $1', [name]);
    const biometricKeysRemoved = await run(tx, 'DELETE FROM biometric_keys WHERE username = $1', [
      name,
    ]);
    return { passkeysRemoved, biometricKeysRemoved };
  });
}

export type SessionClient = 'web' | 'native' | 'wear';

const isLongLivedClient = (client: SessionClient): boolean =>
  client === 'native' || client === 'wear';
const normalizeSessionClient = (raw: string | null | undefined): SessionClient =>
  raw === 'native' ? 'native' : raw === 'wear' ? 'wear' : 'web';

export interface ActiveUserSessionInfo {
  id: string;
  client: SessionClient;
  authClass: SessionAuthClass;
  createdAt: string;
  lastSeen: string;
  expiresAt: string;
  gate: string | null;
  current: boolean;
}

export interface SessionTimeouts {
  idleMs: number;
  maxAgeMs: number;
  nativeIdleMs: number;
  nativeMaxAgeMs: number;
}

/** strongAt: when the session was last confirmed with a passkey (sign-in or confirmation), ms; null never. */
export interface McpGrant {
  clientName: string;
  scopes: string[];
  relays: Record<string, number[]>;
  allowActivity: boolean;
  origin?: string;
}
export interface McpClientSessionInfo {
  id: string;
  clientType: 'mcp' | 'alexa';
  clientName: string;
  scopes: string[];
  relays: Record<string, number[]>;
  allowActivity: boolean;
  origin?: string;
  createdAt: string;
  lastSeen: string;
}
export interface SessionInfo {
  tokenHash: string;
  username: string;
  gate: string | null;
  lastSeen: number;
  strongAt: number | null;
  passwordStepUpUntil: number | null;
  createdAt: number;
  signedInAt: number;
  client: SessionClient;
  mcpGrant: McpGrant | null;
  oauthGrantId: string | null;
  oauthClientType: 'alexa' | 'mcp' | null;
  oauthOrigin: string | null;
  authClass: SessionAuthClass;
}

const MCP_GRANT_SCOPES = new Set([
  'doorking:read',
  'doorking:stage',
  'doorking:portal',
  'doorking:physical',
]);

/**
 * Validates and normalizes an optional MCP OAuth origin (`https://...` or `http://localhost...` / `http://127.0.0.1...`,
 * max 255 chars) using `new URL(v).origin`. Returns `undefined` when missing or invalid.
 */
export function normalizeMcpOrigin(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 255) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (parsed.username || parsed.password || parsed.origin === 'null') return undefined;
  const isHttps = parsed.protocol === 'https:';
  const isLocalHttp =
    parsed.protocol === 'http:' &&
    (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1');
  if (!isHttps && !isLocalHttp) return undefined;
  const origin = parsed.origin.toLowerCase();
  return origin.length <= 255 ? origin : undefined;
}

export function sanitizeMcpGrant(raw: unknown): McpGrant | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const clientName =
    toText(obj.clientName ?? 'AI Client')
      .trim()
      .slice(0, 80) || 'AI Client';
  const scopes = Array.isArray(obj.scopes)
    ? [...new Set(obj.scopes.map(String).filter((s) => MCP_GRANT_SCOPES.has(s)))]
    : ['doorking:read'];
  const relays = normalizeGateRelayMap(obj.relays);
  const allowActivity = obj.allowActivity === true;
  const origin = normalizeMcpOrigin(obj.origin);
  return {
    clientName,
    scopes: scopes.length ? scopes : ['doorking:read'],
    relays,
    allowActivity,
    ...(origin ? { origin } : {}),
  };
}

const tokenHash = (token: string) => crypto.createHash('sha256').update(token).digest('hex');

/** Locks `managed_gates` then `users` (`FOR KEY SHARE`) and reads `gate_access` in a new statement (§2.C). */
async function lockAndCheckSessionGate(
  tx: Store,
  phone: string,
  username: string,
): Promise<boolean> {
  if (!(await one(tx, 'SELECT 1 FROM managed_gates WHERE phone = $1 FOR KEY SHARE', [phone])))
    return false;
  if (!(await one(tx, 'SELECT 1 FROM users WHERE username = $1 FOR KEY SHARE', [username])))
    return false;
  return Boolean(
    await one(tx, 'SELECT 1 FROM gate_access WHERE phone = $1 AND username = $2', [
      phone,
      username,
    ]),
  );
}

/**
 * A new session; returns the token for the cookie (only its hash is stored). strong: signed in with a passkey.
 *
 * @param store - Database store handle.
 * @param username - Local account username.
 * @param [options] - Options object.
 * @param [options.strong] - Signed in with a passkey.
 * @returns Promise resolving to `string`.
 */
export async function createSession(
  store: Store,
  username: string,
  {
    strong = false,
    client = 'web',
    gate = null,
    authClass = 'full',
    signedInAt,
  }: {
    strong?: boolean;
    client?: SessionClient;
    gate?: string | null;
    authClass?: SessionAuthClass;
    signedInAt?: number | string | Date;
  } = {},
): Promise<string> {
  const token = crypto.randomBytes(32).toString('hex');
  const now = new Date().toISOString();
  const signedInIso = signedInAt !== undefined ? new Date(signedInAt).toISOString() : now;
  const effectiveClass: SessionAuthClass =
    authClass === 'social_resident' ? 'social_resident' : 'full';
  // Social resident sessions are never granted strong (passkey-elevated) privileges.
  const effectiveStrong = effectiveClass === 'social_resident' ? false : strong;
  const name = userKey(username);
  const gateKey = gate ? phoneDigits(gate) : '';
  const insert = (target: Store, sessionGate: string | null) =>
    run(
      target,
      'INSERT INTO sessions (token_hash, username, created_at, signed_in_at, last_seen, strong_at, client, gate, auth_class) VALUES ($1, $2, $3, $4, $3, $5, $6, $7, $8)',
      [
        tokenHash(token),
        name,
        now,
        signedInIso,
        effectiveStrong ? now : null,
        client,
        sessionGate,
        effectiveClass,
      ],
    );
  if (!gateKey) {
    await insert(store, null);
  } else {
    await transaction(store, async (tx) => {
      const ok = await lockAndCheckSessionGate(tx, gateKey, name);
      await insert(tx, ok ? gateKey : null);
    });
  }
  return token;
}

/**
 * Records a passkey confirmation on the session (see SessionInfo.strongAt); returns its time (ms).
 *
 * @param store - Database store handle.
 * @param tokenHashValue - SHA-256 hash of the session token.
 * @param [now] - Reference timestamp in milliseconds (defaults to `Date.now()`).
 * @returns Promise resolving to `number`.
 */
export async function markSessionStrong(
  store: Store,
  tokenHashValue: string,
  now = Date.now(),
): Promise<number> {
  await run(store, 'UPDATE sessions SET strong_at = $2 WHERE token_hash = $1', [
    tokenHashValue,
    new Date(now).toISOString(),
  ]);
  return now;
}

const LOOPBACK_RE = /^(::1$|127\.|::ffff:127\.)/;
const PRIVATE_PROXY_RE =
  /^(::1$|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|::ffff:(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)|f[cd][0-9a-f]{2}:)/i;

/**
 * The client's address. Behind Caddy/NGINX on loopback (or a private Docker/LAN subnet when trustPrivate is true),
 * the last entry of X-Forwarded-For is the proxy's view of the client; from anywhere else the header is ignored.
 */
export function clientAddress(
  remote: string | undefined,
  forwarded: unknown,
  trustPrivate = false,
): string {
  const from = remote || '';
  const trusted = trustPrivate ? PRIVATE_PROXY_RE : LOOPBACK_RE;
  if (typeof forwarded === 'string' && forwarded.trim() && trusted.test(from)) {
    return forwarded.split(',').pop()?.trim() || from;
  }
  return from;
}

/**
 * Failed sign-in limits as [key, limit]: one account from one address (max), one address over any accounts (4x), and one
 * account from any addresses (10x), so a stranger can't lock an account from a single address.
 */
const SIGN_IN_IP_FACTOR = 4;
export const SIGN_IN_USER_FACTOR = 10;
/**
 * Sign in keys.
 *
 * @param user - Local account username (or actor name for audit logs).
 * @param ip - Client IP address.
 * @param max - `number` value.
 * @returns `[string, number][]` result.
 */
export const signInKeys = (user: string, ip: string, max: number): [string, number][] => [
  [`${user}|${ip}`, max],
  [`ip:${ip}`, max * SIGN_IN_IP_FACTOR],
  [user, max * SIGN_IN_USER_FACTOR],
];

/**
 * How a signed-in user must re-confirm who they are before a sensitive account change. strong: confirmed with a
 * passkey within windowMs; resetAt: last password reset by email link (ms). Adding or removing a passkey when there
 * is one needs a passkey confirmation, or a sign-in after a reset within windowMs (the way back for a lost passkey);
 * removing one is then allowed. The first passkey needs nothing more within FRESH_SIGN_IN_MS of signing in (so the
 * browser can save one right after a password sign-in). Otherwise (email, first passkey): the current password;
 * without one, a passkey confirmation when there is a passkey, else a sign-in within windowMs.
 */
export const FRESH_SIGN_IN_MS = 2 * 60000;
export type ReauthChange = 'email' | 'add-passkey' | 'remove-passkey';
export type Reauth = 'ok' | 'password' | 'step-up' | 'sign-in-again';
/**
 * What reauthNeeded decides from: the session's passkey confirmation (strong), the account's password and passkeys,
 * when the session signed in and when the password was last reset by email link (ms).
 */
interface ReauthState {
  strong: boolean;
  hasPassword: boolean;
  passkeys: number;
  signedInAt: number;
  resetAt: number | null;
  now: number;
  windowMs: number;
}
/**
 * Reauth needed.
 *
 * @param state - Current state object.
 * @param change - Type of sensitive account change.
 * @returns `Reauth` result.
 */
export function reauthNeeded(state: ReauthState, change: ReauthChange): Reauth {
  if (state.strong) return 'ok';
  if (
    change === 'add-passkey' &&
    state.passkeys === 0 &&
    state.now - state.signedInAt <= FRESH_SIGN_IN_MS
  )
    return 'ok';
  if (change !== 'email' && state.passkeys > 0) {
    const recovering =
      state.resetAt !== null &&
      state.signedInAt >= state.resetAt &&
      state.now - state.resetAt <= state.windowMs;
    if (!recovering) return 'step-up';
    if (change === 'remove-passkey') return 'ok';
  }
  if (change === 'remove-passkey') return 'ok';
  if (state.hasPassword) return 'password';
  if (state.passkeys > 0) return 'step-up';
  return state.now - state.signedInAt <= state.windowMs ? 'ok' : 'sign-in-again';
}

/**
 * The session for a cookie token, or null when unknown, idle longer than idleMs or signed in longer than maxAgeMs
 * ago (it is then deleted).
 * last_seen is written at most once a minute.
 *
 * @param store - Database store handle.
 * @param token - One-time link token or session token.
 * @param idleMs - Idle timeout in milliseconds.
 * @param [maxAgeMs] - Maximum session age in milliseconds.
 * @returns Promise resolving to `SessionInfo | null`.
 */
export async function findSession(
  store: Store,
  token: string,
  idleMs: number,
  maxAgeMs = Infinity,
  nativeIdleMs = idleMs,
  nativeMaxAgeMs = maxAgeMs,
): Promise<SessionInfo | null> {
  const hash = tokenHash(token);
  const row = await one<{
    username: string;
    gate: string | null;
    last_seen: string;
    strong_at: string | null;
    password_step_up_until?: string | null;
    created_at: string;
    signed_in_at?: string | null;
    client?: string | null;
    oauth_grant_id?: string | null;
    oauth_client_type?: string | null;
    oauth_origin?: string | null;
    grant_data?: unknown;
    expires_at?: string | null;
    auth_class?: string | null;
  }>(
    store,
    `SELECT s.username, s.gate, s.last_seen, s.strong_at, s.password_step_up_until, s.created_at, s.signed_in_at,
            s.client, s.oauth_grant_id, s.expires_at, s.auth_class,
            g.client_type AS oauth_client_type, g.origin AS oauth_origin,
            g.grant_data AS grant_data
     FROM sessions s
     LEFT JOIN oauth_grants g ON g.id = s.oauth_grant_id
     WHERE s.token_hash = $1
       AND (s.mcp_grant IS NULL OR s.oauth_grant_id IS NOT NULL)`,
    [hash],
  );
  if (!row) return null;
  const client = normalizeSessionClient(row.client);
  const oauthGrantId = row.oauth_grant_id ?? null;
  const authClass: SessionAuthClass =
    row.auth_class === 'social_resident' ? 'social_resident' : 'full';
  const seen = new Date(row.last_seen).getTime();
  const now = Date.now();
  if (row.expires_at !== null && row.expires_at !== undefined) {
    // Explicit expires_at (Alexa access tokens) is the sole lifetime check; retain expired rows 7 days.
    if (new Date(row.expires_at).getTime() <= now) return null;
  } else {
    const effectiveIdleMs = isLongLivedClient(client) ? nativeIdleMs : idleMs;
    const effectiveMaxAgeMs = isLongLivedClient(client) ? nativeMaxAgeMs : maxAgeMs;
    if (
      now - seen > effectiveIdleMs ||
      now - new Date(row.created_at).getTime() > effectiveMaxAgeMs
    ) {
      await run(store, 'DELETE FROM sessions WHERE token_hash = $1', [hash]);
      return null;
    }
  }
  if (now - seen > 60000)
    await run(store, 'UPDATE sessions SET last_seen = $2 WHERE token_hash = $1', [
      hash,
      new Date(now).toISOString(),
    ]);
  const oauthClientType =
    row.oauth_client_type === 'alexa' || row.oauth_client_type === 'mcp'
      ? row.oauth_client_type
      : null;
  const isDelegatedOAuth = oauthGrantId !== null;
  const isMcpOAuth = isDelegatedOAuth && oauthClientType === 'mcp';
  const blockStrong = authClass === 'social_resident' || (isDelegatedOAuth && !isMcpOAuth);
  return {
    tokenHash: hash,
    username: row.username,
    gate: row.gate,
    lastSeen: now,
    strongAt: blockStrong ? null : row.strong_at ? new Date(row.strong_at).getTime() : null,
    passwordStepUpUntil:
      authClass === 'social_resident' || isDelegatedOAuth
        ? null
        : row.password_step_up_until
          ? new Date(row.password_step_up_until).getTime()
          : null,
    createdAt: new Date(row.created_at).getTime(),
    signedInAt: row.signed_in_at
      ? new Date(row.signed_in_at).getTime()
      : new Date(row.created_at).getTime(),
    client,
    mcpGrant: isMcpOAuth ? sanitizeMcpGrant(row.grant_data) : null,
    oauthGrantId,
    oauthClientType,
    oauthOrigin: row.oauth_origin ?? null,
    authClass,
  };
}

/**
 * Checks whether a Bearer token matches a retained, expired Alexa session whose parent grant is still live.
 * Used on `/api/alexa/*` 401 handling to distinguish `TOKEN_EXPIRED` from `TOKEN_INVALID`.
 */
export async function findExpiredAlexaSession(
  store: Store,
  token: string,
): Promise<{ oauthGrantId: string; username: string; expiresAt: string } | null> {
  const raw = token.startsWith('dks_') ? token.slice(4) : token;
  if (!raw) return null;
  const row = await one<{ oauth_grant_id: string; username: string; expires_at: string }>(
    store,
    `SELECT s.oauth_grant_id, s.username, s.expires_at
     FROM sessions s
     JOIN oauth_grants g ON g.id = s.oauth_grant_id
     WHERE s.token_hash = $1
       AND s.oauth_grant_id IS NOT NULL
       AND g.client_type = 'alexa'
       AND s.expires_at IS NOT NULL
       AND s.expires_at <= now()
       AND g.expires_at > now()`,
    [tokenHash(raw)],
  );
  if (!row) return null;
  return {
    oauthGrantId: row.oauth_grant_id,
    username: row.username,
    expiresAt: new Date(row.expires_at).toISOString(),
  };
}

export function sessionIdOf(token: string): string {
  return tokenHash(token).slice(0, 16);
}

export function sessionExpiryIso(
  session: { client: SessionClient; lastSeen: number; createdAt: number },
  timeouts: SessionTimeouts,
): string {
  const longLived = isLongLivedClient(session.client);
  const idleExp = session.lastSeen + (longLived ? timeouts.nativeIdleMs : timeouts.idleMs);
  const ageExp = session.createdAt + (longLived ? timeouts.nativeMaxAgeMs : timeouts.maxAgeMs);
  return new Date(Math.min(idleExp, ageExp)).toISOString();
}

/** Lists active sessions for `username` using non-secret 16-hex token-hash prefixes as IDs. */
export async function listUserSessions(
  store: Store,
  username: string,
  opts: SessionTimeouts & { currentTokenHash?: string },
): Promise<ActiveUserSessionInfo[]> {
  const rows = await all<{
    token_hash: string;
    client?: string | null;
    auth_class?: string | null;
    created_at: string;
    last_seen: string;
    gate: string | null;
  }>(
    store,
    'SELECT token_hash, client, auth_class, created_at, last_seen, gate FROM sessions WHERE username = $1 AND mcp_grant IS NULL AND oauth_grant_id IS NULL ORDER BY last_seen DESC, created_at DESC',
    [userKey(username)],
  );
  const now = Date.now();
  const out: ActiveUserSessionInfo[] = [];
  for (const row of rows) {
    const client = normalizeSessionClient(row.client);
    const authClass: SessionAuthClass =
      row.auth_class === 'social_resident' ? 'social_resident' : 'full';
    const createdAtMs = new Date(row.created_at).getTime();
    const lastSeenMs = new Date(row.last_seen).getTime();
    const expiresAt = sessionExpiryIso(
      { client, createdAt: createdAtMs, lastSeen: lastSeenMs },
      opts,
    );
    if (new Date(expiresAt).getTime() <= now) continue;
    out.push({
      id: row.token_hash.slice(0, 16),
      client,
      authClass,
      createdAt: new Date(createdAtMs).toISOString(),
      lastSeen: new Date(lastSeenMs).toISOString(),
      expiresAt,
      gate: row.gate,
      current: Boolean(opts.currentTokenHash && row.token_hash === opts.currentTokenHash),
    });
  }
  return out;
}

/** Revokes one active session belonging to `username` by its 16-hex prefix ID. */
export async function revokeUserSession(
  store: Store,
  username: string,
  sessionId: string,
): Promise<boolean> {
  const prefix = String(sessionId || '')
    .trim()
    .toLowerCase();
  if (!/^[0-9a-f]{16}$/.test(prefix)) return false;
  return (
    (await run(
      store,
      'DELETE FROM sessions WHERE username = $1 AND mcp_grant IS NULL AND oauth_grant_id IS NULL AND token_hash LIKE $2',
      [userKey(username), `${prefix}%`],
    )) > 0
  );
}

/** Lists active delegated MCP and Alexa client links for `username` (one row per Alexa grant). */
export async function listMcpSessions(
  store: Store,
  username: string,
): Promise<McpClientSessionInfo[]> {
  const rows = await all<{
    id: string;
    client_type: string;
    created_at: string;
    last_seen: string;
    grant_data: unknown;
  }>(
    store,
    `SELECT id, client_type, created_at, last_seen, grant_data
     FROM oauth_grants
     WHERE username = $1 AND expires_at > now()
     ORDER BY created_at DESC`,
    [userKey(username)],
  );
  const out: McpClientSessionInfo[] = [];
  for (const row of rows) {
    const grant = sanitizeMcpGrant(row.grant_data);
    if (!grant) continue;
    out.push({
      id: row.id,
      clientType: row.client_type === 'alexa' ? 'alexa' : 'mcp',
      clientName: grant.clientName,
      scopes: grant.scopes,
      relays: grant.relays,
      allowActivity: grant.allowActivity,
      ...(grant.origin ? { origin: grant.origin } : {}),
      createdAt: new Date(row.created_at).toISOString(),
      lastSeen: new Date(row.last_seen).toISOString(),
    });
  }
  return out;
}

/** Revokes a single delegated MCP session or Alexa OAuth grant by its 16-hex ID. */
export async function revokeMcpSession(
  store: Store,
  username: string,
  id: string,
): Promise<boolean> {
  const prefix = String(id || '')
    .trim()
    .toLowerCase();
  if (!/^[0-9a-f]{16}$/.test(prefix)) return false;
  const user = userKey(username);
  return (
    (await run(store, 'DELETE FROM oauth_grants WHERE username = $1 AND id = $2', [user, prefix])) >
    0
  );
}

/**
 * Delete session.
 *
 * @param store - Database store handle.
 * @param tokenHashValue - SHA-256 hash of the session token.
 */
export async function deleteSession(store: Store, tokenHashValue: string): Promise<void> {
  await run(store, 'DELETE FROM sessions WHERE token_hash = $1', [tokenHashValue]);
}

/**
 * The gate the web UI has open in this session (null closes it). Returns false without updating when a non-null gate, user or access row is gone.
 *
 * @param store - Database store handle.
 * @param tokenHashValue - SHA-256 hash of the session token.
 * @param phone - Gate system phone number (digits or formatted), or `null` to close.
 * @param [username] - Session owner username (required when `phone` is non-null).
 */
export async function setSessionGate(
  store: Store,
  tokenHashValue: string,
  phone: null,
): Promise<boolean>;
export async function setSessionGate(
  store: Store,
  tokenHashValue: string,
  phone: string,
  username: string,
): Promise<boolean>;
export async function setSessionGate(
  store: Store,
  tokenHashValue: string,
  phone: string | null,
  username?: string,
): Promise<boolean> {
  if (phone === null) {
    await run(store, 'UPDATE sessions SET gate = NULL WHERE token_hash = $1', [tokenHashValue]);
    return true;
  }
  const phoneKey = phoneDigits(phone);
  const name = userKey(username ?? '');
  if (!phoneKey || !name) return false;
  return transaction(store, async (tx) => {
    if (!(await lockAndCheckSessionGate(tx, phoneKey, name))) return false;
    await run(tx, 'UPDATE sessions SET gate = $2 WHERE token_hash = $1 AND username = $3', [
      tokenHashValue,
      phoneKey,
      name,
    ]);
    return true;
  });
}

/**
 * Deletes sessions idle longer than idleMs; returns the usernames whose sessions ended.
 *
 * @param store - Database store handle.
 * @param idleMs - Idle timeout in milliseconds.
 * @param [maxAgeMs] - Maximum session age in milliseconds.
 * @returns Promise resolving to `string[]`.
 */
export async function sweepSessions(
  store: Store,
  idleMs: number,
  maxAgeMs = Infinity,
  nativeIdleMs = idleMs,
  nativeMaxAgeMs = maxAgeMs,
): Promise<string[]> {
  const now = Date.now();
  const webIdle = new Date(now - idleMs).toISOString();
  const webOldest = new Date(Number.isFinite(maxAgeMs) ? now - maxAgeMs : 0).toISOString();
  const nativeIdle = new Date(now - nativeIdleMs).toISOString();
  const nativeOldest = new Date(
    Number.isFinite(nativeMaxAgeMs) ? now - nativeMaxAgeMs : 0,
  ).toISOString();
  const expiredGraceCutoff = new Date(now - 7 * 86_400_000).toISOString();
  return (
    await all<{ username: string; oauth_grant_id: string | null }>(
      store,
      `DELETE FROM sessions
      WHERE token_hash IN (
        SELECT token_hash FROM sessions
        WHERE (expires_at IS NULL AND (
                (client NOT IN ('native', 'wear') AND (last_seen < $1 OR created_at < $2))
             OR (client IN ('native', 'wear') AND (last_seen < $3 OR created_at < $4))))
           OR (expires_at IS NOT NULL AND expires_at < $5)
        FOR UPDATE SKIP LOCKED
      )
      RETURNING username, oauth_grant_id`,
      [webIdle, webOldest, nativeIdle, nativeOldest, expiredGraceCutoff],
    )
  )
    .filter((row) => row.oauth_grant_id === null)
    .map((row) => row.username);
}
