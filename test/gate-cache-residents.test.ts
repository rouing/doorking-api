// Run with: node --test test/gate-cache-residents.test.ts
import test from 'node:test';
import assert from 'node:assert';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import * as dk from '../index.ts';
import { RESET_SUMMARY, RESTORE_SUMMARY_PREFIX } from '../web/editing.ts';
import {
  PW,
  GATE_A,
  syntheticGate,
  pullInto,
  working,
  withServer,
  signIn,
  RELAY_BUSY_TEXT,
  gateLoginAs,
  baseModes,
  workingMode,
  endedJob,
  boardBuffers,
  residentOn,
  pullLine,
  baseBoard,
} from './helpers/gate-cache-harness.ts';
import { holdAfterLoads, watchPhoneQueueWait } from './helpers/hold-query.ts';
import type { CallResponse, FakeDks, TestCall } from './helpers/gate-cache-harness.ts';
import type { Schedule } from '../src/types.ts';
import { must } from './helpers/assert.ts';
import { seedMcpOAuthSession } from './helpers/mcp-oauth.ts';

interface HttpErr extends Error {
  status?: number;
}
interface ChangeRow {
  label: string;
}
interface PortalInfo {
  inviteUsername: string;
}
const isErr = (e: unknown): e is HttpErr => e instanceof Error;
const resOf = (bufs: dk.BoardBuffers, code: string) => must(residentOn(bufs, code));

const SEND_STARTING_TEXT = 'A send to this gate is starting. Try again in a moment.';
const STALE_SEND_TEXT =
  "This gate's connection or board profile was changed while the send was being prepared. Reload the gate and try again.";
// A DKS Cloud gate of alice's with the synthetic board pulled and card 00777 added to 101 as an unsent change; the fake
// DKS Cloud holds the board.
async function gateWithUnsentCard(store: dk.Store, call: TestCall, dks: FakeDks) {
  const phone = GATE_A.phoneNumber;
  const { cookie, login, profile } = await gateLoginAs(store, call, phone);
  await pullInto(store);
  await dk.ensureCache(store, phone);
  const G = `/api/gates/${phone}`;
  assert.strictEqual(
    (await call('PUT', `${G}/residents/101`, { cookie, body: { cards: ['00508', '00777'] } }))
      .status,
    200,
  );
  const pulled = syntheticGate();
  const board = { 'names.bin': pulled.names, 'phone.bin': pulled.phone, 'cards.bin': pulled.cards };
  dks.setResidentFiles(board);
  return { phone, G, cookie, login, profile, board };
}

test(
  'server: while a send is being prepared the gate is busy: a second send, a Gate login save and a relay call are refused, the preview answers, and the send then ends done',
  { timeout: 60000 },
  withServer(async ({ store, call, dks }) => {
    const { phone, G, cookie, login, profile, board } = await gateWithUnsentCard(store, call, dks);
    const relayCalls = dks.relayCalls();
    // The send waits with the files to send loaded, still in its preparation, so it has no job yet.
    const held = holdAfterLoads(store, 1, 'inside');
    let send: CallResponse;
    try {
      const sending = call('POST', `${G}/send`, { cookie, body: { confirm: true } });
      await held.atQuery;
      const second = await call('POST', `${G}/send`, { cookie, body: { confirm: true } });
      assert.deepStrictEqual([second.status, second.body.error], [409, SEND_STARTING_TEXT]);
      const saved = await login({ boardModel: '1838' });
      assert.deepStrictEqual([saved.status, saved.body.error], [409, SEND_STARTING_TEXT]);
      assert.deepStrictEqual(await profile(), [null, null, null], 'the profile was not saved');
      const relay = await call('PUT', `${G}/relays`, { cookie, body: { '1': true } });
      assert.deepStrictEqual([relay.status, relay.body.error], [409, SEND_STARTING_TEXT]);
      assert.strictEqual(dks.relayCalls(), relayCalls, 'no relay call reached DKS Cloud');
      // The preview reads one saved version, so it waits for the preparation and then answers.
      const waiter = watchPhoneQueueWait(phone);
      const previewing = call('GET', `${G}/send`, { cookie });
      await waiter.wait(previewing, 'GET /send during send preparation');
      held.release();
      const preview = await previewing;
      assert.strictEqual(preview.status, 200, JSON.stringify(preview.body));
      assert.ok(
        (preview.body.changes as ChangeRow[]).some(
          (row) => row.label === 'Resident 101 (Smith, J)',
        ),
        JSON.stringify(preview.body.changes),
      );
      send = await sending;
    } finally {
      held.release();
      held.restore();
    }
    assert.strictEqual(send.status, 202, JSON.stringify(send.body));
    const job = await endedJob(call, cookie, G);
    assert.deepStrictEqual(
      [job.what, job.state, job.error ?? null],
      ['send', 'done', null],
      JSON.stringify(job.log),
    );
    assert.deepStrictEqual(
      resOf(boardBuffers(board), '101').cards,
      ['00508', '00777'],
      'the board holds the send',
    );
  }),
);

test(
  'server: a second send requested while the first one runs is refused as busy',
  { timeout: 60000 },
  withServer(async ({ store, call, dks }) => {
    const { G, cookie, board } = await gateWithUnsentCard(store, call, dks);
    let during: CallResponse | undefined;
    dks.onUpload(async () => {
      if (!during) during = await call('POST', `${G}/send`, { cookie, body: { confirm: true } });
    });
    try {
      assert.strictEqual(
        (await call('POST', `${G}/send`, { cookie, body: { confirm: true } })).status,
        202,
      );
      const job = await endedJob(call, cookie, G);
      assert.deepStrictEqual(
        [job.state, job.error ?? null],
        ['done', null],
        JSON.stringify(job.log),
      );
    } finally {
      dks.onUpload(null);
    }
    assert.deepStrictEqual(
      [during?.status, during?.body.error],
      [409, 'A gate connection is already running'],
    );
    assert.deepStrictEqual(resOf(boardBuffers(board), '101').cards, ['00508', '00777']);
  }),
);

test(
  'server: a send refused after the gate was claimed (no changes, a profile blocker, duplicates, undecided conflicts) leaves the gate free for a pull',
  { timeout: 120000 },
  withServer(async ({ store, call, dks }) => {
    const phone = GATE_A.phoneNumber;
    const { cookie } = await gateLoginAs(store, call, phone);
    const G = `/api/gates/${phone}`;
    // Each pull reads the files the base holds, so it changes nothing.
    const pullAccepted = async () => {
      const base = must(await dk.readBaseFiles(store, phone));
      dks.setResidentFiles({ ...base.files });
      const pull = await call('POST', `${G}/pull`, { cookie, body: { what: 'residents' } });
      assert.strictEqual(pull.status, 202, JSON.stringify(pull.body));
      const job = await endedJob(call, cookie, G);
      assert.deepStrictEqual([job.what, job.state], ['residents', 'done'], JSON.stringify(job));
    };
    const refusedThenFree = async (text: string) => {
      const send = await call('POST', `${G}/send`, { cookie, body: { confirm: true } });
      assert.deepStrictEqual([send.status, send.body.error], [409, text]);
      await pullAccepted();
    };
    await pullInto(store);
    await dk.ensureCache(store, phone);
    // The gate's own changes (its master code) are sent first, so nothing is left to send.
    const pulled = syntheticGate();
    dks.setResidentFiles({
      'names.bin': pulled.names,
      'phone.bin': pulled.phone,
      'cards.bin': pulled.cards,
    });
    assert.strictEqual(
      (await call('POST', `${G}/send`, { cookie, body: { confirm: true } })).status,
      202,
    );
    assert.strictEqual((await endedJob(call, cookie, G)).state, 'done');
    await refusedThenFree('The working copy has no changes to send.');

    assert.strictEqual(
      (await call('PUT', `${G}/residents/101`, { cookie, body: { cards: ['00508', '00777'] } }))
        .status,
      200,
    );
    await dk.setGateBoardProfile(store, phone, {
      boardModel: '1834',
      boardRevision: null,
      memPlus: null,
    });
    await refusedThenFree(
      "These unsent changes need what this gate's board does not have: Resident 101 (Smith, J). " +
        'The 1834 does not have cards. If the model is wrong, change it in Gate login. Undo them before sending.',
    );
    await dk.setGateBoardProfile(store, phone, {
      boardModel: null,
      boardRevision: null,
      memPlus: null,
    });

    const doubled = syntheticGate();
    Buffer.from([0x01, 0xfc, 0xf1, 0x02]).copy(doubled.cards, 12);
    await pullInto(store, doubled);
    await dk.resetCache(store, phone);
    assert.strictEqual(
      (await call('PUT', `${G}/settings`, { cookie, body: { talkTime: '2:00' } })).status,
      200,
    );
    await refusedThenFree(
      'Fix these before sending: Card 00508 is assigned to directory code 101 (Smith, J) and directory code 102 (ACME Deliveries)',
    );

    await pullInto(store);
    await dk.resetCache(store, phone);
    assert.strictEqual(
      (await call('PUT', `${G}/settings`, { cookie, body: { talkTime: '2:30' } })).status,
      200,
    );
    const newer = syntheticGate();
    newer.names[0x10] = 90;
    await pullInto(store, newer);
    await refusedThenFree(
      "Decide the 1 conflict(s) with the gate first (Keep mine or Take the gate's).",
    );
  }),
);

