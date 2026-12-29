/**
 * @module web/routes/connections
 *
 * Gate connections (pull, send, login check) and the pulled data views.
 */
import crypto from 'node:crypto';
import { z } from 'zod';
import * as dk from '../../index.ts';
import type { TransactionRow } from '../../src/types.ts';
import { type Reply, WRITES_1812_DISABLED } from '../context.ts';
import type { AccountHold } from '../jobs.ts';
import type { Modules } from '../modules.ts';
import { G, parseInput, type Route, route } from '../routing.ts';
import { bridgeGatePrecheck, scanBridgeFilesForTrigger } from './bridges.ts';

const FORCE_OVERWRITE_PERSON_ONLY =
  'An overwrite must be confirmed by a signed-in gate admin in the app. ' +
  'API keys and AI clients can send without forceOverwrite.';

/** Deterministic canonical JSON serialization with sorted object keys for diff hashing. */
function canonicalJson(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
}

function computeSendDiffHash(changedBlocks: unknown, changes: unknown): string {
  return crypto
    .createHash('sha256')
    .update(canonicalJson({ changedBlocks, changes }))
    .digest('hex');
}

/**
 * Connections routes.
 *
 * @param modules - Composed server modules (`context`, `auth`, `mail`, `editing`, `snapshots`, `jobs`).
 * @returns Registered route definitions for this area.
 */
