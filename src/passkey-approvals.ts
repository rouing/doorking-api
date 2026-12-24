/**
 * @module src/passkey-approvals
 *
 * Approving another device: a signed-in session that has just confirmed with a passkey creates a one-time code; a
 * session of the same account on another device enters it to add a passkey there (one with no passkey of its own to
 * confirm with, e.g. when the account's passkey is on a laptop that can't scan a QR code). Codes are kept in memory
 * for APPROVAL_MS, one per account (a new one replaces it), and are dropped after MAX_WRONG wrong tries or when a
 * passkey is added.
 */
import crypto from 'node:crypto';
import { TtlMap } from './shared.ts';
import { toText } from './text.ts';
import { userKey } from './users.ts';

export const APPROVAL_MS = 10 * 60000;
const LETTERS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0/O, 1/I/L
const CODE_LENGTH = 8;
const MAX_WRONG = 5;

interface Approval {
  code: string;
  wrong: number;
}

/**
 * The code as typed: case and anything but letters and digits ignored ("abcd-efgh" is ABCDEFGH).
 */
const normalized = (given: unknown) =>
  toText(given)
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');

export class PasskeyApprovals {
  private readonly approvals = new TtlMap<Approval>(APPROVAL_MS + 1); // APPROVAL_MS inclusive

  create(username: string, now = Date.now()): { code: string; expiresAt: string } {
    const code = Array.from(
      { length: CODE_LENGTH },
      () => LETTERS[crypto.randomInt(LETTERS.length)],
    ).join('');
    this.approvals.set(username, { code, wrong: 0 }, now);
    return { code, expiresAt: new Date(now + APPROVAL_MS).toISOString() };
  }

  /** True when `given` is the account's current code. A wrong code counts against it. */
  accepts(username: string, given: unknown, now = Date.now()): boolean {
    const approval = this.approvals.get(username, now);
    if (!approval) return false;
    const typed = Buffer.from(normalized(given));
    if (typed.length === CODE_LENGTH && crypto.timingSafeEqual(typed, Buffer.from(approval.code)))
      return true;
    if (++approval.wrong >= MAX_WRONG) this.approvals.delete(username);
    return false;
  }

  drop(username: string): void {
    this.approvals.delete(username);
  }
  sweep(now = Date.now()): void {
    this.approvals.sweep(now);
  }
}

export const PUSH_APPROVAL_TTL_MS = 3 * 60000;
type PushApprovalStatus = 'pending' | 'approved' | 'denied' | 'expired';

interface PushApprovalCreated {
  id: string;
  numberMatch: number;
  choices: [number, number, number];
  challenge: string;
  expiresAt: string;
}

interface PushApprovalRequesterView {
  id: string;
  status: PushApprovalStatus;
  approvalCode?: string;
  expiresAt: string;
}

interface PushApprovalPendingItem {
  id: string;
  deviceLabel: string;
  ip: string;
  createdAt: string;
  expiresAt: string;
  choices: [number, number, number];
  challenge: string;
}

interface PushApprovalPendingInternal extends PushApprovalPendingItem {
  numberMatch: number;
}

type PushApprovalActionResult =
  | { ok: true; status: 'approved' | 'denied' }
  | { ok: false; status: 'approved' | 'denied' | 'expired' | 'not_found' };

interface PushApprovalEntry {
  id: string;
  username: string;
  sessionTokenHash: string;
  deviceLabel: string;
  ip: string;
  numberMatch: number;
  choices: [number, number, number];
  challenge: string;
  status: PushApprovalStatus;
  approvalCode?: string;
  createdAt: number;
  expiresAt: number;
}

function generateNumberChoices(): { numberMatch: number; choices: [number, number, number] } {
  const numberMatch = crypto.randomInt(10, 100);
  const picked = new Set<number>([numberMatch]);
  while (picked.size < 3) picked.add(crypto.randomInt(10, 100));
  const arr = [...picked];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    const a = arr[i];
    const b = arr[j];
    if (a !== undefined && b !== undefined) {
      arr[i] = b;
      arr[j] = a;
    }
  }
  return { numberMatch, choices: arr as [number, number, number] };
}

/**
 * In-memory push-notification passkey approval requests (3-minute TTL) with 2-digit number matching
 * and per-request challenge for hardware ECDSA P-256 verification.
 */
export class PasskeyPushApprovals {
  private readonly requests = new TtlMap<PushApprovalEntry>(PUSH_APPROVAL_TTL_MS);

