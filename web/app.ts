/**
 * @module web/app
 *
 * The server as one object: built from its dependencies (no I/O in the constructor), started and stopped explicitly,
 * so tests can run a real server on a test database and a spare port.
 */
import { setTimeout as delay } from 'node:timers/promises';
import type { FastifyInstance } from 'fastify';
import * as dk from '../index.ts';
import type { Services } from './context.ts';
import { runStartupMigrations } from './migrations.ts';
import { createModules, createRoutes, type Modules } from './modules.ts';
import { createFastifyServer, markStepUp } from './requests.ts';
import { logger } from '../src/logging.ts';
import { sweepAlexaOAuth } from '../src/oauth-alexa.ts';
import { sweepMcpOAuth } from '../src/oauth-mcp.ts';

/** Consumer queues drained strictly after job/task producers settle during shutdown. */
export interface IdleConsumerTargets {
  mail?: { mailIdle: () => Promise<unknown> };
  webhooks?: { webhooksIdle: () => Promise<unknown> };
  alexaNotifier?: { alexaEventsIdle: (timeoutMs?: number) => Promise<boolean> };
  push?: { pushIdle: () => Promise<unknown> };
  snapshots?: { snapshotsIdle: () => Promise<unknown> };
}

/** Outcome returned by {@link drainIdleConsumers}. */
export interface ConsumerDrainResult {
  drained: boolean;
  /** Names of consumers that did not settle before the deadline. */
  pending: string[];
  /** Rejections thrown by any consumer drain. */
  errors: Array<{ name: string; error: unknown }>;
}

/**
 * Single consumer-drain list used by both `Application.stop()` and `waitForAppIdle()`.
 * Returns which consumers were still pending when `timeoutMs` elapsed (never mistakes timeout for idle).
 */
export async function drainIdleConsumers(
  targets: IdleConsumerTargets,
  timeoutMs = 5_000,
): Promise<ConsumerDrainResult> {
  const budgetMs = Math.max(0, timeoutMs);
  const entries: Array<{ name: string; work: Promise<boolean> }> = [];
  if (targets.mail) {
    entries.push({
      name: 'mail',
      work: targets.mail.mailIdle().then(() => true),
    });
  }
  if (targets.webhooks) {
    entries.push({
      name: 'webhooks',
      work: targets.webhooks.webhooksIdle().then(() => true),
    });
  }
  if (targets.alexaNotifier) {
    entries.push({
      name: 'alexaEvents',
      work: targets.alexaNotifier.alexaEventsIdle(budgetMs),
    });
  }
  if (targets.push) {
    entries.push({
      name: 'push',
      work: targets.push.pushIdle().then(() => true),
    });
  }
  if (targets.snapshots) {
    entries.push({
      name: 'snapshots',
      work: targets.snapshots.snapshotsIdle().then(() => true),
    });
  }
  if (!entries.length) return { drained: true, pending: [], errors: [] };

  const done = new Set<string>();
  const timedOut = new Set<string>();
  const errors: Array<{ name: string; error: unknown }> = [];
  const tracked = entries.map(({ name, work }) =>
    work.then(
      (ok) => {
        if (ok) done.add(name);
        else timedOut.add(name);
      },
      (error: unknown) => {
        done.add(name);
        errors.push({ name, error });
      },
    ),
  );

  const timer = Promise.withResolvers<void>();
  const handle = setTimeout(timer.resolve, budgetMs);
  handle.unref();
  try {
    await Promise.race([Promise.all(tracked), timer.promise]);
  } finally {
    clearTimeout(handle);
  }
  const pending = entries
    .map((entry) => entry.name)
    .filter((name) => timedOut.has(name) || !done.has(name));
  return { drained: pending.length === 0 && errors.length === 0, pending, errors };
}

