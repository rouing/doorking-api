/**
 * @module src/gate-sso
 *
 * Per-gate OpenID Connect SSO providers (`gate_sso_providers`) for staff and admin accounts only.
 * Resident Portal accounts are strictly excluded at schema, domain, discovery, and callback layers.
 * Client secrets are encrypted at rest with AES-256-GCM (`encrypt`/`decrypt`) and never returned by API DTOs.
 */
import crypto from 'node:crypto';
import { z } from 'zod';
import type { SsoProvider, StaffGateRole } from './config.ts';
import { all, decrypt, encrypt, one, phoneDigits, run, transaction, type Store } from './db.ts';
import { httpError } from './errors.ts';
import {
  createSafeOidcFetch,
  passwordBlockers,
  toPublicSsoInfo,
  validateOidcIssuerUrl,
  type DnsLookupFn,
} from './sso.ts';
import { getUser, userKey } from './users.ts';
import { isValidDnsLabel } from './text.ts';
import type { GateRole, SsoAccessMode, SsoProviderInfo } from './types.ts';

export const GATE_SSO_ID_RE = /^g-[0-9a-f]{8}$/;
export type SsoMode = SsoAccessMode;

const MAX_PROVIDERS_PER_GATE = 10;

export interface GateSsoRoleMap {
  claim?: string;
  map: Record<string, StaffGateRole>;
}

export interface GateSsoProviderInfo {
  id: string;
  phone: string;
  name: string;
  issuer: string;
  clientId: string;
  hasClientSecret: boolean;
  allowedDomains: string[];
  autoCreate: boolean;
  roleMap: GateSsoRoleMap;
  strongAcrs: string[];
  maxAgeHours: number;
  passwords: boolean;
  defaultForNew: boolean;
  showOnLogin: boolean;
  nativeGoogle: boolean;
  enabled: boolean;
  testedAt: string | null;
  createdAt: string;
  updatedAt: string;
  redirectUri?: string;
  redirectUris?: string[];
}

export interface GateSsoDiscoveryDiagnostics {
  ok: true;
  issuerMatch: true;
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  jwksUri: string;
  jwksCount: number;
  supportsAuthTime: boolean | null;
  testedAt?: string;
}

export interface StaffSsoDiscoveryResult {
  providers: SsoProviderInfo[];
  ssoRequired: boolean;
}

interface GateSsoRow {
  id: string;
  phone: string;
  name: string;
  issuer: string;
  client_id: string;
  client_secret: string;
  allowed_domains: unknown;
  auto_create: boolean;
  role_map: unknown;
  strong_acrs: unknown;
  max_age_hours: number;
  passwords: boolean;
  default_for_new: boolean;
  show_on_login: boolean;
  native_google: boolean;
  enabled: boolean;
  tested_at: string | Date | null;
  created_at: string | Date;
  updated_at: string | Date;
}

const staffRoleEnum = z.enum(['admin', 'editor', 'readonly'], {
  error: 'Role must be admin, editor, or readonly',
});

export const GateSsoRoleMapSchema = z
  .strictObject({
    claim: z
      .string()
      .trim()
      .min(1, 'Role claim must not be empty')
      .max(64, 'Role claim is too long')
      .optional(),
    map: z
      .record(
        z
          .string()
          .trim()
          .min(1, 'Group name must not be empty')
          .max(128)
          .refine((key) => key !== '*', {
            error: 'Wildcard "*" is not allowed in per-gate SSO role maps',
          }),
        staffRoleEnum,
      )
      .default({}),
  })
  .superRefine((val, ctx) => {
    if (Object.keys(val.map).length > 50) {
      ctx.addIssue({
        code: 'custom',
        path: ['map'],
        message: 'At most 50 group mappings are allowed per provider',
      });
    }
  });

const allowedDomainsSchema = z
  .array(
    z
      .string()
      .trim()
      .toLowerCase()
      .refine(
        (d) => {
          const labels = d.split('.');
          return labels.length >= 2 && labels.every(isValidDnsLabel);
        },
        { error: 'Each allowed domain must be a valid domain name (e.g. acme.com)' },
      ),
  )
  .max(50, 'At most 50 allowed domains')
  .transform((arr) => [...new Set(arr)]);

const strongAcrsSchema = z
  .array(z.string().trim().min(1).max(128))
  .max(20, 'At most 20 strong ACR values')
  .transform((arr) => [...new Set(arr)]);

const issuerFieldSchema = z
  .string()
  .trim()
  .min(1, 'Issuer URL is required')
  .max(512)
  .superRefine((val, ctx) => {
    try {
      validateOidcIssuerUrl(val, { allowLocal: false });
    } catch (err) {
      ctx.addIssue({ code: 'custom', message: (err as Error).message });
    }
  })
  .transform((val) => validateOidcIssuerUrl(val, { allowLocal: false }));

