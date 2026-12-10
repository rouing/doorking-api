/**
 * @module web/routes/relays
 *
 * Live relays and timed "Safe Hold-Open" auto-release timers.
 */
import * as dk from '../../index.ts';
import type { Modules } from '../modules.ts';
import { G, type Route, route } from '../routing.ts';
import type { Reply } from '../context.ts';
import { logger } from '../../src/logging.ts';

/**
 * Relays routes (`GET/PUT /relays`, `DELETE /relays/:relay/timer`).
 *
 * @param modules - Composed server modules (`context`, `auth`, `mail`, `editing`, `snapshots`, `jobs`).
 * @returns Registered route definitions for this area.
 */
export function relaysRoutes(modules: Modules): Route[] {
  const { capsOf, effectiveRelayLabels, prefsOf, store, transportFor } = modules.context;
  const { broadcastRelayChange, withAccount } = modules.jobs;
  const { emitWebhook } = modules.webhooks;
  return [
    // Live relays (409 for IM Server Modem, which has none): GET reads the current state (GetRelays) plus active
    // auto-release timers. PUT { '0'|'1'|'2': boolean, holdMinutes?: 1-1440, releaseAt?: ISO } sets relays
    // Active/Inactive (SetRelays). Active holds the gate open; with holdMinutes/releaseAt, the server automatically
    // releases when time expires.
    route('GET', `${G}/relays`, 'gate', ({ gate }) => {
      if (!capsOf(gate).liveRelays) return [409, { error: dk.liveRelaysUnsupportedMessage(gate.connType, gate.systemFamily) }];
      return withAccount(gate, async (): Promise<Reply> => {
        try {
          const [relays, timers, labels] = await Promise.all([
            transportFor(gate).checkRelays(),
            dk.listRelayTimers(store, gate.phoneNumber),
            effectiveRelayLabels(gate),
          ]);
          return [200, {
            checkedAt: new Date(),
            relays: relays.map((relay) => ({ ...relay, name: labels[String(relay.relay)] || '' })),
            timers,
          }];
        } catch (err) {
          const { status, error } = dk.gateCallFailure(err, { admin: gate.role === 'admin' });
          return [status, { error }];
        }
      });
    }),

    // Recorded in the history; not revertible (it changed the gate, not the working copy).
    route('PUT', `${G}/relays`, 'gate-admin', async ({ session, gate, body }) => {
      if (!capsOf(gate).liveRelays) return [409, { error: dk.liveRelaysUnsupportedMessage(gate.connType, gate.systemFamily) }];
      const desired: Record<string, boolean> = {};
      const adapter = dk.getFamilyAdapter(gate.systemFamily);
      const [prefs, base] = await Promise.all([prefsOf(gate.phoneNumber), dk.readBaseFiles(store, gate.phoneNumber)]);
      const cmd = adapter.relays.commandRelays(prefs);
      const allowed = adapter.relays.openableRelays(base, prefs);
      const maxAllowed = allowed.length ? allowed[allowed.length - 1] : 0;
      for (const key of Object.keys(body)) {
        if (typeof body[key] !== 'boolean') continue;
        if (!allowed.includes(Number(key)) || !/^\d{1,2}$/.test(key)) {
          return [400, { error: gate.systemFamily === 'series1812'
            ? `Relay ${key} is not available on this 1812 gate (openable relays: 0-${maxAllowed})`
            : cmd.includes(Number(key))
              ? `Relay ${key} is a Tracker command relay; use relays ${Number(key) === 1 ? '11-18' : '3-10'} instead`
              : `Relay ${key} is not available (relays 3-18 need their Tracker box on the Relays page)` }];
        }
        desired[key] = body[key];
      }
      if (!Object.keys(desired).length) return [400, { error: 'No relay states given' }];
      if (session.mcpGrant) {
        const granted = new Set(session.mcpGrant.relays[gate.phoneNumber] || []);
        const unauthorized = Object.keys(desired).map(Number).filter((r) => !granted.has(r));
        if (unauthorized.length) {
          return [403, { error: `This AI client was not authorized to control relay ${unauthorized.join(', ')}.` }];
        }
      }
      const releaseAt = dk.parseHoldDuration({ holdMinutes: body.holdMinutes, releaseAt: body.releaseAt });
      const labels = await effectiveRelayLabels(gate, { prefs });
      const untilText = releaseAt ? ` (auto-release ${releaseAt.toLocaleTimeString('en-US')})` : '';
      const summary = Object.entries(desired)
        .map(([key, on]) => `${labels[key] || `Relay ${key}`} ${on ? `held open${untilText}` : 'released'}`).join(', ');
      const record = async (result: string, error?: string) => {
        logger('gate')[error ? 'error' : 'info']`Gate ${gate.phoneNumber}: ${summary} by ${session.user}: ${result}${error ? ` (${error})` : ''}`;
        await dk.addEvent(store, gate.phoneNumber, { user: session.user, action: 'relay', summary, result, ...(error && { error }) });
      };
      const reply = await withAccount(gate, async (): Promise<Reply> => {
        // Persist hold-open auto-release timers BEFORE calling controlRelays so a cellular timeout after
        // SetRelays cannot leave the physical gate stuck open without a safety timer.
        if (releaseAt) {
          for (const [key, on] of Object.entries(desired)) {
            if (on) await dk.setRelayTimer(store, gate.phoneNumber, Number(key), releaseAt, session.user);
          }
        }
        let out;
        try {
          out = await transportFor(gate).controlRelays(desired);
        } catch (err) {
          const { status, error } = dk.gateCallFailure(err, { admin: gate.role === 'admin' });
          await record('failed', dk.scrubLinkTargets(error));
          return [status, { error }];
        }
        for (const [key, on] of Object.entries(desired)) {
          const relayNum = Number(key);
          if (!on || !releaseAt) await dk.clearRelayTimer(store, gate.phoneNumber, relayNum);
        }
        await record('done');
        emitWebhook(gate.phoneNumber, 'relay.changed', { actor: session.user, desired, releaseAt: releaseAt?.toISOString() || null });
        return [200, { checkedAt: new Date(), ...out, timers: await dk.listRelayTimers(store, gate.phoneNumber) }];
      });
      if (reply[0] === 200) broadcastRelayChange(gate, 'relay_changed');
      return reply;
    }),

    // Cancels an active auto-release timer without changing the physical relay state.
    route('DELETE', `${G}/relays/:relay/timer`, 'gate-admin', async ({ session, gate, params }) => {
      const relay = Number(params.relay);
      const maxRelay = dk.maxRelaysForFamily(gate.systemFamily) - 1;
      if (!Number.isInteger(relay) || relay < 0 || relay > maxRelay) {
        return [400, { error: `Relay must be 0-${maxRelay}` }];
      }
      const removed = await dk.clearRelayTimer(store, gate.phoneNumber, relay);
      if (!removed) return [404, { error: 'No timer set for this relay' }];
      const labels = await effectiveRelayLabels(gate);
      const summary = `Cancelled auto-release timer on ${labels[relay] || `Relay ${relay}`}`;
      logger('gate').info`Gate ${gate.phoneNumber}: ${summary} by ${session.user}`;
      await dk.addEvent(store, gate.phoneNumber, { user: session.user, action: 'relay', summary, result: 'done' });
      return [200, { timers: await dk.listRelayTimers(store, gate.phoneNumber) }];
    }),
  ];
}
