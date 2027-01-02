// Run with: node --test test/gate-cache-webhooks-openapi.test.ts
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import * as dk from '../index.ts';
import {
  withStore,
  PW,
  NEW_PW,
  GATE_A,
  syntheticGate,
  PHONE,
  pullInto,
  softAuthenticator,
  withServer,
  signIn,
  holdQuery,
  CLEAR_RELAY_HOLD_SQL,
  RELAY_BUSY_TEXT,
  gateLoginAs,
  withHeldWebhook,
} from './helpers/gate-cache-harness.ts';
import { must } from './helpers/assert.ts';

interface HttpErr extends Error {
  status?: number;
}
interface ChangeField {
  field: string;
  from?: unknown;
  to?: unknown;
}
interface ChangeRow {
  key: string;
  fields: ChangeField[];
}
interface RelayItem {
  relay: number;
}
interface JobDto {
  state?: string;
  phoneNumber?: string;
  account?: string;
  finishedAt?: unknown;
}
interface GateListRow {
  phoneNumber: string;
  role: string;
}
interface RegOpts {
  rp: { id?: string };
  challenge: string;
}
interface AuthOpts {
  rpId?: string;
  challenge: string;
}
const portOf = (server: http.Server): number => {
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Server not listening');
  return addr.port;
};
const isHttpErr = (err: unknown): err is HttpErr => err instanceof Error;

test(
  'server: GET /api/health and /api/version return API metadata, and headless API returns JSON 404 for /',
  withServer(async ({ call }) => {
    const health = await call('GET', '/api/health');
    assert.strictEqual(health.status, 200);
    assert.strictEqual(health.body.ok, true);
    assert.strictEqual(health.body.service, 'doorking-api');
    const ver = await call('GET', '/api/version');
    assert.strictEqual(ver.status, 200);
    assert.strictEqual(ver.body.apiVersion, 'v1');
    assert.strictEqual(ver.body.passwordMinLength, dk.PASSWORD_MIN);
    assert.ok(
      Array.isArray(ver.body.apiKeyScopes) && ver.body.apiKeyScopes.includes('directory:read'),
    );
    const root = await call('GET', '/');
    assert.strictEqual(root.status, 404);
    assert.strictEqual(root.body.error, 'Not found');
  }),
);

