/**
 * @module web/routes/bridges
 *
 * Serial Bridge WebSocket fallback (`AC-1`), gate-owned bridge management (`AC-2`..`AC-6`, `AC-10`),
 * and active-bridge management (`AC-7`..`AC-10`, `AC-17`, `AC-39`).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import * as dk from '../../index.ts';
import type { Modules } from '../modules.ts';
import type { Gate } from '../context.ts';
import { G, route, webOnly, type Route } from '../routing.ts';

const DUMMY_SHA256 = Buffer.alloc(32);

function parseBridgeName(raw: unknown): string {
  const name = typeof raw === 'string' ? raw.trim() : '';
  if (!name || name.length > 64) {
    throw dk.httpError('Enter a name for this bridge (1 to 64 characters).', 400);
  }
  return name;
}

function parseIdentifySeconds(raw: unknown): number {
  if (raw === undefined || raw === null) return 10;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 60) {
    throw dk.httpError('Identify duration must be from 1 to 60 seconds.', 400);
  }
  return n;
}

function parseLogsQuery(query: unknown): { since: number; max: number } {
  const q = (query && typeof query === 'object' ? query : {}) as Record<string, unknown>;
  let since = 0;
  if (q.since !== undefined && q.since !== '') {
    const n = Number(q.since);
    if (!Number.isInteger(n) || n < 0 || n > 0xFFFFFFFF) {
      throw dk.bridgeAdminFailure('invalid_arg', { field: 'since', message: 'since must be a non-negative 32-bit integer.' });
    }
    since = n;
  }
  let max = 2048;
  if (q.max !== undefined && q.max !== '') {
    const n = Number(q.max);
    if (!Number.isInteger(n) || n < 1 || n > 2048) {
      throw dk.bridgeAdminFailure('invalid_arg', { field: 'max', message: 'max must be from 1 to 2048.' });
    }
    max = n;
  }
  return { since, max };
}

const UPPER_TO_LOWER_RADIO_KEY: Record<string, string> = {
  SF: 'sf', BW: 'bw', CR: 'cr', PWR: 'pwr', NETID: 'netId',
  TXCH: 'txCh', RXCH: 'rxCh', ADDR: 'addr', LBT: 'lbt', KEY: 'key',
};

function normalizeRadioUpdateBody(body: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...body };
  for (const [upper, lower] of Object.entries(UPPER_TO_LOWER_RADIO_KEY)) {
    if (out[lower] === undefined && out[upper] !== undefined) {
      out[lower] = out[upper];
    }
  }
  return out;
}

function summarizeAtCommands(commands: string[]): string {
  return commands.map((cmd) => (cmd.includes('=') ? cmd : cmd.replace(/\?$/, ''))).join(', ');
}

/**
 * Checks a bridge claim (device ID plus the claim code shown by the bridge, or a recent boot-button press) against the
 * pending bridge connected to this server, with the claim-attempt rate limits. Registers nothing.
 *
 * @returns The verified claim to register to a gate, or a ready error reply.
 */
export async function verifyBridgeClaim(
  modules: Modules,
  user: string,
  input: { deviceId: unknown; claimCode: unknown; name: unknown },
): Promise<dk.BridgeClaim | [number, { error: string }]> {
  const { store } = modules.context;
  const { bridges } = modules;
  if (!(await bridges.consumeUserRegistration(user))) {
    return [429, { error: 'Too many bridge registrations. Try again in a few minutes.' }];
  }
  const deviceId = dk.normalizeDeviceId(input.deviceId);
  const name = parseBridgeName(input.name);
  const pending = bridges.getPending(deviceId);
  const bootButtonActive = Boolean(
    pending
    && pending.features.includes('boot_button')
    && pending.lastButtonAt !== null
    && Date.now() - pending.lastButtonAt <= 120_000,
  );

  let canonicalCode: string | null = null;
  const rawClaim = input.claimCode;
  if (rawClaim !== undefined && rawClaim !== null && String(rawClaim).trim() !== '') {
    canonicalCode = dk.normalizeClaimCode(rawClaim);
  } else if (!bootButtonActive) {
    return [400, { error: 'Enter the 8-character claim code shown by the bridge (format XXXX-XXXX, Crockford Base32).' }];
  }

  const claimAttempt = await bridges.consumeClaimAttempt(deviceId);
  if (!claimAttempt.allowed) {
    bridges.closePending(deviceId, dk.BRIDGE_CLOSE_CODES.PENDING_EXPIRED);
    return [429, { error: 'Too many incorrect claim codes for this bridge. Wait 15 minutes, then try again.' }];
  }

  const existing = await dk.getBridgeDevice(store, deviceId);
  if (existing?.revoked_at) {
    return [409, { error: 'This bridge was revoked. An admin of the gate that owns it can forget it; it can then be registered again.' }];
  }
  if (existing) {
    return [409, { error: 'This bridge is already registered to a gate. An admin of that gate must forget it first.' }];
  }

  let matched = false;
  if (canonicalCode !== null) {
    const candidateBuf = Buffer.from(dk.claimCodeHashOf(deviceId, canonicalCode), 'hex');
    const expectedBuf = pending?.claimCodeHash ? Buffer.from(pending.claimCodeHash, 'hex') : DUMMY_SHA256;
    const equal = crypto.timingSafeEqual(candidateBuf, expectedBuf);
    matched = Boolean(pending && pending.claimCodeHash && equal);
  } else {
    matched = Boolean(pending && bootButtonActive);
  }

  if (!matched) {
    if (claimAttempt.isFifth) {
      bridges.closePending(deviceId, dk.BRIDGE_CLOSE_CODES.PENDING_EXPIRED);
      return [429, { error: 'Too many incorrect claim codes for this bridge. Wait 15 minutes, then try again.' }];
    }
    return [409, { error: 'This bridge is not ready to be registered or the claim code does not match. Make sure it is connected to this server and enter the 8-character claim code shown on its USB-C console or local setup page.' }];
  }

  await bridges.resetClaimFailures(deviceId);
  return {
    id: deviceId,
    spkiBase64: pending!.spkiBase64,
    name,
    boardVariant: pending!.boardVariant,
    keySource: pending!.keySource,
    firmware: pending!.firmware,
  };
}

export async function bridgeGatePrecheck(
  modules: Modules,
  bridgeDevice: string | null | undefined,
  opts: { allowStartupGrace?: boolean } = {},
): Promise<[number, { error: string }] | null> {
  const { bridgeLinks, config, store } = modules.context;
  if (!config.transports.bridge.enabled) {
    return [403, { error: dk.BRIDGES_OFF }];
  }
  if (!bridgeDevice) {
    return [409, { error: dk.BRIDGE_NONE }];
  }
  const row = await dk.getBridgeDevice(store, bridgeDevice);
  if (!row) {
    return [409, { error: dk.BRIDGE_NONE }];
  }
  if (row.revoked_at !== null) {
    return [409, { error: dk.BRIDGE_REVOKED }];
  }
  const live = bridgeLinks.statusOf(bridgeDevice);
  if (live?.stickUpdate?.state === 'running' || live?.radio === 'updating' || live?.radio === 'replug_needed') {
    return [409, { error: dk.BRIDGE_IN_USE }];
  }
  if (!bridgeLinks.isOnline(bridgeDevice)) {
    if (opts.allowStartupGrace && modules.bridges.isInStartupGrace()) {
      return null;
    }
    return [503, { error: dk.BRIDGE_OFFLINE }];
  }
  if (!bridgeLinks.isReady(bridgeDevice)) {
    return [503, { error: dk.BRIDGE_NOT_READY }];
  }
  return null;
}

