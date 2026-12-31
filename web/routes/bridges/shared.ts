/**
 * @module web/routes/bridges/shared
 *
 * Shared helpers, validators, and prechecks for bridge HTTP routes.
 */
import crypto from 'node:crypto';
import * as dk from '../../../index.ts';
import type { Modules } from '../../modules.ts';
import type { Gate } from '../../context.ts';

const DUMMY_SHA256 = Buffer.alloc(32);

export function parseBridgeName(raw: unknown): string {
  const name = typeof raw === 'string' ? raw.trim() : '';
  if (!name || name.length > 64) {
    throw dk.httpError('Enter a name for this bridge (1 to 64 characters).', 400);
  }
  return name;
}

export async function requireAnyGateAdmin(store: dk.Store, username: string) {
  const userGates = await dk.userGates(store, username);
  return userGates.filter((g) => g.role === 'admin');
}

export function parseIdentifySeconds(raw: unknown): number {
  return dk.optionalBodyInt(raw, 'seconds', 10, {
    min: 1,
    max: 60,
    message: 'Identify duration must be from 1 to 60 seconds.',
  });
}

function parseBridgeQueryInt(
  value: unknown,
  field: string,
  opts: dk.IntBounds & { fallback: number },
  message: string,
): number {
  try {
    return dk.queryInt(value, field, { ...opts, message });
  } catch {
    throw dk.bridgeAdminFailure('invalid_arg', { field, message });
  }
}

export function parseLogsQuery(query: unknown): { since: number; max: number } {
  const q = (query && typeof query === 'object' ? query : {}) as Record<string, unknown>;
  const since = parseBridgeQueryInt(
    q.since,
    'since',
    { fallback: 0, min: 0, max: 0xffffffff },
    'since must be a non-negative 32-bit integer.',
  );
  const max = parseBridgeQueryInt(
    q.max,
    'max',
    { fallback: 2048, min: 1, max: 2048 },
    'max must be from 1 to 2048.',
  );
  return { since, max };
}

export function summarizeAtCommands(commands: string[]): string {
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
    pending &&
    pending.features.includes('boot_button') &&
    pending.lastButtonAt !== null &&
    Date.now() - pending.lastButtonAt <= 120_000,
  );

  let canonicalCode: string | null = null;
  const rawClaim = input.claimCode;
  if (
    rawClaim !== undefined &&
    rawClaim !== null &&
    dk.bodyText(rawClaim, 'claimCode').trim() !== ''
  ) {
    canonicalCode = dk.normalizeClaimCode(rawClaim);
  } else if (!bootButtonActive) {
    return [
      400,
      {
        error:
          'Enter the 8-character claim code shown by the bridge (format XXXX-XXXX, Crockford Base32).',
      },
    ];
  }

  const claimAttempt = await bridges.consumeClaimAttempt(deviceId);
  if (!claimAttempt.allowed) {
    bridges.closePending(deviceId, dk.BRIDGE_CLOSE_CODES.PENDING_EXPIRED);
    return [
      429,
      { error: 'Too many incorrect claim codes for this bridge. Wait 15 minutes, then try again.' },
    ];
  }

  const existing = await dk.getBridgeDevice(store, deviceId);
  if (existing?.revoked_at) {
    return [
      409,
      {
        error:
          'This bridge was revoked. An admin of the gate that owns it can forget it; it can then be registered again.',
      },
    ];
  }
  if (existing) {
    return [
      409,
      {
        error:
          'This bridge is already registered to a gate. An admin of that gate must forget it first.',
      },
    ];
  }

  let matched: boolean;
  if (canonicalCode !== null) {
    const candidateBuf = Buffer.from(dk.claimCodeHashOf(deviceId, canonicalCode), 'hex');
    const expectedBuf = pending?.claimCodeHash
      ? Buffer.from(pending.claimCodeHash, 'hex')
      : DUMMY_SHA256;
    const equal = crypto.timingSafeEqual(candidateBuf, expectedBuf);
    matched = Boolean(pending && pending.claimCodeHash && equal);
  } else {
    matched = Boolean(pending && bootButtonActive);
  }

  if (!matched || !pending) {
    if (claimAttempt.isFifth) {
      bridges.closePending(deviceId, dk.BRIDGE_CLOSE_CODES.PENDING_EXPIRED);
      return [
        429,
        {
          error: 'Too many incorrect claim codes for this bridge. Wait 15 minutes, then try again.',
        },
      ];
    }
    return [
      409,
      {
        error:
          'This bridge is not ready to be registered or the claim code does not match. Make sure it is connected to this server and enter the 8-character claim code shown on its USB-C console or local setup page.',
      },
    ];
  }

  await bridges.resetClaimFailures(deviceId);
  return {
    id: deviceId,
    spkiBase64: pending.spkiBase64,
    name,
    boardVariant: pending.boardVariant,
    keySource: pending.keySource,
    firmware: pending.firmware,
  };
}

