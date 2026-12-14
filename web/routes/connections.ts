/**
 * @module web/routes/connections
 *
 * Gate connections (pull, send, login check) and the pulled data views.
 */
import { z } from 'zod';
import * as dk from '../../index.ts';
import { type Reply, WRITES_1812_DISABLED } from '../context.ts';
import type { Modules } from '../modules.ts';
import { G, parseInput, type Route, route } from '../routing.ts';
import { bridgeGatePrecheck, scanBridgeFilesForTrigger } from './bridges.ts';

const FORCE_OVERWRITE_PERSON_ONLY = 'An overwrite must be confirmed by a signed-in gate admin in the app. '
  + 'API keys and AI clients can send without forceOverwrite.';

/**
 * Connections routes.
 *
 * @param modules - Composed server modules (`context`, `auth`, `mail`, `editing`, `snapshots`, `jobs`).
 * @returns Registered route definitions for this area.
 */
export function connectionsRoutes(modules: Modules): Route[] {
  const { capsOf, store } = modules.context;
  const { gateData, TX_PAGE, TX_PAGE_MAX, workingCopyDiff } = modules.editing;
  const { busy, prepareGateSend, publicJobFor, requireSameConnection, startPull, startSend, withAccount } = modules.jobs;
  return [
    // The gate's current or last connection (one at a time per DKS account). While another gate on the same DKS login
    // has one running, an idle gate shows busyElsewhere.
    route('GET', `${G}/job`, 'gate', ({ gate }) => [200, publicJobFor(gate)]),

    route('POST', `${G}/pull`, 'gate', async ({ gate, body }) => {
      if (!capsOf(gate).serverInitiated) return [409, { error: dk.LOCAL_SERIAL_ONLY }];
      const { what } = parseInput(
        z.object({ what: z.enum(['transactions', 'residents'], { message: 'what must be transactions or residents' }) }),
        body,
      );
      if (gate.connType === 'serial_bridge') {
        const bridgeBlocked = await bridgeGatePrecheck(modules, gate.bridgeDevice, { allowStartupGrace: true });
        if (bridgeBlocked) return bridgeBlocked;
      }
      return busy(gate) || (startPull(gate, what), [202, { ok: true }]);
    }),

    route('GET', `${G}/send`, 'gate', async ({ gate }) => {
      const [{ changedBlocks, counts, files, profileBlockers }, changes] = await Promise.all([
        prepareGateSend(gate, { preview: true }), workingCopyDiff(gate.phoneNumber),
      ]);
      const bridgeUnsafeSection = gate.connType === 'serial_bridge'
        ? scanBridgeFilesForTrigger(files)
        : null;
      return [200, {
        changedBlocks,
        residentCounts: counts,
        changes,
        profileBlockers,
        ...(bridgeUnsafeSection && { bridgeUnsafeSection }),
      }];
    }),

    route('POST', `${G}/send`, 'gate-admin', async ({ session, gate, body }) => {
      const caps = capsOf(gate);
      if (!caps.serverInitiated) return [409, { error: dk.LOCAL_SERIAL_ONLY }];
      if (!caps.writesEnabled) {
        return [409, { error: WRITES_1812_DISABLED }];
      }
      // forceOverwrite: send even when the board reports download stamps other than the last pull's (direct links).
      const { forceOverwrite } = parseInput(z.object({
        confirm: z.literal(true, { message: 'Send must be confirmed' }),
        forceOverwrite: z.boolean({ message: 'forceOverwrite must be true or false' }).optional(),
      }), body);
      if (forceOverwrite && (session.apiKey || session.mcpGrant)) return [403, { error: FORCE_OVERWRITE_PERSON_ONLY }];
      // The gate is claimed (busy: 409) before the send is prepared and until its job is registered.
      return withAccount(gate, async (): Promise<Reply> => {
        await requireSameConnection(gate, { boardProfile: true });
        if (gate.connType === 'serial_bridge') {
          const bridgeBlocked = await bridgeGatePrecheck(modules, gate.bridgeDevice, { allowStartupGrace: true });
          if (bridgeBlocked) return bridgeBlocked;
        }
        const prepared = await prepareGateSend(gate);
        if (gate.connType === 'serial_bridge') {
          const unsafeSection = scanBridgeFilesForTrigger(prepared.files);
          if (unsafeSection) return [409, { error: dk.BRIDGE_IMAGE_UNSAFE(unsafeSection) }];
        }
        void startSend(gate, prepared, {}, { forceOverwrite });
        return [202, { ok: true }];
      }, { send: true });
    }),

    // Transactions and settings views from the pulled files.
    // ?limit= (default TX_PAGE, at most TX_PAGE_MAX) newest transactions, ?before= the previous reply's transactions.next.
    route('GET', `${G}/data`, 'gate', async ({ gate, req }) => {
      const query = req.query as Record<string, string | undefined>;
      const dataQuerySchema = z.object({
        limit: z.preprocess(
          (v) => (v === undefined ? TX_PAGE : Number(v)),
          z.number().int().min(1).max(TX_PAGE_MAX),
        ),
        before: z.preprocess(
          (v) => (v === undefined ? undefined : Number(v)),
          z.number().int().min(1).max(2147483647).optional(),
        ),
      });
      const parsed = dataQuerySchema.safeParse(query);
      if (!parsed.success) return [400, { error: `limit must be 1-${TX_PAGE_MAX} and before a positive whole number` }];
      return [200, await gateData(gate.phoneNumber, parsed.data)];
    }),

    // Access hygiene & traffic audit over the last ?days= (1-730, default 90).
    route('GET', `${G}/audit`, 'gate', async ({ gate, req }) => {
      const query = req.query as Record<string, string | undefined>;
      const { days } = parseInput(
        z.object({
          days: z.preprocess(
            (v) => (v === undefined ? 90 : Number(v)),
            z.number({ message: 'days must be 1-730' }).int('days must be 1-730').min(1, 'days must be 1-730').max(730, 'days must be 1-730'),
          ),
        }),
        query,
      );
      return [200, await dk.buildAccessAudit(store, gate.phoneNumber, { days })];
    }),
  ];
}