export function scanBridgeFilesForTrigger(files: dk.BoardFiles): dk.BridgeTriggerSection | null {
  const names = files['names.bin'];
  const phone = files['phone.bin'];
  const cards = files['cards.bin'];
  if (!Buffer.isBuffer(names) || !Buffer.isBuffer(phone) || !Buffer.isBuffer(cards)) return null;
  return dk.scanBridgeImageForTrigger(dk.packFullHttpBin({
    'names.bin': names,
    'phone.bin': phone,
    'cards.bin': cards,
  }));
}

export function bridgesRoutes(modules: Modules): Route[] {
  const { bridgeLinks, capsOf, config, gateEvents, store } = modules.context;
  const { bridges } = modules;
  const { jobStatusFor, publicJobFor, runningJobs } = modules.jobs;

  const ensureEnabled = () => {
    if (!config.transports.bridge.enabled) {
      throw dk.httpError(dk.BRIDGES_OFF, 403);
    }
  };

  async function gateBridgeId(phone: string): Promise<string | null> {
    const row = await dk.one<{ bridge_device: string | null }>(
      store,
      'SELECT bridge_device FROM managed_gates WHERE phone = $1',
      [phone],
    );
    return row?.bridge_device ?? null;
  }

  /** The bridge `id` when gate `phone` owns it, else `null`. */
  async function ownedBridge(phone: string, rawId: string): Promise<dk.BridgeDeviceRow | null> {
    const row = await dk.getBridgeDevice(store, dk.normalizeDeviceId(rawId));
    return row && row.gate_phone === phone ? row : null;
  }

  async function requireActiveOwnedBridge(phone: string, rawId: string): Promise<dk.BridgeDeviceRow> {
    ensureEnabled();
    const owned = await ownedBridge(phone, rawId);
    if (!owned) throw dk.httpError('Bridge not found', 404);
    if (owned.revoked_at !== null) throw dk.bridgeAdminFailure('revoked');
    return owned;
  }

  function requireRadioAtFeature(bridgeId: string): dk.BridgeLiveStatus {
    const live = bridgeLinks.statusOf(bridgeId);
    if (!live) throw dk.bridgeAdminFailure('offline');
    if (!live.features.includes('radio_at')) throw dk.bridgeAdminFailure('radio_unverified');
    return live;
  }

  function errorCodeOf(err: unknown): string {
    const code = (err as { code?: unknown } | null)?.code;
    return typeof code === 'string' && code ? code : 'ERROR';
  }

  async function gateBridgeInfos(phone: string): Promise<dk.BridgeDeviceInfo[]> {
    const [rows, activeId] = await Promise.all([dk.listGateBridgeDevices(store, phone), gateBridgeId(phone)]);
    return rows.map((row) => dk.toBridgeDeviceInfo(row, bridgeLinks.statusOf(row.id), row.id === activeId));
  }

  function identifyBridge(bridgeId: string, body: Record<string, unknown>): [number, Record<string, unknown>] {
    const live = bridgeLinks.statusOf(bridgeId);
    if (!live) {
      return [409, { error: 'The bridge is offline.' }];
    }
    const seconds = parseIdentifySeconds(body.seconds);
    if (!bridgeLinks.sendControl(bridgeId, { type: 'identify', seconds })) {
      return [503, { error: 'The bridge is not ready.' }];
    }
    return [202, { ok: true, ledSupported: live.features.includes('identify_led') }];
  }

  async function revokeBridge(
    session: { user: string },
    gate: Gate,
    bridgeId: string,
    body: Record<string, unknown>,
  ): Promise<[number, Record<string, unknown>]> {
    if (body.confirm !== true) {
      return [400, { error: 'Confirm that you want to revoke this bridge.' }];
    }
    const running = runningJobs().find((j) => j.phoneNumber === gate.phoneNumber || j.account === `bridge:${bridgeId}`);
    const revoked = await dk.revokeBridgeDevice(store, bridgeId, session.user);
    if (!revoked) {
      return [409, { error: 'This gate has no bridge device.' }];
    }
    bridges.revokeLive(bridgeId);
    if (running) {
      running.state = 'failed';
      running.error = dk.BRIDGE_REVOKED;
      running.finishedAt = new Date();
      gateEvents.emit(running.phoneNumber ?? gate.phoneNumber, {
        type: 'job',
        job: publicJobFor(gate),
        status: jobStatusFor(gate),
      });
    }
    await dk.addEvent(store, gate.phoneNumber, {
      user: session.user,
      action: 'bridge',
      summary: running
        ? `Revoked bridge device "${revoked.name}" (${dk.displayIdOf(revoked.id)}) (stopped ${running.what})`
        : `Revoked bridge device "${revoked.name}" (${dk.displayIdOf(revoked.id)})`,
    });
    return [200, { bridge: dk.toBridgeDeviceInfo(revoked, null, (await gateBridgeId(gate.phoneNumber)) === revoked.id) }];
  }

  return [
    // AC-1: plain HTTP GET on WebSocket upgrade path
    route('GET', '/api/bridge/v1', 'public', () => [
      426,
      { error: 'This address accepts bridge devices over a WebSocket only.' },
    ]),

    // AC-2: list the bridges this gate owns (the active one is flagged)
    webOnly(route('GET', `${G}/bridges`, 'gate-admin', async ({ gate }) => {
      ensureEnabled();
      return [200, { bridges: await gateBridgeInfos(gate.phoneNumber) }];
    })),

    // AC-3b: check whether a pending bridge is connected and ready to claim
    webOnly(route('GET', `${G}/bridges/pending/:id`, 'gate-admin', async ({ params }) => {
      ensureEnabled();
      const deviceId = params.id;
      if (!/^[0-9a-f]{16}$/.test(deviceId)) {
        throw dk.httpError('Enter the 16-character lowercase hex bridge ID (digits 0-9 and letters a-f).', 400);
      }
      const existing = await dk.getBridgeDevice(store, deviceId);
      if (existing) {
        return [200, { deviceId, ready: false, alreadyRegistered: true }];
      }
      const info = bridges.getPendingInfo(deviceId);
      if (!info.ready) {
        return [200, { deviceId, ready: false }];
      }
      return [200, {
        deviceId,
        ready: true,
        boardVariant: info.boardVariant,
        firmware: info.firmware,
      }];
    })),

    // AC-3: claim a pending bridge for this gate (claimCode, or boot_button); `assign` also makes it the gate's connection
    webOnly(route('POST', `${G}/bridges`, 'gate-admin', async ({ session, gate, body }) => {
      ensureEnabled();
      const assign = body.assign === true;
      if (assign) {
        dk.checkConnTypeForFamily('serial_bridge', gate.systemFamily);
        const busyJob = runningJobs().find((j) => j.phoneNumber === gate.phoneNumber);
        if (busyJob) return [409, { error: 'A gate connection is running. Try again when it finishes.' }];
      }
      const verified = await verifyBridgeClaim(modules, session.user, {
        deviceId: body.deviceId, claimCode: body.claimCode, name: body.name,
      });
      if (Array.isArray(verified)) return verified;
      const row = await dk.registerBridgeDevice(store, { ...verified, owner: session.user, gatePhone: gate.phoneNumber });
      bridges.promotePendingToRegistered(row.id, 'assigned');
      if (assign) await dk.updateGateLogin(store, gate.phoneNumber, { connType: 'serial_bridge', bridgeDevice: row.id });
      await dk.addEvent(store, gate.phoneNumber, {
        user: session.user,
        action: 'bridge',
        summary: `Registered bridge device "${row.name}" (${dk.displayIdOf(row.id)})${assign ? ' and switched the gate to it' : ''}`,
      });
      return [201, { bridge: dk.toBridgeDeviceInfo(row, bridgeLinks.statusOf(row.id), assign) }];
    })),

    // AC-4: rename a bridge this gate owns
    webOnly(route('PUT', `${G}/bridges/:id`, 'gate-admin', async ({ session, gate, params, body }) => {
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
      return [200, { bridge: dk.toBridgeDeviceInfo(updated, bridgeLinks.statusOf(updated.id), updated.id === await gateBridgeId(gate.phoneNumber)) }];
    })),

    // AC-5: forget a bridge this gate owns (refused while it is the gate's active, non-revoked bridge)
    webOnly(route('DELETE', `${G}/bridges/:id`, 'gate-admin', async ({ session, gate, params }) => {
      ensureEnabled();
      const owned = await ownedBridge(gate.phoneNumber, params.id);
      if (!owned) return [404, { error: 'Bridge not found' }];
      if (!(await dk.forgetBridgeDevice(store, owned.id, gate.phoneNumber))) return [404, { error: 'Bridge not found' }];
      bridges.clearConfigTrial(owned.id);
      bridges.disconnectLive(owned.id, dk.BRIDGE_CLOSE_CODES.NORMAL, 'forgotten');
      await dk.addEvent(store, gate.phoneNumber, {
        user: session.user,
        action: 'bridge',
        summary: `Forgot bridge device "${owned.name}" (${dk.displayIdOf(owned.id)})`,
      });
      return [200, { bridges: await gateBridgeInfos(gate.phoneNumber) }];
    })),

    // AC-6: identify a bridge this gate owns
    webOnly(route('POST', `${G}/bridges/:id/identify`, 'gate-admin', async ({ gate, params, body }) => {
      ensureEnabled();
      const owned = await ownedBridge(gate.phoneNumber, params.id);
      if (!owned) return [404, { error: 'Bridge not found' }];
      return identifyBridge(owned.id, body);
    })),

    // AC-10: revoke a bridge this gate owns
    webOnly(route('POST', `${G}/bridges/:id/revoke`, 'gate-admin', async ({ session, gate, params, body }) => {
      ensureEnabled();
      const owned = await ownedBridge(gate.phoneNumber, params.id);
      if (!owned) return [404, { error: 'Bridge not found' }];
      return revokeBridge(session, gate, owned.id, body);
    })),

    // AC-7: get bridge attached to gate
    webOnly(route('GET', `${G}/bridge`, 'gate-admin', async ({ gate }) => {
      ensureEnabled();
      const bridgeId = await gateBridgeId(gate.phoneNumber);
      if (!bridgeId) return [200, { bridge: null }];
      const row = await dk.getBridgeDevice(store, bridgeId);
      if (!row) return [200, { bridge: null }];
      const info = dk.toBridgeDeviceInfo(row, bridgeLinks.statusOf(row.id));
      let serialBaudWarning: string | undefined;
      if (info.serialBaud !== null) {
        const caps = capsOf(gate);
        if (caps.serialBauds.length > 0 && !caps.serialBauds.includes(info.serialBaud)) {
          serialBaudWarning = `The bridge reports a line speed of ${info.serialBaud} baud, which this board does not use (${caps.serialBauds.join(', ')}). Set the bridge's line speed to the board's.`;
        }
      }
      return [200, { bridge: info, ...(serialBaudWarning && { serialBaudWarning }) }];
    })),

    // AC-8: rename bridge attached to gate
    webOnly(route('PUT', `${G}/bridge`, 'gate-admin', async ({ session, gate, body }) => {
      ensureEnabled();
      const bridgeId = await gateBridgeId(gate.phoneNumber);
      if (!bridgeId) {
        return [409, { error: 'This gate has no bridge device.' }];
      }
      const name = parseBridgeName(body.name);
      const updated = await dk.renameBridgeDevice(store, bridgeId, name);
      if (!updated) {
        return [409, { error: 'This gate has no bridge device.' }];
      }
      await dk.addEvent(store, gate.phoneNumber, {
        user: session.user,
        action: 'bridge',
        summary: `Renamed bridge device to "${updated.name}"`,
      });
      return [200, { bridge: dk.toBridgeDeviceInfo(updated, bridgeLinks.statusOf(updated.id)) }];
    })),

    // AC-9: identify bridge attached to gate
    webOnly(route('POST', `${G}/bridge/identify`, 'gate-admin', async ({ gate, body }) => {
      ensureEnabled();
      const bridgeId = await gateBridgeId(gate.phoneNumber);
      if (!bridgeId) {
        return [409, { error: 'This gate has no bridge device.' }];
      }
      return identifyBridge(bridgeId, body);
    })),

    // AC-10: revoke bridge attached to gate
    webOnly(route('POST', `${G}/bridge/revoke`, 'gate-admin', async ({ session, gate, body }) => {
      ensureEnabled();
      const bridgeId = await gateBridgeId(gate.phoneNumber);
      if (!bridgeId) {
        return [409, { error: 'This gate has no bridge device.' }];
      }
      return revokeBridge(session, gate, bridgeId, body);
    })),

    // AC-19: live status & diagnostics (RC-6, RC-26)
    webOnly(route('GET', `${G}/bridges/:id/status`, 'gate-admin', async ({ session, gate, params }) => {
      const owned = await requireActiveOwnedBridge(gate.phoneNumber, params.id);
      await bridges.consumeAdminRead(session!.user);
      const status = await bridgeLinks.adminCall(owned.id, 'status_get', {});
      return [200, status];
    })),

    // AC-20: network & server configuration (RC-5, INV-24)
    webOnly(route('GET', `${G}/bridges/:id/config`, 'gate-admin', async ({ session, gate, params }) => {
      const owned = await requireActiveOwnedBridge(gate.phoneNumber, params.id);
      await bridges.consumeAdminRead(session!.user);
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
        serverUrl: raw.serverUrl,
        configured: raw.configured,
      };
      if (hasWifi) {
        if (raw.wifiSsid !== undefined) out.wifiSsid = raw.wifiSsid;
        if (raw.wifiPassSet !== undefined) out.wifiPassSet = raw.wifiPassSet;
      }
      for (const extKey of [
        'mdnsEnabled', 'mdnsHostname', 'dnsPrimary', 'dnsBackup', 'ethPhyMode',
        'watchdogEnabled', 'watchdogTimeoutS', 'ntpEnabled', 'ntpServer', 'timezone',
        'syslogEnabled', 'syslogHost', 'syslogPort',
      ] as const) {
        if (raw[extKey] !== undefined) out[extKey] = raw[extKey];
      }
      return [200, out];
    })),

    // AC-21: update network/server configuration with 300 s auto-revert trial (RC-7, SB-20..SB-23)
    webOnly(route('PUT', `${G}/bridges/:id/config`, 'gate-admin', async ({ session, gate, params, body }) => {
      const owned = await requireActiveOwnedBridge(gate.phoneNumber, params.id);
      await bridges.consumeAdminWrite(session!.user, owned.id);
      const validated = dk.checkConfigSet(body);
      const fieldList = Object.keys(validated).join(', ');

      const result = await modules.jobs.withBridgeLock(owned.id, async () => {
        try {
          return await bridgeLinks.adminCall(owned.id, 'config_set', validated as Record<string, unknown>);
        } catch (err) {
          await dk.addEvent(store, gate.phoneNumber, {
            user: session!.user,
            action: 'bridge',
            summary: `Changed the bridge's settings (${fieldList}) (failed: ${errorCodeOf(err)})`,
          });
          throw err;
        }
      });

      const isTrial = result.restarting && (
        result.trial === true
        || (result.trial === undefined && (result.trialSeconds ?? 0) > 0)
      );
      if (isTrial) {
        const trial = bridges.startConfigTrial(owned.id, {
          user: session!.user,
          gatePhone: gate.phoneNumber,
          fields: Object.keys(validated),
        });
        await dk.addEvent(store, gate.phoneNumber, {
          user: session!.user,
          action: 'bridge',
          summary: `Changed the bridge's settings (${fieldList}); the bridge restarts and keeps them only if it completes welcome within 5 minutes`,
        });
        return [200, { ok: true, trialId: trial.trialId, trialSeconds: 300, restarting: true }];
      }

      if (result.restarting) {
        await dk.addEvent(store, gate.phoneNumber, {
          user: session!.user,
          action: 'bridge',
          summary: `Changed the bridge's settings (${fieldList}); the bridge is restarting`,
        });
        return [200, { ok: true, trialId: null, trialSeconds: 0, restarting: true }];
      }

      await dk.addEvent(store, gate.phoneNumber, {
        user: session!.user,
        action: 'bridge',
        summary: `Changed the bridge's settings (${fieldList})`,
      });
      return [200, { ok: true, trialId: null, trialSeconds: 0, restarting: false }];
    })),

    // SB-21: poll 300 s auto-revert trial status
    webOnly(route('GET', `${G}/bridges/:id/config/trial`, 'gate-admin', async ({ session, gate, params }) => {
      const owned = await requireActiveOwnedBridge(gate.phoneNumber, params.id);
      await bridges.consumeAdminRead(session!.user);
      return [200, bridges.getConfigTrial(owned.id)];
    })),

    // AC-29: buffered diagnostic log lines (RC-12)
    webOnly(route('GET', `${G}/bridges/:id/logs`, 'gate-admin', async ({ session, gate, params, req }) => {
      const owned = await requireActiveOwnedBridge(gate.phoneNumber, params.id);
      await bridges.consumeAdminRead(session!.user);
      const { since, max } = parseLogsQuery(req.query);
      const res = await bridgeLinks.adminCall(owned.id, 'logs_get', { since, max });
      const lines = res.text
        ? res.text.split(/\r?\n/).filter((l, i, arr) => i < arr.length - 1 || l.length > 0)
        : [];
      return [200, { lines, next: res.next, lost: res.lost }];
    })),

    // AC-28: restart bridge (RC-11, SB-20, SB-22, SB-23)
    webOnly(route('POST', `${G}/bridges/:id/restart`, 'gate-admin', async ({ session, gate, params }) => {
      const owned = await requireActiveOwnedBridge(gate.phoneNumber, params.id);
      await bridges.consumeAdminWrite(session!.user, owned.id);
      await modules.jobs.withBridgeLock(owned.id, async () => {
        try {
          return await bridgeLinks.adminCall(owned.id, 'restart', {});
        } catch (err) {
          await dk.addEvent(store, gate.phoneNumber, {
            user: session!.user,
            action: 'bridge',
            summary: `Restarted the bridge (failed: ${errorCodeOf(err)})`,
          });
          throw err;
        }
      });
      await dk.addEvent(store, gate.phoneNumber, {
        user: session!.user,
        action: 'bridge',
        summary: 'Restarted the bridge',
      });
      return [200, { ok: true, restarting: true }];
    })),

    // AC-23 / AC-24: LoRa USB stick state & DB-4 cached settings
    webOnly(route('GET', `${G}/bridges/:id/radio`, 'gate-admin', async ({ session, gate, params }) => {
      const owned = await requireActiveOwnedBridge(gate.phoneNumber, params.id);
      await bridges.consumeAdminRead(session!.user);
      const live = requireRadioAtFeature(owned.id);
      return [200, {
        readSupported: dk.RADIO_READ_SUPPORTED,
        radio: live.radio ?? null,
        cached: owned.radio_settings ?? null,
        cachedAt: owned.radio_settings_at ?? null,
        cachedSource: owned.radio_settings_source ?? null,
        live: null,
      }];
    })),

    // AC-25: update LoRa radio parameters (RC-9, DB-4, SB-20, SB-22, SB-23)
    webOnly(route('PUT', `${G}/bridges/:id/radio`, 'gate-admin', async ({ session, gate, params, body }) => {
      const owned = await requireActiveOwnedBridge(gate.phoneNumber, params.id);
      await bridges.consumeAdminWrite(session!.user, owned.id);
      requireRadioAtFeature(owned.id);
      const checked = dk.checkRadioSettings(normalizeRadioUpdateBody(body), owned.radio_settings);
      const changeDesc = checked.changed
        .map((c) => `${c.label} ${c.oldVal ?? '?'}→${c.newVal}`)
        .join(', ');

      const result = await modules.jobs.withBridgeLock(owned.id, async () => {
        try {
          return await bridgeLinks.adminCall(owned.id, 'radio_at', { commands: checked.commands });
        } catch (err) {
          if ((err as { radio?: unknown } | null)?.radio === 'unknown') {
            await dk.clearRadioSettings(store, owned.id);
          }
          await dk.addEvent(store, gate.phoneNumber, {
            user: session!.user,
            action: 'bridge',
            summary: `Changed the bridge radio's settings: ${changeDesc} (failed: ${errorCodeOf(err)})`,
          });
          throw err;
        }
      });

      if (result.radio === 'unknown') {
        await dk.clearRadioSettings(store, owned.id);
      } else if (result.radio === 'ok' && result.exitConfirmed && result.results.every((r) => r.ok)) {
        const merged: dk.RadioSettingsValues = { ...(owned.radio_settings ?? {}), ...checked.values };
        await dk.saveRadioSettings(store, owned.id, merged, 'set');
      }

      await dk.addEvent(store, gate.phoneNumber, {
        user: session!.user,
        action: 'bridge',
        summary: `Changed the bridge radio's settings: ${changeDesc}`,
      });
      return [200, {
        ok: true,
        radio: result.radio,
        exitConfirmed: result.exitConfirmed,
        results: result.results,
      }];
    })),

    // AC-26: run allow-listed RC-9 AT commands (SB-20, SB-22, SB-23)
    webOnly(route('POST', `${G}/bridges/:id/radio/at`, 'gate-admin', async ({ session, gate, params, body }) => {
      const owned = await requireActiveOwnedBridge(gate.phoneNumber, params.id);
      await bridges.consumeAdminWrite(session!.user, owned.id);
      requireRadioAtFeature(owned.id);
      const commands = dk.checkAtCommands(body.commands);
      if (commands.some((c) => c.includes('=')) && body.farUnitAcknowledged !== true && body.acknowledgeFarUnit !== true) {
        throw dk.bridgeAdminFailure('invalid_arg', {
          field: 'farUnitAcknowledged',
          message: 'Confirm that the radio at the gate will be changed to match; this bridge cannot change it.',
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
            user: session!.user,
            action: 'bridge',
            summary: `Sent radio commands: ${cmdDesc} (failed: ${errorCodeOf(err)})`,
          });
          throw err;
        }
      });

      if (
        result.radio === 'unknown'
        || (commands.some((c) => c.includes('=')) && result.results.some((r, i) => commands[i]?.includes('=') && r.ok))
      ) {
        await dk.clearRadioSettings(store, owned.id);
      }

      await dk.addEvent(store, gate.phoneNumber, {
        user: session!.user,
        action: 'bridge',
        summary: `Sent radio commands: ${cmdDesc}`,
      });
      return [200, {
        ok: true,
        radio: result.radio,
        exitConfirmed: result.exitConfirmed,
        results: result.results,
      }];
    })),

    // AC-27: recover LoRa USB stick from AT command mode (RC-10, SB-20, SB-22, SB-23)
    webOnly(route('POST', `${G}/bridges/:id/radio/recover`, 'gate-admin', async ({ session, gate, params }) => {
      const owned = await requireActiveOwnedBridge(gate.phoneNumber, params.id);
      await bridges.consumeAdminWrite(session!.user, owned.id);
      requireRadioAtFeature(owned.id);

      const result = await modules.jobs.withBridgeLock(owned.id, async () => {
        try {
          return await bridgeLinks.adminCall(owned.id, 'radio_recover', {});
        } catch (err) {
          if ((err as { radio?: unknown } | null)?.radio === 'unknown') {
            await dk.clearRadioSettings(store, owned.id);
          }
          await dk.addEvent(store, gate.phoneNumber, {
            user: session!.user,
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
        user: session!.user,
        action: 'bridge',
        summary: `Recovered the bridge's radio (${result.radio})`,
      });
      return [200, {
        ok: true,
        radio: result.radio,
        exitConfirmed: result.exitConfirmed,
        results: [],
      }];
    })),

    // E220 LoRa radio module configuration read (e220_read)
    webOnly(route('GET', `${G}/bridges/:id/admin/e220`, 'gate-admin', async ({ session, gate, params }) => {
      const owned = await requireActiveOwnedBridge(gate.phoneNumber, params.id);
      await bridges.consumeAdminRead(session!.user);
      const e220 = await modules.jobs.withBridgeLock(owned.id, () =>
        bridgeLinks.adminCall(owned.id, 'e220_read', {}),
      );
      return [200, { e220 }];
    })),

    // E220 LoRa radio module configuration write (e220_write)
    webOnly(route('PUT', `${G}/bridges/:id/admin/e220`, 'gate-admin', async ({ session, gate, params, body }) => {
      const owned = await requireActiveOwnedBridge(gate.phoneNumber, params.id);
      await bridges.consumeAdminWrite(session!.user, owned.id);
      const parsedResult = dk.E220WriteParamsSchema.safeParse(body);
      if (!parsedResult.success) {
        const issue = parsedResult.error.issues[0];
        throw dk.bridgeAdminFailure('invalid_arg', {
          field: issue?.path.join('.') || undefined,
          message: issue?.message ?? 'Invalid E220 configuration.',
        });
      }
      const parsed = parsedResult.data;
      const e220 = await modules.jobs.withBridgeLock(owned.id, () =>
        bridgeLinks.adminCall(owned.id, 'e220_write', parsed),
      );
      await dk.writeBridgeAudit(store, {
        deviceId: owned.id,
        gatePhone: gate.phoneNumber,
        actor: session!.user,
        action: 'e220_write',
        detail: {
          address: parsed.address,
          channel: parsed.channel,
          powerIdx: parsed.powerIdx,
          airRateIdx: parsed.airRateIdx,
          keyChanged: parsed.key !== undefined,
        },
      });
      await dk.addEvent(store, gate.phoneNumber, {
        user: session!.user,
        action: 'bridge',
        summary: `Updated E220 LoRa radio config on bridge "${owned.name}"`,
      });
      return [200, { e220 }];
    })),

    // Enable or disable BLE advertising on the bridge (ble_set)
    webOnly(route('POST', `${G}/bridges/:id/admin/ble`, 'gate-admin', async ({ session, gate, params, body }) => {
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
    })),

    // Read bridge RTC clock & SNTP sync state (rtc_get)
    webOnly(route('GET', `${G}/bridges/:id/admin/rtc`, 'gate-admin', async ({ session, gate, params }) => {
      const owned = await requireActiveOwnedBridge(gate.phoneNumber, params.id);
      await bridges.consumeAdminRead(session.user);
      const rtc = await modules.jobs.withBridgeLock(owned.id, () =>
        bridgeLinks.adminCall(owned.id, 'rtc_get', {}),
      );
      return [200, { rtc }];
    })),

    // Set bridge RTC clock epoch (rtc_set)
    webOnly(route('PUT', `${G}/bridges/:id/admin/rtc`, 'gate-admin', async ({ session, gate, params, body }) => {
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
    })),

    // Set bridge ESP-IDF log level for a tag (loglevel_set)
    webOnly(route('POST', `${G}/bridges/:id/admin/loglevel`, 'gate-admin', async ({ session, gate, params, body }) => {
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
    })),

    // Check coredump summary (?format=json) or download raw coredump .elf (coredump_get)
    webOnly(route('GET', `${G}/bridges/:id/admin/coredump`, 'gate-admin', async ({ session, gate, params, req, reply }) => {
      const owned = await requireActiveOwnedBridge(gate.phoneNumber, params.id);
      await bridges.consumeAdminRead(session.user);
      const q = (req.query && typeof req.query === 'object' ? req.query : {}) as Record<string, unknown>;
      if (q.format === 'json') {
        const res = await modules.jobs.withBridgeLock(owned.id, () =>
          bridgeLinks.adminCall(owned.id, 'coredump_get', { offset: 0, maxBytes: 1 }),
        );
        return [200, {
          coredump: {
            present: res.present,
            totalBytes: res.totalBytes,
            summary: res.summary ?? null,
          },
        }];
      }

      const MAX_COREDUMP_BYTES = 262_144;
      const MAX_COREDUMP_PAGES = 150;
      const PAGE_BYTES = 2048;

      const elf = await modules.jobs.withBridgeLock(owned.id, async () => {
        const chunks: Buffer[] = [];
        let offset = 0;
        let pages = 0;
        while (pages < MAX_COREDUMP_PAGES && offset < MAX_COREDUMP_BYTES) {
          const page = await bridgeLinks.adminCall(owned.id, 'coredump_get', { offset, maxBytes: PAGE_BYTES });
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
    })),

    // Erase coredump partition on the bridge (coredump_get { erase: true })
    webOnly(route('DELETE', `${G}/bridges/:id/admin/coredump`, 'gate-admin', async ({ session, gate, params }) => {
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
    })),

    // AC-31: generate one-time local auth grant (RC-22, SB-29)
    webOnly(route('POST', `${G}/bridges/:id/local-auth-grant`, 'gate-admin', async ({ session, gate, params, body }) => {
      const owned = await requireActiveOwnedBridge(gate.phoneNumber, params.id);
      await bridges.consumeAdminWrite(session!.user, owned.id);
      const live = bridgeLinks.statusOf(owned.id);
      if (!live) throw dk.bridgeAdminFailure('offline');
      if (!live.features.includes('local_auth')) throw dk.bridgeAdminFailure('unsupported');

      const ttlRaw = body.ttlS !== undefined ? Number(body.ttlS) : 300;
      if (!Number.isFinite(ttlRaw) || ttlRaw < 30 || ttlRaw > 600) {
        throw dk.httpError('ttlS must be between 30 and 600 seconds.', 400);
      }
      const grant = dk.generateLocalAuthGrant(session!.user, ttlRaw);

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
        actor: session!.user,
        action: 'local_auth_grant_issued',
        detail: { grantId: grant.grantId, ttlS: grant.ttlS },
      });
      await dk.addEvent(store, gate.phoneNumber, {
        user: session!.user,
        action: 'bridge',
        summary: `Issued one-time local sign-in grant for bridge "${owned.name}" (${grant.ttlS} s TTL)`,
      });

      return [200, {
        grantId: grant.grantId,
        username: grant.username,
        password: grant.password,
        ttlS: grant.ttlS,
        expiresAt: grant.expiresAt,
      }];
    })),

    // AC-32: reveal offline break-glass local user (DB-6, DB-7, SB-28)
    webOnly(route('POST', `${G}/bridges/:id/local-user/reveal`, 'gate-admin', async ({ session, gate, params }) => {
      const owned = await requireActiveOwnedBridge(gate.phoneNumber, params.id);
      await bridges.consumeAdminWrite(session!.user, owned.id);
      if (bridgeLinks.isOnline(owned.id)) {
        return [409, { code: 'bridge_online', error: 'The bridge is online. Use a one-time local sign-in grant instead.' }];
      }
      const revealed = await dk.revealBreakGlassUser(store, owned.id, session!.user, gate.phoneNumber);
      await dk.addEvent(store, gate.phoneNumber, {
        user: session!.user,
        action: 'bridge',
        summary: `Revealed offline break-glass local user for bridge "${owned.name}" (generation ${revealed.generation})`,
      });
      return [200, {
        username: revealed.username,
        password: revealed.password,
        generation: revealed.generation,
        revealedAt: revealed.revealedAt,
      }];
    })),

    // AC-38: bridge security audit log (DB-7)
    webOnly(route('GET', `${G}/bridges/:id/audit`, 'gate-admin', async ({ session, gate, params, req }) => {
      const owned = await requireActiveOwnedBridge(gate.phoneNumber, params.id);
      await bridges.consumeAdminRead(session!.user);
      const q = (req.query && typeof req.query === 'object' ? req.query : {}) as Record<string, unknown>;
      const limit = q.limit !== undefined && q.limit !== '' ? Math.max(1, Math.min(200, Math.floor(Number(q.limit) || 50))) : 50;
      const beforeRaw = q.before ?? q.beforeId;
      const beforeId = beforeRaw !== undefined && beforeRaw !== '' ? Number(beforeRaw) : undefined;
      const entries = await dk.listBridgeAudit(store, owned.id, limit, beforeId);
      return [200, {
        entries,
        nextBefore: entries.length === limit ? entries[entries.length - 1]!.id : null,
      }];
    })),

    // AC-36: start bridge OTA update (RC-24, RC-26, SB-31, SB-34)
    webOnly(route('POST', `${G}/bridges/:id/ota/start`, 'gate-admin', async ({ session, gate, params, body }) => {
      const owned = await requireActiveOwnedBridge(gate.phoneNumber, params.id);
      await bridges.consumeAdminWrite(session!.user, owned.id);
      const live = bridgeLinks.statusOf(owned.id);
      if (!live) throw dk.bridgeAdminFailure('offline');
      if (!live.features.includes('ota')) throw dk.bridgeAdminFailure('unsupported');

      const releaseId = dk.validateReleaseId(body.releaseId);
      const release = await dk.getOtaRelease(store, releaseId);
      if (!release) throw dk.httpError('OTA release not found.', 404);

      const deviceVariant = live.boardVariant ?? owned.board_variant;
      dk.assertOtaVariantMatch(deviceVariant, release.boardVariant);
      if (live.boardVariant && owned.board_variant && live.boardVariant !== owned.board_variant) {
        throw new dk.BridgeOtaVariantMismatchError(owned.board_variant, release.boardVariant);
      }

      const otaToken = dk.issueOtaToken(owned.id, release.id);
      const payload = dk.buildOtaStartPayload(release, otaToken);

      bridges.otaTracker.markStarting(owned.id, release);
      await modules.jobs.withBridgeLock(owned.id, async () => {
        try {
          await bridgeLinks.adminCall(owned.id, 'ota_start', payload as unknown as Record<string, unknown>);
        } catch (err) {
          dk.revokeOtaTokensForDevice(owned.id);
          bridges.otaTracker.reset(owned.id);
          throw err;
        }
      });

      await dk.writeBridgeAudit(store, {
        deviceId: owned.id,
        gatePhone: gate.phoneNumber,
        actor: session!.user,
        action: 'ota_started',
        detail: { releaseId: release.id, version: release.version, boardVariant: release.boardVariant },
      });
      await dk.addEvent(store, gate.phoneNumber, {
        user: session!.user,
        action: 'bridge',
        summary: `Started firmware OTA ${release.version} (${release.boardVariant}) on bridge "${owned.name}"`,
      });

      return [202, {
        releaseId: release.id,
        version: release.version,
        boardVariant: release.boardVariant,
        status: 'starting',
      }];
    })),

    // AC-37: poll bridge OTA progress
    webOnly(route('GET', `${G}/bridges/:id/ota/status`, 'gate-admin', async ({ session, gate, params }) => {
      const owned = await requireActiveOwnedBridge(gate.phoneNumber, params.id);
      await bridges.consumeAdminRead(session!.user);
      let ota = bridges.otaTracker.get(owned.id);
      if (ota && ota.releaseId && (!ota.version || !ota.boardVariant)) {
        const rel = await dk.getOtaRelease(store, ota.releaseId).catch(() => null);
        if (rel) {
          ota = bridges.otaTracker.enrichRelease(owned.id, rel) ?? {
            ...ota,
            version: rel.version,
            boardVariant: rel.boardVariant,
          };
        }
      }
      return [200, { ota }];
    })),

    // AC-37: abort bridge OTA update (RC-25)
    webOnly(route('POST', `${G}/bridges/:id/ota/abort`, 'gate-admin', async ({ session, gate, params }) => {
      const owned = await requireActiveOwnedBridge(gate.phoneNumber, params.id);
      await bridges.consumeAdminWrite(session!.user, owned.id);
      const live = bridgeLinks.statusOf(owned.id);
      const current = bridges.otaTracker.get(owned.id);
      let aborted = true;
      if (live) {
        if (!live.features.includes('ota')) throw dk.bridgeAdminFailure('unsupported');
        try {
          const result = await modules.jobs.withBridgeLock(owned.id, () =>
            bridgeLinks.adminCall(owned.id, 'ota_abort', current?.releaseId ? { releaseId: current.releaseId } : {}),
          );
          aborted = result.aborted;
        } catch (err) {
          // If the bridge already has no active OTA (e.g. it rebooted after a stall),
          // still clear the server's stale otaTracker state so future OTAs aren't blocked.
          const msg = err instanceof Error ? err.message : String(err);
          if (!msg.includes('ota_not_active')) throw err;
          aborted = false;
        }
      } else if (!current || (current.state !== 'starting' && current.state !== 'downloading' && current.state !== 'verifying')) {
        throw dk.bridgeAdminFailure('offline');
      }
      dk.revokeOtaTokensForDevice(owned.id);
      bridges.otaTracker.markAborted(owned.id, current?.releaseId ?? null);

      await dk.writeBridgeAudit(store, {
        deviceId: owned.id,
        gatePhone: gate.phoneNumber,
        actor: session!.user,
        action: 'ota_aborted',
        detail: { ...(current?.releaseId && { releaseId: current.releaseId }) },
      });
      await dk.addEvent(store, gate.phoneNumber, {
        user: session!.user,
        action: 'bridge',
        summary: `Aborted firmware OTA on bridge "${owned.name}"`,
      });

      return [200, { aborted }];
    })),

    // AC-33: inspect console sign-in code (DB-8 or pending bridge)
    webOnly(route('GET', '/api/bridge/console-auth/:code', 'user', async ({ session, params }) => {
      ensureEnabled();
      if (await dk.isResidentOnlyUser(store, session.user)) {
        return [403, { error: 'Staff access is required to approve bridge console sign-in.' }];
      }
      const pendingChallenge = bridges.getPendingConsoleAuth(params.code);
      if (pendingChallenge) {
        return [200, {
          code: pendingChallenge.code,
          deviceId: pendingChallenge.deviceId,
          deviceName: null,
          boardVariant: pendingChallenge.pending?.boardVariant ?? null,
          linked: false,
          gatePhone: null,
          status: pendingChallenge.status,
          expiresAt: new Date(pendingChallenge.expiresAt).toISOString(),
        }];
      }
      const record = await dk.getConsoleAuth(store, params.code);
      if (!record) return [404, { error: 'Console sign-in code not found.' }];
      const device = await dk.getBridgeDevice(store, record.deviceId);
      if (!device) return [404, { error: 'Bridge not found.' }];
      if ((await dk.accessOf(store, device.gate_phone, session.user)) !== 'admin') {
        return [403, { error: 'Gate admin access is required to inspect this bridge console sign-in.' }];
      }
      const live = bridgeLinks.statusOf(record.deviceId);
      return [200, {
        code: record.code,
        deviceId: record.deviceId,
        deviceName: device.name,
        boardVariant: live?.boardVariant ?? device.board_variant ?? null,
        linked: true,
        gatePhone: device.gate_phone,
        status: record.status,
        expiresAt: record.expiresAt,
      }];
    })),

    // AC-33: approve or deny console sign-in code (with one-step unlinked claim, SB-30, SB-33)
    webOnly(route('POST', '/api/bridge/console-auth/:code/approve', 'user', async ({ session, params, body }) => {
      ensureEnabled();
      if (await dk.isResidentOnlyUser(store, session.user)) {
        return [403, { error: 'Staff access is required to approve bridge console sign-in.' }];
      }
      if (typeof body.approve !== 'boolean') {
        return [400, { error: 'Specify approve: true or approve: false.' }];
      }

      const pendingChallenge = bridges.getPendingConsoleAuth(params.code);
      if (pendingChallenge) {
        if (pendingChallenge.status === 'expired') {
          return [410, { error: 'Console sign-in code has expired.' }];
        }
        if (pendingChallenge.status !== 'pending') {
          return [409, { error: `Console sign-in code is already ${pendingChallenge.status}.` }];
        }
        if (!body.approve) {
          bridges.resolveConsoleAuthChallenge(pendingChallenge.code, { status: 'denied' });
          return [200, { status: 'denied', claimed: false, gatesSent: 0 }];
        }

        const allGates = await dk.userGates(store, session.user);
        const adminGates = allGates.filter((g) => g.role === 'admin');
        if (adminGates.length === 0) {
          return [403, { error: 'You must be an admin of at least one gate to claim a bridge.' }];
        }
        const selectedPhone = body.gatePhone ? dk.phoneDigits(String(body.gatePhone)) : adminGates[0]!.phoneNumber;
        if (!adminGates.some((g) => g.phoneNumber === selectedPhone)) {
          return [403, { error: 'You must be an admin of the selected gate.' }];
        }

        const snap = pendingChallenge.pending;
        if (!snap) {
          return [410, { error: 'Bridge disconnected before approval completed.' }];
        }

        const bridgeName = typeof body.name === 'string' && body.name.trim()
          ? parseBridgeName(body.name)
          : `Bridge ${dk.displayIdOf(snap.deviceId)}`;

        const row = await dk.registerBridgeDevice(store, {
          id: snap.deviceId,
          spkiBase64: snap.spkiBase64,
          name: bridgeName,
          owner: session.user,
          gatePhone: selectedPhone,
          boardVariant: snap.boardVariant,
          keySource: snap.keySource,
          firmware: snap.firmware,
        });
        bridges.promotePendingToRegistered(row.id, 'unassigned');

        const bgUser = await dk.ensureBreakGlassUser(store, row.id);
        await bridges.pushLocalUserSet(row.id, bgUser);

        const gates = await Promise.all(adminGates.map(async (g) => ({
          phone: g.phoneNumber,
          name: (await modules.context.siteNameOf(g.phoneNumber)) || g.phoneNumber,
          assigned: false,
        })));
        bridges.resolveConsoleAuthChallenge(pendingChallenge.code, {
          status: 'approved',
          user: session.user,
          gates,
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
      if (existing) {
        const existingDevice = await dk.getBridgeDevice(store, existing.deviceId);
        if (!existingDevice) return [404, { error: 'Bridge not found.' }];
        if ((await dk.accessOf(store, existingDevice.gate_phone, session.user)) !== 'admin') {
          return [403, { error: 'Gate admin access is required to approve this bridge console sign-in.' }];
        }
      }

      const record = body.approve
        ? await dk.approveConsoleAuth(store, params.code, session.user)
        : await dk.denyConsoleAuth(store, params.code, session.user);

      if (record.status === 'denied') {
        bridges.resolveConsoleAuthChallenge(record.code, { status: 'denied' });
        return [200, { status: 'denied', claimed: false, gatesSent: 0 }];
      }

      const allGates = await dk.userGates(store, session.user);
      const adminGates = allGates.filter((g) => g.role === 'admin');
      const device = await dk.getBridgeDevice(store, record.deviceId);
      const gates = await Promise.all(adminGates.map(async (g) => {
        const activeId = await gateBridgeId(g.phoneNumber);
        return {
          phone: g.phoneNumber,
          name: (await modules.context.siteNameOf(g.phoneNumber)) || g.phoneNumber,
          assigned: Boolean(device && activeId === device.id),
        };
      }));

      bridges.resolveConsoleAuthChallenge(record.code, {
        status: 'approved',
        user: session.user,
        gates,
      });

      await dk.writeBridgeAudit(store, {
        deviceId: record.deviceId,
        gatePhone: device?.gate_phone ?? null,
        actor: session.user,
        action: 'console_auth_approved',
        detail: { claimed: false, code: record.code },
      });

      return [200, { status: 'approved', claimed: false, gatesSent: gates.length }];
    })),

    // AC-34: bridge firmware OTA binary download (single-use otaToken, no redirects, Content-Length)
    route('GET', '/api/bridge/v1/ota/:releaseId', 'public', async ({ params, req, reply }) => {
      ensureEnabled();
      const releaseId = dk.validateReleaseId(params.releaseId);
      const auth = req.headers.authorization;
      const bearer = typeof auth === 'string' ? /^Bearer\s+(\S+)$/i.exec(auth) : null;
      const token = bearer ? bearer[1] : '';

      const consumed = dk.consumeOtaToken(token, releaseId);
      if (!consumed) {
        return [401, { error: 'Invalid or expired OTA token.' }];
      }

      const release = await dk.getOtaRelease(store, releaseId);
      if (!release) {
        return [404, { error: 'OTA release not found.' }];
      }

      const stat = await fs.promises.stat(release.filePath).catch(() => null);
      if (!stat || !stat.isFile()) {
        return [404, { error: 'OTA release artifact not found.' }];
      }

      reply
        .code(200)
        .header('Content-Type', 'application/octet-stream')
        .header('Content-Length', String(stat.size))
        .header('Cache-Control', 'no-store')
        .header('X-DKS-OTA-SHA256', release.sha256);
      return reply.send(fs.createReadStream(release.filePath));
    }),

    // GitHub OTA release check (authenticated non-resident; ?refresh=1 bypasses 5-min cache)
    webOnly(route('GET', '/api/bridge/ota-releases/github-latest', 'user', async ({ session, req }) => {
      ensureEnabled();
      if (await dk.isResidentOnlyUser(store, session.user)) {
        return [403, { error: 'Staff access is required to manage bridge OTA releases.' }];
      }
      const url = new URL(req.url, 'http://localhost');
      const refresh = url.searchParams.get('refresh') === '1';
      const latest = await dk.fetchGithubLatestBridgeRelease(store, { refresh });
      return [200, latest];
    })),

    // GitHub OTA release one-click pull (authenticated non-resident + STEP_UP; body { tag?, boardVariant? })
    webOnly(route('POST', '/api/bridge/ota-releases/github-import', 'user', async ({ session, body }) => {
      ensureEnabled();
      if (await dk.isResidentOnlyUser(store, session.user)) {
        return [403, { error: 'Staff access is required to manage bridge OTA releases.' }];
      }
      const tag = typeof body.tag === 'string' && body.tag.trim() ? body.tag.trim() : undefined;
      const boardVariant = body.boardVariant !== undefined && body.boardVariant !== null && body.boardVariant !== ''
        ? body.boardVariant
        : undefined;
      const result = await dk.importGithubBridgeRelease(store, session.user, {
        tag,
        boardVariant,
        mediaDir: modules.context.ROOT,
      });
      return [200, result];
    })),

    // GitHub merged firmware binary proxy for browser USB flasher (authenticated non-resident; optional ?tag=)
    webOnly(route('GET', '/api/bridge/ota-releases/github-merged/:variant', 'user', async ({ session, params, req, reply }) => {
      ensureEnabled();
      if (await dk.isResidentOnlyUser(store, session.user)) {
        return [403, { error: 'Staff access is required to manage bridge OTA releases.' }];
      }
      const url = new URL(req.url, 'http://localhost');
      const tagRaw = url.searchParams.get('tag');
      const tag = tagRaw && tagRaw.trim() ? tagRaw.trim() : undefined;
      const res = await dk.fetchGithubMergedBridgeBinary({
        variant: params.variant as dk.BridgeBoardVariant,
        tag,
      });
      reply
        .code(200)
        .header('Content-Type', 'application/octet-stream')
        .header('Content-Length', String(res.bytes.length))
        .header('Content-Disposition', `attachment; filename="dks-bridge-${res.variant}-merged.bin"`)
        .header('X-Bridge-Version', res.version)
        .header('X-Bridge-Variant', res.variant)
        .header('X-Bridge-Sha256', res.sha256)
        .header('Cache-Control', 'no-store')
        .header('Access-Control-Expose-Headers', 'X-Bridge-Version, X-Bridge-Variant, X-Bridge-Sha256, Content-Disposition');
      return reply.send(res.bytes);
    })),

    // GitHub app-only firmware binary proxy for browser USB-C App-Only (0x30000) & BLE OTA (?variant=...&version=...)
    webOnly(route('GET', `${G}/bridges/github-ota/app-bin`, 'gate-admin', async ({ req, reply }) => {
      ensureEnabled();
      const url = new URL(req.url, 'http://localhost');
      const variant = dk.parseBoardVariant(url.searchParams.get('variant'));
      const versionRaw = url.searchParams.get('version');
      const version = versionRaw && versionRaw.trim() ? versionRaw.trim() : undefined;
      const res = await dk.fetchGithubAppBridgeBinary(variant, version);
      const safeVer = res.version.replace(/[^A-Za-z0-9._-]/g, '_');
      reply
        .code(200)
        .header('Content-Type', 'application/octet-stream')
        .header('Content-Length', String(res.bytes.length))
        .header('Content-Disposition', `attachment; filename="dks-bridge-${res.boardVariant}-v${safeVer}.bin"`)
        .header('X-Bridge-Version', res.version)
        .header('X-Bridge-Variant', res.boardVariant)
        .header('X-Bridge-Sha256', res.sha256)
        .header('Cache-Control', 'no-store')
        .header('Access-Control-Expose-Headers', 'X-Bridge-Version, X-Bridge-Variant, X-Bridge-Sha256, Content-Disposition');
      return reply.send(res.bytes);
    })),

    // Download an already-imported server OTA release .bin to the browser for BLE / USB-C local OTA
    webOnly(route('GET', `${G}/bridges/ota/releases/:releaseId/bin`, 'gate-admin', async ({ params, reply }) => {
      ensureEnabled();
      const releaseId = dk.validateReleaseId(params.releaseId);
      const release = await dk.getOtaRelease(store, releaseId);
      if (!release) {
        return [404, { error: 'OTA release not found.' }];
      }
      const stat = await fs.promises.stat(release.filePath).catch(() => null);
      if (!stat || !stat.isFile()) {
        return [404, { error: 'OTA release artifact not found.' }];
      }
      const safeVer = release.version.replace(/[^A-Za-z0-9._-]/g, '_');
      reply
        .code(200)
        .header('Content-Type', 'application/octet-stream')
        .header('Content-Length', String(stat.size))
        .header('Content-Disposition', `attachment; filename="dks-bridge-${release.boardVariant}-v${safeVer}.bin"`)
        .header('X-Bridge-Version', release.version)
        .header('X-Bridge-Variant', release.boardVariant)
        .header('X-Bridge-Sha256', release.sha256)
        .header('Cache-Control', 'no-store')
        .header('Access-Control-Expose-Headers', 'X-Bridge-Version, X-Bridge-Variant, X-Bridge-Sha256, Content-Disposition');
      return reply.send(fs.createReadStream(release.filePath));
    })),

    // AC-35: list bridge OTA releases (optionally filtered by ?boardVariant=)
    webOnly(route('GET', '/api/admin/bridge-ota/releases', 'user', async ({ session, req }) => {
      ensureEnabled();
      const userGates = await dk.userGates(store, session.user);
      if (!userGates.some((g) => g.role === 'admin')) {
        return [403, { error: 'Gate admin access is required to manage bridge OTA releases.' }];
      }
      const q = (req.query && typeof req.query === 'object' ? req.query : {}) as Record<string, unknown>;
      const releases = await dk.listOtaReleases(store, { boardVariant: q.boardVariant });
      return [200, { releases }];
    })),

    // AC-35: upload a bridge OTA release (JSON base64 or raw binary + headers)
    webOnly(route('POST', '/api/admin/bridge-ota/releases', 'user', async ({ session, body, req }) => {
      ensureEnabled();
      const userGates = await dk.userGates(store, session.user);
      if (!userGates.some((g) => g.role === 'admin')) {
        return [403, { error: 'Gate admin access is required to manage bridge OTA releases.' }];
      }

      let binary: Buffer;
      let version: unknown;
      let boardVariant: unknown;
      let sha256: string | null | undefined;
      let notes: string | null | undefined;
      let pqSig: unknown;
      let id: string | undefined;

      if (Buffer.isBuffer(body.rawBinary)) {
        binary = body.rawBinary;
        version = req.headers['x-dks-ota-version'];
        boardVariant = req.headers['x-dks-ota-variant'];
        sha256 = typeof req.headers['x-dks-ota-sha256'] === 'string' ? req.headers['x-dks-ota-sha256'] : undefined;
        notes = typeof req.headers['x-dks-ota-notes'] === 'string' ? req.headers['x-dks-ota-notes'] : undefined;
        id = typeof req.headers['x-dks-ota-release-id'] === 'string' ? req.headers['x-dks-ota-release-id'] : undefined;
        if (typeof req.headers['x-dks-ota-pq-sig'] === 'string' && req.headers['x-dks-ota-pq-sig'].trim()) {
          try {
            pqSig = JSON.parse(req.headers['x-dks-ota-pq-sig']);
          } catch {
            throw new dk.BridgeOtaValidationError('x-dks-ota-pq-sig must be valid JSON.', 'bridge_ota_invalid_pq_sig', 'pqSig');
          }
        }
      } else {
        if (typeof body.binaryBase64 !== 'string' || !body.binaryBase64.trim()) {
          throw new dk.BridgeOtaValidationError('binaryBase64 must be a non-empty base64 string.', 'bridge_ota_invalid_binary', 'binaryBase64');
        }
        binary = Buffer.from(body.binaryBase64.trim(), 'base64');
        version = body.version;
        boardVariant = body.boardVariant;
        sha256 = typeof body.sha256 === 'string' ? body.sha256 : undefined;
        notes = typeof body.notes === 'string' ? body.notes : undefined;
        pqSig = body.pqSig;
        id = typeof body.id === 'string' ? body.id : undefined;
      }

      const release = await dk.createOtaRelease(store, {
        id,
        boardVariant,
        version,
        binary,
        sha256,
        pqSig,
        notes,
        uploadedBy: session.user,
        mediaDir: modules.context.ROOT,
      });

      return [201, { release }];
    }, { bodyLimit: 6 * 1024 * 1024 })),
  ];
}