const baseFields = {
  name: z
    .string()
    .trim()
    .min(1, 'Provider name is required')
    .max(80, 'Provider name must be 80 characters or fewer'),
  issuer: issuerFieldSchema,
  clientId: z.string().trim().min(1, 'Client ID is required').max(256, 'Client ID is too long'),
  allowedDomains: allowedDomainsSchema.default([]),
  autoCreate: z.boolean().default(false),
  roleMap: GateSsoRoleMapSchema.default({ map: {} }),
  strongAcrs: strongAcrsSchema.default([]),
  maxAgeHours: z
    .number()
    .int('maxAgeHours must be an integer')
    .min(0, 'maxAgeHours must be >= 0')
    .max(720, 'maxAgeHours must be <= 720')
    .default(0),
  passwords: z.boolean().default(true),
  defaultForNew: z.boolean().default(false),
  showOnLogin: z.boolean().default(false),
  nativeGoogle: z.boolean().default(false),
  enabled: z.boolean().default(true),
};

export const GateSsoInputSchema = z
  .strictObject({
    ...baseFields,
    clientSecret: z
      .string()
      .trim()
      .min(1, 'Client secret is required')
      .max(1024, 'Client secret is too long'),
  })
  .superRefine((val, ctx) => {
    if (val.autoCreate && val.allowedDomains.length === 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['allowedDomains'],
        message: 'Auto-create requires at least one allowed email domain',
      });
    }
  });

export const GateSsoUpdateSchema = z.strictObject({
  name: baseFields.name.optional(),
  issuer: issuerFieldSchema.optional(),
  clientId: baseFields.clientId.optional(),
  clientSecret: z.string().trim().max(1024, 'Client secret is too long').optional(),
  allowedDomains: allowedDomainsSchema.optional(),
  autoCreate: z.boolean().optional(),
  roleMap: GateSsoRoleMapSchema.optional(),
  strongAcrs: strongAcrsSchema.optional(),
  maxAgeHours: z
    .number()
    .int('maxAgeHours must be an integer')
    .min(0, 'maxAgeHours must be >= 0')
    .max(720, 'maxAgeHours must be <= 720')
    .optional(),
  passwords: z.boolean().optional(),
  defaultForNew: z.boolean().optional(),
  showOnLogin: z.boolean().optional(),
  nativeGoogle: z.boolean().optional(),
  enabled: z.boolean().optional(),
});

export const GateSsoApplyAllSchema = z.strictObject({
  ssoMode: z.enum(['optional', 'required'], { error: 'ssoMode must be "optional" or "required"' }),
});

export const UserGateSsoSchema = z.strictObject({
  ssoMode: z.enum(['off', 'optional', 'required'], {
    error: 'ssoMode must be "off", "optional", or "required"',
  }),
  ssoProviderId: z.string().regex(GATE_SSO_ID_RE, 'Invalid SSO provider ID').nullable().optional(),
});

function parseOr400<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) {
    const first = result.error.issues[0];
    throw httpError(first?.message || 'Invalid SSO provider settings', 400);
  }
  return result.data;
}

function isoOrNull(val: string | Date | null | undefined): string | null {
  if (!val) return null;
  return val instanceof Date ? val.toISOString() : String(val);
}

function normalizeStoredRoleMap(raw: unknown): GateSsoRoleMap {
  if (!raw || typeof raw !== 'object') return { map: {} };
  const obj = raw as { claim?: unknown; map?: unknown };
  const claim = typeof obj.claim === 'string' && obj.claim.trim() ? obj.claim.trim() : undefined;
  const map: Record<string, StaffGateRole> = {};
  if (obj.map && typeof obj.map === 'object' && !Array.isArray(obj.map)) {
    for (const [group, role] of Object.entries(obj.map as Record<string, unknown>)) {
      if (
        group &&
        group !== '*' &&
        (role === 'admin' || role === 'editor' || role === 'readonly')
      ) {
        map[group] = role;
      }
    }
  }
  return claim ? { claim, map } : { map };
}

function normalizeStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is string => typeof item === 'string' && item.length > 0);
}

function toProviderInfo(row: GateSsoRow): GateSsoProviderInfo {
  return {
    id: row.id,
    phone: row.phone,
    name: row.name,
    issuer: row.issuer,
    clientId: row.client_id,
    hasClientSecret: Boolean(row.client_secret),
    allowedDomains: normalizeStringArray(row.allowed_domains),
    autoCreate: Boolean(row.auto_create),
    roleMap: normalizeStoredRoleMap(row.role_map),
    strongAcrs: normalizeStringArray(row.strong_acrs),
    maxAgeHours: Number(row.max_age_hours) || 0,
    passwords: Boolean(row.passwords),
    defaultForNew: Boolean(row.default_for_new),
    showOnLogin: Boolean(row.show_on_login),
    nativeGoogle: Boolean(row.native_google),
    enabled: Boolean(row.enabled),
    testedAt: isoOrNull(row.tested_at),
    createdAt: isoOrNull(row.created_at) || new Date().toISOString(),
    updatedAt: isoOrNull(row.updated_at) || new Date().toISOString(),
  };
}