/** Tracks background async ticks under a shared root AbortController so shutdown drains them before closing DB pools. */
class TaskGroup {
  private readonly controller = new AbortController();
  private readonly tasks = new Set<Promise<void>>();

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  run(fn: (signal: AbortSignal) => Promise<void>, onError: (err: unknown) => void): void {
    if (this.controller.signal.aborted) return;
    const work = fn(this.controller.signal).catch(onError);
    this.tasks.add(work);
    void work.finally(() => {
      this.tasks.delete(work);
    });
  }

  abort(): void {
    this.controller.abort();
  }

  async drain(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + Math.max(0, timeoutMs);
    while (this.tasks.size > 0) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return false;
      const timer = Promise.withResolvers<void>();
      const handle = setTimeout(timer.resolve, remaining);
      handle.unref();
      try {
        await Promise.race([Promise.allSettled([...this.tasks]), timer.promise]);
      } finally {
        clearTimeout(handle);
      }
    }
    return true;
  }

  isIdle(): boolean {
    return this.tasks.size === 0;
  }
}

interface ApplicationOptions extends Omit<Services, 'store'> {
  storeOptions: dk.StoreOptions;
  /** Optional clock override used by shutdown tests. */
  now?: () => number;
}

/**
 * Container/systemd stop limit (docker-compose.yml `stop_grace_period: 330s`, bare-metal `TimeoutStopSec=330`,
 * k8s `terminationGracePeriodSeconds: 330`). `stop()` stays strictly inside this with a close/flush margin.
 */
const CONTAINER_STOP_LIMIT_MS = 330_000;
const STOP_CLOSE_MARGIN_MS = 10_000;
const CLOSE_POOL_TIMEOUT_MS = 5_000;
/**
 * How long stop() waits for running producers and consumers to finish before closing locks and the database.
 * Leaves 30 s inside the 330 s container limit for advisory-lock close, DB close, and log flush.
 */
const STOP_WAIT_MS = 5 * 60000;

/** Removes terminal coordination rows older than 7 days (and expired gate_jobs leases older than 7 days). */
export async function pruneCoordinationTables(store: dk.Store): Promise<void> {
  await dk.run(
    store,
    `DELETE FROM gate_jobs
     WHERE (state IN ('done', 'failed', 'cancelled') AND updated_at < now() - interval '7 days')
        OR (locked_until < now() - interval '7 days')`,
  );
  await dk.run(
    store,
    `DELETE FROM schedule_runs
     WHERE status IN ('done', 'failed')
       AND COALESCE(finished_at, created_at) < now() - interval '7 days'`,
  );
  await dk.run(
    store,
    `DELETE FROM alexa_event_outbox
     WHERE id IN (
       SELECT id FROM alexa_event_outbox
       WHERE status IN ('sent', 'failed')
         AND COALESCE(sent_at, created_at) < now() - interval '7 days'
       FOR UPDATE SKIP LOCKED
     )`,
  );
}

export class Application {
  private readonly activeHttpRequests = new Set<symbol>();
  private readonly requestTracker = {
    enter: () => {
      const token = Symbol();
      this.activeHttpRequests.add(token);
      return () => {
        this.activeHttpRequests.delete(token);
      };
    },
  };
  private store: dk.Store | null = null;
  private pgLocks: dk.PgLockPool | null = null;
  private modules: Modules | null = null;
  private fastify: FastifyInstance | null = null;
  private timers: ReturnType<typeof setInterval>[] = [];
  private readonly taskGroup = new TaskGroup();
  private stopping = false;
  private readonly options: ApplicationOptions;

  constructor(options: ApplicationOptions) {
    this.options = options;
  }

