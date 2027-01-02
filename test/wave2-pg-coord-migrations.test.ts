/**
 * Wave 2 regression tests: PostgreSQL advisory locks, `gate_jobs`, fenced `FOR UPDATE SKIP LOCKED`
 * outboxes, durable `schedule_runs`, `RateLimiterPostgres`, transactional `updateGateLogin`,
 * `Application` shutdown `TaskGroup` drain, and migration `0009` full matrix.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { test } from 'node:test';
import pg from 'pg';
import { WebSocket } from 'ws';
import * as dk from '../index.ts';
import { generateDeviceKeyPair, signAuthPayload } from './fixtures/bridge/protocol.mjs';
import { pruneCoordinationTables } from '../web/app.ts';
import { createAlexaNotifier } from '../web/jobs/alexa-notifier.ts';
import { createJobs } from '../web/jobs.ts';
import { createLockManager } from '../web/jobs/lock-manager.ts';
import { must } from './helpers/assert.ts';
import { buffersToFiles, makeOrdinaryGateFixture } from './helpers/cloud-fixtures.ts';
import { holdQueryMatching } from './helpers/hold-query.ts';
import {
  GATE_A,
  PHONE,
  T1,
  TEST_DB,
  dropStore,
  seedGate,
  signIn,
  syntheticGate,
  waitForAppIdle,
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
  'greenfield openStore seeds schema_migrations versions 1..13',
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
        [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13],
      );
      assert.equal(rows[8]?.name, '0009_audit_hardening_foundational');
      assert.equal(rows[9]?.name, '0010_purge_legacy_mcp_sessions');
      assert.equal(rows[10]?.name, '0011_dk_cloud_overlay');
      assert.equal(rows[11]?.name, '0012_recheck_base_ok');
      assert.equal(rows[12]?.name, '0013_oauth_device_codes');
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
  dkCloudEnabled: false,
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
      const created = createJobs(deps, createLockManager({ ...deps, pgLocks: lockPool }));
      createdJobs.push(created);
      return created;
    };

    const createdJobs: ReturnType<typeof createJobs>[] = [];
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
      await Promise.all(createdJobs.map((jobs) => waitForAppIdle({ ...app.modules, jobs })));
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
    try {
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
    } finally {
      await waitForAppIdle({ ...app.modules, jobs: timerJobs });
    }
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
  'EE-5: stop() awaits producers then consumers inside the stop limit with zero detached work, and drops a never-ending job cleanly',
  withServer(async ({ app, store }) => {
    await dk.createUser(store, {
      username: 'ee5-admin',
      password: 'TestPassword!234',
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.registerGate(store, GATE_A, 'ee5-admin');
    const rec = must(await dk.getGate(store, PHONE));
    const gate = app.modules.context.asGate(rec, 'admin', 'ee5-admin');

    let poolEndCalled = false;
    const origEnd = store.pool.end.bind(store.pool);
    store.pool.end = async () => {
      poolEndCalled = true;
      await origEnd();
    };

    // Hold a claim that never finishes; stop() must return promptly and close locks + DB before resolving
    // (matching server.ts, which calls process.exit(0) right after await app.stop()).
    const claim = await app.modules.jobs.acquireAccount(gate);
    const startMs = Date.now();
    await (app.stop as (reason?: string, stopWaitMs?: number) => Promise<void>)(
      'ee5-never-ending',
      120,
    );
    const elapsedMs = Date.now() - startMs;
    assert.equal(
      poolEndCalled,
      true,
      'DB pool must be closed before stop() resolves (no detached task)',
    );
    assert.ok(elapsedMs < 5_000, `expected bounded stop, got ${elapsedMs}ms`);
    assert.equal(await app.modules.alexaNotifier.alexaEventsIdle(10), true);
    app.modules.jobs.releaseAccount(claim);

    // Confirm alexaEventsIdle returns false on timeout instead of pretending to be idle.
    const releaseEvent = Promise.withResolvers<void>();
    const blockedStore: dk.Store = {
      ...store,
      db: {
        ...store.db,
        query: async () => {
          await releaseEvent.promise;
          return { rows: [], rowCount: 0 };
        },
      } as unknown as dk.Store['db'],
    };
    const blockedNotifier = createAlexaNotifier({
      ...app.modules.context,
      config: {
        ...app.modules.context.config,
        alexa: {
          clientId: 'synth-alexa-client',
          clientSecret: 'synth-alexa-secret',
          redirectUris: ['https://example.test/alexa/callback'],
          lwaClientId: 'synth-lwa-client',
          lwaClientSecret: 'synth-lwa-secret',
        },
      },
      store: blockedStore,
      isAlexaEnabled: () => true,
      isAlexaEventsConfigured: () => true,
    });
    blockedNotifier.sendDeferredResult({
      grantId: 'ee5-grant',
      correlationToken: 'ee5-corr',
      endpointId: 'ee5-ep',
      outcome: { ok: true, sampledAt: new Date().toISOString() },
    });
    assert.equal(await blockedNotifier.alexaEventsIdle(15), false);
    releaseEvent.resolve();
    assert.equal(await blockedNotifier.alexaEventsIdle(2_000), true);
  }),
);

test(
  'EE-5: stop() waits for a finishing job then drains its queued webhook before closing the DB pool, and alexaEventsIdle reports timeout as false',
  withServer(async ({ app, store }) => {
    await dk.createUser(store, {
      username: 'dd9-admin',
      password: 'TestPassword!234',
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.registerGate(store, GATE_A, 'dd9-admin');
    await dk.run(
      store,
      `INSERT INTO webhooks (id, phone, name, url, secret, events, enabled, created_by, created_at)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, true, 'dd9-admin', now())`,
      [
        'wh-dd9',
        PHONE,
        'DD-9 Late Hook',
        'https://hooks.example.test/dd9',
        dk.encrypt(store, 'synth-secret'),
        JSON.stringify(['pull.completed']),
      ],
    );
    const rec = must(await dk.getGate(store, PHONE));
    const gate = app.modules.context.asGate(rec, 'admin', 'dd9-admin');

    const webhookHold = holdQueryMatching(store, /INSERT INTO webhook_deliveries\b/);
    const origEnd = store.pool.end.bind(store.pool);
    const order: string[] = [];
    let webhookQueuedCountAtPoolClose = 0;

    store.pool.end = async () => {
      order.push('pool.end');
      const row = await dk.one<{ c: number }>(
        store,
        'SELECT COUNT(*)::int AS c FROM webhook_deliveries WHERE webhook_id = $1',
        ['wh-dd9'],
      );
      webhookQueuedCountAtPoolClose = row?.c ?? 0;
      await origEnd();
    };

    try {
      const claim = await app.modules.jobs.acquireAccount(gate, { kind: 'pull' });
      const stopPromise = (app.stop as (reason?: string, stopWaitMs?: number) => Promise<void>)(
        'ee5-ordered',
        2_000,
      );

      // Give stop() a moment while the job is active; pool must stay open.
      await new Promise((r) => setTimeout(r, 40));
      assert.deepEqual(order, [], 'stop() must wait for the running job before closing the pool');

      // Job finishes inside the stop limit and queues its webhook right as it releases.
      app.modules.webhooks.emitWebhook(PHONE, 'pull.completed', {
        what: 'residents',
        actor: 'dd9-admin',
        scheduled: false,
      });
      app.modules.jobs.releaseAccount(claim);
      await webhookHold.atQuery;

      await new Promise((r) => setTimeout(r, 80));
      assert.deepEqual(order, [], 'stop() must wait for webhooksIdle() before closing the pool');

      webhookHold.release();
      await stopPromise;
      assert.deepEqual(order, ['pool.end']);
      assert.equal(
        webhookQueuedCountAtPoolClose,
        1,
        'late job webhook queued before stop limit must be written before DB pool closes',
      );
    } finally {
      webhookHold.restore();
    }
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

test(
  'FF-2: stop() blocks new claims synchronously with 503 restarting text, lets in-flight HTTP request finish before DB close, and stops quickly when idle',
  withServer(async ({ app, store, call }) => {
    await dk.createUser(store, {
      username: 'ff2-admin',
      password: 'TestPassword!234',
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.registerGate(store, GATE_A, 'ff2-admin');
    const rec = must(await dk.getGate(store, PHONE));
    const gate = app.modules.context.asGate(rec, 'admin', 'ff2-admin');

    const origConnect = store.pool.connect.bind(store.pool);
    const { promise: atTxWrite, resolve: reachTxWrite } = Promise.withResolvers<void>();
    const { promise: releaseTxWrite, resolve: releaseWrite } = Promise.withResolvers<void>();
    let held = false;
    store.pool.connect = ((cb?: unknown) => {
      if (typeof cb === 'function') {
        return (origConnect as (fn: unknown) => unknown)(cb);
      }
      return origConnect().then((client) => {
        const origQuery = client.query.bind(client) as (
          sql: string,
          params?: unknown[],
        ) => Promise<unknown>;
        client.query = (async (sql: string, params?: unknown[]) => {
          if (!held && typeof sql === 'string' && /INSERT INTO prefs\b/.test(sql)) {
            held = true;
            reachTxWrite();
            await releaseTxWrite;
          }
          return origQuery(sql, params);
        }) as typeof client.query;
        return client;
      });
    }) as typeof store.pool.connect;
    let poolClosed = false;
    const origEnd = store.pool.end.bind(store.pool);
    store.pool.end = async () => {
      poolClosed = true;
      await origEnd();
    };

    try {
      const cookie = await signIn(call, 'ff2-admin', 'TestPassword!234');
      const putPromise = call('PUT', `/api/gates/${PHONE}/prefs`, {
        cookie,
        body: { relayLabels: { '0': 'North' } },
      });
      await Promise.race([
        atTxWrite,
        putPromise.then((res) => {
          throw new Error(
            `PUT /prefs ended before INSERT INTO prefs (status ${res.status}): ${JSON.stringify(res.body)}`,
          );
        }),
      ]);

      const startMs = Date.now();
      const stopPromise = (app.stop as (reason?: string, stopWaitMs?: number) => Promise<void>)(
        'ff2-shutdown',
        2_000,
      );

      // Give stop() a moment while the HTTP PUT is still in flight; pool must stay open.
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(poolClosed, false, 'DB pool must stay open while in-flight HTTP PUT runs');

      // New claim acquisition after stop() begins is rejected synchronously with 503 restarting text.
      await assert.rejects(
        () => app.modules.jobs.acquireAccount(gate),
        (err: unknown) =>
          err instanceof Error &&
          'status' in err &&
          err.status === 503 &&
          err.message === 'The server is restarting. Try again in a moment.',
      );

      // Release the held PUT; HTTP request completes cleanly and then stop() closes the pool.
      releaseWrite();
      const putRes = await putPromise;
      assert.equal(putRes.status, 200);
      await stopPromise;
      assert.equal(poolClosed, true, 'DB pool must close after in-flight HTTP PUT finishes');
      assert.ok(Date.now() - startMs < 2_000, 'stop() should finish promptly after PUT settles');
    } finally {
      releaseWrite();
      store.pool.connect = origConnect;
    }
  }),
);

test(
  'FF-2(a): POST /send held in authentication when stop() begins returns 503 restarting text with no claim and no job',
  withServer(async ({ app, store, call }) => {
    await dk.createUser(store, {
      username: 'ff2a-admin',
      password: 'TestPassword!234',
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.registerGate(store, GATE_A, 'ff2a-admin');
    const cookie = await signIn(call, 'ff2a-admin', 'TestPassword!234');
    const su = await call('POST', '/api/me/step-up', {
      cookie,
      body: { password: 'TestPassword!234' },
    });
    assert.equal(su.status, 200);
    const authHold = holdQueryMatching(store, /FROM sessions\b/);
    try {
      const sendPromise = call('POST', `/api/gates/${PHONE}/send`, {
        cookie,
        body: { confirm: true },
      });
      await authHold.atQuery;

      const stopPromise = (app.stop as (reason?: string, stopWaitMs?: number) => Promise<void>)(
        'ff2a-stop',
        2_000,
      );
      await new Promise((r) => setTimeout(r, 25));
      authHold.release();

      const res = await sendPromise;
      assert.equal(res.status, 503, `got ${res.status}: ${JSON.stringify(res.body)}`);
      assert.equal(res.body.error, 'The server is restarting. Try again in a moment.');
      assert.equal(app.modules.jobs.jobsIdle(), true);
      assert.equal(app.modules.jobs.runningJobs().length, 0);
      await stopPromise;
    } finally {
      authHold.restore();
    }
  }),
);

test('FF-2(b): POST /send held in DK Cloud sidecar health check when stop() begins returns 503 restarting text with no claim and no job', async () => {
  const { promise: atHealth, resolve: reachHealth } = Promise.withResolvers<void>();
  const { promise: releaseHealth, resolve: letHealthGo } = Promise.withResolvers<void>();
  const sidecar = http.createServer((req, res) => {
    if (req.url === '/health') {
      reachHealth();
      void releaseHealth.then(() => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            uptimeMs: 10,
            activeSessions: 0,
            maxSessions: 4,
            browserConnected: true,
          }),
        );
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((r) => sidecar.listen(0, '127.0.0.1', () => r()));
  const addr = sidecar.address();
  if (!addr || typeof addr === 'string') throw new Error('Expected TCP address');
  const runner = withServer(
    async ({ app, store, call }) => {
      await dk.createUser(store, {
        username: 'ff2b-admin',
        password: 'TestPassword!234',
        createdBy: 'test',
        mustChangePassword: false,
      });
      await dk.registerGate(
        store,
        { ...GATE_A, dkCloudEnabled: true, dkCloudEntrySystemId: '10001' },
        'ff2b-admin',
      );
      const cookie = await signIn(call, 'ff2b-admin', 'TestPassword!234');
      const su = await call('POST', '/api/me/step-up', {
        cookie,
        body: { password: 'TestPassword!234' },
      });
      assert.equal(su.status, 200);
      const sendPromise = call('POST', `/api/gates/${PHONE}/send`, {
        cookie,
        body: { confirm: true },
      });
      await atHealth;

      const stopPromise = (app.stop as (reason?: string, stopWaitMs?: number) => Promise<void>)(
        'ff2b-stop',
        2_000,
      );
      await new Promise((r) => setTimeout(r, 25));
      letHealthGo();

      const res = await sendPromise;
      assert.equal(res.status, 503, `got ${res.status}: ${JSON.stringify(res.body)}`);
      assert.equal(res.body.error, 'The server is restarting. Try again in a moment.');
      assert.equal(app.modules.jobs.jobsIdle(), true);
      assert.equal(app.modules.jobs.runningJobs().length, 0);
      await stopPromise;
    },
    {
      cloudWeb: {
        sidecarUrl: `http://127.0.0.1:${addr.port}`,
        sidecarToken: 'b'.repeat(64),
      },
    },
  );
  try {
    await runner();
  } finally {
    letHealthGo();
    sidecar.close();
  }
});

test(
  'FF-2(c): running send finishes verification pull, history, and webhook before DB pool closes',
  withServer(async ({ app, store, call, dks }) => {
    await dk.createUser(store, {
      username: 'ff2c-admin',
      password: 'TestPassword!234',
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.registerGate(store, GATE_A, 'ff2c-admin');
    const cookie = await signIn(call, 'ff2c-admin', 'TestPassword!234');
    const su = await call('POST', '/api/me/step-up', {
      cookie,
      body: { password: 'TestPassword!234' },
    });
    assert.equal(su.status, 200);
    await dk.run(
      store,
      `INSERT INTO webhooks (id, phone, name, url, secret, events, enabled, created_by, created_at)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, true, 'ff2c-admin', now())`,
      [
        'wh-ff2c',
        PHONE,
        'FF2C Hook',
        'https://hooks.example.test/ff2c',
        dk.encrypt(store, 'synth-secret'),
        JSON.stringify(['send.completed']),
      ],
    );
    const fx = makeOrdinaryGateFixture();
    const baseFiles = buffersToFiles(fx.baseBufs);
    const workFiles = buffersToFiles(fx.workingBufs);
    await dk.applyPull(store, PHONE, baseFiles, 255, new Date(T1));
    await dk.saveCacheFiles(store, PHONE, workFiles, 255);
    dks.setResidentFiles(workFiles);

    const { promise: atUpload, resolve: reachUpload } = Promise.withResolvers<void>();
    const { promise: releaseUpload, resolve: letUploadGo } = Promise.withResolvers<void>();
    dks.onUpload(() => {
      reachUpload();
      return releaseUpload;
    });

    let historyAtClose = 0;
    let webhooksAtClose = 0;
    const origEnd = store.pool.end.bind(store.pool);
    store.pool.end = async () => {
      const h = await dk.listHistory(store, PHONE);
      historyAtClose = h.filter((e) => e.action === 'send').length;
      const w = await dk.one<{ c: number }>(
        store,
        `SELECT COUNT(*)::int AS c FROM webhook_deliveries WHERE webhook_id = 'wh-ff2c'`,
      );
      webhooksAtClose = w?.c ?? 0;
      await origEnd();
    };

    const sendRes = await call('POST', `/api/gates/${PHONE}/send`, {
      cookie,
      body: { confirm: true },
    });
    assert.equal(
      sendRes.status,
      202,
      `expected 202 from POST /send, got ${sendRes.status}: ${JSON.stringify(sendRes.body)}`,
    );
    await atUpload;

    const stopPromise = (app.stop as (reason?: string, stopWaitMs?: number) => Promise<void>)(
      'ff2c-stop',
      5_000,
    );
    await new Promise((r) => setTimeout(r, 40));
    letUploadGo();
    await stopPromise;

    assert.ok(
      historyAtClose >= 1,
      `expected send history before pool close, got ${historyAtClose}`,
    );
    assert.ok(
      webhooksAtClose >= 1,
      `expected send webhook before pool close, got ${webhooksAtClose}`,
    );
  }),
);

test(
  'FF-2(d): open SSE stream and open bridge WebSocket do not delay stop()',
  withServer(
    async ({ app, store, call }) => {
      await dk.createUser(store, {
        username: 'ff2d-admin',
        password: 'TestPassword!234',
        createdBy: 'test',
        mustChangePassword: false,
      });
      await dk.registerGate(store, GATE_A, 'ff2d-admin');
      const cookie = await signIn(call, 'ff2d-admin', 'TestPassword!234');
      const port = app.port();

      // Open a hijacked SSE stream on /api/gates/:phone/events.
      const sseReq = http.request({
        host: '127.0.0.1',
        port,
        path: `/api/gates/${PHONE}/events`,
        method: 'GET',
        headers: { Cookie: cookie },
      });
      const sseOpen = new Promise<void>((resolve, reject) => {
        sseReq.on('response', (res) => {
          assert.equal(res.statusCode, 200);
          resolve();
        });
        sseReq.on('error', reject);
      });
      sseReq.end();
      await sseOpen;

      // Open an authenticated bridge WebSocket.
      const keys = generateDeviceKeyPair();
      const ws = new WebSocket(`ws://127.0.0.1:${port}${dk.BRIDGE_WS_PATH}`, {
        followRedirects: false,
        headers: {
          Host: 'bridge.example.test',
          Authorization: `DKS-Bridge ${keys.deviceId}`,
        },
      });
      const wsText = (raw: unknown): string =>
        Buffer.isBuffer(raw)
          ? raw.toString('utf8')
          : Array.isArray(raw)
            ? Buffer.concat(raw as Buffer[]).toString('utf8')
            : Buffer.from(raw as ArrayBuffer).toString('utf8');
      await new Promise<void>((resolve, reject) => {
        ws.once('message', (data) => {
          const msg = JSON.parse(wsText(data)) as { type: string; nonce: string };
          assert.equal(msg.type, 'challenge');
          ws.send(
            JSON.stringify({
              type: 'auth',
              v: 1,
              deviceId: keys.deviceId,
              publicKey: keys.publicKeySpkiBase64,
              signature: signAuthPayload({
                privateKey: keys.privateKey,
                host: 'bridge.example.test',
                deviceId: keys.deviceId,
                nonce: msg.nonce,
              }),
            }),
          );
          ws.once('message', (wData) => {
            const w = JSON.parse(wsText(wData)) as { type: string };
            assert.equal(w.type, 'welcome');
            resolve();
          });
        });
        ws.once('error', reject);
      });

      const startMs = Date.now();
      await (app.stop as (reason?: string, stopWaitMs?: number) => Promise<void>)(
        'ff2d-stop',
        3_000,
      );
      const elapsedMs = Date.now() - startMs;
      sseReq.destroy();
      ws.terminate();
      assert.ok(elapsedMs < 1_500, `open SSE + bridge WS delayed stop(): ${elapsedMs}ms`);
    },
    {
      server: { publicHost: 'bridge.example.test' },
      transports: {
        bridge: {
          enabled: true,
        },
      },
    },
  ),
);

test(
  'FF-2(e): idle server stops within a second',
  withServer(async ({ app }) => {
    const startMs = Date.now();
    await (app.stop as (reason?: string, stopWaitMs?: number) => Promise<void>)('ff2e-idle', 5_000);
    const elapsedMs = Date.now() - startMs;
    assert.ok(elapsedMs < 1_000, `expected idle stop < 1000ms, got ${elapsedMs}ms`);
  }),
);

test(
  'FF-2(f): PUT whose handler finished but whose client reads slowly does not delay stop()',
  withServer(async ({ app, store, call }) => {
    await dk.createUser(store, {
      username: 'ff2f-admin',
      password: 'TestPassword!234',
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.registerGate(store, GATE_A, 'ff2f-admin');
    const cookie = await signIn(call, 'ff2f-admin', 'TestPassword!234');
    const body = JSON.stringify({ relayLabels: { '0': 'Slow Read' } });
    const sock = net.connect(app.port(), '127.0.0.1');
    sock.write(
      `PUT /api/gates/${PHONE}/prefs HTTP/1.1\r\nHost: 127.0.0.1:${app.port()}\r\nCookie: ${cookie}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
    );
    await new Promise((resolve) => sock.once('data', resolve));
    sock.pause();
    const startMs = Date.now();
    await (app.stop as (reason?: string, stopWaitMs?: number) => Promise<void>)(
      'ff2f-slow-read',
      5_000,
    );
    const elapsedMs = Date.now() - startMs;
    sock.destroy();
    assert.ok(elapsedMs < 1_500, `slow-reading PUT client delayed stop(): ${elapsedMs}ms`);
  }),
);

test(
  'GG-4: headers sent before stop with last body bytes during consumer drain returns 503 with zero DB work; stalled upload does not delay stop; holdUnlessSending returns 503',
  withServer(async ({ app, store, call }) => {
    await dk.createUser(store, {
      username: 'gg4-admin',
      password: 'TestPassword!234',
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.registerGate(store, GATE_A, 'gg4-admin');
    const cookie = await signIn(call, 'gg4-admin', 'TestPassword!234');
    const rec = must(await dk.getGate(store, PHONE));
    const gate = app.modules.context.asGate(rec, 'admin', 'gg4-admin');

    const body = JSON.stringify({ relayLabels: { '0': 'Late Body' } });
    const sock = net.connect(app.port(), '127.0.0.1');
    const stalledSock = net.connect(app.port(), '127.0.0.1');
    const responsePromise = new Promise<string>((resolve) => {
      let data = '';
      sock.setEncoding('utf8');
      sock.on('data', (chunk: string | Buffer) => {
        data += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      });
      sock.on('end', () => resolve(data));
      sock.on('close', () => resolve(data));
    });

    // Hold a webhook delivery insert so stop() sits inside consumer drain when body completes.
    await dk.run(
      store,
      `INSERT INTO webhooks (id, phone, name, url, secret, events, enabled, created_by, created_at)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, true, 'gg4-admin', now())`,
      [
        'wh-gg4',
        PHONE,
        'GG4 Hook',
        'https://hooks.example.test/gg4',
        dk.encrypt(store, 'synth-secret'),
        JSON.stringify(['pull.completed']),
      ],
    );
    const webhookHold = holdQueryMatching(store, /INSERT INTO webhook_deliveries\b/);
    let sessionQueriesAfterStop = 0;
    let stopStarted = false;
    const origQuery = store.pool.query.bind(store.pool) as (
      sql: string,
      params?: unknown[],
    ) => Promise<unknown>;
    const patchedQuery = (sql: string, params?: unknown[]) => {
      if (stopStarted && typeof sql === 'string' && /FROM sessions\b/.test(sql)) {
        sessionQueriesAfterStop += 1;
      }
      return origQuery(sql, params);
    };
    try {
      // Send headers for both requests BEFORE stop() begins (body incomplete).
      sock.write(
        `PUT /api/gates/${PHONE}/prefs HTTP/1.1\r\nHost: 127.0.0.1:${app.port()}\r\nCookie: ${cookie}\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n`,
      );
      stalledSock.write(
        `PUT /api/gates/${PHONE}/prefs HTTP/1.1\r\nHost: 127.0.0.1:${app.port()}\r\nCookie: ${cookie}\r\nContent-Type: application/json\r\nContent-Length: 1024\r\n\r\n{`,
      );
      await new Promise((r) => setTimeout(r, 40));

      // Queue a webhook so stop() stays in drainIdleConsumers briefly.
      app.modules.webhooks.emitWebhook(PHONE, 'pull.completed', {
        what: 'residents',
        actor: 'gg4-admin',
        scheduled: false,
      });
      await webhookHold.atQuery;

      stopStarted = true;
      store.pool.query = patchedQuery as typeof store.pool.query;
      const startMs = Date.now();
      const stopPromise = (app.stop as (reason?: string, stopWaitMs?: number) => Promise<void>)(
        'gg4-stop',
        3_000,
      );
      await new Promise((r) => setTimeout(r, 40));

      // holdUnlessSending after stop() returns 503 restarting text.
      const holdResult = app.modules.jobs.holdUnlessSending(gate);
      assert.deepEqual(holdResult, [
        503,
        { error: 'The server is restarting. Try again in a moment.', code: 'SERVER_RESTARTING' },
      ]);

      // Deliver the final body bytes during consumer drain.
      sock.write(body);
      const rawResp = await responsePromise;
      webhookHold.release();
      await stopPromise;
      const elapsedMs = Date.now() - startMs;

      assert.match(rawResp, /^HTTP\/1\.1 503 /);
      assert.ok(rawResp.includes('The server is restarting. Try again in a moment.'));
      assert.equal(sessionQueriesAfterStop, 0, 'late body must execute zero auth/DB queries');
      assert.ok(elapsedMs < 2_000, `stalled upload delayed stop(): ${elapsedMs}ms`);
    } finally {
      webhookHold.restore();
      store.pool.query = origQuery as typeof store.pool.query;
      sock.destroy();
      stalledSock.destroy();
    }
  }),
);

test('GG-5: critical Web Serial local sync keeps listener open past 60 s via injectable clock until complete', async () => {
  let fakeNow = 1_800_000_000_000;
  const { Application } = await import('../web/app.ts');
  const dir = fs.mkdtempSync(path.join('/tmp', 'dk-gg5-'));
  const cfgFile = path.join(dir, 'config.json');
  fs.writeFileSync(
    cfgFile,
    JSON.stringify({
      paths: { media: path.join(dir, 'media'), logs: path.join(dir, 'logs') },
    }),
    { mode: 0o600 },
  );
  const config = dk.loadConfig({ file: cfgFile, env: {}, args: ['--port', '0'] });
  const app = new Application({
    config,
    cameras: dk.createCameraRunner({}),
    mailer: null,
    storeOptions: {
      connection: TEST_DB,
      keyFile: makeKeyFile(dir),
      schema: `t_${crypto.randomBytes(6).toString('hex')}`,
    },
    now: () => fakeNow,
  });
  const origLog = console.log;
  console.log = () => {};
  try {
    await app.start();
  } finally {
    console.log = origLog;
  }
  const store = app.db();
  const port = app.port();
  let stopPromise: Promise<void> | null = null;
  try {
    await dk.createUser(store, {
      username: 'gg5-admin',
      password: 'TestPassword!234',
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.registerGate(
      store,
      { ...GATE_A, connType: 'local_serial', serialDevice: '', serialBaud: 9600 },
      'gg5-admin',
    );
    const login = await new Promise<{ cookie: string }>((resolve, reject) => {
      const payload = JSON.stringify({ user: 'gg5-admin', password: 'TestPassword!234' });
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          path: '/api/session',
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(payload),
          },
        },
        (res) => {
          res.resume();
          res.on('end', () =>
            resolve({ cookie: String((res.headers['set-cookie'] ?? [''])[0]).split(';')[0] ?? '' }),
          );
        },
      );
      req.on('error', reject);
      req.end(payload);
    });
    const postJson = (
      routePath: string,
      body: Record<string, unknown>,
      extraHeaders: Record<string, string> = {},
    ) =>
      new Promise<{ status: number; body: Record<string, unknown> }>((resolve, reject) => {
        const payload = JSON.stringify(body);
        const req = http.request(
          {
            host: '127.0.0.1',
            port,
            path: routePath,
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Content-Length': Buffer.byteLength(payload),
              Cookie: login.cookie,
              ...extraHeaders,
            },
          },
          (res) => {
            let raw = '';
            res.setEncoding('utf8');
            res.on('data', (c: string) => {
              raw += c;
            });
            res.on('end', () =>
              resolve({
                status: res.statusCode ?? 0,
                body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {},
              }),
            );
          },
        );
        req.on('error', reject);
        req.end(payload);
      });
    assert.equal((await postJson('/api/me/step-up', { password: 'TestPassword!234' })).status, 200);
    const fx = makeOrdinaryGateFixture();
    await dk.applyPull(store, PHONE, buffersToFiles(fx.baseBufs), 255, new Date(T1));
    await dk.saveCacheFiles(store, PHONE, buffersToFiles(fx.workingBufs), 255);

    const preview = await new Promise<{ status: number; body: Record<string, unknown> }>(
      (resolve, reject) => {
        const req = http.request(
          {
            host: '127.0.0.1',
            port,
            path: `/api/gates/${PHONE}/send`,
            method: 'GET',
            headers: { Cookie: login.cookie },
          },
          (res) => {
            let raw = '';
            res.setEncoding('utf8');
            res.on('data', (c: string) => {
              raw += c;
            });
            res.on('end', () =>
              resolve({
                status: res.statusCode ?? 0,
                body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {},
              }),
            );
          },
        );
        req.on('error', reject);
        req.end();
      },
    );
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    const begin = await postJson(`/api/gates/${PHONE}/local-sync/begin`, {
      what: 'send',
      expectedDiffHash: String(preview.body.diffHash),
    });
    assert.equal(begin.status, 200, JSON.stringify(begin.body));
    const leaseId = String(begin.body.leaseId);
    const leaseToken = typeof begin.body.leaseToken === 'string' ? begin.body.leaseToken : '';
    const tokenHeader: Record<string, string> = leaseToken
      ? { 'X-Local-Sync-Token': leaseToken }
      : {};

    const hb1 = await postJson(
      `/api/gates/${PHONE}/local-sync/${leaseId}/heartbeat`,
      { phase: 'writing', logLine: 'start write' },
      tokenHeader,
    );
    assert.equal(hb1.status, 200);

    // Advance clock past the old 60 s cap while stopWaitMs is 180 s.
    stopPromise = app.stop('gg5-stop', 180_000);
    await new Promise((r) => setTimeout(r, 25));
    fakeNow += 90_000;
    await new Promise((r) => setTimeout(r, 25));

    const hb2 = await postJson(
      `/api/gates/${PHONE}/local-sync/${leaseId}/heartbeat`,
      { phase: 'writing', logLine: 'still writing past 60s' },
      tokenHeader,
    );
    assert.equal(hb2.status, 200, 'heartbeat must still reach listener past old 60 s cap');

    const abortStatus = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          path: `/api/gates/${PHONE}/local-sync/${leaseId}`,
          method: 'DELETE',
          headers: {
            Cookie: login.cookie,
            ...tokenHeader,
          },
        },
        (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode ?? 0));
        },
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(abortStatus, 200, 'DELETE abort must still reach listener past old 60 s cap');
    await stopPromise;
  } finally {
    await (stopPromise ?? app.stop('gg5-cleanup')).catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test(
  'HH-2: in-flight USB upload finishing body after usbDrain closes gets 503 with zero DB work; pending beginLocalSync(send) gets 503 with no lease, no image, and row cancelled',
  withServer(async ({ app, store, call }) => {
    await dk.createUser(store, {
      username: 'hh2-admin',
      password: 'TestPassword!234',
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.registerGate(
      store,
      { ...GATE_A, connType: 'local_serial', serialDevice: '', serialBaud: 9600 },
      'hh2-admin',
    );
    const cookie = await signIn(call, 'hh2-admin', 'TestPassword!234');
    assert.equal(
      (await call('POST', '/api/me/step-up', { cookie, body: { password: 'TestPassword!234' } }))
        .status,
      200,
    );

    // Part A: beginLocalSync(send) preparing when stopNewJobs() runs must get 503, no lease, no image, row cancelled.
    const fx = makeOrdinaryGateFixture();
    await dk.applyPull(store, PHONE, buffersToFiles(fx.baseBufs), 255, new Date(T1));
    await dk.saveCacheFiles(store, PHONE, buffersToFiles(fx.workingBufs), 255);
    const hh2Preview = await call('GET', `/api/gates/${PHONE}/send`, { cookie });
    assert.equal(hh2Preview.status, 200, JSON.stringify(hh2Preview.body));
    const promoteHold = holdQueryMatching(
      store,
      /UPDATE gate_jobs\s+SET kind = \$2, state = 'leased'/,
    );
    const beginPromise = call('POST', `/api/gates/${PHONE}/local-sync/begin`, {
      cookie,
      body: { what: 'send', expectedDiffHash: String(hh2Preview.body.diffHash) },
    });
    await promoteHold.atQuery;
    app.modules.jobs.stopNewJobs();
    app.modules.jobs.cancelNonCriticalLocalSyncs();
    promoteHold.release();
    const beginRes = await beginPromise;
    assert.equal(beginRes.status, 503, JSON.stringify(beginRes.body));
    assert.equal(beginRes.body.code, 'SERVER_RESTARTING');
    assert.equal('leaseId' in beginRes.body, false);
    assert.equal('sendImageB64' in beginRes.body, false);
    assert.equal(app.modules.jobs.currentJob(PHONE)?.localSync, undefined);
    const leftRows = (
      await store.db.query(
        `SELECT state FROM gate_jobs WHERE phone = $1 AND kind = 'local_sync:send'`,
        [PHONE],
      )
    ).rows as Array<{ state: string }>;
    assert.ok(
      leftRows.every((r) => r.state !== 'leased' && r.state !== 'running'),
      `expected promoted row cancelled, got: ${JSON.stringify(leftRows)}`,
    );
    assert.equal(app.modules.jobs.admissionPhase(), 'usbDrain');
  }),
);

test(
  'HH-2 Part B: USB heartbeat whose headers arrive while open, finishing its body after closed during consumer drain, is rejected 503 SERVER_RESTARTING in dispatchRoute with zero DB session work',
  withServer(async ({ app, store, call }) => {
    await dk.createUser(store, {
      username: 'hh2b-admin',
      password: 'TestPassword!234',
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.registerGate(
      store,
      { ...GATE_A, connType: 'local_serial', serialDevice: '', serialBaud: 9600 },
      'hh2b-admin',
    );
    const cookie = await signIn(call, 'hh2b-admin', 'TestPassword!234');
    await dk.run(
      store,
      `INSERT INTO webhooks (id, phone, name, url, secret, events, enabled, created_by, created_at)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, true, 'hh2b-admin', now())`,
      [
        'wh-hh2b',
        PHONE,
        'HH2B Hook',
        'https://hooks.example.test/hh2b',
        dk.encrypt(store, 'synth-secret'),
        JSON.stringify(['pull.completed']),
      ],
    );
    const webhookHold = holdQueryMatching(store, /INSERT INTO webhook_deliveries\b/);
    let sessionQueriesAfterStop = 0;
    let stopStarted = false;
    const origQuery = store.db.query.bind(store.db) as (
      sql: string,
      params?: unknown[],
    ) => Promise<unknown>;
    store.db.query = ((sql: string, params?: unknown[]) => {
      if (stopStarted && typeof sql === 'string' && /FROM sessions\b/.test(sql)) {
        sessionQueriesAfterStop += 1;
      }
      return origQuery(sql, params);
    }) as typeof store.db.query;
    const sock = net.connect(app.port(), '127.0.0.1');
    const usbBody = JSON.stringify({ phase: 'writing', logLine: 'late' });
    let earlyData = '';
    const respPromise = new Promise<string>((resolve) => {
      sock.setEncoding('utf8');
      sock.on('data', (chunk: string | Buffer) => {
        earlyData += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      });
      sock.on('end', () => resolve(earlyData));
      sock.on('close', () => resolve(earlyData));
    });
    try {
      assert.equal(app.modules.jobs.admissionPhase(), 'open');
      sock.write(
        `POST /api/gates/${PHONE}/local-sync/fakelease123456789/heartbeat HTTP/1.1\r\nHost: 127.0.0.1:${app.port()}\r\nCookie: ${cookie}\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(usbBody)}\r\n\r\n`,
      );
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(earlyData, '', 'onRequest must accept headers while admission is open');
      app.modules.webhooks.emitWebhook(PHONE, 'pull.completed', { what: 'residents' });
      await webhookHold.atQuery;
      stopStarted = true;
      const stopPromise = (app.stop as (reason?: string, stopWaitMs?: number) => Promise<void>)(
        'hh2b-stop',
        5_000,
      );
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(app.modules.jobs.admissionPhase(), 'closed');
      sock.write(usbBody);
      const rawResp = await respPromise;
      assert.match(rawResp, /^HTTP\/1\.1 503 /);
      assert.match(rawResp, /"SERVER_RESTARTING"/);
      assert.equal(sessionQueriesAfterStop, 0, 'late USB heartbeat must do zero session DB work');
      webhookHold.release();
      await stopPromise;
    } finally {
      store.db.query = origQuery as typeof store.db.query;
      sock.destroy();
    }
  }),
);

test(
  'II-7: malformed percent-encoding in local-sync URL does not throw 500 in classifyHttpAdmission',
  withServer(async ({ call }) => {
    const res = await call('POST', '/api/gates/%E0%A4%A/local-sync/lease123/heartbeat', {
      body: { phase: 'writing' },
    });
    assert.ok(
      res.status !== 500,
      `expected non-500 for malformed percent-encoding, got ${res.status}`,
    );
  }),
);

test(
  'II-6: cameras.stopAll() runs before critical USB drain completes and live view before first picture answers 503 SERVER_RESTARTING',
  withServer(async ({ app, store, call }) => {
    await dk.createUser(store, {
      username: 'ii6-admin',
      password: 'TestPassword!234',
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.registerGate(
      store,
      { ...GATE_A, connType: 'local_serial', serialDevice: '', serialBaud: 9600 },
      'ii6-admin',
    );
    const cookie = await signIn(call, 'ii6-admin', 'TestPassword!234');
    assert.equal(
      (await call('POST', '/api/me/step-up', { cookie, body: { password: 'TestPassword!234' } }))
        .status,
      200,
    );
    assert.equal(
      (
        await call('PUT', `/api/gates/${PHONE}/cameras`, {
          cookie,
          body: {
            enabled: true,
            serial: 'SYNTHCAM01',
            username: 'admin',
            password: 'pw',
            channels: [{ channel: 1, name: 'Gate' }],
          },
        })
      ).status,
      200,
    );
    let stopCalledDuringUsbDrain = false;
    const origStopAll = app.modules.context.cameras.stopAll.bind(app.modules.context.cameras);
    app.modules.context.cameras.stopAll = () => {
      if (app.modules.jobs.admissionPhase() === 'usbDrain') stopCalledDuringUsbDrain = true;
      origStopAll();
    };
    let resolveCam!: () => void;
    let camEntered!: () => void;
    const camReady = new Promise<void>((r) => {
      camEntered = r;
    });
    app.modules.context.cameras.liveStream = async (_cfg, _ch, _out, opts) => {
      camEntered();
      await new Promise<void>((r) => {
        resolveCam = r;
        opts?.signal?.addEventListener('abort', () => r(), { once: true });
      });
    };

    const begin = await call('POST', `/api/gates/${PHONE}/local-sync/begin`, {
      cookie,
      body: { what: 'residents' },
    });
    assert.equal(begin.status, 200);
    const leaseId = String(begin.body.leaseId);
    assert.equal(
      (
        await call('POST', `/api/gates/${PHONE}/local-sync/${leaseId}/heartbeat`, {
          cookie,
          body: { phase: 'writing' },
        })
      ).status,
      200,
    );

    const livePromise = call('GET', `/api/gates/${PHONE}/cameras/live/1`, { cookie });
    await camReady;
    const stopPromise = (app.stop as (reason?: string, stopWaitMs?: number) => Promise<void>)(
      'ii6-stop',
      5_000,
    );
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(
      stopCalledDuringUsbDrain,
      true,
      'cameras.stopAll() must run before USB wait finishes',
    );
    resolveCam();
    const liveRes = await livePromise;
    assert.equal(liveRes.status, 503, JSON.stringify(liveRes.body));
    assert.equal(liveRes.body.code, 'SERVER_RESTARTING');

    assert.equal(
      (await call('DELETE', `/api/gates/${PHONE}/local-sync/${leaseId}`, { cookie })).status,
      200,
    );
    await stopPromise;
  }),
);

test(
  'HH-3: real transport 503 during relay release counts as failure and alerts after 3 attempts; shutdown admission refusal during reads before withAccount does not',
  withServer(async ({ app, store }) => {
    await dk.createUser(store, {
      username: 'hh3-admin',
      password: 'TestPassword!234',
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.registerGate(
      store,
      { ...GATE_A, connType: 'rs232', serialDevice: '/dev/ttyUSB99', serialBaud: 9600 },
      'hh3-admin',
    );
    await dk.recordRelayHold(store, PHONE, 0, new Date(Date.now() - 1_000), 'hh3-admin');

    const alerts: string[] = [];
    const spyLocks = createLockManager(app.modules.context);
    const spyJobs = createJobs(
      {
        ...app.modules.context,
        ...app.modules.editing,
        ...app.modules.mail,
        ...app.modules.push,
        ...app.modules.snapshots,
        ...app.modules.webhooks,
        alexaNotifier: app.modules.alexaNotifier,
        gateAlert: async (phone: string, subject: string) => {
          alerts.push(`${phone}:${subject}`);
          return { emailed: 1, pushed: 0 };
        },
      },
      spyLocks,
    );
    const origNow = Date.now;
    let clockOffsetMs = 0;
    Date.now = () => origNow() + clockOffsetMs;
    try {
      // Part A: real transport 503 while running (not stopping) increments attempts 1..3 and alerts on 3.
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        clockOffsetMs += 60 * 60_000;
        await dk.run(
          store,
          `UPDATE relay_timers SET locked_until = NULL, locked_by = NULL WHERE phone = $1 AND relay = 0`,
          [PHONE],
        );
        await spyJobs.checkRelayTimers();
        const timers = await dk.listRelayTimers(store, PHONE);
        assert.equal(timers.length, 1);
        assert.equal(
          timers[0]?.attempts ?? 0,
          attempt,
          `transport 503 while running must count as failure attempt ${attempt}`,
        );
      }
      assert.equal(alerts.length, 1, '3rd transport 503 failure must trigger gateAlert');

      // Part B: shutdown beginning during the read right before withAccount enters the catch with
      // SERVER_RESTARTING and must NOT increment attempts or alert.
      clockOffsetMs += 60 * 60_000;
      await dk.run(
        store,
        `UPDATE relay_timers SET attempts = 0, last_error = NULL, locked_until = NULL, locked_by = NULL WHERE phone = $1 AND relay = 0`,
        [PHONE],
      );
      const readHold = holdQueryMatching(store, /FROM managed_gates\b/);
      const tickPromise = spyJobs.checkRelayTimers();
      await readHold.atQuery;
      spyLocks.stopNewJobs();
      readHold.release();
      await tickPromise;
      const afterStop = await dk.listRelayTimers(store, PHONE);
      assert.equal(afterStop.length, 1);
      assert.equal(
        afterStop[0]?.attempts ?? 0,
        0,
        'SERVER_RESTARTING admission refusal must not increment timer attempts',
      );
      assert.equal(alerts.length, 1, 'SERVER_RESTARTING refusal must not send an extra alert');
    } finally {
      Date.now = origNow;
    }
  }),
);
