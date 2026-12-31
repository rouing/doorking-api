/**
 * @module test/fixtures/step-trace-format
 * Dependency-free compact format for shared step-trace fixtures.
 * Stores one `base` portal snapshot and per-case JSON Pointer diffs for `before`
 * (relative to `base`) and `after` (relative to that case's `before`). Arrays are
 * replaced whole when they differ; removed object keys use `{ "$removed": true }`.
 */

/** Explicit marker representing a key deleted from an object in a diff map. */
export const REMOVED = { $removed: true } as const;

/** Type of {@link REMOVED}. */
export type RemovedMarker = typeof REMOVED;

/** Map from JSON Pointer path (e.g. `"/securityLevels/02:4/description"`) to new value or {@link REMOVED}. */
export type JsonDiffMap = Record<string, unknown>;

/** One compacted trace case stored inside {@link CompactTraceFile}. */
export interface CompactTraceCase<TOwner = unknown, TStep = unknown, TCardNotes = unknown> {
  name: string;
  source: 'planner' | 'manual';
  before: JsonDiffMap;
  owners: TOwner[];
  steps: TStep[];
  after: JsonDiffMap;
  beforeCardNotes?: TCardNotes[];
  afterCardNotes?: TCardNotes[];
  trackerOffClearsChildren?: boolean;
  hiddenTracker1Enabled?: boolean;
  hiddenTracker2Enabled?: boolean;
  relayControlsFollowTracker?: boolean;
  assumptions: string[];
}

/** Root structure of `test/fixtures/step-traces.json`. */
export interface CompactTraceFile<
  TBase = unknown,
  TOwner = unknown,
  TStep = unknown,
  TCardNotes = unknown,
> {
  base: TBase;
  cases: Array<CompactTraceCase<TOwner, TStep, TCardNotes>>;
}

/** Materialized trace case with full `before` and `after` portal snapshots. */
export interface ExpandedTraceCase<
  TBase = unknown,
  TOwner = unknown,
  TStep = unknown,
  TCardNotes = unknown,
> {
  name: string;
  source: 'planner' | 'manual';
  before: TBase;
  owners: TOwner[];
  steps: TStep[];
  after: TBase;
  beforeCardNotes?: TCardNotes[];
  afterCardNotes?: TCardNotes[];
  trackerOffClearsChildren?: boolean;
  hiddenTracker1Enabled?: boolean;
  hiddenTracker2Enabled?: boolean;
  relayControlsFollowTracker?: boolean;
  assumptions: string[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Return true when `value` is the `{ $removed: true }` deletion marker. */
export function isRemovedMarker(value: unknown): value is RemovedMarker {
  if (!isPlainObject(value)) {
    return false;
  }
  const keys = Object.keys(value);
  return keys.length === 1 && keys[0] === '$removed' && value.$removed === true;
}

function escapePointerSegment(segment: string): string {
  return segment.replaceAll('~', '~0').replaceAll('/', '~1');
}

function unescapePointerSegment(segment: string): string {
  return segment.replaceAll('~1', '/').replaceAll('~0', '~');
}

function splitPointer(pointer: string): string[] {
  if (!pointer.startsWith('/') || pointer.length < 2) {
    throw new Error(`Invalid JSON Pointer path: ${JSON.stringify(pointer)}`);
  }
  return pointer.slice(1).split('/').map(unescapePointerSegment);
}

function toJsonValue<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function jsonEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) {
    return true;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) {
      return false;
    }
    for (let i = 0; i < a.length; i++) {
      if (!jsonEqual(a[i], b[i])) {
        return false;
      }
    }
    return true;
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const aKeys = Object.keys(a);
    const bKeys = Object.keys(b);
    if (aKeys.length !== bKeys.length) {
      return false;
    }
    for (const key of aKeys) {
      if (!Object.hasOwn(b, key) || !jsonEqual(a[key], b[key])) {
        return false;
      }
    }
    return true;
  }
  return false;
}

function collectDiff(from: unknown, to: unknown, prefix: string, out: JsonDiffMap): void {
  if (jsonEqual(from, to)) {
    return;
  }
  if (!isPlainObject(from) || !isPlainObject(to)) {
    if (prefix === '') {
      throw new Error('Cannot diff non-object root values.');
    }
    out[prefix] = toJsonValue(to);
    return;
  }
  const keys = Array.from(new Set([...Object.keys(from), ...Object.keys(to)])).sort();
  for (const key of keys) {
    const path = `${prefix}/${escapePointerSegment(key)}`;
    const hasFrom = Object.hasOwn(from, key);
    const hasTo = Object.hasOwn(to, key);
    if (hasFrom && !hasTo) {
      out[path] = { ...REMOVED };
      continue;
    }
    if (!hasFrom && hasTo) {
      out[path] = toJsonValue(to[key]);
      continue;
    }
    const nextFrom = from[key];
    const nextTo = to[key];
    if (isPlainObject(nextFrom) && isPlainObject(nextTo)) {
      collectDiff(nextFrom, nextTo, path, out);
      continue;
    }
    if (!jsonEqual(nextFrom, nextTo)) {
      out[path] = toJsonValue(nextTo);
    }
  }
}

/**
 * Compute a deterministic JSON Pointer diff map transforming `from` into `to`.
 * Arrays are emitted whole when they differ; removed object keys emit {@link REMOVED}.
 */
