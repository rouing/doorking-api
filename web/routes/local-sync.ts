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
import {
  BOARD_CHANGED_OUT_OF_BAND,
  LOCAL_RELAY_UNCONFIRMED,
  SEND_DIFF_HASH_RE,
} from '../jobs/helpers.ts';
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
        const { what, forceOverwrite, expectedDiffHash } = parseInput(
          z.object({
            what: z.enum(['residents', 'transactions', 'send', 'relays'], {
              message: 'what must be residents, transactions, send, or relays',
            }),
            forceOverwrite: z
              .boolean({ message: 'forceOverwrite must be true or false' })
              .optional(),
            expectedDiffHash: z
              .string()
              .regex(SEND_DIFF_HASH_RE, 'expectedDiffHash must be a 64-char hex SHA-256 hash')
              .optional(),
          }),
          body,
        );
        if (forceOverwrite !== undefined && what !== 'send')
          return [400, { error: 'forceOverwrite is allowed only with what: send' }];
        if (expectedDiffHash !== undefined && what !== 'send')
          return [400, { error: 'expectedDiffHash is allowed only with what: send' }];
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
        return [
          200,
          await beginLocalSync(gate, session, what, { forceOverwrite, expectedDiffHash }),
        ];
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
        async ({ session, gate, params, body }) => {
          let errorCode: string | undefined;
          if (body.errorCode === BOARD_CHANGED_OUT_OF_BAND) {
            errorCode = BOARD_CHANGED_OUT_OF_BAND;
          } else if (body.errorCode === LOCAL_RELAY_UNCONFIRMED) {
            errorCode = LOCAL_RELAY_UNCONFIRMED;
          } else if (body.errorCode !== undefined) {
            throw dk.httpError(
              `errorCode must be ${BOARD_CHANGED_OUT_OF_BAND} or ${LOCAL_RELAY_UNCONFIRMED}`,
              400,
            );
          }
          let codes: string | undefined;
          if (body.codes !== undefined) {
            if (typeof body.codes !== 'string' || !/^[01]{19}$/.test(body.codes)) {
              throw dk.httpError('codes must be a 19-character 0/1 string', 400);
            }
            codes = body.codes;
          }
          let unconfirmedRelay: { relay: number; on: boolean; codes?: string } | undefined;
          if (errorCode === LOCAL_RELAY_UNCONFIRMED) {
            const relay = dk.bodyInt(body.relay, 'relay', {
              min: 0,
              max: 18,
              message: 'relay must be an integer 0-18',
            });
            if (typeof body.on !== 'boolean') throw dk.httpError('on must be a boolean', 400);
            unconfirmedRelay = { relay, on: body.on, ...(codes !== undefined ? { codes } : {}) };
          } else {
            if (body.relay !== undefined) {
              dk.bodyInt(body.relay, 'relay', {
                min: 0,
                max: 18,
                message: 'relay must be an integer 0-18',
              });
            }
            if (body.on !== undefined && typeof body.on !== 'boolean') {
              throw dk.httpError('on must be a boolean', 400);
            }
          }
          return [
            200,
            await abortLocalSync(gate, session, params.leaseId, {
              error: body.error,
              log: body.log,
              errorCode,
              unconfirmedRelay,
            }),
          ];
        },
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