export async function bridgeGatePrecheck(
  modules: Modules,
  bridgeDevice: string | null | undefined,
  opts: { allowStartupGrace?: boolean } = {},
): Promise<[number, { error: string; code: string }] | null> {
  const { bridgeLinks, config, store } = modules.context;
  if (!config.transports.bridge.enabled) {
    return [403, { error: dk.BRIDGES_OFF, code: 'BRIDGES_OFF' }];
  }
  if (!bridgeDevice) {
    return [409, { error: dk.BRIDGE_NONE, code: 'BRIDGE_NONE' }];
  }
  const row = await dk.getBridgeDevice(store, bridgeDevice);
  if (!row) {
    return [409, { error: dk.BRIDGE_NONE, code: 'BRIDGE_NONE' }];
  }
  if (row.revoked_at !== null) {
    return [409, { error: dk.BRIDGE_REVOKED, code: 'BRIDGE_REVOKED' }];
  }
  const live = bridgeLinks.statusOf(bridgeDevice);
  if (
    live?.stickUpdate?.state === 'running' ||
    live?.radio === 'updating' ||
    live?.radio === 'replug_needed'
  ) {
    return [409, { error: dk.BRIDGE_IN_USE, code: 'BRIDGE_IN_USE' }];
  }
  if (!bridgeLinks.isOnline(bridgeDevice)) {
    if (opts.allowStartupGrace && modules.bridges.isInStartupGrace()) {
      return null;
    }
    return [503, { error: dk.BRIDGE_OFFLINE, code: 'BRIDGE_OFFLINE' }];
  }
  if (!bridgeLinks.isReady(bridgeDevice)) {
    return [503, { error: dk.BRIDGE_NOT_READY, code: 'BRIDGE_NOT_READY' }];
  }
  return null;
}

export function scanBridgeFilesForTrigger(files: dk.BoardFiles): dk.BridgeTriggerSection | null {
  const names = files['names.bin'];
  const phone = files['phone.bin'];
  const cards = files['cards.bin'];
  if (!Buffer.isBuffer(names) || !Buffer.isBuffer(phone) || !Buffer.isBuffer(cards)) return null;
  return dk.scanBridgeImageForTrigger(
    dk.packFullHttpBin({
      'names.bin': names,
      'phone.bin': phone,
      'cards.bin': cards,
    }),
  );
}

export function createBridgeRouteHelpers(modules: Modules) {
  const { bridgeLinks, config, gateEvents, store } = modules.context;
  const { bridges } = modules;
  const { jobStatusFor, publicJobFor, runningJobs } = modules.jobs;

  const ensureEnabled = () => {
    if (!config.transports.bridge.enabled) {
      throw dk.httpError(dk.BRIDGES_OFF, 403, 'BRIDGES_OFF');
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

  async function requireActiveOwnedBridge(
    phone: string,
    rawId: string,
  ): Promise<dk.BridgeDeviceRow> {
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
    const [rows, activeId] = await Promise.all([
      dk.listGateBridgeDevices(store, phone),
      gateBridgeId(phone),
    ]);
    return rows.map((row) =>
      dk.toBridgeDeviceInfo(row, bridgeLinks.statusOf(row.id), row.id === activeId),
    );
  }

  function identifyBridge(
    bridgeId: string,
    body: Record<string, unknown>,
  ): [number, Record<string, unknown>] {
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
    const running = runningJobs().find(
      (j) => j.phoneNumber === gate.phoneNumber || j.account === `bridge:${bridgeId}`,
    );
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
    return [
      200,
      {
        bridge: dk.toBridgeDeviceInfo(
          revoked,
          null,
          (await gateBridgeId(gate.phoneNumber)) === revoked.id,
        ),
      },
    ];
  }

  return {
    ensureEnabled,
    gateBridgeId,
    ownedBridge,
    requireActiveOwnedBridge,
    requireRadioAtFeature,
    errorCodeOf,
    gateBridgeInfos,
    identifyBridge,
    revokeBridge,
  };
}
export type BridgeRouteHelpers = ReturnType<typeof createBridgeRouteHelpers>;
