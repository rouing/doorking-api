/**
 * @module src/families/series4e
 *
 * `GateFamilyAdapter` for DoorKing Series 4E systems (1803PC / 1815 / 1817 / 1818). The board image has the Series-30
 * layout (names.bin + phone.bin + cards.bin in 10-area-code mode), so every codec is that of `series30Adapter`; what
 * differs is the board models, the MemPLUS rule and the DKS Cloud session call (StartSessionSeries4e).
 */
import { SERIES4E_FAMILY_RULES, SERIES4E_MODELS, soapMemPlus } from '../board-profiles.ts';
import type { StartSession } from '../gate-pull.ts';
import { createGateTransport } from '../transports/index.ts';
import { createSeries30DirectoryCodec, series30Adapter } from './series30.ts';
import type { GateFamilyAdapter } from './types.ts';

const startSessionSeries4e: StartSession = {
  operation: 'StartSessionSeries4e',
  params: (request) => ({
    userId: request.userId,
    password: request.password,
    userTime: request.userTime,
    dialDelay: request.dialDelay,
    masterCode: request.masterCode,
    memorySize: request.memorySize,
    phoneNumber: request.phoneNumber,
    relay012Hold: request.relay012Hold,
    interface1816: request.interface1816,
    memPlus: request.memPlus ?? soapMemPlus(null),
  }),
};

export const series4eAdapter: GateFamilyAdapter = {
  ...series30Adapter,
  family: 'series4e',
  layout: 'series30-triad',
  firmwareRange: [0x15, 0x1e],
  models: SERIES4E_MODELS,
  familyRules: SERIES4E_FAMILY_RULES,
  directory: createSeries30DirectoryCodec(false),
  transports: {
    createTransport(gate, deps) {
      return createGateTransport(
        { ...gate, systemFamily: 'series4e' },
        {
          ...deps,
          startSession: startSessionSeries4e,
          firmwareRange: series4eAdapter.firmwareRange ?? undefined,
        },
      );
    },
    localSyncVerifyIgnore(firmware) {
      return series30Adapter.transports.localSyncVerifyIgnore(firmware);
    },
  },
};
