/**
 * @module web/bridges/console-auth
 *
 * Break-glass local user sync, console sign-in challenges, console gate assignment, and device OTA requests.
 */
import path from 'node:path';
import * as dk from '../../index.ts';
import { logger } from '../../src/logging.ts';
import {
  CONSOLE_AUTH_TTL_MS,
  PENDING_MAX_TTL_MS,
  PENDING_TTL_MS,
  bridgeHostOf,
  type BridgesDeps,
  type ConsoleChallengeEntry,
  type PendingBridgeSnapshot,
} from './helpers.ts';
import type { BridgeState } from './state.ts';

export function createConsoleAuth(deps: BridgesDeps, state: BridgeState) {
  const { bridgeLinks, logged, PUBLIC_HOST, store } = deps;
  const {
    consoleChallenges, consoleSessions, getPending, otaRequestLimiter, otaTracker,
    pendingConsoleAuthAddrLimiter, pendingConsoleAuthLimiter, pendingDevices, pushState,
    registeredConsoleAuthLimiter, schedulePendingExpiry,
  } = state;

  function challengeUrl(hostOverride?: string | null): string {
    const host = bridgeHostOf(hostOverride) || bridgeHostOf(PUBLIC_HOST);
    return host ? `https://${host}/approve` : '/approve';
  }

  function formatConsoleCode(code: string): string {
    return `${code.slice(0, 4)}-${code.slice(4)}`;
  }

  async function pushLocalUserSet(deviceId: string, record: dk.BreakGlassUserRecord): Promise<void> {
    if (!bridgeLinks.isOnline(deviceId)) return;
    try {
      await bridgeLinks.adminCall(deviceId, 'local_user_set', {
        username: record.username,
        saltB64: record.saltB64,
        verifierB64: record.verifierB64,
        generation: record.generation,
      });
    } catch {
      // Bridge may not support local_auth or disconnected; next hello will retry.
    }
  }

  async function syncBreakGlassOnHello(deviceId: string, localUserGen: number, features: string[]): Promise<void> {
    if (!features.includes('local_auth')) return;
    let record = await dk.ensureBreakGlassUser(store, deviceId);
    if (record.pendingReroll) {
      record = await dk.rerollBreakGlassUser(store, deviceId);
      const row = await dk.getBridgeDevice(store, deviceId).catch(() => null);
      if (row?.gate_phone) {
        await dk.addEvent(store, row.gate_phone, {
          user: 'app',
          action: 'bridge',
          summary: `Rotated break-glass local user for bridge ${dk.displayIdOf(deviceId)} (generation ${record.generation})`,
        }).catch(logged('bridge', 'Break-glass rotation history failed'));
      }
      await pushLocalUserSet(deviceId, record);
      return;
    }
    if (localUserGen !== record.generation) {
      await pushLocalUserSet(deviceId, record);
    }
  }

  function getPendingConsoleAuth(rawCode: string): (ConsoleChallengeEntry & { pending: PendingBridgeSnapshot | null }) | null {
    const code = dk.normalizeConsoleCode(rawCode);
    if (!code) return null;
    const entry = consoleChallenges.get(code);
    if (!entry || !entry.isPending) return null;
    if (entry.status === 'pending' && Date.now() >= entry.expiresAt) {
      entry.status = 'expired';
    }
    return { ...entry, pending: getPending(entry.deviceId) };
  }

  function sendToBridgeOrPending(deviceId: string, msg: Record<string, unknown>): boolean {
    if (bridgeLinks.sendControl(deviceId, msg)) return true;
    const pending = pendingDevices.get(deviceId);
    if (pending && pending.ws.readyState === pending.ws.OPEN) {
      try {
        pending.ws.send(JSON.stringify(msg));
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  function resolveConsoleAuthChallenge(
    rawCode: string,
    opts: {
      status: 'approved' | 'denied';
      user?: string;
      gates?: Array<{ phone: string; name: string; assigned: boolean }>;
    },
  ): { sent: boolean; deviceId: string | null } {
    const code = dk.normalizeConsoleCode(rawCode);
    if (!code) return { sent: false, deviceId: null };
    const entry = consoleChallenges.get(code);
    if (!entry) return { sent: false, deviceId: null };
    entry.status = opts.status;
    if (opts.status === 'approved' && opts.user) {
      consoleSessions.set(entry.deviceId, {
        user: opts.user,
        expiresAt: Date.now() + CONSOLE_AUTH_TTL_MS,
      });
    }
    const sent = sendToBridgeOrPending(entry.deviceId, {
      type: 'console_auth_result',
      id: entry.requestId,
      status: opts.status,
      ...(opts.user !== undefined && { user: opts.user }),
      ...(opts.gates !== undefined && { gates: opts.gates }),
    });
    if (entry.isPending) {
      const pending = pendingDevices.get(entry.deviceId);
      if (pending) pending.hasActiveConsoleAuth = false;
    }
    consoleChallenges.delete(code);
    return { sent, deviceId: entry.deviceId };
  }

  async function handleConsoleAuthStart(
    deviceId: string,
    requestId: number,
    isPending: boolean,
    addrKey: string,
    connectedHost?: string,
  ): Promise<void> {
    const now = Date.now();
    for (const [k, ch] of consoleChallenges) {
      if (now >= ch.expiresAt) consoleChallenges.delete(k);
    }

    if (isPending) {
      const pending = pendingDevices.get(deviceId);
      if (!pending) return;
      for (const ch of consoleChallenges.values()) {
        if (ch.isPending && ch.deviceId === deviceId && ch.status === 'pending' && now < ch.expiresAt) {
          sendToBridgeOrPending(deviceId, { type: 'console_auth_result', id: requestId, status: 'denied' });
          return;
        }
      }
      try {
        await pendingConsoleAuthLimiter.consume(deviceId);
        await pendingConsoleAuthAddrLimiter.consume(addrKey);
      } catch {
        sendToBridgeOrPending(deviceId, { type: 'console_auth_result', id: requestId, status: 'denied' });
        return;
      }
      let code = dk.generateConsoleCode();
      while (consoleChallenges.has(code)) code = dk.generateConsoleCode();
      consoleChallenges.set(code, {
        code,
        deviceId,
        requestId,
        isPending: true,
        expiresAt: now + CONSOLE_AUTH_TTL_MS,
        status: 'pending',
      });
      pending.hasActiveConsoleAuth = true;
      pending.expiresAt = Math.min(pending.authAt + PENDING_MAX_TTL_MS, now + PENDING_TTL_MS);
      schedulePendingExpiry(pending);
      sendToBridgeOrPending(deviceId, {
        type: 'console_auth_challenge',
        id: requestId,
        code: formatConsoleCode(code),
        url: challengeUrl(connectedHost),
        expiresInS: 300,
      });
      return;
    }

    try {
      await registeredConsoleAuthLimiter.consume(deviceId);
    } catch {
      sendToBridgeOrPending(deviceId, { type: 'console_auth_result', id: requestId, status: 'denied' });
      return;
    }

    const record = await dk.createConsoleAuth(store, deviceId, 300);
    consoleChallenges.set(record.code, {
      code: record.code,
      deviceId,
      requestId,
      isPending: false,
      expiresAt: Date.parse(record.expiresAt),
      status: 'pending',
    });
    sendToBridgeOrPending(deviceId, {
      type: 'console_auth_challenge',
      id: requestId,
      code: formatConsoleCode(record.code),
      url: challengeUrl(connectedHost),
      expiresInS: 300,
    });
  }

  async function handleConsoleGateAssign(deviceId: string, requestId: number, rawGatePhone: string): Promise<void> {
    const authSession = consoleSessions.get(deviceId);
    if (!authSession || Date.now() >= authSession.expiresAt) {
      sendToBridgeOrPending(deviceId, { type: 'console_gate_assign_result', id: requestId, ok: false, error: 'not_authenticated' });
      return;
    }
    const gatePhone = dk.phoneDigits(rawGatePhone);
    const [rec, targetRole] = await Promise.all([
      dk.getGate(store, gatePhone),
      dk.accessOf(store, gatePhone, authSession.user),
    ]);
    if (!rec || targetRole !== 'admin') {
      sendToBridgeOrPending(deviceId, { type: 'console_gate_assign_result', id: requestId, ok: false, error: 'forbidden' });
      return;
    }
    try {
      dk.checkConnTypeForFamily('serial_bridge', rec.systemFamily);
    } catch {
      sendToBridgeOrPending(deviceId, { type: 'console_gate_assign_result', id: requestId, ok: false, error: 'unsupported_family' });
      return;
    }

    const outcome = await dk.transaction(store, async (tx): Promise<{ ok: true; name: string } | { ok: false; error: string }> => {
      const row = await dk.getBridgeDevice(tx, deviceId);
      if (!row || row.revoked_at !== null) {
        return { ok: false, error: 'revoked' };
      }
      const [ownerRole, txTargetRole] = await Promise.all([
        dk.accessOf(tx, row.gate_phone, authSession.user),
        dk.accessOf(tx, gatePhone, authSession.user),
      ]);
      if (ownerRole !== 'admin' || txTargetRole !== 'admin') {
        return { ok: false, error: 'forbidden' };
      }
      if (row.gate_phone !== gatePhone) {
        await dk.run(
          tx,
          'UPDATE managed_gates SET bridge_device = NULL WHERE phone = $1 AND bridge_device = $2',
          [row.gate_phone, deviceId],
        );
        await dk.run(tx, 'UPDATE bridge_devices SET gate_phone = $2 WHERE id = $1', [deviceId, gatePhone]);
      }
      await dk.updateGateLogin(tx, gatePhone, { connType: 'serial_bridge', bridgeDevice: deviceId });
      return { ok: true, name: row.name };
    });

    if (!outcome.ok) {
      sendToBridgeOrPending(deviceId, { type: 'console_gate_assign_result', id: requestId, ok: false, error: outcome.error });
      return;
    }

    pushState(deviceId, 'assigned');
    await dk.writeBridgeAudit(store, {
      deviceId,
      gatePhone,
      actor: authSession.user,
      action: 'console_gate_assigned',
      detail: { gatePhone },
    });
    await dk.addEvent(store, gatePhone, {
      user: authSession.user,
      action: 'bridge',
      summary: `Assigned bridge device "${outcome.name}" (${dk.displayIdOf(deviceId)}) via console sign-in`,
    });
    sendToBridgeOrPending(deviceId, { type: 'console_gate_assign_result', id: requestId, ok: true });
  }

  async function handleOtaRequest(deviceId: string, rawVersion: string): Promise<void> {
    try {
      await otaRequestLimiter.consume(deviceId);
    } catch {
      sendToBridgeOrPending(deviceId, { type: 'ota_request_ack', ok: false, error: 'rate_limited' });
      return;
    }

    const live = bridgeLinks.statusOf(deviceId);
    const currentOta = otaTracker.get(deviceId);
    const otaActive = Boolean(
      currentOta && (
        currentOta.state === 'starting'
        || currentOta.state === 'downloading'
        || currentOta.state === 'verifying'
        || currentOta.state === 'rebooting'
      ),
    );
    if (
      bridgeLinks.hasActiveSession(deviceId)
      || bridgeLinks.isBridgeAdminInFlight(deviceId)
      || live?.stickUpdate?.state === 'running'
      || otaActive
    ) {
      sendToBridgeOrPending(deviceId, { type: 'ota_request_ack', ok: false, error: 'busy' });
      return;
    }

    if (!live || !live.features.includes('ota')) {
      sendToBridgeOrPending(deviceId, { type: 'ota_request_ack', ok: false, error: 'unsupported' });
      return;
    }

    const row = await dk.getBridgeDevice(store, deviceId).catch(() => null);
    const boardVariant = live.boardVariant ?? row?.board_variant ?? null;
    if (!boardVariant) {
      sendToBridgeOrPending(deviceId, { type: 'ota_request_ack', ok: false, error: 'release_not_found' });
      return;
    }

    const mediaDir = deps.ROOT ?? path.resolve(import.meta.dirname, '..');
    const release = await dk.resolveBridgeOtaRelease(store, {
      boardVariant,
      version: rawVersion,
      mediaDir,
      fetchImpl: deps.otaFetch,
    });
    if (!release) {
      sendToBridgeOrPending(deviceId, { type: 'ota_request_ack', ok: false, error: 'release_not_found' });
      return;
    }

    const otaToken = dk.issueOtaToken(deviceId, release.id);
    const payload = dk.buildOtaStartPayload(release, otaToken);
    otaTracker.markStarting(deviceId, release);
    sendToBridgeOrPending(deviceId, {
      type: 'ota_request_ack',
      ok: true,
      version: release.version,
      releaseId: release.id,
    });

    try {
      await bridgeLinks.adminCall(deviceId, 'ota_start', payload as unknown as Record<string, unknown>);
    } catch (err) {
      dk.revokeOtaTokensForDevice(deviceId);
      otaTracker.reset(deviceId);
      logger('bridge').warn`Bridge ${deviceId} console ota_start failed: ${(err as Error).message}`;
      return;
    }

    await dk.writeBridgeAudit(store, {
      deviceId,
      gatePhone: row?.gate_phone ?? null,
      actor: 'bridge_console',
      action: 'ota_start',
      detail: { releaseId: release.id, version: release.version, boardVariant: release.boardVariant },
    });
  }

  return {
    challengeUrl, formatConsoleCode, pushLocalUserSet, syncBreakGlassOnHello,
    getPendingConsoleAuth, sendToBridgeOrPending, resolveConsoleAuthChallenge,
    handleConsoleAuthStart, handleConsoleGateAssign, handleOtaRequest,
  };
}
export type ConsoleAuth = ReturnType<typeof createConsoleAuth>;