export function diffObjects(from: unknown, to: unknown): JsonDiffMap {
  const out: JsonDiffMap = {};
  collectDiff(toJsonValue(from), toJsonValue(to), '', out);
  return out;
}

/**
 * Return a deep clone of `from` with every entry in `diff` applied.
 * Throws if a pointer is malformed or traverses through a non-object value.
 */
export function applyDiff<T>(from: T, diff: JsonDiffMap): T {
  const root = toJsonValue(from);
  if (!isPlainObject(root)) {
    throw new Error('Cannot apply diff to a non-object root value.');
  }
  const entries = Object.entries(diff).sort(([a], [b]) => a.localeCompare(b));
  for (const [pointer, value] of entries) {
    const segments = splitPointer(pointer);
    let cursor: Record<string, unknown> = root;
    for (let i = 0; i < segments.length - 1; i++) {
      const seg = segments[i];
      if (seg === undefined) {
        throw new Error(`Invalid empty segment in JSON Pointer: ${JSON.stringify(pointer)}`);
      }
      const existing = cursor[seg];
      if (existing === undefined) {
        const created: Record<string, unknown> = {};
        cursor[seg] = created;
        cursor = created;
        continue;
      }
      if (!isPlainObject(existing)) {
        throw new Error(`JSON Pointer ${JSON.stringify(pointer)} traverses non-object at ${seg}`);
      }
      cursor = existing;
    }
    const leaf = segments[segments.length - 1];
    if (leaf === undefined) {
      throw new Error(`Invalid leaf segment in JSON Pointer: ${JSON.stringify(pointer)}`);
    }
    if (isRemovedMarker(value)) {
      delete cursor[leaf];
      continue;
    }
    cursor[leaf] = toJsonValue(value);
  }
  return root;
}

/** Compact an expanded trace case against `base` (`after` is diffed against `before`). */
export function compactTrace<TBase, TOwner, TStep, TCardNotes>(
  base: TBase,
  expanded: ExpandedTraceCase<TBase, TOwner, TStep, TCardNotes>,
): CompactTraceCase<TOwner, TStep, TCardNotes> {
  const compacted: CompactTraceCase<TOwner, TStep, TCardNotes> = {
    name: expanded.name,
    source: expanded.source,
    before: diffObjects(base, expanded.before),
    owners: toJsonValue(expanded.owners),
    steps: toJsonValue(expanded.steps),
    after: diffObjects(expanded.before, expanded.after),
    assumptions: [...expanded.assumptions],
  };
  if (expanded.beforeCardNotes !== undefined) {
    compacted.beforeCardNotes = toJsonValue(expanded.beforeCardNotes);
  }
  if (expanded.afterCardNotes !== undefined) {
    compacted.afterCardNotes = toJsonValue(expanded.afterCardNotes);
  }
  if (expanded.trackerOffClearsChildren !== undefined) {
    compacted.trackerOffClearsChildren = expanded.trackerOffClearsChildren;
  }
  if (expanded.hiddenTracker1Enabled !== undefined) {
    compacted.hiddenTracker1Enabled = expanded.hiddenTracker1Enabled;
  }
  if (expanded.hiddenTracker2Enabled !== undefined) {
    compacted.hiddenTracker2Enabled = expanded.hiddenTracker2Enabled;
  }
  if (expanded.relayControlsFollowTracker !== undefined) {
    compacted.relayControlsFollowTracker = expanded.relayControlsFollowTracker;
  }
  return compacted;
}

/** Expand a compacted trace case using `file.base` (`after` is reconstructed from `before`). */
export function expandTrace<TBase, TOwner, TStep, TCardNotes>(
  file: CompactTraceFile<TBase, TOwner, TStep, TCardNotes>,
  traceCase: CompactTraceCase<TOwner, TStep, TCardNotes>,
): ExpandedTraceCase<TBase, TOwner, TStep, TCardNotes> {
  const before = applyDiff(file.base, traceCase.before);
  const after = applyDiff(before, traceCase.after);
  const expanded: ExpandedTraceCase<TBase, TOwner, TStep, TCardNotes> = {
    name: traceCase.name,
    source: traceCase.source,
    before,
    owners: toJsonValue(traceCase.owners),
    steps: toJsonValue(traceCase.steps),
    after,
    assumptions: [...traceCase.assumptions],
  };
  if (traceCase.beforeCardNotes !== undefined) {
    expanded.beforeCardNotes = toJsonValue(traceCase.beforeCardNotes);
  }
  if (traceCase.afterCardNotes !== undefined) {
    expanded.afterCardNotes = toJsonValue(traceCase.afterCardNotes);
  }
  if (traceCase.trackerOffClearsChildren !== undefined) {
    expanded.trackerOffClearsChildren = traceCase.trackerOffClearsChildren;
  }
  if (traceCase.hiddenTracker1Enabled !== undefined) {
    expanded.hiddenTracker1Enabled = traceCase.hiddenTracker1Enabled;
  }
  if (traceCase.hiddenTracker2Enabled !== undefined) {
    expanded.hiddenTracker2Enabled = traceCase.hiddenTracker2Enabled;
  }
  if (traceCase.relayControlsFollowTracker !== undefined) {
    expanded.relayControlsFollowTracker = traceCase.relayControlsFollowTracker;
  }
  return expanded;
}