test(
  'server: a send given the gate record before a Gate login save changed its connection or board profile is refused, and nothing is prepared or sent',
  { timeout: 60000 },
  withServer(async ({ app, store, call, dks }) => {
    const { phone, G, cookie, board } = await gateWithUnsentCard(store, call, dks);
    const sent = board['names.bin'];
    const gateRead = /^SELECT \* FROM managed_gates WHERE phone = \$1 AND verified = true$/;
    const loads = /^SELECT key, value FROM gate_settings WHERE phone = \$1$/;
    // POST /send given the gate before the change (the change is saved right after the route has read the gate).
    const query = store.db.query.bind(store.db);
    const raceSend = async (change: () => Promise<unknown>) => {
      let armed = true;
      let loaded = 0;
      store.db.query = (async (sql: string, params?: unknown[]) => {
        if (loads.test(sql)) loaded += 1;
        if (armed && gateRead.test(sql)) {
          armed = false;
          const result = await query(sql, params);
          await change();
          return result;
        }
        return query(sql, params);
      }) as typeof store.db.query;
      try {
        const reply = await call('POST', `${G}/send`, { cookie, body: { confirm: true } });
        return { reply, loaded };
      } finally {
        store.db.query = query;
      }
    };
    const stale = await raceSend(() => dk.updateGateLogin(store, phone, { masterCode: '9999' }));
    assert.deepStrictEqual([stale.reply.status, stale.reply.body.error], [409, STALE_SEND_TEXT]);
    assert.strictEqual(stale.loaded, 0, 'the working copy was not loaded');
    const profiled = await raceSend(() =>
      dk.setGateBoardProfile(store, phone, {
        boardModel: '1838',
        boardRevision: null,
        memPlus: null,
      }),
    );
    assert.deepStrictEqual(
      [profiled.reply.status, profiled.reply.body.error],
      [409, STALE_SEND_TEXT],
    );
    assert.strictEqual(profiled.loaded, 0, 'the working copy was not loaded');
    assert.notStrictEqual((await call('GET', `${G}/job`, { cookie })).body.what, 'send');
    assert.strictEqual(board['names.bin'], sent, 'nothing reached the board');

    // A Web Serial send lease given a stale record is refused the same way and leaves no lease or claim behind.
    const record = {
      ...must(await dk.getGate(store, phone)),
      role: 'admin' as const,
      actor: 'alice',
      user: 'dksuser',
      password: 'dks-secret',
      dir: '',
    };
    await dk.setGateBoardProfile(store, phone, {
      boardModel: '1835',
      boardRevision: null,
      memPlus: null,
    });
    await assert.rejects(
      app.modules.jobs.beginLocalSync(record, { user: 'alice', tokenHash: 'test-token' }, 'send', {
        expectedDiffHash: '0'.repeat(64),
      }),
      (err: unknown) => isErr(err) && err.status === 409 && err.message === STALE_SEND_TEXT,
    );
    assert.notStrictEqual(
      app.modules.jobs.currentJob(phone).state,
      'running',
      'no lease is left behind',
    );
    assert.strictEqual(await app.modules.jobs.accountBusy(record), false);

    // With the stored record the send goes out.
    assert.strictEqual(
      (await call('POST', `${G}/send`, { cookie, body: { confirm: true } })).status,
      202,
    );
    assert.strictEqual((await endedJob(call, cookie, G)).state, 'done');
  }),
);

test(
  'server: while another request prepares a send, the portal auto-send starts nothing and a scheduled send waits and runs afterwards',
  { timeout: 60000 },
  withServer(async ({ store, call, dks }) => {
    const { phone, G, cookie, board } = await gateWithUnsentCard(store, call, dks);
    assert.strictEqual(
      (
        await call('PUT', `${G}/prefs`, {
          cookie,
          body: { residentPortal: { enabled: true, autoSendVisibility: true } },
        })
      ).status,
      200,
    );
    const bound = await call('PUT', `${G}/residents/101`, {
      cookie,
      body: { email: 'unit101@unit.test', portalEnabled: true },
    });
    assert.strictEqual(bound.status, 200, JSON.stringify(bound.body));
    await dk.acceptInvite(store, (bound.body.portal as PortalInfo).inviteUsername, PW);
    const resCookie = await signIn(call, 'unit101@unit.test', PW);
    const sch = must(
      await dk.saveSchedule(store, phone, 'alice', {
        days: [0, 1, 2, 3, 4, 5, 6],
        time: '23:59',
        actions: ['send'],
        enabled: true,
      }),
    );
    // An edit saved during the first send's upload is what the scheduled send has left to send.
    let edited = false;
    dks.onUpload(async () => {
      if (edited) return;
      edited = true;
      assert.strictEqual(
        (await call('PUT', `${G}/residents/102`, { cookie, body: { name: 'ACME Parcels' } }))
          .status,
        200,
      );
    });

    const held = holdAfterLoads(store, 1);
    let send: CallResponse;
    try {
      const sending = call('POST', `${G}/send`, { cookie, body: { confirm: true } });
      await held.atQuery;
      const hidden = await call('POST', `/api/portal/gates/${phone}/visibility`, {
        cookie: resCookie,
        body: { hidden: true },
      });
      assert.deepStrictEqual([hidden.status, hidden.body.syncedToGate], [200, false]);
      // The scheduled run reads the working copy's status (its last query before it waits for the gate) and then waits.
      const query = store.db.query.bind(store.db);
      const waiting = new Promise<void>((resolve) => {
        store.db.query = (async (sql: string, params?: unknown[]) => {
          const result = await query(sql, params);
          if (/^SELECT key, value FROM gate_settings WHERE phone = \$1$/.test(sql))
            setImmediate(resolve);
          return result;
        }) as typeof store.db.query;
      });
      try {
        assert.strictEqual(
          (await call('POST', `${G}/schedules/${sch.id}/run`, { cookie, body: {} })).status,
          202,
        );
        await waiting;
      } finally {
        store.db.query = query;
      }
      held.release();
      send = await sending;
    } finally {
      held.release();
      held.restore();
    }
    assert.strictEqual(send.status, 202, JSON.stringify(send.body));
    let finished: Schedule | null = null;
    try {
      for (const deadline = Date.now() + 20_000; Date.now() < deadline && !finished;) {
        const run = await dk.getSchedule(store, phone, sch.id);
        if (run?.lastRun) finished = run;
        else await new Promise((resolve) => setTimeout(resolve, 50));
      }
    } finally {
      dks.onUpload(null);
    }
    assert.ok(finished, 'the scheduled run did not finish');
    assert.deepStrictEqual([finished.lastResult, finished.lastError], ['done', null]);
    const sends = (await dk.listHistory(store, phone)).filter((e) => e.action === 'send');
    assert.strictEqual(sends.length, 2, JSON.stringify(sends));
    assert.deepStrictEqual(resOf(boardBuffers(board), '101').cards, ['00508', '00777']);
    assert.strictEqual(
      resOf(boardBuffers(board), '102').name,
      'ACME Parcels',
      'the scheduled send sent the later edit',
    );
    assert.strictEqual(resOf(boardBuffers(board), '101').hidden, true, "and the resident's change");
  }),
);

