/**
 * @module src/share-invites
 *
 * Recipient-accepted gate share invitations (`gate_share_invites`), covering both staff invites
 * (`portal_code IS NULL`) and per-unit Resident Portal binds (`portal_code = <canonical code>`).
 *
 * Global lock order (`A4-04`) enforced by every transaction touching invites or `resident_portal`:
 *   1. `managed_gates` (ascending `phone`, `FOR KEY SHARE` or `FOR UPDATE`)
 *   2. `resident_portal` (ascending `(phone, code)`, `FOR UPDATE`)
 *   3. `users` (ascending `username`, `FOR UPDATE` or creator `FOR KEY SHARE`)
 *   4. `api_keys` (creator `FOR KEY SHARE` or `FOR UPDATE`)
 *   5. `gate_share_invites`
 */
import crypto from 'node:crypto';
import { all, one, phoneDigits, run, transaction, type Store } from './db.ts';
import { httpError } from './errors.ts';
import { getFamilyAdapter } from './families/index.ts';
import { noteKey, userKey } from './text.ts';
import type { GateRole, ResidentRow, SystemFamily } from './types.ts';

export const SHARE_INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const INVITE_ID_RE = /^[0-9a-f]{32}$/;

const ROLE_RANK: Record<GateRole, number> = {
  resident: 0,
  readonly: 1,
  editor: 2,
  admin: 3,
};

export type InviteActor =
  { kind: 'user'; username: string } | { kind: 'api_key'; apiKeyId: string; label: string };

export type GateShareInviteStatus = 'pending' | 'accepted' | 'declined' | 'revoked' | 'expired';

export interface GateShareInvite {
  id: string;
  phone: string;
  targetUsername: string;
  role: GateRole;
  portalCode: string | null;
  invitedBy: string;
  invitedByKind: 'user' | 'api_key';
  status: GateShareInviteStatus;
  createdAt: string;
  expiresAt: string;
  respondedAt: string | null;
  gateName?: string;
  siteName?: string;
}

interface InviteRow {
  id: string;
  phone: string;
  target_username: string;
  role: GateRole;
  portal_code: string | null;
  invited_by_kind: 'user' | 'api_key';
  invited_by_user: string | null;
  invited_by_api_key_id: string | null;
  invited_by_label: string;
  status: GateShareInviteStatus;
  created_at: string | Date;
  expires_at: string | Date;
  responded_at: string | Date | null;
  site_name?: string | null;
}

