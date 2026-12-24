/**
 * @module web/routes/bridges
 *
 * Serial Bridge WebSocket fallback (`AC-1`), gate-owned bridge management (`AC-2`..`AC-6`, `AC-10`),
 * and active-bridge management (`AC-7`..`AC-10`, `AC-17`, `AC-39`).
 */
import type { Modules } from '../modules.ts';
import type { Route } from '../routing.ts';
import { bridgeAdminRoutes } from './bridges/admin-routes.ts';
import { bridgeConsoleAuthRoutes } from './bridges/console-auth-routes.ts';
import { bridgeDeviceRoutes } from './bridges/device-routes.ts';
import { bridgeOtaRoutes } from './bridges/ota-routes.ts';
import { createBridgeRouteHelpers } from './bridges/shared.ts';

export {
  bridgeGatePrecheck,
  scanBridgeFilesForTrigger,
  verifyBridgeClaim,
} from './bridges/shared.ts';

export function bridgesRoutes(modules: Modules): Route[] {
  const helpers = createBridgeRouteHelpers(modules);
  return [
    ...bridgeDeviceRoutes(modules, helpers),
    ...bridgeAdminRoutes(modules, helpers),
    ...bridgeOtaRoutes(modules, helpers),
    ...bridgeConsoleAuthRoutes(modules, helpers),
  ];
}
