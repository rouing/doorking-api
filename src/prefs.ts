/**
 * @module src/prefs
 *
 * Local, gate-scoped preferences — things the DoorKing app keeps in its own ACCOUNT.DAT (never on the gate),
 * such as relay labels. Keyed by the gate's system phone number so every account that manages the same
 * physical gate shares the same labels. Stored in the database's prefs table (see db.ts), one JSON row per gate.
 */
import { one, phoneDigits, transaction, type Store } from './db.ts';
import type {
  AlertCategory,
  AlertExtraRecipient,
  DeviceRange,
  DormantNote,
  GateAlertSettings,
  GateCapabilities,
  GatePrefs,
  RepeatedDeniedRule,
} from './types.ts';
import { publicTrackerSwitches } from './cloud-state.ts';
import { ALERT_CATEGORIES, checkEmail } from './users.ts';
import { httpError } from './errors.ts';
import { bodyText } from './text.ts';
import { MAX_CARD_NUMBER, MIN_CARD_NUMBER } from './board-files.ts';

export type { AlertExtraRecipient, GateAlertSettings, RepeatedDeniedRule };

const ALERT_CATEGORY_SET = new Set<string>(ALERT_CATEGORIES);
const MAX_EXTRA_RECIPIENTS = 10;
const EXTRA_LABEL_MAX = 60;

export const DEFAULT_GATE_ALERT_SETTINGS: GateAlertSettings = {
  extraRecipients: [],
  repeatedDenied: { enabled: true, threshold: 3, windowMinutes: 10 },
};

/**
 * Validates and normalizes per-gate alert settings (`extraRecipients` and `repeatedDenied`).
 *
 * @param raw - Unvalidated gate alert settings object (or null/undefined for defaults).
 * @returns Normalized `GateAlertSettings`.
 * @throws HTTP 400 error on invalid recipient emails, categories, or threshold/window bounds.
 */
export function normalizeGateAlertSettings(raw: unknown): GateAlertSettings {
  if (raw === undefined || raw === null) {
    return {
      extraRecipients: [],
      repeatedDenied: { ...DEFAULT_GATE_ALERT_SETTINGS.repeatedDenied },
    };
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw httpError('Gate alert settings must be an object');
  }
  const obj = raw as Record<string, unknown>;

  const extraRecipients: AlertExtraRecipient[] = [];
  if (obj.extraRecipients !== undefined) {
    if (!Array.isArray(obj.extraRecipients)) throw httpError('extraRecipients must be a list');
    if (obj.extraRecipients.length > MAX_EXTRA_RECIPIENTS) {
      throw httpError(`At most ${MAX_EXTRA_RECIPIENTS} extra alert recipients are allowed`);
    }
    const byEmail = new Map<string, AlertExtraRecipient>();
    for (const [index, item] of obj.extraRecipients.entries()) {
      const rowNum = index + 1;
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        throw httpError(`Recipient ${rowNum} must be an object`);
      }
      const rec = item as Record<string, unknown>;
      const email = checkEmail(rec.email);
      if (!email) throw httpError(`Recipient ${rowNum}: enter a valid email address`);
      const label = bodyText(rec.label, 'label').trim().slice(0, EXTRA_LABEL_MAX);
      if (!Array.isArray(rec.categories) || rec.categories.length === 0) {
        throw httpError(`Recipient ${email}: select at least one alert category`);
      }
      const categories: AlertCategory[] = [];
      for (const c of rec.categories) {
        const cat = bodyText(c, 'category').trim();
        if (!ALERT_CATEGORY_SET.has(cat)) throw httpError(`Unknown alert category "${cat}"`);
        if (!categories.includes(cat as AlertCategory)) categories.push(cat as AlertCategory);
      }
      const existing = byEmail.get(email);
      if (existing) {
        const missing = categories.filter((cat) => !existing.categories.includes(cat));
        existing.categories.push(...missing);
        if (!existing.label && label) existing.label = label;
      } else {
        const normalized: AlertExtraRecipient = { email, ...(label ? { label } : {}), categories };
        byEmail.set(email, normalized);
        extraRecipients.push(normalized);
      }
    }
  }

  let repeatedDenied: RepeatedDeniedRule = { ...DEFAULT_GATE_ALERT_SETTINGS.repeatedDenied };
  if (obj.repeatedDenied !== undefined) {
    if (
      !obj.repeatedDenied ||
      typeof obj.repeatedDenied !== 'object' ||
      Array.isArray(obj.repeatedDenied)
    ) {
      throw httpError('repeatedDenied must be an object');
    }
    const rd = obj.repeatedDenied as Record<string, unknown>;
    const enabled =
      typeof rd.enabled === 'boolean'
        ? rd.enabled
        : DEFAULT_GATE_ALERT_SETTINGS.repeatedDenied.enabled;
    const threshold =
      rd.threshold === undefined
        ? DEFAULT_GATE_ALERT_SETTINGS.repeatedDenied.threshold
        : Number(rd.threshold);
    if (!Number.isInteger(threshold) || threshold < 2 || threshold > 20) {
      throw httpError('Repeated denied threshold must be an integer between 2 and 20');
    }
    const windowMinutes =
      rd.windowMinutes === undefined
        ? DEFAULT_GATE_ALERT_SETTINGS.repeatedDenied.windowMinutes
        : Number(rd.windowMinutes);
    if (!Number.isInteger(windowMinutes) || windowMinutes < 1 || windowMinutes > 120) {
      throw httpError('Repeated denied window must be an integer between 1 and 120 minutes');
    }
    repeatedDenied = { enabled, threshold, windowMinutes };
  }

  return { extraRecipients, repeatedDenied };
}

