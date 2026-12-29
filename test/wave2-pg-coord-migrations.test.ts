/**
 * Wave 2 regression tests: PostgreSQL advisory locks, `gate_jobs`, fenced `FOR UPDATE SKIP LOCKED`
 * outboxes, durable `schedule_runs`, `RateLimiterPostgres`, transactional `updateGateLogin`,
 * `Application` shutdown `TaskGroup` drain, and migration `0009` full matrix.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import pg from 'pg';
import * as dk from '../index.ts';
import { pruneCoordinationTables } from '../web/app.ts';
import { createJobs } from '../web/jobs.ts';
import { createLockManager } from '../web/jobs/lock-manager.ts';
import { must } from './helpers/assert.ts';
import {
  GATE_A,
  PHONE,
  T1,
  TEST_DB,
  dropStore,
  seedGate,
  signIn,
  syntheticGate,
  withDir,
  withServer,
  withStore,
} from './helpers/gate-cache-harness.ts';

function makeKeyFile(dir: string): string {
  const keyFile = path.join(dir, 'doorking.key');
  fs.writeFileSync(keyFile, crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
  return keyFile;
}

const SCHEMA_SQL = fs.readFileSync(dk.SCHEMA_FILE, 'utf8');

/** Builds a realistic pre-0009 (version 8) schema for upgrade tests, without running 0009. */
async function seedVersion8Schema(schema: string, keyFile: string): Promise<dk.Store> {
  const store = await dk.openStore({ connection: TEST_DB, keyFile, schema });
  // Roll back the 0009 artifacts on the freshly created schema so it looks exactly like v8.
  await store.pool.query('DROP TABLE IF EXISTS alexa_event_outbox');
  await store.pool.query('DROP TABLE IF EXISTS schedule_runs');
  await store.pool.query('DROP TABLE IF EXISTS gate_jobs');
  await store.pool.query('DROP TABLE IF EXISTS gate_share_invites');
  await store.pool.query('DROP TABLE IF EXISTS oauth_clients');
  await store.pool.query('DROP TABLE IF EXISTS rate_limit_buckets');

  await store.pool.query('ALTER TABLE users DROP COLUMN IF EXISTS is_server_admin');
  await store.pool.query('ALTER TABLE sessions DROP COLUMN IF EXISTS signed_in_at');

  await store.pool.query('ALTER TABLE bridge_ota_releases DROP COLUMN IF EXISTS quarantined_at');
  await store.pool.query('ALTER TABLE bridge_ota_releases DROP COLUMN IF EXISTS source');
  await store.pool.query('ALTER TABLE bridge_ota_releases DROP COLUMN IF EXISTS gate_phone');
  await store.pool.query(
    'ALTER TABLE bridge_ota_releases DROP CONSTRAINT IF EXISTS bridge_ota_releases_source_check',
  );
  await store.pool.query('DROP INDEX IF EXISTS bridge_ota_releases_gate_variant_created_idx');
  await store.pool.query('DROP INDEX IF EXISTS bridge_ota_releases_global_github_sha_uniq');

  await store.pool.query('ALTER TABLE snapshots DROP COLUMN IF EXISTS locked_until');
  await store.pool.query('ALTER TABLE snapshots DROP COLUMN IF EXISTS locked_by');
  await store.pool.query('ALTER TABLE snapshots DROP CONSTRAINT IF EXISTS snapshots_status_check');

  await store.pool.query('ALTER TABLE emails DROP COLUMN IF EXISTS locked_until');
  await store.pool.query('ALTER TABLE emails DROP COLUMN IF EXISTS locked_by');
  await store.pool.query('ALTER TABLE emails DROP CONSTRAINT IF EXISTS emails_kind_check');

  await store.pool.query('ALTER TABLE relay_timers DROP COLUMN IF EXISTS locked_until');
  await store.pool.query('ALTER TABLE relay_timers DROP COLUMN IF EXISTS locked_by');

  await store.pool.query('ALTER TABLE webhook_deliveries DROP COLUMN IF EXISTS locked_until');
  await store.pool.query('ALTER TABLE webhook_deliveries DROP COLUMN IF EXISTS locked_by');

  await store.pool.query('ALTER TABLE login_audit DROP COLUMN IF EXISTS gate_phone');
  await store.pool.query(
    'ALTER TABLE login_audit DROP CONSTRAINT IF EXISTS login_audit_outcome_check',
  );

  await store.pool.query(
    'ALTER TABLE bridge_console_auth DROP CONSTRAINT IF EXISTS bridge_console_auth_status_check',
  );
  await store.pool.query(
    'ALTER TABLE resident_requests DROP CONSTRAINT IF EXISTS resident_requests_status_check',
  );
  await store.pool.query(
    'ALTER TABLE suspicious_reports DROP CONSTRAINT IF EXISTS suspicious_reports_status_check',
  );
  await store.pool.query(
    'ALTER TABLE gate_domains DROP CONSTRAINT IF EXISTS gate_domains_status_check',
  );

  await store.pool.query('ALTER TABLE oauth_grants DROP COLUMN IF EXISTS resource');
  await store.pool.query('ALTER TABLE oauth_grants DROP COLUMN IF EXISTS origin');
  await store.pool.query('ALTER TABLE oauth_grants DROP COLUMN IF EXISTS strong_at');
  await store.pool.query(
    'ALTER TABLE oauth_grants DROP CONSTRAINT IF EXISTS oauth_grants_client_type_check',
  );

  await store.pool.query('ALTER TABLE oauth_consents DROP COLUMN IF EXISTS client_type');
  await store.pool.query('ALTER TABLE oauth_consents DROP COLUMN IF EXISTS resource');
  await store.pool.query('ALTER TABLE oauth_consents DROP COLUMN IF EXISTS origin');
  await store.pool.query(
    'ALTER TABLE oauth_consents DROP CONSTRAINT IF EXISTS oauth_consents_client_type_check',
  );

  await store.pool.query('ALTER TABLE oauth_auth_codes DROP COLUMN IF EXISTS client_type');
  await store.pool.query('ALTER TABLE oauth_auth_codes DROP COLUMN IF EXISTS resource');
  await store.pool.query('ALTER TABLE oauth_auth_codes DROP COLUMN IF EXISTS origin');
  await store.pool.query('ALTER TABLE oauth_auth_codes DROP COLUMN IF EXISTS strong_at');
  await store.pool.query(
    'ALTER TABLE oauth_auth_codes DROP CONSTRAINT IF EXISTS oauth_auth_codes_client_type_check',
  );
  await store.pool.query('DROP INDEX IF EXISTS oauth_auth_codes_grant_id_idx');
  await store.pool.query('DROP INDEX IF EXISTS gate_access_sso_provider_id_idx');

  await dk.run(store, 'DELETE FROM schema_migrations WHERE version >= 9');
  return store;
}

// ---------------------------------------------------------------------------------------------------------------
// 1. PostgreSQL Advisory Locks & gate_jobs (R-2=B, PR1-07, A2-11)

