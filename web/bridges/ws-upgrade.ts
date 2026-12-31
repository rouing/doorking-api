/**
 * @module web/bridges/ws-upgrade
 *
 * WebSocket upgrade handler, challenge-response authentication, heartbeat, and device message dispatch.
 */
import crypto from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { RawData, WebSocket } from 'ws';
import * as dk from '../../index.ts';
import { logger } from '../../src/logging.ts';
import {
  AUTH_DEADLINE_MS,
  AUTH_HEADER_RE,
  INACTIVITY_TIMEOUT_MS,
  MAX_BINARY_OUTSIDE_SESSION_PER_MIN,
  MAX_LIVE_TOTAL,
  MAX_PENDING_PER_ADDR,
  MAX_PENDING_TOTAL,
  MAX_UNAUTH_PER_ADDR,
  MAX_UNAUTH_TOTAL,
  PENDING_MAX_TTL_MS,
  PENDING_TTL_MS,
  PING_INTERVAL_MS,
  TEXT_BURST,
  TEXT_RATE_PER_S,
  abortHandshake,
  addressKeyOf,
  bridgeHostOf,
  type BridgesDeps,
  type PendingBridgeDevice,
} from './helpers.ts';

import type { ConfigTrials } from './config-trial.ts';
import type { ConsoleAuth } from './console-auth.ts';
import type { BridgeHealth } from './health.ts';
import type { BridgeState } from './state.ts';

const rawDataToBuffer = (data: RawData): Buffer =>
  Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);