/**
 * Rows are keyed by the phone number's digits, so "214-555-0100" and "2145550100" share preferences.
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @returns Promise resolving to `GatePrefs`.
 */
export async function getPrefs(store: Store, phone: string): Promise<GatePrefs> {
  const row = await one<{ data: GatePrefs }>(store, 'SELECT data FROM prefs WHERE phone = $1', [
    phoneDigits(phone),
  ]);
  return row ? row.data : {};
}

/**
 * Merge `prefs` into the gate's stored preferences (shallow) and return the merged result.
 * Keys set to undefined are removed.
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @param prefs - Gate-scoped preferences object.
 * @returns Promise resolving to `GatePrefs`.
 */
export async function setPrefs(
  store: Store,
  phone: string,
  prefs: Record<string, unknown>,
): Promise<GatePrefs> {
  return transaction(store, async (tx) => {
    const old = await one<{ data: GatePrefs }>(
      tx,
      'SELECT data FROM prefs WHERE phone = $1 FOR UPDATE',
      [phoneDigits(phone)],
    );
    const merged = JSON.parse(JSON.stringify({ ...(old ? old.data : {}), ...prefs })) as GatePrefs;
    await one(
      tx,
      'INSERT INTO prefs (phone, data) VALUES ($1, $2) ON CONFLICT (phone) DO UPDATE SET data = excluded.data',
      [phoneDigits(phone), JSON.stringify(merged)],
    );
    return merged;
  });
}

/**
 * Device Association (DoorKing32's "Dev Enable" window, kept only in ACCOUNT.DAT as CDeviceRecord): up to 10
 * named card-number ranges. Names up to 12 characters, device codes are the user card numbers (MIN_CARD_NUMBER to
 * MAX_CARD_NUMBER), ranges may not overlap.
 */
const DEVICE_NAME_MAX = 12;

/**
 * Validates Device Association rows, pads card numbers to 5 digits, drops blank rows, and rejects overlaps.
 *
 * @param list - Unvalidated array of device-range objects.
 * @returns Normalized `DeviceRange[]`.
 * @throws HTTP 400 error on invalid or overlapping rows.
 */