test(
  'PgLockPool: sorted multi-key acquisition, non-reentrancy, blocked close drain, unlock-failure destroy, and disconnect abort',
  withStore(async (store) => {
    const errors: Error[] = [];
    const poolA = dk.createPgLockPool(store, { max: 4, onError: (e) => errors.push(e) });
    const poolB = dk.createPgLockPool(store, { max: 4, onError: (e) => errors.push(e) });
    try {
      // Sorted deduplicated multi-key acquisition + non-reentrancy inside withLock.
      await poolA.withLock(['zeta', 'alpha', 'zeta', 'mid'], async (lease) => {
        assert.deepEqual(lease.keys, ['alpha', 'mid', 'zeta']);
        assert.equal(lease.signal.aborted, false);
        assert.equal(poolA.activeCount, 1);
        await assert.rejects(
          () => poolA.withLock('mid', async () => {}),
          /Reentrant advisory lock/,
        );
      });
      assert.equal(poolA.activeCount, 0);

      // Real blocked pg_advisory_lock across two lock pools; close(drainTimeoutMs) force-destroys pending acquire.
      const blocker = await poolA.acquire('shared-gate-lock');
      try {
        const [lockK1, lockK2] = dk.advisoryLockKeyPair(store.schema, 'shared-gate-lock');
        const pending = poolB.acquire('shared-gate-lock');
        // Wait deterministically for PostgreSQL to record poolB's ungranted advisory-lock waiter.
        const waitDeadline = Date.now() + 3_000;
        while (Date.now() < waitDeadline) {
          const waiter = await dk.one<{ pid: number }>(
            store,
            `SELECT pid FROM pg_locks
             WHERE locktype = 'advisory' AND classid = $1 AND objid = $2 AND granted = false`,
            [lockK1, lockK2],
          );
          if (waiter) break;
          await new Promise<void>((r) => setTimeout(r, 10)); // polling pg_locks for real blocked backend
        }
        const closedStart = Date.now();
        await poolB.close(60);
        const elapsed = Date.now() - closedStart;
        assert.ok(elapsed < 5_000, `close() took too long (${elapsed}ms)`);
        await assert.rejects(() => pending, /closing|terminated|ended|Connection/i);
      } finally {
        await blocker.release();
      }

      // Unlock-failure destroys the checked-out client (client.release(true)).
      const poolC = dk.createPgLockPool(store, { max: 1, onError: (e) => errors.push(e) });
      try {
        const origConnect = poolC.pool.connect.bind(poolC.pool);
        const releaseArgs: unknown[] = [];
        poolC.pool.connect = (async () => {
          const client = await origConnect();
          const origQuery = client.query.bind(client);
          const origRelease = client.release.bind(client);
          client.query = (async (text: string, values?: unknown[]) => {
            if (typeof text === 'string' && text.includes('pg_advisory_unlock')) {
              return { rows: [{ ok: false }] } as pg.QueryResult;
            }
            return origQuery(text, values);
          }) as typeof client.query;
          client.release = (err?: Error | boolean) => {
            releaseArgs.push(err);
            return origRelease(err);
          };
          return client;
        }) as typeof poolC.pool.connect;

        const lease = await poolC.acquire('unlock-fail-key');
        await lease.release();
        assert.deepEqual(releaseArgs, [true]);
        assert.equal(lease.signal.aborted, true);
      } finally {
        await poolC.close(100);
      }

      // Connection loss aborts lease.signal.
      const poolD = dk.createPgLockPool(store, { max: 1, onError: (e) => errors.push(e) });
      try {
        const [k1, k2] = dk.advisoryLockKeyPair(store.schema, 'disconnect-key');
        const lease = await poolD.acquire('disconnect-key');
        const aborted = Promise.withResolvers<void>();
        if (lease.signal.aborted) aborted.resolve();
        else lease.signal.addEventListener('abort', () => aborted.resolve(), { once: true });
        const holder = await dk.one<{ pid: number }>(
          store,
          `SELECT pid FROM pg_locks
           WHERE locktype = 'advisory' AND classid = $1 AND objid = $2 AND granted = true`,
          [k1, k2],
        );
        assert.ok(holder?.pid, 'expected live advisory lock backend pid');
        await dk.one(store, 'SELECT pg_terminate_backend($1)', [holder.pid]);
        const timeout = Promise.withResolvers<never>();
        const timer = setTimeout(
          () => timeout.reject(new Error('lease.signal did not abort on disconnect')),
          3_000,
        );
        timer.unref();
        try {
          await Promise.race([aborted.promise, timeout.promise]);
        } finally {
          clearTimeout(timer);
        }
        assert.equal(lease.signal.aborted, true);
        await lease.release();
      } finally {
        await poolD.close(100);
      }
    } finally {
      await poolA.close(100);
    }
  }),
);

test(
  'gate_jobs: active lock_key uniqueness, expired-lease takeover, and ON DELETE SET NULL on gate deletion',
  withStore(async (store) => {
    await seedGate(store, PHONE);

    // First worker claims an active running job.
    await dk.run(
      store,
      `INSERT INTO gate_jobs (id, phone, lock_key, kind, state, locked_until, locked_by)
       VALUES ('job-1', $1, 'acct:dksuser', 'pull', 'running', now() + interval '5 minutes', 'worker-a')`,
      [PHONE],
    );

    // Second active row for the same lock_key fails uniqueness (23505).
    await assert.rejects(
      () =>
        dk.run(
          store,
          `INSERT INTO gate_jobs (id, phone, lock_key, kind, state, locked_until, locked_by)
           VALUES ('job-2', $1, 'acct:dksuser', 'send', 'leased', now() + interval '5 minutes', 'worker-b')`,
          [PHONE],
        ),
      (err: Error & { code?: string; constraint?: string }) =>
        err.code === '23505' && err.constraint === 'gate_jobs_active_lock_key_uniq',
    );

    // Expire job-1's lease and atomically take it over with worker-b.
    await dk.run(
      store,
      "UPDATE gate_jobs SET locked_until = now() - interval '1 second' WHERE id = 'job-1'",
    );
    const taken = await dk.one<{ id: string; locked_by: string }>(
      store,
      `UPDATE gate_jobs
       SET locked_by = 'worker-b', locked_until = now() + interval '5 minutes', updated_at = now()
       WHERE id = 'job-1' AND state IN ('running', 'leased') AND locked_until < now()
       RETURNING id, locked_by`,
    );
    assert.deepEqual(taken, { id: 'job-1', locked_by: 'worker-b' });

    // Gate deletion sets gate_jobs.phone = NULL (ON DELETE SET NULL).
    await dk.run(store, 'DELETE FROM managed_gates WHERE phone = $1', [PHONE]);
    const afterDelete = await dk.one<{ phone: string | null; state: string }>(
      store,
      "SELECT phone, state FROM gate_jobs WHERE id = 'job-1'",
    );
    assert.deepEqual(afterDelete, { phone: null, state: 'running' });
  }),
);

// ---------------------------------------------------------------------------------------------------------------
// 2. Fenced FOR UPDATE SKIP LOCKED Outboxes & Durable schedule_runs (R-2=B, H-12, A2-01, A2-02)

