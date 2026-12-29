/**
 * @module src/tx-audit
 *
 * Access hygiene and operational analytics over `tx_history`, `gate_residents`, `gate_cards`, and `snapshots`:
 * dormant credentials, active unassigned/unknown cards, high-frequency/possibly leaked entry codes, and traffic stats.
 */
import type { RcvEvent, RcvRecord } from './board-files.ts';
import { minuteKey, listSnapshots } from './camera-log.ts';
import { getFamilyAdapter, type FamilyTransactionCodec } from './families/index.ts';
import { getGateFamily } from './gate-list.ts';
import { loadWorkingState, type WorkingState } from './gate-state.ts';
import { readTransactionPage } from './tx-history.ts';
import type { Store } from './db.ts';
import type {
  AccessAuditReply,
  DormantCardEntry,
  DormantCodeEntry,
  DormantEntry,
  EntryCodeUsage,
  RepeatedDeniedRule,
  SnapshotMinute,
  SystemFamily,
  UnknownCardActivity,
} from './types.ts';

const DAY_MS = 86400000;
const AUDIT_PAGE_SIZE = 5_000;
const AUDIT_MAX_PAGES = 10;

async function readBoundedAuditRecords(
  store: Store,
  phone: string,
  systemFamily: SystemFamily,
): Promise<RcvRecord[]> {
  const records: RcvRecord[] = [];
  let before: number | undefined;
  for (let pageIndex = 0; pageIndex < AUDIT_MAX_PAGES; pageIndex++) {
    const page = await readTransactionPage(store, phone, {
      before,
      limit: AUDIT_PAGE_SIZE,
      systemFamily,
    });
    if (!page.records.length) break;
    records.push(...page.records);
    if (page.next === null || (before !== undefined && page.next >= before)) break;
    before = page.next;
  }
  return records;
}

type ResidentState = WorkingState['residents'][number];
type CardState = WorkingState['cards'][number];

interface WorkingIndex {
  residents: ResidentState[];
  cards: CardState[];
  residentByCode: Map<string, ResidentState>;
  cardsByCode: Map<string, string[]>;
  ownerByCard: Map<string, string>;
  ownerByEntry: Map<string, string>;
}

interface ActivityRecord {
  lastSeen: number;
  totalEvents: number;
}

interface CollectedStats {
  residentLastSeen: Map<string, ActivityRecord>;
  cardLastSeen: Map<string, ActivityRecord>;
  codeLastSeen: Map<string, ActivityRecord>;
  unknownCards: Map<
    string,
    { uses: number; admits: number; denies: number; lastSeen: number; lastMinute: string }
  >;
  entryStats: Map<string, { uses: number; days: Set<string>; offHours: number; lastSeen: number }>;
  byHour: number[];
  byDayMap: Map<string, { admits: number; denies: number }>;
  totalEvents: number;
  admits: number;
  denies: number;
  holds: number;
  openCycles: number;
}

function indexWorkingCopy(residents: ResidentState[], cards: CardState[]): WorkingIndex {
  const allCards: CardState[] = [...cards];
  const seenCardNumbers = new Set(cards.map((card) => card.cardNumber));
  const cardsByCode = new Map<string, string[]>();
  const ownerByCard = new Map<string, string>();
  for (const card of cards) {
    if (!card.directoryCode) continue;
    ownerByCard.set(card.cardNumber, card.directoryCode);
    const list = cardsByCode.get(card.directoryCode) || [];
    list.push(card.cardNumber);
    cardsByCode.set(card.directoryCode, list);
  }
  const residentByCode = new Map(residents.map((res) => [res.directoryCode, res]));
  const ownerByEntry = new Map<string, string>();
  for (const res of residents) {
    if (res.entryCode) ownerByEntry.set(res.entryCode, res.directoryCode);
    if ((res.devType === 'card' || res.devType === 'transmitter') && res.deviceNumber) {
      ownerByCard.set(res.deviceNumber, res.directoryCode);
      const list = cardsByCode.get(res.directoryCode) || [];
      if (!list.includes(res.deviceNumber)) list.push(res.deviceNumber);
      cardsByCode.set(res.directoryCode, list);
      if (!seenCardNumbers.has(res.deviceNumber)) {
        seenCardNumbers.add(res.deviceNumber);
        allCards.push({
          slot: res.slotIndex ?? -1,
          cardNumber: res.deviceNumber,
          directoryCode: res.directoryCode,
        });
      }
    }
  }
  return { residents, cards: allCards, residentByCode, cardsByCode, ownerByCard, ownerByEntry };
}