  /** Opens the database, runs the one-time migrations, listens on server.port and starts the background work. */
  async start(): Promise<void> {
    const { storeOptions, ...services } = this.options;
    this.store = await dk.openStore(storeOptions).catch((err: Error) => {
      throw new Error(`Database not available: ${err.message}`);
    });
    this.pgLocks = dk.createPgLockPool(this.store);
    let listeningPort = services.config.server.port;
    const modules = createModules(
      { ...services, store: this.store, pgLocks: this.pgLocks },
      () => listeningPort,
    );
    this.modules = modules;
    const routes = createRoutes(modules);
    markStepUp(routes);
    await runStartupMigrations(modules);
    await modules.auth.reloadSso();
    await modules.auth.reloadDomains();
    if (
      modules.context.config.server.customDomains.enabled &&
      !modules.context.config.server.customDomains.requireTxt
    ) {
      logger('server')
        .warn`Custom domain TXT ownership verification is disabled (CUSTOM_DOMAIN_REQUIRE_TXT=false); any gate admin can verify a domain pointing to this server without a _doorking-verify TXT record`;
    }
    await this.offerFirstSetup(modules);
    this.fastify = await createFastifyServer(
      modules,
      routes,
      modules.jobs.canAdmit,
      this.requestTracker,
    );
    this.fastify.server.on('upgrade', (req, socket, head) => {
      void modules.bridges.handleUpgrade(req, socket, head);
    });
    await this.fastify.listen({ port: modules.context.PORT, host: modules.context.HOST });
    listeningPort = this.port();
    this.announce(modules);
    this.startBackgroundWork(modules);
  }

  /**
   * Refuses new requests (except in-flight critical browser USB local syncs during drain), cancels
   * non-critical local syncs, closes SSE streams, stops snapshot runs and camera bridges, waits up
   * to the stop limit for critical local syncs, closes admission and the listener, waits for all
   * producers (route handlers, SSE auth checks, jobs, and task-group tasks) to go idle, then drains
   * consumers and closes bridges, locks, and the database.
   *
   * @param [reason] - Reason.
   */
  async stop(reason = 'stop', stopWaitMs = STOP_WAIT_MS): Promise<void> {
    if (!this.modules || this.stopping) return;
    const { alexaNotifier, bridges, context, jobs, mail, push, snapshots, webhooks } = this.modules;
    this.stopping = true;
    this.taskGroup.abort();
    bridges.beginStop();
    for (const timer of this.timers) clearInterval(timer);
    this.timers = [];
    jobs.stopNewJobs();
    jobs.cancelNonCriticalLocalSyncs();
    const formatRunningJobs = (): string =>
      jobs
        .runningJobs()
        .map((job) => `${job.what} of gate ${job.phoneNumber}`)
        .join(', ');
    const running = formatRunningJobs();
    logger('server')
      .info`${reason}: shutting down${running ? `, waiting for the running ${running}` : ''}`;
    context.gateEvents.closeAll();
    snapshots.stopAllSnapshots();
    // Stop camera bridges immediately alongside snapshots so connecting live views abort before USB drain.
    context.cameras.stopAll();

    const now = this.options.now ?? Date.now;
    const stopStartedAt = now();
    const until =
      stopStartedAt + Math.min(stopWaitMs, CONTAINER_STOP_LIMIT_MS - STOP_CLOSE_MARGIN_MS);
    const remaining = () => Math.max(0, until - now());

    // Keep the listener open until no critical browser USB local sync remains or the stop limit
    // is reached. onRequest already rejects every non-local-sync route with 503.
    while (jobs.hasCriticalLocalSync() && now() < until) {
      await delay(Math.min(500, Math.max(10, until - now())));
    }
    // Transition usbDrain -> closed synchronously before closing the listener and running the final
    // producer-idle check so even an already-uploading USB route cannot enter after idle is sampled.
    jobs.closeAdmission();
    this.fastify?.server.close();
    this.fastify?.server.closeIdleConnections();

    // Admission is now closed; wait until route handlers, SSE auth re-checks, jobs, and task-group
    // tasks are ALL idle in the same turn. Only then drain consumers, close bridges/HTTP, locks, and database.
    const producersIdleNow = (): boolean =>
      this.activeHttpRequests.size === 0 &&
      context.gateEvents.authChecksIdle() &&
      jobs.jobsIdle() &&
      this.taskGroup.isIdle();
    while (!producersIdleNow() && now() < until) {
      if (!this.taskGroup.isIdle()) {
        await this.taskGroup.drain(Math.min(50, remaining()));
        continue;
      }
      await delay(Math.min(50, remaining()));
    }
    const producersIdle = producersIdleNow();
    const dropped: string[] = [];
    if (!jobs.jobsIdle()) {
      const still = formatRunningJobs();
      logger('server')
        .warn`Stopped without waiting longer for the ${still || 'scheduled transfer'}`;
      dropped.push(still || 'scheduled transfer');
    }
    if (this.activeHttpRequests.size > 0) dropped.push('HTTP requests');
    if (!context.gateEvents.authChecksIdle()) dropped.push('SSE auth checks');
    if (!this.taskGroup.isIdle()) dropped.push('background tasks');
    const consumerResult = await drainIdleConsumers(
      { mail, webhooks, alexaNotifier, push, snapshots },
      remaining(),
    );
    for (const item of consumerResult.errors) {
      context.logged('server', `${item.name} drain failed`)(item.error);
    }
    if (consumerResult.pending.length > 0) {
      dropped.push(...consumerResult.pending);
    }
    if (dropped.length > 0) {
      logger('server')
        .warn`Shutdown limit reached; dropping unfinished work: ${dropped.join(', ')}`;
    }

    const closeBounded = async (
      label: string,
      timeoutMs: number,
      fn: () => Promise<void>,
    ): Promise<void> => {
      const timer = Promise.withResolvers<'timeout'>();
      const handle = setTimeout(() => timer.resolve('timeout'), Math.max(0, timeoutMs));
      handle.unref();
      try {
        const result = await Promise.race([
          fn()
            .then(() => 'ok' as const)
            .catch((err: unknown) => {
              context.logged('server', `${label} not closed`)(err);
              return 'ok' as const;
            }),
          timer.promise,
        ]);
        if (result === 'timeout') {
          logger('server').warn`Shutdown limit reached; dropping unfinished ${label}`;
        }
      } finally {
        clearTimeout(handle);
      }
    };

    bridges.closeAll(dk.BRIDGE_CLOSE_CODES.SERVICE_RESTART);
    this.fastify?.server.closeAllConnections();
    if (this.fastify) {
      const fastify = this.fastify;
      await closeBounded('HTTP server', CLOSE_POOL_TIMEOUT_MS, () => fastify.close());
    }
    if (this.pgLocks) {
      const pgLocks = this.pgLocks;
      await closeBounded('advisory lock pool', CLOSE_POOL_TIMEOUT_MS, () =>
        pgLocks.close(producersIdle ? CLOSE_POOL_TIMEOUT_MS : 0),
      );
    }
    if (this.store) {
      const store = this.store;
      await closeBounded('database pool', CLOSE_POOL_TIMEOUT_MS, () => dk.closeStore(store));
    }
  }

