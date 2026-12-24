/**
 * @module web/routes/bridges/admin-routes
 *
 * Bridge radio/AT, E220, BLE, RTC, log level, coredump, break-glass local auth, and audit routes.
 */
import * as dk from '../../../index.ts';
import type { Modules } from '../../modules.ts';
import { G, route, webOnly, type Route } from '../../routing.ts';
import { summarizeAtCommands, type BridgeRouteHelpers } from './shared.ts';

const UNCONFIRMED_E220_ERRORS: Record<string, true> = {
  BRIDGE_RADIO_NO_REPLY: true,
  BRIDGE_ADMIN_TIMEOUT: true,
  BRIDGE_ADMIN_LOST: true,
};

export function bridgeAdminRoutes(modules: Modules, helpers: BridgeRouteHelpers): Route[] {
  const { bridgeLinks, store } = modules.context;
  const { bridges } = modules;
  const { requireActiveOwnedBridge, requireRadioAtFeature, errorCodeOf } = helpers;

  return [
    // AC-23 / AC-24: LoRa USB stick state & DB-4 cached settings
    webOnly(
      route('GET', `${G}/bridges/:id/radio`, 'gate-admin', async ({ session, gate, params }) => {
        const owned = await requireActiveOwnedBridge(gate.phoneNumber, params.id);
        await bridges.consumeAdminRead(session.user);
        const live = requireRadioAtFeature(owned.id);
        return [
          200,
          {
            readSupported: dk.RADIO_READ_SUPPORTED,
            radio: live.radio ?? null,
            cached: owned.radio_settings ?? null,
            cachedAt: owned.radio_settings_at ?? null,
            cachedSource: owned.radio_settings_source ?? null,
            live: null,
          },
        ];
      }),
    ),

    // AC-25: update LoRa radio parameters (RC-9, DB-4, SB-20, SB-22, SB-23)
    webOnly(
      route(
        'PUT',
        `${G}/bridges/:id/radio`,
        'gate-admin',
        async ({ session, gate, params, body }) => {
          const owned = await requireActiveOwnedBridge(gate.phoneNumber, params.id);
          await bridges.consumeAdminWrite(session.user, owned.id);
          requireRadioAtFeature(owned.id);
          const checked = dk.checkRadioSettings(body, owned.radio_settings);
          const changeDesc = checked.changed
            .map((c) => `${c.label} ${c.oldVal ?? '?'}→${c.newVal}`)
            .join(', ');

          const result = await modules.jobs.withBridgeLock(owned.id, async () => {
            try {
              return await bridgeLinks.adminCall(owned.id, 'radio_at', {
                commands: checked.commands,
              });
            } catch (err) {
              if ((err as { radio?: unknown } | null)?.radio === 'unknown') {
                await dk.clearRadioSettings(store, owned.id);
              }
              await dk.addEvent(store, gate.phoneNumber, {
                user: session.user,
                action: 'bridge',
                summary: `Changed the bridge radio's settings: ${changeDesc} (failed: ${errorCodeOf(err)})`,
              });
              throw err;
            }
          });

          if (result.radio === 'unknown') {
            await dk.clearRadioSettings(store, owned.id);
          } else if (
            result.radio === 'ok' &&
            result.exitConfirmed &&
            result.results.every((r) => r.ok)
          ) {
            const merged: dk.RadioSettingsValues = {
              ...(owned.radio_settings ?? {}),
              ...checked.values,
            };
            await dk.saveRadioSettings(store, owned.id, merged, 'set');
          }

          await dk.addEvent(store, gate.phoneNumber, {
            user: session.user,
            action: 'bridge',
            summary: `Changed the bridge radio's settings: ${changeDesc}`,
          });
          return [
            200,
            {
              ok: true,
              radio: result.radio,
              exitConfirmed: result.exitConfirmed,
              results: result.results,
            },
          ];
        },
      ),
    ),

    // AC-26: run allow-listed RC-9 AT commands (SB-20, SB-22, SB-23)
    webOnly(
      route(
        'POST',
        `${G}/bridges/:id/radio/at`,
        'gate-admin',
        async ({ session, gate, params, body }) => {
          const owned = await requireActiveOwnedBridge(gate.phoneNumber, params.id);
          await bridges.consumeAdminWrite(session.user, owned.id);
          requireRadioAtFeature(owned.id);
          const commands = dk.checkAtCommands(body.commands);
          if (commands.some((c) => c.includes('=')) && body.farUnitAcknowledged !== true) {
            throw dk.bridgeAdminFailure('invalid_arg', {
              field: 'farUnitAcknowledged',
              message:
                'Confirm that the radio at the gate will be changed to match; this bridge cannot change it.',
            });
          }
          const cmdDesc = summarizeAtCommands(commands);

          const result = await modules.jobs.withBridgeLock(owned.id, async () => {
            try {
              return await bridgeLinks.adminCall(owned.id, 'radio_at', { commands });
            } catch (err) {
              if ((err as { radio?: unknown } | null)?.radio === 'unknown') {
                await dk.clearRadioSettings(store, owned.id);
              }
              await dk.addEvent(store, gate.phoneNumber, {
                user: session.user,
                action: 'bridge',
                summary: `Sent radio commands: ${cmdDesc} (failed: ${errorCodeOf(err)})`,
              });
              throw err;
            }
          });

          if (
            result.radio === 'unknown' ||
            (commands.some((c) => c.includes('=')) &&
              result.results.some((r, i) => commands[i]?.includes('=') && r.ok))
          ) {
            await dk.clearRadioSettings(store, owned.id);
          }

          await dk.addEvent(store, gate.phoneNumber, {
            user: session.user,
            action: 'bridge',
            summary: `Sent radio commands: ${cmdDesc}`,
          });
          return [
            200,
            {
              ok: true,
              radio: result.radio,
              exitConfirmed: result.exitConfirmed,
              results: result.results,
            },
          ];
        },
      ),
    ),

    // AC-27: recover LoRa USB stick from AT command mode (RC-10, SB-20, SB-22, SB-23)
    webOnly(
      route(
        'POST',
        `${G}/bridges/:id/radio/recover`,
        'gate-admin',
        async ({ session, gate, params }) => {
          const owned = await requireActiveOwnedBridge(gate.phoneNumber, params.id);
          await bridges.consumeAdminWrite(session.user, owned.id);
          requireRadioAtFeature(owned.id);

          const result = await modules.jobs.withBridgeLock(owned.id, async () => {
            try {
              return await bridgeLinks.adminCall(owned.id, 'radio_recover', {});
            } catch (err) {
              if ((err as { radio?: unknown } | null)?.radio === 'unknown') {
                await dk.clearRadioSettings(store, owned.id);
              }
              await dk.addEvent(store, gate.phoneNumber, {
                user: session.user,
                action: 'bridge',
                summary: `Recovered the bridge's radio (failed: ${errorCodeOf(err)})`,
              });
              throw err;
            }
          });

          if (result.radio === 'unknown') {
            await dk.clearRadioSettings(store, owned.id);
          }

          await dk.addEvent(store, gate.phoneNumber, {
            user: session.user,
            action: 'bridge',
            summary: `Recovered the bridge's radio (${result.radio})`,
          });
          return [
            200,
            {
              ok: true,
              radio: result.radio,
              exitConfirmed: result.exitConfirmed,
              results: [],
            },
          ];
        },
      ),
    ),

    // E220 LoRa radio module configuration read (e220_read)
    webOnly(
      route(
        'GET',
        `${G}/bridges/:id/admin/e220`,
        'gate-admin',
        async ({ session, gate, params }) => {
          const owned = await requireActiveOwnedBridge(gate.phoneNumber, params.id);
          await bridges.consumeAdminRead(session.user);
          const e220 = await modules.jobs.withBridgeLock(owned.id, () =>
            bridgeLinks.adminCall(owned.id, 'e220_read', {}),
          );
          return [200, { e220 }];
        },
      ),
    ),

    // E220 LoRa radio module configuration write (e220_write)
    webOnly(
      route(
        'PUT',
        `${G}/bridges/:id/admin/e220`,
        'gate-admin',
        async ({ session, gate, params, body }) => {
          const owned = await requireActiveOwnedBridge(gate.phoneNumber, params.id);
          await bridges.consumeAdminWrite(session.user, owned.id);
          const parsedResult = dk.E220WriteParamsSchema.safeParse(body);
          if (!parsedResult.success) {
            const issue = parsedResult.error.issues[0];
            throw dk.bridgeAdminFailure('invalid_arg', {
              field: issue?.path.join('.') || undefined,
              message: issue?.message ?? 'Invalid E220 configuration.',
            });
          }
          const parsed = parsedResult.data;
          const e220Detail = {
            address: parsed.address,
            channel: parsed.channel,
            powerIdx: parsed.powerIdx,
            airRateIdx: parsed.airRateIdx,
            keyChanged: parsed.key !== undefined,
          };
          const e220 = await modules.jobs.withBridgeLock(owned.id, async () => {
            try {
              return await bridgeLinks.adminCall(owned.id, 'e220_write', parsed);
            } catch (err) {
              const code = errorCodeOf(err);
              if (UNCONFIRMED_E220_ERRORS[code]) {
                await dk.writeBridgeAudit(store, {
                  deviceId: owned.id,
                  gatePhone: gate.phoneNumber,
                  actor: session.user,
                  action: 'e220_write',
                  detail: { outcome: 'unconfirmed', error: code, ...e220Detail },
                });
              }
              await dk.addEvent(store, gate.phoneNumber, {
                user: session.user,
                action: 'bridge',
                summary: `Updated E220 LoRa radio config on bridge "${owned.name}" (failed: ${code})`,
              });
              throw err;
            }
          });
          await dk.writeBridgeAudit(store, {
            deviceId: owned.id,
            gatePhone: gate.phoneNumber,
            actor: session.user,
            action: 'e220_write',
            detail: e220Detail,
          });
          await dk.addEvent(store, gate.phoneNumber, {
            user: session.user,
            action: 'bridge',
            summary: `Updated E220 LoRa radio config on bridge "${owned.name}"`,
          });
          return [200, { e220 }];
        },
      ),
    ),

    // Enable or disable BLE advertising on the bridge (ble_set)
    webOnly(
      route(
        'POST',
        `${G}/bridges/:id/admin/ble`,
        'gate-admin',
        async ({ session, gate, params, body }) => {
          const owned = await requireActiveOwnedBridge(gate.phoneNumber, params.id);
          await bridges.consumeAdminWrite(session.user, owned.id);
          if (typeof body.enabled !== 'boolean') {
            throw dk.bridgeAdminFailure('invalid_arg', {
              field: 'enabled',
              message: 'enabled must be a boolean.',
            });
          }
          const enabled = body.enabled;
          const ble = await modules.jobs.withBridgeLock(owned.id, () =>
            bridgeLinks.adminCall(owned.id, 'ble_set', { enabled }),
          );
          await dk.writeBridgeAudit(store, {
            deviceId: owned.id,
            gatePhone: gate.phoneNumber,
            actor: session.user,
            action: 'ble_set',
            detail: { enabled: ble.enabled },
          });
          await dk.addEvent(store, gate.phoneNumber, {
            user: session.user,
            action: 'bridge',
            summary: `${ble.enabled ? 'Enabled' : 'Disabled'} BLE on bridge "${owned.name}"`,
          });
          return [200, { ble }];
        },
      ),
    ),

    // Read bridge RTC clock & SNTP sync state (rtc_get)
    webOnly(
      route(
        'GET',
        `${G}/bridges/:id/admin/rtc`,
        'gate-admin',
        async ({ session, gate, params }) => {
          const owned = await requireActiveOwnedBridge(gate.phoneNumber, params.id);
          await bridges.consumeAdminRead(session.user);
          const rtc = await modules.jobs.withBridgeLock(owned.id, () =>
            bridgeLinks.adminCall(owned.id, 'rtc_get', {}),
          );
          return [200, { rtc }];
        },
      ),
    ),

    // Set bridge RTC clock epoch (rtc_set)
    webOnly(
      route(
        'PUT',
        `${G}/bridges/:id/admin/rtc`,
        'gate-admin',
        async ({ session, gate, params, body }) => {
          const owned = await requireActiveOwnedBridge(gate.phoneNumber, params.id);
          await bridges.consumeAdminWrite(session.user, owned.id);
          if (typeof body.epoch !== 'number' || !Number.isInteger(body.epoch) || body.epoch < 0) {
            throw dk.bridgeAdminFailure('invalid_arg', {
              field: 'epoch',
              message: 'epoch must be a non-negative integer Unix timestamp.',
            });
          }
          const epoch = body.epoch;
          const rtc = await modules.jobs.withBridgeLock(owned.id, () =>
            bridgeLinks.adminCall(owned.id, 'rtc_set', { epoch }),
          );
          await dk.writeBridgeAudit(store, {
            deviceId: owned.id,
            gatePhone: gate.phoneNumber,
            actor: session.user,
            action: 'rtc_set',
            detail: { epoch: rtc.epoch, iso: rtc.iso },
          });
          await dk.addEvent(store, gate.phoneNumber, {
            user: session.user,
            action: 'bridge',
            summary: `Set RTC clock on bridge "${owned.name}" to ${rtc.iso}`,
          });
          return [200, { rtc }];
        },
      ),
    ),

    // Set bridge ESP-IDF log level for a tag (loglevel_set)
    webOnly(
      route(
        'POST',
        `${G}/bridges/:id/admin/loglevel`,
        'gate-admin',
        async ({ session, gate, params, body }) => {
          const owned = await requireActiveOwnedBridge(gate.phoneNumber, params.id);
          await bridges.consumeAdminWrite(session.user, owned.id);
          const tag = typeof body.tag === 'string' ? body.tag.trim() : '';
          if (!tag || tag.length > 64) {
            throw dk.bridgeAdminFailure('invalid_arg', {
              field: 'tag',
              message: 'tag must be a non-empty string (max 64 characters).',
            });
          }
          const levelParsed = dk.LogLevelEnum.safeParse(body.level);
          if (!levelParsed.success) {
            throw dk.bridgeAdminFailure('invalid_arg', {
              field: 'level',
              message: "level must be one of 'none', 'error', 'warn', 'info', 'debug', 'verbose'.",
            });
          }
          const loglevel = await modules.jobs.withBridgeLock(owned.id, () =>
            bridgeLinks.adminCall(owned.id, 'loglevel_set', { tag, level: levelParsed.data }),
          );
          await dk.writeBridgeAudit(store, {
            deviceId: owned.id,
            gatePhone: gate.phoneNumber,
            actor: session.user,
            action: 'loglevel_set',
            detail: { tag: loglevel.tag, level: loglevel.level },
          });
          await dk.addEvent(store, gate.phoneNumber, {
            user: session.user,
            action: 'bridge',
            summary: `Set log level for "${loglevel.tag}" to ${loglevel.level} on bridge "${owned.name}"`,
          });
          return [200, { loglevel }];
        },
      ),
    ),

    // Check coredump summary (?format=json) or download raw coredump .elf (coredump_get)
    webOnly(
      route(
        'GET',
        `${G}/bridges/:id/admin/coredump`,
        'gate-admin',
        async ({ session, gate, params, req, reply }) => {
          const owned = await requireActiveOwnedBridge(gate.phoneNumber, params.id);
          await bridges.consumeAdminRead(session.user);
          const q = (req.query && typeof req.query === 'object' ? req.query : {}) as Record<
            string,
            unknown
          >;
          if (q.format === 'json') {
            const res = await modules.jobs.withBridgeLock(owned.id, () =>
              bridgeLinks.adminCall(owned.id, 'coredump_get', { offset: 0, maxBytes: 1 }),
            );
            return [
              200,
              {
                coredump: {
                  present: res.present,
                  totalBytes: res.totalBytes,
                  summary: res.summary ?? null,
                },
              },
            ];
          }

          const MAX_COREDUMP_BYTES = 262_144;
          const MAX_COREDUMP_PAGES = 150;
          const PAGE_BYTES = 2048;

          const elf = await modules.jobs.withBridgeLock(owned.id, async () => {
            const chunks: Buffer[] = [];
            let offset = 0;
            let pages = 0;
            while (pages < MAX_COREDUMP_PAGES && offset < MAX_COREDUMP_BYTES) {
              const page = await bridgeLinks.adminCall(owned.id, 'coredump_get', {
                offset,
                maxBytes: PAGE_BYTES,
              });
              if (pages === 0 && !page.present) return null;
              const chunk = page.b64 ? Buffer.from(page.b64, 'base64') : Buffer.alloc(0);
              if (chunk.length > 0) {
                chunks.push(chunk);
                offset += chunk.length;
              }
              pages += 1;
              if (page.done || chunk.length === 0 || offset >= page.totalBytes) break;
            }
            return Buffer.concat(chunks);
          });

          if (!elf) {
            return [404, { error: 'No coredump present on this bridge.' }];
          }

          reply
            .code(200)
            .header('Content-Type', 'application/octet-stream')
            .header('Content-Length', String(elf.length))
            .header('Content-Disposition', `attachment; filename="coredump-${owned.id}.elf"`)
            .header('Cache-Control', 'no-store');
          return reply.send(elf);
        },
      ),
    ),

    // Erase coredump partition on the bridge (coredump_get { erase: true })
    webOnly(
      route(
        'DELETE',
        `${G}/bridges/:id/admin/coredump`,
        'gate-admin',
        async ({ session, gate, params }) => {
          const owned = await requireActiveOwnedBridge(gate.phoneNumber, params.id);
          await bridges.consumeAdminWrite(session.user, owned.id);
          await modules.jobs.withBridgeLock(owned.id, () =>
            bridgeLinks.adminCall(owned.id, 'coredump_get', { erase: true }),
          );
          await dk.writeBridgeAudit(store, {
            deviceId: owned.id,
            gatePhone: gate.phoneNumber,
            actor: session.user,
            action: 'coredump_erased',
            detail: {},
          });
          await dk.addEvent(store, gate.phoneNumber, {
            user: session.user,
            action: 'bridge',
            summary: `Erased coredump on bridge "${owned.name}"`,
          });
          return [200, { erased: true }];
        },
      ),
    ),

    // AC-31: generate one-time local auth grant (RC-22, SB-29)
    webOnly(
      route(
        'POST',
        `${G}/bridges/:id/local-auth-grant`,
        'gate-admin',
        async ({ session, gate, params, body }) => {
          const owned = await requireActiveOwnedBridge(gate.phoneNumber, params.id);
          await bridges.consumeAdminWrite(session.user, owned.id);
          const live = bridgeLinks.statusOf(owned.id);
          if (!live) throw dk.bridgeAdminFailure('offline');
          if (!live.features.includes('local_auth')) throw dk.bridgeAdminFailure('unsupported');

          const ttlRaw = body.ttlS !== undefined ? Number(body.ttlS) : 300;
          if (!Number.isFinite(ttlRaw) || ttlRaw < 30 || ttlRaw > 600) {
            throw dk.httpError('ttlS must be between 30 and 600 seconds.', 400);
          }
          const grant = dk.generateLocalAuthGrant(session.user, ttlRaw);

          await modules.jobs.withBridgeLock(owned.id, () =>
            bridgeLinks.adminCall(owned.id, 'local_auth_grant', {
              grantId: grant.grantId,
              username: grant.username,
              saltB64: grant.saltB64,
              verifierB64: grant.verifierB64,
              ttlS: grant.ttlS,
            }),
          );

          await dk.writeBridgeAudit(store, {
            deviceId: owned.id,
            gatePhone: gate.phoneNumber,
            actor: session.user,
            action: 'local_auth_grant_issued',
            detail: { grantId: grant.grantId, ttlS: grant.ttlS },
          });
          await dk.addEvent(store, gate.phoneNumber, {
            user: session.user,
            action: 'bridge',
            summary: `Issued one-time local sign-in grant for bridge "${owned.name}" (${grant.ttlS} s TTL)`,
          });

          return [
            200,
            {
              grantId: grant.grantId,
              username: grant.username,
              password: grant.password,
              ttlS: grant.ttlS,
              expiresAt: grant.expiresAt,
            },
          ];
        },
      ),
    ),

    // AC-32: reveal offline break-glass local user (DB-6, DB-7, SB-28)
    webOnly(
      route(
        'POST',
        `${G}/bridges/:id/local-user/reveal`,
        'gate-admin',
        async ({ session, gate, params }) => {
          const owned = await requireActiveOwnedBridge(gate.phoneNumber, params.id);
          await bridges.consumeAdminWrite(session.user, owned.id);
          if (bridgeLinks.isOnline(owned.id)) {
            return [
              409,
              {
                code: 'BRIDGE_ONLINE',
                error: 'The bridge is online. Use a one-time local sign-in grant instead.',
              },
            ];
          }
          const revealed = await dk.revealBreakGlassUser(
            store,
            owned.id,
            session.user,
            gate.phoneNumber,
          );
          await dk.addEvent(store, gate.phoneNumber, {
            user: session.user,
            action: 'bridge',
            summary: `Revealed offline break-glass local user for bridge "${owned.name}" (generation ${revealed.generation})`,
          });
          return [
            200,
            {
              username: revealed.username,
              password: revealed.password,
              generation: revealed.generation,
              revealedAt: revealed.revealedAt,
            },
          ];
        },
      ),
    ),

    // AC-38: bridge security audit log (DB-7)
    webOnly(
      route(
        'GET',
        `${G}/bridges/:id/audit`,
        'gate-admin',
        async ({ session, gate, params, req }) => {
          const owned = await requireActiveOwnedBridge(gate.phoneNumber, params.id);
          await bridges.consumeAdminRead(session.user);
          const q = (req.query && typeof req.query === 'object' ? req.query : {}) as Record<
            string,
            unknown
          >;
          const limit =
            q.limit !== undefined && q.limit !== ''
              ? Math.max(1, Math.min(200, Math.floor(Number(q.limit) || 50)))
              : 50;
          const beforeId = q.before !== undefined && q.before !== '' ? Number(q.before) : undefined;
          const entries = await dk.listBridgeAudit(store, owned.id, limit, beforeId);
          return [
            200,
            {
              entries,
              nextBefore:
                entries.length === limit ? (entries[entries.length - 1]?.id ?? null) : null,
            },
          ];
        },
      ),
    ),
  ];
}