export function connectionsRoutes(modules: Modules): Route[] {
  const { capsOf, store } = modules.context;
  const { gateData, TX_PAGE, TX_PAGE_MAX, workingCopyDiff } = modules.editing;
  const {
    acquireAccount,
    prepareGateSend,
    publicJobFor,
    releaseAccount,
    requireSameConnection,
    startPull,
    startSend,
    withAccount,
  } = modules.jobs;
  return [
    // The gate's current or last connection (one at a time per DKS account). While another gate on the same DKS login
    // has one running, an idle gate shows busyElsewhere.
    route('GET', `${G}/job`, 'gate', ({ gate }) => [200, publicJobFor(gate)]),

    route('POST', `${G}/pull`, 'gate', async ({ gate, body }) => {
      if (!capsOf(gate).serverInitiated) return [409, { error: dk.LOCAL_SERIAL_ONLY }];
      const { what } = parseInput(
        z.object({
          what: z.enum(['transactions', 'residents'], {
            message: 'what must be transactions or residents',
          }),
        }),
        body,
      );
      if (gate.connType === 'serial_bridge') {
        const bridgeBlocked = await bridgeGatePrecheck(modules, gate.bridgeDevice, {
          allowStartupGrace: true,
        });
        if (bridgeBlocked) return bridgeBlocked;
      }
      let claim: AccountHold;
      try {
        claim = await acquireAccount(gate);
      } catch (err) {
        if (
          typeof err === 'object' &&
          err !== null &&
          'status' in err &&
          err.status === 409 &&
          err instanceof Error
        ) {
          return [409, { error: err.message }];
        }
        throw err;
      }
      try {
        void startPull(gate, what, claim);
      } catch (err) {
        releaseAccount(claim);
        throw err;
      }
      return [202, { ok: true }];
    }),

    route('GET', `${G}/send`, 'gate', async ({ gate }) => {
      const [{ changedBlocks, counts, files, profileBlockers }, changes] = await Promise.all([
        prepareGateSend(gate, { preview: true }),
        workingCopyDiff(gate.phoneNumber),
      ]);
      const bridgeUnsafeSection =
        gate.connType === 'serial_bridge' ? scanBridgeFilesForTrigger(files) : null;
      const diffHash = computeSendDiffHash(changedBlocks, changes);
      return [
        200,
        {
          changedBlocks,
          residentCounts: counts,
          changes,
          profileBlockers,
          diffHash,
          ...(bridgeUnsafeSection && { bridgeUnsafeSection }),
        },
      ];
    }),

    route('POST', `${G}/send`, 'gate-admin', async ({ session, gate, body }) => {
      const caps = capsOf(gate);
      if (!caps.serverInitiated) return [409, { error: dk.LOCAL_SERIAL_ONLY }];
      if (!caps.writesEnabled) {
        return [409, { error: WRITES_1812_DISABLED }];
      }
      // forceOverwrite: send even when the board reports download stamps other than the last pull's (direct links).
      const { forceOverwrite, expectedDiffHash } = parseInput(
        z.object({
          confirm: z.literal(true, { message: 'Send must be confirmed' }),
          forceOverwrite: z.boolean({ message: 'forceOverwrite must be true or false' }).optional(),
          expectedDiffHash: z
            .string()
            .regex(/^[0-9a-f]{64}$/, 'expectedDiffHash must be a 64-char hex SHA-256 hash')
            .optional(),
        }),
        body,
      );
      if (forceOverwrite && (session.apiKey || session.mcpGrant))
        return [403, { error: FORCE_OVERWRITE_PERSON_ONLY }];
      if (session.mcpGrant && !expectedDiffHash) {
        return [
          400,
          {
            error: 'expectedDiffHash from preview_pending_changes is required for AI sends.',
            code: 'MCP_GUARDRAIL_VIOLATION',
          },
        ];
      }
      // The gate is claimed (busy: 409) before the send is prepared and until its job is registered.
      return withAccount(
        gate,
        async (claim): Promise<Reply> => {
          await requireSameConnection(gate, { boardProfile: true });
          if (gate.connType === 'serial_bridge') {
            const bridgeBlocked = await bridgeGatePrecheck(modules, gate.bridgeDevice, {
              allowStartupGrace: true,
            });
            if (bridgeBlocked) return bridgeBlocked;
          }
          const prepared = await prepareGateSend(gate);
          if (expectedDiffHash) {
            const changes = await workingCopyDiff(gate.phoneNumber);
            const currentDiffHash = computeSendDiffHash(prepared.changedBlocks, changes);
            if (currentDiffHash !== expectedDiffHash) {
              return [
                409,
                {
                  error: 'Pending changes changed since preview; re-preview before sending.',
                  code: 'MCP_GUARDRAIL_VIOLATION',
                },
              ];
            }
          }
          if (gate.connType === 'serial_bridge') {
            const unsafeSection = scanBridgeFilesForTrigger(prepared.files);
            if (unsafeSection) return [409, { error: dk.BRIDGE_IMAGE_UNSAFE(unsafeSection) }];
          }
          void startSend(gate, prepared, claim, {}, { forceOverwrite });
          return [202, { ok: true }];
        },
        { send: true },
      );
    }),

    // Transactions and settings views from the pulled files.
    // ?limit= (default TX_PAGE, at most TX_PAGE_MAX) newest transactions, ?before= the previous reply's transactions.next.
    // Optional filters: eventType, cardNumber, directoryCode, from, to, query.
    route('GET', `${G}/data`, 'gate', async ({ gate, req }) => {
      const query = req.query as Record<string, string | undefined>;
      const parseBound = (raw: string | undefined): number | null | undefined => {
        if (raw === undefined || raw.trim() === '') return undefined;
        const asNum = Number(raw);
        if (Number.isFinite(asNum) && /^\d+$/.test(raw.trim())) return asNum;
        const parsedMs = Date.parse(raw);
        return Number.isFinite(parsedMs) ? parsedMs : null;
      };
      const limit = dk.queryInt(query.limit, 'limit', {
        fallback: TX_PAGE,
        min: 1,
        max: TX_PAGE_MAX,
        message: `limit must be 1-${TX_PAGE_MAX} and before a positive whole number`,
      });
      const before = dk.queryInt(query.before, 'before', {
        min: 1,
        max: 2147483647,
        message: `limit must be 1-${TX_PAGE_MAX} and before a positive whole number`,
      });
      const dataQuerySchema = z.object({
        eventType: z.string().trim().max(100).optional(),
        cardNumber: z.string().trim().max(40).optional(),
        directoryCode: z.string().trim().max(40).optional(),
        from: z.string().trim().max(64).optional(),
        to: z.string().trim().max(64).optional(),
        query: z.string().trim().max(200).optional(),
      });
      const parsed = dataQuerySchema.safeParse(query);
      if (!parsed.success)
        return [
          400,
          { error: `limit must be 1-${TX_PAGE_MAX} and before a positive whole number` },
        ];
      const { eventType, cardNumber, directoryCode, from, to, query: search } = parsed.data;
      const fromMs = parseBound(from);
      const toMs = parseBound(to);
      if (fromMs === null || toMs === null) {
        return [400, { error: 'from and to must be valid ISO timestamps or epoch milliseconds.' }];
      }
      const eventTypeFilter = eventType ? eventType.toLowerCase() : '';
      const cardFilter = cardNumber || '';
      const dirFilter = directoryCode ? dk.noteKey(directoryCode) : '';
      const searchFilter = search ? search.toLowerCase() : '';
      const hasFilters = Boolean(
        eventTypeFilter ||
        cardFilter ||
        dirFilter ||
        fromMs !== undefined ||
        toMs !== undefined ||
        searchFilter,
      );
      if (!hasFilters) {
        return [200, await gateData(gate.phoneNumber, { limit, before })];
      }
      const matchesFilter = (row: TransactionRow): boolean => {
        if (eventTypeFilter && row.eventType.toLowerCase() !== eventTypeFilter) return false;
        if (cardFilter && (row.lookup !== 'card' || (row.number ?? '').trim() !== cardFilter))
          return false;
        if (dirFilter && (!row.directoryCode || dk.noteKey(row.directoryCode) !== dirFilter))
          return false;
        if (fromMs !== undefined && row.ts < fromMs) return false;
        if (toMs !== undefined && row.ts > toMs) return false;
        if (searchFilter) {
          const hay = [
            row.eventType,
            row.lookup === 'entryCode' ? '' : (row.number ?? ''),
            row.name,
            row.access,
            row.relay,
            row.directoryCode,
          ]
            .join(' ')
            .toLowerCase();
          if (!hay.includes(searchFilter)) return false;
        }
        return true;
      };
      // Scan in chunks sized to remaining slots so page.next is an exact tx_history boundary without skipping matches.
      const MAX_FILTER_PAGES = 20;
      const collected: TransactionRow[] = [];
      let cursor: number | undefined = before;
      let nextCursor: number | null = null;
      let lastResult = await gateData(gate.phoneNumber, {
        limit: Math.min(TX_PAGE_MAX, limit),
        before: cursor,
      });
      if (!lastResult.transactions) return [200, lastResult];
      for (let pageIndex = 0; pageIndex < MAX_FILTER_PAGES; pageIndex++) {
        if (!lastResult.transactions) break;
        for (const row of lastResult.transactions.rows) {
          if (matchesFilter(row)) collected.push(row);
        }
        nextCursor = lastResult.transactions.next;
        if (collected.length >= limit || nextCursor === null) break;
        if (pageIndex + 1 >= MAX_FILTER_PAGES) break;
        cursor = nextCursor;
        const batchLimit = Math.min(TX_PAGE_MAX, Math.max(1, limit - collected.length));
        lastResult = await gateData(gate.phoneNumber, { limit: batchLimit, before: cursor });
      }
      return [
        200,
        {
          ...lastResult,
          transactions: {
            updated: lastResult.transactions?.updated ?? new Date().toISOString(),
            rows: collected,
            next: nextCursor,
          },
        },
      ];
    }),

    // Access hygiene & traffic audit over the last ?days= (1-730, default 90).
    route('GET', `${G}/audit`, 'gate', async ({ gate, req }) => {
      const query = req.query as Record<string, string | undefined>;
      const days = dk.queryInt(query.days, 'days', {
        fallback: 90,
        min: 1,
        max: 730,
        message: 'days must be 1-730',
      });
      return [200, await dk.buildAccessAudit(store, gate.phoneNumber, { days })];
    }),
  ];
}
