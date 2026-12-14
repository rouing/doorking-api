/**
 * @module web/routes/bridges
 *
 * Serial Bridge WebSocket fallback (`AC-1`), gate-owned bridge management (`AC-2`..`AC-6`, `AC-10`),
 * and active-bridge management (`AC-7`..`AC-10`, `AC-17`, `AC-39`).
 */
import crypto from 'node:crypto';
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
  if (existing?.gate_phone) {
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
  ];
}