export function normalizeDeviceAssociation(list: unknown): DeviceRange[] {
  if (!Array.isArray(list)) throw httpError('Device association must be a list');
  if (list.length > 10) throw httpError('Device association has at most 10 rows');
  const rows: (DeviceRange & { rowNumber: number })[] = [];
  for (const [index, item] of list.entries()) {
    const range =
      item && typeof item === 'object'
        ? (item as Partial<Record<keyof DeviceRange, unknown>>)
        : null;
    const name = bodyText(range?.name, 'name').trim();
    const from = bodyText(range?.from, 'from').trim();
    const to = bodyText(range?.to, 'to').trim();
    if (!name && !from && !to) continue;
    const rowNumber = index + 1;
    if (!name) throw httpError(`Row ${rowNumber}: enter a device name`);
    if (name.length > DEVICE_NAME_MAX)
      throw httpError(`Row ${rowNumber}: device name is at most ${DEVICE_NAME_MAX} characters`);
    if (!/^\d{1,5}$/.test(from) || !/^\d{1,5}$/.test(to))
      throw httpError(`Row ${rowNumber}: From and To must be numbers`);
    if (
      [from, to].some((value) => Number(value) < MIN_CARD_NUMBER || Number(value) > MAX_CARD_NUMBER)
    ) {
      throw httpError(
        `Row ${rowNumber}: device codes are ${String(MIN_CARD_NUMBER).padStart(5, '0')}-${MAX_CARD_NUMBER}`,
      );
    }
    if (Number(from) > Number(to)) throw httpError(`Row ${rowNumber}: From is greater than To`);
    rows.push({ name, from: from.padStart(5, '0'), to: to.padStart(5, '0'), rowNumber });
  }
  const sorted = [...rows].sort((first, second) => Number(first.from) - Number(second.from));
  for (let index = 1; index < sorted.length; index++) {
    const prev = sorted[index - 1];
    const curr = sorted[index];
    if (prev && curr && Number(curr.from) <= Number(prev.to)) {
      throw httpError(`Rows ${prev.rowNumber} and ${curr.rowNumber} overlap`);
    }
  }
  return rows.map(({ name, from, to }) => ({ name, from, to }));
}

/**
 * Collects dormancy notes for gate-scoped preferences (`antiPassBack`, `buzzRelays`, and dormant
 * Tracker switches) without network calls or leaking server-only Tracker fields.
 */
export function collectPrefsDormancyNotes(input: {
  caps: Pick<GateCapabilities, 'supportsApb' | 'supportsTracker'>;
  prefs: GatePrefs;
  openableRelays?: readonly number[];
}): DormantNote[] {
  const { caps, prefs, openableRelays } = input;
  const notes: DormantNote[] = [];
  if (!caps.supportsApb && prefs.gateConfig?.antiPassBack === 'Y') {
    notes.push({
      scope: 'gateConfig',
      code: 'CAPABILITY_UNSUPPORTED',
      key: 'antiPassBack',
      label: 'Anti-Pass Back',
      message: 'Anti-Pass Back is saved as enabled, but this gate profile does not support it.',
    });
  }
  const savedBuzz = prefs.residentPortal?.buzzRelays;
  if (Array.isArray(savedBuzz) && savedBuzz.length > 0 && openableRelays) {
    const openable = new Set(openableRelays);
    const dormantBuzz = savedBuzz.filter((r) => !openable.has(r));
    if (dormantBuzz.length > 0) {
      notes.push({
        scope: 'portal',
        code: 'RELAY_NOT_OPENABLE',
        key: 'buzzRelays',
        label: 'Resident Buzz Relays',
        message: `Saved buzz relay${dormantBuzz.length === 1 ? '' : 's'} ${dormantBuzz.join(', ')} ${dormantBuzz.length === 1 ? 'is' : 'are'} not currently openable on this gate.`,
        keys: dormantBuzz.map(String),
      });
    }
  }
  const switches = publicTrackerSwitches(prefs.tracker);
  if (switches) {
    if (!caps.supportsTracker && (switches.enabled || switches.tracker1 || switches.tracker2)) {
      const keys = [
        ...(switches.enabled ? ['enabled'] : []),
        ...(switches.tracker1 ? ['tracker1'] : []),
        ...(switches.tracker2 ? ['tracker2'] : []),
      ];
      notes.push({
        scope: 'tracker',
        code: 'CAPABILITY_UNSUPPORTED',
        key: 'tracker',
        label: 'Tracker',
        message:
          'Tracker settings are saved, but this gate profile does not support Tracker expansion.',
        keys,
      });
    } else if (
      caps.supportsTracker &&
      !switches.enabled &&
      (switches.tracker1 || switches.tracker2)
    ) {
      const keys = [
        ...(switches.tracker1 ? ['tracker1'] : []),
        ...(switches.tracker2 ? ['tracker2'] : []),
      ];
      notes.push({
        scope: 'tracker',
        code: 'TRACKER_OFF',
        key: 'tracker',
        label: 'Tracker',
        message:
          'Tracker child switches are saved as on, but they are inactive while Tracker is off.',
        keys,
      });
    }
  }
  return notes;
}
