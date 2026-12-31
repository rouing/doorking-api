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
  type PendingBridgeSnapshot,
} from './helpers.ts';
import type { BridgeState } from './state.ts';

export function createConsoleAuth(deps: BridgesDeps, state: BridgeState) {
  const { bridgeLinks, logged, PUBLIC_HOST, store } = deps;
  const {
    consoleSessions,
    getPending,
    otaRequestLimiter,
    otaTracker,
    pendingConsoleAuthAddrLimiter,
    pendingConsoleAuthLimiter,
    pendingDevices,
    pushState,
    registeredConsoleAuthLimiter,
    schedulePendingExpiry,
  } = state;

  function challengeUrl(hostOverride?: string | null): string {
    const host = bridgeHostOf(hostOverride) || bridgeHostOf(PUBLIC_HOST);
    return host ? `https://${host}/approve` : '/approve';
  }

  function formatConsoleCode(code: string): string {
    return `${code.slice(0, 4)}-${code.slice(4)}`;
  }

  async function pushLocalUserSet(
    deviceId: string,
    record: dk.BreakGlassUserRecord,
  ): Promise<void> {
    if (!bridgeLinks.isOnline(deviceId)) return;
    try {
      await bridgeLinks.adminCall(deviceId, 'local_user_set', {
        username: record.username,
        saltB64: record.saltB64,
        verifierB64: record.verifierB64,
        generation: record.generation,
      });
    } catch (err) {
      logger('bridge')
        .warn`Bridge ${deviceId} local_user_set RPC failed: ${(err as Error).message}`;
    }
  }

  async function syncBreakGlassOnHello(
    deviceId: string,
    localUserGen: number,
    features: string[],
  ): Promise<void> {
    if (!features.includes('local_auth')) return;
    let record = await dk.ensureBreakGlassUser(store, deviceId);
    if (record.pendingReroll) {
      record = await dk.rerollBreakGlassUser(store, deviceId);
      const row = await dk
        .getBridgeDevice(store, deviceId)
        .catch(logged('bridge', 'Bridge lookup failed during break-glass rotation'));
      if (row?.gate_phone) {
        await dk
          .addEvent(store, row.gate_phone, {
            user: 'app',
            action: 'bridge',
            summary: `Rotated break-glass local user for bridge ${dk.displayIdOf(deviceId)} (generation ${record.generation})`,
          })
          .catch(logged('bridge', 'Break-glass rotation history failed'));
      }
      await pushLocalUserSet(deviceId, record);
      return;
    }
    if (localUserGen !== record.generation) {
      await pushLocalUserSet(deviceId, record);
    }
  }

  async function getPendingConsoleAuth(
    rawCode: string,
  ): Promise<(dk.ConsoleAuthRecord & { pending: PendingBridgeSnapshot | null }) | null> {
    const record = await dk.getConsoleAuth(store, rawCode);
    if (!record) return null;
    const pending = getPending(record.deviceId);
    if (!pending) return null;
    return { ...record, pending };
  }

  function sendToBridgeOrPending(deviceId: string, msg: Record<string, unknown>): boolean {
    if (bridgeLinks.sendControl(deviceId, msg)) return true;
    const pending = pendingDevices.get(deviceId);
    if (pending && pending.ws.readyState === pending.ws.OPEN) {
      try {
        pending.ws.send(JSON.stringify(msg));
        return true;
      } catch (err) {
        logger('bridge').warn`Bridge ${deviceId} pending ws.send failed: ${(err as Error).message}`;
        return false;
      }
    }
    return false;
  }

  async function resolveConsoleAuthChallenge(
    rawCode: string,
    opts: {
      status: 'approved' | 'denied';
      user?: string;
      gates?: Array<{ phone: string; name: string; assigned: boolean }>;
      deviceId?: string;
      requestId?: number | null;
      strongAuth?: boolean;
    },
  ): Promise<{ sent: boolean; deviceId: string | null }> {
    const code = dk.normalizeConsoleCode(rawCode);
    if (!code) return { sent: false, deviceId: null };
    let deviceId = opts.deviceId ?? null;
    let requestId = opts.requestId ?? null;
    if (!deviceId || requestId === null) {
      const record = await dk.getConsoleAuth(store, code);
      if (!record) return { sent: false, deviceId: null };
      deviceId = record.deviceId;
      requestId = record.requestId;
    }
    if (opts.status === 'approved' && opts.user) {
      consoleSessions.set(deviceId, {
        user: opts.user,
        expiresAt: Date.now() + CONSOLE_AUTH_TTL_MS,
        strongAuth: opts.strongAuth === true,
      });
    }
    const sent = sendToBridgeOrPending(deviceId, {
      type: 'console_auth_result',
      id: requestId ?? 0,
      status: opts.status,
      ...(opts.user !== undefined && { user: opts.user }),
      ...(opts.gates !== undefined && { gates: opts.gates }),
    });
    const pending = pendingDevices.get(deviceId);
    if (pending) pending.hasActiveConsoleAuth = false;
    return { sent, deviceId };
  }

  async function handleConsoleAuthStart(
    deviceId: string,
    requestId: number,
    isPending: boolean,
    addrKey: string,
    connectedHost?: string,
  ): Promise<void> {
    if (isPending) {
      const now = Date.now();
      const pending = pendingDevices.get(deviceId);
      if (!pending) return;
      const active = await dk.one<{ code: string }>(
        store,
        `SELECT code FROM bridge_console_auth
          WHERE device_id = $1 AND status = 'pending' AND expires_at > NOW()
          LIMIT 1`,
        [deviceId],
      );
      if (active) {
        sendToBridgeOrPending(deviceId, {
          type: 'console_auth_result',
          id: requestId,
          status: 'denied',
        });
        return;
      }
      try {
        await pendingConsoleAuthLimiter.consume(deviceId);
        await pendingConsoleAuthAddrLimiter.consume(addrKey);
      } catch {
        sendToBridgeOrPending(deviceId, {
          type: 'console_auth_result',
          id: requestId,
          status: 'denied',
        });
        return;
      }
      const ttlS = CONSOLE_AUTH_TTL_MS / 1000;
      const record = await dk.createConsoleAuth(store, deviceId, ttlS, requestId);
      pending.hasActiveConsoleAuth = true;
      pending.expiresAt = Math.min(pending.authAt + PENDING_MAX_TTL_MS, now + PENDING_TTL_MS);
      schedulePendingExpiry(pending);
      sendToBridgeOrPending(deviceId, {
        type: 'console_auth_challenge',
        id: requestId,
        code: formatConsoleCode(record.code),
        url: challengeUrl(connectedHost),
        expiresInS: ttlS,
      });
      return;
    }

    try {
      await registeredConsoleAuthLimiter.consume(deviceId);
    } catch {
      sendToBridgeOrPending(deviceId, {
        type: 'console_auth_result',
        id: requestId,
        status: 'denied',
      });
      return;
    }

    const ttlS = CONSOLE_AUTH_TTL_MS / 1000;
    const record = await dk.createConsoleAuth(store, deviceId, ttlS, requestId);
    sendToBridgeOrPending(deviceId, {
      type: 'console_auth_challenge',
      id: requestId,
      code: formatConsoleCode(record.code),
      url: challengeUrl(connectedHost),
      expiresInS: ttlS,
    });
  }

  async function handleConsoleGateAssign(
    deviceId: string,
    requestId: number,
    rawGatePhone: string,
  ): Promise<void> {
    const authSession = consoleSessions.get(deviceId);
    if (!authSession || Date.now() >= authSession.expiresAt) {
      sendToBridgeOrPending(deviceId, {
        type: 'console_gate_assign_result',
        id: requestId,
        ok: false,
        error: 'not_authenticated',
      });
      return;
    }
    const gatePhone = dk.phoneDigits(rawGatePhone);
    const [rec, targetRole] = await Promise.all([
      dk.getGate(store, gatePhone),
      dk.accessOf(store, gatePhone, authSession.user),
    ]);
    if (!rec || targetRole !== 'admin') {
      sendToBridgeOrPending(deviceId, {
        type: 'console_gate_assign_result',
        id: requestId,
        ok: false,
        error: 'forbidden',
      });
      return;
    }
    if (deps.isDeleting?.(gatePhone)) {
      sendToBridgeOrPending(deviceId, {
        type: 'console_gate_assign_result',
        id: requestId,
        ok: false,
        error: 'busy',
      });
      return;
    }
    // H-06: require strong step-up proof for console-initiated assignment to a requireStrongAdmin gate.
    const targetPrefs = await deps.prefsOf(gatePhone);
    const hasStrongConsoleAuth = 'strongAuth' in authSession && Boolean(authSession.strongAuth);
    if (targetPrefs.requireStrongAdmin === true && !hasStrongConsoleAuth) {
      sendToBridgeOrPending(deviceId, {
        type: 'console_gate_assign_result',
        id: requestId,
        ok: false,
        error: 'strong_auth_required',
      });
      return;
    }
    try {
      dk.checkConnTypeForFamily('serial_bridge', rec.systemFamily);
    } catch {
      sendToBridgeOrPending(deviceId, {
        type: 'console_gate_assign_result',
        id: requestId,
        ok: false,
        error: 'unsupported_family',
      });
      return;
    }

    const preBridge = await dk.getBridgeDevice(store, deviceId);
    if (!preBridge || preBridge.revoked_at !== null) {
      sendToBridgeOrPending(deviceId, {
        type: 'console_gate_assign_result',
        id: requestId,
        ok: false,
        error: 'revoked',
      });
      return;
    }
    const sourceRec =
      preBridge.gate_phone !== gatePhone ? await dk.getGate(store, preBridge.gate_phone) : null;
    const sourceGate = sourceRec ? deps.asGate(sourceRec, 'admin', authSession.user) : undefined;
    type ConsoleAssignResult =
      | {
          ok: true;
          name: string;
          updated: dk.GateRecord;
          sourceUpdated: dk.GateRecord | null;
        }
      | { ok: false; error: string };
    const targetGate = deps.asGate(rec, 'admin', authSession.user);
    let outcome: ConsoleAssignResult;
    try {
      outcome = await deps.runGateConnectionChange<ConsoleAssignResult>(
        targetGate,
        async () => {
          const txResult = await dk.transaction(store, async (tx): Promise<ConsoleAssignResult> => {
            // Global lock order: managed_gates in ascending phone order before any bridge_devices lock or write.
            const lockPhones =
              sourceGate && sourceGate.phoneNumber !== gatePhone
                ? [sourceGate.phoneNumber, gatePhone].sort()
                : [gatePhone];
            await dk.all(
              tx,
              'SELECT 1 FROM managed_gates WHERE phone = ANY($1::text[]) ORDER BY phone FOR UPDATE',
              [lockPhones],
            );
            if (deps.isDeleting?.(gatePhone)) {
              return { ok: false, error: 'busy' };
            }
            const row = await dk.getBridgeDevice(tx, deviceId);
            if (!row || row.revoked_at !== null) {
              return { ok: false, error: 'revoked' };
            }
            // Revalidate ownership under the claimed gate keys so an unclaimed source gate is never detached.
            if (
              row.gate_phone !== gatePhone &&
              (!sourceGate || row.gate_phone !== sourceGate.phoneNumber)
            ) {
              return { ok: false, error: 'busy' };
            }
            const [ownerRole, txTargetRole] = await Promise.all([
              dk.accessOf(tx, row.gate_phone, authSession.user),
              dk.accessOf(tx, gatePhone, authSession.user),
            ]);
            if (ownerRole !== 'admin' || txTargetRole !== 'admin') {
              return { ok: false, error: 'forbidden' };
            }
            let sourceUpdated: dk.GateRecord | null = null;
            if (sourceGate && row.gate_phone === sourceGate.phoneNumber) {
              if (deps.isDeleting?.(sourceGate.phoneNumber)) {
                return { ok: false, error: 'busy' };
              }
              const detached = await dk.one<{ phone: string }>(
                tx,
                'UPDATE managed_gates SET bridge_device = NULL WHERE phone = $1 AND bridge_device = $2 RETURNING phone',
                [sourceGate.phoneNumber, deviceId],
              );
              await dk.run(tx, 'UPDATE bridge_devices SET gate_phone = $2 WHERE id = $1', [
                deviceId,
                gatePhone,
              ]);
              if (detached) {
                sourceUpdated = await dk.getGate(tx, sourceGate.phoneNumber);
              }
            }
            const updated = await dk.updateGateLogin(
              tx,
              gatePhone,
              {
                connType: 'serial_bridge',
                bridgeDevice: deviceId,
              },
              { actor: authSession.user },
            );
            return { ok: true, name: row.name, updated, sourceUpdated };
          });
          if (!txResult.ok) return { committed: false, value: txResult };
          return {
            committed: true,
            value: txResult,
            saved: txResult.updated,
            clearJob: true,
            emitGate: true,
            emitStatus: true,
            ...(sourceGate &&
              txResult.sourceUpdated && {
                otherGate: {
                  gate: sourceGate,
                  saved: txResult.sourceUpdated,
                  clearJob: true,
                  emitGate: true,
                  emitStatus: true,
                },
              }),
          };
        },
        sourceGate ? { alsoGate: sourceGate } : undefined,
      );
    } catch (err) {
      const status =
        err && typeof err === 'object' && 'status' in err ? Number(err.status) : undefined;
      if (status === 409) {
        sendToBridgeOrPending(deviceId, {
          type: 'console_gate_assign_result',
          id: requestId,
          ok: false,
          error: 'busy',
        });
        return;
      }
      throw err;
    }

    if (!outcome.ok) {
      sendToBridgeOrPending(deviceId, {
        type: 'console_gate_assign_result',
        id: requestId,
        ok: false,
        error: outcome.error,
      });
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
    sendToBridgeOrPending(deviceId, {
      type: 'console_gate_assign_result',
      id: requestId,
      ok: true,
    });
  }

  async function handleOtaRequest(deviceId: string, rawVersion: string): Promise<void> {
    try {
      await otaRequestLimiter.consume(deviceId);
    } catch {
      sendToBridgeOrPending(deviceId, {
        type: 'ota_request_ack',
        ok: false,
        error: 'rate_limited',
      });
      return;
    }

    const live = bridgeLinks.statusOf(deviceId);
    const currentOta = otaTracker.get(deviceId);
    const otaActive = Boolean(
      currentOta &&
      (currentOta.state === 'starting' ||
        currentOta.state === 'downloading' ||
        currentOta.state === 'verifying' ||
        currentOta.state === 'rebooting'),
    );
    if (
      bridgeLinks.hasActiveSession(deviceId) ||
      bridgeLinks.isBridgeAdminInFlight(deviceId) ||
      live?.stickUpdate?.state === 'running' ||
      otaActive
    ) {
      sendToBridgeOrPending(deviceId, { type: 'ota_request_ack', ok: false, error: 'busy' });
      return;
    }

    if (!live || !live.features.includes('ota')) {
      sendToBridgeOrPending(deviceId, { type: 'ota_request_ack', ok: false, error: 'unsupported' });
      return;
    }

    const row = await dk
      .getBridgeDevice(store, deviceId)
      .catch(logged('bridge', 'Bridge lookup failed during OTA request'));
    const boardVariant = live.boardVariant ?? row?.board_variant ?? null;
    if (!boardVariant) {
      sendToBridgeOrPending(deviceId, {
        type: 'ota_request_ack',
        ok: false,
        error: 'release_not_found',
      });
      return;
    }

    const mediaDir = deps.ROOT ?? path.resolve(import.meta.dirname, '..');
    const release = await dk.resolveBridgeOtaRelease(store, {
      boardVariant,
      version: rawVersion,
      gatePhone: row?.gate_phone ?? null,
      mediaDir,
      fetchImpl: deps.otaFetch,
    });
    if (!release) {
      sendToBridgeOrPending(deviceId, {
        type: 'ota_request_ack',
        ok: false,
        error: 'release_not_found',
      });
      return;
    }

    // Re-check busy/OTA state and issue token/markStarting inside withBridgeLock (DM-04/A-6, A-12).
    const runStart = async (): Promise<boolean> => {
      const liveNow = bridgeLinks.statusOf(deviceId);
      const otaNow = otaTracker.get(deviceId);
      const busyNow = Boolean(
        bridgeLinks.hasActiveSession(deviceId) ||
        bridgeLinks.isBridgeAdminInFlight(deviceId) ||
        liveNow?.stickUpdate?.state === 'running' ||
        (otaNow &&
          (otaNow.state === 'starting' ||
            otaNow.state === 'downloading' ||
            otaNow.state === 'verifying' ||
            otaNow.state === 'rebooting')),
      );
      if (busyNow) {
        sendToBridgeOrPending(deviceId, { type: 'ota_request_ack', ok: false, error: 'busy' });
        return false;
      }
      const otaToken = state.otaTokens.issue(deviceId, release.id, row?.gate_phone ?? null);
      const payload = dk.buildOtaStartPayload(release, otaToken);
      otaTracker.markStarting(deviceId, release);
      sendToBridgeOrPending(deviceId, {
        type: 'ota_request_ack',
        ok: true,
        version: release.version,
        releaseId: release.id,
      });
      try {
        await bridgeLinks.adminCall(
          deviceId,
          'ota_start',
          payload as unknown as Record<string, unknown>,
        );
      } catch (err) {
        state.otaTokens.revokeForDevice(deviceId);
        otaTracker.reset(deviceId);
        logger('bridge')
          .warn`Bridge ${deviceId} console ota_start failed: ${(err as Error).message}`;
        return false;
      }
      return true;
    };

    try {
      const started = await deps.withBridgeLock(deviceId, runStart);
      if (!started) return;
    } catch {
      sendToBridgeOrPending(deviceId, { type: 'ota_request_ack', ok: false, error: 'busy' });
      return;
    }

    await dk.writeBridgeAudit(store, {
      deviceId,
      gatePhone: row?.gate_phone ?? null,
      actor: 'bridge_console',
      action: 'ota_start',
      detail: {
        releaseId: release.id,
        version: release.version,
        boardVariant: release.boardVariant,
      },
    });
  }

  return {
    challengeUrl,
    formatConsoleCode,
    pushLocalUserSet,
    syncBreakGlassOnHello,
    getPendingConsoleAuth,
    sendToBridgeOrPending,
    resolveConsoleAuthChallenge,
    handleConsoleAuthStart,
    handleConsoleGateAssign,
    handleOtaRequest,
  };
}
export type ConsoleAuth = ReturnType<typeof createConsoleAuth>;
