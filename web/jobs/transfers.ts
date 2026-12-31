/**
 * @module web/jobs/transfers
 *
 * Pulls, sends, login checks, relay pulses, and local-sync leases: each a job on the gate's connection.
 */
import type { LockManager } from './lock-manager.ts';
import { createLocalSync } from './local-sync.ts';
import { createPullSend, type PullSend } from './pull-send.ts';
import { createTransfersCore, type JobsDeps } from './transfers-core.ts';

export function createTransfers(deps: JobsDeps, connections: LockManager) {
  let pullSend: PullSend | null = null;
  const core = createTransfersCore(deps, connections, () => {
    if (!pullSend) throw new Error('Transfers pull/send module not initialized');
    return pullSend;
  });
  pullSend = createPullSend(deps, connections, core);
  const localSync = createLocalSync(deps, connections, core, pullSend);

  return {
    roleText: core.roleText,
    startLoginCheck: core.startLoginCheck,
    recordGateState: pullSend.recordGateState,
    pulledMode: pullSend.pulledMode,
    applyResidentsPull: pullSend.applyResidentsPull,
    applyResidentsPullLocked: pullSend.applyResidentsPullLocked,
    startPull: pullSend.startPull,
    prepareGateSend: pullSend.prepareGateSend,
    settleResidentsPull: pullSend.settleResidentsPull,
    sessionRequest: core.sessionRequest,
    startSend: pullSend.startSend,
    runGateConnectionChange: core.runGateConnectionChange,
    publicJobFor: core.publicJobFor,
    jobStatusFor: pullSend.jobStatusFor,
    broadcastRelayChange: core.broadcastRelayChange,
    pulseRelay: core.pulseRelay,
    ...localSync,
  };
}
export type Transfers = ReturnType<typeof createTransfers>;