function toRuntimeProvider(store: Store, row: GateSsoRow): SsoProvider {
  const roleMap = normalizeStoredRoleMap(row.role_map);
  const strongAcrs = normalizeStringArray(row.strong_acrs);
  return {
    id: row.id,
    name: row.name,
    issuer: row.issuer,
    clientId: row.client_id,
    clientSecret: row.client_secret ? decrypt(store, row.client_secret) : '',
    allowedDomains: normalizeStringArray(row.allowed_domains),
    autoCreate: Boolean(row.auto_create),
    passwords: Boolean(row.passwords),
    maxAgeHours: Number(row.max_age_hours) || 0,
    ...(strongAcrs.length > 0 && { strongAcrs }),
    ...(Object.keys(roleMap.map).length > 0 && { roleMap }),
    scopePhone: row.phone,
    showOnLogin: Boolean(row.show_on_login),
    nativeGoogle: Boolean(row.native_google),
    defaultForNew: Boolean(row.default_for_new),
  };
}

/** Lists all configured SSO providers for a gate (never includes `client_secret`). */
export async function listGateSsoProviders(
  store: Store,
  phone: string,
): Promise<GateSsoProviderInfo[]> {
  const phoneKey = phoneDigits(phone);
  const rows = await all<GateSsoRow>(
    store,
    'SELECT * FROM gate_sso_providers WHERE phone = $1 ORDER BY created_at, id',
    [phoneKey],
  );
  return rows.map(toProviderInfo);
}

/** Loads a single gate SSO provider DTO scoped to `phone`, or null. */
export async function getGateSsoProvider(
  store: Store,
  phone: string,
  id: string,
): Promise<GateSsoProviderInfo | null> {
  if (!GATE_SSO_ID_RE.test(id)) return null;
  const row = await one<GateSsoRow>(
    store,
    'SELECT * FROM gate_sso_providers WHERE id = $1 AND phone = $2',
    [id, phoneDigits(phone)],
  );
  return row ? toProviderInfo(row) : null;
}

/** Loads a single gate SSO provider with decrypted `clientSecret` for runtime discovery testing. */
export async function getGateSsoProviderRuntime(
  store: Store,
  phone: string,
  id: string,
): Promise<SsoProvider | null> {
  if (!GATE_SSO_ID_RE.test(id)) return null;
  const row = await one<GateSsoRow>(
    store,
    'SELECT * FROM gate_sso_providers WHERE id = $1 AND phone = $2',
    [id, phoneDigits(phone)],
  );
  return row ? toRuntimeProvider(store, row) : null;
}

/** Loads all enabled per-gate SSO providers across verified gates for the synchronous in-memory SSO registry. */
export async function loadAllEnabledGateSsoProviders(store: Store): Promise<SsoProvider[]> {
  const rows = await all<GateSsoRow>(
    store,
    `SELECT p.*
     FROM gate_sso_providers p
     JOIN managed_gates mg ON mg.phone = p.phone AND mg.verified = true
     WHERE p.enabled = true
     ORDER BY p.created_at, p.id`,
  );
  return rows.map((row) => toRuntimeProvider(store, row));
}

/** Creates a new per-gate SSO provider with encrypted `client_secret` and a generated `g-<8-hex>` ID. */
export async function createGateSsoProvider(
  store: Store,
  phone: string,
  rawInput: unknown,
): Promise<GateSsoProviderInfo> {
  const phoneKey = phoneDigits(phone);
  const input = parseOr400(GateSsoInputSchema, rawInput);
  return transaction(store, async (tx) => {
    const countRow = await one<{ n: number }>(
      tx,
      'SELECT COUNT(*)::int AS n FROM gate_sso_providers WHERE phone = $1',
      [phoneKey],
    );
    if ((countRow?.n ?? 0) >= MAX_PROVIDERS_PER_GATE) {
      throw httpError(`At most ${MAX_PROVIDERS_PER_GATE} SSO providers are allowed per gate`, 400);
    }
    if (input.defaultForNew) {
      await run(
        tx,
        'UPDATE gate_sso_providers SET default_for_new = false, updated_at = now() WHERE phone = $1 AND default_for_new = true',
        [phoneKey],
      );
    }
    let id = '';
    for (let attempt = 0; attempt < 10; attempt++) {
      const candidate = `g-${crypto.randomBytes(4).toString('hex')}`;
      const taken = await one(tx, 'SELECT 1 AS x FROM gate_sso_providers WHERE id = $1', [
        candidate,
      ]);
      if (!taken) {
        id = candidate;
        break;
      }
    }
    if (!id) throw httpError('Could not allocate unique provider ID', 500);
    const encSecret = encrypt(tx, input.clientSecret);
    const row = await one<GateSsoRow>(
      tx,
      `INSERT INTO gate_sso_providers (
        id, phone, name, issuer, client_id, client_secret, allowed_domains, auto_create,
        role_map, strong_acrs, max_age_hours, passwords, default_for_new, show_on_login,
        native_google, enabled
      ) VALUES (
        $1, $2, $3, $4, $5, $6, $7::jsonb, $8,
        $9::jsonb, $10::jsonb, $11, $12, $13, $14,
        $15, $16
      ) RETURNING *`,
      [
        id,
        phoneKey,
        input.name,
        input.issuer,
        input.clientId,
        encSecret,
        JSON.stringify(input.allowedDomains),
        input.autoCreate,
        JSON.stringify(input.roleMap),
        JSON.stringify(input.strongAcrs),
        input.maxAgeHours,
        input.passwords,
        input.defaultForNew,
        input.showOnLogin,
        input.nativeGoogle,
        input.enabled,
      ],
    );
    if (!row) throw httpError('SSO provider could not be created', 500);
    return toProviderInfo(row);
  });
}