test(
  "server: forceOverwrite on POST /send is refused to an API key and to an AI client, and accepted from a gate admin's session",
  { timeout: 60000 },
  withServer(async ({ app, store, call, dks }) => {
    const { phone, G, cookie } = await gateWithUnsentCard(store, call, dks);
    const text =
      'An overwrite must be confirmed by a signed-in gate admin in the app. API keys and AI clients can send without forceOverwrite.';
    const { key } = await dk.createApiKey(store, phone, { name: 'script', role: 'admin' }, 'alice');
    const { token: mcpToken } = await seedMcpOAuthSession(store, {
      username: 'alice',
      origin: `http://127.0.0.1:${app.port()}`,
      mcpGrant: {
        clientName: 'OpsBot',
        scopes: ['doorking:read', 'doorking:stage', 'doorking:physical'],
        relays: { [phone]: [0] },
        allowActivity: false,
      },
    });
    const sendEvents = async () =>
      (await dk.listHistory(store, phone)).filter((e) => e.action === 'send').length;
    const edit = async (name: string) =>
      assert.strictEqual(
        (await call('PUT', `${G}/residents/102`, { cookie, body: { name } })).status,
        200,
      );
    for (const [who, token] of [
      ['API key', key],
      ['AI client', mcpToken],
    ] as const) {
      const sendsBefore = await sendEvents();
      const refused = await call('POST', `${G}/send`, {
        key: token,
        body: { confirm: true, forceOverwrite: true },
      });
      assert.deepStrictEqual([refused.status, refused.body.error], [403, text], who);
      assert.notStrictEqual((await call('GET', `${G}/job`, { cookie })).body.state, 'running', who);
      assert.strictEqual(await sendEvents(), sendsBefore, `${who}: nothing was sent`);
      for (const body of [{ confirm: true, forceOverwrite: false }, { confirm: true }]) {
        const preview = who === 'AI client' ? await call('GET', `${G}/send`, { key: token }) : null;
        const sendBody =
          preview && typeof preview.body.diffHash === 'string'
            ? { ...body, expectedDiffHash: preview.body.diffHash }
            : body;
        assert.strictEqual(
          (await call('POST', `${G}/send`, { key: token, body: sendBody })).status,
          202,
          `${who} ${JSON.stringify(body)}`,
        );
        assert.strictEqual((await endedJob(call, cookie, G)).state, 'done', who);
        await edit(`ACME ${sendsBefore + (body.forceOverwrite === false ? 1 : 2)}`);
      }
    }
    const admin = await call('POST', `${G}/send`, {
      cookie,
      body: { confirm: true, forceOverwrite: true },
    });
    assert.strictEqual(admin.status, 202, JSON.stringify(admin.body));
    assert.strictEqual((await endedJob(call, cookie, G)).state, 'done');
    assert.ok(
      (await dk.listHistory(store, phone)).some(
        (e) => e.action === 'send' && /^Overwrite chosen/.test(e.summary),
      ),
    );
  }),
);

const SEND_RUNNING_TEXT =
  'A send to this gate is running. Reset the working copy or restore a pull after it has finished.';
// A digest of the gate's working copy and the ids of its History events, to compare before and after a refused change.
async function copyAndHistory(store: dk.Store, phone: string) {
  const files = await dk.readCacheFiles(store, phone);
  const digest = crypto.createHash('sha256');
  for (const name of Object.keys(files).sort()) {
    const entry = must(files[name]);
    digest.update(name).update(entry.data).update(String(entry.mode));
  }
  return {
    working: digest.digest('hex'),
    history: (await dk.listHistory(store, phone)).map((e) => e.id),
  };
}
const boardHolds = async (store: dk.Store, phone: string, board: Record<string, Buffer>) => {
  const { files } = must(await dk.readBaseFiles(store, phone));
  return (['names.bin', 'phone.bin', 'cards.bin'] as const).every((name) =>
    must(files[name]).equals(must(board[name])),
  );
};