test(
  'fenced FOR UPDATE SKIP LOCKED outboxes reject stale worker mutations across all 5 tables',
  withStore(async (store) => {
    await seedGate(store, PHONE);

    // 1. emails (id)
    const emailId = await dk.queueEmail(store, {
      to: 'resident@example.test',
      subject: 'Test',
      text: 'Body',
      kind: 'access',
      gatePhone: PHONE,
    });
    const emailA = await dk.claimQueuedEmails(store, 'worker-a', 10, 50);
    assert.equal(emailA.length, 1);
    assert.equal(Number(emailA[0]?.id), emailId);
    await dk.run(
      store,
      "UPDATE emails SET locked_until = now() - interval '1 second' WHERE id = $1",
      [emailId],
    );
    const emailB = await dk.claimQueuedEmails(store, 'worker-b', 10, 60_000);
    assert.equal(emailB.length, 1);
    assert.equal(await dk.renewEmailLease(store, emailId, 'worker-a', 60_000), false);
    assert.equal(await dk.markEmailSent(store, emailId, 'worker-a'), false);
    assert.equal(
      await dk.markEmailRetry(store, emailId, new Date(Date.now() + 60_000), 'stale', 'worker-a'),
      false,
    );
    assert.equal(await dk.markEmailFailed(store, emailId, 'stale', 'worker-a'), false);
    assert.equal(await dk.markEmailSent(store, emailId, 'worker-b'), true);
    const emailRow = await dk.one<{ status: string; error: string | null }>(
      store,
      'SELECT status, error FROM emails WHERE id = $1',
      [emailId],
    );
    assert.deepEqual(emailRow, { status: 'sent', error: null });

    // 2. webhook_deliveries (id)
    const hook = await dk.createWebhook(
      store,
      PHONE,
      { name: 'TestHook', url: 'https://8.8.8.8/hook', events: ['relay.changed'] },
      'admin',
      true,
    );
    const deliveryId = must(
      await dk.one<{ id: number }>(
        store,
        `INSERT INTO webhook_deliveries (webhook_id, phone, event, payload, status, attempts, next_try, created_at)
         VALUES ($1, $2, 'relay.changed', $3, 'queued', 0, now(), now())
         RETURNING id`,
        [hook.webhook.id, PHONE, dk.encrypt(store, '{"ok":true}')],
      ),
    ).id;
    const whA = await dk.claimWebhookDeliveries(store, 'worker-a', 10, 50);
    assert.equal(whA.length, 1);
    await dk.run(
      store,
      "UPDATE webhook_deliveries SET locked_until = now() - interval '1 second' WHERE id = $1",
      [deliveryId],
    );
    const whB = await dk.claimWebhookDeliveries(store, 'worker-b', 10, 60_000);
    assert.equal(whB.length, 1);
    assert.equal(await dk.renewWebhookDeliveryLease(store, deliveryId, 'worker-a', 60_000), false);
    assert.equal(await dk.markWebhookDeliverySent(store, deliveryId, 200, 'worker-a'), false);
    assert.equal(
      await dk.markWebhookDeliveryRetry(
        store,
        deliveryId,
        new Date(Date.now() + 60_000),
        'stale',
        500,
        'worker-a',
      ),
      false,
    );
    assert.equal(
      await dk.markWebhookDeliveryFailed(store, deliveryId, 'stale', 500, 'worker-a'),
      false,
    );
    assert.equal(await dk.markWebhookDeliverySent(store, deliveryId, 204, 'worker-b'), true);
    const whRow = await dk.one<{ status: string; last_status: number | null }>(
      store,
      'SELECT status, last_status FROM webhook_deliveries WHERE id = $1',
      [deliveryId],
    );
    assert.deepEqual(whRow, { status: 'sent', last_status: 204 });

    // 3. alexa_event_outbox (id)
    const user = await dk.createUser(store, {
      username: 'alexa-u',
      password: 'TestPassword!234',
      createdBy: 'test',
      mustChangePassword: false,
    });
    const grantId = '0123456789abcdef';
    await dk.run(
      store,
      `INSERT INTO oauth_grants (id, username, client_id, client_name, client_type, grant_data, refresh_token_hash, expires_at)
       VALUES ($1, $2, 'dk-alexa', 'Alexa', 'alexa', '{}'::jsonb, $3, now() + interval '1 day')`,
      [grantId, user.username, 'a'.repeat(64)],
    );
    const outboxId = must(
      await dk.one<{ id: number }>(
        store,
        `INSERT INTO alexa_event_outbox (grant_id, phone, relay, payload, status, next_try)
         VALUES ($1, $2, 1, '{}'::jsonb, 'queued', now())
         RETURNING id`,
        [grantId, PHONE],
      ),
    ).id;
    const axA = await dk.claimAlexaEventOutbox(store, 'worker-a', 10, 50);
    assert.equal(axA.length, 1);
    await dk.run(
      store,
      "UPDATE alexa_event_outbox SET locked_until = now() - interval '1 second' WHERE id = $1",
      [outboxId],
    );
    const axB = await dk.claimAlexaEventOutbox(store, 'worker-b', 10, 60_000);
    assert.equal(axB.length, 1);
    assert.equal(await dk.renewAlexaEventLease(store, outboxId, 'worker-a', 60_000), false);
    assert.equal(await dk.markAlexaEventSent(store, outboxId, 'worker-a'), false);
    assert.equal(
      await dk.markAlexaEventRetry(store, outboxId, 'worker-a', new Date(Date.now() + 60_000), 'x'),
      false,
    );
    assert.equal(await dk.markAlexaEventFailed(store, outboxId, 'worker-a', 'stale'), false);
    assert.equal(await dk.markAlexaEventSent(store, outboxId, 'worker-b'), true);
    const axRow = await dk.one<{ status: string; last_error: string | null }>(
      store,
      'SELECT status, last_error FROM alexa_event_outbox WHERE id = $1',
      [outboxId],
    );
    assert.deepEqual(axRow, { status: 'sent', last_error: null });

    // 4. relay_timers (composite PK (phone, relay))
    const dueIso = new Date(Date.now() - 5_000).toISOString();
    await dk.run(
      store,
      `INSERT INTO relay_timers (phone, relay, release_at, set_by, created_at)
       VALUES ($1, 2, $2, 'admin', $3)`,
      [PHONE, dueIso, T1],
    );
    const rtA = await dk.claimDueRelayTimers(store, 'worker-a', 50);
    assert.equal(rtA.length, 1);
    assert.equal(rtA[0]?.relay, 2);
    await dk.run(
      store,
      "UPDATE relay_timers SET locked_until = now() - interval '1 second' WHERE phone = $1 AND relay = 2",
      [PHONE],
    );
    const rtB = await dk.claimDueRelayTimers(store, 'worker-b', 60_000);
    assert.equal(rtB.length, 1);
    assert.equal(await dk.renewRelayTimerLease(store, PHONE, 2, 'worker-a', 60_000), false);
    assert.equal(await dk.releaseRelayTimerLease(store, PHONE, 2, 'worker-a'), false);
    assert.equal(await dk.clearRelayTimerWithLease(store, PHONE, 2, 'worker-a', dueIso), false);
    assert.equal(
      await dk.recordRelayTimerFailureWithLease(store, PHONE, 2, dueIso, 'stale', 'worker-a'),
      0,
    );
    assert.equal(await dk.clearRelayTimerWithLease(store, PHONE, 2, 'worker-b', dueIso), true);
    assert.equal(
      await dk.one(store, 'SELECT 1 FROM relay_timers WHERE phone = $1 AND relay = 2', [PHONE]),
      undefined,
    );

    // 5. snapshots (composite PK (phone, minute))
    const minute = '20261229-0100';
    assert.equal(await dk.claimSnapshotLease(store, PHONE, minute, 'worker-a', 50), true);
    assert.equal(await dk.claimSnapshotLease(store, PHONE, minute, 'worker-b', 60_000), false);
    await dk.run(
      store,
      "UPDATE snapshots SET locked_until = now() - interval '1 second' WHERE phone = $1 AND minute = $2",
      [PHONE, minute],
    );
    assert.equal(await dk.claimSnapshotLease(store, PHONE, minute, 'worker-b', 60_000), true);
    assert.equal(await dk.renewSnapshotLease(store, PHONE, minute, 'worker-a', 60_000), false);
    assert.equal(await dk.releaseSnapshotLease(store, PHONE, minute, 'worker-a'), false);
    assert.equal(
      await dk.recordSnapshotWithLease(store, PHONE, minute, 'worker-a', {
        status: 'failed',
        files: [],
        error: 'stale-overwrite',
      }),
      false,
    );
    assert.equal(
      await dk.recordSnapshotWithLease(store, PHONE, minute, 'worker-b', {
        status: 'done',
        files: ['ch1.jpg'],
      }),
      true,
    );
    const snapRow = await dk.one<{ status: string; error: string | null; attempts: number }>(
      store,
      'SELECT status, error, attempts FROM snapshots WHERE phone = $1 AND minute = $2',
      [PHONE, minute],
    );
    assert.deepEqual(snapRow, { status: 'done', error: null, attempts: 1 });
  }),
);