/**
 * Verifies that disabling or deleting `providerId` will not leave any linked user with zero remaining sign-in methods
 * (password hash usable on at least one staff gate, passkey, or another active SSO provider identity).
 */
async function assertNoLockoutWithoutProvider(
  tx: Store,
  opts: {
    phoneKey: string;
    providerId: string;
    providerName: string;
    action: 'disable' | 'delete';
  },
): Promise<void> {
  const { phoneKey, providerId, providerName, action } = opts;
  const linkedUsers = await all<{ username: string }>(
    tx,
    'SELECT DISTINCT username FROM user_identities WHERE provider = $1 ORDER BY username',
    [providerId],
  );
  if (!linkedUsers.length) return;

  const remainingProviders = (await loadAllEnabledGateSsoProviders(tx)).filter(
    (p) => p.id !== providerId,
  );
  const remainingById = new Map(remainingProviders.map((p) => [p.id, p]));

  const lockedOut: string[] = [];
  for (const { username } of linkedUsers) {
    const user = await getUser(tx, username);
    if (!user || user.invited) continue;
    const hasPasskey = Boolean(
      await one(tx, 'SELECT 1 AS x FROM passkeys WHERE username = $1 LIMIT 1', [username]),
    );
    if (hasPasskey) continue;

    const [otherIdRows, staffGates] = await Promise.all([
      all<{ provider: string }>(
        tx,
        'SELECT provider FROM user_identities WHERE username = $1 AND provider <> $2',
        [username, providerId],
      ),
      all<{ phone: string; sso_provider_id: string | null; sso_mode: string }>(
        tx,
        `SELECT ga.phone, ga.sso_provider_id, ga.sso_mode
         FROM gate_access ga
         JOIN managed_gates mg ON mg.phone = ga.phone AND mg.verified = true
         WHERE ga.username = $1 AND ga.role <> 'resident'`,
        [username],
      ),
    ]);
    const staffPhoneSet = new Set(staffGates.map((g) => g.phone));
    const otherActiveId = otherIdRows.some((r) => {
      const p = remainingById.get(r.provider);
      return Boolean(p && staffPhoneSet.has(phoneDigits(p.scopePhone)));
    });
    if (otherActiveId) continue;

    let canUsePassword = user.hasPassword;
    if (canUsePassword && staffGates.length > 0) {
      const otherIdSet = new Set(otherIdRows.map((r) => r.provider));
      const allBlocked = staffGates.every((gate) => {
        const effMode =
          gate.phone === phoneKey && gate.sso_provider_id === providerId ? 'off' : gate.sso_mode;
        const effProv =
          gate.phone === phoneKey && gate.sso_provider_id === providerId
            ? null
            : gate.sso_provider_id;
        if (effMode === 'required' && effProv) {
          const assigned = remainingById.get(effProv);
          if (assigned && phoneDigits(assigned.scopePhone) === gate.phone) return true;
        }
        return remainingProviders.some(
          (p) => phoneDigits(p.scopePhone) === gate.phone && !p.passwords && otherIdSet.has(p.id),
        );
      });
      if (allBlocked) canUsePassword = false;
    }
    if (!canUsePassword) lockedOut.push(username);
  }

  if (lockedOut.length > 0) {
    const who =
      lockedOut.length === 1
        ? `user "${lockedOut[0]}"`
        : `users ${lockedOut.map((u) => `"${u}"`).join(', ')}`;
    throw httpError(
      `Cannot ${action} "${providerName}": ${who} would have no remaining sign-in method (no password, passkey, or other active SSO provider). Have them set a password or register a passkey first.`,
      409,
    );
  }
}