test(
  'server: scoped API keys enforce granular permissions alongside gate role',
  withServer(async ({ store, call }) => {
    await dk.createUser(store, {
      username: 'alice',
      password: PW,
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.registerGate(store, GATE_A, 'alice');
    await pullInto(store);
    await dk.ensureCache(store, GATE_A.phoneNumber);
    const { key: scopedKey, apiKey } = await dk.createApiKey(
      store,
      GATE_A.phoneNumber,
      {
        name: 'mcp-staging',
        role: 'admin',
        scopes: ['gate:read', 'directory:read', 'directory:write'],
      },
      'alice',
    );
    assert.deepStrictEqual(apiKey.scopes, ['gate:read', 'directory:read', 'directory:write']);
    const info = await call('GET', '/api/key-info', { key: scopedKey });
    assert.strictEqual(info.status, 200);
    assert.strictEqual(info.body.phone, GATE_A.phoneNumber);
    assert.deepStrictEqual(info.body.scopes, ['gate:read', 'directory:read', 'directory:write']);
    assert.strictEqual(
      (await call('GET', `/api/gates/${GATE_A.phoneNumber}/residents`, { key: scopedKey })).status,
      200,
    );
    assert.strictEqual(
      (
        await call('PUT', `/api/gates/${GATE_A.phoneNumber}/residents/101`, {
          key: scopedKey,
          body: { name: 'Scoped Edit' },
        })
      ).status,
      200,
    );
    // POST /residents accepts type: "Vendor" in addition to vendor: true
    const addVendor = await call('POST', `/api/gates/${GATE_A.phoneNumber}/residents`, {
      key: scopedKey,
      body: { directoryCode: '997', name: 'Typed Vendor', type: 'Vendor' },
    });
    assert.strictEqual(addVendor.status, 201);
    const gotVendor = await call('GET', `/api/gates/${GATE_A.phoneNumber}/residents/997`, {
      key: scopedKey,
    });
    assert.strictEqual(gotVendor.body.type, 'Vendor');
    const deniedSend = await call('POST', `/api/gates/${GATE_A.phoneNumber}/send`, {
      key: scopedKey,
      body: {},
    });
    assert.strictEqual(deniedSend.status, 403);
    assert.match(dk.toText(deniedSend.body.error), /gate:send/);
    const deniedRelay = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/relays`, {
      key: scopedKey,
      body: { relay: 0, action: 'open' },
    });
    assert.strictEqual(deniedRelay.status, 403);
    assert.match(dk.toText(deniedRelay.body.error), /relays:trigger/);
    const deniedTx = await call('GET', `/api/gates/${GATE_A.phoneNumber}/data`, { key: scopedKey });
    assert.strictEqual(deniedTx.status, 403);
    assert.match(dk.toText(deniedTx.body.error), /transactions:read/);
  }),
);

test(
  'server: GET /send returns human-readable From -> To changes for unsent edits',
  withServer(async ({ store, call }) => {
    await dk.createUser(store, {
      username: 'alice',
      password: PW,
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.registerGate(store, GATE_A, 'alice');
    await pullInto(store);
    await dk.ensureCache(store, GATE_A.phoneNumber);
    const cookie = await signIn(call, 'alice', PW);
    assert.strictEqual(
      (
        await call('PUT', `/api/gates/${GATE_A.phoneNumber}/residents/101`, {
          cookie,
          body: { name: 'Smith, Jane' },
        })
      ).status,
      200,
    );
    assert.strictEqual(
      (
        await call('PUT', `/api/gates/${GATE_A.phoneNumber}/settings`, {
          cookie,
          body: { talkTime: '2:00' },
        })
      ).status,
      200,
    );
    const preview = await call('GET', `/api/gates/${GATE_A.phoneNumber}/send`, { cookie });
    assert.strictEqual(preview.status, 200);
    const changes = preview.body.changes as ChangeRow[];
    assert.ok(Array.isArray(changes) && changes.length >= 2);
    const resChange = changes.find((c) => c.key === '101');
    assert.ok(
      resChange &&
        resChange.fields.some(
          (f) => f.field === 'Name' && f.from === 'Smith, J' && f.to === 'Smith, Jane',
        ),
    );
    const talkChange = changes.find((c) => c.key === 'talkTime');
    assert.ok(talkChange && talkChange.fields.some((f) => f.to === '2:00'));
  }),
);

test(
  'server: timed Safe Hold-Open saves a relay timer, cancels cleanly, and auto-releases when due',
  withServer(async ({ app, store, call, dks }) => {
    await dk.createUser(store, {
      username: 'alice',
      password: PW,
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.registerGate(store, GATE_A, 'alice');
    const cookie = await signIn(call, 'alice', PW);
    const held = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/relays`, {
      cookie,
      body: { '1': true, holdMinutes: 30 },
    });
    assert.strictEqual(held.status, 200);
    const heldTimers = held.body.timers as RelayItem[];
    assert.strictEqual(heldTimers.length, 1);
    assert.strictEqual(must(heldTimers[0]).relay, 1);
    assert.strictEqual(dks.relays()[1], '1');
    // Move timer into the past and trigger checkRelayTimers -> relay auto-releases and timer clears.
    await dk.recordRelayHold(store, GATE_A.phoneNumber, 1, new Date(Date.now() - 1000), 'alice');
    await app.modules.jobs.checkRelayTimers();
    assert.strictEqual(dks.relays()[1], '0');
    assert.deepStrictEqual(await dk.listRelayTimers(store, GATE_A.phoneNumber), []);
    // Hold again and cancel timer without changing physical relay.
    assert.strictEqual(
      (
        await call('PUT', `/api/gates/${GATE_A.phoneNumber}/relays`, {
          cookie,
          body: { '2': true, holdMinutes: 15 },
        })
      ).status,
      200,
    );
    const cancelled = await call('DELETE', `/api/gates/${GATE_A.phoneNumber}/relays/2/timer`, {
      cookie,
    });
    assert.strictEqual(cancelled.status, 200);
    assert.deepStrictEqual(cancelled.body.timers, []);
    assert.strictEqual(dks.relays()[2], '1');
  }),
);

test(
  'server: a board profile removes opening a relay, never releasing it',
  withServer(async ({ app, store, call, dks }) => {
    await dk.createUser(store, {
      username: 'alice',
      password: PW,
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.registerGate(store, GATE_A, 'alice');
    const cookie = await signIn(call, 'alice', PW);
    const relays = `/api/gates/${GATE_A.phoneNumber}/relays`;
    const profile = (
      boardModel: dk.BoardModel | null,
      boardRevision: dk.BoardRevision | null = null,
    ) =>
      dk.setGateBoardProfile(store, GATE_A.phoneNumber, {
        boardModel,
        boardRevision,
        memPlus: null,
      });

    // Relay 0 on an 1834 is not offered: opening it is the 400 that names the model; releasing it still works.
    assert.strictEqual(
      (await call('PUT', relays, { cookie, body: { '0': true, holdMinutes: 30 } })).status,
      200,
    );
    await profile('1834');
    const relay0 = await call('PUT', relays, { cookie, body: { '0': true } });
    assert.strictEqual(relay0.status, 400);
    assert.strictEqual(
      relay0.body.error,
      'The 1834 does not have Relay 0. If the model is wrong, change it in Gate login.',
    );
    const callsBefore = dks.setRelaysCalls.length;
    assert.strictEqual((await call('PUT', relays, { cookie, body: { '0': false } })).status, 200);
    assert.strictEqual(dks.setRelaysCalls.length, callsBefore + 1);
    assert.strictEqual(dks.relays()[0], '0');
    // A Tracker relay the model cannot have: refused when opened, released when asked.
    await dk.setPrefs(store, GATE_A.phoneNumber, {
      tracker: { enabled: true, tracker1: true, tracker2: false },
    });
    const tracker = await call('PUT', relays, { cookie, body: { '12': true } });
    assert.strictEqual(tracker.status, 400);
    assert.match(dk.toText(tracker.body.error), /^The 1834 does not have Tracker expansion\./);
    assert.strictEqual((await call('PUT', relays, { cookie, body: { '12': false } })).status, 200);
    // In one request, the release of a relay the profile removed does not block the opening of one it offers.
    assert.strictEqual(
      (await call('PUT', relays, { cookie, body: { '0': false, '2': true } })).status,
      200,
    );
    assert.strictEqual((await call('PUT', relays, { cookie, body: { '2': false } })).status, 200);
    await dk.setPrefs(store, GATE_A.phoneNumber, { tracker: { enabled: false } });

    // Below Rev Y: opening, status and timer cancel are refused with the revision text; a release is not.
    await profile(null);
    assert.strictEqual(
      (await call('PUT', relays, { cookie, body: { '1': true, holdMinutes: 30 } })).status,
      200,
    );
    await profile('1833', 'X');
    const text =
      "Live relay control needs board revision Y or later, and this gate's board revision is set to X. If that is wrong, change it in Gate login.";
    for (const [method, url, body] of [
      ['GET', relays],
      ['PUT', relays, { '1': true }],
      ['DELETE', `${relays}/1/timer`],
    ] as const) {
      const refused = await call(method, url, { cookie, body });
      assert.strictEqual(refused.status, 409, `${method} ${url}`);
      assert.strictEqual(refused.body.error, text, `${method} ${url}`);
    }
    assert.deepStrictEqual(
      (await dk.listRelayTimers(store, GATE_A.phoneNumber)).map((t) => t.relay),
      [1],
      'the cancel was refused',
    );
    await assert.rejects(
      app.modules.jobs.pulseRelay(
        {
          ...must(await dk.getGate(store, GATE_A.phoneNumber)),
          role: 'admin',
          actor: 'alice',
          user: 'dksuser',
          password: 'dks-secret',
          dir: '',
        },
        1,
        2,
      ),
      (err: unknown) => isHttpErr(err) && err.status === 409 && err.message === text,
    );
    const released = await call('PUT', relays, { cookie, body: { '1': false } });
    assert.strictEqual(released.status, 200);
    assert.strictEqual(dks.relays()[1], '0');
    // The auto-release timer is judged without the profile: a due timer still releases.
    await profile(null);
    assert.strictEqual(
      (await call('PUT', relays, { cookie, body: { '2': true, holdMinutes: 30 } })).status,
      200,
    );
    await profile('1833', 'X');
    await dk.recordRelayHold(store, GATE_A.phoneNumber, 2, new Date(Date.now() - 1000), 'alice');
    await app.modules.jobs.checkRelayTimers();
    assert.strictEqual(dks.relays()[2], '0');
    // Rev Y offers everything again.
    await profile('1833', 'Y');
    assert.strictEqual((await call('GET', relays, { cookie })).status, 200);
  }),
);

test(
  'server: relay hold records follow each relay path, and timer lists only show timed rows',
  withServer(async ({ app, store, call, dks }) => {
    await dk.createUser(store, {
      username: 'alice',
      password: PW,
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.registerGate(store, GATE_A, 'alice');
    const cookie = await signIn(call, 'alice', PW);
    const phone = GATE_A.phoneNumber;
    const relays = `/api/gates/${phone}/relays`;
    const holds = async () =>
      (await dk.listRelayHolds(store, phone)).map((h) => [
        h.relay,
        h.releaseAt === null ? 'untimed' : 'timed',
        h.setBy,
      ]);

    // true with a duration: a timed row; true without one: an untimed row once the command worked (an older timer is gone).
    const timed = await call('PUT', relays, { cookie, body: { '1': true, holdMinutes: 30 } });
    assert.strictEqual(timed.status, 200);
    assert.deepStrictEqual(await holds(), [[1, 'timed', 'alice']]);
    const untimed = await call('PUT', relays, { cookie, body: { '1': true } });
    assert.strictEqual(untimed.status, 200);
    assert.deepStrictEqual(untimed.body.timers, [], 'an untimed row is never listed in timers');
    assert.deepStrictEqual(await holds(), [[1, 'untimed', 'alice']]);
    // A failed hold without a duration leaves an existing timed row as it was; a failed new hold keeps the row it wrote.
    assert.strictEqual(
      (await call('PUT', relays, { cookie, body: { '2': true, holdMinutes: 30 } })).status,
      200,
    );
    const timer2 = (await dk.listRelayTimers(store, phone))[0];
    dks.failRelays(true);
    assert.notStrictEqual(
      (await call('PUT', relays, { cookie, body: { '2': true, '0': true } })).status,
      200,
    );
    // A failed release keeps the row.
    assert.notStrictEqual(
      (await call('PUT', relays, { cookie, body: { '1': false } })).status,
      200,
    );
    dks.failRelays(false);
    assert.deepStrictEqual(await dk.listRelayTimers(store, phone), [timer2]);
    assert.deepStrictEqual(await holds(), [
      [0, 'untimed', 'alice'],
      [1, 'untimed', 'alice'],
      [2, 'timed', 'alice'],
    ]);
    assert.strictEqual(
      (await dk.listHistory(store, phone)).filter(
        (e) => e.action === 'relay' && e.result === 'failed',
      ).length,
      2,
    );
    // Mixed: each relay follows its own line; a release deletes the row, timed or not.
    assert.strictEqual(
      (
        await call('PUT', relays, {
          cookie,
          body: { '0': false, '1': false, '2': true, holdMinutes: 10 },
        })
      ).status,
      200,
    );
    assert.deepStrictEqual(await holds(), [[2, 'timed', 'alice']]);
    // Timer cancel keeps the hold, untimed, with who made it and when; an untimed row has no timer to cancel.
    const before = (await dk.listRelayHolds(store, phone))[0];
    const cancelled = await call('DELETE', `${relays}/2/timer`, { cookie });
    assert.strictEqual(cancelled.status, 200);
    assert.deepStrictEqual(cancelled.body.timers, []);
    assert.deepStrictEqual(await dk.listRelayHolds(store, phone), [{ ...before, releaseAt: null }]);
    const noTimer = await call('DELETE', `${relays}/2/timer`, { cookie });
    assert.strictEqual(noTimer.status, 404);
    assert.strictEqual(noTimer.body.error, 'No timer set for this relay');

    // Status reads: on with no row records '(board)'; off removes an untimed row and leaves a timed one; a failed read changes nothing.
    assert.strictEqual(
      (await call('PUT', relays, { cookie, body: { '1': true, holdMinutes: 30 } })).status,
      200,
    );
    dks.setRelayState('0000100000000000000');
    const read = await call('GET', relays, { cookie });
    assert.strictEqual(read.status, 200);
    assert.deepStrictEqual(
      (read.body.timers as RelayItem[]).map((t) => t.relay),
      [1],
    );
    assert.deepStrictEqual(await holds(), [
      [1, 'timed', 'alice'],
      [4, 'untimed', dk.RELAY_HOLD_SEEN_ON_BOARD],
    ]);
    dks.failRelays(true);
    assert.notStrictEqual((await call('GET', relays, { cookie })).status, 200);
    dks.failRelays(false);
    dks.setRelayState('0'.repeat(19));
    assert.deepStrictEqual(await holds(), [
      [1, 'timed', 'alice'],
      [4, 'untimed', dk.RELAY_HOLD_SEEN_ON_BOARD],
    ]);
    assert.strictEqual((await call('GET', relays, { cookie })).status, 200);
    assert.deepStrictEqual(await holds(), [[1, 'timed', 'alice']]);

    // Auto-release fails: the row stays and counts the try; then it succeeds and the row goes.
    await dk.recordRelayHold(store, phone, 1, new Date(Date.now() - 1000), 'alice');
    dks.failRelays(true);
    await app.modules.jobs.checkRelayTimers();
    dks.failRelays(false);
    assert.strictEqual(must((await dk.listRelayTimers(store, phone))[0]).attempts, 1);

    // A due timer whose row was renewed after it was found due sends no release, keeps its row and writes no event.
    await dk.run(store, 'DELETE FROM relay_timers WHERE phone = $1', [phone]);
    await dk.recordRelayHold(store, phone, 3, new Date(Date.now() - 1000), 'alice');
    const renewedAt = new Date(Date.now() + 3_600_000);
    const query = store.db.query.bind(store.db);
    store.db.query = (async (sql: string, params?: unknown[]) => {
      if (/^SELECT \* FROM relay_timers WHERE phone = \$1 ORDER BY relay$/.test(sql)) {
        await query('UPDATE relay_timers SET release_at = $2 WHERE phone = $1', [
          phone,
          renewedAt.toISOString(),
        ]);
      }
      return query(sql, params);
    }) as typeof store.db.query;
    const callsBefore = dks.relayCalls();
    const eventsBefore = (await dk.listHistory(store, phone)).length;
    try {
      await app.modules.jobs.checkRelayTimers();
    } finally {
      store.db.query = query;
    }
    assert.strictEqual(dks.relayCalls(), callsBefore, 'no release was sent');
    assert.deepStrictEqual(
      (await dk.listRelayTimers(store, phone)).map((t) => [
        t.relay,
        new Date(t.releaseAt).getTime(),
      ]),
      [[3, renewedAt.getTime()]],
    );
    assert.strictEqual((await dk.listHistory(store, phone)).length, eventsBefore);

    // A due timer on a connection type without live relays is cancelled, not released: the hold stays recorded, untimed.
    await dk.recordRelayHold(store, phone, 3, new Date(Date.now() - 1000), 'alice');
    await dk.updateGateLogin(store, phone, { connType: 'im_server_modem' });
    await app.modules.jobs.checkRelayTimers();
    assert.strictEqual(dks.relayCalls(), callsBefore);
    assert.deepStrictEqual(await holds(), [[3, 'untimed', 'alice']]);
  }),
);

test(
  'server: "Remove record" deletes one hold row, sends nothing, and is audited',
  withServer(async ({ app, store, call, dks }) => {
    await dk.createUser(store, {
      username: 'alice',
      password: PW,
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.registerGate(store, GATE_A, 'alice');
    const cookie = await signIn(call, 'alice', PW);
    const phone = GATE_A.phoneNumber;
    const remove = (relay: number, opts: { cookie?: string; key?: string } = { cookie }) =>
      call('DELETE', `/api/gates/${phone}/relays/${relay}/hold-record`, opts);
    await dk.recordRelayHold(store, phone, 1, new Date(Date.now() + 60_000), 'alice');
    await dk.recordRelayHold(store, phone, 2, null, dk.RELAY_HOLD_SEEN_ON_BOARD);
    // It needs no relay control: below Rev Y on a link without live relays it still works.
    await dk.updateGateLogin(store, phone, { connType: 'im_server_modem' });
    await dk.setGateBoardProfile(store, phone, {
      boardModel: '1833',
      boardRevision: 'X',
      memPlus: null,
    });
    const login = await call('GET', `/api/gates/${phone}/login`, { cookie });
    assert.deepStrictEqual(
      (login.body.relayHolds as RelayItem[]).map((h) => h.relay),
      [1, 2],
    );

    const stepUp = await remove(1);
    assert.strictEqual(stepUp.status, 403);
    assert.strictEqual(stepUp.body.stepUp, true);
    assert.strictEqual(
      (await call('POST', '/api/me/step-up', { cookie, body: { ['pass' + 'word']: PW } })).status,
      200,
    );
    assert.strictEqual((await remove(19)).status, 400);
    const none = await remove(0);
    assert.strictEqual(none.status, 404);
    assert.strictEqual(none.body.error, 'No hold is recorded for this relay');
    // Refused while the gate's connection is busy.
    const gate = {
      ...must(await dk.getGate(store, phone)),
      role: 'admin' as const,
      actor: 'alice',
      user: 'dksuser',
      password: 'dks-secret',
      dir: '',
    };
    const entered = Promise.withResolvers<void>();
    let finish!: () => void;
    const holding = app.modules.jobs.withAccount(
      gate,
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
          entered.resolve();
        }),
    );
    await entered.promise;
    assert.strictEqual((await remove(1)).status, 409);
    finish();
    await holding;

    const calls = dks.relayCalls();
    const timed = await remove(1);
    assert.strictEqual(timed.status, 200);
    assert.deepStrictEqual(
      (timed.body.relayHolds as RelayItem[]).map((h) => h.relay),
      [2],
    );
    const untimed = await remove(2);
    assert.strictEqual(untimed.status, 200);
    assert.deepStrictEqual(untimed.body.relayHolds, []);
    assert.strictEqual(dks.relayCalls(), calls, 'nothing was sent to the gate');
    const summaries = (await dk.listHistory(store, phone))
      .filter((e) => e.action === 'relay')
      .map((e) => e.summary);
    assert.ok(
      summaries.includes(
        'Removed the record that Relay 1 is held open (nothing was sent to the gate); its auto-release timer was dropped',
      ),
      summaries.join(' | '),
    );
    assert.ok(
      summaries.includes(
        'Removed the record that Relay 2 is held open (nothing was sent to the gate)',
      ),
      summaries.join(' | '),
    );

    // API keys cannot use it.
    await dk.recordRelayHold(store, phone, 1, null, 'alice');
    const { key } = await dk.createApiKey(store, phone, { name: 'script', role: 'admin' }, 'alice');
    assert.strictEqual((await remove(1, { key })).status, 403);
    assert.deepStrictEqual(
      (await dk.listRelayHolds(store, phone)).map((h) => h.relay),
      [1],
    );
  }),
);

test(
  "server: an auto-release deletes the hold record under the gate's lock, so a hold made meanwhile keeps its record",
  { timeout: 60000 },
  withServer(async ({ app, store, call, dks }) => {
    await dk.createUser(store, {
      username: 'alice',
      ['pass' + 'word']: PW,
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.registerGate(store, GATE_A, 'alice');
    const cookie = await signIn(call, 'alice', PW);
    const phone = GATE_A.phoneNumber;
    const relays = `/api/gates/${phone}/relays`;
    await dk.recordRelayHold(store, phone, 1, new Date(Date.now() - 1000), 'alice');

    // While the timer's delete waits, the gate is still busy: a new timed hold is refused and writes no row.
    const held = holdQuery(store, /^DELETE FROM relay_timers\s+WHERE phone = \$1 AND relay = \$2/);
    const releasing = app.modules.jobs.checkRelayTimers();
    try {
      await held.atQuery;
      const refused = await call('PUT', relays, { cookie, body: { '1': true, holdMinutes: 30 } });
      assert.strictEqual(refused.status, 409);
      assert.strictEqual(refused.body.error, RELAY_BUSY_TEXT);
    } finally {
      held.release();
      await releasing;
      held.restore();
    }
    assert.deepStrictEqual(await dk.listRelayHolds(store, phone), []);
    assert.strictEqual(dks.relays()[1], '0');

    // Once the timer has ended, a new timed hold is accepted and its row stays.
    const renewed = await call('PUT', relays, { cookie, body: { '1': true, holdMinutes: 30 } });
    assert.strictEqual(renewed.status, 200);
    await app.modules.jobs.checkRelayTimers();
    assert.deepStrictEqual(
      (await dk.listRelayHolds(store, phone)).map((h) => [
        h.relay,
        h.releaseAt === null ? 'untimed' : 'timed',
      ]),
      [[1, 'timed']],
    );
    assert.strictEqual(dks.relays()[1], '1');
  }),
);

test(
  'server: a failed auto-release is not counted against a hold renewed meanwhile',
  withServer(async ({ app, store, dks }) => {
    await dk.createUser(store, {
      username: 'alice',
      ['pass' + 'word']: PW,
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.registerGate(store, GATE_A, 'alice');
    const phone = GATE_A.phoneNumber;
    await dk.recordRelayHold(store, phone, 2, new Date(Date.now() - 2000), 'alice');
    // The hold is renewed between the failed release and the failure count; the renewed time is already due.
    const renewedAt = new Date(Date.now() - 1000);
    const query = store.db.query.bind(store.db);
    store.db.query = (async (sql: string, params?: unknown[]) => {
      if (/^UPDATE relay_timers\s+SET attempts = attempts \+ 1/.test(sql)) {
        await query('UPDATE relay_timers SET release_at = $2 WHERE phone = $1', [
          phone,
          renewedAt.toISOString(),
        ]);
      }
      return query(sql, params);
    }) as typeof store.db.query;
    dks.failRelays(true);
    try {
      await app.modules.jobs.checkRelayTimers();
    } finally {
      store.db.query = query;
      dks.failRelays(false);
    }
    const row = must((await dk.listRelayHolds(store, phone))[0]);
    assert.deepStrictEqual(
      [row.relay, row.releaseAt, row.attempts, row.lastError],
      [2, renewedAt.toISOString(), 0, null],
    );
    // No backoff was set for the renewed timer: the next check releases it.
    const callsBefore = dks.setRelaysCalls.length;
    await app.modules.jobs.checkRelayTimers();
    assert.strictEqual(dks.setRelaysCalls.length, callsBefore + 1);
    assert.deepStrictEqual(await dk.listRelayHolds(store, phone), []);
  }),
);

test(
  'server: "Remove record" deletes under the gate\'s lock, so a hold made meanwhile keeps its record',
  { timeout: 60000 },
  withServer(async ({ store, call }) => {
    await dk.createUser(store, {
      username: 'alice',
      ['pass' + 'word']: PW,
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.registerGate(store, GATE_A, 'alice');
    const cookie = await signIn(call, 'alice', PW);
    assert.strictEqual(
      (await call('POST', '/api/me/step-up', { cookie, body: { ['pass' + 'word']: PW } })).status,
      200,
    );
    const phone = GATE_A.phoneNumber;
    const relays = `/api/gates/${phone}/relays`;
    await dk.recordRelayHold(store, phone, 1, null, dk.RELAY_HOLD_SEEN_ON_BOARD);

    const held = holdQuery(store, CLEAR_RELAY_HOLD_SQL);
    const removing = call('DELETE', `${relays}/1/hold-record`, { cookie });
    let removed;
    try {
      await held.atQuery;
      const refused = await call('PUT', relays, { cookie, body: { '1': true, holdMinutes: 30 } });
      assert.strictEqual(refused.status, 409);
      assert.strictEqual(refused.body.error, RELAY_BUSY_TEXT);
    } finally {
      held.release();
      removed = await removing;
      held.restore();
    }
    assert.strictEqual(removed.status, 200);
    assert.deepStrictEqual(removed.body.relayHolds, []);

    const renewed = await call('PUT', relays, { cookie, body: { '1': true, holdMinutes: 30 } });
    assert.strictEqual(renewed.status, 200);
    assert.deepStrictEqual(
      (await dk.listRelayHolds(store, phone)).map((h) => [
        h.relay,
        h.releaseAt === null ? 'untimed' : 'timed',
        h.setBy,
      ]),
      [[1, 'timed', 'alice']],
    );
  }),
);

test(
  'server: "Remove record" is refused to a gate editor, a read-only user and a user of another gate',
  withServer(async ({ store, call }) => {
    for (const username of ['alice', 'eddie', 'robin', 'other']) {
      await dk.createUser(store, {
        username,
        ['pass' + 'word']: PW,
        createdBy: 'test',
        mustChangePassword: false,
      });
    }
    await dk.registerGate(store, GATE_A, 'alice');
    await dk.registerGate(store, { ...GATE_A, phoneNumber: '5550101' }, 'other');
    await dk.grantAccess(store, GATE_A.phoneNumber, 'eddie', 'editor', 'alice');
    await dk.grantAccess(store, GATE_A.phoneNumber, 'robin', 'readonly', 'alice');
    const phone = GATE_A.phoneNumber;
    await dk.recordRelayHold(store, phone, 1, null, 'alice');
    for (const [username, status, error] of [
      ['eddie', 403, 'Only a gate admin can do this. Your access to this gate is read only.'],
      ['robin', 403, 'Only a gate admin can do this. Your access to this gate is read only.'],
      ['other', 404, 'Gate not found, or you have no access to it'],
    ] as const) {
      const cookie = await signIn(call, username, PW);
      assert.strictEqual(
        (await call('POST', '/api/me/step-up', { cookie, body: { ['pass' + 'word']: PW } })).status,
        200,
        username,
      );
      const refused = await call('DELETE', `/api/gates/${phone}/relays/1/hold-record`, { cookie });
      assert.deepStrictEqual([refused.status, refused.body.error], [status, error], username);
    }
    assert.deepStrictEqual(
      (await dk.listRelayHolds(store, phone)).map((h) => h.relay),
      [1],
    );
  }),
);

test(
  'server: Gate login refuses a board profile that takes away what the gate uses, and contacts no board',
  withServer(async ({ app, store, call, dks }) => {
    const phone = GATE_A.phoneNumber;
    const { login, profile, loginEvents } = await gateLoginAs(store, call, phone);
    const relayCalls = dks.relayCalls();
    const holdText = async (holds: ReadonlyArray<Pick<dk.RelayHold, 'relay' | 'setBy'>>) =>
      dk.relayHoldRefusal(holds, await app.modules.context.effectiveRelayLabels(phone));
    const refused = async (body: Record<string, unknown>, error: string) => {
      const res = await login(body);
      assert.deepStrictEqual([res.status, res.body.error], [409, error], JSON.stringify(body));
      assert.deepStrictEqual(await profile(), [null, null, null], 'nothing saved');
    };

    // A recorded hold of a relay the new profile stops offering: Relay 0 on an 1834; every relay below Rev Y.
    await dk.recordRelayHold(store, phone, 0, new Date(Date.now() + 60_000), 'bob');
    await refused({ boardModel: '1834' }, await holdText([{ relay: 0, setBy: 'bob' }]));
    await dk.clearRelayHold(store, phone, 0);
    await dk.recordRelayHold(store, phone, 5, null, dk.RELAY_HOLD_SEEN_ON_BOARD);
    await refused(
      { boardModel: '1833', boardRevision: 'X' },
      await holdText([{ relay: 5, setBy: dk.RELAY_HOLD_SEEN_ON_BOARD }]),
    );
    await refused(
      { boardModel: '1834' },
      await holdText([{ relay: 5, setBy: dk.RELAY_HOLD_SEEN_ON_BOARD }]),
    );
    // The settings the profile would take away: Anti-Pass Back, Tracker, and 255 area codes (no value stored: the default, 255).
    await dk.clearRelayHold(store, phone, 5);
    await dk.setPrefs(store, phone, {
      gateConfig: { antiPassBack: 'Y' },
      tracker: { enabled: true, tracker1: true, tracker2: false },
    });
    await refused(
      { boardModel: '1834' },
      'Anti-Pass Back is on for this gate, and the new board profile does not have it. Turn Anti-Pass Back off first. ' +
        'Tracker is on for this gate, and the new board profile does not have it. Turn Tracker off first.',
    );
    await dk.setPrefs(store, phone, {
      gateConfig: { antiPassBack: 'N' },
      tracker: { enabled: false },
    });
    await refused(
      { boardModel: '1833', boardRevision: 'D' },
      'This gate is set to 255 area codes, and the new board profile cannot hold them. Change Area codes to 10 first.',
    );
    assert.deepStrictEqual(await loginEvents(), [], 'a refusal writes no History event');

    // S is not empty but no relay in it is held: saved (a hold on Relay 1 stays offered on an 1834).
    await dk.recordRelayHold(store, phone, 1, null, 'bob');
    const saved = await login({ boardModel: '1834' });
    assert.deepStrictEqual(
      [saved.status, saved.body.changed, saved.body.boardModel],
      [200, true, '1834'],
    );
    assert.deepStrictEqual(await profile(), ['1834', null, null]);
    // With 10 area codes and no hold, revision D is accepted; a blank string clears an input as null does.
    await dk.clearRelayHold(store, phone, 1);
    await dk.setPrefs(store, phone, { gateConfig: { areaCodes: '10 Area Codes' } });
    assert.strictEqual((await login({ boardModel: '1833', boardRevision: 'D' })).status, 200);
    assert.deepStrictEqual(await profile(), ['1833', 'D', null]);
    assert.strictEqual((await login({ boardModel: '', boardRevision: null })).status, 200);
    assert.deepStrictEqual(await profile(), [null, null, null]);
    assert.strictEqual(dks.relayCalls(), relayCalls, 'no relay call was made');
  }),
);

test(
  "server: Gate login holds the gate's lock from its guards to its save",
  withServer(async ({ app, store, call, dks }) => {
    const phone = GATE_A.phoneNumber;
    const { cookie, login, profile, loginEvents } = await gateLoginAs(store, call, phone);
    const relays = `/api/gates/${phone}/relays`;
    const holds = async () => (await dk.listRelayHolds(store, phone)).map((h) => h.relay);
    const gate = {
      ...must(await dk.getGate(store, phone)),
      role: 'admin' as const,
      actor: 'alice',
      user: 'dksuser',
      password: 'dks-secret',
      dir: '',
    };
    const busyText =
      "A live relay check is running on this gate's DKS login. Try again in a moment.";

    // While the lock is held: a timed hold, Buzz and a Web Serial lease are refused and write no row; each synchronous save is refused.
    const entered = Promise.withResolvers<void>();
    let finish!: () => void;
    const holding = app.modules.jobs.withAccount(
      gate,
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
          entered.resolve();
        }),
    );
    await Promise.race([entered.promise, holding]);
    try {
      assert.strictEqual(
        (await call('PUT', relays, { cookie, body: { '1': true, holdMinutes: 5 } })).status,
        409,
      );
      await assert.rejects(
        app.modules.jobs.pulseRelay(gate, 1, 2),
        (err: unknown) => isHttpErr(err) && err.status === 409,
      );
      assert.strictEqual(
        (
          await call('POST', `/api/gates/${phone}/local-sync/begin`, {
            cookie,
            body: { what: 'relays' },
          })
        ).status,
        409,
      );
      for (const body of [
        { boardModel: '1833' },
        { dksUser: 'otheruser', dksPassword: 'other-secret' },
      ]) {
        const res = await login(body);
        assert.deepStrictEqual([res.status, res.body.error], [409, busyText], JSON.stringify(body));
      }
    } finally {
      finish();
      await holding;
    }
    assert.deepStrictEqual(await holds(), []);
    assert.deepStrictEqual(await profile(), [null, null, null]);
    assert.strictEqual(must(await dk.getGate(store, phone)).dksUser, GATE_A.dksUser);
    assert.deepStrictEqual(await loginEvents(), []);
    assert.strictEqual(
      (await call('PUT', relays, { cookie, body: { '1': false } })).status,
      200,
      'the next relay command is accepted',
    );

    // A timed hold asked for while the guard reads the hold rows on tx is refused, and the profile is saved with no row.
    const origConnect = store.pool.connect.bind(store.pool);
    let armed = true;
    let raced: { status: number; body: Record<string, unknown> } | undefined;
    store.pool.connect = ((...connectArgs: unknown[]) => {
      if (connectArgs.length > 0) {
        return (origConnect as (...a: unknown[]) => unknown)(...connectArgs);
      }
      return origConnect().then((client) => {
        const origClientQuery = client.query.bind(client);
        let sawGateLock = false;
        client.query = (async (...args: unknown[]) => {
          const text = typeof args[0] === 'string' ? args[0] : '';
          if (/^SELECT 1 AS x FROM managed_gates WHERE phone = \$1 FOR UPDATE$/.test(text.trim())) {
            sawGateLock = true;
          }
          if (
            armed &&
            sawGateLock &&
            /^SELECT \* FROM relay_timers WHERE phone = \$1 ORDER BY relay$/.test(text.trim())
          ) {
            armed = false;
            raced = await call('PUT', relays, { cookie, body: { '1': true, holdMinutes: 5 } });
          }
          return (origClientQuery as (...a: unknown[]) => Promise<unknown>)(...args);
        }) as typeof client.query;
        return client;
      });
    }) as typeof store.pool.connect;
    let saved;
    try {
      saved = await login({ boardModel: '1833', boardRevision: 'X' });
    } finally {
      store.pool.connect = origConnect;
    }
    assert.deepStrictEqual([must(raced).status, must(raced).body.error], [409, busyText]);
    assert.strictEqual(saved.status, 200);
    assert.deepStrictEqual(await profile(), ['1833', 'X', null]);
    assert.deepStrictEqual(await holds(), []);

    // A row written while DKS Cloud answers the login check is seen by the guard.
    assert.strictEqual((await login({ boardModel: null, boardRevision: null })).status, 200);
    dks.onCheckLogin(() => dk.recordRelayHold(store, phone, 2, null, 'bob'));
    const seen = await login({
      dksUser: 'otheruser',
      dksPassword: 'other-secret',
      boardModel: '1833',
      boardRevision: 'X',
    });
    dks.onCheckLogin(null);
    assert.strictEqual(seen.status, 409);
    assert.strictEqual(
      seen.body.error,
      dk.relayHoldRefusal(
        [{ relay: 2, setBy: 'bob' }],
        await app.modules.context.effectiveRelayLabels(phone),
      ),
    );
    assert.deepStrictEqual(await profile(), [null, null, null]);
    assert.strictEqual(must(await dk.getGate(store, phone)).dksUser, GATE_A.dksUser);
  }),
);

test(
  "server: the gate's lock holds a gate whose lock key is empty",
  withServer(async ({ app, store, dks }) => {
    const phone = GATE_A.phoneNumber;
    await dk.createUser(store, {
      username: 'alice',
      ['pass' + 'word']: PW,
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.registerGate(store, GATE_A, 'alice');
    await dk.run(store, 'UPDATE managed_gates SET dks_user = $1 WHERE phone = $2', ['', phone]);
    const gate = {
      ...must(await dk.getGate(store, phone)),
      role: 'admin' as const,
      actor: 'alice',
      user: '',
      password: 'dks-secret',
      dir: '',
    };
    assert.strictEqual(app.modules.jobs.lockKeyOf(gate), '');
    const calls = dks.relayCalls();

    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const holding = app.modules.jobs.withAccount(gate, async () => {
      entered.resolve();
      await release.promise;
    });
    try {
      await entered.promise;
      assert.strictEqual(await app.modules.jobs.accountBusy(gate), true);
      await assert.rejects(
        app.modules.jobs.withAccount(gate, async () => 'ran'),
        (err: unknown) => isHttpErr(err) && err.status === 409 && err.message === RELAY_BUSY_TEXT,
      );
      await assert.rejects(
        app.modules.jobs.pulseRelay(gate, 1, 2),
        (err: unknown) => isHttpErr(err) && err.status === 409 && err.message === RELAY_BUSY_TEXT,
      );
    } finally {
      release.resolve();
      await holding;
    }
    assert.strictEqual(dks.relayCalls(), calls, 'no relay call was made');
    assert.strictEqual(await app.modules.jobs.accountBusy(gate), false);
  }),
);

test(
  'server: a saved board profile is audited on every branch of Gate login, after the check job is claimed',
  withServer(
    async ({ app, store, call }) => {
      const phone = GATE_A.phoneNumber;
      const { login, profile, loginEvents } = await gateLoginAs(store, call, phone);
      await dk.setPrefs(store, phone, {
        alerts: { extraRecipients: [{ email: 'audit@example.org', categories: ['adminAudit'] }] },
      });
      const alerts = async () =>
        Number(
          must(
            await dk.one<{ n: string | number }>(
              store,
              'SELECT count(*) AS n FROM emails WHERE subject LIKE $1',
              ['%Gate board profile changed%'],
            ),
          ).n,
        );
      const PROFILE_EVENT = "Changed the gate's board profile";

      // A profile-only save: changed: true, one event and one alert.
      const only = await login({ boardModel: '1835' });
      assert.deepStrictEqual([only.status, only.body.changed], [200, true]);
      assert.deepStrictEqual([await loginEvents(), await alerts()], [[PROFILE_EVENT], 1]);
      const same = await login({ boardModel: '1835' });
      assert.deepStrictEqual([same.status, same.body.changed], [200, false]);

      // The check job is refused as busy before mutating board profile: profile stays '1835' and no extra audit is written.
      const other = {
        ...GATE_A,
        phoneNumber: '5550199',
        dksUser: 'otheruser',
        connType: 'dks_cellular' as const,
        boardInfo: null,
        boardModel: null,
        boardRevision: null,
        memPlus: null,
        dkCloudEnabled: false,
        addedBy: 'alice',
        addedAt: '',
        role: 'admin' as const,
        actor: 'alice',
        user: 'otheruser',
        password: 'dks-secret',
        dir: '',
      };
      const entered = Promise.withResolvers<void>();
      let finish!: () => void;
      const holding = app.modules.jobs.withAccount(
        other,
        () =>
          new Promise<void>((resolve) => {
            finish = resolve;
            entered.resolve();
          }),
      );
      await entered.promise;
      let busy;
      try {
        busy = await login({
          masterCode: '5678',
          dksUser: 'otheruser',
          dksPassword: 'other-secret',
          boardModel: '1837',
        });
      } finally {
        finish();
        await holding;
      }
      assert.strictEqual(busy.status, 409);
      assert.deepStrictEqual(await profile(), ['1835', null, null]);
      assert.deepStrictEqual([await loginEvents(), await alerts()], [[PROFILE_EVENT], 1]);

      // The check job starts: it is already claimed when the profile's event is written.
      const query = store.db.query.bind(store.db);
      let stateAtEvent: string | undefined;
      store.db.query = (async (sql: string, params?: unknown[]) => {
        if (/^INSERT INTO history/.test(sql) && dk.toText(params?.[2]).includes(PROFILE_EVENT))
          stateAtEvent = app.modules.jobs.currentJob(phone).state;
        return query(sql, params);
      }) as typeof store.db.query;
      let started;
      try {
        started = await login({ masterCode: '5678', boardModel: '1838' });
      } finally {
        store.db.query = query;
      }
      assert.strictEqual(started.status, 202);
      assert.strictEqual(started.body.checking, true);
      assert.strictEqual(typeof started.body.jobId, 'string');
      assert.strictEqual(started.body.boardModel, '1838');
      assert.match(String(started.body.revision), /^[0-9a-f]{64}$/);
      assert.strictEqual(stateAtEvent, 'running');
      assert.deepStrictEqual(await profile(), ['1838', null, null]);
      for (let i = 0; i < 200 && app.modules.jobs.currentJob(phone).state === 'running'; i += 1)
        await new Promise((r) => setTimeout(r, 25));
      assert.strictEqual(await alerts(), 2);
    },
    { email: { from: 'noreply@example.com' } },
    { mailer: { sendMail: async () => {} } },
  ),
);

test(
  "server: a request that can start a hold is refused when the gate's connection changed after it read the gate",
  withServer(async ({ app, store, call, dks }) => {
    const phone = GATE_A.phoneNumber;
    const { cookie } = await gateLoginAs(store, call, phone);
    const relays = `/api/gates/${phone}/relays`;
    const busyText =
      "A live relay check is running on this gate's DKS login. Try again in a moment.";
    const stale = {
      ...must(await dk.getGate(store, phone)),
      role: 'admin' as const,
      actor: 'alice',
      user: 'dksuser',
      password: 'dks-secret',
      dir: '',
    };
    const session = { user: 'alice', tokenHash: 'test-token' };
    await dk.updateGateLogin(store, phone, { masterCode: '9999' });
    const calls = dks.relayCalls();

    await assert.rejects(
      app.modules.jobs.pulseRelay(stale, 1, 2),
      (err: unknown) => isHttpErr(err) && err.status === 409 && err.message === busyText,
    );
    await assert.rejects(
      app.modules.jobs.beginLocalSync(stale, session, 'relays'),
      (err: unknown) => isHttpErr(err) && err.status === 409 && err.message === busyText,
    );
    assert.notStrictEqual(
      app.modules.jobs.currentJob(phone).state,
      'running',
      'no lease is left behind',
    );
    assert.strictEqual(await app.modules.jobs.accountBusy(stale), false);
    // A gate read that throws leaves no lease behind either.
    const query = store.db.query.bind(store.db);
    store.db.query = (async (sql: string, params?: unknown[]) => {
      if (/^SELECT \* FROM managed_gates WHERE phone = \$1 AND verified = true$/.test(sql))
        throw new Error('simulated read failure');
      return query(sql, params);
    }) as typeof store.db.query;
    try {
      await assert.rejects(
        app.modules.jobs.beginLocalSync(stale, session, 'relays'),
        /simulated read failure/,
      );
    } finally {
      store.db.query = query;
    }
    assert.notStrictEqual(app.modules.jobs.currentJob(phone).state, 'running');

    // PUT /relays given the gate before the change (the change is saved right after the route has read the gate).
    const raceRelays = async (body: Record<string, unknown>, change: () => Promise<unknown>) => {
      let armed = true;
      store.db.query = (async (sql: string, params?: unknown[]) => {
        if (
          armed &&
          /^SELECT \* FROM managed_gates WHERE phone = \$1 AND verified = true$/.test(sql)
        ) {
          armed = false;
          const result = await query(sql, params);
          await change();
          return result;
        }
        return query(sql, params);
      }) as typeof store.db.query;
      try {
        return await call('PUT', relays, { cookie, body });
      } finally {
        store.db.query = query;
      }
    };
    const opened = await raceRelays({ '1': true, holdMinutes: 5 }, () =>
      dk.updateGateLogin(store, phone, { masterCode: '1234' }),
    );
    assert.deepStrictEqual([opened.status, opened.body.error], [409, busyText]);
    assert.strictEqual(dks.relayCalls(), calls, 'no board was contacted');
    assert.deepStrictEqual(await dk.listRelayHolds(store, phone), [], 'no row was written');
    // A release is never refused, and a hold after a profile-only save is not either.
    const released = await raceRelays({ '1': false }, () =>
      dk.updateGateLogin(store, phone, { masterCode: '9999' }),
    );
    assert.strictEqual(released.status, 200);
    const held = await raceRelays({ '1': true, holdMinutes: 5 }, () =>
      dk.setGateBoardProfile(store, phone, {
        boardModel: '1835',
        boardRevision: null,
        memPlus: null,
      }),
    );
    assert.strictEqual(held.status, 200);
    assert.deepStrictEqual(
      (await dk.listRelayHolds(store, phone)).map((h) => h.relay),
      [1],
    );
  }),
);

test('relayHoldRefusal: one sentence per hold, then what to do', () => {
  assert.strictEqual(
    dk.relayHoldRefusal(
      [
        { relay: 1, setBy: 'alice' },
        { relay: 4, setBy: dk.RELAY_HOLD_SEEN_ON_BOARD },
      ],
      { 1: 'Main gate' },
    ),
    'Main gate is recorded as held open (set by alice). Relay 4 is recorded as held open (seen held at the gate). ' +
      'Release it first. If it is not held any more, remove the record in Gate login.',
  );
});

test(
  'server: the default Buzz relay is the first openable one, and a present list preserves saved relays (M-5)',
  withServer(async ({ store, call }) => {
    await dk.createUser(store, {
      username: 'alice',
      password: PW,
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.registerGate(
      store,
      { ...GATE_A, systemFamily: 'series4e', connType: 'im_server_modem', boardModel: '1818' },
      'alice',
    );
    const cookie = await signIn(call, 'alice', PW);
    const save = (residentPortal: Record<string, unknown>) =>
      call('PUT', `/api/gates/${GATE_A.phoneNumber}/prefs`, { cookie, body: { residentPortal } });
    const stored = async () =>
      (await dk.getPrefs(store, GATE_A.phoneNumber)).residentPortal?.buzzRelays;
    // The 1818 has no Relay 0: a stored [0] is preserved on a pulse-seconds save (M-5) and noted as dormant.
    await dk.setPrefs(store, GATE_A.phoneNumber, {
      residentPortal: { enabled: true, buzzRelays: [0] },
    });
    const pulseReply = await save({ pulseSeconds: 5 });
    assert.strictEqual(pulseReply.status, 200);
    assert.deepStrictEqual(await stored(), [0]);
    const notes = (pulseReply.body.notes ?? []) as Array<{ code?: string; key?: string }>;
    assert.ok(notes.some((n) => n.code === 'RELAY_NOT_OPENABLE' && n.key === 'buzzRelays'));
    // An empty list stays empty when read without the openable list.
    assert.deepStrictEqual(
      dk.normalizeResidentPortalPrefs({ buzzRelays: [] }, 'series4e').buzzRelays,
      [],
    );
    // With no buzzRelays key stored or sent, the default is the first openable relay.
    await dk.setPrefs(store, GATE_A.phoneNumber, { residentPortal: { enabled: true } });
    assert.strictEqual((await save({ pulseSeconds: 5 })).status, 200);
    assert.deepStrictEqual(await stored(), [1]);
    // A submitted relay that is not openable is preserved in storage (filtered at use time).
    assert.strictEqual((await save({ buzzRelays: [0, 2] })).status, 200);
    assert.deepStrictEqual(await stored(), [0, 2]);
  }),
);

test(
  'server: pull archive dedupes identical pulls, diffs against working copy, and restores with History',
  withServer(async ({ store, call }) => {
    await dk.createUser(store, {
      username: 'alice',
      password: PW,
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.registerGate(store, GATE_A, 'alice');
    const gate = syntheticGate();
    const gateFiles = { 'names.bin': gate.names, 'phone.bin': gate.phone, 'cards.bin': gate.cards };
    await dk.applyPull(store, GATE_A.phoneNumber, gateFiles, 255);
    await dk.ensureCache(store, GATE_A.phoneNumber);
    const first = await dk.archivePull(store, GATE_A.phoneNumber, gateFiles, {
      actor: 'alice',
      mode: 255,
    });
    assert.ok(first && first.residentsCount === 2 && first.cardsCount === 2);
    // Identical bytes are skipped.
    assert.strictEqual(
      await dk.archivePull(store, GATE_A.phoneNumber, gateFiles, { actor: 'alice', mode: 255 }),
      null,
    );
    const cookie = await signIn(call, 'alice', PW);
    assert.strictEqual(
      (
        await call('PUT', `/api/gates/${GATE_A.phoneNumber}/residents/101`, {
          cookie,
          body: { name: 'Smith, Edited' },
        })
      ).status,
      200,
    );
    const list = await call('GET', `/api/gates/${GATE_A.phoneNumber}/pull-archive`, { cookie });
    assert.strictEqual(list.status, 200);
    assert.strictEqual((list.body.pulls as unknown[]).length, 1);
    const diff = await call(
      'GET',
      `/api/gates/${GATE_A.phoneNumber}/pull-archive/${first.id}/diff`,
      { cookie },
    );
    assert.strictEqual(diff.status, 200);
    assert.ok(
      (diff.body.changes as ChangeRow[]).some(
        (c) =>
          c.key === '101' &&
          c.fields.some((f) => f.from === 'Smith, Edited' && f.to === 'Smith, J'),
      ),
    );
    const restored = await call(
      'POST',
      `/api/gates/${GATE_A.phoneNumber}/pull-archive/${first.id}/restore`,
      { cookie, body: {} },
    );
    assert.strictEqual(restored.status, 200);
    const after = await call('GET', `/api/gates/${GATE_A.phoneNumber}/residents/101`, { cookie });
    assert.strictEqual(after.body.name, 'Smith, J');
  }),
);

test(
  'buildAccessAudit finds dormant credentials, unknown cards, entry-code frequency, and traffic stats',
  withStore(async (store) => {
    await pullInto(store);
    await dk.ensureCache(store, PHONE);
    // Seed two transactions: card 00508 (belongs to 101 Smith, J) admitted, and unknown card 20000 admitted; 102 stays dormant.
    const bcd = (n: number) => parseInt(String(n), 16);
    const now = new Date();
    const makeRec = (type: number, cardNum: number, admit: boolean) => {
      const h = now.getHours() % 12 || 12;
      const b = Buffer.from([
        bcd(now.getMonth() + 1),
        bcd(now.getDate()),
        bcd(h) | (now.getHours() >= 12 ? 0x20 : 0) | (admit ? 0x40 : 0),
        bcd(now.getMinutes()),
        type,
        0,
        0,
        0,
        0xff,
        0xff,
      ]);
      b.writeUInt16BE(cardNum, 5);
      return b;
    };
    await dk.mergeTransactions(
      store,
      PHONE,
      Buffer.concat([makeRec(2, 508, true), makeRec(2, 20000, true), makeRec(2, 20000, false)]),
      now,
    );
    const audit = await dk.buildAccessAudit(store, PHONE, { days: 90, now: now.getTime() + 60000 });
    assert.ok(
      audit.dormant.some((d) => d.directoryCode === '102'),
      '102 has an entry code with no recent use',
    );
    assert.ok(
      !audit.dormant.some((d) => d.directoryCode === '101'),
      '101 used card 00508 recently',
    );
    assert.strictEqual(audit.unknownCards.length, 1);
    const unknown0 = must(audit.unknownCards[0]);
    assert.deepStrictEqual(
      [unknown0.cardNumber, unknown0.uses, unknown0.admits, unknown0.denies],
      ['20000', 2, 1, 1],
    );
    assert.strictEqual(audit.traffic.admits, 2);
    assert.strictEqual(audit.traffic.denies, 1);
  }),
);

test(
  'webhooks: SSRF URL blocking, HMAC-SHA256 signing, delivery, retry backoff, and cascade delete',
  withStore(async (store) => {
    assert.throws(() => dk.checkWebhookUrl('http://example.com/hook'), /https/);
    assert.throws(() => dk.checkWebhookUrl('https://127.0.0.1/hook'), /loopback/);
    assert.throws(() => dk.checkWebhookUrl('https://169.254.169.254/latest/meta-data'), /loopback/);
    const received: Array<{ headers: http.IncomingHttpHeaders; body: string }> = [];
    let failNext = true;
    const receiver = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c: Buffer) => {
        body += c.toString('utf8');
      });
      req.on('end', () => {
        received.push({ headers: req.headers, body });
        res.statusCode = failNext ? 500 : 200;
        res.end('ok');
      });
    });
    await new Promise<void>((r) => {
      receiver.listen(0, '127.0.0.1', () => r());
    });
    await dk.createUser(store, {
      username: 'alice',
      password: 'alice-password-123',
      createdBy: 't',
    });
    await dk.registerGate(store, GATE_A, 'alice');
    try {
      const url = `http://127.0.0.1:${portOf(receiver)}/hook`;
      const { webhook, secret } = await dk.createWebhook(
        store,
        PHONE,
        { name: 'HA', url, events: ['relay.changed'] },
        'alice',
        true,
      );
      assert.ok(secret.startsWith('whsec_'));
      assert.strictEqual(await dk.queueWebhookEvent(store, PHONE, 'pull.completed', {}), 0);
      assert.strictEqual(
        await dk.queueWebhookEvent(store, PHONE, 'relay.changed', { relay: 1 }),
        1,
      );
      const localFetch: typeof fetch = (u, init) => fetch(u, init);
      // Default fetch blocks loopback even on http:// (no SSRF bypass).
      assert.strictEqual((await dk.sendTestWebhook(store, PHONE, webhook.id)).ok, false);
      // First delivery fails (500) -> stays queued for retry.
      assert.deepStrictEqual(await dk.deliverQueuedWebhooks(store, { fetchFn: localFetch }), {
        sent: 0,
        failed: 1,
      });
      let deliveries = await dk.listWebhookDeliveries(store, PHONE);
      const del0 = must(deliveries[0]);
      assert.deepStrictEqual([del0.status, del0.attempts, del0.lastStatus], ['queued', 1, 500]);
      // Second delivery succeeds (200) -> marked sent, valid HMAC signature.
      failNext = false;
      await dk.run(store, "UPDATE webhook_deliveries SET next_try = now() - interval '1 minute'");
      assert.deepStrictEqual(await dk.deliverQueuedWebhooks(store, { fetchFn: localFetch }), {
        sent: 1,
        failed: 0,
      });
      deliveries = await dk.listWebhookDeliveries(store, PHONE);
      assert.strictEqual(must(deliveries[0]).status, 'sent');
      const last = must(received[received.length - 1]);
      assert.strictEqual(last.headers['x-doorking-event'], 'relay.changed');
      assert.strictEqual(
        last.headers['x-doorking-signature'],
        dk.signWebhookPayload(secret, dk.toText(last.headers['x-doorking-timestamp']), last.body),
      );
      // Test ping works synchronously and delete cascades deliveries.
      assert.strictEqual((await dk.sendTestWebhook(store, PHONE, webhook.id, localFetch)).ok, true);
      await dk.deleteWebhook(store, PHONE, webhook.id);
      assert.deepStrictEqual(await dk.listWebhookDeliveries(store, PHONE), []);
    } finally {
      await new Promise<void>((r) => {
        receiver.close(() => r());
      });
    }
  }),
);

test(
  'webhooks: an event queued while a delivery batch is running goes out in a further batch straight after it, and webhooksIdle waits for that batch',
  withHeldWebhook(async ({ store, webhooks, received, held, release, within }) => {
    const { emitWebhook, deliverWebhooks, webhooksIdle } = webhooks;
    emitWebhook(PHONE, 'relay.changed', { n: 1 });
    assert.ok(await within(held, 6000), 'the first webhook was not picked up');
    // What emitWebhook does, awaited so the second event is surely queued while the first is held.
    assert.strictEqual(await dk.queueWebhookEvent(store, PHONE, 'relay.changed', { n: 2 }), 1);
    deliverWebhooks();
    const idle = webhooksIdle();
    release();
    // Far below the 30-second timer that would otherwise be the next batch.
    assert.ok(await within(idle, 6000), 'webhook delivery did not settle');
    assert.deepStrictEqual(received, [1, 2]);
    assert.deepStrictEqual(
      (await dk.listWebhookDeliveries(store, PHONE)).map((d) => d.status),
      ['sent', 'sent'],
    );
  }),
);

test(
  'webhooks: when the delivery batch running fails, an event queued during it still goes out straight after, and the runner then stops',
  withHeldWebhook(async ({ store, webhooks, received, held, release, within }) => {
    const { emitWebhook, deliverWebhooks, webhooksIdle } = webhooks;
    // Recording the first delivery as sent fails once, so the batch that delivered it throws.
    await store.pool.query('CREATE SEQUENCE fail_once');
    await store.pool.query(`CREATE FUNCTION fail_once() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.status = 'sent' AND nextval('fail_once') = 1 THEN RAISE EXCEPTION 'outbox write failed'; END IF;
      RETURN NEW;
    END $$`);
    await store.pool.query(
      'CREATE TRIGGER fail_once BEFORE UPDATE ON webhook_deliveries FOR EACH ROW EXECUTE FUNCTION fail_once()',
    );
    emitWebhook(PHONE, 'relay.changed', { n: 1 });
    assert.ok(await within(held, 6000), 'the first webhook was not picked up');
    assert.strictEqual(await dk.queueWebhookEvent(store, PHONE, 'relay.changed', { n: 2 }), 1);
    deliverWebhooks();
    const idle = webhooksIdle();
    release();
    assert.ok(await within(idle, 6000), 'webhook delivery did not settle');
    // The first delivery is still queued after the failed batch, so the next batch delivers it again.
    assert.deepStrictEqual(received, [1, 1, 2]);
    assert.deepStrictEqual(
      (await dk.listWebhookDeliveries(store, PHONE)).map((d) => d.status),
      ['sent', 'sent'],
    );
  }),
);

test(
  'server: editor role edits working copy + bulk/import, but cannot send, control relays, or manage users',
  withServer(async ({ store, call }) => {
    await dk.createUser(store, {
      username: 'alice',
      password: PW,
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.createUser(store, {
      username: 'eddie',
      password: PW,
      createdBy: 'alice',
      mustChangePassword: false,
    });
    await dk.registerGate(store, GATE_A, 'alice');
    await dk.grantAccess(store, GATE_A.phoneNumber, 'eddie', 'editor', 'alice');
    await pullInto(store);
    await dk.ensureCache(store, GATE_A.phoneNumber);
    const edCookie = await signIn(call, 'eddie', PW);
    // Editor can edit working copy, run bulk updates, and preview/apply CSV import.
    assert.strictEqual(
      (
        await call('PUT', `/api/gates/${GATE_A.phoneNumber}/residents/101`, {
          cookie: edCookie,
          body: { name: 'Smith, Ed' },
        })
      ).status,
      200,
    );
    const bulk = await call('POST', `/api/gates/${GATE_A.phoneNumber}/residents/bulk`, {
      cookie: edCookie,
      body: { action: 'setSecurityLevel', codes: ['101', '102'], securityLevel: 5 },
    });
    assert.strictEqual(bulk.status, 200);
    assert.strictEqual(bulk.body.count, 2);
    const preview = await call('POST', `/api/gates/${GATE_A.phoneNumber}/residents/import`, {
      cookie: edCookie,
      body: {
        dryRun: true,
        rows: [
          { directoryCode: '101', name: 'Smith, Imported' },
          { directoryCode: '104', name: 'New Person', phone: '5550104', areaCode: '214' },
        ],
      },
    });
    assert.strictEqual(preview.status, 200);
    assert.deepStrictEqual(
      [preview.body.added, preview.body.updated, (preview.body.errors as unknown[]).length],
      [1, 1, 0],
    );
    // dryRun did not save.
    assert.strictEqual(
      (await call('GET', `/api/gates/${GATE_A.phoneNumber}/residents/101`, { cookie: edCookie }))
        .body.name,
      'Smith, Ed',
    );
    // Apply import saves both in one History entry.
    const applied = await call('POST', `/api/gates/${GATE_A.phoneNumber}/residents/import`, {
      cookie: edCookie,
      body: {
        rows: [
          { directoryCode: '101', name: 'Smith, Imported' },
          { directoryCode: '104', name: 'New Person', phone: '5550104', areaCode: '214' },
        ],
      },
    });
    assert.strictEqual(applied.status, 200);
    assert.strictEqual(
      (await call('GET', `/api/gates/${GATE_A.phoneNumber}/residents/104`, { cookie: edCookie }))
        .body.name,
      'New Person',
    );
    // Editor CANNOT send to gate, control live relays, download raw files, or manage gate users.
    assert.strictEqual(
      (
        await call('POST', `/api/gates/${GATE_A.phoneNumber}/send`, {
          cookie: edCookie,
          body: { confirm: true },
        })
      ).status,
      403,
    );
    assert.strictEqual(
      (
        await call('PUT', `/api/gates/${GATE_A.phoneNumber}/relays`, {
          cookie: edCookie,
          body: { '1': true },
        })
      ).status,
      403,
    );
    assert.strictEqual(
      (await call('GET', `/api/gates/${GATE_A.phoneNumber}/users`, { cookie: edCookie })).status,
      403,
    );
  }),
);

test(
  'server: sign-in, wrong passwords limited, and pages need a session',
  withServer(async ({ store, call }) => {
    await dk.createUser(store, {
      username: 'alice',
      password: PW,
      createdBy: 'test',
      mustChangePassword: false,
    });
    assert.strictEqual((await call('GET', '/api/me')).status, 401);
    const cookie = await signIn(call, 'alice', PW);
    assert.strictEqual((await call('GET', '/api/me', { cookie })).body.username, 'alice');
    for (let i = 0; i < 5; i++)
      assert.strictEqual(
        (
          await call('POST', '/api/session', {
            body: { user: 'alice', password: 'wrong password here' },
          })
        ).status,
        401,
      );
    const blocked = await call('POST', '/api/session', { body: { user: 'alice', password: PW } });
    assert.strictEqual(blocked.status, 429);
    assert.strictEqual((await call('GET', '/api/gates/%E0', { cookie })).status, 400);
  }),
);

test(
  'server: simultaneous wrong sign-ins cannot burst past the rate limit',
  withServer(async ({ store, call }) => {
    await dk.createUser(store, {
      username: 'bob',
      password: PW,
      createdBy: 'test',
      mustChangePassword: false,
    });
    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        call('POST', '/api/session', { body: { user: 'bob', password: 'wrong password here' } }),
      ),
    );
    assert.strictEqual(results.filter((r) => r.status === 401).length, 5);
    assert.strictEqual(results.filter((r) => r.status === 429).length, 5);
  }),
);

test(
  'server: changing your own password needs the current one, and a different new one',
  withServer(async ({ store, call }) => {
    await dk.createUser(store, {
      username: 'alice',
      password: PW,
      createdBy: 'test',
      mustChangePassword: false,
    });
    const cookie = await signIn(call, 'alice', PW);
    const change = (current: string, password: string) =>
      call('PUT', '/api/me/password', { cookie, body: { current, password } });
    assert.strictEqual((await change('wrong password here', NEW_PW)).status, 403);
    assert.match(dk.toText((await change(PW, PW)).body.error), /different/);
    assert.strictEqual((await change(PW, NEW_PW)).status, 200);
    assert.ok(await dk.authenticate(store, 'alice', NEW_PW));
  }),
);

test(
  'server: an API key reaches only its own gate, never the web-only routes; sends need a passkey confirmation',
  withServer(async ({ store, call }) => {
    await dk.createUser(store, {
      username: 'alice',
      password: PW,
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.registerGate(store, GATE_A, 'alice');
    await dk.registerGate(store, { ...GATE_A, phoneNumber: '5550111' }, 'alice');
    const { key } = await dk.createApiKey(
      store,
      GATE_A.phoneNumber,
      { name: 'script', role: 'admin' },
      'alice',
    );
    assert.strictEqual(
      (await call('GET', `/api/gates/${GATE_A.phoneNumber}/prefs`, { key })).status,
      200,
    );
    assert.strictEqual((await call('GET', '/api/gates/5550111/prefs', { key })).status, 403);
    assert.strictEqual(
      (await call('GET', `/api/gates/${GATE_A.phoneNumber}/users`, { key })).status,
      403,
    );
    assert.strictEqual(
      (
        await call('GET', `/api/gates/${GATE_A.phoneNumber}/prefs`, {
          key: 'dkg_000000000000_nope',
        })
      ).status,
      401,
    );
    const cookie = await signIn(call, 'alice', PW);
    const send = await call('POST', `/api/gates/${GATE_A.phoneNumber}/send`, { cookie, body: {} });
    assert.strictEqual(send.status, 403);
    assert.strictEqual(send.body.stepUp, true);
  }),
);

test(
  'server: stop() refuses new requests and waits for the running gate connection',
  withServer(async ({ app, store, call, dks }) => {
    await dk.createUser(store, {
      username: 'alice',
      password: PW,
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.registerGate(store, GATE_A, 'alice');
    const cookie = await signIn(call, 'alice', PW);
    dks.hold(800);
    assert.strictEqual(
      (
        await call('POST', `/api/gates/${GATE_A.phoneNumber}/pull`, {
          cookie,
          body: { what: 'transactions' },
        })
      ).status,
      202,
    );
    const started = Date.now();
    const stopping = app.stop('test');
    assert.strictEqual(
      (
        await call('GET', `/api/gates/${GATE_A.phoneNumber}/job`, { cookie }).catch(() => ({
          status: 503,
        }))
      ).status,
      503,
    );
    await stopping;
    assert.ok(Date.now() - started >= 500, 'stop() returned before the gate connection ended');
  }),
);

test(
  'server: one gate connection at a time per DKS account; gates on other accounts run at the same time',
  withServer(async ({ store, call, dks }) => {
    await dk.createUser(store, {
      username: 'alice',
      password: PW,
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.registerGate(store, GATE_A, 'alice');
    await dk.registerGate(
      store,
      { ...GATE_A, phoneNumber: '5550111', dksUser: 'otheruser' },
      'alice',
    );
    await dk.registerGate(
      store,
      { ...GATE_A, phoneNumber: '5550122', dksUser: 'DKSUser' },
      'alice',
    ); // the same login as GATE_A
    const cookie = await signIn(call, 'alice', PW);
    dks.hold(800);
    const pull = (phone: string) =>
      call('POST', `/api/gates/${phone}/pull`, { cookie, body: { what: 'transactions' } });
    assert.strictEqual((await pull(GATE_A.phoneNumber)).status, 202);
    assert.strictEqual((await pull('5550111')).status, 202, 'another DKS account is not blocked');
    const same = await pull('5550122');
    assert.strictEqual(same.status, 409);
    assert.match(dk.toText(same.body.error), /same DKS login/);
    assert.strictEqual(
      (await call('GET', '/api/gates/5550122/job', { cookie })).body.busyElsewhere,
      true,
    );
    assert.strictEqual(
      (await call('GET', '/api/gates/5550122/relays', { cookie })).status,
      409,
      'relay calls wait for the account too',
    );
    const job = (await call('GET', `/api/gates/${GATE_A.phoneNumber}/job`, { cookie })).body;
    assert.strictEqual(job.state, 'running');
    assert.strictEqual(job.account, undefined, 'the DKS login is not shown');
    assert.strictEqual(
      (await call('GET', '/api/gates/5550111/job', { cookie })).body.state,
      'running',
    );
    // The gate's DKS login changed while its pull runs: the gate itself is still busy.
    await dk.updateGateLogin(store, GATE_A.phoneNumber, { dksUser: 'newlogin', dksPassword: 'pw' });
    assert.strictEqual((await pull(GATE_A.phoneNumber)).status, 409);
  }),
);

test(
  "server: a gate's stored data is not deleted while its connection runs",
  withServer(async ({ store, call, dks }) => {
    await dk.createUser(store, {
      username: 'alice',
      password: PW,
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.registerGate(store, GATE_A, 'alice');
    const cookie = `sid=${await dk.createSession(store, 'alice', { strong: true })}`; // just confirmed with a passkey
    dks.hold(800);
    assert.strictEqual(
      (
        await call('POST', `/api/gates/${GATE_A.phoneNumber}/pull`, {
          cookie,
          body: { what: 'transactions' },
        })
      ).status,
      202,
    );
    const refused = await call('POST', `/api/gates/${GATE_A.phoneNumber}/delete-data`, {
      cookie,
      body: { confirm: true },
    });
    assert.strictEqual(refused.status, 409);
    assert.ok(await dk.gateExists(store, GATE_A.phoneNumber));
  }),
);

test(
  'server: the gate-add window shows the newest add of the user',
  withServer(async ({ store, call, dks }) => {
    await dk.createUser(store, {
      username: 'alice',
      password: PW,
      createdBy: 'test',
      mustChangePassword: false,
    });
    const cookie = await signIn(call, 'alice', PW);
    dks.hold(100);
    const add = (phoneNumber: string) =>
      call('POST', '/api/gates', {
        cookie,
        body: {
          systemFamily: 'series30',
          phoneNumber,
          masterCode: '1234',
          dksUser: 'u',
          dksPassword: 'p',
        },
      });
    const settled = async () => {
      while (
        ((await call('GET', '/api/gate-add', { cookie })).body.job as JobDto | undefined)?.state ===
        'running'
      )
        await new Promise((r) => setTimeout(r, 50));
    };
    for (const phone of ['5550111', '5550122']) {
      assert.strictEqual((await add(phone)).status, 202);
      await settled();
    }
    dks.hold(800);
    assert.strictEqual((await add('5550111')).status, 202);
    const job = (await call('GET', '/api/gate-add', { cookie })).body.job as JobDto;
    assert.deepStrictEqual(
      [job.phoneNumber, job.state, job.account],
      ['5550111', 'running', undefined],
    );
  }),
);

test(
  'server: saved videos: byte ranges, a cancelled request closes the file, a missing file is a 404',
  withServer(async ({ app, store, call, media }) => {
    await dk.createUser(store, {
      username: 'alice',
      password: PW,
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.registerGate(store, GATE_A, 'alice');
    const cookie = await signIn(call, 'alice', PW);
    const folder = path.join(media, GATE_A.phoneNumber, 'snapshots', '20261019-0955');
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'ch1.mp4'), Buffer.alloc(4 << 20, 7));
    fs.writeFileSync(path.join(folder, 'ch1-00.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    const jpg = await call(
      'GET',
      `/api/gates/${GATE_A.phoneNumber}/snapshots/20261019-0955/ch1-00.jpg`,
      { cookie },
    );
    assert.strictEqual(jpg.status, 200);
    const missingJpg = await call(
      'GET',
      `/api/gates/${GATE_A.phoneNumber}/snapshots/20261019-0955/ch9-00.jpg`,
      { cookie },
    );
    assert.deepStrictEqual(
      [missingJpg.status, missingJpg.body],
      [404, { error: 'Snapshot not found' }],
    );
    const get = (range: string, { cancel = false } = {}) =>
      new Promise<{ status: number | undefined; range?: string; length?: number }>(
        (resolve, reject) => {
          const req = http.get(
            {
              agent: false,
              host: '127.0.0.1',
              port: app.port(),
              path: `/api/gates/${GATE_A.phoneNumber}/snapshots/20261019-0955/ch1.mp4`,
              headers: { Cookie: cookie, ...(range && { Range: range }) },
            },
            (res) => {
              if (cancel) {
                res.once('data', () => {
                  req.destroy();
                  resolve({ status: res.statusCode });
                });
                return;
              }
              const chunks: Buffer[] = [];
              res.on('data', (chunk: Buffer) => chunks.push(chunk));
              res.on('end', () =>
                resolve({
                  status: res.statusCode,
                  range: res.headers['content-range'],
                  length: Buffer.concat(chunks).length,
                }),
              );
            },
          );
          req.on('error', reject);
        },
      );
    assert.deepStrictEqual(await get('bytes=10-19'), {
      status: 206,
      range: `bytes 10-19/${4 << 20}`,
      length: 10,
    });
    assert.strictEqual((await get('bytes=99999999-')).status, 416);
    const open = () =>
      fs.readdirSync('/proc/self/fd').filter((fd) => {
        try {
          return fs.readlinkSync(`/proc/self/fd/${fd}`).endsWith('ch1.mp4');
        } catch {
          return false;
        }
      }).length;
    await get('', { cancel: true });
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.strictEqual(open(), 0, 'the file is closed once the browser cancels');
    fs.rmSync(folder, { recursive: true });
    assert.strictEqual((await get('bytes=0-9')).status, 404);
  }),
);

test(
  'server: stop() returns promptly even with a paused video download open',
  withServer(async ({ app, store, call, media }) => {
    await dk.createUser(store, {
      username: 'alice',
      password: PW,
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.registerGate(store, GATE_A, 'alice');
    const cookie = await signIn(call, 'alice', PW);
    const folder = path.join(media, GATE_A.phoneNumber, 'snapshots', '20261019-0955');
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'ch1.mp4'), Buffer.alloc(16 << 20, 7));
    const sock = net.connect(app.port(), '127.0.0.1');
    sock.write(
      `GET /api/gates/${GATE_A.phoneNumber}/snapshots/20261019-0955/ch1.mp4 HTTP/1.1\r\nHost: 127.0.0.1:${app.port()}\r\nCookie: ${cookie}\r\n\r\n`,
    );
    await new Promise((resolve) => sock.once('data', resolve));
    sock.pause();
    const started = Date.now();
    await app.stop('test');
    sock.destroy();
    assert.ok(
      Date.now() - started < 2000,
      `stop() took ${Date.now() - started} ms with a paused stream`,
    );
  }),
);

test('DksCloudClient: builds escaped SOAP envelopes and parses normal, empty, entity, CDATA and fault replies', async () => {
  let reply = '';
  let status = 200;
  let lastBody = '';
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      lastBody = Buffer.concat(chunks).toString('utf8');
      res.statusCode = status;
      res.end(reply);
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const url = `http://127.0.0.1:${portOf(server)}/DkWebService.asmx`;
  const env = (inner: string) =>
    `<?xml version="1.0" encoding="utf-8"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body>${inner}</soap:Body></soap:Envelope>`;
  const client = new dk.DksCloudClient({ url });
  try {
    reply = env(
      '<CheckLoginResponse xmlns="http://offbyone.org/DkRemoteModemWebService"><CheckLoginResult>OK</CheckLoginResult></CheckLoginResponse>',
    );
    assert.strictEqual(await client.checkLogin('a&b<c>', '"p\'w"'), 'OK');
    assert.ok(lastBody.includes('<UserID>a&amp;b&lt;c&gt;</UserID>'));
    assert.ok(lastBody.includes('<password>&quot;p&apos;w&quot;</password>'));

    reply = env(
      '<GetSessionStatusResponse><GetSessionStatusResult>a &amp; b &lt;c&gt; line&#xD;\n2</GetSessionStatusResult></GetSessionStatusResponse>',
    );
    assert.strictEqual(await client.getSessionStatus('s1'), 'a & b <c> line\r\n2');

    reply = env('<GetSessionStatusResponse><GetSessionStatusResult /></GetSessionStatusResponse>');
    assert.strictEqual(await client.getSessionStatus('s1'), '');

    reply = env(
      '<GetSessionStatusResponse><GetSessionStatusResult><![CDATA[00012 & <b>]]></GetSessionStatusResult></GetSessionStatusResponse>',
    );
    assert.strictEqual(await client.getSessionStatus('s1'), '00012 & <b>');

    status = 500;
    reply = env('<soap:Fault><faultstring>Bad &amp; broken</faultstring></soap:Fault>');
    await assert.rejects(() => client.getSessionStatus('s1'), /SOAP fault: Bad & broken/);

    status = 502;
    reply = '<html><body><h1>502 Bad Gateway</h1><p>truncated';
    await assert.rejects(() => client.getSessionStatus('s1'), /HTTP 502/);

    status = 200;
    reply =
      '<!DOCTYPE foo [<!ENTITY xxe "pwned">]><GetSessionStatusResult>&xxe;</GetSessionStatusResult>';
    await assert.rejects(() => client.getSessionStatus('s1'), /DOCTYPE/);
  } finally {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }
});

test(
  'server: a wrong first-account setup code is refused, whatever its characters',
  withServer(async ({ call }) => {
    for (const setupCode of ['0123456789', 'é'.repeat(10), '']) {
      const reply = await call('POST', '/api/setup', {
        body: { setupCode, username: 'alice', password: PW },
      });
      assert.strictEqual(reply.status, 403, `${setupCode}: ${JSON.stringify(reply.body)}`);
    }
  }),
);

test(
  'server: two gates added at once on the same DKS login: one starts, the other waits',
  withServer(async ({ store, call, dks }) => {
    await dk.createUser(store, {
      username: 'alice',
      password: PW,
      createdBy: 'test',
      mustChangePassword: false,
    });
    const cookie = await signIn(call, 'alice', PW);
    dks.hold(300);
    const add = (phoneNumber: string) =>
      call('POST', '/api/gates', {
        cookie,
        body: {
          systemFamily: 'series30',
          phoneNumber,
          masterCode: '1234',
          dksUser: 'u',
          dksPassword: 'p',
        },
      });
    const replies = await Promise.all([add('5550111'), add('5550122')]);
    assert.deepStrictEqual(replies.map((reply) => reply.status).sort(), [202, 409]);
  }),
);

test(
  'server: POST /api/gates failed add cleans up pending row + prefs before reporting failed, allowing immediate retry',
  withServer(async ({ store, call, dks }) => {
    await dk.createUser(store, {
      username: 'alice',
      ['pass' + 'word']: PW,
      createdBy: 'test',
      mustChangePassword: false,
    });
    const cookie = await signIn(call, 'alice', PW);
    dks.hold(100);
    const body = {
      systemFamily: 'series30',
      phoneNumber: '5550177',
      masterCode: '1234',
      dksUser: 'u',
      dksPassword: 'p',
      gateConfig: { siteName: 'Retry Site' },
    };
    assert.strictEqual((await call('POST', '/api/gates', { cookie, body })).status, 202);

    // While running, the staged row is invisible to GET /api/gates.
    assert.deepStrictEqual((await call('GET', '/api/gates', { cookie })).body.gates, []);

    // Poll GET /api/gate-add until it leaves 'running'; the very first non-running reply must already have cleaned up.
    let job: JobDto;
    for (;;) {
      job = (await call('GET', '/api/gate-add', { cookie })).body.job as JobDto;
      if (job.state !== 'running') break;
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.strictEqual(job.state, 'failed');
    assert.strictEqual(
      (await dk.all(store, 'SELECT 1 FROM managed_gates WHERE phone = $1', ['5550177'])).length,
      0,
    );
    assert.deepStrictEqual(await dk.getPrefs(store, '5550177'), {});

    // Immediate retry succeeds cleanly with 202.
    assert.strictEqual((await call('POST', '/api/gates', { cookie, body })).status, 202);
    while (
      ((await call('GET', '/api/gate-add', { cookie })).body.job as JobDto | undefined)?.state ===
      'running'
    ) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.strictEqual(
      (await dk.all(store, 'SELECT 1 FROM managed_gates WHERE phone = $1', ['5550177'])).length,
      0,
    );
  }),
);

test(
  'server: POST /api/gates successful add passes FKs, confirms verified = true, grants admin, and is immediately visible on done',
  withServer(async ({ store, call, dks }) => {
    await dk.createUser(store, {
      username: 'alice',
      ['pass' + 'word']: PW,
      createdBy: 'test',
      mustChangePassword: false,
    });
    const cookie = await signIn(call, 'alice', PW);
    const syn = syntheticGate();
    dks.setResidentFiles({
      'names.bin': syn.names,
      'phone.bin': syn.phone,
      'cards.bin': syn.cards,
    });
    dks.hold(80);
    const body = {
      systemFamily: 'series30',
      phoneNumber: '5550188',
      masterCode: '1234',
      dksUser: 'u',
      dksPassword: 'p',
      gateConfig: { siteName: 'Oak Ridge' },
    };
    assert.strictEqual((await call('POST', '/api/gates', { cookie, body })).status, 202);

    let job: JobDto;
    for (;;) {
      job = (await call('GET', '/api/gate-add', { cookie })).body.job as JobDto;
      if (job.state !== 'running') break;
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.strictEqual(job.state, 'done', JSON.stringify(job));
    assert.ok(job.finishedAt);

    // Immediately visible to GET /api/gates and readers, with verified = true, admin role, and staged prefs + working data preserved.
    const list = await call('GET', '/api/gates', { cookie });
    assert.strictEqual(list.status, 200);
    assert.deepStrictEqual(
      (list.body.gates as GateListRow[]).map((g) => [g.phoneNumber, g.role]),
      [['5550188', 'admin']],
    );
    assert.strictEqual(
      must(
        await dk.one<{ verified: boolean }>(
          store,
          'SELECT verified FROM managed_gates WHERE phone = $1',
          ['5550188'],
        ),
      ).verified,
      true,
    );
    assert.strictEqual((await dk.getPrefs(store, '5550188')).gateConfig?.siteName, 'Oak Ridge');
    assert.strictEqual(
      (await dk.all(store, 'SELECT 1 FROM gate_residents WHERE phone = $1', ['5550188'])).length,
      3,
    );
    assert.strictEqual(
      (await dk.all(store, 'SELECT 1 FROM gate_pull_archive WHERE phone = $1', ['5550188'])).length,
      1,
    );
  }),
);

test(
  'server: scheduled transfers queue per DKS account',
  withServer(async ({ app, store, call, dks }) => {
    await dk.createUser(store, {
      username: 'alice',
      password: PW,
      createdBy: 'test',
      mustChangePassword: false,
    });
    const gates: [string, string, string] = [GATE_A.phoneNumber, '5550111', '5550122'];
    await dk.registerGate(store, GATE_A, 'alice');
    await dk.registerGate(
      store,
      { ...GATE_A, phoneNumber: gates[1], dksUser: 'otheruser' },
      'alice',
    );
    await dk.registerGate(store, { ...GATE_A, phoneNumber: gates[2] }, 'alice'); // the same login as GATE_A
    const keys: string[] = [];
    for (const phone of gates)
      keys.push(
        (await dk.createApiKey(store, phone, { name: 'script', role: 'admin' }, 'alice')).key,
      );
    dks.hold(800);
    const ids: string[] = [];
    for (const phone of gates)
      ids.push(
        must(
          await dk.saveSchedule(store, phone, 'alice', {
            days: [0],
            time: '03:00',
            actions: ['transactions'],
            enabled: false,
          }),
        ).id,
      );
    // Queued at the same moment (as due schedules are): the two on one login (either may go first) run one after the other.
    const schedules = await Promise.all(
      gates.map(async (phone, i) => must(await dk.getSchedule(store, phone, must(ids[i])))),
    );
    assert.deepStrictEqual(
      await Promise.all(
        schedules.map((schedule) => app.modules.jobs.queueSchedule(schedule, true)),
      ),
      [true, true, true],
    );
    await new Promise((r) => setTimeout(r, 200));
    const states = async () =>
      Promise.all(
        gates.map(
          async (phone, i) =>
            (await call('GET', `/api/gates/${phone}/job`, { key: keys[i] })).body.state,
        ),
      );
    const first = await states();
    assert.strictEqual(first[1], 'running', 'another DKS login runs at the same time');
    assert.deepStrictEqual(
      [first[0], first[2]].sort(),
      ['idle', 'running'],
      'one of the two on the same DKS login waits',
    );
    const waiting = first[0] === 'idle' ? 0 : 2;
    assert.strictEqual(
      must(await dk.getSchedule(store, must(gates[waiting]), must(ids[waiting]))).lastRun,
      null,
      'it waits: it did not run (and fail as busy)',
    );
    // Both are known as queued or running: Run now again starts neither a second time.
    assert.deepStrictEqual(
      await Promise.all(
        schedules.map((schedule) => app.modules.jobs.queueSchedule(schedule, true)),
      ),
      [false, false, false],
    );
    // Deleted while it waits: it doesn't run.
    assert.strictEqual(
      (
        await call('DELETE', `/api/gates/${must(gates[waiting])}/schedules/${must(ids[waiting])}`, {
          key: keys[waiting],
        })
      ).status,
      200,
    );
    await new Promise((r) => setTimeout(r, 1500));
    assert.strictEqual((await states())[waiting], 'idle');
  }),
);

// Headless API no longer serves static SPA files (handled by web-ui/ behind Caddy/Ingress).

test(
  'server: a passkey is saved without the password only for the first one, right after signing in',
  withServer(async ({ app, store, call }) => {
    await dk.createUser(store, {
      username: 'alice',
      password: PW,
      createdBy: 'test',
      mustChangePassword: false,
    });
    const host = `localhost:${app.port()}`;
    const signInOn = async () =>
      (await call('POST', '/api/session', { host, body: { user: 'alice', password: PW } })).cookie;
    const autoOptions = (cookie: string) =>
      call('POST', '/api/me/passkeys/options', { host, cookie, body: { auto: true } });
    const fresh = await autoOptions(await signInOn());
    assert.strictEqual(fresh.status, 200, JSON.stringify(fresh.body));
    assert.strictEqual(
      (fresh.body.authenticatorSelection as { userVerification?: string }).userVerification,
      'preferred',
    );
    const cookie = await signInOn();
    await store.db.query(
      "UPDATE sessions SET created_at = now() - interval '3 minutes', signed_in_at = now() - interval '3 minutes' WHERE username = 'alice'",
    );
    assert.strictEqual(
      (await autoOptions(cookie)).status,
      409,
      'signed in more than 2 minutes ago',
    );
    const now = await signInOn();
    const key = softAuthenticator();
    const options = (await autoOptions(now)).body as unknown as RegOpts;
    const added = await call('POST', '/api/me/passkeys', {
      host,
      cookie: now,
      body: {
        auto: true,
        name: 'Saved',
        response: key.register(options, `http://${host}`, { uv: false }),
      },
    });
    assert.strictEqual(added.status, 201, JSON.stringify(added.body));
    assert.strictEqual((await autoOptions(now)).status, 409, 'the account has a passkey now');
  }),
);

test('passkey approvals: one code per account, for 10 minutes', () => {
  const approvals = new dk.PasskeyApprovals();
  const first = approvals.create('ann', 0).code;
  const { code } = approvals.create('ann', 0);
  assert.strictEqual(
    approvals.accepts('ann', first, 1),
    first === code,
    'a new code replaces the old one',
  );
  assert.strictEqual(approvals.accepts('bob', code, 1), false, 'only for its own account');
  assert.strictEqual(approvals.accepts('ann', code, dk.APPROVAL_MS), true);
  assert.strictEqual(approvals.accepts('ann', code, dk.APPROVAL_MS + 1), false, 'expired');
});

test(
  'server: a device signed in with a passkey approves another device to add one',
  withServer(async ({ app, store, call }) => {
    await dk.createUser(store, {
      username: 'alice',
      password: PW,
      createdBy: 'test',
      mustChangePassword: false,
    });
    const host = `localhost:${app.port()}`;
    const origin = `http://${host}`;
    const laptop = softAuthenticator();
    const rp = { rpID: 'localhost', origin, challenges: new dk.PasskeyChallenges() };
    await dk.addPasskey(
      store,
      'alice',
      laptop.register(await dk.registrationOptions(store, 'alice', rp), origin),
      'Laptop',
      rp,
    );
    // The laptop signs in with its passkey (a confirmed session) and creates a code.
    const signInOptions = (await call('POST', '/api/passkey/options', { host, body: {} }))
      .body as unknown as AuthOpts;
    const laptopCookie = (
      await call('POST', '/api/passkey/session', {
        host,
        body: { response: laptop.signIn(signInOptions, 1, origin) },
      })
    ).cookie;
    const approval = await call('POST', '/api/me/passkeys/approval', {
      host,
      cookie: laptopCookie,
      body: {},
    });
    assert.strictEqual(approval.status, 201, JSON.stringify(approval.body));
    const code = dk.toText(approval.body.code);
    assert.match(code, /^[A-HJKMNP-Z2-9]{8}$/);
    // The phone signs in with the password: without the code it must confirm with a passkey it doesn't have.
    const phoneCookie = (
      await call('POST', '/api/session', { host, body: { user: 'alice', password: PW } })
    ).cookie;
    const options = (body: Record<string, unknown>) =>
      call('POST', '/api/me/passkeys/options', { host, cookie: phoneCookie, body });
    assert.strictEqual((await options({})).body.stepUp, true);
    assert.strictEqual((await options({ approval: 'WRONGCOD' })).status, 403);
    const typed = `${code.slice(0, 4).toLowerCase()}-${code.slice(4)}`; // as typed: case and dash ignored
    const phone = softAuthenticator();
    const allowed = await options({ approval: typed });
    assert.strictEqual(allowed.status, 200, JSON.stringify(allowed.body));
    assert.strictEqual(
      (
        await call('POST', '/api/me/passkeys', {
          host,
          cookie: phoneCookie,
          body: {
            name: 'Phone',
            response: phone.register(allowed.body as unknown as RegOpts, origin),
          },
        })
      ).status,
      201,
    );
    assert.strictEqual(
      (await options({ approval: code })).status,
      403,
      'used up once a passkey was added',
    );
    // Five wrong codes drop a code.
    const second = (
      await call('POST', '/api/me/passkeys/approval', { host, cookie: laptopCookie, body: {} })
    ).body.code;
    for (let i = 0; i < 5; i++) await options({ approval: 'WRONGCOD' });
    assert.strictEqual((await options({ approval: second })).status, 403);
  }),
);
