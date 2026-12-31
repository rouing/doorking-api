/**
 * @module web/bridges
 *
 * WebSocket upgrade handler (`SB-13`), rate limiters (`SB-14`, `SB-33`),
 * authentication & duplicate-connection resolution (`DC-4`..`DC-9`, `DC-27`),
 * pending device registry (`AD-7`), and offline alerting (`SB-15`..`SB-17`).
 */
import { createConfigTrials } from './bridges/config-trial.ts';
import { createConsoleAuth } from './bridges/console-auth.ts';
import { createBridgeHealth } from './bridges/health.ts';
import type { BridgesDeps } from './bridges/helpers.ts';
import { createBridgeState } from './bridges/state.ts';
import { createWsUpgrade } from './bridges/ws-upgrade.ts';

export {
  addressKeyOf,
  bridgeHostOf,
  type ConfigTrialStatus,
  type PendingBridgeDevice,
  type PendingBridgeInfo,
  type PendingBridgeSnapshot,
} from './bridges/helpers.ts';

export function createBridges(deps: BridgesDeps) {
  const state = createBridgeState(deps);
  const configTrials = createConfigTrials(deps, state);
  const consoleAuth = createConsoleAuth(deps, state);
  const health = createBridgeHealth(deps, state);
  const { handleUpgrade } = createWsUpgrade(deps, state, configTrials, consoleAuth, health);

  return {
    handleUpgrade,
    beginStop: health.beginStop,
    closeAll: health.closeAll,
    checkOffline: health.checkOffline,
    getUnauthTotal: state.getUnauthTotal,
    getPending: state.getPending,
    getPendingInfo: state.getPendingInfo,
    closePending: state.closePending,
    promotePendingToRegistered: state.promotePendingToRegistered,
    disconnectLive: state.disconnectLive,
    revokeLive: state.revokeLive,
    pushState: state.pushState,
    pushLocalUserSet: consoleAuth.pushLocalUserSet,
    otaTracker: state.otaTracker,
    getPendingConsoleAuth: consoleAuth.getPendingConsoleAuth,
    resolveConsoleAuthChallenge: consoleAuth.resolveConsoleAuthChallenge,
    consumeClaimAttempt: state.consumeClaimAttempt,
    resetClaimFailures: state.resetClaimFailures,
    consumeUserRegistration: state.consumeUserRegistration,
    consumeAdminRead: state.consumeAdminRead,
    consumeAdminWrite: state.consumeAdminWrite,
    startConfigTrial: configTrials.startConfigTrial,
    getConfigTrial: configTrials.getConfigTrial,
    clearConfigTrial: configTrials.clearConfigTrial,
    otaTokens: state.otaTokens,
    isInStartupGrace: state.isInStartupGrace,
    wasRecentlyConnected: state.wasRecentlyConnected,
    pendingCount: () => state.pendingDevices.size,
  };
}