/** Updates a per-gate SSO provider; blank/omitted `clientSecret` preserves existing secret; issuer/clientId changes reset `tested_at`. */
export async function updateGateSsoProvider(
  store: Store,
  phone: string,
  id: string,
  rawInput: unknown,
  _allProviders?: SsoProvider[],
): Promise<GateSsoProviderInfo> {
  if (!GATE_SSO_ID_RE.test(id)) throw httpError('SSO provider not found', 404);
  const phoneKey = phoneDigits(phone);
  const input = parseOr400(GateSsoUpdateSchema, rawInput);
  return transaction(store, async (tx) => {
    const existing = await one<GateSsoRow>(
      tx,
      'SELECT * FROM gate_sso_providers WHERE id = $1 AND phone = $2 FOR UPDATE',
      [id, phoneKey],
    );
    if (!existing) throw httpError('SSO provider not found', 404);

    const nextName = input.name ?? existing.name;
    const nextIssuer = input.issuer ?? existing.issuer;
    const nextClientId = input.clientId ?? existing.client_id;
    const nextSecret =
      input.clientSecret !== undefined && input.clientSecret !== ''
        ? encrypt(tx, input.clientSecret)
        : existing.client_secret;
    const nextDomains = input.allowedDomains ?? normalizeStringArray(existing.allowed_domains);
    const nextAutoCreate = input.autoCreate ?? Boolean(existing.auto_create);
    if (nextAutoCreate && nextDomains.length === 0) {
      throw httpError('Auto-create requires at least one allowed email domain', 400);
    }
    const nextRoleMap = input.roleMap ?? normalizeStoredRoleMap(existing.role_map);
    const nextStrongAcrs = input.strongAcrs ?? normalizeStringArray(existing.strong_acrs);
    const nextMaxAge = input.maxAgeHours ?? (Number(existing.max_age_hours) || 0);
    const nextPasswords = input.passwords ?? Boolean(existing.passwords);
    const nextDefaultForNew = input.defaultForNew ?? Boolean(existing.default_for_new);
    const nextShowOnLogin = input.showOnLogin ?? Boolean(existing.show_on_login);
    const nextNativeGoogle = input.nativeGoogle ?? Boolean(existing.native_google);
    const nextEnabled = input.enabled ?? Boolean(existing.enabled);
    const resetTested = nextIssuer !== existing.issuer || nextClientId !== existing.client_id;
    const hasNewSecret = input.clientSecret !== undefined && input.clientSecret !== '';
    if (resetTested && !hasNewSecret) {
      throw httpError('Enter the client secret when changing the issuer URL or client ID', 400);
    }

    if (existing.enabled && !nextEnabled) {
      await assertNoLockoutWithoutProvider(tx, {
        phoneKey,
        providerId: id,
        providerName: existing.name,
        action: 'disable',
      });
    }

    if (nextDefaultForNew && !existing.default_for_new) {
      await run(
        tx,
        'UPDATE gate_sso_providers SET default_for_new = false, updated_at = now() WHERE phone = $1 AND id <> $2 AND default_for_new = true',
        [phoneKey, id],
      );
    }
    const updated = await one<GateSsoRow>(
      tx,
      `UPDATE gate_sso_providers SET
        name = $3,
        issuer = $4,
        client_id = $5,
        client_secret = $6,
        allowed_domains = $7::jsonb,
        auto_create = $8,
        role_map = $9::jsonb,
        strong_acrs = $10::jsonb,
        max_age_hours = $11,
        passwords = $12,
        default_for_new = $13,
        show_on_login = $14,
        native_google = $15,
        enabled = $16,
        tested_at = CASE WHEN $17 THEN NULL ELSE tested_at END,
        updated_at = now()
       WHERE id = $1 AND phone = $2
       RETURNING *`,
      [
        id,
        phoneKey,
        nextName,
        nextIssuer,
        nextClientId,
        nextSecret,
        JSON.stringify(nextDomains),
        nextAutoCreate,
        JSON.stringify(nextRoleMap),
        JSON.stringify(nextStrongAcrs),
        nextMaxAge,
        nextPasswords,
        nextDefaultForNew,
        nextShowOnLogin,
        nextNativeGoogle,
        nextEnabled,
        resetTested,
      ],
    );
    if (!updated) throw httpError('SSO provider could not be updated', 500);
    if (resetTested) {
      await run(tx, 'DELETE FROM user_identities WHERE provider = $1', [id]);
    }
    return toProviderInfo(updated);
  });
}

/** Marks a per-gate SSO provider as discovery-tested (`tested_at = now()`) and returns its ISO timestamp. */
export async function markGateSsoTested(store: Store, phone: string, id: string): Promise<string> {
  if (!GATE_SSO_ID_RE.test(id)) throw httpError('SSO provider not found', 404);
  const row = await one<{ tested_at: string | Date }>(
    store,
    'UPDATE gate_sso_providers SET tested_at = now(), updated_at = now() WHERE id = $1 AND phone = $2 RETURNING tested_at',
    [id, phoneDigits(phone)],
  );
  if (!row) throw httpError('SSO provider not found', 404);
  return isoOrNull(row.tested_at) || new Date().toISOString();
}

