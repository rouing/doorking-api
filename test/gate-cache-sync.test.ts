// Run with: node --test test/gate-cache-sync.test.ts
import test from 'node:test';
import assert from 'node:assert';
import crypto from 'node:crypto';
import path from 'node:path';
import * as dk from '../index.ts';
import {
  withDir,
  TEST_DB,
  dropStore,
  withStore,
  T1,
  PW,
  GATE_A,
  syntheticGate,
  PHONE,
  seedGate,
  pullInto,
  working,
  saveWorking,
  withServer,
  signIn,
  gateLoginAs,
  trackerGate,
  blankTenGate,
  shortTenGate,
  filesOf,
  baseModes,
  workingMode,
  phoneOf101,
  endedJob,
  boardBuffers,
  residentOn,
  pullLine,
  baseBoard,
  type TestCall,
  type FakeDks,
} from './helpers/gate-cache-harness.ts';
import { holdAfterLoads, watchPhoneQueueWait } from './helpers/hold-query.ts';
import { must, assertDefined } from './helpers/assert.ts';

interface AreaCodeGate {
  names: Buffer;
  phone: Buffer;
  cards: Buffer;
  areaCodeMode: dk.AreaCodeMode;
}
type BoardFileName = 'names.bin' | 'phone.bin' | 'cards.bin';
type BoardFileMap = Record<BoardFileName, Buffer>;
interface SettingField {
  key: string;
  value?: unknown;
  requires?: string;
}
interface ChangeField {
  field: string;
  fieldKey?: string;
  from?: string;
  to?: string;
}
interface ChangeRow {
  key: string;
  label?: string;
  change?: string;
  fields: ChangeField[];
}
interface EditItem {
  code?: string;
  [k: string]: unknown;
}
interface UploadCtx {
  cookie: string;
  G: string;
  phone: string;
  board: BoardFileMap;
}
interface SentUpload extends UploadCtx {
  job: Record<string, unknown>;
}
const tenGate = (): AreaCodeGate => ({ ...blankTenGate(), areaCodeMode: 10 });
const fieldList = (body: Record<string, unknown>): SettingField[] =>
  Array.isArray(body.fields) ? (body.fields as SettingField[]) : [];
const changeList = (body: Record<string, unknown>): ChangeRow[] =>
  Array.isArray(body.changes) ? (body.changes as ChangeRow[]) : [];
const blockerList = (body: Record<string, unknown>): dk.SendBlocker[] =>
  Array.isArray(body.sendBlockers) ? (body.sendBlockers as dk.SendBlocker[]) : [];
const isCode =
  (code: string) =>
  (err: unknown): boolean =>
    typeof err === 'object' && err !== null && 'code' in err && err.code === code;
const isStatus =
  (status: number) =>
  (err: unknown): boolean =>
    typeof err === 'object' && err !== null && 'status' in err && err.status === status;
const layoutAreaCodeMode = (ev: Record<string, unknown> | null): unknown => {
  const values = ev && typeof ev.values === 'object' && ev.values !== null ? ev.values : null;
  const layout =
    values && 'layout' in values && typeof values.layout === 'object' && values.layout !== null
      ? values.layout
      : null;
  return layout && 'areaCodeMode' in layout ? layout.areaCodeMode : undefined;
};
const jobLog = (job: Record<string, unknown>): string[] =>
  Array.isArray(job.log) ? job.log.map(String) : [];
const asJob = (job: Record<string, unknown>) => ({ log: jobLog(job) });

test(
  'area-code mode: schema.sql replays on a database without the two columns, and again',
  withDir(async (dir) => {
    const keyFile = path.join(dir, 'key');
    const schema = `t_${crypto.randomBytes(6).toString('hex')}`;
    let store = await dk.openStore({ connection: TEST_DB, keyFile, schema });
    try {
      await seedGate(store);
      await store.db.query('ALTER TABLE gate_files DROP COLUMN area_code_mode');
      await store.db.query('ALTER TABLE gate_pull_archive DROP COLUMN area_code_mode');
      await store.db.query(
        `INSERT INTO gate_files (phone, copy, name, data, saved_at) VALUES ($1, 'base', 'names.bin', $2, $3)`,
        [PHONE, Buffer.alloc(4), T1],
      );
      await store.db.query(
        `INSERT INTO gate_pull_archive (phone, system_family, pulled_at, actor, hash, residents_count, cards_count)
      VALUES ($1, 'series30', $2, 'test', 'h', 0, 0)`,
        [PHONE, T1],
      );
      await store.db.query('DELETE FROM schema_migrations WHERE version = 3');
      await dk.closeStore(store);
      store = await dk.openStore({ connection: TEST_DB, keyFile, schema });
      await dk.closeStore(store);
      store = await dk.openStore({ connection: TEST_DB, keyFile, schema });
      const columns = await dk.all(
        store,
        `SELECT table_name, data_type, is_nullable, column_default FROM information_schema.columns
      WHERE table_schema = $1 AND column_name = 'area_code_mode' AND table_name IN ('gate_files', 'gate_pull_archive') ORDER BY table_name`,
        [schema],
      );
      assert.deepStrictEqual(columns, [
        {
          table_name: 'gate_files',
          data_type: 'integer',
          is_nullable: 'YES',
          column_default: null,
        },
        {
          table_name: 'gate_pull_archive',
          data_type: 'integer',
          is_nullable: 'YES',
          column_default: null,
        },
      ]);
      const checks = await dk.all<{ conname: string }>(
        store,
        `SELECT conname FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace
      WHERE n.nspname = $1 AND conname LIKE '%area_code_mode_check' ORDER BY conname`,
        [schema],
      );
      assert.deepStrictEqual(
        checks.map((c) => c.conname),
        ['gate_files_area_code_mode_check', 'gate_pull_archive_area_code_mode_check'],
      );
      // Existing gate_files rows stay NULL; Series-30 pull archive rows backfill to 10 when working/files modes are absent.
      assert.deepStrictEqual(
        (
          await dk.all<{ area_code_mode: number | null }>(
            store,
            'SELECT area_code_mode FROM gate_files',
          )
        ).map((r) => r.area_code_mode),
        [null],
      );
      assert.deepStrictEqual(
        (
          await dk.all<{ area_code_mode: number | null }>(
            store,
            'SELECT area_code_mode FROM gate_pull_archive',
          )
        ).map((r) => r.area_code_mode),
        [10],
      );
      await assert.rejects(
        () => store.db.query('UPDATE gate_files SET area_code_mode = 7 WHERE phone = $1', [PHONE]),
        isCode('23514'),
      );
      await assert.rejects(
        () => store.db.query('UPDATE gate_pull_archive SET area_code_mode = 0'),
        isCode('23514'),
      );
    } finally {
      await dropStore(store);
    }
  }),
);

test(
  'area-code mode: a base with no recorded mode is read as before',
  withStore(async (store) => {
    await pullInto(store);
    await store.db.query('UPDATE gate_files SET area_code_mode = NULL');
    const files = await dk.readCacheFiles(store, PHONE);
    assert.deepStrictEqual(
      [must(files['names.bin']).baseMode, must(files['names.bin']).mode],
      [null, 255],
    );
    const synth = syntheticGate();
    for (const n of ['names', 'phone', 'cards'] as const)
      assert.ok(must(files[`${n}.bin`]).data.equals(synth[n]), `${n}.bin is built as before`);
    assert.strictEqual(must(await dk.readBaseFiles(store, PHONE)).mode, null);
    assert.strictEqual((await dk.cacheStatus(store, PHONE)).edited, false);
    // A 10-over-IP base with a code in its 10 table and no recorded mode is detected as 10 mode.
    const ten = tenGate();
    ten.names.set([0xf2, 0x14], 0x44);
    ten.phone[2] = 0x05; // 101 uses area code index 0
    await pullInto(store, ten);
    await store.db.query('UPDATE gate_files SET area_code_mode = NULL');
    const row = must(
      dk.residentRows(await working(store)).rows.find((r) => r.directoryCode === '101'),
    );
    assert.deepStrictEqual([row.areaCode, row.phone], ['214', '555-0101']);
  }),
);

test(
  'area-code mode: a pull records its mode on the base and the working copy; edits, resolve, reset and ensureCache keep it',
  withStore(async (store) => {
    const ten = tenGate();
    assert.strictEqual((await pullInto(store, ten)).outcome, 'new');
    assert.deepStrictEqual([await baseModes(store), await workingMode(store)], [[10], 10]);
    const files = await dk.readCacheFiles(store, PHONE);
    assert.deepStrictEqual(
      [
        must(files['names.bin']).mode,
        must(files['names.bin']).baseMode,
        must(files['cards.bin']).baseMode,
      ],
      [10, 10, 10],
    );
    assert.deepStrictEqual(await dk.readBaseFiles(store, PHONE).then((b) => must(b).mode), 10);
    assert.strictEqual(await phoneOf101(store), '555-0101', 'phone records read as 10-mode BCD');
    // An edit keeps the mode of the working copy; the new number is stored as BCD.
    await saveWorking(
      store,
      dk.applyResidentEdit(await working(store), { directoryCode: '101', phone: '5550199' }),
    );
    assert.strictEqual(await workingMode(store), 10);
    assert.strictEqual((await working(store)).phone.subarray(2, 6).toString('hex'), 'f5550199');
    assert.strictEqual((await dk.prepareSend(store, PHONE)).mode, 10);
    // A conflict taken from the gate is saved in the working copy's mode.
    const gate = dk.applyResidentEdit(ten, { directoryCode: '101', phone: '5550111' });
    const pulled = await pullInto(store, gate);
    assert.deepStrictEqual(
      [pulled.outcome, pulled.conflicts.map((c) => c.key)],
      ['rebased', ['101']],
    );
    await dk.resolveConflict(store, PHONE, { kind: 'resident', key: '101', choice: 'gate' });
    assert.deepStrictEqual([await workingMode(store), await phoneOf101(store)], [10, '555-0111']);
    // A working copy in another mode (here converted to 255) goes back to the base's mode on "Reset to gate".
    const converted = dk.convertAreaCodeMode(await working(store), 255);
    await saveWorking(store, converted);
    assert.deepStrictEqual([await baseModes(store), await workingMode(store)], [[10], 255]);
    await dk.resetCache(store, PHONE);
    assert.deepStrictEqual([await baseModes(store), await workingMode(store)], [[10], 10]);
    // ensureCache makes a missing working copy in the base's mode.
    await dk.deleteWorkingState(store, PHONE);
    await dk.ensureCache(store, PHONE);
    assert.deepStrictEqual([await baseModes(store), await workingMode(store)], [[10], 10]);
    // A pull with other bytes and no unsent changes rebuilds the working copy in the pull's mode.
    const refreshed = await dk.applyPull(
      store,
      PHONE,
      filesOf(dk.applyResidentEdit(syntheticGate(), { directoryCode: '101', name: 'Smith, Jo' })),
      255,
    );
    assert.strictEqual(refreshed.outcome, 'refreshed');
    assert.deepStrictEqual([await baseModes(store), await workingMode(store)], [[255], 255]);
    // replaceBase records the mode it is given.
    await dk.replaceBase(store, PHONE, filesOf(ten), 10);
    assert.deepStrictEqual([await baseModes(store), await workingMode(store)], [[10], 10]);
  }),
);

test(
  'area-code mode: after a send the working copy is "still what was sent" only in the mode that was sent',
  withStore(async (store) => {
    await pullInto(store, tenGate());
    await saveWorking(
      store,
      dk.applyResidentEdit(await working(store), { directoryCode: '101', name: 'Smith, Joan' }),
    );
    const sent = await dk.prepareSend(store, PHONE);
    assert.strictEqual(sent.mode, 10);
    assert.strictEqual(
      (await dk.acceptSentPull(store, PHONE, { ...sent.files }, 10, sent.files, 255)) !== null,
      true,
      'another mode: applied as a pull',
    );
    await saveWorking(
      store,
      dk.applyResidentEdit(await working(store), { directoryCode: '101', name: 'Smith, Jane' }),
    );
    const again = await dk.prepareSend(store, PHONE);
    assert.strictEqual(
      await dk.acceptSentPull(store, PHONE, { ...again.files }, 10, again.files, again.mode),
      null,
    );
    assert.deepStrictEqual(
      [
        await baseModes(store),
        await workingMode(store),
        (await dk.cacheStatus(store, PHONE)).edited,
      ],
      [[10], 10, false],
    );
  }),
);

test(
  'area-code mode: a pending 255-to-10 conversion keeps base 255 and working copy 10, also through an unchanged pull',
  withStore(async (store) => {
    const gate = dk.applyResidentEdit(syntheticGate(), {
      directoryCode: '101',
      areaCode: '214',
      phone: '5550101',
    });
    await pullInto(store, gate);
    await saveWorking(store, dk.convertAreaCodeMode(await working(store), 10));
    assert.deepStrictEqual([await baseModes(store), await workingMode(store)], [[255], 10]);
    const files = await dk.readCacheFiles(store, PHONE);
    assert.deepStrictEqual(
      [
        must(files['names.bin']).mode,
        must(files['names.bin']).baseMode,
        must(files['names.bin']).data.length,
      ],
      [10, 255, 64000],
    );
    assert.strictEqual((await dk.prepareSend(store, PHONE)).mode, 10);
    const r = await pullInto(store, gate);
    assert.strictEqual(r.outcome, 'unchanged');
    assert.deepStrictEqual(
      [await baseModes(store), await workingMode(store), r.status.edited],
      [[255], 10, true],
    );
  }),
);