function resolveRecordDirCode(event: RcvEvent, index: WorkingIndex): string {
  if (!event.number) return '';
  if (event.lookup === 'directory') return event.number;
  if (event.lookup === 'entryCode') return index.ownerByEntry.get(event.number) || '';
  if (event.lookup === 'card') return index.ownerByCard.get(event.number) || '';
  return '';
}

function recordTrafficEvent(
  stats: CollectedStats,
  event: RcvEvent,
  hour24: number,
  dateKey: string,
  inTrafficWindow: boolean,
): void {
  stats.totalEvents++;
  if (hour24 >= 0 && hour24 < stats.byHour.length)
    stats.byHour[hour24] = (stats.byHour[hour24] ?? 0) + 1;
  const isAdmit = event.access === 'Admit' || event.access === 'Open';
  const isDeny = event.access === 'Deny';
  if (isAdmit) {
    stats.admits++;
    stats.openCycles++;
  }
  if (isDeny) stats.denies++;
  if (event.eventType === 'Hold Begin') stats.holds++;
  if (event.eventType === 'Open Request') stats.openCycles++;
  if (!inTrafficWindow) return;
  const dayBucket = stats.byDayMap.get(dateKey) || { admits: 0, denies: 0 };
  if (isAdmit) dayBucket.admits++;
  if (isDeny) dayBucket.denies++;
  stats.byDayMap.set(dateKey, dayBucket);
}

function recordUnknownCardEvent(
  stats: CollectedStats,
  index: WorkingIndex,
  event: RcvEvent,
  ts: number,
): void {
  if (event.lookup !== 'card' || !event.number || index.ownerByCard.has(event.number)) return;
  const cur = stats.unknownCards.get(event.number) || {
    uses: 0,
    admits: 0,
    denies: 0,
    lastSeen: 0,
    lastMinute: '',
  };
  cur.uses++;
  if (event.access === 'Admit' || event.access === 'Open') cur.admits++;
  if (event.access === 'Deny') cur.denies++;
  if (ts >= cur.lastSeen) {
    cur.lastSeen = ts;
    cur.lastMinute = minuteKey(ts);
  }
  stats.unknownCards.set(event.number, cur);
}

function recordEntryCodeEvent(
  stats: CollectedStats,
  event: RcvEvent,
  dateKey: string,
  hour24: number,
  ts: number,
): void {
  if (event.lookup !== 'entryCode' || !event.number || event.access !== 'Admit') return;
  const cur = stats.entryStats.get(event.number) || {
    uses: 0,
    days: new Set<string>(),
    offHours: 0,
    lastSeen: 0,
  };
  cur.uses++;
  cur.days.add(dateKey);
  if (hour24 >= 23 || hour24 < 5) cur.offHours++;
  if (ts > cur.lastSeen) cur.lastSeen = ts;
  stats.entryStats.set(event.number, cur);
}

function recordLastSeen(map: Map<string, ActivityRecord>, key: string, ts: number): void {
  const prev = map.get(key);
  map.set(key, {
    lastSeen: prev ? Math.max(prev.lastSeen, ts) : ts,
    totalEvents: (prev?.totalEvents || 0) + 1,
  });
}

function collectTransactionStats(
  records: RcvRecord[],
  index: WorkingIndex,
  cutoff: number,
  trafficCutoff: number,
  txCodec: FamilyTransactionCodec,
): CollectedStats {
  const stats: CollectedStats = {
    residentLastSeen: new Map(),
    cardLastSeen: new Map(),
    codeLastSeen: new Map(),
    unknownCards: new Map(),
    entryStats: new Map(),
    byHour: Array.from({ length: 24 }, () => 0),
    byDayMap: new Map(),
    totalEvents: 0,
    admits: 0,
    denies: 0,
    holds: 0,
    openCycles: 0,
  };

  for (const rec of records) {
    if (!txCodec.hasValidDate(rec) || !rec.year) continue;
    const hour24 = txCodec.hour24(rec);
    if (hour24 === null) continue;
    const ts = txCodec.recordTime(rec);
    const dateKey = `${rec.year}-${String(rec.month).padStart(2, '0')}-${String(rec.day).padStart(2, '0')}`;
    const event = txCodec.decodeEvent(rec);

    const dirCode = resolveRecordDirCode(event, index);
    if (dirCode) recordLastSeen(stats.residentLastSeen, dirCode, ts);
    if (event.number && event.lookup === 'card')
      recordLastSeen(stats.cardLastSeen, event.number, ts);
    if (event.number && event.lookup === 'entryCode')
      recordLastSeen(stats.codeLastSeen, event.number, ts);
    if (ts < cutoff) continue;

    recordTrafficEvent(stats, event, hour24, dateKey, ts >= trafficCutoff);
    recordUnknownCardEvent(stats, index, event, ts);
    recordEntryCodeEvent(stats, event, dateKey, hour24, ts);
  }
  return stats;
}