/**
 * Deletes a per-gate SSO provider after verifying that removing its linked identities and resetting `gate_access`
 * will not lock any user out of all sign-in methods (password, passkey, or another active SSO provider).
 */
export async function deleteGateSsoProvider(
  store: Store,
  phone: string,
  id: string,
  _allProviders?: SsoProvider[],
): Promise<{ name: string; affectedUsers: number }> {
  if (!GATE_SSO_ID_RE.test(id)) throw httpError('SSO provider not found', 404);
  const phoneKey = phoneDigits(phone);
  return transaction(store, async (tx) => {
    const existing = await one<{ id: string; name: string }>(
      tx,
      'SELECT id, name FROM gate_sso_providers WHERE id = $1 AND phone = $2 FOR UPDATE',
      [id, phoneKey],
    );
    if (!existing) throw httpError('SSO provider not found', 404);

    await assertNoLockoutWithoutProvider(tx, {
      phoneKey,
      providerId: id,
      providerName: existing.name,
      action: 'delete',
    });

    const linkedRow = await one<{ n: number }>(
      tx,
      'SELECT COUNT(DISTINCT username)::int AS n FROM user_identities WHERE provider = $1',
      [id],
    );
    const resetCount = await run(
      tx,
      "UPDATE gate_access SET sso_mode = 'off', sso_provider_id = NULL WHERE phone = $1 AND sso_provider_id = $2",
      [phoneKey, id],
    );
    const deletedIds = await run(tx, 'DELETE FROM user_identities WHERE provider = $1', [id]);
    await run(tx, 'DELETE FROM gate_sso_providers WHERE id = $1 AND phone = $2', [id, phoneKey]);
    return {
      name: existing.name,
      affectedUsers: Math.max(linkedRow?.n ?? 0, resetCount, deletedIds),
    };
  });
}

/**
 * Bulk-applies an enabled gate SSO provider to all non-resident staff/admin users on `phone`.
 * Requiring SSO (`ssoMode = 'required'`) demands both a successful Test Discovery (`tested_at != null`) and at least
 * one gate admin with a linked identity for this provider to prevent admin lockout.
 */
export async function applyGateSsoToAllStaff(
  store: Store,
  phone: string,
  id: string,
  ssoMode: 'optional' | 'required',
): Promise<{ updatedCount: number; providerName: string }> {
  if (!GATE_SSO_ID_RE.test(id)) throw httpError('SSO provider not found', 404);
  const parsed = parseOr400(GateSsoApplyAllSchema, { ssoMode });
  const phoneKey = phoneDigits(phone);
  return transaction(store, async (tx) => {
    const provider = await one<{
      id: string;
      name: string;
      enabled: boolean;
      tested_at: string | Date | null;
    }>(
      tx,
      'SELECT id, name, enabled, tested_at FROM gate_sso_providers WHERE id = $1 AND phone = $2 FOR UPDATE',
      [id, phoneKey],
    );
    if (!provider) throw httpError('SSO provider not found', 404);
    if (!provider.enabled)
      throw httpError('Enable this SSO provider before applying it to gate staff', 409);
    if (parsed.ssoMode === 'required') {
      if (!provider.tested_at) {
        throw httpError('Run Test Discovery successfully before requiring SSO for all staff', 409);
      }
      const linkedAdmin = await one<{ x: number }>(
        tx,
        `SELECT 1 AS x
         FROM gate_access ga
         JOIN user_identities ui ON ui.username = ga.username AND ui.provider = $2
         WHERE ga.phone = $1 AND ga.role = 'admin'
         LIMIT 1`,
        [phoneKey, id],
      );
      if (!linkedAdmin) {
        throw httpError(
          'At least one gate admin must link and verify sign-in with this provider before requiring SSO for all staff',
          409,
        );
      }
    }
    const updatedCount = await run(
      tx,
      "UPDATE gate_access SET sso_provider_id = $2, sso_mode = $3 WHERE phone = $1 AND role <> 'resident'",
      [phoneKey, id, parsed.ssoMode],
    );
    return { updatedCount, providerName: provider.name };
  });
}

