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

  async waitIdle(): Promise<void> {
    while (this.tasks.size > 0) {
      await Promise.allSettled([...this.tasks]);
    }
  }
}

interface ApplicationOptions extends Omit<Services, 'store'> {
  storeOptions: dk.StoreOptions;
}

/**
 * How long stop() waits for a running gate connection and its schedule, so a send isn't cut off before its check
 * pull. Pulls take about 1.5-2 minutes; doorking.service's TimeoutStopSec (330 s) must stay longer.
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
     WHERE status IN ('sent', 'failed')
       AND COALESCE(sent_at, created_at) < now() - interval '7 days'`,
  );
}

export class Application {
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
    this.fastify = await createFastifyServer(modules, routes, () => this.stopping);
    this.fastify.server.on('upgrade', (req, socket, head) => {
      void modules.bridges.handleUpgrade(req, socket, head);
    });
    await this.fastify.listen({ port: modules.context.PORT, host: modules.context.HOST });
    listeningPort = this.port();
    this.announce(modules);
    this.startBackgroundWork(modules);
  }

  /**
   * Refuses new requests, lets schedules start nothing new, waits up to STOP_WAIT_MS for the running gate connection
   * (and the schedule it belongs to), stops snapshot runs and camera bridges, waits (within the same limit) for an email
   * being sent, and closes the database.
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
    const running = jobs
      .runningJobs()
      .map((job) => `${job.what} of gate ${job.phoneNumber}`)
      .join(', ');
    logger('server')
      .info`${reason}: shutting down${running ? `, waiting for the running ${running}` : ''}`;
    context.gateEvents.closeAll();
    snapshots.stopAllSnapshots();
    const until = Date.now() + stopWaitMs;
    if (jobs.hasCriticalLocalSync()) {
      const localUntil = Date.now() + Math.min(60_000, stopWaitMs);
      while (jobs.hasCriticalLocalSync() && Date.now() < localUntil) {
        await delay(500);
      }
    }
    this.fastify?.server.close();
    this.fastify?.server.closeIdleConnections();
    while (!jobs.jobsIdle() && Date.now() < until) await delay(500);
    if (!jobs.jobsIdle()) {
      const still = jobs
        .runningJobs()
        .map((job) => `${job.what} of gate ${job.phoneNumber}`)
        .join(', ');
      logger('server')
        .warn`Stopped without waiting longer for the ${still || 'scheduled transfer'}`;
    }
    context.cameras.stopAll();
    const remainingMs = Math.max(0, until - Date.now());
    const allDrains = Promise.all([
      this.taskGroup.drain(remainingMs),
      mail.mailIdle().then(() => true),
      webhooks.webhooksIdle().then(() => true),
      alexaNotifier.alexaEventsIdle(remainingMs).then(() => true),
      push.pushIdle().then(() => true),
      snapshots.snapshotsIdle().then(() => true),
    ]);
    const drainTimer = Promise.withResolvers<null>();
    const drainHandle = setTimeout(() => drainTimer.resolve(null), remainingMs);
    drainHandle.unref();
    let drained: boolean;
    try {
      const outcome = await Promise.race([allDrains, drainTimer.promise]);
      drained = outcome !== null && outcome.every(Boolean) && jobs.jobsIdle();
    } finally {
      clearTimeout(drainHandle);
    }
    if (!drained) {
      // Force-destroy stalled advisory-lock clients immediately before waiting on Fastify close.
      logger('server')
        .warn`Shutdown drain timed out; force-closing advisory lock pool and deferring DB pool close until active tasks settle`;
      if (this.pgLocks) {
        await this.pgLocks
          .close(0)
          .catch(context.logged('server', 'Advisory lock pool not closed'));
      }
    }
    bridges.closeAll(dk.BRIDGE_CLOSE_CODES.SERVICE_RESTART);
    this.fastify?.server.closeAllConnections();
    await this.fastify?.close().catch(() => {});
    if (drained) {
      if (this.pgLocks) {
        await this.pgLocks
          .close(Math.min(10_000, Math.max(0, until - Date.now())))
          .catch(context.logged('server', 'Advisory lock pool not closed'));
      }
      if (this.store) {
        await dk.closeStore(this.store).catch(context.logged('server', 'Database not closed'));
      }
    } else {
      const waitJobsIdle = async (): Promise<void> => {
        while (!jobs.jobsIdle()) {
          const { promise, resolve } = Promise.withResolvers<void>();
          const handle = setTimeout(resolve, 50);
          handle.unref();
          await promise;
        }
      };
      void Promise.allSettled([this.taskGroup.waitIdle(), allDrains, waitJobsIdle()]).then(
        async () => {
          if (this.store) {
            await dk.closeStore(this.store).catch(context.logged('server', 'Database not closed'));
          }
        },
      );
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