  /**
   * The database the server uses (once started), for tests and tools that work alongside it.
   *
   * @returns `dk.Store` result.
   */
  db(): dk.Store {
    if (!this.store) throw new Error('Application not started');
    return this.store;
  }

  /**
   * The port the server listens on (useful when the config asked for port 0).
   *
   * @returns `number` result.
   */
  port(): number {
    const addr = this.fastify?.server.address();
    if (!addr || typeof addr === 'string') throw new Error('Application not listening');
    return addr.port;
  }

  /** Number of unauthenticated bridge WebSocket upgrades not yet torn down. */
  bridgeUnauthCount(): number {
    return this.modules?.bridges.getUnauthTotal() ?? 0;
  }

  /**
   * While no account exists, creating the first one needs a code printed only to the console (journalctl), so a
   * stranger reaching a fresh public install can't claim it first.
   *
   * @param modules - Composed server modules (`context`, `auth`, `mail`, `editing`, `snapshots`, `jobs`).
   */
  private async offerFirstSetup(modules: Modules): Promise<void> {
    if ((await dk.userCount(modules.context.store)) !== 0) return;
    /* ast-grep-ignore: ts-api-no-console */ /* eslint-disable-next-line no-console -- first-account setup code must only print to stdout/journalctl, never LogTape rotating logs */
    console.log(
      `No account exists yet. First-account setup code: ${modules.auth.newSetupCode()} (enter it on the page to create the first account, or run: node cli.ts create-admin <username>)`,
    );
  }

