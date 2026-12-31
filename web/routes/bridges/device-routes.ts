/**
 * @module web/routes/bridges/device-routes
 *
 * Bridge device CRUD, status, config, trial, logs, and restart routes.
 */
import * as dk from '../../../index.ts';
import type { Modules } from '../../modules.ts';
import { G, route, webOnly, type Route } from '../../routing.ts';
import {
  checkExpectedRevision,
  computeLoginRevision,
  parseExpectedRevision,
} from '../../jobs/helpers.ts';
import {
  parseBridgeName,
  parseLogsQuery,
  verifyBridgeClaim,
  type BridgeRouteHelpers,
} from './shared.ts';

export function bridgeDeviceRoutes(modules: Modules, helpers: BridgeRouteHelpers): Route[] {
  const { bridgeLinks, capsOf, loginInfo, store } = modules.context;
  const { bridges } = modules;
  const { runGateConnectionChange } = modules.jobs;
  const {
    ensureEnabled,
    errorCodeOf,
    gateBridgeId,
    ownedBridge,
    requireActiveOwnedBridge,
    gateBridgeInfos,
    identifyBridge,
    revokeBridge,
  } = helpers;

  const baudWarningFor = (
    gate: Parameters<typeof capsOf>[0],
    serialBaud: number | null,
  ): string | undefined => {
    if (serialBaud === null) return undefined;
    const caps = capsOf(gate);
    if (caps.serialBauds.length > 0 && !caps.serialBauds.includes(serialBaud)) {
      return `The bridge reports a line speed of ${serialBaud} baud, which this board does not use (${caps.serialBauds.join(', ')}). Set the bridge's line speed to the board's.`;
    }
    return undefined;
  };

  return [
    // AC-1: plain HTTP GET on WebSocket upgrade path
    route('GET', '/api/bridge/v1', 'public', () => [
      426,
      { error: 'This address accepts bridge devices over a WebSocket only.' },
    ]),

    // AC-2: list the bridges this gate owns (the active one is flagged)
    webOnly(
      route('GET', `${G}/bridges`, 'gate-admin', async ({ gate }) => {
        ensureEnabled();
        const bridgesList = await gateBridgeInfos(gate.phoneNumber);
        const active = bridgesList.find((b) => b.active);
        const serialBaudWarning = active ? baudWarningFor(gate, active.serialBaud) : undefined;
        return [200, { bridges: bridgesList, ...(serialBaudWarning && { serialBaudWarning }) }];
      }),
    ),

    // AC-3b: check whether a pending bridge is connected and ready to claim
    webOnly(
      route('GET', `${G}/bridges/pending/:id`, 'gate-admin', async ({ gate, params }) => {
        ensureEnabled();
        const deviceId = params.id;
        if (!/^[0-9a-f]{16}$/.test(deviceId)) {
          throw dk.httpError(
            'Enter the 16-character lowercase hex bridge ID (digits 0-9 and letters a-f).',
            400,
          );
        }
        const existing = await dk.getBridgeDevice(store, deviceId);
        if (existing) {
          // DM-04/A-13: never leak whether another gate owns this bridge ID.
          if (existing.gate_phone !== dk.phoneDigits(gate.phoneNumber)) {
            return [200, { deviceId, ready: false }];
          }
          return [200, { deviceId, ready: false, alreadyRegistered: true }];
        }
        const info = bridges.getPendingInfo(deviceId);
        if (!info.ready) {
          return [200, { deviceId, ready: false }];
        }
        return [
          200,
          {
            deviceId,
            ready: true,
            boardVariant: info.boardVariant,
            firmware: info.firmware,
          },
        ];
      }),
    ),

    // AC-3: claim a pending bridge for this gate (claimCode, or boot_button); `assign` also makes it the gate's connection
    webOnly(
      route('POST', `${G}/bridges`, 'gate-admin', async ({ session, gate, body }) => {
        ensureEnabled();
        const assign = body.assign === true;
        const expectedRevision = parseExpectedRevision(body.expectedRevision);
        if (expectedRevision !== undefined && !assign) {
          return [400, { error: 'expectedRevision is allowed only with assign: true' }];
        }
        if (assign && expectedRevision !== undefined) {
          const current = await dk.getGate(store, gate.phoneNumber);
          if (!current) return [404, { error: 'Gate not found' }];
          checkExpectedRevision(expectedRevision, computeLoginRevision(store.key, current));
        }
        type RegisterBridgeResult =
          | { ok: false; reply: readonly [number, { error: string }] }
          | { ok: true; created: dk.BridgeDeviceRow; updatedGate: dk.GateRecord | undefined };
        const registerBridge = async (): Promise<RegisterBridgeResult> => {
          if (assign) {
            dk.checkConnTypeForFamily('serial_bridge', gate.systemFamily);
          }
          const verified = await verifyBridgeClaim(modules, session.user, {
            deviceId: body.deviceId,
            claimCode: body.claimCode,
            name: body.name,
          });
          if (Array.isArray(verified)) return { ok: false, reply: verified };
          const result = await dk.transaction(store, async (tx) => {
            if (assign) {
              // Global lock order: managed_gates FOR UPDATE before inserting/locking bridge_devices.
              await dk.one(tx, 'SELECT 1 FROM managed_gates WHERE phone = $1 FOR UPDATE', [
                dk.phoneDigits(gate.phoneNumber),
              ]);
              const lockedGate = await dk.getGate(tx, gate.phoneNumber);
              if (!lockedGate) throw dk.httpError('Gate not found', 404);
              checkExpectedRevision(expectedRevision, computeLoginRevision(store.key, lockedGate));
            }
            const created = await dk.registerBridgeDevice(tx, {
              ...verified,
              owner: session.user,
              gatePhone: gate.phoneNumber,
            });
            const updatedGate = assign
              ? await dk.updateGateLogin(
                  tx,
                  gate.phoneNumber,
                  {
                    connType: 'serial_bridge',
                    bridgeDevice: created.id,
                  },
                  { actor: session.user },
                )
              : undefined;
            return { created, updatedGate };
          });
          return { ok: true, ...result };
        };
        const outcome = assign
          ? await runGateConnectionChange<RegisterBridgeResult>(gate, async () => {
              const result = await registerBridge();
              if (!result.ok) return { committed: false, value: result };
              bridges.promotePendingToRegistered(result.created.id, 'assigned');
              return {
                committed: true,
                value: result,
                saved: result.updatedGate,
                clearJob: true,
                emitGate: true,
                emitStatus: true,
              };
            })
          : await registerBridge();
        if (!outcome.ok) return [...outcome.reply];
        const row = outcome.created;
        if (!assign) bridges.promotePendingToRegistered(row.id, 'assigned');
        await dk.addEvent(store, gate.phoneNumber, {
          user: session.user,
          action: 'bridge',
          summary: `Registered bridge device "${row.name}" (${dk.displayIdOf(row.id)})${assign ? ' and switched the gate to it' : ''}`,
        });
        const login = outcome.updatedGate ? await loginInfo(outcome.updatedGate) : undefined;
        return [
          201,
          {
            bridge: dk.toBridgeDeviceInfo(row, bridgeLinks.statusOf(row.id), assign),
            ...(login && { revision: login.revision, login }),
          },
        ];
      }),
    ),

    // AC-4: rename a bridge this gate owns
    webOnly(
      route('PUT', `${G}/bridges/:id`, 'gate-admin', async ({ session, gate, params, body }) => {
        ensureEnabled();
        const owned = await ownedBridge(gate.phoneNumber, params.id);
        if (!owned) return [404, { error: 'Bridge not found' }];
        const updated = await dk.renameBridgeDevice(store, owned.id, parseBridgeName(body.name));
        if (!updated) return [404, { error: 'Bridge not found' }];
        await dk.addEvent(store, gate.phoneNumber, {
          user: session.user,
          action: 'bridge',
          summary: `Renamed bridge device to "${updated.name}"`,
        });
        return [
          200,
          {
            bridge: dk.toBridgeDeviceInfo(
              updated,
              bridgeLinks.statusOf(updated.id),
              updated.id === (await gateBridgeId(gate.phoneNumber)),
            ),
          },
        ];
      }),
    ),

    // AC-5: forget a bridge this gate owns (refused while it is the gate's active, non-revoked bridge)
    webOnly(
      route('DELETE', `${G}/bridges/:id`, 'gate-admin', async ({ session, gate, params }) => {
        ensureEnabled();
        const owned = await ownedBridge(gate.phoneNumber, params.id);
        if (!owned) return [404, { error: 'Bridge not found' }];
        if (!(await dk.forgetBridgeDevice(store, owned.id, gate.phoneNumber)))
          return [404, { error: 'Bridge not found' }];
        bridges.clearConfigTrial(owned.id);
        bridges.disconnectLive(owned.id, dk.BRIDGE_CLOSE_CODES.NORMAL, 'forgotten');
        await dk.addEvent(store, gate.phoneNumber, {
          user: session.user,
          action: 'bridge',
          summary: `Forgot bridge device "${owned.name}" (${dk.displayIdOf(owned.id)})`,
        });
        return [200, { bridges: await gateBridgeInfos(gate.phoneNumber) }];
      }),
    ),

    // AC-6: identify a bridge this gate owns
    webOnly(
      route('POST', `${G}/bridges/:id/identify`, 'gate-admin', async ({ gate, params, body }) => {
        ensureEnabled();
        const owned = await ownedBridge(gate.phoneNumber, params.id);
        if (!owned) return [404, { error: 'Bridge not found' }];
        return identifyBridge(owned.id, body);
      }),
    ),

    // AC-10: revoke a bridge this gate owns
    webOnly(
      route(
        'POST',
        `${G}/bridges/:id/revoke`,
        'gate-admin',
        async ({ session, gate, params, body }) => {
          ensureEnabled();
          const owned = await ownedBridge(gate.phoneNumber, params.id);
          if (!owned) return [404, { error: 'Bridge not found' }];
          return revokeBridge(session, gate, owned.id, body);
        },
      ),
    ),

    // AC-19: live status & diagnostics (RC-6, RC-26)
    webOnly(
      route('GET', `${G}/bridges/:id/status`, 'gate-admin', async ({ session, gate, params }) => {
        const owned = await requireActiveOwnedBridge(gate.phoneNumber, params.id);
        await bridges.consumeAdminRead(session.user);
        const status = await bridgeLinks.adminCall(owned.id, 'status_get', {});
        return [200, status];
      }),
    ),

    // AC-20: network & server configuration (RC-5, INV-24)
    webOnly(
      route('GET', `${G}/bridges/:id/config`, 'gate-admin', async ({ session, gate, params }) => {
        const owned = await requireActiveOwnedBridge(gate.phoneNumber, params.id);
        await bridges.consumeAdminRead(session.user);
        const raw = await bridgeLinks.adminCall(owned.id, 'config_get', {});
        const live = bridgeLinks.statusOf(owned.id);
        const hasWifi = Boolean(live?.features.includes('wifi'));
        const out: Record<string, unknown> = {
          hostname: raw.hostname,
          netMode: raw.ethUseStatic ? 'static' : 'dhcp',
          ip: raw.ethIp,
          mask: raw.ethNetmask,
          gw: raw.ethGateway,
          dns: raw.ethDns,
          serverHost: raw.serverHost,
          configured: raw.configured,
        };
        if (hasWifi) {
          if (raw.wifiSsid !== undefined) out.wifiSsid = raw.wifiSsid;
          if (raw.wifiPassSet !== undefined) out.wifiPassSet = raw.wifiPassSet;
        }
        for (const extKey of [
          'mdnsEnabled',
          'mdnsHostname',
          'dnsPrimary',
          'dnsBackup',
          'ethPhyMode',
          'watchdogEnabled',
          'watchdogTimeoutS',
          'ntpEnabled',
          'ntpServer',
          'timezone',
          'syslogEnabled',
          'syslogHost',
          'syslogPort',
        ] as const) {
          if (raw[extKey] !== undefined) out[extKey] = raw[extKey];
        }
        return [200, out];
      }),
    ),

    // AC-21: update network/server configuration with 300 s auto-revert trial (RC-7, SB-20..SB-23)
    webOnly(
      route(
        'PUT',
        `${G}/bridges/:id/config`,
        'gate-admin',
        async ({ session, gate, params, body }) => {
          const owned = await requireActiveOwnedBridge(gate.phoneNumber, params.id);
          await bridges.consumeAdminWrite(session.user, owned.id);
          const validated = dk.checkConfigSet(body);
          const fieldList = Object.keys(validated).join(', ');

          const result = await modules.jobs.withBridgeLock(owned.id, async () => {
            try {
              return await bridgeLinks.adminCall(owned.id, 'config_set', { ...validated });
            } catch (err) {
              await dk.addEvent(store, gate.phoneNumber, {
                user: session.user,
                action: 'bridge',
                summary: `Changed the bridge's settings (${fieldList}) (failed: ${errorCodeOf(err)})`,
              });
              throw err;
            }
          });

          const isTrial = result.restarting && result.trial === true;
          if (isTrial) {
            const trial = bridges.startConfigTrial(owned.id, {
              user: session.user,
              gatePhone: gate.phoneNumber,
              fields: Object.keys(validated),
            });
            await dk.addEvent(store, gate.phoneNumber, {
              user: session.user,
              action: 'bridge',
              summary: `Changed the bridge's settings (${fieldList}); the bridge restarts and keeps them only if it completes welcome within 5 minutes`,
            });
            return [200, { ok: true, trialId: trial.trialId, trialSeconds: 300, restarting: true }];
          }

          if (result.restarting) {
            await dk.addEvent(store, gate.phoneNumber, {
              user: session.user,
              action: 'bridge',
              summary: `Changed the bridge's settings (${fieldList}); the bridge is restarting`,
            });
            return [200, { ok: true, trialId: null, trialSeconds: 0, restarting: true }];
          }

          await dk.addEvent(store, gate.phoneNumber, {
            user: session.user,
            action: 'bridge',
            summary: `Changed the bridge's settings (${fieldList})`,
          });
          return [200, { ok: true, trialId: null, trialSeconds: 0, restarting: false }];
        },
      ),
    ),

    // SB-21: poll 300 s auto-revert trial status
    webOnly(
      route(
        'GET',
        `${G}/bridges/:id/config/trial`,
        'gate-admin',
        async ({ session, gate, params }) => {
          const owned = await requireActiveOwnedBridge(gate.phoneNumber, params.id);
          await bridges.consumeAdminRead(session.user);
          return [200, bridges.getConfigTrial(owned.id)];
        },
      ),
    ),

    // AC-29: buffered diagnostic log lines (RC-12)
    webOnly(
      route(
        'GET',
        `${G}/bridges/:id/logs`,
        'gate-admin',
        async ({ session, gate, params, req }) => {
          const owned = await requireActiveOwnedBridge(gate.phoneNumber, params.id);
          await bridges.consumeAdminRead(session.user);
          const { since, max } = parseLogsQuery(req.query);
          const res = await bridgeLinks.adminCall(owned.id, 'logs_get', { since, max });
          const lines = res.text
            ? res.text.split(/\r?\n/).filter((l, i, arr) => i < arr.length - 1 || l.length > 0)
            : [];
          return [200, { lines, next: res.next, lost: res.lost }];
        },
      ),
    ),

    // AC-28: restart bridge (RC-11, SB-20, SB-22, SB-23)
    webOnly(
      route('POST', `${G}/bridges/:id/restart`, 'gate-admin', async ({ session, gate, params }) => {
        const owned = await requireActiveOwnedBridge(gate.phoneNumber, params.id);
        await bridges.consumeAdminWrite(session.user, owned.id);
        await modules.jobs.withBridgeLock(owned.id, async () => {
          try {
            return await bridgeLinks.adminCall(owned.id, 'restart', {});
          } catch (err) {
            await dk.addEvent(store, gate.phoneNumber, {
              user: session.user,
              action: 'bridge',
              summary: `Restarted the bridge (failed: ${errorCodeOf(err)})`,
            });
            throw err;
          }
        });
        await dk.addEvent(store, gate.phoneNumber, {
          user: session.user,
          action: 'bridge',
          summary: 'Restarted the bridge',
        });
        return [200, { ok: true, restarting: true }];
      }),
    ),
  ];
}