test(
  'prepareSend: a send-shape function changes the files sent and their maps, and storedFiles stay as stored',
  withStore(async (store) => {
    await pullInto(store);
    await saveWorking(store, dk.convertAreaCodeMode(await working(store), 10));
    const plain = await dk.prepareSend(store, PHONE);
    assert.strictEqual(
      plain.storedFiles['names.bin'],
      plain.files['names.bin'],
      'the same buffers without a function',
    );
    const seen: string[] = [];
    const cut = await dk.prepareSend(store, PHONE, (name, bytes, copy, mode) => {
      seen.push(`${name} ${copy} ${mode}`);
      return name === 'names.bin' && copy === 'working'
        ? dk.namesFromWire(bytes, dk.NAMES_10_LENGTH)
        : bytes;
    });
    assert.deepStrictEqual(seen.filter((x) => x.startsWith('names.bin')).sort(), [
      'names.bin base 255',
      'names.bin working 10',
    ]);
    assert.deepStrictEqual(
      [
        must(cut.files['names.bin']).length,
        must(cut.storedFiles['names.bin']).length,
        must(cut.maps['names.bin']).length,
        cut.mode,
      ],
      [dk.NAMES_10_LENGTH, 64000, Math.ceil(dk.NAMES_10_LENGTH / 128), 10],
    );
    assert.ok(must(cut.storedFiles['names.bin']).equals(must(plain.files['names.bin'])));
  }),
);