test(
  'durable schedule_runs uses real text schedules.id before last_due and reclaims crashed running leases',
  withServer(async ({ app, store }) => {
    await dk.createUser(store, {
      username: 'sched-admin',
      password: 'TestPassword!234',
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.registerGate(store, GATE_A, 'sched-admin');
    const created = must(
      await dk.saveSchedule(store, PHONE, 'sched-admin', {
        days: [0, 1, 2, 3, 4, 5, 6],
        time: '00:00',
        actions: ['transactions'],
        enabled: true,
      }),
    );
    // Force schedule to be past-due by backdating last_due.
    const pastDue = new Date(Date.now() - 2 * 24 * 3600_000).toISOString();
    await dk.updateScheduleRun(store, created.id, { lastDue: pastDue });

    // Check checkSchedules() runs synchronously against real text schedules.id and persists schedule_runs before last_due.
    const seenOrder: string[] = [];
    const origConnect = store.pool.connect.bind(store.pool);
    store.pool.connect = ((
      cb?: (
        err: Error | undefined,
        client: pg.PoolClient | undefined,
        done: (release?: unknown) => void,
      ) => void,
    ) => {
      if (typeof cb === 'function') {
        origConnect(cb);
        return undefined;
      }
      return origConnect().then((client) => {
        const origClientQuery = client.query.bind(client);
        client.query = ((...args: unknown[]) => {
          const sql = args[0];
          if (typeof sql === 'string' && sql.includes('INSERT INTO schedule_runs')) {
            seenOrder.push('insert_schedule_run');
          } else if (
            typeof sql === 'string' &&
            sql.includes('UPDATE schedules') &&
            sql.includes('last_due')
          ) {
            seenOrder.push('update_last_due');
          }
          return Reflect.apply(origClientQuery, client, args) as Promise<pg.QueryResult>;
        }) as typeof client.query;
        return client;
      });
    }) as typeof store.pool.connect;
    try {
      await app.modules.jobs.checkSchedules();
    } finally {
      store.pool.connect = origConnect;
    }

    const insertIdx = seenOrder.indexOf('insert_schedule_run');
    const updateIdx = seenOrder.indexOf('update_last_due');
    assert.ok(insertIdx >= 0, 'expected INSERT INTO schedule_runs');
    assert.ok(updateIdx > insertIdx, 'expected schedule_runs insert before last_due update');

    const runRow = await dk.one<{ schedule_id: string; status: string }>(
      store,
      'SELECT schedule_id, status FROM schedule_runs WHERE schedule_id = $1 ORDER BY id DESC LIMIT 1',
      [created.id],
    );
    assert.equal(runRow?.schedule_id, created.id);

    // Wait briefly for in-flight schedule run to settle before simulating crashed running lease reclaim.
    const deadline = Date.now() + 5_000;
    while (!app.modules.jobs.jobsIdle() && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }

    // Insert a crashed 'running' row with an expired lease and verify checkSchedules() reclaims it.
    const crashedDue = new Date(Date.now() - 60_000).toISOString();
    const crashedId = must(
      await dk.one<{ id: number }>(
        store,
        `INSERT INTO schedule_runs (schedule_id, phone, due_at, status, locked_by, locked_until)
         VALUES ($1, $2, $3, 'running', 'dead-worker', now() - interval '10 seconds')
         RETURNING id`,
        [created.id, PHONE, crashedDue],
      ),
    ).id;
    await app.modules.jobs.checkSchedules();
    const reclaimDeadline = Date.now() + 5_000;
    while (!app.modules.jobs.jobsIdle() && Date.now() < reclaimDeadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    const reclaimed = must(
      await dk.one<{
        id: number;
        locked_by: string | null;
        status: string;
        finished_at: string | null;
      }>(store, 'SELECT id, locked_by, status, finished_at FROM schedule_runs WHERE id = $1', [
        crashedId,
      ]),
    );
    assert.equal(reclaimed.id, crashedId);
    assert.notEqual(reclaimed.locked_by, 'dead-worker');
    assert.ok(reclaimed.status === 'done' || reclaimed.status === 'failed');
    assert.ok(reclaimed.finished_at !== null);
  }),
);

// ---------------------------------------------------------------------------------------------------------------
// 3. RateLimiterPostgres, Transactional updateGateLogin & TaskGroup (R-2=B, H-11, PR1-17)

test(
  'RateLimiterPostgres: IPv4-mapped IPv6 unwrapping, IPv6 /64 bucketing, sweepExpiredRateLimits, and failClosed 503',
  withStore(async (store) => {
    assert.equal(dk.normalizeRateLimitIp('::ffff:192.0.2.42'), '192.0.2.42');
    assert.equal(dk.normalizeRateLimitIp('192.0.2.42'), '192.0.2.42');
    assert.equal(dk.normalizeRateLimitIp('2001:0db8:0001:0002::1'), '2001:db8:1:2::/64');
    assert.equal(dk.normalizeRateLimitIp('2001:db8:1:2:abcd:ef01:2345:6789'), '2001:db8:1:2::/64');
    assert.equal(dk.normalizeRateLimitIp('[2001:db8:1:2::99]'), '2001:db8:1:2::/64');

    const limiter = dk.createPgRateLimiter(store.pool, {
      keyPrefix: 't_ipv6',
      points: 2,
      duration: 60,
      schemaName: store.schema,
    });
    const host1 = dk.normalizeRateLimitIp('2001:db8:1:2::1');
    const host2 = dk.normalizeRateLimitIp('2001:db8:1:2:ffff::9999');
    assert.equal(host1, host2);

    assert.equal((await limiter.consume(host1)).allowed, true);
    assert.equal((await limiter.consume(host2)).allowed, true);
    const blocked = await limiter.consume(host1);
    assert.equal(blocked.allowed, false);
    assert.ok(blocked.retryAfterSec >= 1);

    // sweepExpiredRateLimits removes expired rows while keeping live ones.
    await dk.run(
      store,
      `INSERT INTO rate_limit_buckets (key, points, expire)
       VALUES ('t_exp:old', 5, $1), ('t_exp:live', 5, $2)`,
      [Date.now() - 10_000, Date.now() + 60_000],
    );
    const swept = await dk.sweepExpiredRateLimits(store);
    assert.ok(swept >= 1);
    assert.equal(
      await dk.one(store, "SELECT 1 FROM rate_limit_buckets WHERE key = 't_exp:old'"),
      undefined,
    );
    assert.ok(await dk.one(store, "SELECT 1 FROM rate_limit_buckets WHERE key = 't_exp:live'"));

    // failClosed: true throws HTTP 503 RATE_LIMIT_UNAVAILABLE on DB pool failure.
    const deadPool = new pg.Pool(TEST_DB);
    await deadPool.end();
    const failClosed = dk.createPgRateLimiter(deadPool, {
      keyPrefix: 't_closed',
      points: 5,
      duration: 60,
      failClosed: true,
      schemaName: store.schema,
    });
    await assert.rejects(
      () => failClosed.consume('192.0.2.1'),
      (err: Error & { status?: number; code?: string }) =>
        err.status === 503 && err.code === 'RATE_LIMIT_UNAVAILABLE',
    );
  }),
);

test(
  'concurrent updateGateLogin calls do not clobber disjoint fields (H-11)',
  withStore(async (store) => {
    await dk.createUser(store, {
      username: 'gl-admin',
      password: 'TestPassword!234',
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.registerGate(store, GATE_A, 'gl-admin');

    await Promise.all([
      dk.updateGateLogin(store, PHONE, { masterCode: '9876' }),
      dk.updateGateLogin(store, PHONE, { dksUser: 'updated-dks-user' }),
    ]);

    const after = must(await dk.getGate(store, PHONE));
    assert.equal(after.masterCode, '9876');
    assert.equal(after.dksUser, 'updated-dks-user');
  }),
);

test(
  'Application stop() drains in-flight background TaskGroup work before closing DB pools',
  withServer(
    async ({ app, store }) => {
      const started = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      let taskCompleted = false;
      let poolEndedBeforeTaskDone = false;

      const origEnd = store.pool.end.bind(store.pool);
      store.pool.end = async () => {
        if (!taskCompleted) poolEndedBeforeTaskDone = true;
        return origEnd();
      };

      const origQuery = store.db.query.bind(store.db);
      let held = false;
      store.db.query = (async (sql: string, params?: unknown[]) => {
        if (!held && typeof sql === 'string' && sql.includes('FROM emails')) {
          held = true;
          started.resolve();
          await gate.promise;
          const result = await origQuery(sql, params);
          taskCompleted = true;
          return result;
        }
        return origQuery(sql, params);
      }) as typeof store.db.query;

      app.modules.mail.sendEmails();
      await started.promise;

      const stopPromise = app.stop('test-drain');
      await Promise.resolve();
      assert.equal(poolEndedBeforeTaskDone, false, 'pool must not close while task is in flight');
      gate.resolve();
      await stopPromise;
      assert.equal(poolEndedBeforeTaskDone, false, 'pool closed before background task finished');
    },
    {},
    {
      mailer: {
        sendMail: async () => ({}),
        verify: async () => true,
      } as unknown as dk.Mailer,
    },
  ),
);

// ---------------------------------------------------------------------------------------------------------------
// 4. Migration 0009 Full Matrix (A3-05, A3-06, A4-06)

test(
  'greenfield openStore seeds schema_migrations versions 1..10',
  withDir(async (dir) => {
    const keyFile = makeKeyFile(dir);
    const schema = `t_${crypto.randomBytes(6).toString('hex')}`;
    const store = await dk.openStore({ connection: TEST_DB, keyFile, schema });
    try {
      const rows = await dk.all<{ version: number; name: string }>(
        store,
        'SELECT version, name FROM schema_migrations ORDER BY version',
      );
      assert.deepEqual(
        rows.map((r) => r.version),
        [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
      );
      assert.equal(rows[8]?.name, '0009_audit_hardening_foundational');
      assert.equal(rows[9]?.name, '0010_purge_legacy_mcp_sessions');
    } finally {
      await dropStore(store);
    }
  }),
);

test(
  'migration 0008 -> 0009 upgrades real text schedule ID, quarantines pre-0009 OTA, backfills signed_in_at, normalizes unknown emails.kind, and second boot preserves post-0009 rows',
  withDir(async (dir) => {
    const keyFile = makeKeyFile(dir);
    const schema = `t_${crypto.randomBytes(6).toString('hex')}`;
    let store = await seedVersion8Schema(schema, keyFile);
    try {
      await dk.run(
        store,
        `INSERT INTO users (username, password_hash, dark, must_change, created_at, created_by, sign_ins)
         VALUES ('founder', 'hash', false, false, now(), 'setup', 0)`,
      );
      await dk.registerGate(store, GATE_A, 'founder');

      const sch = must(
        await dk.saveSchedule(store, PHONE, 'founder', {
          days: [1],
          time: '09:00',
          actions: ['transactions'],
          enabled: true,
        }),
      );
      assert.ok((sch.id.length > 0 && Number.isNaN(Number(sch.id))) || sch.id.length === 16);

      // Seed pre-0009 OTA release, pre-0009 session, and legacy unknown emails.kind row.
      await dk.run(
        store,
        `INSERT INTO bridge_ota_releases (id, board_variant, version, sha256, size_bytes, file_path)
         VALUES ('ota_legacy_pre0009', 'p4-eth', '1.0.0', $1, 16, '/tmp/legacy.bin')`,
        ['1'.repeat(64)],
      );
      const sessCreated = '2025-05-01T12:00:00.000Z';
      await dk.run(
        store,
        `INSERT INTO sessions (token_hash, username, created_at, last_seen)
         VALUES ($1, $2, $3, $3)`,
        ['e'.repeat(64), 'founder', sessCreated],
      );
      const legacyEmailId = must(
        await dk.one<{ id: number }>(
          store,
          `INSERT INTO emails (to_addr, subject, kind, status, attempts, next_try, created_at)
           VALUES ('legacy@example.test', 'Legacy', 'legacy_unknown_kind', 'sent', 0, now(), now())
           RETURNING id`,
        ),
      ).id;

      await dk.closeStore(store);

      // First upgrade boot: 0008 -> 0009.
      store = await dk.openStore({ connection: TEST_DB, keyFile, schema });

      // Real text schedule ID accepted by schedule_runs FK.
      await dk.run(
        store,
        `INSERT INTO schedule_runs (schedule_id, phone, due_at, status)
         VALUES ($1, $2, now(), 'queued')`,
        [sch.id, PHONE],
      );

      // Pre-0009 OTA row quarantined.
      const preOta = await dk.one<{ quarantined_at: string | null }>(
        store,
        "SELECT quarantined_at FROM bridge_ota_releases WHERE id = 'ota_legacy_pre0009'",
      );
      assert.ok(preOta?.quarantined_at, 'pre-0009 OTA row must be quarantined');

      // Pre-0009 session backfilled signed_in_at = created_at.
      const preSess = await dk.one<{ signed_in_at: string; created_at: string }>(
        store,
        'SELECT signed_in_at, created_at FROM sessions WHERE token_hash = $1',
        ['e'.repeat(64)],
      );
      assert.equal(preSess?.signed_in_at, preSess?.created_at);

      // Legacy unknown emails.kind normalized to 'access'.
      const emailAfter = await dk.one<{ kind: string }>(
        store,
        'SELECT kind FROM emails WHERE id = $1',
        [legacyEmailId],
      );
      assert.equal(emailAfter?.kind, 'access');

      // Seed post-0009 OTA row (unquarantined) and post-0009 session with distinct signed_in_at.
      await dk.run(
        store,
        `INSERT INTO bridge_ota_releases (id, board_variant, version, sha256, size_bytes, file_path, source, gate_phone, quarantined_at)
         VALUES ('ota_post_0009', 'p4-eth', '2.0.0', $1, 16, '/tmp/post.bin', 'github', NULL, NULL)`,
        ['2'.repeat(64)],
      );
      const postSignedIn = '2026-06-01T10:00:00.000Z';
      await dk.run(
        store,
        `INSERT INTO sessions (token_hash, username, created_at, last_seen, signed_in_at)
         VALUES ($1, $2, '2026-05-01T10:00:00.000Z', '2026-06-01T10:00:00.000Z', $3)`,
        ['f'.repeat(64), 'founder', postSignedIn],
      );

      // Second boot: runMigrations must NOT re-quarantine post-0009 OTA rows or overwrite signed_in_at (A3-05).
      await dk.runMigrations(store, SCHEMA_SQL);
      const postOta = await dk.one<{ quarantined_at: string | null }>(
        store,
        "SELECT quarantined_at FROM bridge_ota_releases WHERE id = 'ota_post_0009'",
      );
      assert.equal(postOta?.quarantined_at, null);
      const postSess = await dk.one<{ signed_in_at: string }>(
        store,
        'SELECT signed_in_at FROM sessions WHERE token_hash = $1',
        ['f'.repeat(64)],
      );
      assert.equal(postSess?.signed_in_at, postSignedIn);
    } finally {
      await dropStore(store);
    }
  }),
);

test(
  'same-DB two-schema migration installs every conrelid-qualified 0009 constraint in schemaB when schemaA already defines them (A3-06)',
  withDir(async (dir) => {
    const keyFile = makeKeyFile(dir);
    const schemaA = `t_a_${crypto.randomBytes(5).toString('hex')}`;
    const schemaB = `t_b_${crypto.randomBytes(5).toString('hex')}`;

    const storeA = await dk.openStore({ connection: TEST_DB, keyFile, schema: schemaA });
    let storeB = await seedVersion8Schema(schemaB, keyFile);
    try {
      await dk.closeStore(storeB);
      // Upgrade schemaB 0008 -> 0009 in the same database where schemaA already has all 0009 constraints.
      storeB = await dk.openStore({ connection: TEST_DB, keyFile, schema: schemaB });

      const expectedConstraints = [
        'bridge_console_auth_status_check',
        'bridge_ota_releases_source_check',
        'emails_kind_check',
        'gate_domains_status_check',
        'gate_jobs_state_check',
        'gate_share_invites_inviter_check',
        'login_audit_outcome_check',
        'oauth_auth_codes_client_type_check',
        'oauth_consents_client_type_check',
        'oauth_grants_client_type_check',
        'resident_requests_status_check',
        'schedule_runs_status_check',
        'snapshots_status_check',
        'suspicious_reports_status_check',
      ];

      const installed = await dk.all<{ conname: string; def: string }>(
        storeB,
        `SELECT c.conname, pg_get_constraintdef(c.oid) AS def
         FROM pg_constraint c
         JOIN pg_namespace n ON n.oid = c.connamespace
         WHERE n.nspname = $1 AND c.conname = ANY($2::text[])
         ORDER BY c.conname`,
        [schemaB, expectedConstraints],
      );
      assert.deepEqual(
        installed.map((r) => r.conname),
        expectedConstraints,
      );
      const byName = new Map(installed.map((r) => [r.conname, r.def]));
      assert.match(must(byName.get('emails_kind_check')), /share_invite/);
      assert.match(must(byName.get('login_audit_outcome_check')), /rate_limited/);
      assert.match(must(byName.get('oauth_grants_client_type_check')), /mcp/);
      assert.match(must(byName.get('bridge_ota_releases_source_check')), /github/);
      assert.match(must(byName.get('snapshots_status_check')), /removed/);
    } finally {
      await dropStore(storeB);
      await dropStore(storeA);
    }
  }),
);

// ---------------------------------------------------------------------------------------------------------------
// 5. Wave 2 Round 1 Group A Regressions (W2A1-02, -04, -09, -10, -14, -17)

test(
  'W2A1-02: 3 simultaneous POST /pull return strictly one 202 and two 409',
  withServer(async ({ store, call, dks }) => {
    await dk.createUser(store, {
      username: 'pull-admin',
      password: 'TestPassword!234',
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.registerGate(store, GATE_A, 'pull-admin');
    const cookie = await signIn(call, 'pull-admin', 'TestPassword!234');
    dks.hold(150);
    const results = await Promise.all([
      call('POST', `/api/gates/${PHONE}/pull`, { cookie, body: { what: 'residents' } }),
      call('POST', `/api/gates/${PHONE}/pull`, { cookie, body: { what: 'residents' } }),
      call('POST', `/api/gates/${PHONE}/pull`, { cookie, body: { what: 'residents' } }),
    ]);
    const statuses = results.map((r) => r.status).sort((a, b) => a - b);
    assert.deepEqual(statuses, [202, 409, 409]);
  }),
);

test(
  'W2A1-02: two lock managers with a suspended transfer refuse the second until the first settles',
  withStore(async (store) => {
    await dk.createUser(store, {
      username: 'lm-admin',
      password: 'TestPassword!234',
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.registerGate(store, GATE_A, 'lm-admin');
    const rec = must(await dk.getGate(store, PHONE));
    const gate = {
      ...rec,
      role: 'admin' as const,
      user: rec.dksUser,
      password: rec.dksPassword,
      actor: 'lm-admin',
      dir: '/tmp',
    };
    const poolA = dk.createPgLockPool(store, { max: 2 });
    const poolB = dk.createPgLockPool(store, { max: 2 });
    try {
      const lmA = createLockManager({ store, siteNameOf: async () => 'Gate A', pgLocks: poolA });
      const lmB = createLockManager({ store, siteNameOf: async () => 'Gate A', pgLocks: poolB });
      const claimA = await lmA.acquireAccount(gate);
      const { release } = lmA.adoptClaim(claimA);
      try {
        await assert.rejects(
          () => lmB.acquireAccount(gate),
          (err: unknown) =>
            typeof err === 'object' && err !== null && 'status' in err && err.status === 409,
        );
      } finally {
        await release('done');
      }
      const claimB = await lmB.acquireAccount(gate);
      await lmB.releaseAccountAsync(claimB, 'done');
    } finally {
      await poolB.close(200);
      await poolA.close(200);
    }
  }),
);

const syntheticTestGate = (phoneNumber: string, user: string) => ({
  phoneNumber,
  connType: 'dks_cellular' as const,
  masterCode: '1234',
  dksUser: user,
  dksPassword: 'p',
  dksPhone: '',
  netHost: '',
  netPort: 0,
  serialDevice: '',
  serialBaud: 9600,
  addedBy: 'test',
  addedAt: T1,
  systemFamily: 'series30' as const,
  boardModel: null,
  boardRevision: null,
  memPlus: null,
  boardInfo: null,
  role: 'admin' as const,
  user,
  password: 'p',
  actor: 'test',
  dir: '/tmp',
});

test(
  'W2A2-01: 17 adopted jobs hold claims at once on default 16-conn lock pool and an 18th short claim succeeds',
  withStore(async (store) => {
    const lockPool = dk.createPgLockPool(store);
    const lm = createLockManager({ store, siteNameOf: async () => 'Gate', pgLocks: lockPool });
    const adopted: {
      signal: AbortSignal;
      confirm: () => Promise<void>;
      release: (state?: 'done' | 'failed' | 'cancelled') => Promise<void>;
    }[] = [];
    const makeGate = (i: number) =>
      syntheticTestGate(`555200${String(i).padStart(4, '0')}`, `u${i}`);
    try {
      for (let i = 0; i < 17; i++) {
        const claim = await lm.acquireAccount(makeGate(i));
        adopted.push(lm.adoptClaim(claim));
      }
      assert.equal(adopted.length, 17);
      const claim18 = await lm.acquireAccount(makeGate(17));
      try {
        assert.equal(lockPool.activeCount, 1);
      } finally {
        await lm.releaseAccountAsync(claim18, 'done');
      }
      const running = await dk.one<{ n: number }>(
        store,
        `SELECT count(*)::int AS n FROM gate_jobs WHERE state = 'running' AND lock_key LIKE 'gate:555200%'`,
      );
      assert.equal(running?.n, 17);
    } finally {
      await Promise.all(adopted.map((a) => a.release('done')));
      await lockPool.close(200);
    }
  }),
);

test(
  'W2A2-01: full lock pool of non-adopted holds fails the next claim with 409 via 55P03',
  withStore(async (store) => {
    const lockPool = dk.createPgLockPool(store, { max: 2, connectionTimeoutMillis: 150 });
    const lm = createLockManager({ store, siteNameOf: async () => 'Gate', pgLocks: lockPool });
    const makeGate = (i: number) =>
      syntheticTestGate(`555210${String(i).padStart(4, '0')}`, `s${i}`);
    const hold0 = await lm.acquireAccount(makeGate(0));
    const hold1 = await lm.acquireAccount(makeGate(1));
    try {
      assert.equal(lockPool.activeCount, 2);
      await assert.rejects(
        () => lockPool.acquire('pool-full-key'),
        (err: unknown) =>
          typeof err === 'object' && err !== null && 'code' in err && err.code === '55P03',
      );
      await assert.rejects(
        () => lm.acquireAccount(makeGate(2)),
        (err: unknown) =>
          typeof err === 'object' && err !== null && 'status' in err && err.status === 409,
      );
    } finally {
      await lm.releaseAccountAsync(hold0, 'done');
      await lm.releaseAccountAsync(hold1, 'done');
      await lockPool.close(200);
    }
  }),
);

test('W2A2-01: lost gate_jobs lease aborts a pull, while an in-progress write finishes and fails without saving check pull', (t) =>
  withServer(async ({ app, store }) => {
    t.mock.timers.enable({ apis: ['setInterval'] });
    await dk.createUser(store, {
      username: 'lease-admin',
      password: 'TestPassword!234',
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.registerGate(store, GATE_A, 'lease-admin');
    const files = syntheticGate();
    await dk.applyPull(
      store,
      PHONE,
      { 'names.bin': files.names, 'phone.bin': files.phone, 'cards.bin': files.cards },
      255,
    );
    const rec = must(await dk.getGate(store, PHONE));
    const gate = app.modules.context.asGate(rec, 'admin', 'lease-admin');

    const lockPool = dk.createPgLockPool(store, { max: 4 });
    const takeOverGateJobsForGate = async (lockKey: string): Promise<void> => {
      const updated = await dk.run(
        store,
        `UPDATE gate_jobs SET locked_by = 'other-worker'
         WHERE lock_key = $1 AND state = 'running'`,
        [lockKey],
      );
      assert.ok(updated > 0, `expected running gate_jobs row for ${lockKey}`);
    };
    let onRenewSettled: (() => void) | null = null;
    const origQuery = store.db.query.bind(store.db);
    const observedStore: dk.Store = {
      ...store,
      db: Object.assign(Object.create(store.db) as dk.Store['db'], {
        query: (...args: unknown[]) => {
          const result: unknown = Reflect.apply(origQuery, store.db, args);
          if (typeof args[0] === 'string' && args[0].includes('SET locked_until')) {
            void Promise.resolve(result).finally(() => onRenewSettled?.());
          }
          return result;
        },
      }),
    };
    const makeTestJobs = (transportFor: typeof app.modules.context.transportFor) => {
      const deps = {
        ...app.modules.context,
        ...app.modules.editing,
        ...app.modules.mail,
        ...app.modules.push,
        ...app.modules.snapshots,
        ...app.modules.webhooks,
        store: observedStore,
        transportFor,
      };
      return createJobs(deps, createLockManager({ ...deps, pgLocks: lockPool }));
    };

    try {
      // 1. Pull MUST abort when gate_jobs lease is taken over mid-pull.
      let pullSawAbort = false;
      const pullStarted = Promise.withResolvers<void>();
      const pullJobs = makeTestJobs(() => ({
        kind: 'soap',
        pull: async (_what, _req, opts) => {
          pullStarted.resolve();
          const sig = must(opts?.signal);
          const aborted = Promise.withResolvers<never>();
          const onAbort = () => {
            pullSawAbort = true;
            aborted.reject(sig.reason instanceof Error ? sig.reason : new Error('aborted'));
          };
          if (sig.aborted) onAbort();
          else sig.addEventListener('abort', onAbort, { once: true });
          await aborted.promise;
          return { files: {} };
        },
        push: async () => ({ status: 'ok' }),
        checkRelays: async () => [],
        controlRelays: async () => ({ before: [], settings: '', reply: '', after: [] }),
      }));
      const pullClaim = await pullJobs.acquireAccount(gate);
      const pullPromise = pullJobs.startPull(gate, 'residents', pullClaim);
      await pullStarted.promise;
      await takeOverGateJobsForGate(`gate:${PHONE}`);
      t.mock.timers.tick(100_000);
      const pulled = await pullPromise;
      assert.equal(pullSawAbort, true);
      assert.equal(pulled.state, 'failed');
      const survivingPullTakeover = await dk.one<{ n: number }>(
        store,
        `SELECT count(*)::int AS n FROM gate_jobs
         WHERE lock_key = $1 AND state = 'running' AND locked_by = 'other-worker'`,
        [`gate:${PHONE}`],
      );
      assert.ok((survivingPullTakeover?.n ?? 0) > 0, 'release must not clear other worker claim');
      await dk.run(
        store,
        `UPDATE gate_jobs SET state = 'cancelled', updated_at = now(), locked_until = NULL, locked_by = NULL
         WHERE lock_key = $1 AND locked_by = 'other-worker'`,
        [`gate:${PHONE}`],
      );

      // 2. Send already inside push() MUST finish writing, then fail without saving its check pull.
      const beforeRows = await dk.all<{ copy: string; name: string; saved_at: Date }>(
        store,
        'SELECT copy, name, saved_at FROM gate_files WHERE phone = $1 ORDER BY copy, name',
        [PHONE],
      );
      let pushCompleted = false;
      let pushSawSignal = false;
      const pushStarted = Promise.withResolvers<void>();
      const releasePush = Promise.withResolvers<void>();
      let sentFiles: dk.BoardFiles = {
        'names.bin': files.names,
        'phone.bin': files.phone,
        'cards.bin': files.cards,
      };
      const sendJobs = makeTestJobs(() => ({
        kind: 'soap',
        pull: async () => ({ files: sentFiles }),
        push: async (_req, opts) => {
          sentFiles = opts.files;
          pushSawSignal = opts.signal !== undefined;
          pushStarted.resolve();
          await releasePush.promise;
          pushCompleted = true;
          return { status: 'ok' };
        },
        checkRelays: async () => [],
        controlRelays: async () => ({ before: [], settings: '', reply: '', after: [] }),
      }));
      const prepared = await sendJobs.prepareGateSend(gate);
      const sendClaim = await sendJobs.acquireAccount(gate, { send: true });
      const sendPromise = sendJobs.startSend(gate, prepared, sendClaim);
      await pushStarted.promise;
      const renewDone = Promise.withResolvers<void>();
      onRenewSettled = renewDone.resolve;
      await takeOverGateJobsForGate(`gate:${PHONE}`);
      t.mock.timers.tick(100_000);
      await renewDone.promise;
      onRenewSettled = null;
      await Promise.resolve();
      releasePush.resolve();
      const sent = await sendPromise;
      assert.equal(pushSawSignal, false, 'push() must never receive AbortSignal');
      assert.equal(pushCompleted, true, 'in-progress push() must finish despite lost lease');
      assert.equal(sent.state, 'failed');
      const afterRows = await dk.all<{ copy: string; name: string; saved_at: Date }>(
        store,
        'SELECT copy, name, saved_at FROM gate_files WHERE phone = $1 ORDER BY copy, name',
        [PHONE],
      );
      assert.deepEqual(afterRows, beforeRows, 'check pull must not be saved after losing lease');
      const survivingSendTakeover = await dk.one<{ n: number }>(
        store,
        `SELECT count(*)::int AS n FROM gate_jobs
         WHERE lock_key = $1 AND state = 'running' AND locked_by = 'other-worker'`,
        [`gate:${PHONE}`],
      );
      assert.ok((survivingSendTakeover?.n ?? 0) > 0, 'release must not clear other worker claim');

      // 3. pulseRelay MUST fail before opening the gate when gate_jobs lease is taken over in checkRelays.
      await dk.run(
        store,
        `UPDATE gate_jobs SET state = 'cancelled', updated_at = now(), locked_until = NULL, locked_by = NULL
         WHERE phone = $1 AND locked_by = 'other-worker'`,
        [PHONE],
      );
      let controlCalls = 0;
      const pulseJobs = makeTestJobs(() => ({
        kind: 'soap',
        pull: async () => ({ files: {} }),
        push: async () => ({ status: 'ok' }),
        checkRelays: async () => {
          await dk.run(
            store,
            `UPDATE gate_jobs SET locked_by = 'other-worker'
             WHERE phone = $1 AND state = 'running'`,
            [PHONE],
          );
          return [{ relay: 0, code: '0', state: 'Off' }];
        },
        controlRelays: async () => {
          controlCalls++;
          return { before: [], settings: '', reply: '', after: [] };
        },
      }));
      await assert.rejects(() => pulseJobs.pulseRelay(gate, 0, 2));
      assert.equal(controlCalls, 0);
      const timerRows = await dk.all<{ relay: number }>(
        store,
        'SELECT relay FROM relay_timers WHERE phone = $1',
        [PHONE],
      );
      assert.equal(timerRows.length, 0);
    } finally {
      await lockPool.close(200);
    }
  })());

test('W2A2-01: repeated renewal DB errors abort the claim before its lease expires', (t) =>
  withStore(async (store) => {
    t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1_700_000_000_000 });
    let failRenew = false;
    let onRenewAttempt: (() => void) | null = null;
    const origQuery = store.db.query.bind(store.db);
    const wrappedDb = Object.assign(Object.create(store.db) as dk.Store['db'], {
      query: (...args: unknown[]) => {
        if (failRenew && typeof args[0] === 'string' && args[0].includes('SET locked_until')) {
          const err = new Error('DB unreachable');
          onRenewAttempt?.();
          return Promise.reject(err);
        }
        const result: unknown = Reflect.apply(origQuery, store.db, args);
        return result;
      },
    });
    const wrappedStore: dk.Store = { ...store, db: wrappedDb };
    const lockPool = dk.createPgLockPool(store, { max: 2 });
    const lm = createLockManager({
      store: wrappedStore,
      siteNameOf: async () => 'Gate',
      pgLocks: lockPool,
    });
    const gate = syntheticTestGate('5552200001', 'renew-user');
    const flushTick = async () => {
      const seen = Promise.withResolvers<void>();
      onRenewAttempt = seen.resolve;
      t.mock.timers.tick(100_000);
      await seen.promise;
      onRenewAttempt = null;
      await Promise.resolve();
      await Promise.resolve();
    };
    try {
      const claim = await lm.acquireAccount(gate);
      const adopted = lm.adoptClaim(claim);
      failRenew = true;

      // 1st failed heartbeat at +100s (next heartbeat at +200s < +300s expiry): stays alive.
      await flushTick();
      assert.equal(adopted.signal.aborted, false);

      // 2nd failed heartbeat at +200s (next heartbeat at +300s >= +300s expiry): aborts BEFORE expiry.
      await flushTick();
      assert.equal(adopted.signal.aborted, true);

      await adopted.release('failed');
    } finally {
      await lockPool.close(200);
    }
  })());

test(
  'W2A1-04: 21 due relay timers where first 20 are offline still release the 21st in one tick and preserve backoff',
  withServer(async ({ app, store }) => {
    await dk.createUser(store, {
      username: 'timer-admin',
      password: 'TestPassword!234',
      createdBy: 'test',
      mustChangePassword: false,
    });
    // Seed 19 offline serial_bridge gates + 1 failing DKS Cloud gate (with backoff) before the 21st online gate.
    const baseMs = Date.now() - 60_000;
    for (let i = 0; i < 19; i++) {
      const phone = `55510${String(i).padStart(2, '0')}`;
      const bridgeId = `deadbeef000000${i.toString(16).padStart(2, '0')}`;
      await dk.run(
        store,
        `INSERT INTO managed_gates (phone, conn_type, bridge_device, master_code, dks_user, dks_password, added_by, added_at, verified, system_family)
         VALUES ($1, 'serial_bridge', NULL, $2, '', $3, 'test', $4, true, 'series30')`,
        [phone, dk.encrypt(store, '1234'), dk.encrypt(store, ''), T1],
      );
      await dk.run(
        store,
        `INSERT INTO bridge_devices (id, public_key_spki, name, registered_by, registered_at, gate_phone)
         VALUES ($1, 'spki-test', 'Offline Bridge', 'timer-admin', $2, $3)`,
        [bridgeId, T1, phone],
      );
      await dk.run(store, `UPDATE managed_gates SET bridge_device = $1 WHERE phone = $2`, [
        bridgeId,
        phone,
      ]);
      await dk.run(
        store,
        `INSERT INTO relay_timers (phone, relay, release_at, set_by, created_at)
         VALUES ($1, 1, $2, 'admin', $3)`,
        [phone, new Date(baseMs + i * 100).toISOString(), T1],
      );
    }
    const backoffPhone = '5551019';
    await dk.run(
      store,
      `INSERT INTO managed_gates (phone, conn_type, master_code, dks_user, dks_password, added_by, added_at, verified, system_family)
       VALUES ($1, 'dks_cellular', $2, 'backoff-user', $3, 'test', $4, true, 'series30')`,
      [backoffPhone, dk.encrypt(store, '1234'), dk.encrypt(store, 'pw'), T1],
    );
    await dk.run(
      store,
      `INSERT INTO relay_timers (phone, relay, release_at, set_by, created_at)
       VALUES ($1, 1, $2, 'admin', $3)`,
      [backoffPhone, new Date(baseMs + 1900).toISOString(), T1],
    );
    // 21st gate is online (DKS Cloud) with a newer due timer.
    await dk.registerGate(store, GATE_A, 'timer-admin');
    const due21 = new Date(baseMs + 5_000).toISOString();
    await dk.run(
      store,
      `INSERT INTO relay_timers (phone, relay, release_at, set_by, created_at)
       VALUES ($1, 1, $2, 'admin', $3)`,
      [PHONE, due21, T1],
    );

    let backoffCalls = 0;
    let released21 = false;
    const timerJobs = createJobs({
      ...app.modules.context,
      ...app.modules.editing,
      ...app.modules.mail,
      ...app.modules.push,
      ...app.modules.snapshots,
      ...app.modules.webhooks,
      transportFor: (g) => ({
        kind: 'soap',
        pull: async () => ({ files: {} }),
        push: async () => ({ status: 'ok' }),
        checkRelays: async () => [],
        controlRelays: async (desired) => {
          if (g.phoneNumber === backoffPhone) {
            backoffCalls++;
            throw new Error('temporary failure');
          }
          if (g.phoneNumber === PHONE && desired[1] === false) released21 = true;
          return { before: [], settings: '', reply: '', after: [] };
        },
      }),
    });
    await timerJobs.checkRelayTimers();
    assert.equal(released21, true, '21st due timer must be released in the very first tick');
    assert.equal(backoffCalls, 1);
    // Second tick must preserve backoff on the 20th timer rather than retrying immediately.
    await timerJobs.checkRelayTimers();
    assert.equal(
      backoffCalls,
      1,
      'backoff must survive across ticks when all due timers are claimed',
    );
    assert.equal(
      await dk.one(store, 'SELECT 1 FROM relay_timers WHERE phone = $1 AND relay = 1', [PHONE]),
      undefined,
    );
    const remainingOffline = must(
      await dk.one<{ c: number }>(
        store,
        `SELECT COUNT(*)::int AS c FROM relay_timers WHERE phone LIKE '55510%'`,
      ),
    ).c;
    assert.equal(remainingOffline, 20);
  }),
);

test(
  'W2A1-09: queued schedule runs requeue on stop with no lease, and failing getSchedule requeues',
  withServer(async ({ app, store }) => {
    await dk.createUser(store, {
      username: 'sched-stop-admin',
      password: 'TestPassword!234',
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.registerGate(store, GATE_A, 'sched-stop-admin');
    const sch1 = must(
      await dk.saveSchedule(store, PHONE, 'sched-stop-admin', {
        days: [0, 1, 2, 3, 4, 5, 6],
        time: '00:00',
        actions: ['transactions'],
        enabled: true,
      }),
    );
    const sch2 = must(
      await dk.saveSchedule(store, PHONE, 'sched-stop-admin', {
        days: [0, 1, 2, 3, 4, 5, 6],
        time: '01:00',
        actions: ['transactions'],
        enabled: true,
      }),
    );

    const run1 = must(
      await dk.one<{ id: number }>(
        store,
        `INSERT INTO schedule_runs (schedule_id, phone, due_at, status, locked_by, locked_until)
         VALUES ($1, $2, now() - interval '2 minutes', 'running', 'dead', now() - interval '1 second')
         RETURNING id`,
        [sch1.id, PHONE],
      ),
    ).id;
    const run2 = must(
      await dk.one<{ id: number }>(
        store,
        `INSERT INTO schedule_runs (schedule_id, phone, due_at, status, locked_by, locked_until)
         VALUES ($1, $2, now() - interval '1 minute', 'running', 'dead', now() - interval '1 second')
         RETURNING id`,
        [sch2.id, PHONE],
      ),
    ).id;

    // Simulate getSchedule throwing on the first checkSchedules pass -> both must requeue cleanly.
    const origQuery = store.db.query.bind(store.db);
    let failRead = true;
    store.db.query = (async (sql: string, params?: unknown[]) => {
      if (failRead && typeof sql === 'string' && sql.includes('FROM schedules WHERE')) {
        throw new Error('transient read error');
      }
      return origQuery(sql, params);
    }) as typeof store.db.query;
    try {
      await app.modules.jobs.checkSchedules();
    } finally {
      failRead = false;
      store.db.query = origQuery;
    }

    const afterErr = await dk.all<{
      id: number;
      status: string;
      locked_by: string | null;
      locked_until: string | null;
    }>(
      store,
      'SELECT id, status, locked_by, locked_until FROM schedule_runs WHERE id = ANY($1::bigint[]) ORDER BY id',
      [[run1, run2]],
    );
    assert.deepEqual(
      afterErr.map((r) => ({
        status: r.status,
        locked_by: r.locked_by,
        locked_until: r.locked_until,
      })),
      [
        { status: 'queued', locked_by: null, locked_until: null },
        { status: 'queued', locked_by: null, locked_until: null },
      ],
    );

    // Queue both schedules while stopping right as the first re-reads -> both must end 'queued' with no lease.
    const readStarted = Promise.withResolvers<void>();
    const releaseRead = Promise.withResolvers<void>();
    let pausedOnce = false;
    store.db.query = (async (sql: string, params?: unknown[]) => {
      if (!pausedOnce && typeof sql === 'string' && sql.includes('FROM schedules WHERE')) {
        pausedOnce = true;
        readStarted.resolve();
        await releaseRead.promise;
      }
      return origQuery(sql, params);
    }) as typeof store.db.query;
    try {
      const checkPromise = app.modules.jobs.checkSchedules();
      await readStarted.promise;
      app.modules.jobs.stopNewJobs();
      releaseRead.resolve();
      await checkPromise;
      const deadline = Date.now() + 3_000;
      while (!app.modules.jobs.jobsIdle() && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
    } finally {
      store.db.query = origQuery;
    }

    const afterStop = await dk.all<{
      id: number;
      status: string;
      locked_by: string | null;
      locked_until: string | null;
    }>(
      store,
      'SELECT id, status, locked_by, locked_until FROM schedule_runs WHERE id = ANY($1::bigint[]) ORDER BY id',
      [[run1, run2]],
    );
    assert.deepEqual(
      afterStop.map((r) => ({
        status: r.status,
        locked_by: r.locked_by,
        locked_until: r.locked_until,
      })),
      [
        { status: 'queued', locked_by: null, locked_until: null },
        { status: 'queued', locked_by: null, locked_until: null },
      ],
    );
  }),
);

test(
  'W2A1-10: stop() waits for snapshotsIdle() and drains while an advisory lock is held',
  withServer(async ({ app, store }) => {
    await dk.createUser(store, {
      username: 'drain-admin',
      password: 'TestPassword!234',
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.registerGate(store, GATE_A, 'drain-admin');
    const rec = must(await dk.getGate(store, PHONE));
    const gate = app.modules.context.asGate(rec, 'admin', 'drain-admin');

    let snapshotFinished = false;
    let poolEndedEarly = false;
    const snapGate = Promise.withResolvers<void>();
    const origSnapshotsIdle = app.modules.snapshots.snapshotsIdle;
    app.modules.snapshots.snapshotsIdle = async () => {
      await snapGate.promise;
      snapshotFinished = true;
    };
    const origEnd = store.pool.end.bind(store.pool);
    store.pool.end = async () => {
      if (!snapshotFinished) poolEndedEarly = true;
      return origEnd();
    };

    const claim = await app.modules.jobs.acquireAccount(gate);
    const stopPromise = app.stop('w2a1-10-test');
    await new Promise((r) => setImmediate(r));
    assert.equal(poolEndedEarly, false, 'query pool must not close while lock/snapshot is active');
    app.modules.jobs.releaseAccount(claim);
    const relDeadline = Date.now() + 2_000;
    while (!app.modules.jobs.jobsIdle() && Date.now() < relDeadline) {
      await new Promise((r) => setImmediate(r));
    }
    assert.equal(poolEndedEarly, false, 'query pool must not close before snapshotsIdle resolves');
    snapGate.resolve();
    await stopPromise;
    app.modules.snapshots.snapshotsIdle = origSnapshotsIdle;
    assert.equal(snapshotFinished, true);
    assert.equal(poolEndedEarly, false);
  }),
);

test(
  'W2A1-10: stop() timeout force-closes pgLocks immediately while deferring query pool close until jobsIdle()',
  withServer(async ({ app, store }) => {
    await dk.createUser(store, {
      username: 'timeout-admin',
      password: 'TestPassword!234',
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.registerGate(store, GATE_A, 'timeout-admin');
    const rec = must(await dk.getGate(store, PHONE));
    const gate = app.modules.context.asGate(rec, 'admin', 'timeout-admin');

    let jobSettled = false;
    let poolClosedBeforeJob = false;
    const poolClosed = Promise.withResolvers<void>();
    const origEnd = store.pool.end.bind(store.pool);
    store.pool.end = async () => {
      if (!jobSettled) poolClosedBeforeJob = true;
      await origEnd();
      poolClosed.resolve();
    };

    const claim = await app.modules.jobs.acquireAccount(gate);
    // Stop with a short deadline while a gate claim/advisory lock is still held.
    await (app.stop as (reason?: string, stopWaitMs?: number) => Promise<void>)(
      'w2a1-10-timeout',
      25,
    );
    assert.equal(
      poolClosedBeforeJob,
      false,
      'query pool must not close before held job settles after timeout',
    );
    assert.equal(
      await dk.one<{ ok: number }>(store, 'SELECT 1 AS ok').then((r) => r?.ok),
      1,
      'query pool must stay open while held job is still active',
    );
    jobSettled = true;
    app.modules.jobs.releaseAccount(claim);
    await poolClosed.promise;
    assert.equal(poolClosedBeforeJob, false);
  }),
);

test(
  'W2A1-14: pruneCoordinationTables deletes >7d terminal rows and expired gate_jobs leases while keeping active/recent rows',
  withStore(async (store) => {
    await dk.createUser(store, {
      username: 'ret-admin',
      password: 'TestPassword!234',
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.registerGate(store, GATE_A, 'ret-admin');
    const sch = must(
      await dk.saveSchedule(store, PHONE, 'ret-admin', {
        days: [1],
        time: '09:00',
        actions: ['transactions'],
        enabled: true,
      }),
    );
    await dk.run(
      store,
      `INSERT INTO oauth_grants (id, username, client_id, client_name, client_type, grant_data, refresh_token_hash, expires_at)
       VALUES ('fedcba9876543210', 'ret-admin', 'dk-alexa', 'Alexa', 'alexa', '{}'::jsonb, $1, now() + interval '1 day')`,
      ['b'.repeat(64)],
    );

    // Seed gate_jobs: old terminal, old expired lease, recent terminal, active.
    await dk.run(
      store,
      `INSERT INTO gate_jobs (id, phone, lock_key, kind, state, updated_at, locked_until) VALUES
       ('gj-old-done', $1, 'k1', 'pull', 'done', now() - interval '8 days', NULL),
       ('gj-old-lease', $1, 'k2', 'pull', 'running', now() - interval '8 days', now() - interval '8 days'),
       ('gj-recent-done', $1, 'k3', 'pull', 'done', now() - interval '2 days', NULL),
       ('gj-active', $1, 'k4', 'pull', 'running', now() - interval '8 days', now() + interval '1 hour')`,
      [PHONE],
    );

    // Seed schedule_runs: old terminal, recent terminal, queued.
    await dk.run(
      store,
      `INSERT INTO schedule_runs (schedule_id, phone, due_at, status, created_at, finished_at) VALUES
       ($1, $2, now() - interval '10 days', 'done', now() - interval '10 days', now() - interval '8 days'),
       ($1, $2, now() - interval '3 days', 'failed', now() - interval '3 days', now() - interval '2 days'),
       ($1, $2, now() - interval '9 days', 'queued', now() - interval '9 days', NULL)`,
      [sch.id, PHONE],
    );

    // Seed alexa_event_outbox: old sent, recent sent, queued.
    await dk.run(
      store,
      `INSERT INTO alexa_event_outbox (grant_id, phone, relay, payload, status, created_at, sent_at) VALUES
       ('fedcba9876543210', $1, 1, '{}'::jsonb, 'sent', now() - interval '10 days', now() - interval '8 days'),
       ('fedcba9876543210', $1, 1, '{}'::jsonb, 'failed', now() - interval '3 days', now() - interval '2 days'),
       ('fedcba9876543210', $1, 1, '{}'::jsonb, 'queued', now() - interval '9 days', NULL)`,
      [PHONE],
    );

    await pruneCoordinationTables(store);

    const gjIds = (await dk.all<{ id: string }>(store, 'SELECT id FROM gate_jobs ORDER BY id')).map(
      (r) => r.id,
    );
    assert.deepEqual(gjIds, ['gj-active', 'gj-recent-done']);

    const srStatuses = (
      await dk.all<{ status: string }>(store, 'SELECT status FROM schedule_runs ORDER BY status')
    ).map((r) => r.status);
    assert.deepEqual(srStatuses, ['failed', 'queued']);

    const axStatuses = (
      await dk.all<{ status: string }>(
        store,
        'SELECT status FROM alexa_event_outbox ORDER BY status',
      )
    ).map((r) => r.status);
    assert.deepEqual(axStatuses, ['failed', 'queued']);
  }),
);

test(
  'W2A1-17: PgLockPool configures lock_timeout=10s by default and fires 55P03 on advisory-lock wait',
  withStore(async (store) => {
    const defaultPool = dk.createPgLockPool(store, { max: 2 });
    const fastPool = dk.createPgLockPool(store, { max: 2, lockTimeoutMs: 150 });
    try {
      const res = await defaultPool.pool.query<{ lock_timeout: string }>('SHOW lock_timeout');
      assert.equal(res.rows[0]?.lock_timeout, '10s');

      const holder = await defaultPool.acquire('lock-timeout-key');
      try {
        await assert.rejects(
          () => fastPool.acquire('lock-timeout-key'),
          (err: unknown) =>
            typeof err === 'object' && err !== null && 'code' in err && err.code === '55P03',
        );
      } finally {
        await holder.release();
      }
    } finally {
      await fastPool.close(100);
      await defaultPool.close(100);
    }
  }),
);