  private announce(modules: Modules): void {
    const { config, PUBLIC_HOSTS, ROOT } = modules.context;
    const publicText = PUBLIC_HOSTS.length
      ? ` and ${PUBLIC_HOSTS.map((h) => `https://${h}`).join(', ')}`
      : '';
    /* ast-grep-ignore: ts-api-no-console */ /* eslint-disable-next-line no-console -- startup listening banner intentionally written to stdout */
    console.log(
      `DoorKing REST API: http://localhost:${this.port()}${publicText}  (config ${config.file || 'none, defaults'}, media in ${ROOT})`,
    );
    logger('server')
      .info`Started on port ${this.port()}: ${JSON.stringify(dk.maskedConfig(config))}`;
  }

  private startBackgroundWork(modules: Modules): void {
    const { logged, store } = modules.context;
    const { checkSchedules, SCHEDULE_TICK_MS } = modules.jobs;
    const { mailIdle, sendEmails } = modules.mail;
    const { deliverWebhooks, webhooksIdle } = modules.webhooks;
    const { drainAlexaOutbox } = modules.alexaNotifier;
    const { SNAPSHOT_TIDY_MS, tidyAllSnapshots } = modules.snapshots;
    const { sweepSessions } = modules.auth;
    const tidy = () => {
      this.taskGroup.run(() => tidyAllSnapshots(), logged('camera', 'Snapshot clean-up failed'));
    };
    const runScheduleCheck = () => {
      this.taskGroup.run(() => checkSchedules(), logged('schedule', 'Schedule check failed'));
    };
    const runMail = () => {
      this.taskGroup.run(
        async () => {
          sendEmails();
          await mailIdle();
        },
        logged('email', 'Mail outbox failed'),
      );
    };
    const runWebhooks = () => {
      this.taskGroup.run(
        async () => {
          deliverWebhooks();
          await webhooksIdle();
        },
        logged('server', 'Webhook outbox failed'),
      );
    };
    const runAlexaOutbox = () => {
      this.taskGroup.run(() => drainAlexaOutbox(), logged('gate', 'Alexa event outbox failed'));
    };
    const runOauthSweep = () => {
      this.taskGroup.run(
        async () => {
          await sweepSessions();
          await sweepAlexaOAuth(store).catch(logged('session', 'Alexa OAuth clean-up failed'));
          await sweepMcpOAuth(store).catch(logged('session', 'MCP OAuth clean-up failed'));
          await dk
            .sweepExpiredRateLimits(store)
            .catch(logged('session', 'Rate limit bucket clean-up failed'));
        },
        logged('session', 'Session sweep failed'),
      );
    };
    const runHourlySweep = () => {
      this.taskGroup.run(
        async () => {
          await dk
            .deleteExpiredTokens(store)
            .catch(logged('session', 'Expired link clean-up failed'));
          await dk.pruneLoginAudit(store).catch(logged('session', 'Login audit clean-up failed'));
          await pruneCoordinationTables(store).catch(
            logged('session', 'Coordination table clean-up failed'),
          );
        },
        logged('session', 'Hourly clean-up failed'),
      );
    };
    runScheduleCheck();
    runMail();
    runWebhooks();
    runAlexaOutbox();
    tidy();
    this.timers = [
      setInterval(runScheduleCheck, SCHEDULE_TICK_MS).unref(),
      setInterval(runOauthSweep, 60_000).unref(),
      setInterval(() => {
        this.taskGroup.run(
          () => modules.bridges.checkOffline(),
          logged('bridge', 'Offline check failed'),
        );
      }, 60_000).unref(),
      setInterval(runMail, 30_000).unref(),
      setInterval(runWebhooks, 30_000).unref(),
      setInterval(runAlexaOutbox, 30_000).unref(),
      setInterval(runHourlySweep, 3_600_000).unref(),
      setInterval(tidy, SNAPSHOT_TIDY_MS).unref(),
    ];
  }
}