export function createWsUpgrade(
  deps: BridgesDeps,
  state: BridgeState,
  configTrialsMod: ConfigTrials,
  consoleAuth: ConsoleAuth,
  health: BridgeHealth,
) {
  const { bridgeLinks, config, logged, PUBLIC_HOST, store } = deps;
  const {
    allSockets,
    configTrials,
    evictOldestPending,
    isAuthRateLimited,
    lastConnectedAt,
    liveSockets,
    makeConnHandle,
    offlineAlertSent,
    offlineSince,
    otaTokens,
    otaTracker,
    pendingDevices,
    pingForDuplicate,
    recordAuthFailure,
    removePending,
    schedulePendingExpiry,
    unauthByAddr,
    upgradeLimiter,
    wss,
  } = state;
  const { checkTrialAfterReconnect, finalizeConfigTrial } = configTrialsMod;
  const {
    handleConsoleAuthStart,
    handleConsoleGateAssign,
    handleOtaRequest,
    syncBreakGlassOnHello,
  } = consoleAuth;
  const { maybeRecordAuthFailHistory, maybeRecordDupHistory, maybeSendRadioCommandModeAlert } =
    health;

  async function handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    let decrementUnauth = () => {};
    const onSocketError = (err: Error) => {
      logger('bridge').debug`Bridge upgrade socket error: ${err.message}`;
    };
    socket.on('error', onSocketError);

    try {
      const pathname = (req.url ?? '').split('?')[0];
      if (pathname !== dk.BRIDGE_WS_PATH) {
        abortHandshake(socket, 404, 'Not found');
        return;
      }

      if (state.isStopping() || !config.transports.bridge.enabled) {
        abortHandshake(socket, 503, 'Service unavailable');
        return;
      }

      const reqHost = bridgeHostOf(req.headers.host);
      const allowedHost = Boolean(
        reqHost &&
        ((PUBLIC_HOST && reqHost === bridgeHostOf(PUBLIC_HOST)) || deps.isPublicHost?.(reqHost)),
      );
      if (!allowedHost) {
        abortHandshake(socket, 403, 'Forbidden host');
        return;
      }

      const clientIp = dk.clientAddress(
        req.socket.remoteAddress,
        req.headers['x-forwarded-for'],
        config.server.trustProxy,
      );
      const addrKey = addressKeyOf(clientIp);

      try {
        await upgradeLimiter.consume(addrKey);
      } catch {
        abortHandshake(socket, 429, 'Too many requests');
        return;
      }

      if (await isAuthRateLimited(addrKey)) {
        abortHandshake(socket, 429, 'Too many requests');
        return;
      }

      if (
        (unauthByAddr.get(addrKey) ?? 0) >= MAX_UNAUTH_PER_ADDR ||
        state.getUnauthTotal() >= MAX_UNAUTH_TOTAL
      ) {
        abortHandshake(socket, 429, 'Too many requests');
        return;
      }

      const authHeader = req.headers.authorization;
      const match = typeof authHeader === 'string' ? AUTH_HEADER_RE.exec(authHeader) : null;
      const rawDeviceId = match?.[1];
      if (!rawDeviceId) {
        abortHandshake(socket, 400, 'Malformed Authorization header');
        return;
      }
      const headerDeviceId: string = rawDeviceId;

      state.incUnauthTotal();
      unauthByAddr.set(addrKey, (unauthByAddr.get(addrKey) ?? 0) + 1);
      let unauthCounted = true;
      decrementUnauth = () => {
        if (!unauthCounted) return;
        unauthCounted = false;
        state.decUnauthTotal();
        const cur = (unauthByAddr.get(addrKey) ?? 1) - 1;
        if (cur <= 0) unauthByAddr.delete(addrKey);
        else unauthByAddr.set(addrKey, cur);
      };

      socket.once('close', decrementUnauth);
      socket.once('error', decrementUnauth);
      wss.handleUpgrade(req, socket, head, (ws) => {
        socket.off('close', decrementUnauth);
        socket.off('error', decrementUnauth);

        const connectedHost = reqHost;

        const onWsError = (err: Error) => {
          logger('bridge').debug`Bridge WebSocket error (${headerDeviceId}): ${err.message}`;
        };
        ws.on('error', onWsError);
        socket.off('error', onSocketError);

        if (state.isStopping()) {
          decrementUnauth();
          ws.close(dk.BRIDGE_CLOSE_CODES.SERVICE_RESTART);
          return;
        }

        allSockets.add(ws);
        logger('bridge')
          .debug`Bridge upgrade from ${addrKey} device=${headerDeviceId} ua=${String(req.headers['user-agent'] ?? '')}`;

        const nonce = crypto.randomBytes(32).toString('base64url');
        let welcomed = false;
        let authInFlight = false;
        let authFailed = false;
        let connHandle: dk.BridgeConnectionHandle | null = null;
        let loggedInvalidMsg = false;
        let loggedPendingId = false;

        let pingTimer: ReturnType<typeof setInterval> | null = null;
        let inactivityTimer: ReturnType<typeof setTimeout> | null = null;

        // Per-connection text rate limiter (10/s, burst 20)
        let textTokens = TEXT_BURST;
        let lastTextRefillAt = Date.now();

        // Per-connection binary outside-session counter (64 KiB/min)
        let binaryWindowStart = Date.now();
        let binaryBytesInWindow = 0;

        const resetInactivity = (): ReturnType<typeof setTimeout> => {
          clearTimeout(inactivityTimer ?? undefined);
          const timer = setTimeout(() => {
            ws.terminate();
          }, INACTIVITY_TIMEOUT_MS);
          if (typeof timer.unref === 'function') timer.unref();
          inactivityTimer = timer;
          return timer;
        };

        const closeSocket = (code: number, reason?: string): void => {
          if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) {
            try {
              ws.close(code, reason);
            } catch {
              ws.terminate();
            }
          }
        };

        const closePreAuth = (code: number, reason?: string): void => {
          if (authFailed || welcomed) return;
          authFailed = true;
          clearTimeout(authTimer);
          closeSocket(code, reason);
        };

        const failAuth = (): void => {
          if (authFailed || welcomed) return;
          authFailed = true;
          clearTimeout(authTimer);
          void recordAuthFailure(addrKey).finally(() => {
            closeSocket(dk.BRIDGE_CLOSE_CODES.AUTH_FAILED);
          });
        };

        const authTimer = setTimeout(() => {
          if (!welcomed) failAuth();
        }, AUTH_DEADLINE_MS);
        if (typeof authTimer.unref === 'function') authTimer.unref();

        ws.on('pong', () => {
          if (welcomed) resetInactivity();
        });

        ws.on('close', () => {
          allSockets.delete(ws);
          clearTimeout(authTimer);
          if (pingTimer) clearInterval(pingTimer);
          if (inactivityTimer) clearTimeout(inactivityTimer);
          decrementUnauth();
          if (liveSockets.get(headerDeviceId) === ws) {
            liveSockets.delete(headerDeviceId);
            lastConnectedAt.set(headerDeviceId, Date.now());
            offlineSince.set(headerDeviceId, Date.now());
            otaTokens.revokeForDevice(headerDeviceId);
            bridgeLinks.detach(headerDeviceId, connHandle ?? undefined);
          } else {
            removePending(headerDeviceId, ws);
          }
        });

        try {
          ws.send(
            JSON.stringify({
              type: 'challenge',
              v: 1,
              nonce,
              serverTime: new Date().toISOString(),
            }),
          );
        } catch {
          ws.terminate();
          return;
        }

        ws.on('message', (data, isBinary) => {
          if (authFailed) return;
          if (!welcomed) {
            if (isBinary) {
              failAuth();
              return;
            }
            const raw = rawDataToBuffer(data).toString('utf8');
            if (Buffer.byteLength(raw, 'utf8') > dk.BRIDGE_MAX_TEXT_BYTES) {
              closePreAuth(dk.BRIDGE_CLOSE_CODES.MESSAGE_TOO_BIG);
              return;
            }
            const parsed = dk.parseDeviceMessage(raw);
            if (parsed.kind !== 'auth' || authInFlight) {
              failAuth();
              return;
            }
            authInFlight = true;
            void handleAuth(parsed.msg);
            return;
          }

          resetInactivity();

          if (isBinary) {
            const buf = rawDataToBuffer(data);
            if (
              liveSockets.get(headerDeviceId) === ws &&
              bridgeLinks.handleBinary(headerDeviceId, buf, connHandle ?? undefined)
            ) {
              return;
            }
            // Outside an active session: drop and enforce 64 KiB/min cap (`SB-9`)
            const size = buf.length;
            const now = Date.now();
            if (now - binaryWindowStart >= 60_000) {
              binaryWindowStart = now;
              binaryBytesInWindow = 0;
            }
            binaryBytesInWindow += size;
            if (binaryBytesInWindow > MAX_BINARY_OUTSIDE_SESSION_PER_MIN) {
              ws.close(dk.BRIDGE_CLOSE_CODES.POLICY_VIOLATION);
            }
            return;
          }

          // Text message rate limit (`SB-14`: 10/s, burst 20)
          const now = Date.now();
          const elapsedS = Math.max(0, (now - lastTextRefillAt) / 1000);
          textTokens = Math.min(TEXT_BURST, textTokens + elapsedS * TEXT_RATE_PER_S);
          lastTextRefillAt = now;
          if (textTokens < 1) {
            ws.close(dk.BRIDGE_CLOSE_CODES.POLICY_VIOLATION);
            return;
          }
          textTokens -= 1;

          const raw = rawDataToBuffer(data).toString('utf8');
          if (Buffer.byteLength(raw, 'utf8') > dk.BRIDGE_MAX_TEXT_BYTES) {
            ws.close(dk.BRIDGE_CLOSE_CODES.MESSAGE_TOO_BIG);
            return;
          }

          const parsed = dk.parseDeviceMessage(raw);
          if (parsed.kind === 'invalid') {
            if (!loggedInvalidMsg) {
              loggedInvalidMsg = true;
              logger('bridge').warn`Bridge ${headerDeviceId}: ignored invalid message`;
            }
            return;
          }
          if (parsed.kind === 'unknown') return;
          if (parsed.kind === 'auth') {
            ws.close(dk.BRIDGE_CLOSE_CODES.AUTH_FAILED);
            return;
          }

          if (liveSockets.get(headerDeviceId) === ws) {
            handleRegisteredMessage(headerDeviceId, parsed);
          } else {
            handlePendingMessage(headerDeviceId, parsed);
          }
        });

        async function handleAuth(authMsg: dk.AuthMsg): Promise<void> {
          try {
            const verified = dk.verifyBridgeAuth(authMsg, {
              host: reqHost,
              nonce,
              headerDeviceId,
            });
            if (!verified.ok) {
              if (authFailed) return;
              authFailed = true;
              clearTimeout(authTimer);
              await recordAuthFailure(addrKey);
              logger('bridge').warn`Bridge ${headerDeviceId} auth failed (${verified.reason})`;
              closeSocket(dk.BRIDGE_CLOSE_CODES.AUTH_FAILED);
              return;
            }

            let row: Awaited<ReturnType<typeof dk.getBridgeDevice>>;
            try {
              row = await dk.getBridgeDevice(store, verified.deviceId);
            } catch (err) {
              logger('bridge')
                .warn`Bridge ${verified.deviceId} DB lookup failed: ${(err as Error).message}`;
              closePreAuth(dk.BRIDGE_CLOSE_CODES.TRY_AGAIN_LATER);
              return;
            }
            if (authFailed || ws.readyState !== ws.OPEN || state.isStopping()) {
              if (state.isStopping()) closePreAuth(dk.BRIDGE_CLOSE_CODES.SERVICE_RESTART);
              return;
            }

            if (row) {
              if (row.revoked_at !== null) {
                closePreAuth(dk.BRIDGE_CLOSE_CODES.REVOKED);
                return;
              }
              if (verified.spkiBase64 !== row.public_key_spki) {
                if (authFailed) return;
                authFailed = true;
                clearTimeout(authTimer);
                await recordAuthFailure(addrKey);
                await maybeRecordAuthFailHistory(verified.deviceId, row.gate_phone);
                logger('bridge').warn`Bridge ${verified.deviceId} presented wrong public key`;
                closeSocket(dk.BRIDGE_CLOSE_CODES.AUTH_FAILED);
                return;
              }

              const existingLive = liveSockets.get(verified.deviceId);
              if (existingLive && existingLive !== ws) {
                const freshRow = await replaceExistingLive(
                  verified.deviceId,
                  row.gate_phone,
                  existingLive,
                );
                if (!freshRow) return;
                row = freshRow;
              }

              if (authFailed || ws.readyState !== ws.OPEN) return;
              if (liveSockets.has(verified.deviceId)) {
                closePreAuth(dk.BRIDGE_CLOSE_CODES.ALREADY_CONNECTED, 'REPLACED');
                return;
              }
              if (bridgeLinks.onlineCount() >= MAX_LIVE_TOTAL) {
                closePreAuth(dk.BRIDGE_CLOSE_CODES.TRY_AGAIN_LATER);
                return;
              }

              welcomed = true;
              clearTimeout(authTimer);
              decrementUnauth();
              const connectedSince = new Date().toISOString();
              connHandle = makeConnHandle(ws, connectedSince);
              liveSockets.set(verified.deviceId, ws);
              bridgeLinks.attach(verified.deviceId, connHandle);

              const prevOfflineSince = offlineSince.get(verified.deviceId);
              offlineSince.delete(verified.deviceId);
              if (offlineAlertSent.delete(verified.deviceId) && prevOfflineSince !== undefined) {
                const mins = Math.max(1, Math.round((Date.now() - prevOfflineSince) / 60_000));
                await dk
                  .addEvent(store, row.gate_phone, {
                    user: 'app',
                    action: 'bridge',
                    summary: `Bridge device back online after ${mins} min`,
                  })
                  .catch(logged('bridge', 'Back online history failed'));
              }

              if (ws.readyState !== ws.OPEN || state.isStopping()) {
                if (state.isStopping() && ws.readyState === ws.OPEN)
                  ws.close(dk.BRIDGE_CLOSE_CODES.SERVICE_RESTART);
                return;
              }

              try {
                ws.send(JSON.stringify({ type: 'welcome', v: 1, state: 'assigned', pingSec: 30 }));
              } catch {
                ws.terminate();
                return;
              }
              otaTracker.markRebooted(verified.deviceId);
              const pendingTrial = configTrials.get(verified.deviceId);
              if (
                pendingTrial &&
                pendingTrial.status === 'pending' &&
                connHandle !== pendingTrial.connAtStart
              ) {
                pendingTrial.reconnected = true;
              }
              startHeartbeat();
              return;
            }

            // Pending device (`AD-7`, `SB-14`)
            const existingPending = pendingDevices.get(verified.deviceId);
            if (existingPending && existingPending.ws !== ws) {
              const oldAlive = await pingForDuplicate(existingPending.ws);
              if (authFailed || ws.readyState !== ws.OPEN || state.isStopping()) {
                if (state.isStopping()) closePreAuth(dk.BRIDGE_CLOSE_CODES.SERVICE_RESTART);
                return;
              }
              if (
                liveSockets.has(verified.deviceId) ||
                (pendingDevices.has(verified.deviceId) &&
                  pendingDevices.get(verified.deviceId) !== existingPending)
              ) {
                closePreAuth(dk.BRIDGE_CLOSE_CODES.ALREADY_CONNECTED);
                return;
              }
              if (pendingDevices.get(verified.deviceId) === existingPending) {
                if (oldAlive) {
                  closePreAuth(dk.BRIDGE_CLOSE_CODES.ALREADY_CONNECTED);
                  return;
                }
                removePending(verified.deviceId, existingPending.ws);
                try {
                  existingPending.ws.close(dk.BRIDGE_CLOSE_CODES.REPLACED);
                } catch {
                  existingPending.ws.terminate();
                }
              }
            }

            if (authFailed || ws.readyState !== ws.OPEN) return;
            let perAddrCount = 0;
            for (const p of pendingDevices.values()) {
              if (p.addrKey === addrKey) perAddrCount += 1;
            }
            if (perAddrCount >= MAX_PENDING_PER_ADDR) {
              if (!evictOldestPending(addrKey)) {
                closePreAuth(dk.BRIDGE_CLOSE_CODES.TRY_AGAIN_LATER);
                return;
              }
            }
            if (pendingDevices.size >= MAX_PENDING_TOTAL) {
              if (!evictOldestPending()) {
                closePreAuth(dk.BRIDGE_CLOSE_CODES.TRY_AGAIN_LATER);
                return;
              }
            }

            welcomed = true;
            clearTimeout(authTimer);
            decrementUnauth();

            if (!loggedPendingId) {
              loggedPendingId = true;
              logger('bridge').info`Pending bridge connected: ${verified.deviceId}`;
            }

            const now = Date.now();
            const timers = startHeartbeat();
            const pendingEntry: PendingBridgeDevice = {
              deviceId: verified.deviceId,
              spkiBase64: verified.spkiBase64,
              addrKey,
              ws,
              authAt: now,
              expiresAt: now + PENDING_TTL_MS,
              boardVariant: null,
              chipRev: null,
              keySource: null,
              firmware: null,
              features: [],
              linked: false,
              claimCodeHash: null,
              lastButtonAt: null,
              hasActiveConsoleAuth: false,
              pingTimer: timers.pingTimer,
              inactivityTimer: timers.inactivityTimer,
              expiryTimer: undefined,
              onPromoted: (handle) => {
                connHandle = handle;
              },
            };
            pendingDevices.set(verified.deviceId, pendingEntry);
            schedulePendingExpiry(pendingEntry);

            try {
              ws.send(JSON.stringify({ type: 'welcome', v: 1, state: 'pending', pingSec: 30 }));
            } catch {
              ws.terminate();
            }
          } catch (err) {
            logger('bridge').warn`Bridge ${headerDeviceId} auth error: ${(err as Error).message}`;
            if (!welcomed) closePreAuth(1011);
            else closeSocket(1011);
          }
        }

        async function replaceExistingLive(
          deviceId: string,
          gatePhone: string,
          existingLive: WebSocket,
        ): Promise<dk.BridgeDeviceRow | null> {
          await maybeRecordDupHistory(deviceId, gatePhone);
          const oldAlive = await pingForDuplicate(existingLive);
          if (authFailed || ws.readyState !== ws.OPEN || state.isStopping()) {
            if (state.isStopping()) closePreAuth(dk.BRIDGE_CLOSE_CODES.SERVICE_RESTART);
            return null;
          }
          const currentLive = liveSockets.get(deviceId);
          if (currentLive !== undefined && currentLive !== existingLive) {
            closePreAuth(dk.BRIDGE_CLOSE_CODES.ALREADY_CONNECTED, 'REPLACED');
            return null;
          }
          if (oldAlive && currentLive === existingLive) {
            closePreAuth(dk.BRIDGE_CLOSE_CODES.ALREADY_CONNECTED);
            return null;
          }
          if (currentLive === existingLive) {
            const oldHandle = bridgeLinks.connectionOf(deviceId);
            if (oldHandle) bridgeLinks.detach(deviceId, oldHandle);
            liveSockets.delete(deviceId);
            try {
              existingLive.close(dk.BRIDGE_CLOSE_CODES.REPLACED);
            } catch {
              existingLive.terminate();
            }
          }
          try {
            const freshRow = await dk.getBridgeDevice(store, deviceId);
            if (authFailed || ws.readyState !== ws.OPEN || state.isStopping()) {
              if (state.isStopping()) closePreAuth(dk.BRIDGE_CLOSE_CODES.SERVICE_RESTART);
              return null;
            }
            if (!freshRow || freshRow.revoked_at !== null) {
              closePreAuth(dk.BRIDGE_CLOSE_CODES.REVOKED);
              return null;
            }
            return freshRow;
          } catch (err) {
            logger('bridge').warn`Bridge ${deviceId} DB re-check failed: ${(err as Error).message}`;
            closePreAuth(dk.BRIDGE_CLOSE_CODES.TRY_AGAIN_LATER);
            return null;
          }
        }

        function startHeartbeat(): {
          pingTimer: ReturnType<typeof setInterval>;
          inactivityTimer: ReturnType<typeof setTimeout>;
        } {
          const ping = setInterval(() => {
            if (ws.readyState === ws.OPEN) {
              ws.ping();
            }
          }, PING_INTERVAL_MS);
          if (typeof ping.unref === 'function') ping.unref();
          pingTimer = ping;
          const inactivity = resetInactivity();
          return { pingTimer: ping, inactivityTimer: inactivity };
        }

        function handleRegisteredMessage(
          deviceId: string,
          parsed: Exclude<dk.ParsedDeviceMsg, { kind: 'auth' | 'invalid' | 'unknown' }>,
        ): void {
          if (parsed.kind === 'admin_result') {
            const { radioChangedToUnknown } = bridgeLinks.handleAdminResult(
              deviceId,
              parsed.msg,
              connHandle ?? undefined,
            );
            if (radioChangedToUnknown) {
              void maybeSendRadioCommandModeAlert(deviceId);
            }
            return;
          }

          if (parsed.kind === 'hello') {
            bridgeLinks.updateHello(deviceId, parsed.msg, connHandle ?? undefined);
            void syncBreakGlassOnHello(
              deviceId,
              parsed.msg.localUserGen,
              parsed.msg.features,
            ).catch(logged('bridge', 'Break-glass hello sync failed'));
            void dk
              .syncBridgeHardwareIdentity(store, deviceId, {
                boardVariant: parsed.msg.boardVariant,
                keySource: parsed.msg.keySource,
                firmware: parsed.msg.firmware,
              })
              .then(async (sync) => {
                if (sync.mismatch) {
                  logger('bridge')
                    .warn`Bridge ${deviceId} reported boardVariant=${sync.reportedVariant} vs stored=${sync.storedVariant}`;
                  const row = await dk.getBridgeDevice(store, deviceId).catch(() => null);
                  if (row?.gate_phone) {
                    await dk.addEvent(store, row.gate_phone, {
                      user: 'app',
                      action: 'bridge',
                      summary: `Bridge device ${dk.displayIdOf(deviceId)} reported a different board variant (${sync.reportedVariant} vs stored ${sync.storedVariant})`,
                    });
                  }
                }
              })
              .catch(logged('bridge', 'Sync bridge hardware identity failed'));
            void dk
              .touchBridgeSeen(store, deviceId, parsed.msg.firmware)
              .catch(logged('bridge', 'Touch bridge seen failed'));
            const trial = configTrials.get(deviceId);
            if (trial && trial.status === 'pending' && connHandle !== trial.connAtStart) {
              trial.reconnected = true;
              void checkTrialAfterReconnect(deviceId);
            }
            return;
          }

          if (parsed.kind === 'status') {
            const { radioChangedToUnknown } = bridgeLinks.updateStatus(
              deviceId,
              parsed.msg,
              connHandle ?? undefined,
            );
            if (radioChangedToUnknown) {
              void maybeSendRadioCommandModeAlert(deviceId);
            }
            const trial = configTrials.get(deviceId);
            if (trial && trial.status === 'pending' && connHandle !== trial.connAtStart) {
              const rawLastChange = (parsed.msg as { lastChange?: unknown }).lastChange;
              if (rawLastChange === 'committed') {
                void finalizeConfigTrial(deviceId, 'committed');
              } else if (rawLastChange === 'reverted') {
                void finalizeConfigTrial(
                  deviceId,
                  'reverted',
                  'Bridge network change reverted after 300 s without reaching the server',
                );
              } else if (trial.reconnected && !trial.checkingStatus) {
                void checkTrialAfterReconnect(deviceId);
              }
            }
            return;
          }

          if (parsed.kind === 'session_ack') {
            bridgeLinks.handleSessionAck(deviceId, parsed.msg, connHandle ?? undefined);
            return;
          }

          if (parsed.kind === 'credit') {
            bridgeLinks.handleCredit(deviceId, parsed.msg, connHandle ?? undefined);
            return;
          }

          if (parsed.kind === 'error') {
            if (
              parsed.msg.code === 'serial_unavailable' ||
              parsed.msg.code === 'usb_disconnected'
            ) {
              bridgeLinks.markSerialUnavailable(deviceId, false);
            } else if (parsed.msg.code === 'radio_command_mode') {
              const becameUnknown = bridgeLinks.markSerialUnavailable(deviceId, true);
              if (becameUnknown) {
                void maybeSendRadioCommandModeAlert(deviceId);
              }
            }
            bridgeLinks.handleError(deviceId, parsed.msg.code, connHandle ?? undefined);
            return;
          }

          if (parsed.kind === 'console_auth_start') {
            void handleConsoleAuthStart(
              deviceId,
              parsed.msg.id,
              false,
              addrKey,
              connectedHost,
            ).catch(logged('bridge', 'Console auth start failed'));
            return;
          }

          if (parsed.kind === 'console_gate_assign') {
            void handleConsoleGateAssign(deviceId, parsed.msg.id, parsed.msg.gatePhone).catch(
              logged('bridge', 'Console gate assign failed'),
            );
            return;
          }

          if (parsed.kind === 'ota_request') {
            void handleOtaRequest(deviceId, parsed.msg.version).catch(
              logged('bridge', 'Console OTA request failed'),
            );
            return;
          }

          if (parsed.kind === 'ota_progress') {
            otaTracker.handleProgress(deviceId, parsed.msg);
            return;
          }

          if (parsed.kind === 'ota_result') {
            const otaStatus = otaTracker.handleResult(deviceId, parsed.msg);
            if (!parsed.msg.ok || !parsed.msg.restarting) {
              otaTokens.revokeForDevice(deviceId);
            }
            void (async () => {
              const row = await dk.getBridgeDevice(store, deviceId).catch(() => null);
              const action = parsed.msg.ok
                ? 'ota_completed'
                : otaStatus.state === 'aborted'
                  ? 'ota_aborted'
                  : 'ota_failed';
              await dk.writeBridgeAudit(store, {
                deviceId,
                gatePhone: row?.gate_phone ?? null,
                action,
                detail: {
                  releaseId: parsed.msg.releaseId,
                  ok: parsed.msg.ok,
                  ...(parsed.msg.error && { error: parsed.msg.error }),
                  ...(parsed.msg.restarting !== undefined && { restarting: parsed.msg.restarting }),
                },
              });
              if (row?.gate_phone) {
                await dk.addEvent(store, row.gate_phone, {
                  user: 'app',
                  action: 'bridge',
                  summary: parsed.msg.ok
                    ? `Bridge firmware OTA (${parsed.msg.releaseId}) succeeded${parsed.msg.restarting ? ' (restarting)' : ''}`
                    : `Bridge firmware OTA (${parsed.msg.releaseId}) failed: ${parsed.msg.error || 'unknown error'}`,
                });
              }
            })().catch(logged('bridge', 'OTA result audit failed'));
          }
        }

        function handlePendingMessage(
          deviceId: string,
          parsed: Exclude<dk.ParsedDeviceMsg, { kind: 'auth' | 'invalid' | 'unknown' }>,
        ): void {
          const entry = pendingDevices.get(deviceId);
          if (!entry || entry.ws !== ws) return;

          if (parsed.kind === 'hello') {
            entry.boardVariant = parsed.msg.boardVariant;
            entry.chipRev = parsed.msg.chipRev;
            entry.keySource = parsed.msg.keySource;
            entry.firmware = parsed.msg.firmware;
            entry.features = [...parsed.msg.features];
            entry.linked = parsed.msg.linked;
            entry.claimCodeHash = parsed.msg.linked
              ? null
              : (parsed.msg.claimCodeHash ?? entry.claimCodeHash);
            return;
          }

          if (parsed.kind === 'console_auth_start') {
            void handleConsoleAuthStart(
              deviceId,
              parsed.msg.id,
              true,
              addrKey,
              connectedHost,
            ).catch(logged('bridge', 'Pending console auth start failed'));
            return;
          }

          if (parsed.kind === 'button') {
            if (entry.features.includes('boot_button')) {
              const now = Date.now();
              entry.lastButtonAt = now;
              entry.expiresAt = Math.min(entry.authAt + PENDING_MAX_TTL_MS, now + PENDING_TTL_MS);
              schedulePendingExpiry(entry);
            }
          }
        }
      });
    } catch (err) {
      socket.off('close', decrementUnauth);
      socket.off('error', decrementUnauth);
      decrementUnauth();
      logger('bridge').debug`Bridge handleUpgrade failed: ${(err as Error).message}`;
      abortHandshake(socket, 400, 'Upgrade failed');
    }
  }

  return { handleUpgrade };
}
