/**
 * @module web/routes/bridges/console-auth-routes
 *
 * Bridge console sign-in inspection and approval routes.
 */
import * as dk from '../../../index.ts';
import type { Modules } from '../../modules.ts';
import { route, webOnly, type Route } from '../../routing.ts';
import { parseBridgeName, requireAnyGateAdmin, type BridgeRouteHelpers } from './shared.ts';

export function bridgeConsoleAuthRoutes(modules: Modules, helpers: BridgeRouteHelpers): Route[] {
  const { bridgeLinks, store } = modules.context;
  const { bridges } = modules;
  const { ensureEnabled, gateBridgeId } = helpers;

  return [
    // AC-33: inspect console sign-in code (DB-8 or pending bridge)
    webOnly(
      route('GET', '/api/bridge/console-auth/:code', 'user', async ({ session, params }) => {
        ensureEnabled();
        if ((await requireAnyGateAdmin(store, session.user)).length === 0) {
          return [
            403,
            { error: 'Gate admin access is required to inspect bridge console sign-in.' },
          ];
        }
        const pendingChallenge = await bridges.getPendingConsoleAuth(params.code);
        if (pendingChallenge) {
          return [
            200,
            {
              code: pendingChallenge.code,
              deviceId: pendingChallenge.deviceId,
              deviceName: null,
              boardVariant: pendingChallenge.pending?.boardVariant ?? null,
              linked: false,
              gatePhone: null,
              status: pendingChallenge.status,
              expiresAt: pendingChallenge.expiresAt,
            },
          ];
        }
        const record = await dk.getConsoleAuth(store, params.code);
        if (!record) return [404, { error: 'Console sign-in code not found.' }];
        const device = await dk.getBridgeDevice(store, record.deviceId);
        if (!device) return [404, { error: 'Bridge not found.' }];
        if ((await dk.accessOf(store, device.gate_phone, session.user)) !== 'admin') {
          return [
            403,
            { error: 'Gate admin access is required to inspect this bridge console sign-in.' },
          ];
        }
        const live = bridgeLinks.statusOf(record.deviceId);
        return [
          200,
          {
            code: record.code,
            deviceId: record.deviceId,
            deviceName: device.name,
            boardVariant: live?.boardVariant ?? device.board_variant ?? null,
            linked: true,
            gatePhone: device.gate_phone,
            status: record.status,
            expiresAt: record.expiresAt,
          },
        ];
      }),
    ),

    // AC-33: approve or deny console sign-in code (with one-step unlinked claim, SB-30, SB-33)
    webOnly(
      route(
        'POST',
        '/api/bridge/console-auth/:code/approve',
        'user',
        async ({ session, params, body }) => {
          ensureEnabled();
          const adminGates = await requireAnyGateAdmin(store, session.user);
          if (adminGates.length === 0) {
            return [
              403,
              { error: 'Gate admin access is required to approve bridge console sign-in.' },
            ];
          }
          if (typeof body.approve !== 'boolean') {
            return [400, { error: 'Specify approve: true or approve: false.' }];
          }

          const pendingChallenge = await bridges.getPendingConsoleAuth(params.code);
          if (pendingChallenge) {
            if (pendingChallenge.status === 'expired') {
              return [410, { error: 'Console sign-in code has expired.' }];
            }
            if (pendingChallenge.status !== 'pending') {
              return [
                409,
                { error: `Console sign-in code is already ${pendingChallenge.status}.` },
              ];
            }
            if (!body.approve) {
              await dk.denyConsoleAuth(store, pendingChallenge.code, session.user);
              await bridges.resolveConsoleAuthChallenge(pendingChallenge.code, {
                status: 'denied',
                deviceId: pendingChallenge.deviceId,
                requestId: pendingChallenge.requestId,
              });
              return [200, { status: 'denied', claimed: false, gatesSent: 0 }];
            }
            const selectedPhone = body.gatePhone
              ? dk.phoneDigits(dk.bodyText(body.gatePhone, 'gatePhone'))
              : (adminGates[0]?.phoneNumber ?? '');
            if (!adminGates.some((g) => g.phoneNumber === selectedPhone)) {
              return [403, { error: 'You must be an admin of the selected gate.' }];
            }
            const hasStrong = modules.auth.hasStrongStepUp(session);
            const selectedPrefs = await modules.context.prefsOf(selectedPhone);
            if (selectedPrefs.requireStrongAdmin === true && !hasStrong) {
              return await modules.auth.stepUpRefusal(session, '', { requireStrong: true });
            }

            const snap = pendingChallenge.pending;
            if (!snap) {
              return [410, { error: 'Bridge disconnected before approval completed.' }];
            }

            const bridgeName =
              typeof body.name === 'string' && body.name.trim()
                ? parseBridgeName(body.name)
                : `Bridge ${dk.displayIdOf(snap.deviceId)}`;

            const row = await dk.transaction(store, async (tx) => {
              await dk.approveConsoleAuth(tx, pendingChallenge.code, session.user);
              return dk.registerBridgeDevice(tx, {
                id: snap.deviceId,
                spkiBase64: snap.spkiBase64,
                name: bridgeName,
                owner: session.user,
                gatePhone: selectedPhone,
                boardVariant: snap.boardVariant,
                keySource: snap.keySource,
                firmware: snap.firmware,
              });
            });
            bridges.promotePendingToRegistered(row.id, 'unassigned');

            const bgUser = await dk.ensureBreakGlassUser(store, row.id);
            await bridges.pushLocalUserSet(row.id, bgUser);

            const gates = await Promise.all(
              adminGates.map(async (g) => ({
                phone: g.phoneNumber,
                name: (await modules.context.siteNameOf(g.phoneNumber)) || g.phoneNumber,
                assigned: false,
              })),
            );
            await bridges.resolveConsoleAuthChallenge(pendingChallenge.code, {
              status: 'approved',
              user: session.user,
              gates,
              deviceId: pendingChallenge.deviceId,
              requestId: pendingChallenge.requestId,
              strongAuth: hasStrong,
            });

            await dk.writeBridgeAudit(store, {
              deviceId: row.id,
              gatePhone: selectedPhone,
              actor: session.user,
              action: 'console_auth_approved',
              detail: { claimed: true, code: pendingChallenge.code },
            });
            await dk.addEvent(store, selectedPhone, {
              user: session.user,
              action: 'bridge',
              summary: `Claimed bridge device "${row.name}" (${dk.displayIdOf(row.id)}) via console sign-in`,
            });

            return [200, { status: 'approved', claimed: true, gatesSent: gates.length }];
          }

          const existing = await dk.getConsoleAuth(store, params.code);
          const hasStrong = modules.auth.hasStrongStepUp(session);
          if (existing) {
            const existingDevice = await dk.getBridgeDevice(store, existing.deviceId);
            if (!existingDevice) return [404, { error: 'Bridge not found.' }];
            if ((await dk.accessOf(store, existingDevice.gate_phone, session.user)) !== 'admin') {
              return [
                403,
                { error: 'Gate admin access is required to approve this bridge console sign-in.' },
              ];
            }
            if (body.approve) {
              const ownerPrefs = await modules.context.prefsOf(existingDevice.gate_phone);
              if (ownerPrefs.requireStrongAdmin === true && !hasStrong) {
                return await modules.auth.stepUpRefusal(session, '', { requireStrong: true });
              }
            }
          }

          const record = body.approve
            ? await dk.approveConsoleAuth(store, params.code, session.user)
            : await dk.denyConsoleAuth(store, params.code, session.user);

          if (record.status === 'denied') {
            await bridges.resolveConsoleAuthChallenge(record.code, {
              status: 'denied',
              deviceId: record.deviceId,
              requestId: record.requestId,
            });
            return [200, { status: 'denied', claimed: false, gatesSent: 0 }];
          }

          const device = await dk.getBridgeDevice(store, record.deviceId);
          const gates = await Promise.all(
            adminGates.map(async (g) => {
              const activeId = await gateBridgeId(g.phoneNumber);
              return {
                phone: g.phoneNumber,
                name: (await modules.context.siteNameOf(g.phoneNumber)) || g.phoneNumber,
                assigned: Boolean(device && activeId === device.id),
              };
            }),
          );

          await bridges.resolveConsoleAuthChallenge(record.code, {
            status: 'approved',
            user: session.user,
            gates,
            deviceId: record.deviceId,
            requestId: record.requestId,
            strongAuth: hasStrong,
          });

          await dk.writeBridgeAudit(store, {
            deviceId: record.deviceId,
            gatePhone: device?.gate_phone ?? null,
            actor: session.user,
            action: 'console_auth_approved',
            detail: { claimed: false, code: record.code },
          });

          return [200, { status: 'approved', claimed: false, gatesSent: gates.length }];
        },
      ),
    ),
  ];
}
