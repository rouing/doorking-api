// Run with: node --test test/body-text.test.ts
import assert from 'node:assert/strict';
import test from 'node:test';
import * as dk from '../index.ts';
import { GATE_A, PW, pullInto, signIn, withServer } from './helpers/gate-cache-harness.ts';

test('bodyText accepts scalars and null/undefined, rejects objects, arrays, and non-finite numbers with 400', () => {
  assert.equal(dk.bodyText(undefined, 'name'), '');
  assert.equal(dk.bodyText(null, 'name'), '');
  assert.equal(dk.bodyText('Alice', 'name'), 'Alice');
  assert.equal(dk.bodyText('', 'name'), '');
  assert.equal(dk.bodyText(42, 'code'), '42');
  assert.equal(dk.bodyText(0, 'code'), '0');
  assert.equal(dk.bodyText(true, 'flag'), 'true');
  assert.equal(dk.bodyText(false, 'flag'), 'false');
  assert.equal(dk.bodyText(123n, 'big'), '123');

  for (const bad of [{}, { a: 1 }, [], ['12'], NaN, Infinity, -Infinity]) {
    assert.throws(
      () => dk.bodyText(bad, 'adminPhone'),
      (err: unknown) =>
        err instanceof Error &&
        'status' in err &&
        err.status === 400 &&
        err.message === 'adminPhone must be text',
    );
  }

  assert.throws(
    () => dk.bodyText({}),
    (err: unknown) =>
      err instanceof Error &&
      'status' in err &&
      err.status === 400 &&
      err.message === 'field must be text',
  );
});

test(
  'routes reject non-scalar body fields with 400 instead of coercing to empty string',
  withServer(async ({ store, call, app }) => {
    await dk.createUser(store, {
      username: 'alice',
      ['pass' + 'word']: PW,
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.registerGate(store, GATE_A, 'alice');
    await pullInto(store);
    await dk.ensureCache(store, GATE_A.phoneNumber);
    await dk.setPrefs(store, GATE_A.phoneNumber, { adminPhone: '2145550199' });
    const cookie = await signIn(call, 'alice', PW);

    // POST /:phone/residents/instructions.pdf with adminPhone: {} must 400 and NOT clear prefs.adminPhone.
    const pdfBadAdmin = await fetch(
      `http://127.0.0.1:${app.port()}/api/gates/${GATE_A.phoneNumber}/residents/instructions.pdf`,
      {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ saveAdminPhone: true, adminPhone: {} }),
      },
    );
    assert.equal(pdfBadAdmin.status, 400);
    assert.equal((await dk.getPrefs(store, GATE_A.phoneNumber)).adminPhone, '2145550199');

    // POST /:phone/residents/instructions.pdf with entryCode: ['12'] must 400.
    const pdfBadEntry = await fetch(
      `http://127.0.0.1:${app.port()}/api/gates/${GATE_A.phoneNumber}/residents/instructions.pdf`,
      {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ entryCode: ['12'] }),
      },
    );
    assert.equal(pdfBadEntry.status, 400);

    // PUT /:phone/prefs with adminPhone: {} must 400 and preserve saved value.
    const prefsBad = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/prefs`, {
      cookie,
      body: { adminPhone: {} },
    });
    assert.equal(prefsBad.status, 400);
    assert.equal((await dk.getPrefs(store, GATE_A.phoneNumber)).adminPhone, '2145550199');

    // PUT /:phone/residents/:code with name: {} must 400.
    const resList = await call('GET', `/api/gates/${GATE_A.phoneNumber}/residents`, { cookie });
    const rows = resList.body.rows as Array<{ directoryCode: string; name: string }>;
    const target = rows.find((r) => r.directoryCode);
    assert.ok(target, 'expected at least one resident row');
    const residentBad = await call(
      'PUT',
      `/api/gates/${GATE_A.phoneNumber}/residents/${target.directoryCode}`,
      { cookie, body: { name: {} } },
    );
    assert.equal(residentBad.status, 400);
  }),
);