/** Sets per-user SSO mode and provider on a gate (staff/admin ONLY; always rejects residents with 400). */
export async function setUserGateSso(
  store: Store,
  phone: string,
  username: string,
  opts: { ssoMode: SsoMode; ssoProviderId?: string | null },
): Promise<void> {
  const parsed = parseOr400(UserGateSsoSchema, opts);
  const phoneKey = phoneDigits(phone);
  const name = userKey(username);
  const access = await one<{ role: GateRole }>(
    store,
    'SELECT role FROM gate_access WHERE phone = $1 AND username = $2',
    [phoneKey, name],
  );
  if (!access) throw httpError(`"${name}" has no access to this gate`, 404);
  if (access.role === 'resident') {
    throw httpError('Single sign-on is only available for staff and admin accounts', 400);
  }
  if (parsed.ssoMode === 'off') {
    await run(
      store,
      "UPDATE gate_access SET sso_provider_id = NULL, sso_mode = 'off' WHERE phone = $1 AND username = $2",
      [phoneKey, name],
    );
    return;
  }
  if (!parsed.ssoProviderId) {
    throw httpError('Choose an SSO provider for this gate', 400);
  }
  const provider = await one<{ id: string; enabled: boolean }>(
    store,
    'SELECT id, enabled FROM gate_sso_providers WHERE id = $1 AND phone = $2',
    [parsed.ssoProviderId, phoneKey],
  );
  if (!provider) {
    throw httpError('SSO provider not found for this gate', 404);
  }
  if (!provider.enabled) {
    throw httpError('Enable this SSO provider before assigning it to staff.', 409);
  }
  await run(
    store,
    'UPDATE gate_access SET sso_provider_id = $3, sso_mode = $4 WHERE phone = $1 AND username = $2',
    [phoneKey, name, provider.id, parsed.ssoMode],
  );
}

/** Auto-assigns the gate's `default_for_new = true` enabled SSO provider (`sso_mode = 'optional'`) to a new staff user. */
export async function assignDefaultGateSso(
  store: Store,
  phone: string,
  username: string,
): Promise<string | null> {
  const phoneKey = phoneDigits(phone);
  const name = userKey(username);
  const def = await one<{ id: string }>(
    store,
    'SELECT id FROM gate_sso_providers WHERE phone = $1 AND enabled = true AND default_for_new = true ORDER BY created_at, id LIMIT 1',
    [phoneKey],
  );
  if (!def) return null;
  await run(
    store,
    "UPDATE gate_access SET sso_provider_id = $3, sso_mode = 'optional' WHERE phone = $1 AND username = $2 AND role <> 'resident'",
    [phoneKey, name, def.id],
  );
  return def.id;
}

/**
 * Tests OIDC discovery (`/.well-known/openid-configuration`) and `jwks_uri` through the SSRF-guarded fetch wrapper.
 */
export async function testGateSsoDiscovery(
  provider: SsoProvider,
  opts: { allowLocal?: boolean; customFetch?: typeof fetch; dnsLookup?: DnsLookupFn } = {},
): Promise<GateSsoDiscoveryDiagnostics> {
  const allowLocal = Boolean(opts.allowLocal);
  const normalizedIssuer = validateOidcIssuerUrl(provider.issuer, { allowLocal });
  const safeFetch = createSafeOidcFetch({
    allowLocal,
    ...(opts.customFetch && { baseFetch: opts.customFetch }),
    dnsLookup: opts.dnsLookup,
  });

  const discoveryUrl = `${normalizedIssuer}/.well-known/openid-configuration`;
  let res: Response;
  try {
    res = await safeFetch(discoveryUrl, { headers: { accept: 'application/json' } });
  } catch (err) {
    const httpErr = err as Error & { status?: number };
    if (httpErr.status) throw httpErr;
    throw httpError(`Discovery request failed: ${httpErr.message}`, 502);
  }
  if (!res.ok) throw httpError(`OIDC discovery returned HTTP ${res.status}`, 502);

  let doc: Record<string, unknown>;
  try {
    const parsed = await res.json();
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      throw new Error('not an object');
    doc = parsed as Record<string, unknown>;
  } catch {
    throw httpError('OIDC discovery response was not a valid JSON object', 502);
  }

  const discoveredIssuer = typeof doc.issuer === 'string' ? doc.issuer.trim() : '';
  const authorizationEndpoint =
    typeof doc.authorization_endpoint === 'string' ? doc.authorization_endpoint.trim() : '';
  const tokenEndpoint = typeof doc.token_endpoint === 'string' ? doc.token_endpoint.trim() : '';
  const jwksUri = typeof doc.jwks_uri === 'string' ? doc.jwks_uri.trim() : '';

  if (!discoveredIssuer || !authorizationEndpoint || !tokenEndpoint || !jwksUri) {
    throw httpError(
      'OIDC discovery document is missing required endpoints (issuer, authorization_endpoint, token_endpoint, jwks_uri)',
      502,
    );
  }
  if (discoveredIssuer.replace(/\/+$/, '') !== normalizedIssuer) {
    throw httpError(
      `OIDC discovery issuer mismatch: expected ${normalizedIssuer}, got ${discoveredIssuer}`,
      502,
    );
  }

  let jwksRes: Response;
  try {
    jwksRes = await safeFetch(jwksUri, { headers: { accept: 'application/json' } });
  } catch (err) {
    const httpErr = err as Error & { status?: number };
    if (httpErr.status) throw httpErr;
    throw httpError(`JWKS fetch failed: ${httpErr.message}`, 502);
  }
  if (!jwksRes.ok) throw httpError(`OIDC JWKS endpoint returned HTTP ${jwksRes.status}`, 502);

  let jwksDoc: { keys?: unknown };
  try {
    jwksDoc = (await jwksRes.json()) as { keys?: unknown };
  } catch {
    throw httpError('OIDC JWKS response was not valid JSON', 502);
  }
  if (!Array.isArray(jwksDoc?.keys) || jwksDoc.keys.length === 0) {
    throw httpError('OIDC JWKS response did not contain any signing keys', 502);
  }

  const claimsSupported = Array.isArray(doc.claims_supported) ? doc.claims_supported : null;
  return {
    ok: true,
    issuerMatch: true,
    issuer: discoveredIssuer,
    authorizationEndpoint,
    tokenEndpoint,
    jwksUri,
    jwksCount: jwksDoc.keys.length,
    supportsAuthTime: claimsSupported ? claimsSupported.includes('auth_time') : null,
  };
}