  private toPendingItem(entry: PushApprovalEntry): PushApprovalPendingItem {
    return {
      id: entry.id,
      deviceLabel: entry.deviceLabel,
      ip: entry.ip,
      createdAt: new Date(entry.createdAt).toISOString(),
      expiresAt: new Date(entry.expiresAt).toISOString(),
      choices: [...entry.choices] as [number, number, number],
      challenge: entry.challenge,
    };
  }

  private resolvePending(
    username: string,
    id: string,
    now: number,
  ): { entry: PushApprovalEntry } | { fail: PushApprovalActionResult } {
    const entry = this.requests.get(id, -Infinity);
    if (!entry || entry.username !== userKey(username))
      return { fail: { ok: false, status: 'not_found' } };
    if (entry.status !== 'pending') return { fail: { ok: false, status: entry.status } };
    if (entry.expiresAt <= now) {
      entry.status = 'expired';
      return { fail: { ok: false, status: 'expired' } };
    }
    return { entry };
  }

  create(
    username: string,
    sessionTokenHash: string,
    { deviceLabel = 'Another device', ip = '' }: { deviceLabel?: string; ip?: string },
    now = Date.now(),
  ): PushApprovalCreated {
    const id = crypto.randomUUID();
    const challenge = crypto.randomBytes(32).toString('base64url');
    const { numberMatch, choices } = generateNumberChoices();
    const expiresAt = now + PUSH_APPROVAL_TTL_MS;
    this.requests.set(
      id,
      {
        id,
        username: userKey(username),
        sessionTokenHash,
        deviceLabel:
          String(deviceLabel || 'Another device')
            .trim()
            .slice(0, 80) || 'Another device',
        ip: String(ip || '')
          .trim()
          .slice(0, 64),
        numberMatch,
        choices,
        challenge,
        status: 'pending',
        createdAt: now,
        expiresAt,
      },
      now,
    );
    return {
      id,
      numberMatch,
      choices: [...choices] as [number, number, number],
      challenge,
      expiresAt: new Date(expiresAt).toISOString(),
    };
  }

  getForRequester(
    username: string,
    sessionTokenHash: string,
    id: string,
    now = Date.now(),
  ): PushApprovalRequesterView | null {
    const entry = this.requests.get(id, -Infinity);
    if (
      !entry ||
      entry.username !== userKey(username) ||
      entry.sessionTokenHash !== sessionTokenHash
    )
      return null;
    if (entry.status === 'pending' && entry.expiresAt <= now) entry.status = 'expired';
    return {
      id: entry.id,
      status: entry.status,
      ...(entry.status === 'approved' && entry.approvalCode
        ? { approvalCode: entry.approvalCode }
        : {}),
      expiresAt: new Date(entry.expiresAt).toISOString(),
    };
  }

  listPendingForUser(username: string, now = Date.now()): PushApprovalPendingItem[] {
    const user = userKey(username);
    const out: PushApprovalPendingItem[] = [];
    for (const entry of this.requests.values(-Infinity)) {
      if (entry.username !== user || entry.status !== 'pending') continue;
      if (entry.expiresAt <= now) {
        entry.status = 'expired';
        continue;
      }
      out.push(this.toPendingItem(entry));
    }
    return out;
  }

  getPending(username: string, id: string, now = Date.now()): PushApprovalPendingInternal | null {
    const entry = this.requests.get(id, -Infinity);
    if (!entry || entry.username !== userKey(username) || entry.status !== 'pending') return null;
    if (entry.expiresAt <= now) {
      entry.status = 'expired';
      return null;
    }
    return { ...this.toPendingItem(entry), numberMatch: entry.numberMatch };
  }

  approve(
    username: string,
    id: string,
    pickedNumber: number,
    approvalCode: string,
    now = Date.now(),
  ): PushApprovalActionResult {
    const res = this.resolvePending(username, id, now);
    if ('fail' in res) return res.fail;
    if (Number(pickedNumber) !== res.entry.numberMatch) {
      res.entry.status = 'denied';
      return { ok: false, status: 'denied' };
    }
    res.entry.status = 'approved';
    res.entry.approvalCode = approvalCode;
    return { ok: true, status: 'approved' };
  }

  deny(username: string, id: string, now = Date.now()): PushApprovalActionResult {
    const res = this.resolvePending(username, id, now);
    if ('fail' in res) return res.fail;
    res.entry.status = 'denied';
    return { ok: true, status: 'denied' };
  }

  sweep(now = Date.now()): void {
    this.requests.sweep(now);
  }
}
