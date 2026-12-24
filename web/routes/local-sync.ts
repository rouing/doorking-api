/**
 * @module web/routes/local-sync
 *
 * Client-bridged Local RS-232 (Web Serial) sync endpoints: short-lived leases inside `jobs` that allow a gate admin
 * with a desktop Chromium browser + USB-to-RS-232 adapter to pull residents, pull transactions, send the working copy,
 * or report live relay toggles while the server remains the single source of truth for binary parsing, verification,
 * working-copy rebasing, audit history, SSE, webhooks, and alerts.
 */
import { z } from 'zod';
import * as dk from '../../index.ts';
import type { Modules } from '../modules.ts';
import { G, parseInput, type Route, route, webOnly } from '../routing.ts';

const LOCAL_SYNC_BODY_LIMIT = 512 * 1024;

/**
 * Local-sync routes (`/api/gates/:phone/local-sync/*`).
 *
 * @param modules - Composed server modules.
 * @returns Registered route definitions for Web Serial local sync.
 */
export function localSyncRoutes(modules: Modules): Route[] {
  const { overLimit } = modules.auth;
  const { capsOf } = modules.context;
  const {
    abortLocalSync,
    beginLocalSync,
    completeLocalRelay,
    completeLocalSync,
    heartbeatLocalSync,
  } = modules.jobs;

  return [
    webOnly(
      route('POST', `${G}/local-sync/begin`, 'gate-admin', async ({ session, gate, body }) => {
        const { what, forceOverwrite } = parseInput(
          z.object({
            what: z.enum(['residents', 'transactions', 'send', 'relays'], {
              message: 'what must be residents, transactions, send, or relays',
            }),
            forceOverwrite: z
              .boolean({ message: 'forceOverwrite must be true or false' })
              .optional(),
          }),
          body,
        );
        if (forceOverwrite !== undefined && what !== 'send')
          return [400, { error: 'forceOverwrite is allowed only with what: send' }];
        const rateKey =
          what === 'relays' ? `local-relay:${session.user}` : `local-sync:${session.user}`;
        const rateMax = what === 'relays' ? 60 : 20;
        if (await overLimit(rateKey, rateMax)) {
          return [
            429,
            {
              error:
                what === 'relays'
                  ? 'Too many relay events. Try again in a moment.'
                  : 'Too many local sync attempts. Try again in a few minutes.',
            },
          ];
        }
        return [200, await beginLocalSync(gate, session, what, { forceOverwrite })];
      }),
    ),

    webOnly(
      route(
        'POST',
        `${G}/local-sync/:leaseId/heartbeat`,
        'gate-admin',
        ({ session, gate, params, body }) => {
          const { phase, logLine, logLines } = parseInput(
            z.object({
              phase: z.enum(['connecting', 'reading', 'writing', 'verifying']).optional(),
              logLine: z.string().optional(),
              logLines: z
                .array(z.string())
                .max(50, 'logLines may contain at most 50 entries')
                .optional(),
            }),
            body,
          );
          return [
            200,
            heartbeatLocalSync(gate, session, params.leaseId, { phase, logLine, logLines }),
          ];
        },
        { leaseAuth: true },
      ),
    ),

    webOnly(
      route(
        'POST',
        `${G}/local-sync/:leaseId/complete`,
        'gate-admin',
        async ({ session, gate, params, body }) =>
          completeLocalSync(gate, session, params.leaseId, body),
        { leaseAuth: true, bodyLimit: LOCAL_SYNC_BODY_LIMIT },
      ),
    ),

    webOnly(
      route(
        'DELETE',
        `${G}/local-sync/:leaseId`,
        'gate-admin',
        async ({ session, gate, params, body }) => [
          200,
          await abortLocalSync(gate, session, params.leaseId, {
            error: body.error,
            log: body.log,
            errorCode: body.errorCode,
          }),
        ],
        { leaseAuth: true },
      ),
    ),

    webOnly(
      route(
        'POST',
        `${G}/local-sync/relay-event`,
        'gate-admin',
        async ({ session, gate, body }) => {
          if (!capsOf(gate).localRelays) {
            return [409, { error: dk.localRelaysRefusal(gate) }];
          }
          const { leaseId, relay, on, command, codes } = parseInput(
            z.object({
              leaseId: z.string({ message: 'leaseId is required' }).min(1, 'leaseId is required'),
              relay: z
                .number({ message: 'relay must be an integer 0-18' })
                .int('relay must be an integer 0-18')
                .min(0, 'relay must be an integer 0-18')
                .max(18, 'relay must be an integer 0-18'),
              on: z.boolean({ message: 'on must be a boolean' }),
              command: z.enum(['M', 'P', 'R', 'T'], { message: 'command must be M, P, R, or T' }),
              codes: z
                .string({ message: 'codes must be a 19-character 0/1 string' })
                .regex(/^[01]{19}$/, 'codes must be a 19-character 0/1 string'),
            }),
            body,
          );
          return [
            200,
            await completeLocalRelay(gate, session, leaseId, { relay, on, command, codes }),
          ];
        },
        { leaseAuth: true },
      ),
    ),
  ];
}
