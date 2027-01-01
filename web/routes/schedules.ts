/**
 * @module web/routes/schedules
 *
 * Scheduled transfers.
 */
import * as dk from '../../index.ts';
import { WRITES_1812_DISABLED } from '../context.ts';
import type { Modules } from '../modules.ts';
import { G, type Route, route } from '../routing.ts';
import { logger } from '../../src/logging.ts';

const LOCAL_SERIAL_SCHEDULE_ERROR =
  'Local RS-232 gates can only schedule camera snapshots; gate transfers require a connected desktop browser.';

function assertAllowedScheduleActions(
  caps: dk.GateCapabilities,
  body: unknown,
  existingActions: readonly (typeof dk.SCHEDULE_ACTIONS)[number][] = [],
): void {
  if (caps.serverInitiated && caps.writesEnabled) return;
  const normalized = dk.normalizeSchedule(body);
  const existing = new Set(existingActions);
  if (!caps.writesEnabled && normalized.actions.includes('send') && !existing.has('send')) {
    throw dk.httpError(WRITES_1812_DISABLED, 409);
  }
  if (
    !caps.serverInitiated &&
    normalized.actions.some((action) => action !== 'snapshots' && !existing.has(action))
  ) {
    throw dk.httpError(LOCAL_SERIAL_SCHEDULE_ERROR, 400);
  }
}

/**
 * Schedules routes.
 *
 * @param modules - Composed server modules (`context`, `auth`, `mail`, `editing`, `snapshots`, `jobs`).
 * @returns Registered route definitions for this area.
 */
export function schedulesRoutes(modules: Modules): Route[] {
  const { capsOf, store } = modules.context;
  const { isScheduleQueued, queueSchedule, scheduleText } = modules.jobs;
  return [
    // Scheduled transfers for this gate, run with the gate's DKS login; saving an entry makes the user its owner
    // (shown as "Saved by"). Body: { days: [0-6], time: 'HH:MM', actions: ['send'|'residents'|'transactions'|'snapshots'], enabled }.
    route('GET', `${G}/schedules`, 'gate', async ({ gate }) => [
      200,
      {
        schedules: (await dk.listSchedules(store, gate.phoneNumber)).map((x) => ({
          ...x,
          queued: isScheduleQueued(x.id),
        })),
      },
    ]),

    route('POST', `${G}/schedules`, 'gate-admin', async ({ session, gate, body }) => {
      assertAllowedScheduleActions(capsOf(gate), body);
      const out = await dk.saveSchedule(store, gate.phoneNumber, session.user, body);
      if (!out) return [404, { error: 'Schedule not found' }];
      logger('schedule')
        .info`Gate ${gate.phoneNumber}: schedule ${out.id} added by ${session.user} (${scheduleText(out)})`;
      return [201, out];
    }),

    route('PUT', `${G}/schedules/:id`, 'gate-admin', async ({ session, gate, params, body }) => {
      const existing = await dk.getSchedule(store, gate.phoneNumber, params.id);
      if (!existing) return [404, { error: 'Schedule not found' }];
      assertAllowedScheduleActions(capsOf(gate), body, existing.actions);
      const out = await dk.saveSchedule(store, gate.phoneNumber, session.user, body, params.id);
      if (!out) return [404, { error: 'Schedule not found' }];
      logger('schedule')
        .info`Gate ${gate.phoneNumber}: schedule ${params.id} changed by ${session.user} (${scheduleText(out)})`;
      return [200, out];
    }),

    route('DELETE', `${G}/schedules/:id`, 'gate-admin', async ({ session, gate, params }) => {
      await dk.deleteSchedule(store, gate.phoneNumber, params.id);
      logger('schedule')
        .info`Gate ${gate.phoneNumber}: schedule ${params.id} deleted by ${session.user}`;
      return [200, { ok: true }];
    }),

    // Queues the entry to run now (after any running gate connection on its DKS login); its next scheduled time is unchanged.
    route('POST', `${G}/schedules/:id/run`, 'gate-admin', async ({ session, gate, params }) => {
      const sch = await dk.getSchedule(store, gate.phoneNumber, params.id);
      if (!sch) return [404, { error: 'Schedule not found' }];
      if (!(await queueSchedule(sch, true)))
        return [409, { error: 'This schedule is already queued' }];
      logger('schedule')
        .info`Gate ${gate.phoneNumber}: schedule ${sch.id} queued to run now by ${session.user}`;
      return [202, { ok: true }];
    }),
  ];
}
