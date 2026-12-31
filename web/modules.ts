/**
 * @module web/modules
 *
 * Builds the server's modules from its services, each given only what it uses (dependencies flow one way:
 * context <- auth, mail, editing <- snapshots <- jobs <- routes).
 */
import { createAuth } from './auth.ts';
import { createBridges } from './bridges.ts';
import { createContext, type Services } from './context.ts';
import { createEditing } from './editing.ts';
import { createJobs } from './jobs.ts';
import { createAlexaNotifier } from './jobs/alexa-notifier.ts';
import { createLockManager } from './jobs/lock-manager.ts';
import { createResidentOpen } from './jobs/resident-open.ts';
import { createMail } from './mail.ts';
import { createPush } from './push.ts';
import { createSnapshots } from './snapshots.ts';
import { createWebhooks } from './webhooks.ts';
import { accountRoutes } from './routes/account.ts';
import { alexaRoutes } from './routes/alexa.ts';
import { authRoutes } from './routes/auth.ts';
import { bridgesRoutes } from './routes/bridges.ts';
import { camerasRoutes } from './routes/cameras.ts';
import { connectionsRoutes } from './routes/connections.ts';
import { docsRoutes } from './routes/docs.ts';
import { gatesRoutes } from './routes/gates.ts';
import { localSyncRoutes } from './routes/local-sync.ts';
import { oauthAlexaRoutes } from './routes/oauth-alexa.ts';
import { oauthMcpRoutes } from './routes/oauth-mcp.ts';
import { portalRoutes } from './routes/portal.ts';
import { relaysRoutes } from './routes/relays.ts';
import { residentsRoutes } from './routes/residents.ts';
import { schedulesRoutes } from './routes/schedules.ts';
import { webhooksRoutes } from './routes/webhooks.ts';
import { workingCopyRoutes } from './routes/working-copy.ts';
import type { Route } from './routing.ts';

/**
 * Create modules.
 *
 * @param services - Core server services (`config`, `store`, `cameras`, `mailer`).
 * @param listeningPort - Port actually bound by the HTTP server.
 * @returns Operation result.
 */
export function createModules(services: Services, listeningPort: () => number) {
  const context = createContext(services);
  const auth = createAuth(context, listeningPort);
  const push = createPush(context);
  const mail = createMail({ ...context, ...push, verifiedDomainOf: auth.verifiedDomainOf });
  const webhooks = createWebhooks(context);
  const editing = createEditing(context);
  const lockManager = createLockManager(context);
  const snapshots = createSnapshots({ ...context, ...editing }, lockManager);
  const alexaNotifier = createAlexaNotifier(context);
  const jobs = createJobs(
    {
      ...context,
      ...editing,
      ...mail,
      ...push,
      ...snapshots,
      ...webhooks,
      alexaNotifier,
    },
    lockManager,
  );
  const residentOpen = createResidentOpen({ ...context, ...jobs, ...webhooks });
  const bridges = createBridges({
    ...context,
    ...mail,
    runGateConnectionChange: jobs.runGateConnectionChange,
    isPublicHost: auth.isPublicHost,
    isDeleting: lockManager.isDeleting,
    withBridgeLock: lockManager.withBridgeLock,
  });
  return {
    context,
    auth,
    push,
    mail,
    webhooks,
    editing,
    snapshots,
    alexaNotifier,
    jobs,
    residentOpen,
    bridges,
  };
}

export type Modules = ReturnType<typeof createModules>;

/**
 * Every route, in matching order (the first match wins).
 *
 * @param modules - Composed server modules (`context`, `auth`, `mail`, `editing`, `snapshots`, `jobs`).
 * @returns Registered route definitions for this area.
 */
export function createRoutes(modules: Modules): Route[] {
  return [
    ...docsRoutes(modules),
    ...authRoutes(modules),
    ...oauthAlexaRoutes(modules),
    ...oauthMcpRoutes(modules),
    ...alexaRoutes(modules),
    ...bridgesRoutes(modules),
    ...accountRoutes(modules),
    ...portalRoutes(modules),
    ...gatesRoutes(modules),
    ...localSyncRoutes(modules),
    ...connectionsRoutes(modules),
    ...residentsRoutes(modules),
    ...workingCopyRoutes(modules),
    ...relaysRoutes(modules),
    ...schedulesRoutes(modules),
    ...webhooksRoutes(modules),
    ...camerasRoutes(modules),
  ];
}