/**
 * Staff-only pre-authentication SSO discovery used by `POST /api/auth/lookup` and `POST /api/sso/discover`.
 * Resident-only accounts ALWAYS receive `{ providers: [], ssoRequired: false }`.
 */
export async function discoverStaffSso(
  store: Store,
  identifier: string,
  allProviders: SsoProvider[],
): Promise<StaffSsoDiscoveryResult> {
  const raw = String(identifier || '').trim();
  if (!raw || !allProviders.length) return { providers: [], ssoRequired: false };
  const key = userKey(raw);
  const byId = new Map(allProviders.map((p) => [p.id, p]));

  const user = await one<{ username: string; email: string | null }>(
    store,
    `SELECT username, email
     FROM users
     WHERE username = $1 OR (email IS NOT NULL AND email <> '' AND LOWER(email) = LOWER($2))
     LIMIT 1`,
    [key, raw],
  );

  if (user) {
    const staffGates = await all<{
      phone: string;
      sso_provider_id: string | null;
      sso_mode: string;
    }>(
      store,
      `SELECT ga.phone, ga.sso_provider_id, ga.sso_mode
       FROM gate_access ga
       JOIN managed_gates mg ON mg.phone = ga.phone AND mg.verified = true
       WHERE ga.username = $1 AND ga.role <> 'resident'`,
      [user.username],
    );

    // Resident-only (or zero staff gates): NEVER expose SSO.
    if (!staffGates.length) return { providers: [], ssoRequired: false };

    const staffPhones = new Set(staffGates.map((g) => g.phone));
    const matched = new Map<string, SsoProvider>();

    // 1a. Providers assigned on their staff gate_access rows (optional or required).
    for (const gate of staffGates) {
      if (gate.sso_provider_id && (gate.sso_mode === 'optional' || gate.sso_mode === 'required')) {
        const provider = byId.get(gate.sso_provider_id);
        if (provider && phoneDigits(provider.scopePhone) === gate.phone) {
          matched.set(provider.id, provider);
        }
      }
    }

    // 1b. Providers already linked in user_identities for this user.
    const linked = await all<{ provider: string }>(
      store,
      'SELECT provider FROM user_identities WHERE username = $1 ORDER BY linked_at',
      [user.username],
    );
    for (const row of linked) {
      const provider = byId.get(row.provider);
      if (provider && staffPhones.has(phoneDigits(provider.scopePhone))) {
        matched.set(provider.id, provider);
      }
    }

    // 1c. Enabled providers on the user's staff gates with no domain restriction or matching their confirmed email domain.
    const confirmedEmail = (user.email || '').trim().toLowerCase();
    const atIdx = confirmedEmail.indexOf('@');
    const domain = atIdx > 0 ? confirmedEmail.slice(atIdx + 1) : '';
    for (const provider of allProviders) {
      if (!staffPhones.has(phoneDigits(provider.scopePhone))) continue;
      if (
        provider.allowedDomains.length === 0 ||
        (domain && provider.allowedDomains.includes(domain))
      ) {
        matched.set(provider.id, provider);
      }
    }

    const providers = [...matched.values()].map(toPublicSsoInfo);
    const blockers =
      providers.length > 0 ? await passwordBlockers(store, user.username, allProviders) : [];
    return { providers, ssoRequired: providers.length > 0 && blockers.length > 0 };
  }

  // 2. Unknown identifier looking like an email address (anti-enumeration for corporate domains / auto-create).
  const atIdx = raw.indexOf('@');
  if (atIdx > 0 && atIdx < raw.length - 1) {
    const domain = raw.slice(atIdx + 1).toLowerCase();
    const providers = allProviders
      .filter((provider) => provider.allowedDomains.includes(domain))
      .map(toPublicSsoInfo);
    return { providers, ssoRequired: false };
  }

  return { providers: [], ssoRequired: false };
}
