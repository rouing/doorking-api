/**
 * @module src/shared
 *
 * Constants, defaults, and browser-safe helpers shared by the server and web UI (no Node imports).
 * Re-exports phone helpers (`src/phone.ts`) and entry-code helpers (`src/entry-codes.ts`).
 */
import type { DeviceRange, GateConfig, ResidentPortalPrefs, ScheduleAction, SystemFamily } from './types.ts';

export { fmtPhone, parseNanpPhone, type NanpPhoneParts } from './phone.ts';
export { generateSafeEntryCode, isWeakEntryCode } from './entry-codes.ts';

export const PASSWORD_MIN = 12; // characters in an account password
export const NOTE_MAX = 500; // characters in a directory code's local note
/**
 * Cards (device numbers) one directory code may hold: DoorKing32 refuses more ("You can only add up to 25 additional
 * device numbers"; its export has 25 device columns).
 */
export const MAX_CARDS_PER_ENTRY = 25;
/** The gate configuration fields kept in prefs (PUT /prefs gateConfig), in the order the page shows them. */
export const GATE_CONFIG_KEYS: (keyof GateConfig)[] = ['siteName', 'memorySize', 'areaCodes', 'modelNumber', 'antiPassBack', 'interface1816'];
/** A schedule's transfers, in the order they run. */
export const SCHEDULE_ACTIONS: ScheduleAction[] = ['send', 'residents', 'transactions', 'snapshots'];
/** Device Association until a gate's ranges are saved: every card number is a "Cards" event. */
export const DEFAULT_DEVICE_ASSOCIATION: DeviceRange[] = [{ name: 'Cards', from: '00000', to: '65405' }];

/** Default per-gate Resident Portal preferences shared by server normalization and the admin UI. */
export const DEFAULT_RESIDENT_PORTAL_PREFS: ResidentPortalPrefs = {
  enabled: false,
  buzzEnabled: false,
  buzzRelays: [0],
  pulseSeconds: 4,
  maxRerollsPerDay: 2,
  autoSendReroll: false,
  autoSendVisibility: false,
  showSnapshots: false,
  allowRequests: true,
  requirePasskeyForBuzz: false,
  allowSocialLogin: true,
};

// Returns active Tracker command relays (relay 1/2 on Series-30; always [] on Series-1812).
export function commandRelaysOf(
  prefs?: { tracker?: { enabled?: boolean; tracker1?: boolean; tracker2?: boolean } } | null,
  systemFamily: SystemFamily = 'series30',
): number[] {
  if (systemFamily === 'series1812') return [];
  const tracker = prefs?.tracker?.enabled === true ? prefs.tracker : null;
  if (!tracker) return [];
  return [...(tracker.tracker1 ? [1] : []), ...(tracker.tracker2 ? [2] : [])];
}

// Returns openable relay indices (0..18 on Series-30; 0..(1+expansionCount) on Series-1812, default 0..7).
export function allOpenableRelays(
  prefs?: { tracker?: { enabled?: boolean; tracker1?: boolean; tracker2?: boolean } } | null,
  systemFamily: SystemFamily = 'series30',
  expansionCount?: number | null,
): number[] {
  if (systemFamily === 'series1812') {
    const raw = typeof expansionCount === 'number' && Number.isInteger(expansionCount) && expansionCount >= 0 && expansionCount <= 6
      ? expansionCount
      : 6;
    return Array.from({ length: 2 + raw }, (_, i) => i);
  }
  const cmd = commandRelaysOf(prefs, systemFamily);
  const relays = [0, 1, 2].filter((r) => !cmd.includes(r));
  if (cmd.includes(2)) for (let r = 3; r <= 10; r++) relays.push(r);
  if (cmd.includes(1)) for (let r = 11; r <= 18; r++) relays.push(r);
  return relays;
}

export const pad2 = (n: number | string): string => String(n).padStart(2, '0');

/** Bounded in-memory map whose entries expire after `ttlMs` and evict oldest entries at `maxEntries`. */
export class TtlMap<V> {
  private readonly items = new Map<string, { value: V; expiresAt: number }>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  constructor(ttlMs: number, maxEntries = Infinity) { this.ttlMs = ttlMs; this.maxEntries = maxEntries; }
  get size(): number { return this.items.size; }
  sweep(now = Date.now()): void {
    for (const [key, entry] of this.items) if (entry.expiresAt <= now) this.items.delete(key);
  }
  set(key: string, value: V, now = Date.now(), ttlMs = this.ttlMs): void {
    this.sweep(now);
    this.items.delete(key);
    while (this.items.size >= this.maxEntries && this.items.size > 0) this.items.delete(this.items.keys().next().value!);
    this.items.set(key, { value, expiresAt: now + ttlMs });
  }
  get(key: string, now = Date.now()): V | undefined {
    const entry = this.items.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= now) { this.items.delete(key); return undefined; }
    return entry.value;
  }
  take(key: string, now = Date.now()): V | undefined {
    const entry = this.items.get(key);
    this.items.delete(key);
    return entry && entry.expiresAt > now ? entry.value : undefined;
  }
  has(key: string, now = Date.now()): boolean { return this.get(key, now) !== undefined; }
  delete(key: string): boolean { return this.items.delete(key); }
  deleteWhere(predicate: (value: V, key: string) => boolean): number {
    let removed = 0;
    for (const [key, entry] of this.items) {
      if (predicate(entry.value, key)) {
        this.items.delete(key);
        removed++;
      }
    }
    return removed;
  }
  *values(now = Date.now()): IterableIterator<V> {
    for (const [key, entry] of this.items) if (entry.expiresAt <= now) this.items.delete(key); else yield entry.value;
  }
}

/**
 * Device name for a card number, as DoorKing32 shows it in a card transaction's Event Type: the first row whose
 * From-To range holds the number, else '' (DoorKing32 shows a blank).
 *
 * @param rows - Device association ranges.
 * @param card - Card number.
 * @returns Device label or empty string.
 */
export function deviceNameFor(rows: DeviceRange[] | null | undefined, card: number | string): string {
  const number = Number(card);
  const device = (rows || []).find((range) => number >= Number(range.from) && number <= Number(range.to));
  return device ? device.name : '';
}
