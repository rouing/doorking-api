/**
 * @module web/routes/relays
 *
 * Live relays and timed "Safe Hold-Open" auto-release timers.
 */
import * as dk from '../../index.ts';
import type { Modules } from '../modules.ts';
import { G, type Route, route, webOnly } from '../routing.ts';
import type { Gate, Reply } from '../context.ts';
import { logger } from '../../src/logging.ts';

/**
 * Relays routes (`GET/PUT /relays`, `DELETE /relays/:relay/timer`, `DELETE /relays/:relay/hold-record`).
 *
 * @param modules - Composed server modules (`context`, `auth`, `mail`, `editing`, `snapshots`, `jobs`).
 * @returns Registered route definitions for this area.
 */
export function relaysRoutes(modules: Modules): Route[] {
  const { baseCapsOf, capsOf, effectiveRelayLabels, logged, prefsOf, store, transportFor } =
    modules.context;
  const { alexaNotifier } = modules;
  const { broadcastRelayChange, pulseRelay, requireSameConnection, withAccount } = modules.jobs;
  const { gateAlert } = modules.mail;
  const { emitWebhook } = modules.webhooks;
  /** A relay number of the path, checked against the family's count (a profile may stop offering a relay that exists). */
  const relayNumberRefusal = (gate: Gate, relay: number): Reply | null => {
    const maxRelay = dk.maxRelaysForFamily(gate.systemFamily) - 1;
    return !Number.isInteger(relay) || relay < 0 || relay > maxRelay
      ? [400, { error: `Relay must be 0-${maxRelay}` }]
      : null;
  };
  const normalizeRelayReason = (raw: unknown): string =>
    typeof raw === 'string'
      ? raw
          .replace(/[\r\n\t]+/g, ' ')
          .trim()
          .slice(0, 200)
      : '';
  const relayUnavailableError = (
    gate: Gate,
    relay: number,
    verb: 'openable' | 'releasable',
    allowedSet: number[],
    cmd: number[],
    caps: dk.GateCapabilities,
    baseCaps: dk.GateCapabilities,
  ): string => {
    const profileRemoved =
      verb === 'openable' &&
      (relay === 0
        ? baseCaps.supportsRelay0 && !caps.supportsRelay0
        : relay >= caps.maxRelays && relay < baseCaps.maxRelays);
    if (profileRemoved)
      return dk.profileUnsupportedMessage(gate, relay === 0 ? 'supportsRelay0' : 'supportsTracker');
    if (!baseCaps.supportsTracker) {
      return `Relay ${relay} is not available on this 1812 gate (${verb} relays: ${allowedSet.join(', ') || 'none'})`;
    }
    if (cmd.includes(relay)) {
      return `Relay ${relay} is a Tracker command relay; use relays ${relay === 1 ? '11-18' : '3-10'} instead`;
    }
    return `Relay ${relay} is not available (relays 3-18 need their Tracker box on the Relays page)`;
  };
  return [
    // Live relays (409 for IM Server Modem, which has none): GET reads the current state (GetRelays) plus active
    // auto-release timers. PUT { '0'|'1'|'2': boolean, holdMinutes?: 1-1440, releaseAt?: ISO } sets relays
    // Active/Inactive (SetRelays). Active holds the gate open; with holdMinutes/releaseAt, the server automatically
    // releases when time expires.
    route('GET', `${G}/relays`, 'gate', ({ gate }) => {
      const caps = capsOf(gate);
      if (!caps.liveRelays) return dk.liveRelaysReply(gate, caps);
      return withAccount(gate, async (): Promise<Reply> => {
        try {
          const [relays, labels] = await Promise.all([
            transportFor(gate).checkRelays(),
            effectiveRelayLabels(gate),
          ]);
          // The hold record follows the board's answer, whoever asked; a timed row is never touched, so `timers` is not affected.
          try {
            const { recorded, removed } = await dk.reconcileRelayHolds(
              store,
              gate.phoneNumber,
              relays,
            );
            if (recorded.length || removed.length) {
              logger('gate')
                .info`Gate ${gate.phoneNumber}: relay hold record updated from the status read (recorded: ${recorded.join(', ') || 'none'}; removed: ${removed.join(', ') || 'none'})`;
              alexaNotifier.notifyRelayState(gate, {
                relays: [...recorded, ...removed],
                cause: 'PERIODIC_POLL',
              });
            }
          } catch (err) {
            logger('gate')
              .error`Gate ${gate.phoneNumber}: relay hold record not updated from the status read: ${(err as Error).message}`;
          }
          const timers = await dk.listRelayTimers(store, gate.phoneNumber);
          return [
            200,
            {
              checkedAt: new Date(),
              relays: relays.map((relay) => ({
                ...relay,
                name: labels[String(relay.relay)] || '',
              })),
              timers,
            },
          ];
        } catch (err) {
          const { status, error, code } = dk.gateCallFailure(err, { admin: gate.role === 'admin' });
          return [status, { error, ...(code ? { code } : {}) }];
        }
      });
    }),

    // Recorded in the history; not revertible (it changed the gate, not the working copy). A profile removes opening,
    // never releasing: a request that only releases is judged by the capabilities without the board profile.
    route('PUT', `${G}/relays`, 'gate-admin', async ({ session, gate, body }) => {
      const caps = capsOf(gate);
      const baseCaps = baseCapsOf(gate);
      const opening = Object.values(body).some((value) => value === true);
      const liveCaps = opening ? caps : baseCaps;
      if (!liveCaps.liveRelays) return dk.liveRelaysReply(gate, liveCaps);
      const desired: Record<string, boolean> = {};
      const adapter = dk.getFamilyAdapter(gate.systemFamily);
      const [prefs, base] = await Promise.all([
        prefsOf(gate.phoneNumber),
        dk.readBaseFiles(store, gate.phoneNumber),
      ]);
      const cmd = adapter.relays.commandRelays(prefs);
      const releasable = adapter.relays.openableRelays(base?.files ?? null, prefs, baseCaps);
      const openable = opening
        ? adapter.relays.openableRelays(base?.files ?? null, prefs, caps)
        : releasable;
      for (const key of Object.keys(body)) {
        if (typeof body[key] !== 'boolean') continue;
        const relay = Number(key);
        if (!(body[key] ? openable : releasable).includes(relay) || !/^\d{1,2}$/.test(key)) {
          const allowedSet = body[key] ? openable : releasable;
          if (!/^\d{1,2}$/.test(key)) {
            return [400, { error: `Relay ${key} is not available` }];
          }
          return [
            400,
            {
              error: relayUnavailableError(
                gate,
                relay,
                body[key] ? 'openable' : 'releasable',
                allowedSet,
                cmd,
                caps,
                baseCaps,
              ),
            },
          ];
        }
        desired[key] = body[key];
      }
      if (!Object.keys(desired).length) return [400, { error: 'No relay states given' }];
      const rawReason = normalizeRelayReason(body.reason);
      if (session.mcpGrant) {
        const granted = new Set(session.mcpGrant.relays[gate.phoneNumber] || []);
        const unauthorized = Object.keys(desired)
          .map(Number)
          .filter((r) => !granted.has(r));
        if (unauthorized.length) {
          return [
            403,
            {
              error: `This AI client was not authorized to control relay ${unauthorized.join(', ')}.`,
            },
          ];
        }
        if (rawReason.length < 3) {
          return [
            400,
            {
              error: 'A reason of at least 3 characters is required for AI relay control.',
              code: 'MCP_GUARDRAIL_VIOLATION',
            },
          ];
        }
        if (Object.values(desired).some(Boolean)) {
          if (body.releaseAt !== undefined && body.releaseAt !== null && body.releaseAt !== '') {
            return [
              400,
              {
                error: 'AI relay holds must use holdMinutes (1-15), not releaseAt.',
                code: 'MCP_GUARDRAIL_VIOLATION',
              },
            ];
          }
          if (
            typeof body.holdMinutes !== 'number' ||
            !Number.isInteger(body.holdMinutes) ||
            body.holdMinutes < 1 ||
            body.holdMinutes > 15
          ) {
            return [
              400,
              {
                error: 'AI relay holds require holdMinutes between 1 and 15.',
                code: 'MCP_GUARDRAIL_VIOLATION',
              },
            ];
          }
        }
      }
      const releaseAt = dk.parseHoldDuration({
        holdMinutes: body.holdMinutes,
        releaseAt: body.releaseAt,
      });
      const labels = await effectiveRelayLabels(gate, { prefs });
      const untilText = releaseAt ? ` (auto-release ${releaseAt.toLocaleTimeString('en-US')})` : '';
      const reasonText = rawReason ? ` — ${rawReason}` : '';
      const summary = `${Object.entries(desired)
        .map(
          ([key, on]) =>
            `${labels[key] || `Relay ${key}`} ${on ? `held open${untilText}` : 'released'}`,
        )
        .join(', ')}${reasonText}`;
      const record = async (result: string, error?: string) => {
        logger('gate')[
          error ? 'error' : 'info'
        ]`Gate ${gate.phoneNumber}: ${summary} by ${session.user}: ${result}${error ? ` (${error})` : ''}`;
        await dk.addEvent(store, gate.phoneNumber, {
          user: session.user,
          action: 'relay',
          summary,
          result,
          ...(error && { error }),
        });
      };
      const reply = await withAccount(gate, async (): Promise<Reply> => {
        if (opening) await requireSameConnection(gate);
        // Record each hold BEFORE calling controlRelays so a cellular timeout after SetRelays cannot leave the physical
        // gate stuck open without a safety timer or a record. A hold without a duration leaves an existing row (and its
        // timer) alone until the command has worked.
        const openedRelays: number[] = [];
        for (const [key, on] of Object.entries(desired)) {
          if (!on) continue;
          const relayNum = Number(key);
          openedRelays.push(relayNum);
          await dk.recordRelayHold(store, gate.phoneNumber, relayNum, releaseAt, session.user, {
            ifAbsent: !releaseAt,
          });
        }
        let out;
        try {
          out = await transportFor(gate).controlRelays(desired);
        } catch (err) {
          if (openedRelays.length) {
            alexaNotifier.notifyRelayState(gate, {
              relays: openedRelays,
              cause: 'APP_INTERACTION',
              recordCause: 'APP_INTERACTION',
            });
          }
          const { status, error, code } = dk.gateCallFailure(err, { admin: gate.role === 'admin' });
          await record('failed', dk.scrubLinkTargets(error));
          return [status, { error, ...(code ? { code } : {}) }];
        }
        for (const [key, on] of Object.entries(desired)) {
          const relayNum = Number(key);
          if (!on) await dk.clearRelayHold(store, gate.phoneNumber, relayNum);
          else if (!releaseAt)
            await dk.recordRelayHold(store, gate.phoneNumber, relayNum, null, session.user);
        }
        await record('done');
        emitWebhook(gate.phoneNumber, 'relay.changed', {
          actor: session.user,
          desired,
          releaseAt: releaseAt?.toISOString() || null,
        });
        return [
          200,
          {
            checkedAt: new Date(),
            ...out,
            timers: await dk.listRelayTimers(store, gate.phoneNumber),
          },
        ];
      });
      if (reply[0] === 200) {
        const changedRelays = Object.keys(desired).map(Number);
        const hasOpen = Object.values(desired).some(Boolean);
        broadcastRelayChange(gate, 'relay_changed', {
          relays: changedRelays,
          cause: 'APP_INTERACTION',
          ...(hasOpen ? { recordCause: 'APP_INTERACTION' } : {}),
        });
      }
      return reply;
    }),

    // Staff momentary pulse (gate-editor, not in STEP_UP so Wear OS can open without passkey step-up).
    // Delegates to pulseRelay() which pre-arms relay_timers BEFORE calling controlRelays.
    route(
      'POST',
      `${G}/relays/:relay/pulse`,
      'gate-editor',
      async ({ session, gate, params, body }) => {
        const caps = capsOf(gate);
        const baseCaps = baseCapsOf(gate);
        if (!caps.liveRelays) {
          return dk.liveRelaysReply(gate, caps);
        }
        const relay = dk.paramInt(params.relay, 'relay', { min: 0 });
        const refused = relayNumberRefusal(gate, relay);
        if (refused) return refused;
        const adapter = dk.getFamilyAdapter(gate.systemFamily);
        const [prefs, base] = await Promise.all([
          prefsOf(gate.phoneNumber),
          dk.readBaseFiles(store, gate.phoneNumber),
        ]);
        const cmd = adapter.relays.commandRelays(prefs);
        const openable = adapter.relays.openableRelays(base?.files ?? null, prefs, caps);
        if (!openable.includes(relay)) {
          return [
            400,
            {
              error: relayUnavailableError(gate, relay, 'openable', openable, cmd, caps, baseCaps),
            },
          ];
        }
        const rawReason = normalizeRelayReason(body.reason);
        if (session.mcpGrant) {
          const granted = new Set(session.mcpGrant.relays[gate.phoneNumber] || []);
          if (!granted.has(relay)) {
            return [403, { error: `This AI client was not authorized to control relay ${relay}.` }];
          }
          if (rawReason.length < 3) {
            return [
              400,
              {
                error: 'A reason of at least 3 characters is required for AI relay control.',
                code: 'MCP_GUARDRAIL_VIOLATION',
              },
            ];
          }
        }
        const reasonText = rawReason ? ` — ${rawReason}` : '';
        const parsedSeconds = dk.optionalBodyInt(body.pulseSeconds, 'pulseSeconds', 4, {
          message: 'pulseSeconds must be a whole number.',
        });
        const pulseSeconds = Math.min(15, Math.max(2, parsedSeconds));
        const labels = await effectiveRelayLabels(gate, { prefs });
        const relayName = labels[String(relay)] || `Relay ${relay}`;
        const actorGate: Gate = { ...gate, actor: session.user };
        try {
          const res = await pulseRelay(actorGate, relay, pulseSeconds);
          const releaseAt = res.alreadyOpen
            ? null
            : ((await dk.listRelayTimers(store, gate.phoneNumber)).find((t) => t.relay === relay)
                ?.releaseAt ?? null);
          const summary = `${
            res.alreadyOpen
              ? `${relayName} pulse skipped (already open)`
              : `${relayName} pulsed (${pulseSeconds}s)`
          }${reasonText}`;
          logger('gate').info`Gate ${gate.phoneNumber}: ${summary} by ${session.user}`;
          await dk.addEvent(store, gate.phoneNumber, {
            user: session.user,
            action: 'relay',
            summary,
            result: 'done',
          });
          emitWebhook(gate.phoneNumber, 'relay.changed', {
            actor: session.user,
            relay,
            pulseSeconds,
            alreadyOpen: res.alreadyOpen,
            releaseAt: releaseAt ? new Date(releaseAt).toISOString() : null,
          });
          return [
            200,
            {
              ok: true,
              relay,
              pulseSeconds,
              alreadyOpen: res.alreadyOpen,
              releaseAt: releaseAt ? new Date(releaseAt).toISOString() : null,
            },
          ];
        } catch (err) {
          const failure = dk.gateCallFailure(err, { admin: gate.role === 'admin' });
          const isLiveUnavailable =
            err !== null &&
            typeof err === 'object' &&
            'code' in err &&
            err.code === dk.LIVE_RELAYS_UNAVAILABLE;
          const errReason =
            err !== null && typeof err === 'object' && 'reason' in err ? err.reason : undefined;
          await dk.addEvent(store, gate.phoneNumber, {
            user: session.user,
            action: 'relay',
            summary: `${relayName} pulse (${pulseSeconds}s)${reasonText}`,
            result: 'failed',
            error: dk.scrubLinkTargets(failure.error),
          });
          return [
            failure.status,
            {
              error: failure.error,
              ...(isLiveUnavailable
                ? { code: dk.LIVE_RELAYS_UNAVAILABLE, reason: errReason ?? 'connection' }
                : failure.code
                  ? { code: failure.code }
                  : {}),
            },
          ];
        }
      },
    ),

    // Cancels an active auto-release timer without changing the physical relay state; the hold stays recorded.
    // While a board profile has taken live relays away, a timer can only run out or be replaced by a release.
    route('DELETE', `${G}/relays/:relay/timer`, 'gate-admin', async ({ session, gate, params }) => {
      const caps = capsOf(gate);
      if (baseCapsOf(gate).liveRelays && !caps.liveRelays) return dk.liveRelaysReply(gate, caps);
      const relay = dk.paramInt(params.relay, 'relay', { min: 0 });
      const refused = relayNumberRefusal(gate, relay);
      if (refused) return refused;
      if (!(await dk.cancelRelayTimers(store, gate.phoneNumber, relay)))
        return [404, { error: 'No timer set for this relay' }];
      const labels = await effectiveRelayLabels(gate);
      const summary = `Cancelled auto-release timer on ${labels[relay] || `Relay ${relay}`}`;
      logger('gate').info`Gate ${gate.phoneNumber}: ${summary} by ${session.user}`;
      await dk.addEvent(store, gate.phoneNumber, {
        user: session.user,
        action: 'relay',
        summary,
        result: 'done',
      });
      return [200, { timers: await dk.listRelayTimers(store, gate.phoneNumber) }];
    }),

    // "Remove record": deletes the server's record that a relay is held, for a hold no release or status read can
    // clear. Sends nothing to the gate and needs no relay capability; a timed record loses its auto-release with it.
    webOnly(
      route(
        'DELETE',
        `${G}/relays/:relay/hold-record`,
        'gate-admin',
        async ({ session, gate, params }) => {
          const relay = dk.paramInt(params.relay, 'relay', { min: 0 });
          const refused = relayNumberRefusal(gate, relay);
          if (refused) return refused;
          // Under the gate's lock no relay request can write this row between the read and the delete.
          const hold = await withAccount(gate, async () => {
            const row = (await dk.listRelayHolds(store, gate.phoneNumber)).find(
              (h) => h.relay === relay,
            );
            if (row) await dk.clearRelayHold(store, gate.phoneNumber, relay);
            return row;
          });
          if (!hold) return [404, { error: 'No hold is recorded for this relay' }];
          const labels = await effectiveRelayLabels(gate);
          const what = `the record that ${labels[relay] || `Relay ${relay}`} is held open (nothing was sent to the gate)${
            hold.releaseAt ? '; its auto-release timer was dropped' : ''
          }`;
          logger('gate').info`Gate ${gate.phoneNumber}: ${session.user} removed ${what}`;
          await dk.addEvent(store, gate.phoneNumber, {
            user: session.user,
            action: 'relay',
            summary: `Removed ${what}`,
            result: 'done',
          });
          await gateAlert(
            gate.phoneNumber,
            'Relay hold record removed',
            `${session.user} removed ${what}.`,
            'adminAudit',
          ).catch(logged('email', 'Admin audit alert not sent'));
          broadcastRelayChange(gate, 'relay_changed', {
            relays: [relay],
            cause: 'APP_INTERACTION',
          });
          return [200, { relayHolds: await dk.listRelayHolds(store, gate.phoneNumber) }];
        },
      ),
    ),
  ];
}