function findDormantEntries(
  index: WorkingIndex,
  stats: CollectedStats,
  cutoff: number,
): DormantEntry[] {
  const dormant: DormantEntry[] = [];
  for (const res of index.residents) {
    if (!res.name.trim()) continue;
    const resCards = index.cardsByCode.get(res.directoryCode) || [];
    if (!res.entryCode && !resCards.length) continue;
    const activity = stats.residentLastSeen.get(res.directoryCode);
    if (activity && activity.lastSeen >= cutoff) continue;
    dormant.push({
      directoryCode: res.directoryCode,
      name: res.name,
      type: res.type,
      entryCode: res.entryCode,
      cards: resCards,
      lastSeen: activity ? new Date(activity.lastSeen).toISOString() : null,
      totalEvents: activity?.totalEvents || 0,
    });
  }
  return dormant.sort(
    (a, b) =>
      (a.lastSeen ? new Date(a.lastSeen).getTime() : 0) -
        (b.lastSeen ? new Date(b.lastSeen).getTime() : 0) ||
      a.directoryCode.localeCompare(b.directoryCode),
  );
}

function findDormantCards(
  index: WorkingIndex,
  stats: CollectedStats,
  cutoff: number,
): DormantCardEntry[] {
  const dormant: DormantCardEntry[] = [];
  for (const card of index.cards) {
    if (!card.directoryCode) continue;
    const owner = index.residentByCode.get(card.directoryCode);
    if (!owner || !owner.name.trim()) continue;
    const activity = stats.cardLastSeen.get(card.cardNumber);
    if (activity && activity.lastSeen >= cutoff) continue;
    dormant.push({
      cardNumber: card.cardNumber,
      directoryCode: owner.directoryCode,
      name: owner.name,
      type: owner.type,
      lastSeen: activity ? new Date(activity.lastSeen).toISOString() : null,
      totalEvents: activity?.totalEvents || 0,
    });
  }
  return dormant.sort(
    (a, b) =>
      (a.lastSeen ? new Date(a.lastSeen).getTime() : 0) -
        (b.lastSeen ? new Date(b.lastSeen).getTime() : 0) ||
      a.directoryCode.localeCompare(b.directoryCode) ||
      a.cardNumber.localeCompare(b.cardNumber),
  );
}

function findDormantCodes(
  index: WorkingIndex,
  stats: CollectedStats,
  cutoff: number,
): DormantCodeEntry[] {
  const dormant: DormantCodeEntry[] = [];
  for (const res of index.residents) {
    if (!res.name.trim() || !res.entryCode.trim()) continue;
    const activity = stats.codeLastSeen.get(res.entryCode);
    if (activity && activity.lastSeen >= cutoff) continue;
    dormant.push({
      entryCode: res.entryCode,
      directoryCode: res.directoryCode,
      name: res.name,
      type: res.type,
      lastSeen: activity ? new Date(activity.lastSeen).toISOString() : null,
      totalEvents: activity?.totalEvents || 0,
    });
  }
  return dormant.sort(
    (a, b) =>
      (a.lastSeen ? new Date(a.lastSeen).getTime() : 0) -
        (b.lastSeen ? new Date(b.lastSeen).getTime() : 0) ||
      a.directoryCode.localeCompare(b.directoryCode),
  );
}

function summarizeUnknownCards(
  stats: CollectedStats,
  snapshots: Record<string, SnapshotMinute>,
): UnknownCardActivity[] {
  return [...stats.unknownCards.entries()]
    .map(([cardNumber, info]) => ({
      cardNumber,
      uses: info.uses,
      admits: info.admits,
      denies: info.denies,
      lastSeen: new Date(info.lastSeen).toISOString(),
      lastMinute: info.lastMinute,
      hasSnapshot: Boolean(snapshots[info.lastMinute]?.files?.length),
    }))
    .sort((a, b) => b.uses - a.uses || b.lastSeen.localeCompare(a.lastSeen));
}

