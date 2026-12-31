/**
 * @module web/jobs
 *
 * Gate connections (one at a time per DKS account: DKS Cloud refuses a second session on the same login; gates on
 * different logins run at the same time): pulls, sends, login checks, relay calls and scheduled transfers.
 */
import { createLockManager, type LockManager } from './jobs/lock-manager.ts';
import { createScheduler } from './jobs/scheduler.ts';
import { createTransfers } from './jobs/transfers.ts';
import type { JobsDeps } from './jobs/transfers-core.ts';

export {
  decodeStrictBase64,
  REVERT_SEND_RUNNING_TEXT,
  sanitizeClientLine,
  sanitizeClientLog,
} from './jobs/helpers.ts';
export type { AccountHold } from './jobs/lock-manager.ts';

/**
 * Create jobs.
 *
 * @param deps - Injected module dependencies.
 * @param [lockManager] - Shared unified lock manager (defaults to a fresh instance for standalone tests).
 * @returns Operation result.
 */
export function createJobs(deps: JobsDeps, lockManager: LockManager = createLockManager(deps)) {
  const transfers = createTransfers(deps, lockManager);
  const scheduler = createScheduler(deps, lockManager, transfers);
  const {
    accountBusy,
    acquireAccount,
    releaseAccount,
    lockKeyOf,
    addingJobOf,
    busy,
    currentJob,
    forgetJob,
    holdUnlessSending,
    admissionPhase,
    canAdmit,
    closeAdmission,
    isStopping,
    pruneExpiredLease,
    requireSameConnection,
    runningJobs,
    sameConnection,
    stopNewJobs,
    withAccount,
    withBridgeLock,
    withGateDelete,
    isDeleting,
    hasCriticalLocalSync,
    cancelNonCriticalLocalSyncs,
    armLeaseTimer,
    clearLeaseTimer,
    trackBuzzTimer,
    clearBuzzTimer,
    activeBuzzTimers,
    connectionsIdle,
  } = lockManager;
  const {
    applyResidentsPull,
    applyResidentsPullLocked,
    broadcastRelayChange,
    runGateConnectionChange,
    prepareGateSend,
    publicJobFor,
    pulledMode,
    recordGateState,
    roleText,
    startLoginCheck,
    startPull,
    startSend,
    jobStatusFor,
    pulseRelay,
    beginLocalSync,
    heartbeatLocalSync,
    completeLocalSync,
    completeLocalRelay,
    abortLocalSync,
  } = transfers;
  return {
    accountBusy,
    acquireAccount,
    releaseAccount,
    lockKeyOf,
    addingJobOf,
    busy,
    currentJob,
    forgetJob,
    holdUnlessSending,
    admissionPhase,
    canAdmit,
    closeAdmission,
    isStopping,
    pruneExpiredLease,
    requireSameConnection,
    runningJobs,
    sameConnection,
    stopNewJobs,
    withAccount,
    withBridgeLock,
    withGateDelete,
    isDeleting,
    hasCriticalLocalSync,
    cancelNonCriticalLocalSyncs,
    armLeaseTimer,
    clearLeaseTimer,
    trackBuzzTimer,
    clearBuzzTimer,
    activeBuzzTimers,
    connectionsIdle,
    applyResidentsPull,
    applyResidentsPullLocked,
    broadcastRelayChange,
    runGateConnectionChange,
    prepareGateSend,
    publicJobFor,
    pulledMode,
    recordGateState,
    roleText,
    startLoginCheck,
    startPull,
    startSend,
    jobStatusFor,
    pulseRelay,
    beginLocalSync,
    heartbeatLocalSync,
    completeLocalSync,
    completeLocalRelay,
    abortLocalSync,
    ...scheduler,
  };
}
