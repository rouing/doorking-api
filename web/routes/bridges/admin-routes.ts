/**
 * @module web/routes/bridges/admin-routes
 *
 * Bridge radio/AT, E220, BLE, RTC, log level, coredump, break-glass local auth, and audit routes.
 */
import * as dk from '../../../index.ts';
import type { Gate, Session } from '../../context.ts';
import type { Modules } from '../../modules.ts';
import { G, route, webOnly, type Route } from '../../routing.ts';
import { summarizeAtCommands, type BridgeRouteHelpers } from './shared.ts';

const COREDUMP_DEADLINE_MS = 60_000;

const UNCONFIRMED_E220_ERRORS: Record<string, true> = {
  BRIDGE_RADIO_NO_REPLY: true,
  BRIDGE_ADMIN_TIMEOUT: true,
  BRIDGE_ADMIN_LOST: true,
};

interface BridgeAdminOpOptions<T> {
  session: Session;
  gate: Gate;
  bridgeId: string;
  mode: 'read' | 'write';
  requireRadio?: boolean;
  run: (owned: dk.BridgeDeviceRow) => Promise<T>;
  onError?: (owned: dk.BridgeDeviceRow, err: unknown, code: string) => Promise<void>;
  audit?: (
    owned: dk.BridgeDeviceRow,
    result: T,
  ) => { action: string; detail: Record<string, unknown> };
  summary?: (owned: dk.BridgeDeviceRow, result: T) => string;
}