function summarizeEntryCodes(index: WorkingIndex, stats: CollectedStats): EntryCodeUsage[] {
  return [...stats.entryStats.entries()]
    .map(([entryCode, info]) => {
      const ownerCode = index.ownerByEntry.get(entryCode) || '';
      const owner = ownerCode ? index.residentByCode.get(ownerCode) : undefined;
      return {
        entryCode,
        directoryCode: ownerCode,
        name: owner?.name || '',
        type: owner?.type || '',
        uses: info.uses,
        distinctDays: info.days.size,
        offHoursUses: info.offHours,
        lastSeen: new Date(info.lastSeen).toISOString(),
        flagged: (info.uses >= 30 && info.days.size >= 10) || info.offHours >= 10,
      };
    })
    .sort((a, b) => b.uses - a.uses);
}

/** Builds the access hygiene and traffic audit report for a gate over the trailing `days` window. */
export async function buildAccessAudit(
  store: Store,
  phone: string,
  {
    days = 90,
    now = Date.now(),
    systemFamily,
  }: { days?: number; now?: number; systemFamily?: SystemFamily } = {},
): Promise<AccessAuditReply> {
  const resolvedFamily = systemFamily ?? (await getGateFamily(store, phone));
  const [records, working, snapshots] = await Promise.all([
    readBoundedAuditRecords(store, phone, resolvedFamily),
    loadWorkingState(store, phone),
    listSnapshots(store, phone),
  ]);
  const txCodec = getFamilyAdapter(resolvedFamily).transactions;
  const index = indexWorkingCopy(working?.state.residents || [], working?.state.cards || []);
  const cutoff = now - days * DAY_MS;
  const stats = collectTransactionStats(records, index, cutoff, now - 30 * DAY_MS, txCodec);
  const byDay = [...stats.byDayMap.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, counts]) => ({ date, ...counts }));

  return {
    days,
    dormant: findDormantEntries(index, stats, cutoff),
    dormantCards: findDormantCards(index, stats, cutoff),
    dormantCodes: findDormantCodes(index, stats, cutoff),
    unknownCards: summarizeUnknownCards(stats, snapshots),
    entryCodes: summarizeEntryCodes(index, stats),
    traffic: {
      totalEvents: stats.totalEvents,
      admits: stats.admits,
      denies: stats.denies,
      holds: stats.holds,
      openCycles: stats.openCycles,
      byHour: stats.byHour,
      byDay,
    },
  };
}

/**
 * Detects a burst of denied Entry Code attempts occurring after `afterTs` that meets `rule.threshold`
 * within a sliding window of `rule.windowMinutes`. Returns the latest qualifying burst, or `null`.
 */
export function detectRepeatedDeniedCodes(
  records: RcvRecord[],
  rule: RepeatedDeniedRule,
  afterTs: number,
  systemFamily: SystemFamily,
): { count: number; firstTs: number; lastTs: number } | null {
  if (!rule.enabled) return null;
  const txCodec = getFamilyAdapter(systemFamily).transactions;
  const threshold = Math.max(2, Math.trunc(rule.threshold));
  const windowMs = Math.max(1, Math.trunc(rule.windowMinutes)) * 60_000;
  const timestamps: number[] = [];
  for (const rec of records) {
    if (!txCodec.hasValidDate(rec) || !rec.year) continue;
    const ts = txCodec.recordTime(rec);
    if (ts <= afterTs) continue;
    const ev = txCodec.decodeEvent(rec);
    if ((ev.eventType === 'Entry Code' || ev.eventType === 'Access Code') && ev.access === 'Deny') {
      timestamps.push(ts);
    }
  }
  if (timestamps.length < threshold) return null;
  timestamps.sort((a, b) => a - b);
  let left = 0;
  let latest: { count: number; firstTs: number; lastTs: number } | null = null;
  for (let right = 0; right < timestamps.length; right++) {
    const rightTs = timestamps[right] ?? 0;
    while ((timestamps[left] ?? 0) < rightTs - windowMs) left++;
    const count = right - left + 1;
    if (count >= threshold) {
      latest = { count, firstTs: timestamps[left] ?? 0, lastTs: rightTs };
    }
  }
  return latest;
}