test(
  'area-code mode: 10 to 255 to 10 on a 63,104-byte base saves and ends at 63,104 bytes',
  withServer(async ({ store, call }) => {
    await dk.createUser(store, {
      username: 'alice',
      ['pass' + 'word']: PW,
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.registerGate(store, GATE_A, 'alice');
    const G = `/api/gates/${GATE_A.phoneNumber}`;
    const gate: AreaCodeGate = { ...shortTenGate(), areaCodeMode: 10 };
    Buffer.from([1, 2, 3, 4]).copy(gate.names, 0); // the master code saved with the login
    assert.strictEqual(gate.names.length, dk.NAMES_10_LENGTH);
    await dk.applyPull(store, GATE_A.phoneNumber, filesOf(gate), 10);
    const cookie = await signIn(call, 'alice', PW);
    const prefs = (areaCodes: string) =>
      call('PUT', `${G}/prefs`, { cookie, body: { gateConfig: { areaCodes } } });
    assert.strictEqual((await prefs('255 Area Codes')).status, 200);
    assert.deepStrictEqual(
      [(await working(store)).names.length, await workingMode(store)],
      [64000, 255],
    );
    // The 64,000-byte result of the conversion back would not rebuild from the 63,104-byte base: PUT prefs stores it
    // in the base's length.
    const wire = dk.convertAreaCodeMode(await working(store), 10);
    assert.strictEqual(wire.names.length, 64000);
    await assert.rejects(() => saveWorking(store, wire), isStatus(409));
    assert.strictEqual((await prefs('10 Area Codes')).status, 200);
    const back = await working(store);
    assert.deepStrictEqual(
      [back.names.length, back.areaCodeMode, (await dk.cacheStatus(store, PHONE)).edited],
      [dk.NAMES_10_LENGTH, 10, false],
    );
    assert.ok(back.names.equals(gate.names) && back.phone.equals(gate.phone));
  }),
);

test(
  'area-code mode: a conversion that changes no byte stores the mode, and History, revert and a failed save follow it',
  withServer(async ({ store, call }) => {
    await dk.createUser(store, {
      username: 'alice',
      ['pass' + 'word']: PW,
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.registerGate(store, GATE_A, 'alice');
    const G = `/api/gates/${GATE_A.phoneNumber}`;
    // Both area-code tables blank and no phone number: the same bytes in both modes.
    const gate = syntheticGate();
    gate.phone.fill(0xff, 2, 6);
    Buffer.from([1, 2, 3, 4]).copy(gate.names, 0); // the master code saved with the login
    await dk.applyPull(store, GATE_A.phoneNumber, filesOf(gate), 255);
    const cookie = await signIn(call, 'alice', PW);
    const prefs = (areaCodes: string) =>
      call('PUT', `${G}/prefs`, { cookie, body: { gateConfig: { areaCodes } } });
    const modes = async () => [
      await baseModes(store, GATE_A.phoneNumber),
      await workingMode(store, GATE_A.phoneNumber),
    ];
    const setting = async () =>
      (await dk.getPrefs(store, GATE_A.phoneNumber)).gateConfig?.areaCodes;
    const before = await setting();
    assert.strictEqual((await prefs('10 Area Codes')).status, 200);
    assert.strictEqual(await setting(), '10 Area Codes');
    const converted = await working(store);
    assert.ok(
      converted.names.equals(gate.names) && converted.phone.equals(gate.phone),
      'no byte changed',
    );
    assert.deepStrictEqual(
      [await modes(), (await dk.cacheStatus(store, PHONE)).edited],
      [[[255], 10], false],
    );
    const [conversion] = await dk.listHistory(store, GATE_A.phoneNumber);
    assertDefined(conversion);
    assert.deepStrictEqual(
      layoutAreaCodeMode((await dk.historyEvent(store, GATE_A.phoneNumber, conversion.id)).event),
      [255, 10],
    );
    // A revert puts the mode and the setting back.
    assert.strictEqual(
      (await call('POST', `${G}/history/${conversion.id}/revert`, { cookie, body: {} })).status,
      200,
    );
    assert.deepStrictEqual([await modes(), await setting()], [[[255], 255], before]);
    // Converted again, a phone number added next is stored as 10-mode BCD.
    assert.strictEqual((await prefs('10 Area Codes')).status, 200);
    assert.strictEqual(
      (await call('PUT', `${G}/residents/101`, { cookie, body: { phone: '5550123' } })).status,
      200,
    );
    assert.strictEqual((await working(store)).phone.subarray(2, 6).toString('hex'), 'f5550123');
    // A failed prefs save puts the mode back.
    await store.db.query(
      `CREATE FUNCTION refuse_prefs() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'prefs refused'; END $$`,
    );
    await store.db.query(
      'CREATE TRIGGER refuse_prefs BEFORE INSERT OR UPDATE ON prefs FOR EACH ROW EXECUTE FUNCTION refuse_prefs()',
    );
    assert.strictEqual((await prefs('255 Area Codes')).status, 500);
    assert.deepStrictEqual(await modes(), [[255], 10]);
    assert.strictEqual((await working(store)).phone.subarray(2, 6).toString('hex'), 'f5550123');
  }),
);

test(
  'area-code mode: a rebase with both tables blank keeps the unsent changes and reads the pull in its recorded mode',
  withStore(async (store) => {
    const ten = tenGate();
    await pullInto(store, ten);
    await saveWorking(
      store,
      dk.applyResidentEdit(await working(store), { directoryCode: '102', name: 'ACME Freight' }),
    );
    const gate = dk.applyResidentEdit(ten, { directoryCode: '101', name: 'Smith, John' });
    const mode = await dk.pulledAreaCodeMode(store, PHONE, filesOf(gate), { configured: 255 });
    assert.strictEqual(mode, 10, "the base's recorded mode, not the setting");
    const r = await dk.applyPull(store, PHONE, filesOf(gate), mode);
    assert.deepStrictEqual([r.outcome, r.kept, r.fromGate], ['rebased', 1, 1]);
    const rows = dk.residentRows(await working(store)).rows;
    assert.deepStrictEqual(
      rows.slice(0, 2).map((x) => x.name),
      ['Smith, John', 'ACME Freight'],
    );
    assert.deepStrictEqual(
      [must(rows[0]).phone, await baseModes(store), await workingMode(store)],
      ['555-0101', [10], 10],
    );
  }),
);

test(
  "area-code mode: archivePull skips only a pull with the newest row's bytes and mode; a restore uses the archived mode",
  withStore(async (store) => {
    await seedGate(store);
    const ten = filesOf(blankTenGate());
    const first = await dk.archivePull(store, PHONE, ten, { actor: 'test', mode: 10 });
    assert.ok(first);
    assert.strictEqual(
      await dk.archivePull(store, PHONE, ten, { actor: 'test', mode: 10 }),
      null,
      'same bytes, same mode',
    );
    const other = await dk.archivePull(store, PHONE, ten, { actor: 'test', mode: 255 });
    assert.ok(other, 'same bytes, another mode: a new row');
    await store.db.query('UPDATE gate_pull_archive SET area_code_mode = NULL WHERE id = $1', [
      other.id,
    ]);
    const filled = await dk.archivePull(store, PHONE, ten, { actor: 'test', mode: 255 });
    assert.ok(filled, 'the newest row has no mode: a new row');
    assert.deepStrictEqual(
      (
        await dk.all<{ area_code_mode: number | null }>(
          store,
          'SELECT area_code_mode FROM gate_pull_archive ORDER BY id',
        )
      ).map((r) => r.area_code_mode),
      [10, null, 255],
    );
    assert.deepStrictEqual(
      [
        must(await dk.readPullArchive(store, PHONE, first.id)).mode,
        must(await dk.readPullArchive(store, PHONE, other.id)).mode,
      ],
      [10, null],
    );
  }),
);

test(
  'area-code mode: an unchanged pull records its mode on a base that had none',
  withStore(async (store) => {
    await pullInto(store);
    await store.db.query('UPDATE gate_files SET area_code_mode = NULL');
    assert.strictEqual((await pullInto(store)).outcome, 'unchanged');
    assert.deepStrictEqual([await baseModes(store), await workingMode(store)], [[255], 255]);
  }),
);

test(
  "area-code mode: a pull with the base's bytes and another mode is refreshed, or drops unsent changes",
  withStore(async (store) => {
    // Blank tables and no phone number: the same bytes in both modes. The base was stored before modes were recorded,
    // so it and its working copy were read as 255 mode.
    const blank = () => {
      const g = syntheticGate();
      g.phone.fill(0xff, 2, 6);
      return filesOf(g);
    };
    await seedGate(store);
    await dk.applyPull(store, PHONE, blank(), 255);
    await store.db.query('UPDATE gate_files SET area_code_mode = NULL');
    const r = await dk.applyPull(store, PHONE, blank(), 10);
    assert.strictEqual(r.outcome, 'refreshed');
    assert.deepStrictEqual([await baseModes(store), await workingMode(store)], [[10], 10]);
    // The same with an unsent change: it is dropped with the area-code reason.
    await dk.replaceBase(store, PHONE, blank(), 255);
    await store.db.query('UPDATE gate_files SET area_code_mode = NULL');
    await saveWorking(
      store,
      dk.applyResidentEdit(await working(store), { directoryCode: '102', name: 'ACME Freight' }),
    );
    const dropped = await dk.applyPull(store, PHONE, blank(), 10);
    assert.deepStrictEqual([dropped.outcome, must(dropped.dropped).count], ['dropped', 1]);
    assert.match(must(dropped.dropped).reason, /area-code mode/);
    assert.deepStrictEqual(
      [await baseModes(store), await workingMode(store), dropped.status.edited],
      [[10], 10, false],
    );
  }),
);

test(
  'pulledAreaCodeMode: what the image states, then the send, the base, the setting',
  withStore(async (store) => {
    await seedGate(store);
    const blank = filesOf(tenGate());
    const stated255 = filesOf(
      dk.applyResidentEdit(syntheticGate(), { directoryCode: '101', areaCode: '214' }),
    );
    const mode = (files: dk.BoardFiles, from: Parameters<typeof dk.pulledAreaCodeMode>[3]) =>
      dk.pulledAreaCodeMode(store, PHONE, files, from);
    // No base: what the image states, else the setting.
    assert.deepStrictEqual(
      [
        await mode(stated255, { configured: 10 }),
        await mode(blank, { configured: 10 }),
        await mode(blank, { configured: 255 }),
      ],
      [255, 10, 255],
    );
    // A base with a recorded mode decides for an image that states nothing.
    await dk.applyPull(store, PHONE, blank, 10);
    assert.deepStrictEqual(
      [await mode(blank, { configured: 255 }), await mode(stated255, { configured: 10 })],
      [10, 255],
    );
    // The check pull of a send: the mode sent when the check verified, or when the pulled phone.bin is the uploaded one
    // and differs from the base's; otherwise the base's.
    const uploaded = dk.convertAreaCodeMode({ ...tenGate() }, 255);
    assert.strictEqual(
      await mode(filesOf(uploaded), {
        configured: 10,
        sent: { mode: 255, verified: true, phone: uploaded.phone },
      }),
      255,
    );
    const mixed = { ...blank, 'phone.bin': uploaded.phone };
    assert.strictEqual(
      await mode(mixed, {
        configured: 10,
        sent: { mode: 255, verified: false, phone: uploaded.phone },
      }),
      255,
    );
    assert.strictEqual(
      await mode(blank, {
        configured: 255,
        sent: { mode: 255, verified: false, phone: uploaded.phone },
      }),
      10,
      'the board kept its image',
    );
    // A base stored before modes were recorded that states nothing: the setting, also after a verified send.
    await store.db.query('UPDATE gate_files SET area_code_mode = NULL');
    assert.deepStrictEqual(
      [
        await mode(blank, { configured: 10 }),
        await mode(blank, { configured: 255 }),
        await mode(blank, {
          configured: 10,
          sent: { mode: 255, verified: true, phone: blank['phone.bin'] },
        }),
      ],
      [10, 255, 10],
    );
  }),
);

test(
  'area-code mode: route writers (prefs conversion and its undo, History revert, archive restore)',
  withServer(async ({ store, call }) => {
    await dk.createUser(store, {
      username: 'alice',
      ['pass' + 'word']: PW,
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.registerGate(store, GATE_A, 'alice');
    const G = `/api/gates/${GATE_A.phoneNumber}`;
    const gate = dk.applyResidentEdit(syntheticGate(), {
      directoryCode: '101',
      areaCode: '214',
      phone: '5550101',
    });
    await dk.applyPull(store, GATE_A.phoneNumber, filesOf(gate), 255);
    const archived = await dk.archivePull(store, GATE_A.phoneNumber, filesOf(gate), {
      actor: 'alice',
      mode: 255,
    });
    const cookie = await signIn(call, 'alice', PW);
    const modes = async () => [
      await baseModes(store, GATE_A.phoneNumber),
      await workingMode(store, GATE_A.phoneNumber),
    ];
    // The conversion on PUT prefs records the target mode on the working copy and leaves the base alone.
    assert.strictEqual(
      (
        await call('PUT', `${G}/prefs`, {
          cookie,
          body: { gateConfig: { areaCodes: '10 Area Codes' } },
        })
      ).status,
      200,
    );
    assert.deepStrictEqual(await modes(), [[255], 10]);
    const [conversion] = await dk.listHistory(store, GATE_A.phoneNumber);
    assertDefined(conversion);
    assert.deepStrictEqual(
      layoutAreaCodeMode((await dk.historyEvent(store, GATE_A.phoneNumber, conversion.id)).event),
      [255, 10],
    );
    // A failed prefs save puts the working copy and its mode back.
    await store.db.query(
      `CREATE FUNCTION refuse_prefs() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'prefs refused'; END $$`,
    );
    await store.db.query(
      'CREATE TRIGGER refuse_prefs BEFORE INSERT OR UPDATE ON prefs FOR EACH ROW EXECUTE FUNCTION refuse_prefs()',
    );
    assert.strictEqual(
      (
        await call('PUT', `${G}/prefs`, {
          cookie,
          body: { gateConfig: { areaCodes: '255 Area Codes' } },
        })
      ).status,
      500,
    );
    assert.deepStrictEqual(await modes(), [[255], 10]);
    await store.db.query('DROP TRIGGER refuse_prefs ON prefs');
    // A History revert puts the mode of the reverted values back.
    assert.strictEqual(
      (await call('POST', `${G}/history/${conversion.id}/revert`, { cookie, body: {} })).status,
      200,
    );
    assert.deepStrictEqual(await modes(), [[255], 255]);
    // A restore from the pull archive uses the archived pull's mode.
    await call('PUT', `${G}/prefs`, {
      cookie,
      body: { gateConfig: { areaCodes: '10 Area Codes' } },
    });
    assert.deepStrictEqual(await modes(), [[255], 10]);
    assert.strictEqual(
      (await call('POST', `${G}/pull-archive/${must(archived).id}/restore`, { cookie, body: {} }))
        .status,
      200,
    );
    assert.deepStrictEqual(await modes(), [[255], 255]);
  }),
);

test(
  'area-code mode: a blank or missing Area codes setting is tested on PUT prefs as the fallback it converts to',
  withServer(async ({ store, call }) => {
    await dk.createUser(store, {
      username: 'alice',
      ['pass' + 'word']: PW,
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.registerGate(store, GATE_A, 'alice');
    const G = `/api/gates/${GATE_A.phoneNumber}`;
    await dk.applyPull(store, GATE_A.phoneNumber, filesOf(shortTenGate()), 10);
    await dk.setPrefs(store, GATE_A.phoneNumber, {
      gateConfig: { areaCodes: '10 Area Codes', siteName: 'Before' },
    });
    // Revision A has only the 10-area-code layout; the fallback setting is the server default, 255.
    await dk.setGateBoardProfile(store, GATE_A.phoneNumber, {
      boardModel: '1833',
      boardRevision: 'A',
      memPlus: null,
    });
    const cookie = await signIn(call, 'alice', PW);
    const fileModes = async () => {
      const files = await dk.readCacheFiles(store, PHONE);
      return ['names.bin', 'phone.bin', 'cards.bin'].map((name) => must(files[name]).mode);
    };
    const before = await working(store);
    const prefsBefore = (await dk.getPrefs(store, GATE_A.phoneNumber)).gateConfig;
    // Explicit blank areaCodes clears it and triggers conversion to the 255 fallback -> 409 on Rev A.
    const cleared = await call('PUT', `${G}/prefs`, {
      cookie,
      body: { gateConfig: { areaCodes: '', siteName: 'After' } },
    });
    assert.deepStrictEqual(
      [cleared.status, cleared.body.error],
      [409, "This gate's board cannot be set to 255 Area Codes"],
    );
    assert.deepStrictEqual([await fileModes(), await workingMode(store)], [[10, 10, 10], 10]);
    const after = await working(store);
    assert.ok(
      after.names.equals(before.names) &&
        after.phone.equals(before.phone) &&
        after.cards.equals(before.cards),
      'nothing converted',
    );
    assert.deepStrictEqual(
      (await dk.getPrefs(store, GATE_A.phoneNumber)).gateConfig,
      prefsBefore,
      'nothing saved',
    );
    // Omitting areaCodes preserves the stored '10 Area Codes' setting via nested merge without triggering conversion.
    const omitted = await call('PUT', `${G}/prefs`, {
      cookie,
      body: { gateConfig: { siteName: 'After' } },
    });
    assert.strictEqual(omitted.status, 200);
    const gcOmitted = must((await dk.getPrefs(store, GATE_A.phoneNumber)).gateConfig);
    assert.deepStrictEqual(
      [await fileModes(), gcOmitted.siteName, gcOmitted.areaCodes],
      [[10, 10, 10], 'After', '10 Area Codes'],
    );
    const kept = await call('PUT', `${G}/prefs`, {
      cookie,
      body: { gateConfig: { areaCodes: '10 Area Codes', siteName: 'After2' } },
    });
    assert.strictEqual(kept.status, 200);
    assert.deepStrictEqual(
      [await fileModes(), must((await dk.getPrefs(store, GATE_A.phoneNumber)).gateConfig).siteName],
      [[10, 10, 10], 'After2'],
    );
  }),
);

test(
  'server: Anti-Pass Back is tested trimmed and upper-cased on PUT prefs and Gate login, stored values included',
  withServer(async ({ store, call }) => {
    const phone = GATE_A.phoneNumber;
    const { cookie, login, profile } = await gateLoginAs(store, call, phone);
    // A normalized stored 'Y' counts as on.
    await dk.setPrefs(store, phone, { gateConfig: { antiPassBack: 'Y' } });
    const refused = await login({ boardModel: '1834' });
    assert.deepStrictEqual(
      [refused.status, refused.body.error],
      [
        409,
        'Anti-Pass Back is on for this gate, and the new board profile does not have it. Turn Anti-Pass Back off first.',
      ],
    );
    assert.deepStrictEqual(await profile(), [null, null, null]);
    await dk.setPrefs(store, phone, { gateConfig: { antiPassBack: 'N' } });
    await dk.setGateBoardProfile(store, phone, {
      boardModel: '1834',
      boardRevision: null,
      memPlus: null,
    });
    const put = (gateConfig: Record<string, unknown>) =>
      call('PUT', `/api/gates/${phone}/prefs`, { cookie, body: { gateConfig } });
    const apb = async () => must((await dk.getPrefs(store, phone)).gateConfig).antiPassBack;
    // The last value is stored as 'Y' once cut to 40 characters, so it is refused too.
    for (const value of [' Y ', 'y', 'Y' + ' '.repeat(39) + 'X']) {
      const r = await put({ antiPassBack: value });
      assert.deepStrictEqual(
        [r.status, r.body.error],
        [
          409,
          'The 1834 does not have Anti-Pass Back. If the model is wrong, change it in Gate login.',
        ],
        value,
      );
      assert.strictEqual(await apb(), 'N');
    }
    const off = await put({ antiPassBack: ' N ', siteName: ' Lobby ' });
    assert.strictEqual(off.status, 200);
    assert.deepStrictEqual(
      [await apb(), must((await dk.getPrefs(store, phone)).gateConfig).siteName],
      ['N', 'Lobby'],
    );
    // A stored 'Y' sent back lowercase is tolerated, and is stored normalised.
    await dk.setPrefs(store, phone, { gateConfig: { antiPassBack: 'Y' } });
    assert.strictEqual((await put({ antiPassBack: 'y' })).status, 200);
    assert.strictEqual(await apb(), 'Y');
  }),
);

// syntheticGate() in 10-area-code mode with all ten area-code slots in use (201-210 on 101, 102 and 104-111), at
// 63,104 bytes (directory at 0xC00) or 64,000.
function fullTenGate(length: number): dk.BoardBuffers {
  let b = dk.convertAreaCodeMode(syntheticGate(), 10);
  b = dk.applyResidentEdit(b, { directoryCode: '101', areaCode: '201', phone: '5550101' });
  b = dk.applyResidentEdit(b, { directoryCode: '102', areaCode: '202', phone: '5550102' });
  for (let i = 3; i < 11; i++)
    b = dk.addEntry(b, {
      directoryCode: String(101 + i),
      name: `Resident ${i}`,
      phone: '5550100',
      areaCode: String(200 + i),
    });
  return length === dk.NAMES_10_LENGTH
    ? { ...b, names: dk.namesFromWire(b.names, dk.NAMES_10_LENGTH) }
    : b;
}
const areaCodeRows = (b: dk.BoardBuffers) =>
  dk.decodeWorking(b).residents.map((r) => [r.directoryCode, r.areaCode, r.phone]);

for (const length of [dk.NAMES_10_LENGTH, 64000]) {
  test(`area-code mode: a full 10-mode base of ${length} bytes converted to 255 builds as before, and takes an eleventh or a replaced code`, () => {
    const base = fullTenGate(length);
    assert.deepStrictEqual(
      [
        base.names.length,
        dk.namesLayout(base.names, 10).areaCodeMode,
        dk.decodeWorking(base).areaCodes.filter(Boolean).length,
      ],
      [length, 10, 10],
    );
    const converted = dk.convertAreaCodeMode(base, 255);
    const before = areaCodeRows(converted);
    // The conversion alone: the bytes of the converted files.
    const alone = dk.buildFiles(base, dk.decodeWorking(converted));
    for (const f of ['names', 'phone', 'cards'] as const)
      assert.ok(alone[f].equals(converted[f]), `${f}.bin as converted`);
    assert.strictEqual(alone.areaCodeMode, 255);
    // An eleventh area code, on 101.
    const eleventh = dk.decodeWorking(converted);
    must(eleventh.residents.find((r) => r.directoryCode === '101')).areaCode = '999';
    eleventh.areaCodes[eleventh.areaCodes.findIndex((c) => !c)] = '999';
    const added = dk.buildFiles(base, eleventh);
    assert.deepStrictEqual(
      areaCodeRows(added),
      before.map((row) => (row[0] === '101' ? ['101', '999', row[2]] : row)),
    );
    assert.deepStrictEqual(
      [added.areaCodeMode, dk.decodeWorking(added).areaCodes.filter(Boolean).length],
      [255, 11],
    );
    // One of the ten replaced: 210 on 111 becomes 888.
    const replaced = dk.decodeWorking(converted);
    must(replaced.residents.find((r) => r.directoryCode === '111')).areaCode = '888';
    replaced.areaCodes = replaced.areaCodes.map((c) => (c === '210' ? '888' : c));
    const swapped = dk.buildFiles(base, replaced);
    assert.deepStrictEqual(
      areaCodeRows(swapped),
      before.map((row) => (row[0] === '111' ? ['111', '888', row[2]] : row)),
    );
    assert.deepStrictEqual(
      dk.decodeWorking(swapped).areaCodes.filter(Boolean).sort(),
      [...replaced.areaCodes.filter(Boolean)].sort(),
    );
  });
}

test('area-code mode: a 255 base with twelve area codes builds a 10-mode copy left with ten', () => {
  let base: dk.BoardBuffers = syntheticGate();
  for (let i = 0; i < 12; i++)
    base = dk.addEntry(base, {
      directoryCode: String(710 + i),
      name: `R${i}`,
      phone: '5550100',
      areaCode: String(210 + i),
    });
  const state = dk.decodeWorking(base);
  state.residents = state.residents.filter((r) => !['720', '721'].includes(r.directoryCode));
  state.areaCodes = state.areaCodes.map((c) => (c !== null && ['220', '221'].includes(c) ? '' : c));
  state.areaCodeMode = 10;
  const built = dk.buildFiles(base, state);
  const back = dk.decodeWorking({ ...built, areaCodeMode: 10 });
  assert.deepStrictEqual([built.areaCodeMode, back.areaCodes.filter(Boolean).length], [10, 10]);
  assert.deepStrictEqual(
    back.residents.filter((r) => r.areaCode).map((r) => [r.directoryCode, r.areaCode]),
    Array.from({ length: 10 }, (_, i) => [String(710 + i), String(210 + i)]),
  );
});

test(
  'area-code mode: a restore and a History revert put an eleven-code 255 copy over a full 10-mode base',
  withServer(async ({ store, call }) => {
    await dk.createUser(store, {
      username: 'alice',
      ['pass' + 'word']: PW,
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.registerGate(store, GATE_A, 'alice');
    const G = `/api/gates/${GATE_A.phoneNumber}`;
    const base = fullTenGate(dk.NAMES_10_LENGTH);
    await dk.applyPull(store, GATE_A.phoneNumber, filesOf(base), 10);
    const eleven = dk.applyResidentEdit(dk.convertAreaCodeMode(base, 255), {
      directoryCode: '101',
      areaCode: '999',
    });
    assert.strictEqual(dk.decodeWorking(eleven).areaCodes.filter(Boolean).length, 11);
    const archived = await dk.archivePull(store, GATE_A.phoneNumber, filesOf(eleven), {
      actor: 'alice',
      mode: 255,
    });
    const cookie = await signIn(call, 'alice', PW);
    const restored = await call('POST', `${G}/pull-archive/${must(archived).id}/restore`, {
      cookie,
      body: {},
    });
    assert.strictEqual(restored.status, 200, JSON.stringify(restored.body));
    assert.deepStrictEqual([await baseModes(store), await workingMode(store)], [[10], 255]);
    assert.deepStrictEqual(areaCodeRows(await working(store)), areaCodeRows(eleven));
    // A later edit, reverted: the working copy is the restored one again.
    assert.strictEqual(
      (await call('PUT', `${G}/residents/104`, { cookie, body: { name: 'Renamed' } })).status,
      200,
    );
    const [edit] = await dk.listHistory(store, GATE_A.phoneNumber);
    assertDefined(edit);
    const reverted = await call('POST', `${G}/history/${edit.id}/revert`, { cookie, body: {} });
    assert.strictEqual(reverted.status, 200, JSON.stringify(reverted.body));
    assert.deepStrictEqual(await workingMode(store), 255);
    assert.deepStrictEqual(
      dk.decodeWorking(await working(store)).residents,
      dk.decodeWorking(eleven).residents,
    );
  }),
);

test(
  'server: a board profile refuses edits that put data where the board has none; clears and values sent back pass',
  withServer(async ({ store, call }) => {
    await dk.createUser(store, {
      username: 'alice',
      ['pass' + 'word']: PW,
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.registerGate(
      store,
      { ...GATE_A, systemFamily: 'series4e', connType: 'im_server_modem' },
      'alice',
    );
    await pullInto(store);
    await dk.ensureCache(store, GATE_A.phoneNumber);
    await dk.setGateBoardProfile(store, GATE_A.phoneNumber, {
      boardModel: null,
      boardRevision: null,
      memPlus: 'N',
    });
    const cookie = await signIn(call, 'alice', PW);
    const G = `/api/gates/${GATE_A.phoneNumber}`;
    const memPlusText = (subject: string) =>
      `${subject}, and MemPLUS is set to Off for this gate. If that is wrong, change it in Gate login.`;
    const cardsText = memPlusText('Cards need MemPLUS');
    const levelsText = memPlusText('Security levels need MemPLUS');
    const elevatorText = memPlusText('Elevator control needs MemPLUS');
    const expect = async (
      method: string,
      url: string,
      body: unknown,
      status: number,
      error?: string,
    ) => {
      const r = await call(method, url, { cookie, body });
      assert.strictEqual(
        r.status,
        status,
        `${method} ${url} ${JSON.stringify(body)}: ${JSON.stringify(r.body)}`,
      );
      if (error !== undefined) assert.strictEqual(r.body.error, error);
      return r;
    };
    const resident = async (code: string) =>
      (await call('GET', `${G}/residents/${code}`, { cookie })).body;

    // Cards: a new card is refused and nothing is saved; the stored list sent back passes; clearing passes.
    await expect(
      'PUT',
      `${G}/residents/101`,
      { name: 'Smith, Jo', cards: ['00508', '00777'] },
      409,
      cardsText,
    );
    assert.deepStrictEqual(
      [(await resident('101')).name, (await resident('101')).cards],
      ['Smith, J', ['00508']],
    );
    await expect('PUT', `${G}/residents/101`, { name: 'Smith, Jo', cards: ['508'] }, 200);
    await expect('PUT', `${G}/residents/101`, { cards: [] }, 200);
    assert.deepStrictEqual((await resident('101')).cards, []);

    // Security level, elevator reference and floor (101: level 1, elevator 2, floor 5).
    await expect('PUT', `${G}/residents/101`, { securityLevel: 4 }, 409, levelsText);
    await expect('PUT', `${G}/residents/101`, { securityLevel: 1 }, 200);
    await expect('PUT', `${G}/residents/101`, { elevatorRef: 3 }, 409, elevatorText);
    await expect('PUT', `${G}/residents/101`, { floor: 7 }, 409, elevatorText);
    await expect(
      'PUT',
      `${G}/residents/101`,
      { elevatorRef: 0 },
      400,
      'Elevator reference must be 1-8',
    );
    await expect('PUT', `${G}/residents/101`, { elevatorRef: 1, floor: '' }, 200);
    await expect('PUT', `${G}/residents/101`, { securityLevel: 0 }, 200);
    await expect('PUT', `${G}/residents/101`, { securityLevel: 0, elevatorRef: 0 }, 200);
    const cleared = await resident('101');
    assert.deepStrictEqual([cleared.securityLevel, cleared.elevatorRef, cleared.floor], [0, 0, '']);
    await expect(
      'POST',
      `${G}/residents/bulk`,
      { action: 'setSecurityLevel', codes: ['102'], securityLevel: 5 },
      409,
      levelsText,
    );
    assert.strictEqual((await resident('102')).securityLevel, 3);
    await expect(
      'POST',
      `${G}/residents/bulk`,
      { action: 'setSecurityLevel', codes: ['102'], securityLevel: 0 },
      200,
    );

    // A new entry: the fields left out get what the server writes for a new record; a guarded value is refused.
    await expect(
      'POST',
      `${G}/residents`,
      { directoryCode: '104', name: 'New, Person', phone: '5550104' },
      201,
    );
    const added = await resident('104');
    assert.deepStrictEqual(
      [added.cards, added.floor, added.securityLevel, added.elevatorRef],
      [[], '', 1, 1],
    );
    await expect(
      'POST',
      `${G}/residents`,
      { directoryCode: '105', name: 'Card, Holder', cards: ['00900'] },
      409,
      cardsText,
    );
    assert.strictEqual((await call('GET', `${G}/residents/105`, { cookie })).status, 404);
    await expect(
      'POST',
      `${G}/residents`,
      { directoryCode: '106', name: 'Level, One', securityLevel: 1, elevatorRef: 1 },
      201,
    );

    // The import: the same refusal is a row error, listed by a dry run and refusing the apply with nothing saved.
    const rows = [
      { directoryCode: '102', cards: ['00901'] },
      { directoryCode: '107', name: 'Import, Ok' },
    ];
    const dry = await expect('POST', `${G}/residents/import`, { dryRun: true, rows }, 200);
    assert.deepStrictEqual(
      [dry.body.added, dry.body.updated, dry.body.errors],
      [1, 0, [{ row: 1, directoryCode: '102', error: cardsText }]],
    );
    const applied = await expect('POST', `${G}/residents/import`, { rows }, 400);
    assert.deepStrictEqual(applied.body.errors, [
      { row: 1, directoryCode: '102', error: cardsText },
    ]);
    assert.strictEqual((await call('GET', `${G}/residents/107`, { cookie })).status, 404);

    // Settings: the outside-line digit (Series 4E has none) and a security time zone are refused when changed; a value
    // sent back as stored passes beside a real change.
    const fields = fieldList((await call('GET', `${G}/settings`, { cookie })).body);
    assert.strictEqual(
      must(fields.find((field) => field.key === 'outsideLineDigit')).requires,
      'supportsOutsideLineDigit',
    );
    await expect(
      'PUT',
      `${G}/settings`,
      { outsideLineDigit: '9' },
      409,
      'The outside-line digit is not supported on Series 4E gates',
    );
    await expect('PUT', `${G}/settings`, { sec2tz1Begin: '08:00' }, 409, levelsText);
    await expect('PUT', `${G}/settings`, { outsideLineDigit: '', talkTime: '2:00' }, 200);

    // Prefs: Anti-Pass Back on and Tracker on are refused; turning Tracker off is saved and puts the strike time back.
    await expect(
      'PUT',
      `${G}/prefs`,
      { gateConfig: { antiPassBack: 'Y' } },
      409,
      'Anti-Pass Back is not supported on Series 4E gates',
    );
    await dk.setPrefs(store, GATE_A.phoneNumber, {
      gateConfig: { antiPassBack: 'Y', areaCodes: '10 Area Codes' },
    });
    await expect(
      'PUT',
      `${G}/prefs`,
      { gateConfig: { antiPassBack: 'Y', areaCodes: '10 Area Codes', siteName: 'Kept' } },
      200,
    );
    await expect(
      'PUT',
      `${G}/prefs`,
      { tracker: { enabled: true, tracker1: true } },
      409,
      memPlusText('Tracker expansion needs MemPLUS'),
    );
    await expect('PUT', `${G}/settings`, { relay1Time: '0' }, 200);
    await dk.setPrefs(store, GATE_A.phoneNumber, {
      tracker: { enabled: true, tracker1: true, tracker2: false, prevTime1: '7' },
    });
    // The stored switches sent back with a prevTime: unchanged, so it passes and changes nothing.
    const historyBefore = (await dk.listHistory(store, GATE_A.phoneNumber)).length;
    await expect(
      'PUT',
      `${G}/prefs`,
      { tracker: { enabled: true, tracker1: true, tracker2: false, prevTime1: '9' } },
      200,
    );
    assert.deepStrictEqual((await dk.getPrefs(store, GATE_A.phoneNumber)).tracker, {
      enabled: true,
      tracker1: true,
      tracker2: false,
      prevTime1: '7',
    });
    assert.strictEqual((await dk.listHistory(store, GATE_A.phoneNumber)).length, historyBefore);
    const off = await expect('PUT', `${G}/prefs`, { tracker: { enabled: false } }, 200);
    assert.strictEqual((off.body.tracker as { enabled?: boolean }).enabled, false);
    const settings = fieldList((await call('GET', `${G}/settings`, { cookie })).body);
    assert.strictEqual(must(settings.find((field) => field.key === 'relay1Time')).value, '7');

    // None of the saved changes blocks a send: clears, values sent back, and the record bytes of new entries.
    const preview = await expect('GET', `${G}/send`, undefined, 200);
    assert.deepStrictEqual(preview.body.sendBlockers, []);
    assert.ok(
      changeList(preview.body).some((change) => change.key === '104' && change.change === 'added'),
    );
  }),
);

test(
  'server: unsent changes that need what the board profile removes block every send until undone',
  withServer(async ({ store, call }) => {
    await dk.createUser(store, {
      username: 'alice',
      ['pass' + 'word']: PW,
      email: 'alice@example.com',
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.registerGate(store, GATE_A, 'alice');
    await pullInto(store);
    await dk.ensureCache(store, GATE_A.phoneNumber);
    const cookie = await signIn(call, 'alice', PW);
    const G = `/api/gates/${GATE_A.phoneNumber}`;
    const profile = (boardModel: dk.BoardModel | null) =>
      dk.setGateBoardProfile(store, GATE_A.phoneNumber, {
        boardModel,
        boardRevision: null,
        memPlus: null,
      });

    // Data already on the board is no blocker: 101's card, level and floor are in the base.
    assert.strictEqual(
      (await call('PUT', `${G}/settings`, { cookie, body: { talkTime: '2:00' } })).status,
      200,
    );
    await profile('1834');
    const clean = await call('GET', `${G}/send`, { cookie });
    assert.deepStrictEqual([clean.status, clean.body.sendBlockers], [200, []]);

    // Changes made while the gate had no profile, then 210 new entries, more than the 200 rows the diff view lists.
    await profile(null);
    assert.strictEqual(
      (await call('PUT', `${G}/residents/101`, { cookie, body: { cards: ['00508', '00777'] } }))
        .status,
      200,
    );
    assert.strictEqual(
      (await call('PUT', `${G}/settings`, { cookie, body: { apbCounterReset: '5' } })).status,
      200,
    );
    let bufs = await working(store);
    for (let i = 0; i < 210; i++)
      bufs = dk.addEntry(bufs, { directoryCode: String(300 + i), name: `Many ${i}` });
    await saveWorking(store, bufs);
    await profile('1834');

    const preview = await call('GET', `${G}/send`, { cookie });
    assert.strictEqual(preview.status, 200);
    const previewChanges = changeList(preview.body);
    const previewBlockers = blockerList(preview.body);
    assert.strictEqual(previewChanges.length, 201, 'the diff view is cut');
    assert.ok(
      !previewChanges.some((change) => change.key === 'apbCounterReset'),
      'and its settings come last',
    );
    assert.deepStrictEqual(
      previewBlockers.map((blocker) => [
        blocker.change?.key,
        blocker.change?.fields.map((field) => field.field),
      ]),
      [
        ['101', ['Cards']],
        ['apbCounterReset', ['Reset Facility Counter to']],
      ],
    );
    assert.strictEqual(must(previewBlockers[1]).change?.label, 'Gate setting: Anti-Pass Back');

    const text =
      "These unsent changes need what this gate's board does not have: Resident 101 (Smith, J); Gate setting: Anti-Pass Back. " +
      'The 1834 does not have cards. If the model is wrong, change it in Gate login. Undo them before sending.';
    assert.strictEqual(
      (await call('POST', '/api/me/step-up', { cookie, body: { ['pass' + 'word']: PW } })).status,
      200,
    );
    const send = await call('POST', `${G}/send`, { cookie, body: { confirm: true } });
    assert.deepStrictEqual([send.status, send.body.error], [409, text]);
    assert.notStrictEqual((await call('GET', `${G}/job`, { cookie })).body.what, 'send');

    // A scheduled send is skipped with a note.
    const sch = must(
      await dk.saveSchedule(store, GATE_A.phoneNumber, 'alice', {
        days: [0, 1, 2, 3, 4, 5, 6],
        time: '23:59',
        actions: ['send'],
        enabled: true,
      }),
    );
    assert.strictEqual(
      (await call('POST', `${G}/schedules/${sch.id}/run`, { cookie, body: {} })).status,
      202,
    );
    let finished = null;
    for (const deadline = Date.now() + 10_000; Date.now() < deadline && !finished;) {
      const run = await dk.getSchedule(store, GATE_A.phoneNumber, sch.id);
      if (run?.lastRun) finished = run;
      else await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.ok(finished, 'the scheduled run did not finish');
    assert.deepStrictEqual(
      [finished.lastResult, finished.lastError],
      [
        'done',
        'Send skipped: The 1834 does not have cards. If the model is wrong, change it in Gate login. The 1834 does not have Anti-Pass Back. If the model is wrong, change it in Gate login.',
      ],
    );

    // The resident portal's auto-send is skipped too.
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
      body: { email: 'blocked@unit.test', portalEnabled: true },
    });
    assert.strictEqual(bound.status, 200, JSON.stringify(bound.body));
    const portal = bound.body.portal as { inviteUsername: string };
    await dk.acceptInvite(store, portal.inviteUsername, PW);
    const resCookie = await signIn(call, 'blocked@unit.test', PW);
    const hidden = await call('POST', `/api/portal/gates/${GATE_A.phoneNumber}/visibility`, {
      cookie: resCookie,
      body: { hidden: true },
    });
    assert.deepStrictEqual([hidden.status, hidden.body.syncedToGate], [200, false]);
    assert.notStrictEqual((await call('GET', `${G}/job`, { cookie })).body.what, 'send');

    // Correcting the profile clears the blockers, and the same portal change is auto-sent.
    await profile(null);
    assert.deepStrictEqual((await call('GET', `${G}/send`, { cookie })).body.sendBlockers, []);
    const shown = await call('POST', `/api/portal/gates/${GATE_A.phoneNumber}/visibility`, {
      cookie: resCookie,
      body: { hidden: false },
    });
    assert.deepStrictEqual([shown.status, shown.body.syncedToGate], [200, 'sending']);
    for (const deadline = Date.now() + 5000; Date.now() < deadline;) {
      if ((await call('GET', `${G}/job`, { cookie })).body.state !== 'running') break;
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
  }),
);

test(
  'server: a scheduled send is skipped while a revert has brought back Tracker on a board without it',
  withServer(async ({ store, call, dks }) => {
    const phone = GATE_A.phoneNumber;
    const { cookie, login } = await gateLoginAs(store, call, phone);
    await pullInto(store);
    await dk.ensureCache(store, phone);
    const G = `/api/gates/${phone}`;
    await dk.setPrefs(store, phone, {
      gateConfig: { areaCodes: '255 Area Codes', antiPassBack: 'Y' },
      tracker: { enabled: true, tracker1: true, tracker2: false },
    });
    assert.strictEqual(
      (
        await call('PUT', `${G}/prefs`, {
          cookie,
          body: {
            gateConfig: { areaCodes: '255 Area Codes', antiPassBack: 'N' },
            tracker: { enabled: false },
          },
        })
      ).status,
      200,
    );
    assert.strictEqual((await login({ boardModel: '1834' })).status, 200);
    const event = must(
      (await dk.listHistory(store, phone)).find((e) => e.summary.includes('Tracker')),
    );
    assert.strictEqual(
      (await call('POST', `${G}/history/${event.id}/revert`, { cookie, body: {} })).status,
      200,
    );
    assert.strictEqual(
      (await call('PUT', `${G}/settings`, { cookie, body: { talkTime: '2:00' } })).status,
      200,
    );
    const preview = await call('GET', `${G}/send`, { cookie });
    assert.strictEqual(preview.status, 200);
    assert.ok(
      Array.isArray(preview.body.notes) &&
        preview.body.notes.some(
          (n: { scope?: string; code?: string; key?: string }) =>
            n.scope === 'gateConfig' &&
            n.code === 'CAPABILITY_UNSUPPORTED' &&
            n.key === 'antiPassBack',
        ),
      JSON.stringify(preview.body.notes),
    );
    const pulled = syntheticGate();
    const board = {
      'names.bin': pulled.names,
      'phone.bin': pulled.phone,
      'cards.bin': pulled.cards,
    };
    dks.setResidentFiles(board);

    const sch = must(
      await dk.saveSchedule(store, phone, 'alice', {
        days: [0, 1, 2, 3, 4, 5, 6],
        time: '23:59',
        actions: ['send'],
        enabled: true,
      }),
    );
    assert.strictEqual(
      (await call('POST', `${G}/schedules/${sch.id}/run`, { cookie, body: {} })).status,
      202,
    );
    let finished = null;
    for (const deadline = Date.now() + 10_000; Date.now() < deadline && !finished;) {
      const run = await dk.getSchedule(store, phone, sch.id);
      if (run?.lastRun) finished = run;
      else await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.ok(finished, 'the scheduled run did not finish');
    assert.deepStrictEqual(
      [finished.lastResult, finished.lastError],
      [
        'done',
        'Send skipped: The 1834 does not have Tracker expansion. If the model is wrong, change it in Gate login.',
      ],
    );
    assert.notStrictEqual((await call('GET', `${G}/job`, { cookie })).body.what, 'send');
    assert.strictEqual(board['names.bin'], pulled.names, 'nothing reached the board');
  }),
);

test(
  'server: a deletion saved with the older record byte is no send blocker on a board without security levels',
  withServer(async ({ store, call, dks }) => {
    await dk.createUser(store, {
      username: 'alice',
      ['pass' + 'word']: PW,
      email: 'alice@example.com',
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.registerGate(store, GATE_A, 'alice');
    // A board without MemPLUS (names.bin 0xFB = 0x00), where a blank phone record's byte 8 is 0xFF; 101 is at level 0.
    const files = syntheticGate();
    files.names[0xfb] = 0x00;
    files.phone[8] = 0xff;
    await pullInto(store, files);
    await dk.ensureCache(store, GATE_A.phoneNumber);
    const cookie = await signIn(call, 'alice', PW);
    const G = `/api/gates/${GATE_A.phoneNumber}`;
    await dk.setGateBoardProfile(store, GATE_A.phoneNumber, {
      boardModel: '1834',
      boardRevision: null,
      memPlus: null,
    });

    // 101 deleted as older versions saved it: byte 8 = 0x01 on every image.
    const deleted = dk.deleteResident(await working(store), '101');
    deleted.phone[8] = 0x01;
    await saveWorking(store, deleted);
    dks.setResidentFiles({
      'names.bin': deleted.names,
      'phone.bin': deleted.phone,
      'cards.bin': deleted.cards,
    });

    const preview = await call('GET', `${G}/send`, { cookie });
    assert.strictEqual(preview.status, 200);
    const change = must(changeList(preview.body).find((listed) => listed.key === '101'));
    assert.deepStrictEqual(
      change.fields.find((field) => field.fieldKey === 'securityLevel'),
      { field: 'Security', fieldKey: 'securityLevel', from: '0', to: '1' },
    );
    assert.deepStrictEqual(preview.body.sendBlockers, []);

    assert.strictEqual(
      (await call('POST', '/api/me/step-up', { cookie, body: { ['pass' + 'word']: PW } })).status,
      200,
    );
    const send = await call('POST', `${G}/send`, { cookie, body: { confirm: true } });
    assert.strictEqual(send.status, 202, JSON.stringify(send.body));
    let job: Record<string, unknown> = {};
    for (const deadline = Date.now() + 5000; Date.now() < deadline;) {
      job = (await call('GET', `${G}/job`, { cookie })).body;
      if (job.state !== 'running') break;
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    assert.deepStrictEqual([job.what, job.state], ['send', 'done'], JSON.stringify(job));
  }),
);

// The gate's send job, once it has ended.

test(
  'server: Anti-Pass Back brought back by a History revert on a board without it emits a DormantNote instead of blocking send',
  withServer(async ({ store, call, dks }) => {
    const phone = GATE_A.phoneNumber;
    const { cookie, login } = await gateLoginAs(store, call, phone);
    await pullInto(store);
    await dk.ensureCache(store, phone);
    const G = `/api/gates/${phone}`;
    const prefs = (gateConfig: Record<string, unknown>) =>
      call('PUT', `${G}/prefs`, { cookie, body: { gateConfig } });
    await dk.setPrefs(store, phone, {
      gateConfig: { areaCodes: '255 Area Codes', antiPassBack: 'Y' },
    });
    assert.strictEqual(
      (await prefs({ areaCodes: '255 Area Codes', antiPassBack: 'N' })).status,
      200,
    );
    assert.strictEqual((await login({ boardModel: '1834' })).status, 200);
    const event = must(
      (await dk.listHistory(store, phone)).find((e) => e.summary === 'Changed Gate configuration'),
    );
    const reverted = await call('POST', `${G}/history/${event.id}/revert`, { cookie, body: {} });
    assert.strictEqual(reverted.status, 200, JSON.stringify(reverted.body));
    assert.strictEqual(must((await dk.getPrefs(store, phone)).gateConfig).antiPassBack, 'Y');

    assert.strictEqual(
      (await call('PUT', `${G}/settings`, { cookie, body: { talkTime: '2:00' } })).status,
      200,
    );
    const prefsGot = await call('GET', `${G}/prefs`, { cookie });
    assert.strictEqual(prefsGot.status, 200);
    const isApbDormant = (notes: unknown): boolean =>
      Array.isArray(notes) &&
      notes.some(
        (n: { scope?: string; code?: string; key?: string }) =>
          n.scope === 'gateConfig' &&
          n.code === 'CAPABILITY_UNSUPPORTED' &&
          n.key === 'antiPassBack',
      );
    assert.ok(isApbDormant(prefsGot.body.notes), JSON.stringify(prefsGot.body.notes));
    const preview = await call('GET', `${G}/send`, { cookie });
    assert.strictEqual(preview.status, 200);
    assert.deepStrictEqual(preview.body.sendBlockers, []);
    assert.ok(isApbDormant(preview.body.notes), JSON.stringify(preview.body.notes));
    const bufs = await working(store);
    dks.setResidentFiles({
      'names.bin': bufs.names,
      'phone.bin': bufs.phone,
      'cards.bin': bufs.cards,
    });
    const accepted = await call('POST', `${G}/send`, { cookie, body: { confirm: true } });
    assert.strictEqual(accepted.status, 202, JSON.stringify(accepted.body));
    const job = await endedJob(call, cookie, G);
    assert.deepStrictEqual([job.what, job.state], ['send', 'done'], JSON.stringify(job));
  }),
);

test(
  'server: Tracker brought back by a History revert on a board without it blocks every send until turned off',
  withServer(async ({ store, call }) => {
    const { cookie, G, put, events } = await trackerGate(store, call);
    assert.strictEqual((await put({ enabled: true, tracker1: true, tracker2: false })).status, 200);
    assert.strictEqual((await put({ enabled: false })).status, 200);
    await dk.setGateBoardProfile(store, GATE_A.phoneNumber, {
      boardModel: '1834',
      boardRevision: null,
      memPlus: null,
    });
    const off = must((await events()).find((e) => e.summary === 'Changed Tracker'));
    const reverted = await call('POST', `${G}/history/${off.id}/revert`, { cookie, body: {} });
    assert.strictEqual(reverted.status, 200, JSON.stringify(reverted.body));

    const preview = await call('GET', `${G}/send`, { cookie });
    assert.strictEqual(preview.status, 200);
    assert.deepStrictEqual(preview.body.sendBlockers, [
      {
        source: 'board_profile',
        code: 'SEND_BLOCKED_PROFILE',
        change: {
          key: 'tracker',
          label: 'Tracker',
          change: 'changed',
          fields: [{ field: 'Tracker', from: '', to: 'On' }],
        },
        message:
          'The 1834 does not have Tracker expansion. If the model is wrong, change it in Gate login.',
      },
    ]);
    assert.strictEqual(
      (await call('POST', '/api/me/step-up', { cookie, body: { ['pass' + 'word']: PW } })).status,
      200,
    );
    const send = await call('POST', `${G}/send`, { cookie, body: { confirm: true } });
    assert.deepStrictEqual(
      [send.status, send.body.error],
      [
        409,
        "These unsent changes need what this gate's board does not have: " +
          'Tracker. The 1834 does not have Tracker expansion. If the model is wrong, change it in Gate login. Undo them before sending.',
      ],
    );

    assert.strictEqual((await put({ enabled: false })).status, 200);
    assert.deepStrictEqual((await call('GET', `${G}/send`, { cookie })).body.sendBlockers, []);
  }),
);

test(
  'server: without a board profile, Anti-Pass Back, Tracker and a pending 10-to-255 conversion are no send blockers',
  withServer(async ({ store, call, dks }) => {
    const phone = GATE_A.phoneNumber;
    const { cookie } = await gateLoginAs(store, call, phone);
    await pullInto(store, dk.convertAreaCodeMode(syntheticGate(), 10));
    await dk.ensureCache(store, phone);
    const G = `/api/gates/${phone}`;
    await dk.setPrefs(store, phone, {
      gateConfig: { areaCodes: '10 Area Codes', antiPassBack: 'Y' },
      tracker: { enabled: true, tracker1: true, tracker2: false },
    });
    const converted = await call('PUT', `${G}/prefs`, {
      cookie,
      body: { gateConfig: { areaCodes: '255 Area Codes', antiPassBack: 'Y' } },
    });
    assert.strictEqual(converted.status, 200, JSON.stringify(converted.body));
    const bufs = await working(store);
    assert.strictEqual(bufs.areaCodeMode, 255);

    const preview = await call('GET', `${G}/send`, { cookie });
    assert.deepStrictEqual([preview.status, preview.body.sendBlockers], [200, []]);
    dks.setResidentFiles({
      'names.bin': bufs.names,
      'phone.bin': bufs.phone,
      'cards.bin': bufs.cards,
    });
    const send = await call('POST', `${G}/send`, { cookie, body: { confirm: true } });
    assert.strictEqual(send.status, 202, JSON.stringify(send.body));
    const job = await endedJob(call, cookie, G);
    assert.deepStrictEqual([job.what, job.state], ['send', 'done'], JSON.stringify(job));
  }),
);

test(
  'server: on Series 4E a stored Anti-Pass Back Y is no send blocker, since the family never had it',
  withServer(async ({ store, call }) => {
    await dk.createUser(store, {
      username: 'alice',
      ['pass' + 'word']: PW,
      createdBy: 'test',
      mustChangePassword: false,
    });
    await dk.registerGate(
      store,
      { ...GATE_A, systemFamily: 'series4e', connType: 'im_server_modem' },
      'alice',
    );
    await pullInto(store);
    await dk.ensureCache(store, GATE_A.phoneNumber);
    await dk.setGateBoardProfile(store, GATE_A.phoneNumber, {
      boardModel: null,
      boardRevision: null,
      memPlus: 'N',
    });
    await dk.setPrefs(store, GATE_A.phoneNumber, {
      gateConfig: { antiPassBack: 'Y', areaCodes: '10 Area Codes' },
    });
    const cookie = await signIn(call, 'alice', PW);
    const G = `/api/gates/${GATE_A.phoneNumber}`;
    assert.strictEqual(
      (await call('PUT', `${G}/settings`, { cookie, body: { talkTime: '2:00' } })).status,
      200,
    );
    const preview = await call('GET', `${G}/send`, { cookie });
    assert.deepStrictEqual([preview.status, preview.body.sendBlockers], [200, []]);
    assert.strictEqual(
      (await call('POST', '/api/me/step-up', { cookie, body: { ['pass' + 'word']: PW } })).status,
      200,
    );
    const send = await call('POST', `${G}/send`, { cookie, body: { confirm: true } });
    assert.strictEqual(send.status, 202, JSON.stringify(send.body));
    // The fake DKS Cloud here has no Series 4E session, so the job itself fails; it is awaited so nothing runs on.
    await endedJob(call, cookie, G);
  }),
);

test(
  'server: stored Anti-Pass Back Y is dormant (not a send blocker) while Tracker blocks on 1834',
  withServer(async ({ store, call }) => {
    const phone = GATE_A.phoneNumber;
    const { cookie } = await gateLoginAs(store, call, phone);
    await pullInto(store);
    await dk.ensureCache(store, phone);
    const G = `/api/gates/${phone}`;
    await dk.setPrefs(store, phone, {
      gateConfig: { areaCodes: '255 Area Codes', antiPassBack: 'Y' },
      tracker: { enabled: true, tracker1: true, tracker2: false },
    });
    assert.strictEqual(
      (await call('PUT', `${G}/settings`, { cookie, body: { talkTime: '2:00' } })).status,
      200,
    );
    await dk.setGateBoardProfile(store, phone, {
      boardModel: '1834',
      boardRevision: null,
      memPlus: null,
    });
    const preview = await call('GET', `${G}/send`, { cookie });
    assert.strictEqual(preview.status, 200);
    assert.ok(
      Array.isArray(preview.body.notes) &&
        preview.body.notes.some(
          (n: { scope?: string; code?: string; key?: string }) =>
            n.scope === 'gateConfig' &&
            n.code === 'CAPABILITY_UNSUPPORTED' &&
            n.key === 'antiPassBack',
        ),
      JSON.stringify(preview.body.notes),
    );
    const send = await call('POST', `${G}/send`, { cookie, body: { confirm: true } });
    assert.deepStrictEqual(
      [send.status, send.body.error],
      [
        409,
        "These unsent changes need what this gate's board does not have: " +
          'Tracker. The 1834 does not have Tracker expansion. If the model is wrong, change it in Gate login. Undo them before sending.',
      ],
    );
  }),
);

test(
  'server: a send blocked by a resident change and by Tracker lists the configuration first, and gives both reasons',
  withServer(async ({ store, call }) => {
    const phone = GATE_A.phoneNumber;
    const { cookie } = await gateLoginAs(store, call, phone);
    await pullInto(store);
    await dk.ensureCache(store, phone);
    const G = `/api/gates/${phone}`;
    await dk.setPrefs(store, phone, {
      gateConfig: { areaCodes: '255 Area Codes', antiPassBack: 'Y' },
      tracker: { enabled: true, tracker1: true, tracker2: false },
    });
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
    const send = await call('POST', `${G}/send`, { cookie, body: { confirm: true } });
    assert.deepStrictEqual(
      [send.status, send.body.error],
      [
        409,
        "These unsent changes need what this gate's board does not have: " +
          'Tracker; Resident 101 (Smith, J). The 1834 does not have cards. If the model is wrong, change it in Gate login. ' +
          'The 1834 does not have Tracker expansion. Undo them before sending.',
      ],
    );
  }),
);

test(
  'server: an undo saved while a blocked send is being prepared does not let the change it undid reach the board',
  { timeout: 60000 },
  withServer(async ({ store, call, dks }) => {
    const phone = GATE_A.phoneNumber;
    const { cookie } = await gateLoginAs(store, call, phone);
    await pullInto(store);
    await dk.ensureCache(store, phone);
    const G = `/api/gates/${phone}`;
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
    const pulled = syntheticGate();
    const board = {
      'names.bin': pulled.names,
      'phone.bin': pulled.phone,
      'cards.bin': pulled.cards,
    };
    dks.setResidentFiles(board);
    assert.strictEqual(
      (await call('POST', `${G}/send`, { cookie, body: { confirm: true } })).status,
      409,
    );

    // The send waits with the files to send loaded, still in its preparation (its only load before the job).
    const held = holdAfterLoads(store, 1, 'inside');
    let send;
    try {
      const sending = call('POST', `${G}/send`, { cookie, body: { confirm: true } });
      await held.atQuery;
      // The preparation holds the gate's queue, so the undo waits for it.
      const waiter = watchPhoneQueueWait(phone);
      const undoning = call('PUT', `${G}/residents/101`, {
        cookie,
        body: { cards: ['00508'], name: 'Smith, Jo' },
      });
      await waiter.wait(undoning, 'PUT /residents/101 during blocked send preparation');
      held.release();
      const [sentRes, undone] = await Promise.all([sending, undoning]);
      assert.strictEqual(undone.status, 200, JSON.stringify(undone.body));
      send = sentRes;
    } finally {
      held.release();
      held.restore();
    }
    if (send.status === 202) await endedJob(call, cookie, G);
    const onBoard = dk.residentRows({
      names: board['names.bin'],
      phone: board['phone.bin'],
      cards: board['cards.bin'],
      areaCodeMode: 255,
    });
    assert.deepStrictEqual(
      must(onBoard.rows.find((row) => row.directoryCode === '101')).cards,
      ['00508'],
      'the card did not reach the board',
    );
    const saved = await call('GET', `${G}/residents`, { cookie });
    assert.strictEqual(saved.status, 200, JSON.stringify(saved.body));
    const savedRow = must(
      (saved.body.rows as Array<{ directoryCode: string; name: string; cards: string[] }>).find(
        (row) => row.directoryCode === '101',
      ),
    );
    assert.strictEqual(savedRow.name, 'Smith, Jo');
    assert.deepStrictEqual(savedRow.cards, ['00508']);
    // The send refused the copy it had loaded, which held the card.
    assert.strictEqual(send.status, 409, JSON.stringify(send.body));
  }),
);

// A DKS Cloud send of card 00777 added to 101 (and of the given edits); during() runs once the board has taken the upload,
// before it answers, so what it saves lands while the send runs.
async function sendWhileUploading(
  store: dk.Store,
  call: TestCall,
  dks: FakeDks,
  during: (ctx: UploadCtx) => Promise<unknown>,
  { sentEdits = [] }: { sentEdits?: EditItem[] } = {},
): Promise<SentUpload> {
  const phone = GATE_A.phoneNumber;
  const { cookie } = await gateLoginAs(store, call, phone);
  await pullInto(store);
  await dk.ensureCache(store, phone);
  const G = `/api/gates/${phone}`;
  for (const { code = '101', ...body } of [{ cards: ['00508', '00777'] }, ...sentEdits]) {
    assert.strictEqual((await call('PUT', `${G}/residents/${code}`, { cookie, body })).status, 200);
  }
  const pulled = syntheticGate();
  const board: BoardFileMap = {
    'names.bin': pulled.names,
    'phone.bin': pulled.phone,
    'cards.bin': pulled.cards,
  };
  dks.setResidentFiles(board);
  let ran = false;
  dks.onUpload(async () => {
    if (!ran) {
      ran = true;
      await during({ cookie, G, phone, board });
    }
  });
  try {
    assert.strictEqual(
      (await call('POST', `${G}/send`, { cookie, body: { confirm: true } })).status,
      202,
    );
    const job = await endedJob(call, cookie, G);
    assert.ok(ran, 'the edit ran during the upload');
    return { cookie, G, phone, board, job };
  } finally {
    dks.onUpload(null);
  }
}
// Asserts the state after a send of card 00777 whose removal was saved during the upload, then sends again.
async function assertUndoKeptAndSent(
  store: dk.Store,
  call: TestCall,
  { cookie, G, phone, board, job }: SentUpload,
) {
  assert.deepStrictEqual([job.state, job.error ?? null], ['done', null], JSON.stringify(job.log));
  assert.deepStrictEqual(
    must(residentOn(boardBuffers(board), '101')).cards,
    ['00508', '00777'],
    'the board took the send',
  );
  assert.deepStrictEqual(must(residentOn(await working(store), '101')).cards, ['00508']);
  assert.deepStrictEqual(
    must(residentOn(await baseBoard(store), '101')).cards,
    ['00508', '00777'],
    'the base is what the board holds',
  );
  assert.strictEqual((await dk.cacheStatus(store, phone)).edited, true);
  assert.deepStrictEqual(
    changeList((await call('GET', `${G}/send`, { cookie })).body).map((row) => row.label),
    ['Resident 101 (Smith, J)'],
  );
  assert.strictEqual(
    pullLine(asJob(job)),
    'Working copy updated from this pull: 0 changes from the gate taken, 1 unsent change kept on top',
    JSON.stringify(job.log),
  );
  assert.strictEqual(
    (await call('POST', `${G}/send`, { cookie, body: { confirm: true } })).status,
    202,
  );
  assert.strictEqual((await endedJob(call, cookie, G)).state, 'done');
  assert.deepStrictEqual(
    must(residentOn(boardBuffers(board), '101')).cards,
    ['00508'],
    'the next send removed the card from the board',
  );
  assert.strictEqual((await dk.cacheStatus(store, phone)).edited, false);
}

test(
  'server: a card removed again while its send uploads stays an unsent removal, and the next send removes it from the board',
  { timeout: 60000 },
  withServer(async ({ store, call, dks }) => {
    const sent = await sendWhileUploading(store, call, dks, async ({ cookie, G }) =>
      assert.strictEqual(
        (await call('PUT', `${G}/residents/101`, { cookie, body: { cards: ['00508'] } })).status,
        200,
      ),
    );
    await assertUndoKeptAndSent(store, call, sent);
  }),
);

test(
  'server: a History revert of the sent edit while its send uploads stays an unsent change, and the next send removes the card',
  { timeout: 60000 },
  withServer(async ({ store, call, dks }) => {
    const sent = await sendWhileUploading(store, call, dks, async ({ cookie, G, phone }) => {
      const event = must(
        (await dk.listHistory(store, phone)).find(
          (e) => e.action === 'change' && /101/.test(e.summary),
        ),
      );
      assert.strictEqual(
        (await call('POST', `${G}/history/${event.id}/revert`, { cookie, body: {} })).status,
        200,
      );
    });
    await assertUndoKeptAndSent(store, call, sent);
  }),
);

test(
  'server: Area codes saved while a send uploads stay a pending conversion with the other edits, and the next send converts the board',
  { timeout: 60000 },
  withServer(async ({ store, call, dks }) => {
    const { cookie, G, phone, board, job } = await sendWhileUploading(
      store,
      call,
      dks,
      async ({ cookie, G }) => {
        const saved = await call('PUT', `${G}/prefs`, {
          cookie,
          body: { gateConfig: { areaCodes: '10 Area Codes' } },
        });
        assert.strictEqual(saved.status, 200, JSON.stringify(saved.body));
        assert.strictEqual(
          (await call('PUT', `${G}/residents/102`, { cookie, body: { entryCode: '4321' } })).status,
          200,
        );
      },
    );
    assert.deepStrictEqual(
      [job.state, jobLog(job).filter((line) => /dropped/.test(line))],
      ['done', []],
      JSON.stringify(job.log),
    );
    assert.strictEqual(
      must((await dk.getPrefs(store, phone)).gateConfig).areaCodes,
      '10 Area Codes',
    );
    assert.deepStrictEqual([await baseModes(store), await workingMode(store)], [[255], 10]);
    const w = await working(store);
    assert.deepStrictEqual(
      [must(residentOn(w, '101')).cards, must(residentOn(w, '102')).entryCode],
      [['00508', '00777'], '4321'],
    );
    assert.deepStrictEqual(must(residentOn(await baseBoard(store), '101')).cards, [
      '00508',
      '00777',
    ]);
    // The pending conversion is shown as a Layout row alongside resident 102.
    assert.deepStrictEqual(
      changeList((await call('GET', `${G}/send`, { cookie })).body).map((row) => row.label),
      ['Vendor 102 (ACME Deliveries)', 'Layout'],
    );
    assert.strictEqual(
      pullLine(asJob(job)),
      'Working copy updated from this pull: 0 changes from the gate taken, 2 unsent changes kept on top',
    );
    assert.strictEqual(
      (await call('POST', `${G}/send`, { cookie, body: { confirm: true } })).status,
      202,
    );
    assert.strictEqual((await endedJob(call, cookie, G)).state, 'done');
    assert.deepStrictEqual(
      [
        await baseModes(store),
        await workingMode(store),
        (await dk.cacheStatus(store, phone)).edited,
      ],
      [[10], 10, false],
    );
    assert.strictEqual(must(residentOn(boardBuffers(board, 10), '102')).entryCode, '4321');
  }),
);

test(
  'server: directory code digits changed while a send uploads stay a pending conversion, and the next send converts the board',
  { timeout: 60000 },
  withServer(async ({ store, call, dks }) => {
    const { cookie, G, phone, board, job } = await sendWhileUploading(
      store,
      call,
      dks,
      async ({ cookie, G }) =>
        assert.strictEqual(
          (await call('PUT', `${G}/dir-digits`, { cookie, body: { digits: 4 } })).status,
          200,
        ),
    );
    assert.deepStrictEqual(
      [job.state, jobLog(job).filter((line) => /dropped/.test(line))],
      ['done', []],
      JSON.stringify(job.log),
    );
    // Every resident and card under a new directory code counts as a change, besides the conversion.
    assert.strictEqual(
      pullLine(asJob(job)),
      'Working copy updated from this pull: 0 changes from the gate taken, 9 unsent changes kept on top',
    );
    const w = await working(store);
    assert.deepStrictEqual(
      [dk.namesDirDigits(w.names), residentOn(w, '0101')?.cards],
      [4, ['00508', '00777']],
    );
    assert.strictEqual(dk.namesDirDigits((await baseBoard(store)).names), 3);
    assert.strictEqual((await dk.cacheStatus(store, phone)).edited, true);
    assert.strictEqual(
      (await call('POST', `${G}/send`, { cookie, body: { confirm: true } })).status,
      202,
    );
    assert.strictEqual((await endedJob(call, cookie, G)).state, 'done');
    assert.deepStrictEqual(
      [dk.namesDirDigits(board['names.bin']), residentOn(boardBuffers(board), '0101')?.cards],
      [4, ['00508', '00777']],
    );
    assert.strictEqual((await dk.cacheStatus(store, phone)).edited, false);
  }),
);

const DROP_REASON =
  'the directory code digits or the area-code mode changed, at the gate or in the working copy';
const jobLines = (job: Record<string, unknown>) =>
  jobLog(job).map((line) => line.replace(/^\S+ [AP]M {2}/, ''));
const dropEvents = async (store: dk.Store, phone: string) =>
  (await dk.listHistory(store, phone)).filter((e) =>
    e.summary.startsWith('Check after the send failed.'),
  );

test(
  'server: when the board took only part of a send, a sent item put back meanwhile stays unsent with what the board did not take',
  { timeout: 60000 },
  withServer(async ({ store, call, dks }) => {
    const { cookie, G, phone, board, job } = await sendWhileUploading(
      store,
      call,
      dks,
      async ({ cookie, G, board: onBoard }) => {
        // The board does not take 102's new entry code.
        const kept = dk.applyResidentEdit(boardBuffers(onBoard), {
          directoryCode: '102',
          entryCode: '5678',
        });
        Object.assign(onBoard, { 'names.bin': kept.names, 'phone.bin': kept.phone });
        assert.strictEqual(
          (await call('PUT', `${G}/residents/101`, { cookie, body: { cards: ['00508'] } })).status,
          200,
        );
      },
      { sentEdits: [{ code: '102', entryCode: '4321' }] },
    );
    assert.strictEqual(job.state, 'failed');
    assert.strictEqual(
      job.error,
      'Check pull differs from what was sent: {"phone.bin":[0]}. What the gate doesn\'t hold is still unsent.',
    );
    assert.deepStrictEqual(await dropEvents(store, phone), []);
    assert.deepStrictEqual(
      [
        must(residentOn(boardBuffers(board), '101')).cards,
        must(residentOn(boardBuffers(board), '102')).entryCode,
      ],
      [['00508', '00777'], '5678'],
    );
    const w = await working(store);
    assert.deepStrictEqual(
      [must(residentOn(w, '101')).cards, must(residentOn(w, '102')).entryCode],
      [['00508'], '4321'],
    );
    assert.deepStrictEqual(
      changeList((await call('GET', `${G}/send`, { cookie })).body).map((row) => row.label),
      ['Resident 101 (Smith, J)', 'Vendor 102 (ACME Deliveries)'],
    );
    assert.strictEqual(
      pullLine(asJob(job)),
      'Working copy updated from this pull: 0 changes from the gate taken, 2 unsent changes kept on top',
    );
    assert.strictEqual((await dk.cacheStatus(store, phone)).edited, true);
  }),
);

test(
  'server: a change saved during a send that puts an item back to what the board took instead is no unsent change',
  { timeout: 60000 },
  withServer(async ({ store, call, dks }) => {
    const { cookie, G, phone, job } = await sendWhileUploading(
      store,
      call,
      dks,
      async ({ cookie, G, board: onBoard }) => {
        // The board does not take 102's new entry code, and 102 is put back to the code it keeps meanwhile.
        const kept = dk.applyResidentEdit(boardBuffers(onBoard), {
          directoryCode: '102',
          entryCode: '5678',
        });
        Object.assign(onBoard, { 'names.bin': kept.names, 'phone.bin': kept.phone });
        assert.strictEqual(
          (await call('PUT', `${G}/residents/102`, { cookie, body: { entryCode: '5678' } })).status,
          200,
        );
      },
      { sentEdits: [{ code: '102', entryCode: '4321' }] },
    );
    assert.strictEqual(job.state, 'failed');
    assert.strictEqual(must(residentOn(await working(store), '102')).entryCode, '5678');
    assert.strictEqual(
      pullLine(asJob(job)),
      'Working copy updated from this pull: 0 changes from the gate taken, 0 unsent changes kept on top',
      JSON.stringify(job.log),
    );
    assert.strictEqual((await dk.cacheStatus(store, phone)).edited, false);
    assert.strictEqual(
      (await call('GET', `${G}/send`, { cookie })).body.error,
      'The working copy has no changes to send.',
    );
  }),
);

// A DKS Cloud send of card 00777 added to 101 with Area codes 10 saved after it (a pending conversion, from 255). Once the
// board has taken the upload it puts back its old copy of each file in keep, and during() runs (given the board's files).
async function sendConversionPartly(
  store: dk.Store,
  call: TestCall,
  dks: FakeDks,
  {
    keep,
    during = async () => {},
    files = syntheticGate(),
    edits = [],
  }: {
    keep: BoardFileName[];
    during?: (ctx: { cookie: string; G: string; board: BoardFileMap }) => Promise<unknown>;
    files?: dk.BoardBuffers;
    edits?: EditItem[];
  },
): Promise<SentUpload> {
  const phone = GATE_A.phoneNumber;
  const { cookie } = await gateLoginAs(store, call, phone);
  Buffer.from([1, 2, 3, 4]).copy(files.names, 0); // the master code saved with the login
  await pullInto(store, files);
  await dk.ensureCache(store, phone);
  const G = `/api/gates/${phone}`;
  for (const { code = '101', ...body } of [{ cards: ['00508', '00777'] }, ...edits]) {
    assert.strictEqual((await call('PUT', `${G}/residents/${code}`, { cookie, body })).status, 200);
  }
  const saved = await call('PUT', `${G}/prefs`, {
    cookie,
    body: { gateConfig: { areaCodes: '10 Area Codes' } },
  });
  assert.strictEqual(saved.status, 200, JSON.stringify(saved.body));
  assert.deepStrictEqual([await baseModes(store), await workingMode(store)], [[255], 10]);
  const board: BoardFileMap = {
    'names.bin': Buffer.from(files.names),
    'phone.bin': Buffer.from(files.phone),
    'cards.bin': Buffer.from(files.cards),
  };
  const old = Object.fromEntries(keep.map((name) => [name, Buffer.from(board[name])]));
  dks.setResidentFiles(board);
  let ran = false;
  dks.onUpload(async () => {
    if (!ran) {
      ran = true;
      Object.assign(board, old);
      await during({ cookie, G, board });
    }
  });
  try {
    assert.strictEqual(
      (await call('POST', `${G}/send`, { cookie, body: { confirm: true } })).status,
      202,
    );
    const job = await endedJob(call, cookie, G);
    assert.ok(ran, 'the board took the upload');
    return { cookie, G, phone, board, job };
  } finally {
    dks.onUpload(null);
  }
}

test(
  'server: a send carrying an Area codes conversion whose check finds the board kept its old layout says the unsent changes were dropped, records it in History, and makes the conversion pending again',
  { timeout: 60000 },
  withServer(async ({ store, call, dks }) => {
    const { cookie, G, phone, board, job } = await sendConversionPartly(store, call, dks, {
      keep: ['names.bin', 'phone.bin'],
      during: async ({ cookie, G }) =>
        assert.strictEqual(
          (await call('PUT', `${G}/residents/102`, { cookie, body: { entryCode: '4321' } })).status,
          200,
        ),
    });
    assert.strictEqual(job.state, 'failed', JSON.stringify(job.log));
    // Only 102's entry code saved during the send is lost: the board holds card 00777, and card-only edits leave names.bin untouched.
    assert.ok(
      jobLines(job).includes(
        `Your 1 unsent change was dropped and the working copy now matches the gate: ${DROP_REASON}`,
      ),
      JSON.stringify(job.log),
    );
    const outcome = `Your 1 unsent change was dropped: ${DROP_REASON}. The working copy now matches the gate except for the Area codes setting (10 Area Codes), which was converted again and is unsent.`;
    assert.strictEqual(
      job.error,
      `Check pull differs from what was sent: {"phone.bin":[0]}. ${outcome}`,
    );
    assert.doesNotMatch(dk.toText(job.error), /still unsent/);
    assert.ok(
      jobLines(job).includes(
        'Working copy converted to the Area codes setting (10 Area Codes) again; the conversion is unsent',
      ),
      JSON.stringify(job.log),
    );
    const drops = await dropEvents(store, phone);
    assert.deepStrictEqual(
      drops.map((e) => [e.user, e.action, e.summary, e.revertible]),
      [['alice', 'send', `Check after the send failed. ${outcome}`, false]],
    );
    // The job writes its own History entry after its state changes (and after queueing the alert), so wait for it.
    let sendEvent;
    for (const deadline = Date.now() + 5000; !sendEvent && Date.now() < deadline;) {
      sendEvent = (await dk.listHistory(store, phone)).find(
        (e) => e.summary === 'Send to gate failed',
      );
      if (!sendEvent) await new Promise((resolve) => setTimeout(resolve, 40));
    }
    assert.deepStrictEqual(
      [sendEvent?.result, sendEvent?.error, sendEvent?.details],
      ['failed', job.error, undefined],
    );
    // The working copy is the board's, in 10 mode again: what the board did not take and the edit saved meanwhile are gone.
    assert.strictEqual(
      must((await dk.getPrefs(store, phone)).gateConfig).areaCodes,
      '10 Area Codes',
    );
    assert.deepStrictEqual(
      [
        await baseModes(store),
        await workingMode(store),
        (await dk.cacheStatus(store, phone)).edited,
      ],
      [[255], 10, true],
    );
    const w = await working(store);
    assert.deepStrictEqual(
      [must(residentOn(w, '101')).cards, must(residentOn(w, '102')).entryCode],
      [['00508', '00777'], '5678'],
    );
    assert.ok(
      dk.convertAreaCodeMode(await baseBoard(store), 10).phone.equals(w.phone),
      'the working copy is the base converted',
    );
    assert.deepStrictEqual(
      must(residentOn(boardBuffers(board), '101')).cards,
      ['00508', '00777'],
      'the board took the card',
    );
    const preview = await call('GET', `${G}/send`, { cookie });
    // The conversion is what a send would carry: no resident or card, only the area-code layout row.
    assert.deepStrictEqual(
      [preview.status, changeList(preview.body).map((row) => row.label)],
      [200, ['Layout']],
      JSON.stringify(preview.body),
    );
    assert.ok(
      ((preview.body.changedBlocks as Record<string, number[]>)['names.bin'] ?? []).length > 0,
      JSON.stringify(preview.body),
    );
  }),
);

test(
  'server: when the board took only cards.bin of a send carrying an Area codes conversion, the setting and the working copy agree again, and the next send converts the board',
  { timeout: 60000 },
  withServer(async ({ store, call, dks }) => {
    const { cookie, G, phone, board, job } = await sendConversionPartly(store, call, dks, {
      keep: ['names.bin', 'phone.bin'],
    });
    assert.strictEqual(job.state, 'failed', JSON.stringify(job.log));
    // The board holds the one card sent, so the send lost nothing but the conversion, which is pending again.
    const outcome = `None of your unsent changes to residents, cards or settings were lost: ${DROP_REASON}. The working copy now matches the gate except for the Area codes setting (10 Area Codes), which was converted again and is unsent.`;
    assert.strictEqual(
      job.error,
      `Check pull differs from what was sent: {"phone.bin":[0]}. ${outcome}`,
    );
    assert.ok(
      jobLines(job).includes(
        `None of your unsent changes to residents, cards or settings were lost and the working copy now matches the gate: ${DROP_REASON}`,
      ),
      JSON.stringify(job.log),
    );
    assert.deepStrictEqual(
      (await dropEvents(store, phone)).map((e) => e.summary),
      [`Check after the send failed. ${outcome}`],
    );
    const setting = must((await dk.getPrefs(store, phone)).gateConfig).areaCodes;
    assert.deepStrictEqual(
      [setting, await baseModes(store), await workingMode(store)],
      ['10 Area Codes', [255], dk.areaCodeLimit(setting)],
    );
    assert.strictEqual(
      (await call('POST', `${G}/send`, { cookie, body: { confirm: true } })).status,
      202,
    );
    const next = await endedJob(call, cookie, G);
    assert.deepStrictEqual(
      [next.state, next.error ?? null],
      ['done', null],
      JSON.stringify(next.log),
    );
    assert.deepStrictEqual(
      [
        await baseModes(store),
        await workingMode(store),
        (await dk.cacheStatus(store, phone)).edited,
      ],
      [[10], 10, false],
    );
    assert.deepStrictEqual(must(residentOn(boardBuffers(board, 10), '101')).cards, [
      '00508',
      '00777',
    ]);
  }),
);

test(
  "server: when the board's files after a failed check cannot take the Area codes setting, the send stays failed, the working copy is the board's, and the error says to save the setting again",
  { timeout: 60000 },
  withServer(async ({ store, call, dks }) => {
    // Eleven area codes in use at the gate; the working copy clears one before Area codes 10 is saved.
    let files: dk.BoardBuffers = syntheticGate();
    for (let i = 0; i < 11; i++)
      files = dk.addEntry(files, {
        directoryCode: String(110 + i),
        name: `Area, R${i}`,
        areaCode: String(300 + i),
        phone: '5550100',
      });
    const { cookie, G, phone, board, job } = await sendConversionPartly(store, call, dks, {
      keep: ['names.bin', 'phone.bin'],
      files,
      edits: [{ code: '110', phone: '', areaCode: '' }],
    });
    assert.strictEqual(job.state, 'failed', JSON.stringify(job.log));
    // Only 110's cleared phone number is lost: the board holds card 00777, and the entries the edits re-sorted only moved.
    assert.ok(
      jobLines(job).includes(
        `Your 1 unsent change was dropped and the working copy now matches the gate: ${DROP_REASON}`,
      ),
      JSON.stringify(job.log),
    );
    const codes = Array.from({ length: 11 }, (_, i) => 300 + i).join(', ');
    const outcome = `Your 1 unsent change was dropped and the working copy now matches the gate: ${DROP_REASON}. The Area codes setting (10 Area Codes) no longer matches the gate's files and must be saved again. The working copy uses 11 area codes (${codes}). Reduce them to 10 or fewer first.`;
    assert.strictEqual(
      job.error,
      `Check pull differs from what was sent: {"names.bin":[0,1,20,31,32,33],"phone.bin":[0,1]}. ${outcome}`,
    );
    assert.ok(
      jobLines(job).includes(
        `Couldn't convert the working copy to the Area codes setting (10 Area Codes) again: The working copy uses 11 area codes (${codes}). Reduce them to 10 or fewer first.`,
      ),
      JSON.stringify(job.log),
    );
    assert.deepStrictEqual(
      (await dropEvents(store, phone)).map((e) => e.summary),
      [`Check after the send failed. ${outcome}`],
    );
    assert.deepStrictEqual(
      [
        await baseModes(store),
        await workingMode(store),
        (await dk.cacheStatus(store, phone)).edited,
      ],
      [[255], 255, false],
    );
    const w = await working(store);
    for (const name of ['names', 'phone', 'cards'] as const)
      assert.ok(
        w[name].equals(board[`${name}.bin`]),
        `the working copy's ${name}.bin is the board's`,
      );
    assert.strictEqual(
      must((await dk.getPrefs(store, phone)).gateConfig).areaCodes,
      '10 Area Codes',
    );
    assert.strictEqual((await call('GET', `${G}/job`, { cookie })).body.state, 'failed');
  }),
);

test(
  "server: when the board's files after a failed check fail their round-trip check, the error says editing is locked and does not ask to save the Area codes setting again",
  { timeout: 60000 },
  withServer(async ({ store, call, dks }) => {
    // Area codes in use; the board takes the 10-mode phone.bin and cards.bin and keeps its 255-mode names.bin. 102's
    // entry code is saved during the send.
    let files: dk.BoardBuffers = syntheticGate();
    files = dk.addEntry(files, {
      directoryCode: '110',
      name: 'Area, A',
      areaCode: '312',
      phone: '5550142',
    });
    files = dk.addEntry(files, {
      directoryCode: '111',
      name: 'Area, B',
      areaCode: '773',
      phone: '8670177',
    });
    const { phone, job } = await sendConversionPartly(store, call, dks, {
      keep: ['names.bin'],
      files,
      during: async ({ cookie, G, board }) => {
        // Flip the vendor-shown flag on the returned 255-mode names.bin so the check pull fails round-trip.
        board['names.bin'][0xf94 + 15] = 0x21;
        assert.strictEqual(
          (await call('PUT', `${G}/residents/102`, { cookie, body: { entryCode: '4321' } })).status,
          200,
        );
      },
    });
    assert.strictEqual(job.state, 'failed', JSON.stringify(job.log));
    const outcome =
      "Your 1 unsent change was dropped and the working copy now matches the gate: the new pull can't be edited (its round-trip check failed).";
    assert.strictEqual(
      job.error,
      `Check pull differs from what was sent: {"names.bin":[0,20,31]}. ${outcome}`,
    );
    assert.ok(
      !jobLines(job).some(
        (line) => line.startsWith("Couldn't convert") || line.startsWith('Working copy converted'),
      ),
      JSON.stringify(job.log),
    );
    assert.deepStrictEqual(
      (await dropEvents(store, phone)).map((e) => e.summary),
      [`Check after the send failed. ${outcome}`],
    );
    assert.deepStrictEqual(
      [
        await baseModes(store),
        await workingMode(store),
        (await dk.cacheStatus(store, phone)).edited,
      ],
      [[255], 255, false],
    );
  }),
);

test(
  'server: when a failed check drops a working copy whose changes the board all holds, the error says none was lost and no History entry is written',
  { timeout: 60000 },
  withServer(async ({ store, call, dks }) => {
    // The board takes the whole send (card 00777 and the Area codes conversion), and its talk time is changed at the keypad.
    const { phone, job } = await sendConversionPartly(store, call, dks, {
      keep: [],
      during: async ({ board }) => {
        board['names.bin'] = dk.applyGateSettings(board['names.bin'], { talkTime: '2:30' }).buffer;
      },
    });
    assert.strictEqual(job.state, 'failed', JSON.stringify(job.log));
    const line = `None of your unsent changes to residents, cards or settings were lost and the working copy now matches the gate: ${DROP_REASON}`;
    assert.ok(jobLines(job).includes(line), JSON.stringify(job.log));
    assert.strictEqual(
      job.error,
      `Check pull differs from what was sent: {"names.bin":[0]}. ${line}.`,
    );
    assert.deepStrictEqual(await dropEvents(store, phone), []);
    assert.deepStrictEqual(
      [
        await baseModes(store),
        await workingMode(store),
        (await dk.cacheStatus(store, phone)).edited,
      ],
      [[10], 10, false],
    );
  }),
);

test(
  'server: on a board without security levels, a level set on a cleared entry is saved, and blocks the send once the entry is filled in',
  withServer(async ({ store, call, dks }) => {
    const phone = GATE_A.phoneNumber;
    const { cookie } = await gateLoginAs(store, call, phone);
    // A board without MemPLUS (names.bin 0xFB = 0x00), where a blank phone record's byte 8 is 0xFF; 101 is at level 0
    // with no floor.
    const files = syntheticGate();
    files.names[0xfb] = 0x00;
    files.phone[8] = 0xff;
    files.phone[9] = 0xff;
    await pullInto(store, files);
    await dk.ensureCache(store, phone);
    await dk.setGateBoardProfile(store, phone, {
      boardModel: '1834',
      boardRevision: null,
      memPlus: null,
    });
    const G = `/api/gates/${phone}`;
    const edit = (body: Record<string, unknown>) =>
      call('PUT', `${G}/residents/101`, { cookie, body });
    const board = { 'names.bin': files.names, 'phone.bin': files.phone, 'cards.bin': files.cards };
    dks.setResidentFiles(board);

    // An entry left with nothing but a level is blank, so its level is not refused; nor is filling it in again.
    const cleared = await edit({ name: '', phone: '', entryCode: '', cards: [], securityLevel: 1 });
    assert.strictEqual(cleared.status, 200, JSON.stringify(cleared.body));
    const filled = await edit({ name: 'Back, Again', phone: '5550199' });
    assert.strictEqual(filled.status, 200, JSON.stringify(filled.body));

    // The send sees a named entry at level 1.
    const preview = await call('GET', `${G}/send`, { cookie });
    assert.strictEqual(preview.status, 200);
    assert.deepStrictEqual(
      blockerList(preview.body).map((blocker) => [blocker.change?.key, blocker.change?.fields]),
      [['101', [{ field: 'Security', fieldKey: 'securityLevel', from: '0', to: '1' }]]],
    );
    const send = await call('POST', `${G}/send`, { cookie, body: { confirm: true } });
    assert.strictEqual(send.status, 409, JSON.stringify(send.body));
    assert.notStrictEqual((await call('GET', `${G}/job`, { cookie })).body.what, 'send');
    assert.strictEqual(board['names.bin'], files.names, 'nothing reached the board');

    // Level 0 again clears the blocker.
    assert.strictEqual((await edit({ securityLevel: 0 })).status, 200);
    assert.deepStrictEqual((await call('GET', `${G}/send`, { cookie })).body.sendBlockers, []);
    const accepted = await call('POST', `${G}/send`, { cookie, body: { confirm: true } });
    assert.strictEqual(accepted.status, 202, JSON.stringify(accepted.body));
    const job = await endedJob(call, cookie, G);
    assert.deepStrictEqual([job.what, job.state], ['send', 'done'], JSON.stringify(job));
  }),
);

test(
  'server: a send of a working copy with a card assigned twice is refused with the duplicates, by the preview and by POST /send',
  withServer(async ({ store, call, dks }) => {
    const phone = GATE_A.phoneNumber;
    const { cookie } = await gateLoginAs(store, call, phone);
    // Another program wrote the board with card 00508 assigned to 101 and to 102 (slot 3); the pull keeps both.
    const files = syntheticGate();
    Buffer.from([0x01, 0xfc, 0xf1, 0x02]).copy(files.cards, 12);
    await pullInto(store, files);
    await dk.ensureCache(store, phone);
    const G = `/api/gates/${phone}`;
    assert.strictEqual(
      (await call('PUT', `${G}/settings`, { cookie, body: { talkTime: '2:00' } })).status,
      200,
    );
    const board = { 'names.bin': files.names, 'phone.bin': files.phone, 'cards.bin': files.cards };
    dks.setResidentFiles(board);
    const text =
      'Fix these before sending: Card 00508 is assigned to directory code 101 (Smith, J) and directory code 102 (ACME Deliveries)';
    const preview = await call('GET', `${G}/send`, { cookie });
    assert.deepStrictEqual([preview.status, preview.body.error], [409, text]);
    const send = await call('POST', `${G}/send`, { cookie, body: { confirm: true } });
    assert.deepStrictEqual([send.status, send.body.error], [409, text]);
    assert.notStrictEqual((await call('GET', `${G}/job`, { cookie })).body.what, 'send');
    assert.strictEqual(board['names.bin'], files.names, 'nothing reached the board');
  }),
);

test(
  'server: a card assigned twice only in the working copy, by a restore from the pull archive, is refused by the preview and by POST /send',
  withServer(async ({ store, call, dks }) => {
    const phone = GATE_A.phoneNumber;
    const { cookie } = await gateLoginAs(store, call, phone);
    const G = `/api/gates/${phone}`;
    const pullResidents = async () => {
      assert.strictEqual(
        (await call('POST', `${G}/pull`, { cookie, body: { what: 'residents' } })).status,
        202,
      );
      const job = await endedJob(call, cookie, G);
      assert.deepStrictEqual([job.what, job.state], ['residents', 'done'], JSON.stringify(job));
    };
    // Another program wrote card 00508 to 101 and to 102 (slot 3), and the board was pulled; it was then corrected to
    // 101 only and pulled again. Restoring the first pull brings the duplicate back into the working copy alone.
    const doubled = syntheticGate();
    Buffer.from([0x01, 0xfc, 0xf1, 0x02]).copy(doubled.cards, 12);
    dks.setResidentFiles({
      'names.bin': doubled.names,
      'phone.bin': doubled.phone,
      'cards.bin': doubled.cards,
    });
    await pullResidents();
    const files = syntheticGate();
    const board = { 'names.bin': files.names, 'phone.bin': files.phone, 'cards.bin': files.cards };
    dks.setResidentFiles(board);
    await pullResidents();
    const pulls = (await call('GET', `${G}/pull-archive`, { cookie })).body.pulls as Array<{
      id: number;
    }>;
    assert.strictEqual(pulls.length, 2);
    const restored = await call(
      'POST',
      `${G}/pull-archive/${Math.min(...pulls.map((pull) => pull.id))}/restore`,
      { cookie, body: {} },
    );
    assert.strictEqual(restored.status, 200, JSON.stringify(restored.body));
    const cardOwners = (bufs: dk.BoardBuffers) =>
      dk
        .residentRows(bufs)
        .rows.filter((row) => row.cards.includes('00508'))
        .map((row) => row.directoryCode);
    const base = must(await dk.readBaseFiles(store, phone));
    assert.deepStrictEqual(
      cardOwners(dk.toBoardBuffers(base.files, base.mode)),
      ['101'],
      'the base holds the card once',
    );
    assert.deepStrictEqual(
      cardOwners(await working(store)),
      ['101', '102'],
      'the working copy holds it twice',
    );

    const text =
      'Fix these before sending: Card 00508 is assigned to directory code 101 (Smith, J) and directory code 102 (ACME Deliveries)';
    const preview = await call('GET', `${G}/send`, { cookie });
    assert.deepStrictEqual([preview.status, preview.body.error], [409, text]);
    const send = await call('POST', `${G}/send`, { cookie, body: { confirm: true } });
    assert.deepStrictEqual([send.status, send.body.error], [409, text]);
    assert.notStrictEqual((await call('GET', `${G}/job`, { cookie })).body.what, 'send');
    assert.strictEqual(board['names.bin'], files.names, 'nothing reached the board');
  }),
);