test(
  'server: Reset to gate and a pull-archive restore are refused while a send uploads, and work again once it has ended',
  { timeout: 60000 },
  withServer(async ({ store, call, dks }) => {
    const { phone, G, cookie, board } = await gateWithUnsentCard(store, call, dks);
    const pulled = syntheticGate();
    const archived = must(
      await dk.archivePull(
        store,
        phone,
        { 'names.bin': pulled.names, 'phone.bin': pulled.phone, 'cards.bin': pulled.cards },
        { actor: 'alice', mode: 255 },
      ),
    );
    await dk.createUser(store, {
      username: 'viewer',
      ['pass' + 'word']: PW,
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.grantAccess(store, phone, 'viewer', 'readonly', 'alice');
    const viewer = await signIn(call, 'viewer', PW);
    let during: {
      before: unknown;
      reset: CallResponse;
      restore: CallResponse;
      readOnly: CallResponse;
      after: unknown;
    } | null = null;
    dks.onUpload(async () => {
      if (during) return;
      const before = await copyAndHistory(store, phone);
      const reset = await call('DELETE', `${G}/working-copy`, { cookie });
      const restore = await call('POST', `${G}/pull-archive/${archived.id}/restore`, {
        cookie,
        body: {},
      });
      const readOnly = await call('DELETE', `${G}/working-copy`, { cookie: viewer });
      during = { before, reset, restore, readOnly, after: await copyAndHistory(store, phone) };
    });
    let job: Record<string, unknown>;
    try {
      assert.strictEqual(
        (await call('POST', `${G}/send`, { cookie, body: { confirm: true } })).status,
        202,
      );
      job = await endedJob(call, cookie, G);
    } finally {
      dks.onUpload(null);
    }
    assert.ok(during, 'the requests ran during the upload');
    const d = during as {
      before: unknown;
      reset: CallResponse;
      restore: CallResponse;
      readOnly: CallResponse;
      after: unknown;
    };
    assert.deepStrictEqual([d.reset.status, d.reset.body.error], [409, SEND_RUNNING_TEXT]);
    assert.deepStrictEqual([d.restore.status, d.restore.body.error], [409, SEND_RUNNING_TEXT]);
    assert.strictEqual(d.readOnly.status, 403, 'a read-only user is refused by role first');
    assert.deepStrictEqual(d.after, d.before, 'no working-copy write and no History event');
    assert.deepStrictEqual([job.state, job.error ?? null], ['done', null], JSON.stringify(job.log));
    assert.deepStrictEqual(resOf(boardBuffers(board), '101').cards, ['00508', '00777']);
    assert.ok(await boardHolds(store, phone, board), 'the base is what the board holds');
    assert.strictEqual(
      (await dk.cacheStatus(store, phone)).edited,
      false,
      'the working copy is the board, nothing is unsent',
    );
    assert.strictEqual((await call('DELETE', `${G}/working-copy`, { cookie })).status, 200);
    assert.strictEqual(
      (await call('POST', `${G}/pull-archive/${archived.id}/restore`, { cookie, body: {} })).status,
      200,
    );
  }),
);

test(
  'server: a reset requested while a send is being prepared is refused, and the send goes out with nothing left unsent',
  { timeout: 60000 },
  withServer(async ({ store, call, dks }) => {
    const { phone, G, cookie, board } = await gateWithUnsentCard(store, call, dks);
    // The send waits at its first query after the preparation: it has taken its snapshot.
    const held = holdAfterLoads(store, 1);
    let send: CallResponse;
    let reset: CallResponse;
    let before: unknown;
    let after: unknown;
    try {
      const sending = call('POST', `${G}/send`, { cookie, body: { confirm: true } });
      await held.atQuery;
      before = await copyAndHistory(store, phone);
      reset = await call('DELETE', `${G}/working-copy`, { cookie });
      after = await copyAndHistory(store, phone);
      held.release();
      send = await sending;
    } finally {
      held.release();
      held.restore();
    }
    assert.deepStrictEqual([reset.status, reset.body.error], [409, SEND_RUNNING_TEXT]);
    assert.deepStrictEqual(after, before, 'no working-copy write and no History event');
    assert.strictEqual(send.status, 202, JSON.stringify(send.body));
    const job = await endedJob(call, cookie, G);
    assert.deepStrictEqual(
      [job.what, job.state, job.error ?? null],
      ['send', 'done', null],
      JSON.stringify(job.log),
    );
    assert.deepStrictEqual(resOf(boardBuffers(board), '101').cards, ['00508', '00777']);
    assert.strictEqual(
      (await dk.cacheStatus(store, phone)).edited,
      false,
      'nothing is left unsent',
    );
  }),
);

// Holds the first query matching re that runs in a transaction (on a client taken from the pool) until release() is
// called; atQuery resolves once that query is waiting.
function holdTxQuery(store: dk.Store, re: RegExp) {
  const connect = store.pool.connect.bind(store.pool);
  let release!: () => void;
  let reached!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const atQuery = new Promise<void>((resolve) => {
    reached = resolve;
  });
  let held = false;
  store.pool.connect = (async (...args: unknown[]) => {
    if (args.length) return (connect as (...a: unknown[]) => Promise<unknown>)(...args);
    const client = await connect();
    const query = client.query.bind(client);
    const done = client.release.bind(client);
    client.query = (async (sql: string, params?: unknown[]) => {
      if (!held && typeof sql === 'string' && re.test(sql)) {
        held = true;
        reached();
        await gate;
      }
      return (query as (s: string, p?: unknown[]) => Promise<unknown>)(sql, params);
    }) as typeof client.query;
    client.release = (err?: Error | boolean) => {
      client.query = query;
      client.release = done;
      return done(err);
    };
    return client;
  }) as typeof store.pool.connect;
  return {
    atQuery,
    release,
    restore: () => {
      store.pool.connect = connect;
    },
  };
}

test(
  'server: a send requested while a reset is being written is refused, and the send after it does not carry what the reset dropped',
  { timeout: 60000 },
  withServer(async ({ store, call, dks }) => {
    const { phone, G, cookie, board } = await gateWithUnsentCard(store, call, dks);
    const cardsBefore = board['cards.bin'];
    // The reset waits inside its transaction, after its test and before it drops the working copy.
    const held = holdTxQuery(
      store,
      /^DELETE FROM gate_files WHERE phone = \$1 AND copy IN \('pulled', 'working'\)$/,
    );
    let reset: CallResponse;
    let send: CallResponse;
    try {
      const resetting = call('DELETE', `${G}/working-copy`, { cookie });
      await held.atQuery;
      send = await call('POST', `${G}/send`, { cookie, body: { confirm: true } });
      assert.strictEqual(
        board['cards.bin'],
        cardsBefore,
        'nothing was uploaded while the reset was being written',
      );
      held.release();
      reset = await resetting;
    } finally {
      held.release();
      held.restore();
    }
    assert.deepStrictEqual([send.status, send.body.error], [409, RELAY_BUSY_TEXT]);
    assert.strictEqual(reset.status, 200, JSON.stringify(reset.body));
    assert.deepStrictEqual(
      resOf(await working(store), '101').cards,
      ['00508'],
      'the reset dropped the card',
    );
    // The gate's own change (its master code) is what is left; the card the reset dropped is not sent.
    const next = await call('POST', `${G}/send`, { cookie, body: { confirm: true } });
    assert.strictEqual(next.status, 202, JSON.stringify(next.body));
    assert.strictEqual((await endedJob(call, cookie, G)).state, 'done');
    assert.deepStrictEqual(resOf(boardBuffers(board), '101').cards, ['00508']);
    assert.strictEqual((await dk.cacheStatus(store, phone)).edited, false);
  }),
);

test(
  'server: Reset to gate is not refused while another gate on the same DKS login sends, during a residents pull, or while a relay call holds the gate',
  { timeout: 60000 },
  withServer(async ({ app, store, call, dks }) => {
    const { phone, G, cookie, board } = await gateWithUnsentCard(store, call, dks);
    // Another gate of alice's on the same DKS login, with a working copy.
    const other = '5550122';
    await dk.registerGate(store, { ...GATE_A, phoneNumber: other }, 'alice');
    const otherFiles = syntheticGate();
    await dk.applyPull(
      store,
      other,
      {
        'names.bin': otherFiles.names,
        'phone.bin': otherFiles.phone,
        'cards.bin': otherFiles.cards,
      },
      255,
    );
    await dk.ensureCache(store, other);
    let elsewhere: { busyOther: unknown; reset: CallResponse } | null = null;
    dks.onUpload(async () => {
      if (elsewhere) return;
      const busyOther = (await call('GET', `/api/gates/${other}/job`, { cookie })).body
        .busyElsewhere;
      elsewhere = {
        busyOther,
        reset: await call('DELETE', `/api/gates/${other}/working-copy`, { cookie }),
      };
    });
    try {
      assert.strictEqual(
        (await call('POST', `${G}/send`, { cookie, body: { confirm: true } })).status,
        202,
      );
      assert.strictEqual((await endedJob(call, cookie, G)).state, 'done');
    } finally {
      dks.onUpload(null);
    }
    assert.ok(elsewhere, 'elsewhere ran during upload');
    const ew = elsewhere as { busyOther: unknown; reset: CallResponse };
    assert.strictEqual(ew.busyOther, true, "the other gate's DKS login was busy");
    assert.strictEqual(ew.reset.status, 200, JSON.stringify(ew.reset.body));

    // A residents pull of the same gate, held before its session starts: the reset is saved, and the pull ends done.
    assert.strictEqual(
      (await call('PUT', `${G}/residents/101`, { cookie, body: { cards: ['00508'] } })).status,
      200,
    );
    let duringPull: CallResponse | null = null;
    dks.onStartSession(async () => {
      if (!duringPull) duringPull = await call('DELETE', `${G}/working-copy`, { cookie });
    });
    try {
      assert.strictEqual(
        (await call('POST', `${G}/pull`, { cookie, body: { what: 'residents' } })).status,
        202,
      );
      const pull = await endedJob(call, cookie, G);
      assert.deepStrictEqual([pull.what, pull.state], ['residents', 'done'], JSON.stringify(pull));
    } finally {
      dks.onStartSession(null);
    }
    assert.strictEqual(
      (duringPull as CallResponse | null)?.status,
      200,
      JSON.stringify((duringPull as CallResponse | null)?.body),
    );
    assert.ok(await boardHolds(store, phone, board));

    // The gate's lock held as a relay call holds it.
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
    await Promise.race([entered.promise, holding]);
    try {
      const reset = await call('DELETE', `${G}/working-copy`, { cookie });
      assert.strictEqual(reset.status, 200, JSON.stringify(reset.body));
    } finally {
      finish();
      await holding;
    }
  }),
);

const REVERT_RUNNING_TEXT =
  'A send to this gate is running. Revert this change after it has finished.';
// copyAndHistory with the gate's prefs.
const copyPrefsAndHistory = async (store: dk.Store, phone: string) => ({
  ...(await copyAndHistory(store, phone)),
  prefs: await dk.getPrefs(store, phone),
});
const revertOf = (call: TestCall, cookie: string, G: string, id: string | number) =>
  call('POST', `${G}/history/${id}/revert`, { cookie, body: {} });
const newestEvent = async (store: dk.Store, phone: string) =>
  must((await dk.listHistory(store, phone))[0]);

// A gate with card 00777 unsent and a layout change saved after it (save), sent; while the board takes the upload the
// layout change's History event is reverted, and once the send has ended it is reverted again.
async function revertLayoutDuringUpload(
  store: dk.Store,
  call: TestCall,
  dks: FakeDks,
  save: (ctx: { G: string; cookie: string }) => Promise<CallResponse>,
) {
  const { phone, G, cookie, board } = await gateWithUnsentCard(store, call, dks);
  const saved = await save({ G, cookie });
  assert.strictEqual(saved.status, 200, JSON.stringify(saved.body));
  const event = await newestEvent(store, phone);
  let during: { before: unknown; revert: CallResponse; after: unknown } | null = null;
  dks.onUpload(async () => {
    if (during) return;
    const before = await copyPrefsAndHistory(store, phone);
    const revert = await revertOf(call, cookie, G, event.id);
    during = { before, revert, after: await copyPrefsAndHistory(store, phone) };
  });
  let job: Record<string, unknown>;
  try {
    assert.strictEqual(
      (await call('POST', `${G}/send`, { cookie, body: { confirm: true } })).status,
      202,
    );
    job = await endedJob(call, cookie, G);
  } finally {
    dks.onUpload(null);
  }
  assert.ok(during, 'the revert ran during the upload');
  const d = during as { before: unknown; revert: CallResponse; after: unknown };
  assert.deepStrictEqual([d.revert.status, d.revert.body.error], [409, REVERT_RUNNING_TEXT]);
  assert.deepStrictEqual(d.after, d.before, 'no working-copy, prefs or History change');
  assert.deepStrictEqual([job.state, job.error ?? null], ['done', null], JSON.stringify(job.log));
  assert.ok(await boardHolds(store, phone, board), 'the base is what the board holds');
  const after = await revertOf(call, cookie, G, event.id);
  assert.strictEqual(after.status, 200, JSON.stringify(after.body));
  return { phone, G, cookie, board };
}

test(
  'server: a History revert of an Area codes conversion is refused while a send uploads, changes nothing, and works once the send has ended',
  { timeout: 60000 },
  withServer(async ({ store, call, dks }) => {
    const { phone } = await revertLayoutDuringUpload(store, call, dks, ({ G, cookie }) =>
      call('PUT', `${G}/prefs`, { cookie, body: { gateConfig: { areaCodes: '10 Area Codes' } } }),
    );
    assert.notStrictEqual((await dk.getPrefs(store, phone)).gateConfig?.areaCodes, '10 Area Codes');
    assert.deepStrictEqual([await baseModes(store), await workingMode(store)], [[10], 255]);
  }),
);

test(
  'server: a History revert of a directory code digits change is refused while a send uploads, and works once the send has ended',
  { timeout: 60000 },
  withServer(async ({ store, call, dks }) => {
    const { board } = await revertLayoutDuringUpload(store, call, dks, ({ G, cookie }) =>
      call('PUT', `${G}/dir-digits`, { cookie, body: { digits: 4 } }),
    );
    assert.deepStrictEqual(
      [dk.namesDirDigits(board['names.bin']), dk.namesDirDigits((await working(store)).names)],
      [4, 3],
    );
  }),
);

test(
  'server: a History revert of an Area codes conversion requested while a send is being prepared is refused, and the send goes out',
  { timeout: 60000 },
  withServer(async ({ store, call, dks }) => {
    const { phone, G, cookie, board } = await gateWithUnsentCard(store, call, dks);
    assert.strictEqual(
      (
        await call('PUT', `${G}/prefs`, {
          cookie,
          body: { gateConfig: { areaCodes: '10 Area Codes' } },
        })
      ).status,
      200,
    );
    const event = await newestEvent(store, phone);
    // The send waits at its first query after the preparation: it has taken its snapshot.
    const held = holdAfterLoads(store, 1);
    let send: CallResponse;
    let revert: CallResponse;
    let before: unknown;
    let after: unknown;
    try {
      const sending = call('POST', `${G}/send`, { cookie, body: { confirm: true } });
      await held.atQuery;
      before = await copyPrefsAndHistory(store, phone);
      revert = await revertOf(call, cookie, G, event.id);
      after = await copyPrefsAndHistory(store, phone);
      held.release();
      send = await sending;
    } finally {
      held.release();
      held.restore();
    }
    assert.deepStrictEqual([revert.status, revert.body.error], [409, REVERT_RUNNING_TEXT]);
    assert.deepStrictEqual(after, before, 'no working-copy, prefs or History change');
    assert.strictEqual(send.status, 202, JSON.stringify(send.body));
    const job = await endedJob(call, cookie, G);
    assert.deepStrictEqual(
      [job.what, job.state, job.error ?? null],
      ['send', 'done', null],
      JSON.stringify(job.log),
    );
    assert.deepStrictEqual(
      [await baseModes(store), (await dk.cacheStatus(store, phone)).edited],
      [[10], false],
      'the send carried the conversion',
    );
    assert.ok(await boardHolds(store, phone, board));
    assert.strictEqual((await revertOf(call, cookie, G, event.id)).status, 200);
  }),
);

// A gate whose working copy had 101's phone number changed and was then reset to the gate or restored from the pull
// archive (replace), so that only the gate's own change (its master code) is left to send. While the board takes that
// send the reset's or restore's History event is reverted with another summary, then without its marker (as an entry
// written before the marker), and once the send has ended once more.
async function revertReplacementDuringUpload(
  store: dk.Store,
  call: TestCall,
  dks: FakeDks,
  replace: (ctx: {
    G: string;
    cookie: string;
    pulled: ReturnType<typeof syntheticGate>;
  }) => Promise<CallResponse>,
) {
  const phone = GATE_A.phoneNumber;
  const { cookie } = await gateLoginAs(store, call, phone);
  await pullInto(store);
  await dk.ensureCache(store, phone);
  const G = `/api/gates/${phone}`;
  const pulled = syntheticGate();
  const board = { 'names.bin': pulled.names, 'phone.bin': pulled.phone, 'cards.bin': pulled.cards };
  assert.strictEqual(
    (await call('PUT', `${G}/residents/101`, { cookie, body: { phone: '5550199' } })).status,
    200,
  );
  const replaced = await replace({ G, cookie, pulled });
  assert.strictEqual(replaced.status, 200, JSON.stringify(replaced.body));
  const event = await newestEvent(store, phone);
  dks.setResidentFiles(board);
  let during: { before: unknown; replies: CallResponse[]; after: unknown } | null = null;
  dks.onUpload(async () => {
    if (during) return;
    const before = await copyPrefsAndHistory(store, phone);
    // Known by its marker alone (another summary), then by its summary alone.
    await dk.run(
      store,
      'UPDATE history SET data = data || \'{"summary": "Another summary"}\' WHERE id = $1',
      [event.id],
    );
    const marked = await revertOf(call, cookie, G, event.id);
    during = { before, replies: [marked], after: await copyPrefsAndHistory(store, phone) };
  });
  let job: Record<string, unknown>;
  try {
    assert.strictEqual(
      (await call('POST', `${G}/send`, { cookie, body: { confirm: true } })).status,
      202,
    );
    job = await endedJob(call, cookie, G);
  } finally {
    dks.onUpload(null);
  }
  assert.ok(during, 'the reverts ran during the upload');
  const d = during as { before: unknown; replies: CallResponse[]; after: unknown };
  assert.deepStrictEqual(
    d.replies.map((r) => [r.status, r.body.error]),
    [[409, REVERT_RUNNING_TEXT]],
  );
  assert.deepStrictEqual(d.after, d.before, 'no working-copy, prefs or History change');
  assert.deepStrictEqual([job.state, job.error ?? null], ['done', null], JSON.stringify(job.log));
  assert.ok(await boardHolds(store, phone, board));
  assert.strictEqual((await dk.cacheStatus(store, phone)).edited, false);
  const after = await revertOf(call, cookie, G, event.id);
  assert.strictEqual(after.status, 200, JSON.stringify(after.body));
  assert.strictEqual(
    resOf(await working(store), '101').phone,
    '555-0199',
    'the revert put the dropped change back',
  );
  return event;
}

test(
  'server: a History revert of a Reset to gate is refused while a send uploads, also for an entry written before resets were marked, and works once the send has ended',
  { timeout: 60000 },
  withServer(async ({ store, call, dks }) => {
    const event = await revertReplacementDuringUpload(store, call, dks, ({ G, cookie }) =>
      call('DELETE', `${G}/working-copy`, { cookie }),
    );
    assert.deepStrictEqual(
      [event.action, (event as { what?: string }).what, event.summary],
      ['change', 'reset', RESET_SUMMARY],
    );
  }),
);

test(
  'server: a History revert of a pull-archive restore is refused while a send uploads, also for an entry written before restores were marked, and works once the send has ended',
  { timeout: 60000 },
  withServer(async ({ store, call, dks }) => {
    let id = 0;
    const event = await revertReplacementDuringUpload(
      store,
      call,
      dks,
      async ({ G, cookie, pulled }) => {
        ({ id } = must(
          await dk.archivePull(
            store,
            GATE_A.phoneNumber,
            { 'names.bin': pulled.names, 'phone.bin': pulled.phone, 'cards.bin': pulled.cards },
            { actor: 'alice', mode: 255 },
          ),
        ));
        return call('POST', `${G}/pull-archive/${id}/restore`, { cookie, body: {} });
      },
    );
    assert.deepStrictEqual(
      [event.action, (event as { what?: string }).what, event.summary],
      ['change', 'restore', `${RESTORE_SUMMARY_PREFIX}${id}`],
    );
  }),
);

interface ReplaceCtx {
  store: dk.Store;
  call: TestCall;
  G: string;
  cookie: string;
  board: Record<string, Buffer>;
}
for (const [label, replace] of [
  [
    'Reset to gate',
    ({ call, G, cookie }: ReplaceCtx) => call('DELETE', `${G}/working-copy`, { cookie }),
  ],
  [
    'pull-archive restore',
    async ({ store, call, G, cookie, board }: ReplaceCtx) => {
      const { id } = must(
        await dk.archivePull(
          store,
          GATE_A.phoneNumber,
          { ...board },
          { actor: 'alice', mode: 255 },
        ),
      );
      return call('POST', `${G}/pull-archive/${id}/restore`, { cookie, body: {} });
    },
  ],
] as const) {
  test(
    `server: a History revert of the revert of a ${label} (redoing it) is refused while a send uploads, and works once the send has ended`,
    { timeout: 60000 },
    withServer(async ({ store, call, dks }) => {
      const { phone, G, cookie, board } = await gateWithUnsentCard(store, call, dks);
      const replaced = await replace({ store, call, G, cookie, board });
      assert.strictEqual(replaced.status, 200, JSON.stringify(replaced.body));
      assert.deepStrictEqual(
        resOf(await working(store), '101').cards.toSorted(),
        ['00508'],
        'the card was dropped',
      );
      const undo = await revertOf(call, cookie, G, (await newestEvent(store, phone)).id);
      assert.strictEqual(undo.status, 200, JSON.stringify(undo.body));
      assert.deepStrictEqual(
        resOf(await working(store), '101').cards.toSorted(),
        ['00508', '00777'],
        'the card is back',
      );
      const undoEvent = await newestEvent(store, phone);
      assert.deepStrictEqual(
        [undoEvent.action, (undoEvent as { what?: string }).what ?? null],
        ['revert', label === 'Reset to gate' ? 'reset' : 'restore'],
      );
      let during: { before: unknown; redo: CallResponse; after: unknown } | null = null;
      dks.onUpload(async () => {
        if (during) return;
        const before = await copyPrefsAndHistory(store, phone);
        const redo = await revertOf(call, cookie, G, undoEvent.id);
        during = { before, redo, after: await copyPrefsAndHistory(store, phone) };
      });
      let job: Record<string, unknown>;
      try {
        assert.strictEqual(
          (await call('POST', `${G}/send`, { cookie, body: { confirm: true } })).status,
          202,
        );
        job = await endedJob(call, cookie, G);
      } finally {
        dks.onUpload(null);
      }
      assert.ok(during, 'the revert ran during the upload');
      const d = during as { before: unknown; redo: CallResponse; after: unknown };
      assert.deepStrictEqual([d.redo.status, d.redo.body.error], [409, REVERT_RUNNING_TEXT]);
      assert.deepStrictEqual(d.after, d.before, 'no working-copy, prefs or History change');
      assert.deepStrictEqual(
        [job.state, job.error ?? null],
        ['done', null],
        JSON.stringify(job.log),
      );
      assert.deepStrictEqual(resOf(boardBuffers(board), '101').cards.toSorted(), [
        '00508',
        '00777',
      ]);
      assert.strictEqual((await dk.cacheStatus(store, phone)).edited, false);
      const after = await revertOf(call, cookie, G, undoEvent.id);
      assert.strictEqual(after.status, 200, JSON.stringify(after.body));
      assert.deepStrictEqual(
        resOf(await working(store), '101').cards.toSorted(),
        ['00508'],
        'the redo dropped the card again, as an unsent change',
      );
      assert.strictEqual((await dk.cacheStatus(store, phone)).edited, true);
    }),
  );
}

test(
  'server: a send requested while a History revert of an Area codes conversion is being written is refused, and the send after it does not carry the conversion',
  { timeout: 60000 },
  withServer(async ({ store, call, dks }) => {
    const { phone, G, cookie, board } = await gateWithUnsentCard(store, call, dks);
    assert.strictEqual(
      (
        await call('PUT', `${G}/prefs`, {
          cookie,
          body: { gateConfig: { areaCodes: '10 Area Codes' } },
        })
      ).status,
      200,
    );
    const event = await newestEvent(store, phone);
    const sentBefore = { ...board };
    // The revert waits inside its transaction, after its test and before it writes the working copy.
    const held = holdTxQuery(store, /^DELETE FROM gate_residents WHERE phone = \$1$/);
    let revert: CallResponse;
    let send: CallResponse;
    try {
      const reverting = revertOf(call, cookie, G, event.id);
      await held.atQuery;
      send = await call('POST', `${G}/send`, { cookie, body: { confirm: true } });
      assert.ok(
        (['names.bin', 'phone.bin', 'cards.bin'] as const).every(
          (name) => board[name] === sentBefore[name],
        ),
        'nothing was uploaded while the revert was being written',
      );
      held.release();
      revert = await reverting;
    } finally {
      held.release();
      held.restore();
    }
    assert.deepStrictEqual([send.status, send.body.error], [409, RELAY_BUSY_TEXT]);
    assert.strictEqual(revert.status, 200, JSON.stringify(revert.body));
    assert.deepStrictEqual(
      [await baseModes(store), await workingMode(store)],
      [[255], 255],
      'the revert undid the conversion',
    );
    const next = await call('POST', `${G}/send`, { cookie, body: { confirm: true } });
    assert.strictEqual(next.status, 202, JSON.stringify(next.body));
    assert.strictEqual((await endedJob(call, cookie, G)).state, 'done');
    assert.deepStrictEqual(
      [await baseModes(store), (await dk.cacheStatus(store, phone)).edited],
      [[255], false],
    );
    assert.deepStrictEqual(resOf(boardBuffers(board), '101').cards, ['00508', '00777']);
  }),
);

test(
  'server: a History revert of a legacy whole-file patch (pre-2026-11-12) is refused with 409 without modifying working copy or prefs',
  withServer(async ({ store, call, dks }) => {
    const { phone, G, cookie } = await gateWithUnsentCard(store, call, dks);
    const names = (await working(store)).names;
    const pack = (buf: Buffer) => zlib.deflateRawSync(buf).toString('base64');
    const was = dk.applyGateSettings(names, { talkTime: '2:30' }).buffer;
    const event = await dk.addEvent(store, phone, {
      user: 'alice',
      action: 'change',
      summary: 'Changed gate settings',
      files: { 'names.bin': { whole: true, before: pack(was), after: pack(names) } },
    });
    const before = await copyPrefsAndHistory(store, phone);
    const revert = await revertOf(call, cookie, G, event.id);
    const after = await copyPrefsAndHistory(store, phone);
    assert.deepStrictEqual(
      [revert.status, revert.body.error],
      [409, 'This older history entry uses a legacy patch format and can no longer be reverted.'],
    );
    assert.deepStrictEqual(after, before, 'no working-copy, prefs or History change');
  }),
);

// A gate of alice's with card 00777 unsent, the resident portal on with auto-send of visibility changes, and unit 101's
// resident signed in; and a scheduled send for the gate.
async function portalGateWithUnsentCard(store: dk.Store, call: TestCall, dks: FakeDks) {
  const gate = await gateWithUnsentCard(store, call, dks);
  const { phone, G, cookie } = gate;
  const portal = {
    residentPortal: { enabled: true, autoSendVisibility: true },
    alerts: { extraRecipients: [{ email: 'ops@example.com', categories: ['residentChanges'] }] },
  };
  assert.strictEqual((await call('PUT', `${G}/prefs`, { cookie, body: portal })).status, 200);
  const bound = await call('PUT', `${G}/residents/101`, {
    cookie,
    body: { email: 'unit101@unit.test', portalEnabled: true },
  });
  assert.strictEqual(bound.status, 200, JSON.stringify(bound.body));
  await dk.acceptInvite(store, (bound.body.portal as PortalInfo).inviteUsername, PW);
  const resCookie = await signIn(call, 'unit101@unit.test', PW);
  const sch = must(
    await dk.saveSchedule(store, phone, 'alice', {
      days: [0, 1, 2, 3, 4, 5, 6],
      time: '23:59',
      actions: ['send'],
      enabled: true,
    }),
  );
  return {
    ...gate,
    resCookie,
    sch,
    hide: () =>
      call('POST', `/api/portal/gates/${phone}/visibility`, {
        cookie: resCookie,
        body: { hidden: true },
      }),
  };
}
// The schedule's run once it has finished (its lastRun is set).
async function finishedRun(store: dk.Store, phone: string, id: string) {
  for (const deadline = Date.now() + 20_000; Date.now() < deadline;) {
    const run = await dk.getSchedule(store, phone, id);
    if (run?.lastRun) return run;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('the scheduled run did not finish');
}
const sendEventCount = async (store: dk.Store, phone: string) =>
  (await dk.listHistory(store, phone)).filter((e) => e.action === 'send').length;

test(
  'server: a scheduled send claims the gate itself while it is prepared: a pull is refused meanwhile, and the send ends done',
  { timeout: 60000 },
  withServer(async ({ store, call, dks }) => {
    const { phone, G, cookie, board, sch } = await portalGateWithUnsentCard(store, call, dks);
    // The scheduled send waits with the files to send loaded, still in its preparation (its status read is the first load).
    const held = holdAfterLoads(store, 2, 'inside');
    try {
      assert.strictEqual(
        (await call('POST', `${G}/schedules/${sch.id}/run`, { cookie, body: {} })).status,
        202,
      );
      await held.atQuery;
      assert.notStrictEqual(
        (await call('GET', `${G}/job`, { cookie })).body.state,
        'running',
        'no other request runs on the gate',
      );
      const pull = await call('POST', `${G}/pull`, { cookie, body: { what: 'residents' } });
      assert.deepStrictEqual([pull.status, pull.body.error], [409, SEND_STARTING_TEXT]);
      // A reset waits for the preparation and is then refused.
      const waiter = watchPhoneQueueWait(phone);
      const resetting = call('DELETE', `${G}/working-copy`, { cookie });
      await waiter.wait(resetting, 'DELETE /working-copy during send preparation');
      held.release();
      const reset = await resetting;
      assert.deepStrictEqual([reset.status, reset.body.error], [409, SEND_RUNNING_TEXT]);
    } finally {
      held.release();
      held.restore();
    }
    const run = await finishedRun(store, phone, sch.id);
    assert.deepStrictEqual([run.lastResult, run.lastError], ['done', null]);
    assert.strictEqual((await call('GET', `${G}/job`, { cookie })).body.what, 'send');
    assert.deepStrictEqual(resOf(boardBuffers(board), '101').cards, ['00508', '00777']);
  }),
);

test(
  'server: a portal auto-send claims the gate itself while it is prepared: a pull is refused meanwhile, and the send ends done',
  { timeout: 60000 },
  withServer(async ({ store, call, dks }) => {
    const { phone, G, cookie, board, hide } = await portalGateWithUnsentCard(store, call, dks);
    // The auto-send waits with the files to send loaded, still in its preparation (the portal's read and
    // its saved edit are the first three loads).
    const held = holdAfterLoads(store, 4, 'inside');
    let hidden: CallResponse;
    try {
      const hiding = hide();
      await held.atQuery;
      assert.notStrictEqual(
        (await call('GET', `${G}/job`, { cookie })).body.state,
        'running',
        'no other request runs on the gate',
      );
      const pull = await call('POST', `${G}/pull`, { cookie, body: { what: 'residents' } });
      assert.deepStrictEqual([pull.status, pull.body.error], [409, SEND_STARTING_TEXT]);
      // A reset waits for the preparation and is then refused.
      const waiter = watchPhoneQueueWait(phone);
      const resetting = call('DELETE', `${G}/working-copy`, { cookie });
      await waiter.wait(resetting, 'DELETE /working-copy during send preparation');
      held.release();
      const reset = await resetting;
      assert.deepStrictEqual([reset.status, reset.body.error], [409, SEND_RUNNING_TEXT]);
      hidden = await hiding;
    } finally {
      held.release();
      held.restore();
    }
    assert.deepStrictEqual(
      [hidden.status, hidden.body.syncedToGate],
      [200, 'sending'],
      JSON.stringify(hidden.body),
    );
    const job = await endedJob(call, cookie, G);
    assert.deepStrictEqual(
      [job.what, job.state, job.error ?? null],
      ['send', 'done', null],
      JSON.stringify(job.log),
    );
    assert.deepStrictEqual(
      [resOf(boardBuffers(board), '101').cards, resOf(boardBuffers(board), '101').hidden],
      [['00508', '00777'], true],
    );
  }),
);

test(
  'server: a scheduled send whose gate record changed while it waited for the gate is skipped with a note, and nothing is sent',
  { timeout: 60000 },
  withServer(async ({ app, store, call, dks }) => {
    const { phone, G, cookie, board, sch } = await portalGateWithUnsentCard(store, call, dks);
    const sent = { ...board };
    // The gate is held as a relay call holds it; the scheduled run reads the gate record, then the working copy's status
    // (its last query before it waits for the gate), and waits.
    const record = {
      ...must(await dk.getGate(store, phone)),
      role: 'admin' as const,
      actor: 'alice',
      user: 'dksuser',
      password: 'dks-secret',
      dir: '',
    };
    const { promise: finished, resolve: finish } = Promise.withResolvers<void>();
    const { promise: claimed, resolve: onClaim } = Promise.withResolvers<void>();
    const holding = app.modules.jobs.withAccount(record, () => {
      onClaim();
      return finished;
    });
    await claimed;
    const query = store.db.query.bind(store.db);
    try {
      const waiting = new Promise<void>((resolve) => {
        store.db.query = (async (sql: string, params?: unknown[]) => {
          const result = await query(sql, params);
          if (/^SELECT key, value FROM gate_settings WHERE phone = \$1$/.test(sql))
            setImmediate(resolve);
          return result;
        }) as typeof store.db.query;
      });
      assert.strictEqual(
        (await call('POST', `${G}/schedules/${sch.id}/run`, { cookie, body: {} })).status,
        202,
      );
      await waiting;
      store.db.query = query;
      await dk.updateGateLogin(store, phone, { masterCode: '9999' });
    } finally {
      store.db.query = query;
      finish();
      await holding;
    }
    const run = await finishedRun(store, phone, sch.id);
    assert.deepStrictEqual(
      [run.lastResult, run.lastError],
      [
        'done',
        "Send skipped: the gate's connection or board profile changed while the schedule ran",
      ],
    );
    assert.strictEqual(await sendEventCount(store, phone), 0);
    assert.notStrictEqual((await call('GET', `${G}/job`, { cookie })).body.what, 'send');
    assert.ok(
      (['names.bin', 'phone.bin', 'cards.bin'] as const).every(
        (name) => board[name] === sent[name],
      ),
      'nothing reached the board',
    );
  }),
);

test(
  'server: a portal auto-send given the gate record before a Gate login save changed it starts no send, and the admins are emailed',
  { timeout: 60000 },
  withServer(
    async ({ store, call, dks }) => {
      const { phone, G, cookie, board, hide } = await portalGateWithUnsentCard(store, call, dks);
      const sent = { ...board };
      const emails = async () =>
        (await dk.listEmails(store, { phone }))
          .filter((e) => e.subject.includes('Resident updated directory visibility'))
          .map((e) => e.to);
      assert.deepStrictEqual(await emails(), []);
      // The master code is saved right after the portal request has read the gate.
      const gateRead = /^SELECT \* FROM managed_gates WHERE phone = \$1 AND verified = true$/;
      const query = store.db.query.bind(store.db);
      let armed = true;
      store.db.query = (async (sql: string, params?: unknown[]) => {
        if (armed && gateRead.test(sql)) {
          armed = false;
          const result = await query(sql, params);
          await dk.updateGateLogin(store, phone, { masterCode: '9999' });
          return result;
        }
        return query(sql, params);
      }) as typeof store.db.query;
      let hidden: CallResponse;
      try {
        hidden = await hide();
      } finally {
        store.db.query = query;
      }
      assert.deepStrictEqual(
        [hidden.status, hidden.body.syncedToGate],
        [200, false],
        JSON.stringify(hidden.body),
      );
      assert.notStrictEqual((await call('GET', `${G}/job`, { cookie })).body.what, 'send');
      assert.strictEqual(await sendEventCount(store, phone), 0);
      assert.ok(
        (['names.bin', 'phone.bin', 'cards.bin'] as const).every(
          (name) => board[name] === sent[name],
        ),
        'nothing reached the board',
      );
      assert.deepStrictEqual(await emails(), ['ops@example.com']);
    },
    { email: { from: 'noreply@example.com' } },
    { mailer: { sendMail: async () => {} } },
  ),
);

test(
  'server: edits saved while a send uploads that put the working copy back at the base exactly stay unsent after the send, and the working copy is not refreshed to the board',
  { timeout: 60000 },
  withServer(async ({ store, call, dks }) => {
    const { phone, G, cookie, board } = await gateWithUnsentCard(store, call, dks);
    // A first send makes the base exactly what the app builds, so that an edit undone by hand gives the base's bytes back.
    assert.strictEqual(
      (await call('POST', `${G}/send`, { cookie, body: { confirm: true } })).status,
      202,
    );
    assert.strictEqual((await endedJob(call, cookie, G)).state, 'done');
    assert.strictEqual((await dk.cacheStatus(store, phone)).edited, false);
    assert.strictEqual(
      (await call('PUT', `${G}/residents/102`, { cookie, body: { entryCode: '4321' } })).status,
      200,
    );
    let backAtBase: boolean | null = null;
    dks.onUpload(async () => {
      if (backAtBase !== null) return;
      assert.strictEqual(
        (await call('PUT', `${G}/residents/102`, { cookie, body: { entryCode: '5678' } })).status,
        200,
      );
      backAtBase = !(await dk.cacheStatus(store, phone)).edited;
    });
    let job: Record<string, unknown>;
    try {
      assert.strictEqual(
        (await call('POST', `${G}/send`, { cookie, body: { confirm: true } })).status,
        202,
      );
      job = await endedJob(call, cookie, G);
    } finally {
      dks.onUpload(null);
    }
    assert.strictEqual(
      backAtBase,
      true,
      "the working copy was back at the base's bytes when the check pull landed",
    );
    assert.deepStrictEqual([job.state, job.error ?? null], ['done', null], JSON.stringify(job.log));
    assert.strictEqual(
      resOf(boardBuffers(board), '102').entryCode,
      '4321',
      'the board took the send',
    );
    assert.strictEqual(
      resOf(await baseBoard(store), '102').entryCode,
      '4321',
      'the base is what the board holds',
    );
    assert.strictEqual(resOf(await working(store), '102').entryCode, '5678');
    assert.strictEqual((await dk.cacheStatus(store, phone)).edited, true);
    assert.deepStrictEqual(
      ((await call('GET', `${G}/send`, { cookie })).body.changes as ChangeRow[]).map(
        (row) => row.label,
      ),
      ['Vendor 102 (ACME Deliveries)'],
    );
    assert.strictEqual(
      pullLine(job as { log: string[] }),
      'Working copy updated from this pull: 0 changes from the gate taken, 1 unsent change kept on top',
      JSON.stringify(job.log),
    );
  }),
);

test(
  'A-3: PUT /residents/:code treats null securityLevel and elevatorRef as absent',
  withServer(async ({ store, call }) => {
    await dk.createUser(store, {
      username: 'alice',
      password: PW,
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.registerGate(store, GATE_A, 'alice');
    await pullInto(store);
    const cookie = await signIn(call, 'alice', PW);
    const G = `/api/gates/${GATE_A.phoneNumber}`;

    assert.strictEqual(
      (
        await call('PUT', `${G}/residents/101`, {
          cookie,
          body: { securityLevel: 5, elevatorRef: 3 },
        })
      ).status,
      200,
    );
    assert.strictEqual(
      (
        await call('PUT', `${G}/residents/101`, {
          cookie,
          body: { securityLevel: null, elevatorRef: null },
        })
      ).status,
      200,
    );
    const after = await call('GET', `${G}/residents/101`, { cookie });
    assert.strictEqual(after.status, 200);
    assert.strictEqual(after.body.securityLevel, 5);
    assert.strictEqual(after.body.elevatorRef, 3);
  }),
);

test(
  'resident portal reroll-code, visibility toggle, and PUT /api/me phone sync preserve shown-without-phone and hidden states',
  withServer(async ({ store, call }) => {
    await dk.createUser(store, {
      username: 'alice',
      password: PW,
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.registerGate(store, GATE_A, 'alice');
    const raw = syntheticGate();
    Buffer.from([1, 2, 3, 4]).copy(raw.names, 0);
    // Seed 101 as shown (0x20) on the gate WITHOUT a phone number, and add 103 as hidden (0x00) without a phone.
    raw.phone.fill(0xff, 2, 6);
    const off103 = 0xf80 + 40;
    raw.names.write('Hidden, U'.padEnd(15, ' '), off103, 15, 'latin1');
    raw.names[off103 + 15] = 0x00;
    raw.names.write(' 103', off103 + 16, 4, 'latin1');
    raw.phone.set([0xf1, 0x03, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01, 0xff], 20);
    const board = dk.tidyBoard(raw);
    await pullInto(store, board);

    const cookie = await signIn(call, 'alice', PW);
    const G = `/api/gates/${GATE_A.phoneNumber}`;
    assert.strictEqual(
      (
        await call('PUT', `${G}/prefs`, {
          cookie,
          body: { residentPortal: { enabled: true } },
        })
      ).status,
      200,
    );

    // Bind unit 101 (shown without phone) and unit 103 (hidden without phone) to separate portal accounts.
    const bind101 = await call('PUT', `${G}/residents/101`, {
      cookie,
      body: { email: 'shown101@unit.test', portalEnabled: true },
    });
    assert.strictEqual(bind101.status, 200, JSON.stringify(bind101.body));
    await dk.acceptInvite(store, (bind101.body.portal as PortalInfo).inviteUsername, PW);
    const cookie101 = await signIn(call, 'shown101@unit.test', PW);

    const bind103 = await call('PUT', `${G}/residents/103`, {
      cookie,
      body: { email: 'hidden103@unit.test', portalEnabled: true },
    });
    assert.strictEqual(bind103.status, 200, JSON.stringify(bind103.body));
    await dk.acceptInvite(store, (bind103.body.portal as PortalInfo).inviteUsername, PW);
    const cookie103 = await signIn(call, 'hidden103@unit.test', PW);

    // Binding email alone did not alter names.bin or clear 101's 0x20 shown flag.
    const beforeReroll = await working(store);
    assert.strictEqual(resOf(beforeReroll, '101').hidden, false);
    assert.ok(beforeReroll.names.equals(board.names));

    // 1. Portal reroll-code (web/routes/portal.ts:665) keeps 101 shown and names.bin byte-identical.
    const reroll = await call('POST', `/api/portal/gates/${GATE_A.phoneNumber}/reroll-code`, {
      cookie: cookie101,
      body: {},
    });
    assert.strictEqual(reroll.status, 200, JSON.stringify(reroll.body));
    const afterReroll = await working(store);
    assert.strictEqual(resOf(afterReroll, '101').hidden, false);
    assert.ok(afterReroll.names.equals(beforeReroll.names));

    // 2. Portal visibility toggle (web/routes/portal.ts:735): explicit hidden: true hides 101.
    const hide101 = await call('POST', `/api/portal/gates/${GATE_A.phoneNumber}/visibility`, {
      cookie: cookie101,
      body: { hidden: true },
    });
    assert.strictEqual(hide101.status, 200, JSON.stringify(hide101.body));
    assert.strictEqual(resOf(await working(store), '101').hidden, true);

    // Explicit hidden: false on hidden-without-phone 103 is refused with 409 and keeps 103 hidden.
    const show103NoPhone = await call(
      'POST',
      `/api/portal/gates/${GATE_A.phoneNumber}/visibility`,
      {
        cookie: cookie103,
        body: { hidden: false },
      },
    );
    assert.strictEqual(show103NoPhone.status, 409, JSON.stringify(show103NoPhone.body));
    assert.strictEqual(resOf(await working(store), '103').hidden, true);

    // 3. Account phone sync (web/routes/account.ts:221): adding a phone keeps hidden 103 hidden until explicitly shown.
    const syncPhone103 = await call('PUT', '/api/me', {
      cookie: cookie103,
      body: { phone: '(214) 555-0188' },
    });
    assert.strictEqual(syncPhone103.status, 200, JSON.stringify(syncPhone103.body));
    const afterSync103 = await working(store);
    assert.strictEqual(resOf(afterSync103, '103').phone, '555-0188');
    assert.strictEqual(resOf(afterSync103, '103').hidden, true);

    // Once 103 has a phone, explicit hidden: false shows them.
    const show103WithPhone = await call(
      'POST',
      `/api/portal/gates/${GATE_A.phoneNumber}/visibility`,
      {
        cookie: cookie103,
        body: { hidden: false },
      },
    );
    assert.strictEqual(show103WithPhone.status, 200, JSON.stringify(show103WithPhone.body));
    assert.strictEqual(resOf(await working(store), '103').hidden, false);
  }),
);