export function bridgeAdminRoutes(modules: Modules, helpers: BridgeRouteHelpers): Route[] {
  const { bridgeLinks, store } = modules.context;
  const { bridges } = modules;
  const { requireActiveOwnedBridge, requireRadioAtFeature, errorCodeOf } = helpers;

  // DM-04/A-14: shared ownership + rate-limit + bridge-lock + audit + event helper across bridge admin handlers.
  async function bridgeAdminOp<T>(opts: BridgeAdminOpOptions<T>): Promise<T> {
    const owned = await requireActiveOwnedBridge(opts.gate.phoneNumber, opts.bridgeId);
    if (opts.mode === 'read') {
      await bridges.consumeAdminRead(opts.session.user);
    } else {
      await bridges.consumeAdminWrite(opts.session.user, owned.id);
    }
    if (opts.requireRadio) requireRadioAtFeature(owned.id);
    const result = await modules.jobs.withBridgeLock(owned.id, async () => {
      try {
        return await opts.run(owned);
      } catch (err) {
        if (opts.onError) await opts.onError(owned, err, errorCodeOf(err));
        throw err;
      }
    });
    if (opts.audit) {
      const entry = opts.audit(owned, result);
      await dk.writeBridgeAudit(store, {
        deviceId: owned.id,
        gatePhone: opts.gate.phoneNumber,
        actor: opts.session.user,
        action: entry.action,
        detail: entry.detail,
      });
    }
    if (opts.summary) {
      await dk.addEvent(store, opts.gate.phoneNumber, {
        user: opts.session.user,
        action: 'bridge',
        summary: opts.summary(owned, result),
      });
    }
    return result;
  }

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
          let changeDesc = '';
          let checked: ReturnType<typeof dk.checkRadioSettings> | null = null;
          const result = await bridgeAdminOp({
            session,
            gate,
            bridgeId: params.id,
            mode: 'write',
            requireRadio: true,
            run: async (owned) => {
              checked = dk.checkRadioSettings(body, owned.radio_settings);
              changeDesc = checked.changed
                .map((c) => `${c.label} ${c.oldVal ?? '?'}→${c.newVal}`)
                .join(', ');
              const res = await bridgeLinks.adminCall(owned.id, 'radio_at', {
                commands: checked.commands,
              });
              if (res.radio === 'unknown') {
                await dk.clearRadioSettings(store, owned.id);
              } else if (
                res.radio === 'ok' &&
                res.exitConfirmed &&
                res.results.every((r) => r.ok)
              ) {
                await dk.saveRadioSettings(
                  store,
                  owned.id,
                  { ...(owned.radio_settings ?? {}), ...checked.values },
                  'set',
                );
              }
              return res;
            },
            onError: async (owned, err, code) => {
              if ((err as { radio?: unknown } | null)?.radio === 'unknown') {
                await dk.clearRadioSettings(store, owned.id);
              }
              await dk.addEvent(store, gate.phoneNumber, {
                user: session.user,
                action: 'bridge',
                summary: `Changed the bridge radio's settings: ${changeDesc} (failed: ${code})`,
              });
            },
            summary: () => `Changed the bridge radio's settings: ${changeDesc}`,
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
          const commands = dk.checkAtCommands(body.commands);
          if (commands.some((c) => c.includes('=')) && body.farUnitAcknowledged !== true) {
            throw dk.bridgeAdminFailure('invalid_arg', {
              field: 'farUnitAcknowledged',
              message:
                'Confirm that the radio at the gate will be changed to match; this bridge cannot change it.',
            });
          }
          const cmdDesc = summarizeAtCommands(commands);
          const result = await bridgeAdminOp({
            session,
            gate,
            bridgeId: params.id,
            mode: 'write',
            requireRadio: true,
            run: async (owned) => {
              const res = await bridgeLinks.adminCall(owned.id, 'radio_at', { commands });
              if (
                res.radio === 'unknown' ||
                (commands.some((c) => c.includes('=')) &&
                  res.results.some((r, i) => commands[i]?.includes('=') && r.ok))
              ) {
                await dk.clearRadioSettings(store, owned.id);
              }
              return res;
            },
            onError: async (owned, err, code) => {
              if ((err as { radio?: unknown } | null)?.radio === 'unknown') {
                await dk.clearRadioSettings(store, owned.id);
              }
              await dk.addEvent(store, gate.phoneNumber, {
                user: session.user,
                action: 'bridge',
                summary: `Sent radio commands: ${cmdDesc} (failed: ${code})`,
              });
            },
            summary: () => `Sent radio commands: ${cmdDesc}`,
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
          const result = await bridgeAdminOp({
            session,
            gate,
            bridgeId: params.id,
            mode: 'write',
            requireRadio: true,
            run: async (owned) => {
              const res = await bridgeLinks.adminCall(owned.id, 'radio_recover', {});
              if (res.radio === 'unknown') await dk.clearRadioSettings(store, owned.id);
              return res;
            },
            onError: async (owned, err, code) => {
              if ((err as { radio?: unknown } | null)?.radio === 'unknown') {
                await dk.clearRadioSettings(store, owned.id);
              }
              await dk.addEvent(store, gate.phoneNumber, {
                user: session.user,
                action: 'bridge',
                summary: `Recovered the bridge's radio (failed: ${code})`,
              });
            },
            summary: (_owned, res) => `Recovered the bridge's radio (${res.radio})`,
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
          const e220 = await bridgeAdminOp({
            session,
            gate,
            bridgeId: params.id,
            mode: 'read',
            run: (owned) => bridgeLinks.adminCall(owned.id, 'e220_read', {}),
          });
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
          const e220 = await bridgeAdminOp({
            session,
            gate,
            bridgeId: params.id,
            mode: 'write',
            run: (owned) => bridgeLinks.adminCall(owned.id, 'e220_write', parsed),
            onError: async (owned, _err, code) => {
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
            },
            audit: () => ({ action: 'e220_write', detail: e220Detail }),
            summary: (owned) => `Updated E220 LoRa radio config on bridge "${owned.name}"`,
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
          if (typeof body.enabled !== 'boolean') {
            throw dk.bridgeAdminFailure('invalid_arg', {
              field: 'enabled',
              message: 'enabled must be a boolean.',
            });
          }
          const enabled = body.enabled;
          const ble = await bridgeAdminOp({
            session,
            gate,
            bridgeId: params.id,
            mode: 'write',
            run: (owned) => bridgeLinks.adminCall(owned.id, 'ble_set', { enabled }),
            audit: (_owned, res) => ({ action: 'ble_set', detail: { enabled: res.enabled } }),
            summary: (owned, res) =>
              `${res.enabled ? 'Enabled' : 'Disabled'} BLE on bridge "${owned.name}"`,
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
          const rtc = await bridgeAdminOp({
            session,
            gate,
            bridgeId: params.id,
            mode: 'read',
            run: (owned) => bridgeLinks.adminCall(owned.id, 'rtc_get', {}),
          });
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
          if (typeof body.epoch !== 'number' || !Number.isInteger(body.epoch) || body.epoch < 0) {
            throw dk.bridgeAdminFailure('invalid_arg', {
              field: 'epoch',
              message: 'epoch must be a non-negative integer Unix timestamp.',
            });
          }
          const epoch = body.epoch;
          const rtc = await bridgeAdminOp({
            session,
            gate,
            bridgeId: params.id,
            mode: 'write',
            run: (owned) => bridgeLinks.adminCall(owned.id, 'rtc_set', { epoch }),
            audit: (_owned, res) => ({
              action: 'rtc_set',
              detail: { epoch: res.epoch, iso: res.iso },
            }),
            summary: (owned, res) => `Set RTC clock on bridge "${owned.name}" to ${res.iso}`,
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
          const loglevel = await bridgeAdminOp({
            session,
            gate,
            bridgeId: params.id,
            mode: 'write',
            run: (owned) =>
              bridgeLinks.adminCall(owned.id, 'loglevel_set', { tag, level: levelParsed.data }),
            audit: (_owned, res) => ({
              action: 'loglevel_set',
              detail: { tag: res.tag, level: res.level },
            }),
            summary: (owned, res) =>
              `Set log level for "${res.tag}" to ${res.level} on bridge "${owned.name}"`,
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
          const q = (req.query && typeof req.query === 'object' ? req.query : {}) as Record<
            string,
            unknown
          >;
          if (q.format === 'json') {
            const res = await bridgeAdminOp({
              session,
              gate,
              bridgeId: params.id,
              mode: 'read',
              run: (owned) =>
                bridgeLinks.adminCall(owned.id, 'coredump_get', { offset: 0, maxBytes: 1 }),
            });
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

          // DM-04/A-1: raw ELF downloads enforce requireStrongAdmin, audit log, and a 60 s lock deadline (504).
          const prefs = await modules.context.prefsOf(gate.phoneNumber);
          if (prefs.requireStrongAdmin === true && !modules.auth.hasStrongStepUp(session)) {
            return await modules.auth.stepUpRefusal(session, '', { requireStrong: true });
          }

          const MAX_COREDUMP_BYTES = 262_144;
          const MAX_COREDUMP_PAGES = 150;
          const PAGE_BYTES = 2048;

          const owned = await requireActiveOwnedBridge(gate.phoneNumber, params.id);
          await bridges.consumeAdminRead(session.user);
          const deadlineAt = Date.now() + COREDUMP_DEADLINE_MS;
          const elf = await modules.jobs.withBridgeLock(owned.id, async () => {
            const chunks: Buffer[] = [];
            let offset = 0;
            let pages = 0;
            while (pages < MAX_COREDUMP_PAGES && offset < MAX_COREDUMP_BYTES) {
              const remaining = deadlineAt - Date.now();
              if (remaining <= 0) {
                throw dk.httpError('Coredump download timed out.', 504, 'COREDUMP_TIMEOUT');
              }
              let page;
              try {
                page = await bridgeLinks.adminCall(
                  owned.id,
                  'coredump_get',
                  { offset, maxBytes: PAGE_BYTES },
                  { timeoutMs: Math.min(15_000, remaining) },
                );
              } catch (err) {
                if (
                  errorCodeOf(err) === 'BRIDGE_ADMIN_TIMEOUT' &&
                  (remaining < 15_000 || Date.now() >= deadlineAt)
                ) {
                  throw dk.httpError('Coredump download timed out.', 504, 'COREDUMP_TIMEOUT');
                }
                throw err;
              }
              if (pages === 0 && !page.present) return null;
              const chunk = page.b64 ? Buffer.from(page.b64, 'base64') : Buffer.alloc(0);
              if (chunk.length > 0) {
                chunks.push(chunk);
                offset += chunk.length;
              }
              pages += 1;
              if (page.done || chunk.length === 0 || offset >= page.totalBytes) break;
            }
            if (Date.now() >= deadlineAt) {
              throw dk.httpError('Coredump download timed out.', 504, 'COREDUMP_TIMEOUT');
            }
            return Buffer.concat(chunks);
          });

          if (!elf) {
            return [404, { error: 'No coredump present on this bridge.' }];
          }

          await dk.writeBridgeAudit(store, {
            deviceId: owned.id,
            gatePhone: gate.phoneNumber,
            actor: session.user,
            action: 'coredump_downloaded',
            detail: { bytes: elf.length },
          });
          await dk.addEvent(store, gate.phoneNumber, {
            user: session.user,
            action: 'bridge',
            summary: `Downloaded coredump (${elf.length} bytes) from bridge "${owned.name}"`,
          });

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
          await bridgeAdminOp({
            session,
            gate,
            bridgeId: params.id,
            mode: 'write',
            run: (owned) => bridgeLinks.adminCall(owned.id, 'coredump_get', { erase: true }),
            audit: () => ({ action: 'coredump_erased', detail: {} }),
            summary: (owned) => `Erased coredump on bridge "${owned.name}"`,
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
          const ttlRaw = dk.optionalBodyInt(body.ttlS, 'ttlS', 300, {
            min: 30,
            max: 600,
            message: 'ttlS must be between 30 and 600 seconds.',
          });
          const grant = dk.generateLocalAuthGrant(session.user, ttlRaw);
          await bridgeAdminOp({
            session,
            gate,
            bridgeId: params.id,
            mode: 'write',
            run: (owned) => {
              const live = bridgeLinks.statusOf(owned.id);
              if (!live) throw dk.bridgeAdminFailure('offline');
              if (!live.features.includes('local_auth')) throw dk.bridgeAdminFailure('unsupported');
              return bridgeLinks.adminCall(owned.id, 'local_auth_grant', {
                grantId: grant.grantId,
                username: grant.username,
                saltB64: grant.saltB64,
                verifierB64: grant.verifierB64,
                ttlS: grant.ttlS,
              });
            },
            audit: () => ({
              action: 'local_auth_grant_issued',
              detail: { grantId: grant.grantId, ttlS: grant.ttlS },
            }),
            summary: (owned) =>
              `Issued one-time local sign-in grant for bridge "${owned.name}" (${grant.ttlS} s TTL)`,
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
          const parsedLimit = dk.queryInt(q.limit, 'limit', { fallback: 50 });
          const limit = Math.max(1, Math.min(200, parsedLimit || 50));
          const beforeId = dk.queryInt(q.before, 'before', { min: 1 });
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