function toIso(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function fromRow(row: InviteRow): GateShareInvite {
  const siteName =
    typeof row.site_name === 'string' && row.site_name.trim() ? row.site_name.trim() : undefined;
  return {
    id: row.id,
    phone: row.phone,
    targetUsername: row.target_username,
    role: row.role,
    portalCode: row.portal_code,
    invitedBy: row.invited_by_label,
    invitedByKind: row.invited_by_kind,
    status: row.status,
    createdAt: toIso(row.created_at),
    expiresAt: toIso(row.expires_at),
    respondedAt: row.responded_at ? toIso(row.responded_at) : null,
    ...(siteName ? { gateName: siteName, siteName } : {}),
  };
}

export interface CreateShareInviteInput {
  phone: string;
  targetUsername: string;
  role: GateRole;
  portalCode?: string | null;
  actor: InviteActor;
  ttlMs?: number;
}

/**
 * Creates or refreshes a pending `gate_share_invites` row under the global invite lock order (`A4-01`, `A4-04`).
 * Creator existence is locked `FOR KEY SHARE` before inserting so concurrent deletion cannot leave dangling pending invites.
 */
export async function createShareInvite(
  storeOrTx: Store,
  input: CreateShareInviteInput,
  opts: { inTx?: boolean } = {},
): Promise<GateShareInvite> {
  const phoneKey = phoneDigits(input.phone);
  const target = userKey(input.targetUsername);
  const portalCode = input.portalCode ? noteKey(input.portalCode) : null;
  const ttlMs =
    typeof input.ttlMs === 'number' && Number.isFinite(input.ttlMs) && input.ttlMs > 0
      ? input.ttlMs
      : SHARE_INVITE_TTL_MS;
  const actorLabel =
    input.actor.kind === 'user'
      ? userKey(input.actor.username)
      : String(input.actor.label || input.actor.apiKeyId).trim();
  if (!actorLabel) throw httpError('Inviter label is required', 400);
  if (portalCode !== null && input.role !== 'resident') {
    throw httpError('Resident portal invites must use the resident role', 400);
  }

  const execute = async (tx: Store): Promise<GateShareInvite> => {
    // 1. managed_gates FOR KEY SHARE
    const gate = await one<{ phone: string }>(
      tx,
      'SELECT phone FROM managed_gates WHERE phone = $1 FOR KEY SHARE',
      [phoneKey],
    );
    if (!gate) throw httpError('Gate not found', 404);

    // 2. resident_portal FOR UPDATE (when portal-scoped)
    if (portalCode !== null) {
      await one(tx, 'SELECT code FROM resident_portal WHERE phone = $1 AND code = $2 FOR UPDATE', [
        phoneKey,
        portalCode,
      ]);
    }

    // 3. users in ascending username order (target FOR UPDATE, user actor FOR KEY SHARE)
    if (input.actor.kind === 'user') {
      const actorName = userKey(input.actor.username);
      const usernames = actorName === target ? [target] : [target, actorName].sort();
      for (const name of usernames) {
        if (name === target) {
          const targetRow = await one<{ username: string }>(
            tx,
            'SELECT username FROM users WHERE username = $1 FOR UPDATE',
            [name],
          );
          if (!targetRow) throw httpError(`There is no user "${target}"`, 404);
        } else {
          const actorRow = await one<{ username: string }>(
            tx,
            'SELECT username FROM users WHERE username = $1 FOR KEY SHARE',
            [name],
          );
          if (!actorRow) throw httpError('Inviter account no longer exists', 409);
        }
      }
    } else {
      const targetRow = await one<{ username: string }>(
        tx,
        'SELECT username FROM users WHERE username = $1 FOR UPDATE',
        [target],
      );
      if (!targetRow) throw httpError(`There is no user "${target}"`, 404);
    }

    // 4. api_keys FOR KEY SHARE (when actor is an API key)
    if (input.actor.kind === 'api_key') {
      const keyRow = await one<{ id: string }>(
        tx,
        'SELECT id FROM api_keys WHERE phone = $1 AND id = $2 FOR KEY SHARE',
        [phoneKey, input.actor.apiKeyId],
      );
      if (!keyRow) throw httpError('Inviting API key no longer exists', 409);
    }

    // 5. Expire stale pending rows for this slot, then upsert/refresh or insert.
    await run(
      tx,
      `UPDATE gate_share_invites
       SET status = 'expired', responded_at = now()
       WHERE status = 'pending' AND expires_at <= now()
         AND phone = $1 AND target_username = $2 AND COALESCE(portal_code, '') = COALESCE($3, '')`,
      [phoneKey, target, portalCode],
    );

    const now = new Date();
    const expiresAt = new Date(now.getTime() + ttlMs).toISOString();
    const invitedByUser = input.actor.kind === 'user' ? userKey(input.actor.username) : null;
    const invitedByApiKeyId = input.actor.kind === 'api_key' ? input.actor.apiKeyId : null;

    const existing = await one<InviteRow>(
      tx,
      `SELECT * FROM gate_share_invites
       WHERE status = 'pending'
         AND phone = $1 AND target_username = $2 AND COALESCE(portal_code, '') = COALESCE($3, '')
       FOR UPDATE`,
      [phoneKey, target, portalCode],
    );
    if (existing) {
      const refreshed = await one<InviteRow>(
        tx,
        `UPDATE gate_share_invites
         SET role = $2,
             invited_by_kind = $3,
             invited_by_user = $4,
             invited_by_api_key_id = $5,
             invited_by_label = $6,
             expires_at = $7
         WHERE id = $1
         RETURNING *`,
        [
          existing.id,
          input.role,
          input.actor.kind,
          invitedByUser,
          invitedByApiKeyId,
          actorLabel,
          expiresAt,
        ],
      );
      if (!refreshed) throw new Error('Failed to refresh share invite');
      return fromRow(refreshed);
    }

    const id = crypto.randomBytes(16).toString('hex');
    const inserted = await one<InviteRow>(
      tx,
      `INSERT INTO gate_share_invites
         (id, phone, target_username, role, portal_code, invited_by_kind, invited_by_user, invited_by_api_key_id, invited_by_label, status, created_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'pending', $10, $11)
       RETURNING *`,
      [
        id,
        phoneKey,
        target,
        input.role,
        portalCode,
        input.actor.kind,
        invitedByUser,
        invitedByApiKeyId,
        actorLabel,
        now.toISOString(),
        expiresAt,
      ],
    );
    if (!inserted) throw new Error('Failed to create share invite');
    return fromRow(inserted);
  };

  return opts.inTx ? execute(storeOrTx) : transaction(storeOrTx, execute);
}

/** Lists active (unexpired pending) outgoing share invites for a gate. */
export async function listGateShareInvites(
  store: Store,
  phone: string,
): Promise<GateShareInvite[]> {
  const phoneKey = phoneDigits(phone);
  await run(
    store,
    `UPDATE gate_share_invites
     SET status = 'expired', responded_at = now()
     WHERE phone = $1 AND status = 'pending' AND expires_at <= now()`,
    [phoneKey],
  );
  const rows = await all<InviteRow>(
    store,
    `SELECT * FROM gate_share_invites
     WHERE phone = $1 AND status = 'pending' AND expires_at > now()
     ORDER BY created_at DESC, id DESC`,
    [phoneKey],
  );
  return rows.map(fromRow);
}

/** Revokes a pending outgoing share invite on `phone`. */
export async function revokeGateShareInvite(
  store: Store,
  phone: string,
  id: string,
): Promise<GateShareInvite> {
  if (!INVITE_ID_RE.test(id)) throw httpError('Share invitation not found', 404);
  const row = await one<InviteRow>(
    store,
    `UPDATE gate_share_invites
     SET status = 'revoked', responded_at = now()
     WHERE phone = $1 AND id = $2 AND status = 'pending'
     RETURNING *`,
    [phoneDigits(phone), id],
  );
  if (!row) throw httpError('Share invitation not found', 404);
  return fromRow(row);
}

/** Lists active (unexpired pending) incoming share invites addressed to `username`. */
export async function listMyShareInvites(
  store: Store,
  username: string,
): Promise<GateShareInvite[]> {
  const rows = await all<InviteRow>(
    store,
    `SELECT i.*, p.data->'gateConfig'->>'siteName' AS site_name
     FROM gate_share_invites i
     LEFT JOIN prefs p ON p.phone = i.phone
     WHERE i.target_username = $1 AND i.status = 'pending' AND i.expires_at > now()
     ORDER BY i.created_at DESC, i.id DESC`,
    [userKey(username)],
  );
  return rows.map(fromRow);
}

/** Counts active (unexpired pending) incoming share invites addressed to `username`. */
export async function countPendingShareInvites(store: Store, username: string): Promise<number> {
  const row = await one<{ n: number }>(
    store,
    `SELECT COUNT(*)::int AS n FROM gate_share_invites
     WHERE target_username = $1 AND status = 'pending' AND expires_at > now()`,
    [userKey(username)],
  );
  return Number(row?.n ?? 0);
}

export interface AcceptShareInviteOptions {
  isSocialResident: boolean;
  hasStepUp: boolean;
}

/**
 * Accepts a pending share invite addressed to `username` under the global lock order (`A4-02`, `A4-04`).
 * When `portal_code IS NOT NULL`, revalidates both the `resident_portal` slot and an eligible `gate_residents` row.
 */
export async function acceptShareInvite(
  store: Store,
  username: string,
  id: string,
  opts: AcceptShareInviteOptions,
): Promise<GateShareInvite> {
  if (!INVITE_ID_RE.test(id)) throw httpError('Share invitation not found', 404);
  const name = userKey(username);
  const peek = await one<{ phone: string; portal_code: string | null; target_username: string }>(
    store,
    'SELECT phone, portal_code, target_username FROM gate_share_invites WHERE id = $1',
    [id],
  );
  if (!peek || peek.target_username !== name) throw httpError('Share invitation not found', 404);

  const outcome = await transaction(
    store,
    async (tx): Promise<{ expired: true } | { expired: false; invite: GateShareInvite }> => {
      // 1. managed_gates FOR KEY SHARE
      const gate = await one<{ phone: string; system_family: SystemFamily }>(
        tx,
        'SELECT phone, system_family FROM managed_gates WHERE phone = $1 FOR KEY SHARE',
        [peek.phone],
      );
      if (!gate) throw httpError('Gate not found', 404);

      // 2. resident_portal FOR UPDATE (when portal-scoped)
      const portalRow =
        peek.portal_code !== null
          ? await one<{ email: string; enabled: boolean; username: string | null }>(
              tx,
              'SELECT email, enabled, username FROM resident_portal WHERE phone = $1 AND code = $2 FOR UPDATE',
              [peek.phone, peek.portal_code],
            )
          : null;

      // 3. users FOR UPDATE
      const userRow = await one<{ username: string; email: string | null }>(
        tx,
        'SELECT username, email FROM users WHERE username = $1 FOR UPDATE',
        [name],
      );
      if (!userRow) throw httpError('Account not found', 404);

      // 4. gate_share_invites FOR UPDATE
      const invite = await one<InviteRow>(
        tx,
        'SELECT * FROM gate_share_invites WHERE id = $1 FOR UPDATE',
        [id],
      );
      if (!invite || invite.target_username !== name) {
        throw httpError('Share invitation not found', 404);
      }
      if (invite.phone !== peek.phone || (invite.portal_code ?? null) !== peek.portal_code) {
        throw httpError('This invitation has changed and can no longer be accepted.', 409);
      }
      if (invite.status !== 'pending') {
        throw httpError('This invitation is no longer pending.', 409);
      }
      if (new Date(invite.expires_at).getTime() <= Date.now()) {
        await run(
          tx,
          "UPDATE gate_share_invites SET status = 'expired', responded_at = now() WHERE id = $1",
          [id],
        );
        return { expired: true };
      }

      if (opts.isSocialResident && invite.role !== 'resident') {
        throw httpError(
          'Social sign-in accounts can only accept Resident Portal invitations.',
          403,
        );
      }
      if (invite.role === 'admin' && !opts.hasStepUp) {
        throw Object.assign(
          httpError(
            "Confirm it's you before accepting an administrator invitation.",
            403,
            'STEP_UP_REQUIRED',
          ),
          { stepUp: true },
        );
      }

      const now = new Date().toISOString();
      if (invite.portal_code !== null) {
        const userEmail = (userRow.email || '').trim().toLowerCase();
        if (
          !portalRow ||
          !portalRow.enabled ||
          portalRow.username !== null ||
          !userEmail ||
          portalRow.email.trim().toLowerCase() !== userEmail
        ) {
          throw httpError(
            'This Resident Portal unit is no longer available for your account.',
            409,
          );
        }
        const { portalEligibility } = getFamilyAdapter(gate.system_family).directory;
        if (!portalEligibility.isBindableKey(invite.portal_code, invite.portal_code)) {
          throw httpError('This unit is no longer eligible for Resident Portal access.', 409);
        }
        const dirRow = await one<{
          type: string;
          slot_meta: { deviceOnly?: boolean; slotIndex?: number } | null;
        }>(
          tx,
          `SELECT type, slot_meta FROM gate_residents
           WHERE phone = $1
             AND COALESCE(NULLIF(ltrim(regexp_replace(directory_code, '[^0-9]', '', 'g'), '0'), ''), '0') = $2
           ORDER BY seq LIMIT 1`,
          [invite.phone, invite.portal_code],
        );
        if (
          !dirRow ||
          (portalEligibility.hasDeviceOnlySlots &&
            !portalEligibility.isRowEligible({
              type: dirRow.type as ResidentRow['type'],
              deviceOnly: dirRow.slot_meta?.deviceOnly,
              slotIndex: dirRow.slot_meta?.slotIndex,
            }))
        ) {
          throw httpError('This unit is no longer in the gate directory.', 409);
        }
        await run(
          tx,
          'UPDATE resident_portal SET username = $3, updated_by = $3, updated_at = $4 WHERE phone = $1 AND code = $2',
          [invite.phone, invite.portal_code, name, now],
        );
      }

      const existingAccess = await one<{ role: GateRole }>(
        tx,
        'SELECT role FROM gate_access WHERE phone = $1 AND username = $2',
        [invite.phone, name],
      );
      if (!existingAccess) {
        await run(
          tx,
          `INSERT INTO gate_access (phone, username, role, granted_by, granted_at)
           VALUES ($1, $2, $3, $4, $5)`,
          [invite.phone, name, invite.role, invite.invited_by_label, now],
        );
      } else if (ROLE_RANK[invite.role] > ROLE_RANK[existingAccess.role]) {
        await run(
          tx,
          'UPDATE gate_access SET role = $3, granted_by = $4, granted_at = $5 WHERE phone = $1 AND username = $2',
          [invite.phone, name, invite.role, invite.invited_by_label, now],
        );
      }

      const updated = await one<InviteRow>(
        tx,
        `UPDATE gate_share_invites
         SET status = 'accepted', responded_at = now()
         WHERE id = $1
         RETURNING *`,
        [id],
      );
      if (!updated) throw new Error('Failed to mark share invite accepted');
      return { expired: false, invite: fromRow(updated) };
    },
  );

  if (outcome.expired) {
    throw httpError('This invitation has expired.', 409);
  }
  return outcome.invite;
}

/** Declines a pending share invite addressed to `username`. */
export async function declineShareInvite(
  store: Store,
  username: string,
  id: string,
): Promise<GateShareInvite> {
  if (!INVITE_ID_RE.test(id)) throw httpError('Share invitation not found', 404);
  const name = userKey(username);
  const outcome = await transaction(
    store,
    async (tx): Promise<{ expired: true } | { expired: false; invite: GateShareInvite }> => {
      const invite = await one<InviteRow>(
        tx,
        'SELECT * FROM gate_share_invites WHERE id = $1 FOR UPDATE',
        [id],
      );
      if (!invite || invite.target_username !== name) {
        throw httpError('Share invitation not found', 404);
      }
      if (invite.status !== 'pending') {
        throw httpError('This invitation is no longer pending.', 409);
      }
      if (new Date(invite.expires_at).getTime() <= Date.now()) {
        await run(
          tx,
          "UPDATE gate_share_invites SET status = 'expired', responded_at = now() WHERE id = $1",
          [id],
        );
        return { expired: true };
      }
      const updated = await one<InviteRow>(
        tx,
        `UPDATE gate_share_invites
         SET status = 'declined', responded_at = now()
         WHERE id = $1
         RETURNING *`,
        [id],
      );
      if (!updated) throw new Error('Failed to decline share invite');
      return { expired: false, invite: fromRow(updated) };
    },
  );
  if (outcome.expired) {
    throw httpError('This invitation has expired.', 409);
  }
  return outcome.invite;
}

/** Revokes pending portal-scoped share invites on `phone` (optionally limited to specific canonical `portalCodes`). */
export async function revokePendingPortalInvites(
  tx: Store,
  phone: string,
  portalCodes?: readonly string[],
): Promise<number> {
  const phoneKey = phoneDigits(phone);
  if (portalCodes !== undefined) {
    const keys = [...new Set(portalCodes.map((c) => noteKey(c)).filter(Boolean))];
    if (keys.length === 0) return 0;
    return run(
      tx,
      `UPDATE gate_share_invites
       SET status = 'revoked', responded_at = now()
       WHERE phone = $1
         AND status = 'pending'
         AND portal_code IS NOT NULL
         AND COALESCE(NULLIF(ltrim(regexp_replace(portal_code, '[^0-9]', '', 'g'), '0'), ''), '0') = ANY($2::text[])`,
      [phoneKey, keys],
    );
  }
  return run(
    tx,
    `UPDATE gate_share_invites
     SET status = 'revoked', responded_at = now()
     WHERE phone = $1 AND status = 'pending' AND portal_code IS NOT NULL`,
    [phoneKey],
  );
}
