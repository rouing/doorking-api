// Run with: node --test test/gate-cache.test.ts
import test from 'node:test';
import assert from 'node:assert';
import cp from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import * as dk from '../index.ts';
import { Application } from '../web/app.ts';
import { withLogContext as withContext } from '../src/logging.ts';
import { helpPage, markdownToHtml } from '../src/markdown.ts';
import { loadData, RESET_SUMMARY, RESTORE_SUMMARY_PREFIX } from '../web/editing.ts';
import { isoCBOR } from '@simplewebauthn/server/helpers';

// What the tests read back from the database.
async function getGateState(store: dk.Store, phone: string) {
  const row = await dk.one<{ pulled_at: string; round_trip_ok: boolean; problems: dk.RoundTripProblem[]; rebuild_ok: boolean | null;
    rebuild_problems: dk.RoundTripProblem[] | null }>(store,
    'SELECT pulled_at, round_trip_ok, problems, rebuild_ok, rebuild_problems FROM gate_state WHERE phone = $1', [dk.phoneDigits(phone)]);
  return { pulledAt: row!.pulled_at, roundTripOk: row!.round_trip_ok, problems: row!.problems, rebuildOk: row!.rebuild_ok, rebuildProblems: row!.rebuild_problems! };
}
async function gateStateCounts(store: dk.Store, phone: string): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const table of ['gate_residents', 'gate_cards', 'gate_settings']) {
    out[table] = (await dk.one<{ n: number }>(store, `SELECT COUNT(*) AS n FROM ${table} WHERE phone = $1`, [dk.phoneDigits(phone)]))!.n;
  }
  return out;
}
const txHistoryCount = async (store: dk.Store, phone: string): Promise<number> =>
  (await dk.one<{ n: number }>(store, 'SELECT COUNT(*) AS n FROM tx_history WHERE phone = $1', [dk.phoneDigits(phone)]))!.n;

const SIZE = 1024;

test('help page: the user guide renders, every "#section" link has its heading, text is escaped', () => {
  const html = helpPage(fs.readFileSync(path.join(import.meta.dirname, '..', 'docs', 'MANUAL.md'), 'utf8'));
  const ids = new Set([...html.matchAll(/ id="([^"]+)"/g)].map((m) => m[1]));
  const links = [...html.matchAll(/href="#([^"]+)"/g)].map((m) => m[1]);
  assert.ok(links.length > 10);
  assert.deepStrictEqual(links.filter((l) => !ids.has(l)), []);
  assert.ok(html.includes('<table>') && html.includes('<blockquote>') && html.includes('<ol>'));
  assert.strictEqual(markdownToHtml('hi <script>x</script> **b** `<c>`'), '<p>hi &lt;script&gt;x&lt;/script&gt; <strong>b</strong> <code>&lt;c&gt;</code></p>');
  assert.strictEqual(markdownToHtml('[x](javascript:alert(1))'), '<p>[x](javascript:alert(1))</p>'); // only #… and http(s) links
  assert.strictEqual(markdownToHtml('![x](javascript:alert(1))'), '<p>![x](javascript:alert(1))</p>'); // no javascript: images
  assert.strictEqual(markdownToHtml('- one\n  more\n- two').replace(/\s+/g, ' '), '<ul> <li>one more</li> <li>two</li> </ul>');
});

function pulledDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-cache-'));
  for (const [i, name] of ['names.bin', 'phone.bin', 'cards.bin'].entries()) {
    fs.writeFileSync(path.join(dir, name), Buffer.alloc(SIZE, i + 1));
  }
  return dir;
}

function withDir(fn) {
  return async () => {
    const dir = pulledDir();
    try { await fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  };
}

test('history patch reverts a change, and refuses when a later change touched the same bytes', () => {
  const before = Buffer.alloc(64, 0x20);
  const after = Buffer.from(before);
  after.write('Smith', 10, 'latin1');
  const patch = dk.diffBuffers(before, after);
  assert.strictEqual(patch.runs.length, 1);
  const other = Buffer.from(after);
  other[40] = 0x41; // a later edit elsewhere is kept
  const back = dk.undoPatch(other, patch);
  assert.strictEqual(back.toString('latin1', 10, 15), '     ');
  assert.strictEqual(back[40], 0x41);
  const clash = Buffer.from(after);
  clash[11] = 0x41; // a later edit to the same bytes
  assert.strictEqual(dk.undoPatch(clash, patch), null);
  // Size changes (area-code layout) keep whole files.
  const bigger = Buffer.alloc(80, 0x20);
  const whole = dk.diffBuffers(before, bigger);
  assert.ok(whole.whole);
  assert.ok(dk.undoPatch(bigger, whole).equals(before));
  assert.strictEqual(dk.undoPatch(Buffer.alloc(80, 0), whole), null);
});

// Test database: TEST_DATABASE_URL, else config.json's database login with database.testName (doorking_test).
// Each store gets its own schema, dropped afterwards; dir holds its key file.
function testConnection() {
  if (process.env.TEST_DATABASE_URL) return { connectionString: process.env.TEST_DATABASE_URL };
  try {
    const { database } = dk.loadConfig({ args: [] });
    return dk.connectionSettings(database, database.testName);
  } catch {
    const raw = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '..', 'config.json'), 'utf8')) as { database?: Record<string, unknown> };
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-testdb-'));
    try {
      const f = path.join(tmp, 'config.json');
      fs.writeFileSync(f, JSON.stringify({ database: raw.database || {} }), { mode: 0o600 });
      const { database } = dk.loadConfig({ file: f, env: {}, args: [] });
      return dk.connectionSettings(database, database.testName);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
}
const TEST_DB = testConnection();
const testStore = (dir) => dk.openStore({ connection: TEST_DB, keyFile: path.join(dir, 'key'),
  schema: `t_${crypto.randomBytes(6).toString('hex')}` });
async function dropStore(store) {
  await store.pool.query(`DROP SCHEMA ${store.schema} CASCADE`);
  await dk.closeStore(store);
}

// Runs fn(store, dir) with an empty database schema and a fresh temp folder.
function withStore(fn) {
  return withDir(async (dir) => {
    const store = await testStore(path.join(dir, 'store'));
    try { await fn(store, dir); } finally { await dropStore(store); }
  });
}
const T1 = '2026-01-01T08:00:00.000Z';
const PW = 'correct horse battery';
const NEW_PW = 'another long secret';
const GATE_A = { phoneNumber: '5550100', masterCode: '1234', dksUser: 'dksuser', dksPassword: 'dks-secret' };
const T2 = '2026-01-02T08:00:00.000Z';

// A small but realistic set of board files: settings blank as on a real gate (display text spaces, security relay
// and floor masks 00, the rest FF), three directory entries with phone records, and two cards.
function syntheticGate() {
  const names = Buffer.alloc(64000, 0xff);
  for (const f of dk.GATE_SETTING_FIELDS) {
    if (f.type.maxLength) names.fill(0x20, f.offset, f.offset + f.type.size);
    if (/^sec\d+tz\d(Relays|Floors)$/.test(f.key)) names.fill(0, f.offset, f.offset + f.type.size);
  }
  for (const [from, to] of [[0x100, 0x114], [0x144, 0x145], [0x179, 0x18d]]) names.fill(0x20, from, to); // blank display text
  names[0x40] = 3; // directory code digits
  for (const [o, n, code, flag] of [[0xf80, 'Smith, J', ' 101', 0x20], [0xf94, 'ACME Deliveries', ' 102', 0x01], [0xfa8, '', ' 103', 0x00]]) {
    names.write(n.padEnd(15, ' '), o, 15, 'latin1');
    names[o + 15] = flag;
    names.write(code, o + 16, 4, 'latin1');
  }
  const phone = Buffer.alloc(30080, 0xff);
  Buffer.from([0xf1, 0x01, 0xff, 0x74, 0xf0, 0xe6, 0x12, 0x34, 0x21, 0x05]).copy(phone, 0);
  Buffer.from([0xf1, 0x02, 0xff, 0xff, 0xff, 0xff, 0x56, 0x78, 0x03, 0xff]).copy(phone, 10);
  Buffer.from([0xf1, 0x03, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01, 0xff]).copy(phone, 20);
  const cards = Buffer.alloc(32000, 0xff);
  Buffer.from([0x01, 0xf8, 0xf1, 0x01, 0x3e, 0x70, 0xff, 0xff]).copy(cards, 8); // slot 2: 00504 -> 101; slot 3: 15984, no code
  return { names, phone, cards, areaCodeMode: 255 };
}

// The working copy of PHONE: pulled files are the synthetic gate; edits go through the app's edit functions.
const PHONE = '5550100';
async function seedGate(store, phone = PHONE) {
  await dk.run(store, `INSERT INTO managed_gates (phone, master_code, dks_user, dks_password, added_by, added_at, verified)
    VALUES ($1, $2, 'dksuser', $3, 'test', $4, true) ON CONFLICT (phone) DO NOTHING`,
  [dk.phoneDigits(phone), dk.encrypt(store, ''), dk.encrypt(store, 'dks-secret'), T1]);
}
const pullInto = async (store, files = syntheticGate()) => {
  await seedGate(store, PHONE);
  return dk.applyPull(store, PHONE,
    { 'names.bin': files.names, 'phone.bin': files.phone, 'cards.bin': files.cards }, files.areaCodeMode ?? 255);
};
function withPull(fn) {
  return withStore(async (store, dir) => { await pullInto(store); await fn(store, dir); });
}
const working = async (store) => {
  const f = await dk.readCacheFiles(store, PHONE);
  return { names: f['names.bin'].data, phone: f['phone.bin'].data, cards: f['cards.bin'].data, areaCodeMode: f['names.bin'].mode };
};
const saveWorking = (store, b) => dk.writeCacheFiles(store, PHONE, { 'names.bin': b.names, 'phone.bin': b.phone, 'cards.bin': b.cards }, b.areaCodeMode);
const setTalkTime = async (store, value) => dk.writeCacheFile(store, PHONE, 'names.bin',
  dk.applyGateSettings((await working(store)).names, { talkTime: value }).buffer, 255);
const MAP_SIZE = 64000 / 128;

test('ensureCache makes a working copy from the pull: files stored encrypted, the working copy as values', withPull(async (store) => {
  const status = await dk.ensureCache(store, PHONE);
  assert.deepStrictEqual([status.exists, status.edited, status.conflicts], [true, false, []]);
  const pulled = syntheticGate();
  const w = await working(store);
  for (const n of ['names', 'phone', 'cards']) assert.ok(w[n].equals(pulled[n]), `${n}.bin is built back exactly`);
  const raw = (await store.db.query("SELECT data FROM gate_files WHERE copy = 'base' AND name = 'names.bin'")).rows[0].data;
  assert.ok(!raw.includes(Buffer.from('Smith, J')), 'stored encrypted');
  assert.strictEqual((await store.db.query("SELECT COUNT(*) AS n FROM gate_files WHERE copy = 'working'")).rows[0].n, 0);
  assert.deepStrictEqual(await gateStateCounts(store, PHONE), { gate_residents: 3, gate_cards: 2, gate_settings: dk.GATE_SETTING_FIELDS.length - 1 });
}));

test('ensureCache fails when nothing was pulled', withStore(async (store) => {
  await assert.rejects(() => dk.ensureCache(store, PHONE), (e) => e.status === 404);
}));

test('an edit is stored as values; the files and change map are built from base + values', withPull(async (store) => {
  await dk.ensureCache(store, PHONE);
  assert.deepStrictEqual(await setTalkTime(store, '2:30'), { changedBlocks: [0] });
  const map = await dk.cacheFileData(store, PHONE, 'names.map');
  assert.strictEqual(map.length, MAP_SIZE);
  assert.deepStrictEqual([...map.keys()].filter((i) => map[i]), [0]);
  assert.strictEqual((await store.db.query("SELECT value FROM gate_settings WHERE key = 'talkTime'")).rows[0].value, '2:30');
  assert.ok((await dk.readBaseFiles(store, PHONE)).files['names.bin'].equals(syntheticGate().names), 'the gate\'s copy is unchanged');
  assert.strictEqual((await dk.cacheStatus(store, PHONE)).edited, true);
}));

test('resident edits, adds, deletes and removed codes are stored as values and rebuild exactly', withPull(async (store) => {
  await dk.ensureCache(store, PHONE);
  let b = dk.applyResidentEdit(await working(store), { directoryCode: '101', name: 'Smith, Joan', entryCode: '4711', cards: ['00504', '12001'] });
  await saveWorking(store, b);
  b = dk.addEntry(await working(store), { directoryCode: '105', name: 'Adams, A', phone: '5551234', areaCode: '512' });
  await saveWorking(store, b);
  b = dk.removeDirectoryCode(dk.deleteResident(await working(store), '102'), '103');
  await saveWorking(store, b);
  const w = await working(store);
  assert.ok(w.names.equals(b.names) && w.phone.equals(b.phone) && w.cards.equals(b.cards));
  const res = (await store.db.query('SELECT directory_code, name, type, entry_code, area_code FROM gate_residents ORDER BY directory_code')).rows;
  assert.deepStrictEqual(res, [
    { directory_code: '101', name: 'Smith, Joan', type: 'Resident', entry_code: '4711', area_code: '' },
    { directory_code: '102', name: '', type: 'Resident', entry_code: '', area_code: '' },
    { directory_code: '105', name: 'Adams, A', type: 'Resident', entry_code: '', area_code: '512' },
  ]);
  assert.deepStrictEqual((await store.db.query('SELECT card_number FROM gate_cards ORDER BY slot')).rows.map((r) => r.card_number),
    ['12001', '00504', '15984']);
}));

test('a new code added after a rename keeps its place, and a digit-count decrease wipes the directory', withPull(async (store) => {
  await dk.ensureCache(store, PHONE);
  await saveWorking(store, dk.applyResidentEdit(await working(store), { directoryCode: '101', name: 'Zed, Smith' }));
  const added = dk.addEntry(await working(store), { directoryCode: '104', name: 'Moore, M' });
  await saveWorking(store, added);
  assert.ok((await working(store)).names.equals(added.names));
  const wiped = dk.convertDirDigits(await working(store), 2);
  await saveWorking(store, wiped);
  const w = await working(store);
  assert.ok(w.names.equals(wiped.names) && w.phone.equals(wiped.phone));
  assert.strictEqual((await store.db.query('SELECT COUNT(*) AS n FROM gate_residents')).rows[0].n, 0);
}));

test('an edit that the values cannot describe is refused, and nothing is saved', withPull(async (store) => {
  await dk.ensureCache(store, PHONE);
  const names = Buffer.from((await working(store)).names);
  names[0x2000] ^= 0xff; // free space after the directory: no value describes it
  await assert.rejects(() => dk.writeCacheFile(store, PHONE, 'names.bin', names, 255), (e) => e.status === 409 && /can't be stored/.test(e.message));
  assert.strictEqual((await dk.cacheStatus(store, PHONE)).edited, false);
  await assert.rejects(() => dk.writeCacheFile(store, PHONE, 'names.bin', Buffer.alloc(100), 255), /must stay 64000 bytes/);
  await assert.rejects(() => dk.writeCacheFile(store, PHONE, 'rcv_out.bin', Buffer.alloc(100), 255), (e) => e.status === 404);
}));

test('editing is locked when the pull fails the round-trip check', withStore(async (store) => {
  const gate = syntheticGate();
  gate.names[0x07] = 0x0c; // not a tone digit: can't be written back
  await pullInto(store, gate);
  await dk.ensureCache(store, PHONE);
  await assert.rejects(() => setTalkTime(store, '2:30'), (e) => e.status === 409 && /locked/.test(e.message));
}));

test('names.bin may switch area-code layout: a 63,104-byte base converted to 255 grows by 0x380', withStore(async (store) => {
  await pullInto(store, shortTenGate());
  const s1 = dk.convertAreaCodeMode(await working(store), 255);
  assert.strictEqual(s1.names.length, 64000);
  await saveWorking(store, s1);
  assert.strictEqual((await working(store)).names.length, 64000);
  assert.strictEqual((await dk.cacheFileData(store, PHONE, 'names.map')).length, Math.ceil(64000 / 128));
  assert.ok((await dk.prepareSend(store, PHONE)).changedBlocks['names.bin'].length > 0);
  // A 64,000-byte image converted to 10 area codes keeps its length.
  assert.strictEqual(dk.convertAreaCodeMode(syntheticGate(), 10).names.length, 64000);
}));

test('a residents pull updates the working copy at once, with unsent changes kept on top of the gate\'s', withStore(async (store) => {
  assert.strictEqual((await pullInto(store)).outcome, 'new');
  assert.strictEqual((await pullInto(store)).outcome, 'unchanged');
  const g1 = dk.applyResidentEdit(syntheticGate(), { directoryCode: '101', name: 'Smith, Jo' });
  assert.strictEqual((await pullInto(store, g1)).outcome, 'refreshed'); // no unsent changes: the working copy is the pull
  assert.ok((await working(store)).names.equals(g1.names));
  // Unsent here: talk time and 102's phone. Meanwhile at the gate: the outside line digit and 101's name.
  await setTalkTime(store, '2:30');
  await saveWorking(store, dk.applyResidentEdit(await working(store), { directoryCode: '102', phone: '5550142' }));
  const g2 = dk.applyResidentEdit(g1, { directoryCode: '101', name: 'Smith, John' });
  g2.names[0x1d] = 9;
  const r = await pullInto(store, g2);
  assert.deepStrictEqual([r.outcome, r.kept, r.fromGate, r.conflicts, r.notKept, r.status.conflicts], ['rebased', 2, 2, [], [], []]);
  const w = dk.decodeWorking(await working(store));
  assert.deepStrictEqual([w.settings.talkTime, w.settings.outsideLineDigit], ['2:30', '9']);
  const res = (code) => w.residents.find((x) => x.directoryCode === code);
  assert.deepStrictEqual([res('101').name, res('102').phone], ['Smith, John', dk.decodeWorking(dk.applyResidentEdit(g2, { directoryCode: '102', phone: '5550142' })).residents[1].phone]);
  // The gate's copy is the pull, and only the unsent changes differ from it.
  assert.ok((await dk.readBaseFiles(store, PHONE)).files['names.bin'].equals(g2.names));
  const unsent = dk.diffStates(dk.decodeWorking(g2), w);
  assert.deepStrictEqual([Object.keys(unsent.residents), Object.keys(unsent.settings)], [['102'], ['talkTime']]);
  // After a send the gate confirmed, nothing is unsent.
  await dk.replaceBase(store, PHONE, (await dk.prepareSend(store, PHONE)).files, 255);
  assert.deepStrictEqual([(await dk.cacheStatus(store, PHONE)).edited, (await dk.readBaseFiles(store, PHONE)).files['names.bin'].equals(g2.names)], [false, false]);
}));

test('an item changed differently at the gate and here is a conflict: the change here is kept until decided, sends wait', withPull(async (store) => {
  await setTalkTime(store, '2:30');
  await saveWorking(store, dk.applyResidentEdit(await working(store), { directoryCode: '101', name: 'Smith, Jane' }));
  const g = dk.applyResidentEdit(syntheticGate(), { directoryCode: '101', name: 'Smith, Joan' });
  g.names[0x10] = 90; // talk time 1:30 at the gate
  const r = await pullInto(store, g);
  assert.deepStrictEqual([r.outcome, r.kept, r.conflicts.map((c) => c.label)], ['rebased', 2, ['Directory code 101 (Smith, Jane)', 'Talk time (m:ss)']]);
  assert.deepStrictEqual(r.status.conflicts.map((c) => [c.kind, c.key, c.gate, c.mine]),
    [['resident', '101', 'Name "Smith, Joan"', 'Name "Smith, Jane"'], ['setting', 'talkTime', '"1:30"', '"2:30"']]);
  await assert.rejects(() => dk.prepareSend(store, PHONE), (e) => e.status === 409 && /2 conflict/.test(e.message));
  assert.strictEqual((await pullInto(store, g)).outcome, 'unchanged');
  assert.strictEqual((await dk.cacheStatus(store, PHONE)).conflicts.length, 2); // still to decide
  let st = await dk.resolveConflict(store, PHONE, { kind: 'setting', key: 'talkTime', choice: 'gate' });
  assert.deepStrictEqual(st.conflicts.map((c) => c.key), ['101']);
  assert.strictEqual(dk.decodeWorking(await working(store)).settings.talkTime, '1:30');
  st = await dk.resolveConflict(store, PHONE, { kind: 'resident', key: '101', choice: 'mine' });
  assert.deepStrictEqual(st.conflicts, []);
  assert.strictEqual(dk.decodeWorking(await working(store)).residents.find((x) => x.directoryCode === '101').name, 'Smith, Jane');
  assert.ok((await dk.prepareSend(store, PHONE)).changedBlocks['names.bin'].length);
  await assert.rejects(() => dk.resolveConflict(store, PHONE, { kind: 'resident', key: '101', choice: 'mine' }), (e) => e.status === 404);
  await assert.rejects(() => dk.resolveConflict(store, PHONE, { kind: 'resident', key: '101', choice: 'both' }), (e) => e.status === 400);
}));

test('a resident removed at the gate but changed here is a conflict; taking the gate\'s removes it', withPull(async (store) => {
  await saveWorking(store, dk.applyResidentEdit(await working(store), { directoryCode: '102', entryCode: '4321' }));
  const r = await pullInto(store, dk.removeDirectoryCode(syntheticGate(), '102'));
  assert.deepStrictEqual(r.status.conflicts.map((c) => [c.key, c.gate, c.mine]), [['102', 'removed', 'ACME Deliveries']]);
  await dk.resolveConflict(store, PHONE, { kind: 'resident', key: '102', choice: 'gate' });
  assert.deepStrictEqual(dk.decodeWorking(await working(store)).residents.map((x) => x.directoryCode), ['101', '103']);
  assert.strictEqual((await dk.cacheStatus(store, PHONE)).edited, false);
}));

test('a layout change drops unsent changes; a change the files can\'t take is reported and left out', withPull(async (store) => {
  await setTalkTime(store, '2:30');
  const r = await pullInto(store, dk.convertDirDigits(syntheticGate(), 4));
  assert.deepStrictEqual([r.outcome, r.dropped.count, (await dk.cacheStatus(store, PHONE)).edited], ['dropped', 1, false]);
  assert.match(r.dropped.reason, /digits/);
  // Here a new code 1104 gets entry code 9999; at the gate someone else (1105) got 9999 meanwhile.
  const base = await working(store);
  await saveWorking(store, dk.addEntry(base, { directoryCode: '1104', name: 'New, Person', entryCode: '9999' }));
  const g = dk.addEntry(base, { directoryCode: '1105', name: 'Gate, Added', entryCode: '9999' });
  const r2 = await pullInto(store, g);
  assert.deepStrictEqual([r2.outcome, r2.kept, r2.notKept.map((n) => n.label)], ['rebased', 0, ['Directory code 1104 (New, Person)']]);
  assert.match(r2.notKept[0].error, /9999/);
  assert.ok((await working(store)).names.equals(g.names));
}));

test('a layout change counts as dropped only the unsent changes the gate does not hold', withPull(async (store) => {
  // A card added to 101 and 102 renamed; the gate, now in 10 area-code mode, renamed 102 the same way.
  const edited = dk.applyResidentEdit(dk.applyResidentEdit(await working(store), { directoryCode: '101', cards: ['00504', '00777'] }),
    { directoryCode: '102', name: 'ACME Freight' });
  await saveWorking(store, edited);
  const renamed = dk.applyResidentEdit(syntheticGate(), { directoryCode: '102', name: 'ACME Freight' });
  const r = await pullInto(store, dk.convertAreaCodeMode(renamed, 10));
  assert.deepStrictEqual([r.outcome, r.dropped.count, r.status.edited], ['dropped', 1, false]);
  // A removed entry stays a dropped change when the gate's directory code digits changed (its codes are other ones).
  await dk.resetCache(store, PHONE);
  await saveWorking(store, dk.removeDirectoryCode(dk.deleteResident(await working(store), '102'), '102'));
  const digits = await pullInto(store, dk.convertDirDigits(syntheticGate(), 4));
  assert.deepStrictEqual([digits.outcome, digits.dropped.count], ['dropped', 1]);
}));

test('resetCache replaces saved edits with the last pull', withPull(async (store) => {
  await dk.ensureCache(store, PHONE);
  await setTalkTime(store, '2:30');
  const status = await dk.resetCache(store, PHONE);
  assert.deepStrictEqual([status.edited, status.conflicts], [false, []]);
  assert.ok((await working(store)).names.equals(syntheticGate().names));
  assert.ok((await dk.cacheFileData(store, PHONE, 'names.map')).equals(Buffer.alloc(MAP_SIZE)));
}));

test('resetCache drops the working copy when a gate file is missing', withPull(async (store) => {
  await dk.ensureCache(store, PHONE);
  await store.db.query("DELETE FROM gate_files WHERE copy = 'base' AND name = 'cards.bin'");
  const status = await dk.resetCache(store, PHONE);
  assert.strictEqual(status.files.find((f) => f.name === 'cards.bin').cached, false);
  assert.strictEqual(await dk.cacheFileData(store, PHONE, 'cards.bin'), null);
}));

test('cacheFileData only serves working-copy .bin and .map files', withPull(async (store) => {
  await dk.ensureCache(store, PHONE);
  assert.ok(await dk.cacheFileData(store, PHONE, 'names.bin'));
  assert.ok(await dk.cacheFileData(store, PHONE, 'phone.map'));
  for (const name of ['../names.bin', 'base/names.bin', 'rcv_out.bin', 'ACCOUNT.DAT', null]) {
    assert.strictEqual(await dk.cacheFileData(store, PHONE, name), null);
  }
}));

test('prepareSend returns every file with its .map and the changed blocks', withPull(async (store) => {
  await dk.ensureCache(store, PHONE);
  await dk.writeCacheFile(store, PHONE, 'names.bin', dk.applyGateSettings((await working(store)).names, { displayLine1: 'Welcome' }).buffer, 255);
  const { files, maps, changedBlocks } = await dk.prepareSend(store, PHONE);
  assert.deepStrictEqual(Object.keys(files).sort(), [...dk.CACHE_FILES].sort());
  assert.deepStrictEqual(changedBlocks, { 'names.bin': [3], 'phone.bin': [], 'cards.bin': [] });
  assert.strictEqual(maps['names.bin'][3], 1);
  assert.ok(files['names.bin'].equals((await working(store)).names));
}));

test('prepareSend refuses when nothing changed, files are missing, or conflicts wait', withPull(async (store) => {
  await dk.ensureCache(store, PHONE);
  await assert.rejects(() => dk.prepareSend(store, PHONE), (e) => e.status === 409 && /no changes/.test(e.message));
  await setTalkTime(store, '2:30');
  const newer = syntheticGate();
  newer.names[0x10] = 90;
  await pullInto(store, newer);
  await assert.rejects(() => dk.prepareSend(store, PHONE), (e) => e.status === 409 && /conflict/.test(e.message));
  await store.db.query("DELETE FROM gate_files WHERE copy = 'base' AND name = 'cards.bin'");
  await dk.resetCache(store, PHONE);
  await assert.rejects(() => dk.prepareSend(store, PHONE), (e) => e.status === 409 && /missing files/.test(e.message));
}));

test('tidied edits save to the working copy and are what a send writes', withPull(async (store) => {
  await dk.ensureCache(store, PHONE);
  // Fill the empty 103 with a name that sorts first, move card 504 to it, and give it an area code.
  let b = dk.applyResidentEdit(await working(store), { directoryCode: '101', cards: [] });
  b = dk.tidyBoard(dk.applyResidentEdit(b, { directoryCode: '103', name: 'Adams, A', cards: ['504', '7'], areaCode: '214', phone: '5550100' }));
  await saveWorking(store, b);
  const w = await working(store);
  assert.ok(w.names.equals(b.names) && w.cards.equals(b.cards) && w.phone.equals(b.phone));
  assert.deepStrictEqual(dk.parseNamesBin(w.names, w.areaCodeMode).directory.map((e) => e.directoryCode), ['103', '101', '102']);
  assert.deepStrictEqual([0, 4, 8, 12].map((o) => w.cards.subarray(o, o + 4).toString('hex')), ['0007f103', '01f8f103', '3e70ffff', 'ffffffff']);
  const sent = (await dk.prepareSend(store, PHONE)).files;
  assert.ok(sent['names.bin'].equals(b.names) && sent['cards.bin'].equals(b.cards));
}));

test('after a send, an edit saved while it ran is kept on top of the check pull', withPull(async (store) => {
  await dk.ensureCache(store, PHONE);
  await saveWorking(store, dk.applyResidentEdit(await working(store), { directoryCode: '101', name: 'Smith, Joan' }));
  const sent = (await dk.prepareSend(store, PHONE)).files;
  await saveWorking(store, dk.applyResidentEdit(await working(store), { directoryCode: '102', entryCode: '4321' })); // during the send
  const pulled = { ...sent }; // the gate now holds what was sent
  assert.strictEqual((await dk.verifySend(store, PHONE, pulled, sent)).matches, true);
  assert.strictEqual((await dk.verifySend(store, PHONE, sent)).matches, false); // the working copy moved on
  const r = await dk.acceptSentPull(store, PHONE, pulled, 255, sent, 255);
  assert.deepStrictEqual([r.outcome, r.kept, r.conflicts], ['rebased', 1, []]);
  const rows = dk.residentRows(await working(store)).rows;
  assert.deepStrictEqual([rows.find((x) => x.directoryCode === '101').name, rows.find((x) => x.directoryCode === '102').entryCode], ['Smith, Joan', '4321']);
  assert.ok((await dk.readBaseFiles(store, PHONE)).files['names.bin'].equals(sent['names.bin']));
}));

// A send of card 00777 added to 101, the given edits saved while it runs, and the check pull holding what was sent.
async function sendCardWithLaterEdits(store, ...later) {
  await dk.ensureCache(store, PHONE);
  await saveWorking(store, dk.tidyBoard(dk.applyResidentEdit(await working(store), { directoryCode: '101', cards: ['00504', '00777'] })));
  const sent = await dk.prepareSend(store, PHONE);
  for (const edit of later) await saveWorking(store, edit(await working(store)));
  return dk.acceptSentPull(store, PHONE, { ...sent.storedFiles }, 255, sent.storedFiles, sent.mode);
}
const cardsOf101 = (b) => dk.residentRows(b).rows.find((r) => r.directoryCode === '101').cards;
const withoutCard777 = (b) => dk.tidyBoard(dk.applyResidentEdit(b, { directoryCode: '101', cards: ['00504'] }));
const newEntryCode102 = (b) => dk.applyResidentEdit(b, { directoryCode: '102', entryCode: '4321' });
// The unsent changes as GET /send lists them: rows of the working copy against the base.
async function unsentRows(store) {
  const adapter = dk.getFamilyAdapter('series30');
  const files = await dk.readCacheFiles(store, PHONE);
  return adapter.directory.changeDetails(dk.extractFiles(adapter, files, 'base'), dk.extractMode(adapter, files, 'base'),
    dk.extractFiles(adapter, files, 'data'), dk.extractMode(adapter, files, 'data')).map((row) => row.label);
}
const baseBoard = async (store) => {
  const { files, mode } = await dk.readBaseFiles(store, PHONE);
  return { names: files['names.bin'], phone: files['phone.bin'], cards: files['cards.bin'], areaCodeMode: mode };
};

test('after a send, an edit saved while it ran that puts a sent item back stays an unsent change', withPull(async (store) => {
  const r = await sendCardWithLaterEdits(store, withoutCard777);
  assert.deepStrictEqual([r?.outcome, r?.kept, r?.fromGate, r?.conflicts], ['rebased', 1, 0, []]);
  assert.deepStrictEqual(cardsOf101(await working(store)), ['00504']);
  assert.deepStrictEqual(cardsOf101(await baseBoard(store)), ['00504', '00777'], 'the base is what the board holds');
  assert.deepStrictEqual(await unsentRows(store), ['Resident 101 (Smith, J)']);
}));

test('after a send, a sent item put back and an unrelated edit saved while it ran both stay unsent', withPull(async (store) => {
  const r = await sendCardWithLaterEdits(store, withoutCard777, newEntryCode102);
  assert.deepStrictEqual([r?.outcome, r?.kept, r?.fromGate, r?.conflicts], ['rebased', 2, 0, []]);
  const w = await working(store);
  assert.deepStrictEqual([cardsOf101(w), dk.residentRows(w).rows.find((x) => x.directoryCode === '102').entryCode], [['00504'], '4321']);
  assert.deepStrictEqual(cardsOf101(await baseBoard(store)), ['00504', '00777']);
  assert.deepStrictEqual(await unsentRows(store), ['Resident 101 (Smith, J)', 'Vendor 102 (ACME Deliveries)']);
}));

test('after a send, an unrelated edit saved while it ran is the only unsent change, and nothing is taken from the gate', withPull(async (store) => {
  const r = await sendCardWithLaterEdits(store, newEntryCode102);
  assert.deepStrictEqual([r?.outcome, r?.kept, r?.fromGate, r?.conflicts], ['rebased', 1, 0, []]);
  const w = await working(store);
  assert.deepStrictEqual([cardsOf101(w), dk.residentRows(w).rows.find((x) => x.directoryCode === '102').entryCode], [['00504', '00777'], '4321']);
  assert.deepStrictEqual(await unsentRows(store), ['Vendor 102 (ACME Deliveries)']);
}));

// A send of card 00777 added to 101 and 102's entry code 4321, the given edits saved while it runs, and a check pull
// of what was sent changed by gate(); the check does not verify.
async function sendWithFailedCheck(store, gate, ...later) {
  await dk.ensureCache(store, PHONE);
  await saveWorking(store, newEntryCode102(dk.tidyBoard(dk.applyResidentEdit(await working(store), { directoryCode: '101', cards: ['00504', '00777'] }))));
  const sent = await dk.prepareSend(store, PHONE);
  for (const edit of later) await saveWorking(store, edit(await working(store)));
  const board = gate(dk.toBoardBuffers(sent.storedFiles, sent.mode));
  return dk.applyPull(store, PHONE, { 'names.bin': board.names, 'phone.bin': board.phone, 'cards.bin': board.cards }, 255, new Date(),
    { files: sent.storedFiles, mode: sent.mode, verified: false });
}
const entryCodeOf102 = (b) => dk.residentRows(b).rows.find((x) => x.directoryCode === '102').entryCode;

test('after a failed check, a sent change the board did not take and that was changed again during the send is one unsent change with the later value', withPull(async (store) => {
  const r = await sendWithFailedCheck(store, (b) => dk.applyResidentEdit(b, { directoryCode: '102', entryCode: '5678' }),
    (b) => dk.applyResidentEdit(b, { directoryCode: '102', entryCode: '9999' }));
  assert.deepStrictEqual([r.outcome, r.kept, r.fromGate, r.conflicts, r.notKept], ['rebased', 1, 0, [], []]);
  const w = await working(store);
  assert.deepStrictEqual([cardsOf101(w), entryCodeOf102(w)], [['00504', '00777'], '9999']);
  assert.strictEqual(entryCodeOf102(await baseBoard(store)), '5678', 'the base is what the board holds');
  assert.deepStrictEqual(await unsentRows(store), ['Vendor 102 (ACME Deliveries)']);
}));

test('after a failed check, a sent card the board did not take is reported as not kept when the gate filled every card slot meanwhile, and an edit saved during the send is kept', withPull(async (store) => {
  // The board kept its cards.bin, and another program filled every free slot with a card of no directory code.
  const filled = (b) => {
    const cards = Buffer.from(syntheticGate().cards);
    for (let slot = 0; slot < cards.length / 4; slot++) {
      if (cards[slot * 4] !== 0xff) continue;
      const number = 20000 + slot;
      Buffer.from([number >> 8, number & 0xff, 0xff, 0xff]).copy(cards, slot * 4);
    }
    return { ...b, cards };
  };
  const r = await sendWithFailedCheck(store, filled, (b) => dk.applyResidentEdit(b, { directoryCode: '102', entryCode: '9999' }));
  assert.deepStrictEqual([r.outcome, r.kept, r.conflicts, r.notKept.map((item) => [item.kind, item.key])], ['rebased', 1, [], [['card', '00777']]]);
  const w = await working(store);
  assert.deepStrictEqual([cardsOf101(w), entryCodeOf102(w)], [['00504'], '9999']);
  assert.ok(w.cards.equals((await baseBoard(store)).cards), 'the working copy holds the gate\'s cards');
  assert.deepStrictEqual(await unsentRows(store), ['Vendor 102 (ACME Deliveries)']);
}));

test('a phone record whose directory code is not decimal is left out instead of breaking the gate', () => {
  const g = syntheticGate();
  Buffer.from([0x1a, 0x23, 0xff, 0xff, 0xff, 0xff, 0x99, 0x99, 0x01, 0xff]).copy(g.phone, 30);
  assert.deepStrictEqual(dk.residentRows(g).rows.map((r) => r.directoryCode), ['101', '102', '103']);
  assert.strictEqual(dk.checkRoundTrip(g).ok, true); // its bytes are kept as they are
});

test('a new area code after an unsent area-code mode change rebuilds against the new table', () => {
  let base = syntheticGate(); // 255 mode, table 805, 213 (now unused), 310
  base = dk.applyResidentEdit(base, { directoryCode: '101', areaCode: '805' });
  base = dk.applyResidentEdit(base, { directoryCode: '102', areaCode: '213', phone: '5550142' });
  base = dk.applyResidentEdit(base, { directoryCode: '102', areaCode: '310' });
  let work = dk.convertAreaCodeMode(base, 10);
  work = dk.tidyBoard(dk.applyResidentEdit(work, { directoryCode: '101', areaCode: '415' }, { areaCodeSlots: 10 }));
  assert.deepStrictEqual(dk.parseNamesBin(work.names, work.areaCodeMode).areaCodes, [null, '310', '415']);
  assert.deepStrictEqual(dk.fileDifferences(dk.buildFiles(base, dk.decodeWorking(work)), work), []);
});

test('entry codes swapped between residents rebuild without a duplicate error', () => {
  const g = syntheticGate();
  const w = dk.decodeWorking(g);
  const code = (c) => w.residents.find((r) => r.directoryCode === c);
  [code('101').entryCode, code('102').entryCode] = [code('102').entryCode, code('101').entryCode];
  const rows = dk.residentRows(dk.buildFiles(g, w)).rows;
  assert.deepStrictEqual(rows.slice(0, 2).map((r) => r.entryCode), ['5678', '1234']);
});

test('saveCacheFiles and readCache give the same files and status as the separate reads', withPull(async (store) => {
  const first = await dk.readCache(store, PHONE); // makes the working copy
  assert.deepStrictEqual(first.status, await dk.cacheStatus(store, PHONE));
  const edited = dk.applyResidentEdit(await working(store), { directoryCode: '101', name: 'Smith, Joan' });
  const saved = await dk.saveCacheFiles(store, PHONE, { 'names.bin': edited.names, 'phone.bin': edited.phone, 'cards.bin': edited.cards }, edited.areaCodeMode);
  const status = await dk.cacheStatus(store, PHONE);
  assert.deepStrictEqual(saved.status.files.map((f) => f.changedBlocks), status.files.map((f) => f.changedBlocks));
  assert.strictEqual(saved.status.edited, true);
  const again = await dk.readCache(store, PHONE);
  assert.ok(again.files['names.bin'].data.equals(edited.names));
  assert.deepStrictEqual(again.status.files.map((f) => f.changedBlocks), status.files.map((f) => f.changedBlocks));
}));

test('after a send with no edits meanwhile, the check pull becomes the base and the working copy', withPull(async (store) => {
  await dk.ensureCache(store, PHONE);
  await saveWorking(store, dk.applyResidentEdit(await working(store), { directoryCode: '101', name: 'Smith, Joan' }));
  const sent = (await dk.prepareSend(store, PHONE)).files;
  assert.strictEqual(await dk.acceptSentPull(store, PHONE, { ...sent }, 255, sent, 255), null);
  assert.strictEqual((await dk.cacheStatus(store, PHONE)).edited, false);
  assert.ok((await dk.readBaseFiles(store, PHONE)).files['names.bin'].equals(sent['names.bin']));
}));

test('cards are matched by card number, so re-packed slots never make a false conflict', withPull(async (store) => {
  await dk.ensureCache(store, PHONE);
  const cardsOf = (b) => Object.fromEntries(dk.residentRows(b).rows.map((r) => [r.directoryCode, [...r.cards].sort()]));
  // Here: card 200 added to 101 (tidied: it takes slot 0). At the gate: card 50 added to 102 (also slot 0).
  await saveWorking(store, dk.tidyBoard(dk.applyResidentEdit(await working(store), { directoryCode: '101', cards: ['504', '200'] })));
  const r = await pullInto(store, dk.tidyBoard(dk.applyResidentEdit(syntheticGate(), { directoryCode: '102', cards: ['50'] })));
  assert.deepStrictEqual([r.outcome, r.conflicts, r.notKept], ['rebased', [], []]);
  const w = await working(store);
  assert.deepStrictEqual(cardsOf(w), { 101: ['00200', '00504'], 102: ['00050'], 103: [] });
  assert.deepStrictEqual(dk.residentRows(w).unassignedCards, ['15984']);
}));

test('reverting a card change still works after a later edit re-packed the slots', () => {
  const gate = syntheticGate();
  const b1 = dk.tidyBoard(dk.applyResidentEdit(gate, { directoryCode: '101', cards: ['504', '900'] }));
  const p1 = dk.diffStates(dk.decodeWorking(gate), dk.decodeWorking(b1));
  assert.deepStrictEqual(Object.keys(p1.cards), ['00900']); // 15984 only moved slot: not a change
  const b2 = dk.tidyBoard(dk.applyResidentEdit(b1, { directoryCode: '102', cards: ['100'] })); // moves 900 to another slot
  const undone = dk.undoValues(dk.decodeWorking(b2), p1);
  assert.ok(undone);
  const rows = dk.residentRows(dk.buildFiles(b2, undone)).rows;
  assert.deepStrictEqual(rows.map((x) => [x.directoryCode, x.cards]), [['101', ['00504']], ['102', ['00100']], ['103', []]]);
});

test('verifySend reports matching files and the blocks that differ', withPull(async (store) => {
  await dk.ensureCache(store, PHONE);
  await setTalkTime(store, '2:30');
  const w = await working(store);
  const pulled = { 'names.bin': w.names, 'phone.bin': w.phone, 'cards.bin': w.cards };
  assert.deepStrictEqual(await dk.verifySend(store, PHONE, pulled), { matches: true, differentBlocks: {} });
  const names = Buffer.from(w.names);
  names[0x300] ^= 0xff;
  const result = await dk.verifySend(store, PHONE, { ...pulled, 'names.bin': names, 'cards.bin': Buffer.alloc(10) });
  assert.strictEqual(result.matches, false);
  assert.deepStrictEqual(result.differentBlocks, { 'names.bin': [6], 'cards.bin': 'size differs' });
}));

// The synthetic gate with what a real one also holds: a master code, read-only values, undecoded non-blank bytes.
function fullGate() {
  const gate = syntheticGate();
  Buffer.from([1, 2, 0, 9]).copy(gate.names, 0); // master code 1209 (0 stored as 0x00)
  Object.assign(gate.names, { [0x0f]: 0x0a, [0x06]: 0x0a, [0xfb]: 0x05, [0x37]: 0x01, [0x43]: 0x01, [0x230]: 0x12 });
  Buffer.from('00f9e0' + '0182b0', 'hex').copy(gate.names, 0xbf);
  Buffer.from('70bfec6a' + '75bfec6a', 'hex').copy(gate.names, 0x15);
  return gate;
}

test('rebuild check: the files come out of the values alone, with the master code from managed_gates', () => {
  const gate = fullGate();
  const w = dk.decodeWorking(gate);
  assert.deepStrictEqual(w.extra, { '037': '01', '043': '01', '230': '12' });
  assert.deepStrictEqual(w.sizes, { names: 64000, phone: 30080, cards: 32000 });
  assert.strictEqual(w.residents.find((r) => r.directoryCode === '103').name, ''); // the gate's empty slot
  assert.deepStrictEqual(dk.checkRebuild(gate, { masterCode: '1209' }), { ok: true, problems: [] });
  // Without the master code only its 4 bytes are missing.
  assert.deepStrictEqual(dk.checkRebuild(gate).problems, [{ file: 'names.bin', bytes: 4, offsets: ['0x0', '0x1', '0x2', '0x3'], settings: ['masterCode'] }]);
  // Phone records out of code order keep their positions.
  const swapped = fullGate();
  gate.phone.copy(swapped.phone, 0, 10, 20);
  gate.phone.copy(swapped.phone, 10, 0, 10);
  assert.ok(dk.checkRebuild(swapped, { masterCode: '1209' }).ok);
  // The 10-area-code layout too.
  assert.ok(dk.checkRebuild(dk.convertAreaCodeMode(gate, 10), { masterCode: '1209' }).ok);
  // A byte no value describes (free space after the directory) is reported.
  const junk = fullGate();
  junk.names[0x2000] = 0;
  assert.deepStrictEqual(dk.checkRebuild(junk, { masterCode: '1209' }).problems, [{ file: 'names.bin', bytes: 1, offsets: ['0x2000'] }]);
  // Without recorded sizes there is nothing to build from.
  assert.throws(() => dk.buildFromValues({ ...w, sizes: undefined }), /sizes are not recorded/);
});

test('working copies and sends carry the master code saved with the gate login, 0 written as 00', withStore(async (store) => {
  await dk.createUser(store, { username: 'user1', ['pass' + 'word']: PW, createdBy: 't' });
  await dk.registerGate(store, { ...GATE_A, masterCode: '1209' }, 'user1');
  const same = syntheticGate();
  Buffer.from([1, 2, 0, 9]).copy(same.names, 0);
  await pullInto(store, same);
  await dk.ensureCache(store, PHONE);
  assert.strictEqual((await dk.cacheStatus(store, PHONE)).edited, false); // the gate holds the saved code: no change
  await pullInto(store); // a pull whose master code bytes differ (FF)
  await dk.resetCache(store, PHONE);
  assert.deepStrictEqual([...(await working(store)).names.subarray(0, 4)], [1, 2, 0, 9]);
  assert.deepStrictEqual((await dk.cacheStatus(store, PHONE)).files.find((f) => f.name === 'names.bin').changedBlocks, [0]);
  await setTalkTime(store, '2:30'); // a save rebuilds with the same code
  const { files, changedBlocks } = await dk.prepareSend(store, PHONE);
  assert.deepStrictEqual([...files['names.bin'].subarray(0, 4)], [1, 2, 0, 9]);
  assert.deepStrictEqual(changedBlocks['names.bin'], [0]);
  assert.throws(() => dk.buildFiles(same, dk.decodeWorking(same), { masterCode: '12a9' }), /4 digits/);
}));

test('buildFiles writes read-only settings and extra bytes from their stored values', () => {
  const gate = fullGate();
  const w = dk.decodeWorking(gate);
  const built = dk.buildFiles(gate, { ...w, settings: { ...w.settings, dialType: 'Rotary', memoryChips: '? (0x7)' }, extra: { ...w.extra, '037': '02' } });
  assert.deepStrictEqual([built.names[0x0f], built.names[0xfb], built.names[0x37]], [0x01, 0x07, 0x02]);
  assert.ok(dk.buildFiles(gate, w).names.equals(gate.names));
  // Every read-only value, including the raw "? (...)" form, writes back the bytes it came from.
  for (const f of dk.WRITTEN_FIELDS.filter((x) => !x.editable)) {
    for (const bytes of [gate.names.subarray(f.offset, f.offset + f.type.size), Buffer.alloc(f.type.size, 0xff), Buffer.alloc(f.type.size, 0x07)]) {
      assert.ok(f.type.encode(f.type.decode(bytes)).equals(bytes), `${f.key} ${bytes.toString('hex')}`);
    }
  }
  assert.throws(() => dk.applyGateSettings(gate.names, { dialType: 'Rotary' }), /read-only/);
});

test('checkPull records the rebuild check next to the round-trip check', withStore(async (store) => {
  await seedGate(store, PHONE);
  const gate = fullGate();
  const check = await dk.checkPull(store, PHONE, gate, new Date(T1), { masterCode: '1209' });
  assert.deepStrictEqual([check.ok, check.rebuild.ok, check.carried], [true, true, ['masterCode']]);
  const s = await getGateState(store, PHONE);
  assert.deepStrictEqual([s.roundTripOk, s.rebuildOk, s.rebuildProblems], [true, true, []]);
  gate.names[0x2000] = 0;
  await dk.checkPull(store, PHONE, gate, new Date(T1));
  const t = await getGateState(store, PHONE);
  assert.deepStrictEqual([t.roundTripOk, t.rebuildOk, t.rebuildProblems.map((p) => p.offsets)], [true, false, [['0x0', '0x1', '0x2', '0x3', '0x2000']]]);
}));

test('round-trip check: the files rebuild byte for byte from their decoded values, and a lost byte is caught', () => {
  const gate = syntheticGate();
  assert.deepStrictEqual(dk.checkRoundTrip(gate).problems, []);
  assert.deepStrictEqual(dk.cardSlots(gate.cards), [{ slot: 2, cardNumber: '00504', directoryCode: '101' }, { slot: 3, cardNumber: '15984', directoryCode: '' }]);
  assert.ok(dk.buildCards(gate.cards.length, dk.cardSlots(gate.cards)).equals(gate.cards));
  const tone = Buffer.from(gate.names);
  tone[0x07] = 0x0c; // relay 1 Momentary tone: not a digit, so it can't be written back
  assert.deepStrictEqual(dk.checkRoundTrip({ ...gate, names: tone }).problems.map((p) => [p.file, p.settings]),
    [['names.bin', ['relay1ToneMomentary']], ['names.bin', ['relay1ToneMomentary']]]);
  const phone = Buffer.from(gate.phone);
  phone[8] = 0x3f; // security level 31: outside 0-30, so it can't be written back
  assert.strictEqual(dk.checkRoundTrip({ ...gate, phone }).ok, false);
});

test('day fields keep "not set" (FF) apart from "no days" (00)', () => {
  const f = dk.GATE_SETTING_FIELDS.find((x) => x.key === 'holdOpen1Days');
  assert.strictEqual(f.type.decode(Buffer.from([0xff])), '');
  assert.deepStrictEqual([...f.type.encode('')], [0xff]);
  assert.strictEqual(f.type.decode(Buffer.from([0x00])), '0000000');
  assert.deepStrictEqual([...f.type.encode('0000000')], [0x00]);
  assert.deepStrictEqual([...f.type.encode('1000001')], [0x82]); // Sun and Sat
});

test('transactions take names from the working copy values: directory code, entry code, card', () => {
  // Records as the gate writes them: directory code 108, entry code 4821, card 12345; then card 04369 (0x1111, not on file).
  const rcv = { data: Buffer.from('1112a35300f10800ffff' + '1112e54401482100ffff' + '1112e53802303900ffff'
    + '1112e53802111100ffff', 'hex'), mtime: new Date(2026, 10, 12, 18) };
  const res = (directoryCode, name, entryCode = '') => ({ directoryCode, name, entryCode, type: 'Resident', hidden: false,
    areaCode: '', phone: '', securityLevel: '', floor: '', elevatorRef: '' });
  const values = { dirDigits: 3, areaCodeMode: 255, areaCodes: [], middlePointer: '', settings: {},
    residents: [res('108', 'Lee, K'), res('201', 'Diaz, R', '4821')],
    cards: [{ slot: 0, cardNumber: '12345', directoryCode: '305' }] };
  const history = dk.orderRcvOut(rcv.data, rcv.mtime); // as readTransactionPage returns the saved history
  const tx = loadData(rcv.mtime, values, null, history).transactions;
  assert.deepStrictEqual(tx.rows.map((r) => [r.number, r.name, r.directoryCode]).reverse(),
    [['108', 'Lee, K', '108'], ['4821', 'Diaz, R', '201'], ['12345', '', '305'], ['04369', 'Unknown', '']]);
  assert.ok(tx.rows.every((r) => r.camera));
  const system = dk.orderRcvOut(Buffer.from('1112a35316000000ffff' + '1112e3530b000000ffff' + '1112e3530c000000ffff', 'hex'), rcv.mtime);
  assert.deepStrictEqual(loadData(rcv.mtime, values, null, system).transactions.rows.map((r) => [r.eventType, r.camera]).reverse(),
    [['RS232', false], ['Hold Begin', false], ['Hold End', false]]);
  assert.strictEqual(tx.updated, rcv.mtime);
  assert.strictEqual(loadData(null, values).transactions, null); // never pulled
  assert.deepStrictEqual(loadData(rcv.mtime, values, null, []).transactions.rows, []); // pulled, no events
});

test('transaction years: worked out backwards from the pull, allowing a gate clock a little ahead', () => {
  const rec = (mmdd) => `${mmdd}a35300f10800ffff`;
  const years = (dates, pulledAt) => dk.orderRcvOut(Buffer.from(dates.map(rec).join(''), 'hex'), pulledAt).map((record) => record.year);
  const nov21 = new Date(2026, 10, 21, 23, 59);
  assert.deepStrictEqual(years(['1120', '1122'], nov21), [2026, 2026], 'gate a few minutes ahead past midnight');
  assert.deepStrictEqual(years(['1225', '1120', '1121'], nov21), [2025, 2026, 2026], 'later in the year: the year before');
  assert.deepStrictEqual(years(['1120', '0000', '1121'], nov21), [2026, 2026, 2026], 'a record with no date changes nothing');
  assert.deepStrictEqual(years(['1230', '0101'], new Date(2026, 11, 31, 23, 59)), [2026, 2027], 'gate already in the new year');
});

test('History values patches: only what changed, reverted exactly, refused when a later change touched it', () => {
  const gate = syntheticGate();
  const w0 = dk.decodeWorking(gate);
  const renamed = dk.applyResidentEdit(gate, { directoryCode: '101', name: 'Smith, Joan' });
  const p1 = dk.diffStates(w0, dk.decodeWorking(renamed));
  assert.deepStrictEqual(Object.keys(p1.residents), ['101']);
  assert.deepStrictEqual(Object.keys(p1.layout), ['middlePointer']); // the directory changed, so the pointer was recomputed
  assert.ok(!p1.cards && !p1.settings);
  assert.deepStrictEqual([p1.residents['101'][0].name, p1.residents['101'][1].name], ['Smith, J', 'Smith, Joan']);
  assert.strictEqual(dk.diffStates(w0, dk.decodeWorking(gate)), null);
  // A later, unrelated change is kept; the rename is undone.
  const later = { ...renamed, names: dk.applyGateSettings(renamed.names, { talkTime: '2:30' }).buffer };
  const undone = dk.undoValues(dk.decodeWorking(later), p1);
  const back = dk.buildFiles(gate, undone);
  assert.strictEqual(dk.residentRows(back).rows.find((r) => r.directoryCode === '101').name, 'Smith, J');
  assert.strictEqual(dk.decodeGateSettings(back.names).find((x) => x.key === 'talkTime').value, '2:30');
  // A later change to the same resident blocks it.
  const again = dk.applyResidentEdit(renamed, { directoryCode: '101', name: 'Smith, Jane' });
  assert.strictEqual(dk.undoValues(dk.decodeWorking(again), p1), null);
  // An added code: the patch has the new row (and any entries it moved); undoing removes it.
  const added = dk.addEntry(gate, { directoryCode: '100', name: 'Adams, A' });
  const p2 = dk.diffStates(w0, dk.decodeWorking(added));
  assert.ok(p2.residents['100'][0] === null && p2.residents['100'][1].name === 'Adams, A');
  assert.deepStrictEqual(dk.fileDifferences(dk.buildFiles(gate, dk.undoValues(dk.decodeWorking(added), p2)), gate), []);
  // Digit count: layout and every code change; undoing restores 3 digits.
  const four = dk.convertDirDigits(gate, 4);
  const p3 = dk.diffStates(w0, dk.decodeWorking(four));
  assert.deepStrictEqual(p3.layout.dirDigits, [3, 4]);
  assert.deepStrictEqual(dk.fileDifferences(dk.buildFiles(gate, dk.undoValues(dk.decodeWorking(four), p3)), gate), []);
});

test('reverting a values patch goes through the same save check as an edit', withPull(async (store) => {
  await dk.ensureCache(store, PHONE);
  const before = await working(store);
  const edited = dk.applyResidentEdit(before, { directoryCode: '102', name: 'FedEx', entryCode: '9999' });
  await saveWorking(store, edited);
  const patch = dk.diffStates(dk.decodeWorking(before), dk.decodeWorking(await working(store)));
  const undone = dk.undoValues(dk.decodeWorking(await working(store)), patch);
  await saveWorking(store, dk.buildFiles(syntheticGate(), undone));
  assert.strictEqual((await dk.cacheStatus(store, PHONE)).edited, false);
  assert.deepStrictEqual((await store.db.query("SELECT name, entry_code FROM gate_residents WHERE directory_code = '102'")).rows,
    [{ name: 'ACME Deliveries', entry_code: '5678' }]);
}));

test('checkPull records the round-trip check of a pull', withStore(async (store) => {
  await seedGate(store, PHONE);
  assert.strictEqual((await dk.checkPull(store, PHONE, syntheticGate(), new Date(T1))).ok, true);
  const state = await getGateState(store, PHONE);
  assert.deepStrictEqual([state.pulledAt, state.roundTripOk, state.problems], [T1, true, []]);
  const bad = syntheticGate();
  bad.names[0x07] = 0x0c;
  assert.strictEqual((await dk.checkPull(store, PHONE, bad, new Date(T2))).ok, false);
  assert.deepStrictEqual([(await getGateState(store, PHONE)).pulledAt, (await getGateState(store, PHONE)).roundTripOk], [T2, false]);
}));

test('deleteGateData removes every row about one gate, all access to it, and nothing else', withStore(async (store) => {
  await dk.createUser(store, { username: 'user1', password: PW, createdBy: 't' });
  await dk.createUser(store, { username: 'user2', password: PW, createdBy: 't' });
  await dk.registerGate(store, GATE_A, 'user1');
  await dk.registerGate(store, { ...GATE_A, phoneNumber: '5550111' }, 'user1');
  await dk.grantAccess(store, '5550100', 'user2', 'readonly', 'user1');
  const tok = await dk.createSession(store, 'user2');
  const sess = await dk.findSession(store, tok, 60000);
  await dk.setSessionGate(store, sess.tokenHash, '5550100');
  await dk.setPrefs(store, '5550100', { relayLabels: { 0: 'Gate' } });
  await dk.setPrefs(store, '5550111', { relayLabels: { 0: 'Other' } });
  await dk.setNote(store, '5550100', '101', 'note', 'user1');
  await dk.addEvent(store, '5550100', { user: 'user1', action: 'pull', summary: 'Pulled residents' });
  const emailCtx = { enabled: true, from: 'noreply@example.com' };
  await dk.upsertGateEmailSettings(store, '5550100', { mode: 'default', fromName: 'Gate A', replyTo: 'a@example.com' }, 'user1', emailCtx);
  await dk.upsertGateEmailSettings(store, '5550111', { mode: 'default', fromName: 'Gate B', replyTo: 'b@example.com' }, 'user1', emailCtx);
  const removed = await dk.deleteGateData(store, '555-0100');
  assert.deepStrictEqual(
    [removed.managed_gates, removed.gate_access, removed.prefs, removed.notes, removed.history, removed.gate_email_settings],
    [1, 2, 1, 1, 1, 1],
  );
  assert.deepStrictEqual(await dk.userGates(store, 'user2'), []);
  assert.deepStrictEqual((await dk.userGates(store, 'user1')).map((g) => g.phoneNumber), ['5550111']);
  assert.strictEqual((await dk.findSession(store, tok, 60000)).gate, null);
  assert.deepStrictEqual(await dk.getPrefs(store, '5550100'), {});
  assert.strictEqual((await dk.getPrefs(store, '5550111')).relayLabels['0'], 'Other');
  assert.strictEqual((await dk.getGateEmailSettings(store, '5550100', emailCtx)).fromName, '');
  assert.strictEqual((await dk.getGateEmailSettings(store, '5550111', emailCtx)).fromName, 'Gate B');
  await assert.rejects(() => dk.deleteGateData(store, ''), /phone number required/);
}));

test('history lists newest first, hides patches and marks reverted events', withStore(async (store) => {
  await dk.createUser(store, { username: 'user1', password: PW, createdBy: 't' });
  await dk.registerGate(store, GATE_A, 'user1');
  await dk.registerGate(store, { ...GATE_A, phoneNumber: '5550199' }, 'user1');
  const a = await dk.addEvent(store, '555-0100', { user: 'user1', action: 'change', summary: 'first', files: { 'names.bin': { runs: [] } } });
  await dk.addEvent(store, '5550100', { user: 'user2', action: 'pull', summary: 'Pulled residents', result: 'done' });
  await dk.addEvent(store, '5550100', { user: 'user2', action: 'revert', revertOf: a.id, summary: 'Reverted: first', files: { 'names.bin': { runs: [] } } });
  await dk.addEvent(store, '5550199', { user: 'u3', action: 'pull', summary: 'other gate' });
  const list = await dk.listHistory(store, '5550100');
  assert.deepStrictEqual(list.map((e) => e.summary), ['Reverted: first', 'Pulled residents', 'first']);
  assert.ok(list.every((e) => !('files' in e)));
  assert.strictEqual(list[2].revertible, false);
  assert.strictEqual(list[2].revertedBy.user, 'user2');
  assert.strictEqual(list[0].revertible, true);
  assert.strictEqual(list[1].revertible, false);
  assert.ok((await dk.historyEvent(store, '5550100', list.at(-1).id)).event.files); // kept for reverting
}));

test('entryHistory: one directory code\'s changes, newest first, with who and when, and reverts marked', withStore(async (store) => {
  await dk.createUser(store, { username: 'user1', password: PW, createdBy: 't' });
  await dk.registerGate(store, GATE_A, 'user1');
  await dk.registerGate(store, { ...GATE_A, phoneNumber: '5550199' }, 'user1');
  const det = (key, fields, change = 'changed') => ({ key, label: `Resident ${key}`, change, fields });
  const a = await dk.addEvent(store, '5550100', { user: 'ann', action: 'change', summary: 'Edited directory code 101',
    details: [det('101', [{ field: 'Name', from: 'Smith, J', to: 'Smith, Jo' }])] });
  await dk.addEvent(store, '5550100', { user: 'bob', action: 'change', summary: 'Edited directory code 102', details: [det('102', [])] });
  await dk.addEvent(store, '5550100', { user: 'bob', action: 'note', summary: 'Changed the note for directory code 101',
    details: [{ key: '101', label: 'Directory code 101', change: 'changed', fields: [{ field: 'Note', from: '', to: 'Back gate' }] }] });
  await dk.addEvent(store, '5550100', { user: 'cy', action: 'revert', revertOf: a.id, summary: 'Reverted', details: [det('101', [])] });
  await dk.addEvent(store, '5550199', { user: 'zed', action: 'change', summary: 'other gate', details: [det('101', [])] });
  const h = await dk.entryHistory(store, '5550100', '101');
  assert.deepStrictEqual(h.map((c) => [c.user, c.action]), [['cy', 'revert'], ['bob', 'note'], ['ann', 'change']]);
  assert.deepStrictEqual(h[2].fields, [{ field: 'Name', from: 'Smith, J', to: 'Smith, Jo' }]);
  assert.strictEqual(h[2].revertedBy.user, 'cy');
  assert.strictEqual(h[1].revertedBy, null);
  assert.deepStrictEqual(await dk.entryHistory(store, '5550100', '999'), []);
}));

test('resident notes are kept per gate and directory code, ignoring leading zeros', withStore(async (store) => {
  await dk.createUser(store, { username: 'user1', password: PW, createdBy: 't' });
  await dk.registerGate(store, GATE_A, 'user1');
  assert.strictEqual(await dk.setNote(store, '555-0100', '701', '  Gate code given to the cleaner  ', 'user1'), 'Gate code given to the cleaner');
  assert.strictEqual(await dk.getNote(store, '5550100', '0701'), 'Gate code given to the cleaner');
  assert.deepStrictEqual(await dk.getNotes(store, '5550100'), { 701: 'Gate code given to the cleaner' });
  assert.deepStrictEqual(await dk.getNotes(store, '5550199'), {});
  assert.strictEqual(dk.noteKey('000'), '0');
  await assert.rejects(() => dk.setNote(store, '5550100', '701', 'x'.repeat(dk.NOTE_MAX + 1), 'user1'), /at most 500/);
  assert.strictEqual(await dk.setNote(store, '5550100', '0701', ' ', 'user1'), '');
  assert.deepStrictEqual(await dk.getNotes(store, '5550100'), {});
}));

// rcv_out.bin records (no trailer, so in file order) on Oct 20 at 9:mm AM, one per minute.
const rcv = (...minutes) => Buffer.concat(minutes.map((m) => Buffer.from([0x10, 0x20, 0x09, Number(`0x${m}`), 0x02, 0x30, 0x39, 0, 0xff, 0xff])));

test('transaction history keeps events that leave the gate buffer and adds only new ones', withStore(async (store) => {
  await seedGate(store, PHONE);
  const at = new Date(2026, 9, 21);
  assert.deepStrictEqual(await dk.mergeTransactions(store, '555-0100', rcv(10, 11, 12), at), { added: 3, kept: 0, gap: false });
  assert.deepStrictEqual(await dk.mergeTransactions(store, '5550100', rcv(11, 12, 13, 14), at), { added: 2, kept: 2, gap: false });
  assert.deepStrictEqual(await dk.mergeTransactions(store, '5550100', rcv(13, 14), at), { added: 0, kept: 2, gap: false });
  assert.deepStrictEqual(await dk.mergeTransactions(store, '5550100', rcv(30, 31), at), { added: 2, kept: 0, gap: true });
  const saved = (await dk.readTransactionPage(store, '5550100')).records;
  assert.deepStrictEqual(saved.map((t) => t.minute), [10, 11, 12, 13, 14, 30, 31]);
  assert.ok(saved.every((t) => t.year === 2026 && t.code === '12345'));
  // Pages, newest first: 3, then the 3 before them, then the last one.
  const p1 = await dk.readTransactionPage(store, '5550100', { limit: 3 });
  const p2 = await dk.readTransactionPage(store, '5550100', { limit: 3, before: p1.next });
  const p3 = await dk.readTransactionPage(store, '5550100', { limit: 3, before: p2.next });
  assert.deepStrictEqual([p1, p2, p3].map((p) => p.records.map((t) => t.minute)), [[14, 30, 31], [11, 12, 13], [10]]);
  assert.strictEqual(p3.next, null);
  assert.strictEqual(await txHistoryCount(store, '5550100'), 7);
  assert.strictEqual(await txHistoryCount(store, '5550199'), 0);
  // The last pull time is recorded even when a pull adds nothing; an older time never replaces a newer one.
  const later = new Date(2026, 9, 22);
  assert.deepStrictEqual(await dk.mergeTransactions(store, '5550100', rcv(30, 31), later), { added: 0, kept: 2, gap: false });
  assert.strictEqual((await dk.txPulledAt(store, '5550100')).getTime(), later.getTime());
  await dk.mergeTransactions(store, '5550100', rcv(31), at);
  assert.strictEqual((await dk.txPulledAt(store, '5550100')).getTime(), later.getTime());
  assert.strictEqual(await dk.txPulledAt(store, '5550199'), null);
}));

// The same, of a type the transaction list does not show (0x03, 0x1F).
const rcvHidden = (type, minute) => Buffer.from([0x10, 0x20, 0x09, Number(`0x${minute}`), type, 0x30, 0x39, 0, 0xff, 0xff]);

test('transaction history stores 0x03 / 0x1F records, so later pulls overlap them, but never reads them', withStore(async (store) => {
  await seedGate(store, PHONE);
  const at = new Date(2026, 9, 21);
  assert.deepStrictEqual(await dk.mergeTransactions(store, PHONE, Buffer.concat([rcv(10), rcvHidden(0x03, 11)]), at),
    { added: 2, kept: 0, gap: false });
  // The saved tail ends with the 0x03 record; the next pulls include it again.
  assert.deepStrictEqual(await dk.mergeTransactions(store, PHONE, Buffer.concat([rcv(10), rcvHidden(0x03, 11), rcv(12), rcvHidden(0x1f, 13)]), at),
    { added: 2, kept: 2, gap: false });
  assert.deepStrictEqual(await dk.mergeTransactions(store, PHONE, Buffer.concat([rcvHidden(0x03, 11), rcv(12), rcvHidden(0x1f, 13), rcv(14)]), at),
    { added: 1, kept: 3, gap: false });
  assert.strictEqual(await txHistoryCount(store, PHONE), 5);
  assert.strictEqual((await dk.one<{ n: number }>(store, 'SELECT COUNT(DISTINCT raw) AS n FROM tx_history WHERE phone = $1', [PHONE]))!.n, 5);

  const minutes = (page) => page.records.map((t) => t.minute);
  const all = await dk.readTransactionPage(store, PHONE);
  assert.deepStrictEqual(minutes(all), [10, 12, 14]);
  assert.strictEqual(all.next, null);
  // Pages count shown records only; the hidden ones between them are skipped.
  const p1 = await dk.readTransactionPage(store, PHONE, { limit: 1 });
  const p2 = await dk.readTransactionPage(store, PHONE, { limit: 1, before: p1.next });
  const p3 = await dk.readTransactionPage(store, PHONE, { limit: 1, before: p2.next });
  assert.deepStrictEqual([p1, p2, p3].map(minutes), [[14], [12], [10]]);
  assert.strictEqual(p3.next, null);
  const q1 = await dk.readTransactionPage(store, PHONE, { limit: 2 });
  assert.deepStrictEqual(minutes(q1), [12, 14]);
  assert.deepStrictEqual(minutes(await dk.readTransactionPage(store, PHONE, { limit: 2, before: q1.next })), [10]);
  assert.deepStrictEqual(await dk.readTransactionsForMinute(store, PHONE, '20261020-0911'), []);
  assert.deepStrictEqual((await dk.readTransactionsForMinute(store, PHONE, '20261020-0912')).map((t) => t.minute), [12]);
  const audit = await dk.buildAccessAudit(store, PHONE, { now: at.getTime() });
  assert.strictEqual(audit.traffic.totalEvents, 3);
}));

test('database encrypts master codes and DKS logins, and keeps prefs per gate', withStore(async (store) => {
  assert.strictEqual(dk.decrypt(store, dk.encrypt(store, 'secret')), 'secret');
  assert.notStrictEqual(dk.encrypt(store, 'secret'), dk.encrypt(store, 'secret'));
  await dk.createUser(store, { username: 'user1', password: PW, createdBy: 't' });
  await dk.registerGate(store, { ...GATE_A, phoneNumber: '555-0100' }, 'USER1');
  const g = await dk.getGate(store, '5550100');
  assert.deepStrictEqual([g.masterCode, g.dksUser, g.dksPassword, g.addedBy], ['1234', 'dksuser', 'dks-secret', 'user1']);
  const raw = (await store.db.query('SELECT master_code, dks_password FROM managed_gates')).rows[0];
  assert.ok(!raw.master_code.includes('1234') && !raw.dks_password.includes('dks-secret'));
  await dk.setPrefs(store, '555-0100', { relayLabels: { 0: 'Gate' } });
  await dk.setPrefs(store, '5550100', { gateConfig: { siteName: 'A' } });
  assert.deepStrictEqual(await dk.getPrefs(store, '5550100'), { relayLabels: { 0: 'Gate' }, gateConfig: { siteName: 'A' } });
  assert.deepStrictEqual(await dk.setPrefs(store, '5550100', { gateConfig: undefined }), { relayLabels: { 0: 'Gate' } });
  assert.deepStrictEqual(await dk.getPrefs(store, '5550199'), {});
}));

test('accounts: the same username created twice at once gives one account and one refusal', withStore(async (store) => {
  const make = () => dk.createUser(store, { username: 'alex', password: PW, createdBy: 't' });
  const results = await Promise.allSettled([make(), make()]);
  assert.deepStrictEqual(results.map((result) => result.status).sort(), ['fulfilled', 'rejected']);
  assert.strictEqual(results.find((result) => result.status === 'rejected').reason.status, 409);
}));

test('accounts: rules, scrypt hashes, unique usernames and emails, own settings and password', withStore(async (store) => {
  assert.throws(() => dk.checkUsername('ab'), /3-32/);
  assert.throws(() => dk.checkUsername('bad name'), /3-32/);
  assert.strictEqual(dk.checkUsername(' Jane.Doe '), 'jane.doe');
  assert.throws(() => dk.checkPassword('short'), /at least 12/);
  assert.throws(() => dk.checkEmail('nope'), /email/);
  assert.strictEqual(await dk.userCount(store), 0);
  const u = await dk.createUser(store, { username: 'Jane', password: PW, email: 'Jane@Example.com', createdBy: 'admin' });
  assert.deepStrictEqual([u.username, u.email, u.pendingEmail, u.mustChangePassword, u.createdBy], ['jane', '', 'jane@example.com', true, 'admin']);
  const hash = (await store.db.query('SELECT password_hash FROM users')).rows[0].password_hash;
  assert.ok(hash.startsWith('scrypt$') && !hash.includes(PW));
  await assert.rejects(() => dk.createUser(store, { username: 'JANE', password: PW, createdBy: 'x' }), (e) => e.status === 409 && /already taken/.test(e.message));
  await dk.confirmEmail(store, 'jane', 'jane@example.com');
  assert.strictEqual((await dk.getUser(store, 'jane')).email, 'jane@example.com');
  await assert.rejects(() => dk.createUser(store, { username: 'john', password: PW, email: 'jane@EXAMPLE.com', createdBy: 'x' }), /already used/);
  assert.strictEqual(await dk.authenticate(store, 'jane', 'wrong password!!'), null);
  assert.strictEqual(await dk.authenticate(store, 'nobody', PW), null);
  const signed = await dk.authenticate(store, 'JANE', PW);
  assert.deepStrictEqual([signed.username, signed.signIns, Boolean(signed.lastSignIn)], ['jane', 1, true]);
  // Own settings: email (unique once confirmed, '' removes) and dark mode.
  await dk.createUser(store, { username: 'john', password: PW, email: 'john@example.com', createdBy: 'x' });
  await dk.confirmEmail(store, 'john', 'john@example.com');
  await assert.rejects(() => dk.updateUserSettings(store, 'jane', { email: 'john@example.com' }), /already used/);
  assert.deepStrictEqual(await dk.updateUserSettings(store, 'jane', { email: '', dark: true }).then((x) => [x.email, x.dark]), ['', true]);
  // Phone: international form; 10 digits = US/Canada; '' removes it; not unique.
  assert.strictEqual(dk.checkUserPhone('(214) 555-0100'), '+12145550100');
  assert.strictEqual(dk.checkUserPhone('1-214-555-0100'), '+12145550100');
  assert.strictEqual(dk.checkUserPhone('+44 20 7946 0958'), '+442079460958');
  assert.strictEqual(dk.checkUserPhone('  '), '');
  assert.throws(() => dk.checkUserPhone('555-0100'), /10-digit/);
  assert.throws(() => dk.checkUserPhone('+0 123 456 789'), /country code/);
  assert.throws(() => dk.checkUserPhone('214 555 01OO'), /only have digits/);
  assert.strictEqual((await dk.updateUserSettings(store, 'jane', { phone: '214.555.0100' })).phone, '+12145550100');
  assert.strictEqual((await dk.updateUserSettings(store, 'john', { phone: '+1 214 555 0100' })).phone, '+12145550100');
  assert.strictEqual((await dk.updateUserSettings(store, 'jane', { dark: false })).phone, '+12145550100'); // untouched
  assert.strictEqual((await dk.updateUserSettings(store, 'jane', { phone: '' })).phone, '');
  // Own password change (the route checks the current one): ends the other sessions, keeps this one; clears must-change.
  const keep = await dk.findSession(store, await dk.createSession(store, 'jane'), 60000);
  assert.ok(Math.abs(keep.createdAt - Date.now()) < 60000); // when it signed in (passkey changes on SSO-only accounts)
  const othertoken = await dk.createSession(store, 'jane');
  await assert.rejects(() => dk.changeOwnPassword(store, 'jane', { current: PW, next: PW, keepSession: keep.tokenHash }), /different/);
  await dk.changeOwnPassword(store, 'jane', { current: PW, next: NEW_PW, keepSession: keep.tokenHash });
  assert.strictEqual(await dk.findSession(store, othertoken, 60000), null);
  assert.ok(await dk.findSession(store, '0'.repeat(64), 60000) === null);
  assert.strictEqual((await dk.getUser(store, 'jane')).mustChangePassword, false);
  assert.ok(await dk.authenticate(store, 'jane', NEW_PW));
  // The CLI's reset: a temporary password the user must change; every session ends.
  await dk.setPassword(store, 'jane', PW, { mustChange: true });
  assert.strictEqual((await dk.getUser(store, 'jane')).mustChangePassword, true);
  assert.strictEqual((await store.db.query("SELECT COUNT(*)::int AS n FROM sessions WHERE username = 'jane'")).rows[0].n, 0);
}));

test('email: confirmation, unconfirmed addresses never block, reset lookup, invitations, notifications switch', withStore(async (store) => {
  await dk.createUser(store, { username: 'ann', password: PW, createdBy: 't', mustChangePassword: false });
  // A new address waits for its link; the confirmed one stays meanwhile.
  let u = await dk.updateUserSettings(store, 'ann', { email: 'Ann@Example.com' });
  assert.deepStrictEqual([u.email, u.pendingEmail], ['', 'ann@example.com']);
  const t1 = await dk.createToken(store, 'verify', 'ann', 'ann@example.com');
  assert.strictEqual(await dk.useToken(store, 'reset', t1), null); // wrong kind: refused, and left unused
  assert.ok(await dk.peekToken(store, 'verify', t1));
  const t2 = await dk.createToken(store, 'verify', 'ann', 'ann@example.com');
  const t3 = await dk.createToken(store, 'verify', 'ann', 'ann@example.com'); // replaces t2
  assert.strictEqual(await dk.useToken(store, 'verify', t2), null);
  assert.deepStrictEqual(await dk.useToken(store, 'verify', t3), { username: 'ann', data: 'ann@example.com' });
  assert.strictEqual(await dk.useToken(store, 'verify', t3), null); // once only
  assert.ok(!(await store.db.query('SELECT token_hash FROM email_tokens')).rows.some((r) => r.token_hash === t3));
  u = await dk.confirmEmail(store, 'ann', 'ann@example.com');
  assert.deepStrictEqual([u.email, u.pendingEmail], ['ann@example.com', '']);
  u = await dk.updateUserSettings(store, 'ann', { email: 'new@example.com' });
  assert.deepStrictEqual([u.email, u.pendingEmail], ['ann@example.com', 'new@example.com']);
  // Someone typing ann's address (or a stranger's) doesn't take it: only confirming does, and only once.
  await dk.createUser(store, { username: 'bob', password: PW, createdBy: 't', email: 'new@example.com' });
  await dk.confirmEmail(store, 'bob', 'new@example.com');
  await assert.rejects(() => dk.confirmEmail(store, 'ann', 'new@example.com'), /already used/);
  await assert.rejects(() => dk.confirmEmail(store, 'ann', 'other@example.com'), /no longer waiting/);
  // Expired links don't work.
  const t4 = await dk.createToken(store, 'reset', 'ann');
  await store.db.query("UPDATE email_tokens SET expires_at = now() - interval '1 second'");
  assert.strictEqual(await dk.useToken(store, 'reset', t4), null);
  assert.strictEqual(await dk.deleteExpiredTokens(store), 0); // useToken already removed it
  // Reset: by username or confirmed email; never for an account without one.
  assert.strictEqual((await dk.userForReset(store, 'ANN@example.com')).username, 'ann');
  assert.strictEqual((await dk.userForReset(store, 'ann')).username, 'ann');
  await dk.createUser(store, { username: 'cyd', password: PW, createdBy: 't', email: 'cyd@example.com' });
  assert.strictEqual(await dk.userForReset(store, 'cyd'), null); // unconfirmed
  assert.strictEqual(await dk.userForReset(store, 'nobody'), null);
  // Invitations: no password until accepted (can't sign in), then the email counts as confirmed.
  await assert.rejects(() => dk.createUser(store, { username: 'dee', createdBy: 'ann', invite: true }), /needs an email/);
  const dee = await dk.createUser(store, { username: 'dee', createdBy: 'ann', email: 'dee@example.com', invite: true });
  assert.deepStrictEqual([dee.invited, dee.mustChangePassword, dee.pendingEmail], [true, false, 'dee@example.com']);
  assert.strictEqual(await dk.authenticate(store, 'dee', '!'), null);
  assert.strictEqual(await dk.userForReset(store, 'dee'), null);
  // Accepted twice at once (link and single sign-on): only one wins.
  const both = await Promise.allSettled([dk.acceptInvite(store, 'dee', NEW_PW), dk.acceptInviteWithSso(store, 'dee')]);
  assert.deepStrictEqual(both.map((x) => x.status).sort(), ['fulfilled', 'rejected']);
  const accepted = await dk.getUser(store, 'dee');
  if (!(await dk.authenticate(store, 'dee', NEW_PW))) await dk.setPassword(store, 'dee', NEW_PW); // the SSO one won
  assert.deepStrictEqual([accepted.invited, accepted.email, accepted.pendingEmail], [false, 'dee@example.com', '']);
  await assert.rejects(() => dk.acceptInvite(store, 'dee', NEW_PW), /already used/);
  assert.ok(await dk.authenticate(store, 'dee', NEW_PW));
  // Gate alerts go to admins with a confirmed email and alerts on.
  await dk.registerGate(store, GATE_A, 'ann');
  await dk.grantAccess(store, '5550100', 'dee', 'admin', 'ann');
  await dk.grantAccess(store, '5550100', 'bob', 'readonly', 'ann');
  assert.deepStrictEqual((await dk.alertRecipients(store, '5550100')).map((r) => r.username).sort(), ['ann', 'dee']);
  await dk.updateUserSettings(store, 'dee', { notifyAlerts: false, notifyAccess: false });
  assert.deepStrictEqual((await dk.alertRecipients(store, '5550100')).map((r) => r.username), ['ann']);
  assert.strictEqual((await dk.getUser(store, 'dee')).notifyAccess, false);
  assert.ok((await dk.gateUsers(store, '5550100')).every((g) => g.invited === false));
  await dk.updateUserSettings(store, 'bob', { phone: '2145550100' });
  assert.strictEqual((await dk.gateUsers(store, '5550100')).find((g) => g.username === 'bob').phone, '+12145550100');
}));

test('email outbox: bodies encrypted until sent, retries with a growing wait, then given up', withStore(async (store) => {
  const sent = [];
  let fail = false;
  const mailer = { sendMail: async (m) => { if (fail) throw new Error('SMTP 421 try later'); sent.push(m); } };
  const id = await dk.queueEmail(store, { to: 'a@example.com', subject: 'Hi', text: 'secret link https://x/#reset=abc', kind: 'reset' });
  const raw = (await store.db.query('SELECT body FROM emails WHERE id = $1', [id])).rows[0].body;
  assert.ok(raw.startsWith('v1:') && !raw.includes('reset=abc'));
  assert.deepStrictEqual(await dk.sendQueued(store, mailer, 'Gate <gate@example.com>'), { sent: 1, failed: 0 });
  assert.deepStrictEqual([sent[0].to, sent[0].from, sent[0].text], ['a@example.com', 'Gate <gate@example.com>', 'secret link https://x/#reset=abc']);
  let row = (await store.db.query('SELECT status, body, sent_at FROM emails WHERE id = $1', [id])).rows[0];
  assert.deepStrictEqual([row.status, row.body, Boolean(row.sent_at)], ['sent', null, true]);
  fail = true;
  const id2 = await dk.queueEmail(store, { to: 'b@example.com', subject: 'Hi', text: 'x', kind: 'access' });
  const logs = [];
  for (let i = 0; i < 6; i++) {
    await dk.sendQueued(store, mailer, 'g@example.com', (m) => logs.push(m));
    await store.db.query("UPDATE emails SET next_try = now() WHERE id = $1 AND status = 'queued'", [id2]); // skip the wait
  }
  row = (await store.db.query('SELECT status, attempts, error, body FROM emails WHERE id = $1', [id2])).rows[0];
  assert.deepStrictEqual([row.status, row.attempts, row.error, row.body], ['failed', 6, 'SMTP 421 try later', null]);
  assert.match(logs[0], /trying again in 1 min/);
  assert.match(logs[5], /given up/);
  assert.deepStrictEqual((await dk.listEmails(store)).map((e) => [e.to, e.status]), [['b@example.com', 'failed'], ['a@example.com', 'sent']]);
  assert.match(dk.messages.reset('https://gate.example.com', 'ann', 'TOK').text, /https:\/\/gate\.example\.com\/#reset=TOK/);
}));

test('sessions: stored hashed, found by token, ended when idle, open gate kept', withStore(async (store) => {
  await dk.createUser(store, { username: 'jane', password: PW, createdBy: 't' });
  const tok = await dk.createSession(store, 'jane');
  assert.match(tok, /^[a-f0-9]{64}$/);
  const row = (await store.db.query('SELECT token_hash FROM sessions')).rows[0];
  assert.ok(row.token_hash !== tok);
  const sess = await dk.findSession(store, tok, 60000);
  assert.deepStrictEqual([sess.username, sess.gate], ['jane', null]);
  await dk.registerGate(store, GATE_A, 'jane');
  await dk.setSessionGate(store, sess.tokenHash, '5550100');
  assert.strictEqual((await dk.findSession(store, tok, 60000)).gate, '5550100');
  await store.db.query("UPDATE sessions SET last_seen = now() - interval '2 hours'");
  assert.deepStrictEqual(await dk.sweepSessions(store, 3600000), ['jane']);
  assert.strictEqual(await dk.findSession(store, tok, 3600000), null);
  const t2 = await dk.createSession(store, 'jane');
  await store.db.query("UPDATE sessions SET last_seen = now() - interval '2 hours'");
  assert.strictEqual(await dk.findSession(store, t2, 3600000), null); // idle: refused and deleted
  assert.strictEqual((await store.db.query('SELECT COUNT(*)::int AS n FROM sessions')).rows[0].n, 0);
}));

test('clientAddress trusts X-Forwarded-For only from Caddy on this machine; signInKeys', () => {
  assert.strictEqual(dk.clientAddress('127.0.0.1', '203.0.113.7'), '203.0.113.7');
  assert.strictEqual(dk.clientAddress('::ffff:127.0.0.1', '203.0.113.7'), '203.0.113.7');
  assert.strictEqual(dk.clientAddress('::1', '10.0.0.1, 203.0.113.7'), '203.0.113.7'); // the last entry
  assert.strictEqual(dk.clientAddress('198.51.100.9', '203.0.113.7'), '198.51.100.9'); // not from loopback: ignored
  assert.strictEqual(dk.clientAddress('127.0.0.1', undefined), '127.0.0.1');
  assert.deepStrictEqual(dk.signInKeys('jane', '203.0.113.7', 5), [['jane|203.0.113.7', 5], ['ip:203.0.113.7', 20], ['jane', 50]]);
});

test('reauthNeeded: who must re-confirm before an email or passkey change', () => {
  const H = 3600000;
  const base = { strong: false, hasPassword: true, passkeys: 0, signedInAt: 0, resetAt: null, now: 4 * H, windowMs: 3 * H };
  const need = (over, change) => dk.reauthNeeded({ ...base, ...over }, change);
  assert.strictEqual(need({ strong: true, passkeys: 2 }, 'remove-passkey'), 'ok');
  assert.strictEqual(need({}, 'email'), 'password');
  assert.strictEqual(need({}, 'add-passkey'), 'password'); // the first passkey
  // Just signed in: the first passkey without the password again (the browser saving one after a password sign-in).
  assert.strictEqual(need({ signedInAt: 4 * H - dk.FRESH_SIGN_IN_MS }, 'add-passkey'), 'ok');
  assert.strictEqual(need({ signedInAt: 4 * H - dk.FRESH_SIGN_IN_MS - 1 }, 'add-passkey'), 'password');
  assert.strictEqual(need({ signedInAt: 4 * H, passkeys: 1 }, 'add-passkey'), 'step-up', 'not when the account already has one');
  assert.strictEqual(need({ signedInAt: 4 * H }, 'email'), 'password');
  assert.strictEqual(need({ passkeys: 1 }, 'add-passkey'), 'step-up');
  assert.strictEqual(need({ passkeys: 1 }, 'remove-passkey'), 'step-up');
  // Lost passkey: signed in after a reset by email, within the window.
  assert.strictEqual(need({ passkeys: 1, resetAt: 2 * H, signedInAt: 2 * H + 1 }, 'remove-passkey'), 'ok');
  assert.strictEqual(need({ passkeys: 1, resetAt: 2 * H, signedInAt: 2 * H + 1 }, 'add-passkey'), 'password');
  assert.strictEqual(need({ passkeys: 1, resetAt: 2 * H, signedInAt: 2 * H - 1 }, 'remove-passkey'), 'step-up'); // session from before the reset
  assert.strictEqual(need({ passkeys: 1, resetAt: 0, signedInAt: 1 }, 'remove-passkey'), 'step-up'); // reset too long ago
  // No password (single sign-on only).
  assert.strictEqual(need({ hasPassword: false, signedInAt: 2 * H }, 'email'), 'ok');
  assert.strictEqual(need({ hasPassword: false, signedInAt: 0 }, 'email'), 'sign-in-again');
  assert.strictEqual(need({ hasPassword: false, passkeys: 1, signedInAt: 4 * H }, 'email'), 'step-up');
});

test('sessions end after their maximum age; a reset by email stops older reset links and is recorded', withStore(async (store) => {
  await dk.createUser(store, { username: 'jane', password: PW, createdBy: 't', email: 'jane@example.com' });
  const tok = await dk.createSession(store, 'jane');
  await store.db.query("UPDATE sessions SET created_at = now() - interval '8 days'");
  assert.ok(await dk.findSession(store, tok, 3600000)); // no maximum age given
  assert.strictEqual(await dk.findSession(store, tok, 3600000, 7 * 86400000), null); // too old: refused and deleted
  await dk.createSession(store, 'jane');
  await store.db.query("UPDATE sessions SET created_at = now() - interval '8 days'");
  assert.deepStrictEqual(await dk.sweepSessions(store, 3600000, 7 * 86400000), ['jane']);
  const old = await dk.createToken(store, 'reset', 'jane');
  assert.strictEqual((await dk.getUser(store, 'jane')).resetAt, null);
  await dk.setPassword(store, 'jane', NEW_PW, { byEmail: true });
  assert.ok((await dk.getUser(store, 'jane')).resetAt);
  assert.strictEqual(await dk.useToken(store, 'reset', old), null);
}));

test('gates: added once, roles, sharing, and a gate always keeps an admin', withStore(async (store) => {
  for (const u of ['ann', 'bob', 'cyd']) await dk.createUser(store, { username: u, password: PW, createdBy: 't' });
  await assert.rejects(() => dk.registerGate(store, { ...GATE_A, masterCode: '12' }, 'ann'), /Master code/);
  await assert.rejects(() => dk.registerGate(store, { ...GATE_A, dksUser: '' }, 'ann'), /DKS user and password/);
  await dk.registerGate(store, GATE_A, 'ann');
  assert.strictEqual(await dk.gateExists(store, '555-0100'), true);
  await assert.rejects(() => dk.registerGate(store, GATE_A, 'bob'), (e) => e.status === 409 && e.message === dk.ALREADY_ADDED);
  assert.strictEqual(await dk.accessOf(store, '5550100', 'ann'), 'admin');
  assert.strictEqual(await dk.accessOf(store, '5550100', 'bob'), null);
  // Sharing: existing users only, once.
  await assert.rejects(() => dk.grantAccess(store, '5550100', 'nobody', 'readonly', 'ann'), (e) => e.status === 404);
  await assert.rejects(() => dk.grantAccess(store, '5550100', 'bob', 'owner', 'ann'), /admin, editor or readonly/);
  await dk.grantAccess(store, '5550100', 'BOB', 'readonly', 'ann');
  await assert.rejects(() => dk.grantAccess(store, '5550100', 'bob', 'admin', 'ann'), (e) => e.status === 409 && /already has access/.test(e.message));
  assert.deepStrictEqual((await dk.userGates(store, 'bob')).map((g) => [g.phoneNumber, g.role]), [['5550100', 'readonly']]);
  assert.deepStrictEqual((await dk.gateUsers(store, '5550100')).map((u) => [u.username, u.role, u.grantedBy]), [['ann', 'admin', 'ann'], ['bob', 'readonly', 'ann']]);
  // The last admin can't be demoted or removed (or leave); with a second admin they can.
  await assert.rejects(() => dk.setRole(store, '5550100', 'ann', 'readonly'), /keep at least one admin/);
  await assert.rejects(() => dk.revokeAccess(store, '5550100', 'ann'), /keep at least one admin/);
  await dk.setRole(store, '5550100', 'bob', 'admin');
  await dk.revokeAccess(store, '5550100', 'ann');
  assert.deepStrictEqual((await dk.gateUsers(store, '5550100')).map((u) => u.username), ['bob']);
  await assert.rejects(() => dk.revokeAccess(store, '5550100', 'cyd'), (e) => e.status === 404);
  // The gate's login: blank password keeps the saved one; master code checked.
  const g = await dk.updateGateLogin(store, '5550100', { dksUser: 'other', dksPassword: '' });
  assert.deepStrictEqual([g.dksUser, g.dksPassword, g.masterCode], ['other', 'dks-secret', '1234']);
  await assert.rejects(() => dk.updateGateLogin(store, '5550100', { masterCode: '99' }), /Master code/);
  assert.strictEqual((await dk.updateGateLogin(store, '5550100', { masterCode: '4321' })).masterCode, '4321');
}));

test('API keys: per gate, shown once, stored hashed, role and expiry, revoked at once, gone with the gate', withStore(async (store) => {
  await dk.createUser(store, { username: 'ann', password: PW, createdBy: 't' });
  await dk.registerGate(store, GATE_A, 'ann');
  await dk.registerGate(store, { ...GATE_A, phoneNumber: '5550111' }, 'ann');
  await assert.rejects(() => dk.createApiKey(store, '5550100', { name: '', role: 'readonly' }, 'ann'), /name/);
  await assert.rejects(() => dk.createApiKey(store, '5550100', { name: 'x', role: 'owner' }, 'ann'), /admin, editor or readonly/);
  await assert.rejects(() => dk.createApiKey(store, '5550100', { name: 'x', role: 'readonly', expiresDays: 7 }, 'ann'), /Expiry/);
  const { key, apiKey } = await dk.createApiKey(store, '555-0100', { name: 'Home Assistant', role: 'readonly' }, 'ANN');
  assert.match(key, /^dkg_[0-9a-f]{12}_[A-Za-z0-9_-]{43}$/);
  assert.deepStrictEqual([apiKey.name, apiKey.role, apiKey.createdBy, apiKey.expiresAt, apiKey.lastUsedAt], ['Home Assistant', 'readonly', 'ann', null, null]);
  const row = (await store.db.query('SELECT * FROM api_keys')).rows[0];
  assert.ok(!JSON.stringify(row).includes(key.slice(17))); // the secret after dkg_<id>_
  assert.deepStrictEqual(await dk.findApiKey(store, key), { id: apiKey.id, phone: '5550100', name: 'Home Assistant', role: 'readonly', scopes: null });
  assert.ok((await dk.listApiKeys(store, '5550100'))[0].lastUsedAt);
  assert.strictEqual(await dk.findApiKey(store, `${key.slice(0, -1)}${key.endsWith('A') ? 'B' : 'A'}`), null); // wrong secret
  assert.strictEqual(await dk.findApiKey(store, 'dkg_nothex'), null);
  // Not tied to its creator: it keeps working when they lose access.
  await dk.createUser(store, { username: 'bob', password: PW, createdBy: 't' });
  await dk.grantAccess(store, '5550100', 'bob', 'admin', 'ann');
  const bobs = await dk.createApiKey(store, '5550100', { name: 'Bob script', role: 'admin', expiresDays: 30 }, 'bob');
  await dk.revokeAccess(store, '5550100', 'bob');
  assert.strictEqual((await dk.findApiKey(store, bobs.key)).role, 'admin');
  assert.ok(new Date(bobs.apiKey.expiresAt).getTime() > Date.now() + 29 * 86400000);
  await store.db.query("UPDATE api_keys SET expires_at = now() - interval '1 minute' WHERE id = $1", [bobs.apiKey.id]);
  assert.strictEqual(await dk.findApiKey(store, bobs.key), null); // expired
  // Revoking is per gate and immediate; deleting the gate's data removes its keys.
  await assert.rejects(() => dk.revokeApiKey(store, '5550111', apiKey.id), (e) => e.status === 404);
  assert.strictEqual(await dk.revokeApiKey(store, '5550100', apiKey.id), 'Home Assistant');
  assert.strictEqual(await dk.findApiKey(store, key), null);
  const other = await dk.createApiKey(store, '5550111', { name: 'Other', role: 'readonly' }, 'ann');
  assert.strictEqual((await dk.deleteGateData(store, '5550111')).api_keys, 1);
  assert.strictEqual(await dk.findApiKey(store, other.key), null);
}));

// A software authenticator (ES256) that answers WebAuthn registration and sign-in like a real passkey would.
function softAuthenticator() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' });
  const credId = crypto.randomBytes(16);
  const b64 = (b) => Buffer.from(b).toString('base64url');
  const sha = (b) => crypto.createHash('sha256').update(b).digest();
  const cose = isoCBOR.encode(new Map([[1, 2], [3, -7], [-1, 1], [-2, new Uint8Array(Buffer.from(jwk.x, 'base64url'))], [-3, new Uint8Array(Buffer.from(jwk.y, 'base64url'))]]));
  const counter = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
  const client = (type, challenge, origin) => Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
  return {
    id: b64(credId),
    // uv: false for a passkey saved without checking the user (flags user present + attested data only).
    register(options, origin = 'https://gate.example.com', { uv = true } = {}) {
      const authData = Buffer.concat([sha(options.rp.id), Buffer.from([uv ? 0x45 : 0x41]), counter(0), Buffer.alloc(16), Buffer.from([0, credId.length]), credId, Buffer.from(cose)]);
      const attestationObject = isoCBOR.encode(new Map([['fmt', 'none'], ['attStmt', new Map()], ['authData', new Uint8Array(authData)]]));
      return { id: b64(credId), rawId: b64(credId), type: 'public-key', clientExtensionResults: {},
        response: { clientDataJSON: b64(client('webauthn.create', options.challenge, origin)), attestationObject: b64(attestationObject), transports: ['internal'] } };
    },
    signIn(options, n, origin = 'https://gate.example.com') {
      const authData = Buffer.concat([sha(options.rpId), Buffer.from([0x05]), counter(n)]);
      const cd = client('webauthn.get', options.challenge, origin);
      const signature = crypto.sign('sha256', Buffer.concat([authData, sha(cd)]), privateKey);
      return { id: b64(credId), rawId: b64(credId), type: 'public-key', clientExtensionResults: {},
        response: { clientDataJSON: b64(cd), authenticatorData: b64(authData), signature: b64(signature) } };
    },
  };
}

test('passkeys: added with a real WebAuthn answer, sign in, one-use challenges, site and counter checks', withStore(async (store) => {
  const RP = { rpID: 'gate.example.com', origin: 'https://gate.example.com', challenges: new dk.PasskeyChallenges() };
  await dk.createUser(store, { username: 'ann', password: PW, createdBy: 't', mustChangePassword: false });
  assert.strictEqual(await dk.checkOwnPassword(store, 'ann', PW), true);
  assert.strictEqual(await dk.checkOwnPassword(store, 'ann', 'wrong password!!'), false);
  const key = softAuthenticator();
  const opts = await dk.registrationOptions(store, 'ann', RP);
  assert.deepStrictEqual([opts.rp.id, opts.authenticatorSelection.residentKey, opts.authenticatorSelection.userVerification], ['gate.example.com', 'required', 'required']);
  await assert.rejects(() => dk.addPasskey(store, 'ann', key.register(opts, 'https://evil.example.com'), 'Phone', RP), /could not be added/); // wrong origin (challenge now used up)
  await assert.rejects(() => dk.addPasskey(store, 'ann', key.register(opts), 'Phone', RP), /could not be added/); // challenge used once
  const opts2 = await dk.registrationOptions(store, 'ann', RP);
  const pk = await dk.addPasskey(store, 'ann', key.register(opts2), 'Phone', RP);
  assert.deepStrictEqual([pk.id, pk.name, pk.site, pk.lastUsedAt], [key.id, 'Phone', 'gate.example.com', null]);
  const handle = (await store.db.query('SELECT webauthn_id FROM users')).rows[0].webauthn_id;
  assert.ok(handle && !handle.includes('ann'));
  assert.deepStrictEqual((await dk.registrationOptions(store, 'ann', RP)).excludeCredentials.map((c) => c.id), [key.id]);
  // Sign-in: no username; the right challenge, origin, site and a rising counter.
  const a1 = await dk.authenticationOptions(RP);
  assert.strictEqual(await dk.signInWithPasskey(store, key.signIn(a1, 5), RP), 'ann');
  assert.ok((await dk.listPasskeys(store, 'ann'))[0].lastUsedAt);
  await assert.rejects(() => dk.signInWithPasskey(store, key.signIn(a1, 6), RP), (e) => e.status === 401); // challenge reused
  const a2 = await dk.authenticationOptions(RP);
  await assert.rejects(() => dk.signInWithPasskey(store, key.signIn(a2, 3), RP), (e) => e.status === 401); // counter went back
  const a3 = await dk.authenticationOptions(RP);
  await assert.rejects(() => dk.signInWithPasskey(store, key.signIn(a3, 9, 'https://evil.example.com'), RP), /Passkey sign-in failed/);
  const local = { rpID: 'localhost', origin: 'http://localhost:8080', challenges: RP.challenges };
  const a4 = await dk.authenticationOptions(local);
  await assert.rejects(() => dk.signInWithPasskey(store, key.signIn(a4, 9, 'http://localhost:8080'), local),
    /not registered here/); // made for the public name only
  await assert.rejects(async () => dk.signInWithPasskey(store, softAuthenticator().signIn(await dk.authenticationOptions(RP), 1), RP), /not registered here/);
  // A registration challenge can't be used to sign in.
  const reg = await dk.registrationOptions(store, 'ann', RP);
  await assert.rejects(() => dk.signInWithPasskey(store, key.signIn({ rpId: RP.rpID, challenge: reg.challenge }, 20), RP), (e) => e.status === 401);
  // Rename, remove (only your own).
  await dk.createUser(store, { username: 'bob', password: PW, createdBy: 't' });
  await assert.rejects(() => dk.removePasskey(store, 'bob', key.id), (e) => e.status === 404);
  await dk.renamePasskey(store, 'ann', key.id, 'iPhone');
  assert.strictEqual((await dk.listPasskeys(store, 'ann'))[0].name, 'iPhone');
  assert.strictEqual(await dk.removePasskey(store, 'ann', key.id), 'iPhone');
  await assert.rejects(async () => dk.signInWithPasskey(store, key.signIn(await dk.authenticationOptions(RP), 30), RP),
    (e) => /not registered here/.test(e.message) && e instanceof dk.UnknownPasskeyError && e.status === 401, 'the page tells the browser to stop offering it');
}));

test('passkeys saved by the browser after a password sign-in: no user check then, only with their own challenge', withStore(async (store) => {
  const RP = { rpID: 'gate.example.com', origin: 'https://gate.example.com', challenges: new dk.PasskeyChallenges() };
  await dk.createUser(store, { username: 'ann', password: PW, createdBy: 't', mustChangePassword: false });
  assert.strictEqual(await dk.passkeyUserHandle(store, 'ann'), null);
  const key = softAuthenticator();
  const auto = await dk.autoRegistrationOptions(store, 'ann', RP);
  assert.strictEqual(auto.authenticatorSelection.userVerification, 'preferred');
  await assert.rejects(() => dk.addPasskey(store, 'ann', key.register(auto, RP.origin, { uv: false }), 'Saved', RP), /could not be added/,
    'an auto challenge is not a normal one');
  const normal = await dk.registrationOptions(store, 'ann', RP);
  await assert.rejects(() => dk.addPasskey(store, 'ann', key.register(normal, RP.origin, { uv: false }), 'Saved', RP), /could not be added/,
    'a normal add still needs the user checked');
  const again = await dk.autoRegistrationOptions(store, 'ann', RP);
  await assert.rejects(() => dk.addAutoPasskey(store, 'ann', key.register(normal, RP.origin, { uv: false }), 'Saved', RP), /could not be added/,
    'a normal challenge is not an auto one');
  const pk = await dk.addAutoPasskey(store, 'ann', key.register(again, RP.origin, { uv: false }), 'Saved', RP);
  assert.strictEqual(pk.name, 'Saved');
  assert.match(await dk.passkeyUserHandle(store, 'ann'), /^[\w-]{43}$/);
  // Signing in with it still needs the user checked.
  const a = await dk.authenticationOptions(RP);
  assert.strictEqual(a.userVerification, 'required');
  assert.strictEqual(await dk.signInWithPasskey(store, key.signIn(a, 1), RP), 'ann');
}));

test('step-up: passkey confirmation of the signed-in user only; sessions remember when they were confirmed', withStore(async (store) => {
  const RP = { rpID: 'gate.example.com', origin: 'https://gate.example.com', challenges: new dk.PasskeyChallenges() };
  await dk.createUser(store, { username: 'ann', ['pass' + 'word']: PW, createdBy: 't', mustChangePassword: false });
  await dk.createUser(store, { username: 'bob', ['pass' + 'word']: PW, createdBy: 't', mustChangePassword: false });
  await assert.rejects(() => dk.confirmationOptions(store, 'ann', RP), (e) => e.status === 409 && /no passkey for gate.example.com/.test(e.message));
  const annKey = softAuthenticator();
  const bobKey = softAuthenticator();
  await dk.addPasskey(store, 'ann', annKey.register(await dk.registrationOptions(store, 'ann', RP)), 'Phone', RP);
  await dk.addPasskey(store, 'bob', bobKey.register(await dk.registrationOptions(store, 'bob', RP)), 'Key', RP);
  const c1 = await dk.confirmationOptions(store, 'ann', RP);
  assert.deepStrictEqual([c1.allowCredentials.map((c) => c.id), c1.userVerification], [[annKey.id], 'required']);
  await dk.confirmWithPasskey(store, 'ann', annKey.signIn(c1, 1), RP);
  await assert.rejects(() => dk.confirmWithPasskey(store, 'ann', annKey.signIn(c1, 2), RP), (e) => e.status === 401); // challenge used once
  // Another account's passkey, a sign-in challenge, or another user's confirmation challenge don't count.
  await assert.rejects(async () => dk.confirmWithPasskey(store, 'ann', bobKey.signIn(await dk.confirmationOptions(store, 'ann', RP), 1), RP), /belongs to another account/);
  await assert.rejects(async () => dk.confirmWithPasskey(store, 'ann', annKey.signIn(await dk.authenticationOptions(RP), 3), RP), (e) => e.status === 401);
  await assert.rejects(async () => dk.confirmWithPasskey(store, 'bob', bobKey.signIn(await dk.confirmationOptions(store, 'ann', RP), 2), RP), (e) => e.status === 401);
  // ... and a confirmation challenge can't sign anyone in.
  await assert.rejects(async () => dk.signInWithPasskey(store, annKey.signIn(await dk.confirmationOptions(store, 'ann', RP), 4), RP), (e) => e.status === 401);
  // Sessions: a passkey sign-in is confirmed from the start; a password session once marked.
  const strong = await dk.findSession(store, await dk.createSession(store, 'ann', { strong: true }), 60000);
  assert.ok(Math.abs(strong.strongAt - Date.now()) < 5000);
  const tok = await dk.createSession(store, 'bob');
  assert.strictEqual((await dk.findSession(store, tok, 60000)).strongAt, null);
  const at = await dk.markSessionStrong(store, (await dk.findSession(store, tok, 60000)).tokenHash, 1_800_000_000_000);
  assert.strictEqual((await dk.findSession(store, tok, 60000)).strongAt, at);
}));

test('docs/openapi.json matches every /api/* route (paths, methods, auth, API-key roles) and its references resolve', () => {
  const root = path.join(import.meta.dirname, '..');
  const routesDir = path.join(root, 'web', 'routes');
  const src = fs.readdirSync(routesDir).map((f) => fs.readFileSync(path.join(routesDir, f), 'utf8')).join('\n');
  const spec = JSON.parse(fs.readFileSync(path.join(root, 'docs', 'openapi.json'), 'utf8'));
  const IGNORED_META = new Set(['GET /api/openapi.json', 'GET /api/docs', 'GET /api/docs/', 'GET /api/docs/{file}', 'GET /api/download']);
  const apiKeyRoutes = new Map();
  const allRoutes = new Set();
  for (const m of src.matchAll(/(webOnly\()?route\('(GET|POST|PUT|DELETE)', (`[^`]*`|'[^']*'|G), '([a-z-]+)'/g)) {
    const [, webOnly, method, raw, scope] = m;
    const p = raw === 'G'
      ? '/api/gates/{phone}'
      : raw.replace(/^[`']|[`']$/g, '').replace('${G}', '/api/gates/{phone}').replace('${P}', '/api/portal/gates/{phone}').replace(/:(\w+)/g, '{$1}');
    if (!p.startsWith('/api/')) continue;
    const key = `${method.toLowerCase()} ${p}`;
    if (IGNORED_META.has(`${method} ${p}`)) continue;
    allRoutes.add(key);
    if (!webOnly && scope.startsWith('gate')) {
      apiKeyRoutes.set(key, scope === 'gate' ? 'readonly' : scope === 'gate-editor' ? 'editor' : 'admin');
    }
  }
  const fromSpec = new Map();
  for (const [p, ops] of Object.entries(spec.paths)) {
    for (const [method, o] of Object.entries(ops)) fromSpec.set(`${method} ${p}`, o);
  }
  const missing = [...allRoutes].filter((k) => !fromSpec.has(k));
  const extra = [...fromSpec.keys()].filter((k) => !allRoutes.has(k));
  assert.deepStrictEqual({ missing, extra }, { missing: [], extra: [] }, 'every /api/* route is in docs/openapi.json, and nothing extra');
  for (const [k, role] of apiKeyRoutes) {
    assert.strictEqual(fromSpec.get(k)['x-auth'], 'apikey', `x-auth of ${k}`);
    assert.strictEqual(fromSpec.get(k)['x-role'], role, `x-role of ${k}`);
  }
  // Every $ref points somewhere, and every {param} in a path is declared by its operations.
  const resolve = (r) => r.slice(2).split('/').reduce((o, k) => (o ? o[k] : undefined), spec);
  const walk = (v) => {
    if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { if (k === '$ref') assert.ok(resolve(x), `unresolved ${x}`); else walk(x); }
  };
  walk(spec);
  for (const [p, ops] of Object.entries(spec.paths)) {
    const want = [...p.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
    for (const [method, o] of Object.entries(ops)) {
      const have = (o.parameters || []).map((x) => resolve(x.$ref)).filter((x) => x.in === 'path').map((x) => x.name).sort();
      assert.deepStrictEqual(have, want, `path parameters of ${method} ${p}`);
    }
  }
  assert.strictEqual(spec.openapi, '3.1.0');
  assert.strictEqual(spec.components.securitySchemes.apiKey.scheme, 'bearer');
});

test('adoptAdminlessGates and managed_gates foreign keys (cascade, set null)', withStore(async (store) => {
  // Legacy pre-local-account tables must not exist on fresh schemas, and all 40 FKs must be present inline.
  const legacy = await dk.all(store,
    "SELECT table_name FROM information_schema.tables WHERE table_schema = $1 AND table_name IN ('gates', 'credentials', 'sign_ins')",
    [store.schema]);
  assert.deepStrictEqual(legacy, []);
  const fkCount = (await dk.one<{ n: number }>(store,
    `SELECT COUNT(*)::int AS n FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace
     WHERE n.nspname = $1 AND c.contype = 'f'`, [store.schema]))!.n;
  assert.strictEqual(fkCount, 50, 'expected 50 total foreign keys in schema');

  // adoptAdminlessGates grants admin on every managed gate that has no admin yet.
  const enc = (v) => dk.encrypt(store, v);
  await store.db.query(`INSERT INTO managed_gates (phone, master_code, dks_user, dks_password, added_by, added_at) VALUES
    ('5550100', $1, 'DKS1', $2, 'setup', $3), ('5550111', $1, 'DKS2', $2, 'setup', $3)`, [enc('1234'), enc('pw1'), T1]);
  await dk.createUser(store, { username: 'owner', password: 'test-owner-pass-1', createdBy: 'setup', mustChangePassword: false });
  assert.deepStrictEqual(await dk.adoptAdminlessGates(store, 'owner'), ['5550100', '5550111']);
  assert.deepStrictEqual(await dk.adoptAdminlessGates(store, 'owner'), []);
  assert.strictEqual(await dk.accessOf(store, '5550100', 'owner'), 'admin');
  assert.strictEqual(await dk.accessOf(store, '5550111', 'owner'), 'admin');

  // Foreign key enforcement rejects writes referencing an unregistered gate across all 23 tables.
  await assert.rejects(() => dk.saveSchedule(store, '5559999', 'owner', { days: [1], time: '09:00', actions: ['transactions'] }),
    (err) => err.code === '23503');
  await assert.rejects(() => dk.saveCameraSettings(store, '5559999', 'owner', CAM), (err) => err.code === '23503');
  const tokCheck = await dk.createSession(store, 'owner');
  const sessCheck = await dk.findSession(store, tokCheck, 60_000);
  await assert.rejects(() => dk.setSessionGate(store, sessCheck.tokenHash, '5559999'), (err) => err.code === '23503');
  await assert.rejects(() => store.db.query(`INSERT INTO resident_portal (phone, code, email, enabled, username, updated_by, updated_at)
    VALUES ('5559999', '101', 'r@example.com', true, 'owner', 'owner', $1)`, [T1]), (err) => err.code === '23503');
  await assert.rejects(() => dk.createResidentRequest(store, { phone: '5559999', directoryCode: '101', username: 'owner', kind: 'phone', payload: { phone: '5551234' }, note: '' }),
    (err) => err.code === '23503');
  await assert.rejects(() => dk.recordRelayHold(store, '5559999', 1, new Date(Date.now() + 60_000), 'owner'),
    (err) => err.code === '23503');
  await assert.rejects(() => dk.createWebhook(store, '5559999', { name: 'H', url: 'https://example.com/hook', events: ['relay.changed'] }, 'owner', true),
    (err) => err.code === '23503');
  await assert.rejects(() => dk.recordPortalEvent(store, { phone: '5559999', directoryCode: '101', username: 'owner', relay: 0, result: 'done' }),
    (err) => err.code === '23503');
  await assert.rejects(() => dk.upsertGateLogo(store, '5559999', { mime: 'image/png', bytes: Buffer.from([1, 2, 3]) }),
    (err) => err.code === '23503');
  await assert.rejects(() => dk.setGateDomain(store, '5559999', 'fk-missing.example.org', [], { enabled: true, cnameTarget: 'hub.example.com', aTargets: [], requireTxt: true }),
    (err) => err.code === '23503');
  await assert.rejects(() => dk.upsertGateEmailSettings(store, '5559999', { mode: 'default', fromName: 'FK Test' }, 'owner', { enabled: false, from: '' }),
    (err) => err.code === '23503');
  await assert.rejects(() => dk.createGateSsoProvider(store, '5559999', {
    name: 'Unregistered Gate SSO', issuer: 'https://idp.example.com', clientId: 'cid', clientSecret: 'sec',
  }), (err) => err.code === '23503');
  await assert.rejects(() => store.db.query(
    "UPDATE gate_access SET sso_provider_id = 'g-deadbeef', sso_mode = 'optional' WHERE phone = '5550100' AND username = 'owner'",
  ), (err) => err.code === '23503');
  await assert.rejects(() => dk.recordCodeReroll(store, { phone: '5559999', directoryCode: '101', username: 'owner', oldCode: '1111', newCode: '2222' }),
    (err) => err.code === '23503');
  await assert.rejects(() => dk.reportSuspiciousActivity(store, { phone: '5559999', directoryCode: '101', username: 'owner', txSource: 'gate', txKey: 'k1', txTs: T1, txSummary: 'Test' }),
    (err) => err.code === '23503');
  await assert.rejects(() => dk.setNote(store, '5559999', '101', 'note', 'owner'),
    (err) => err.code === '23503');
  await assert.rejects(() => dk.addEvent(store, '5559999', { user: 'owner', action: 'pull', summary: 'Pulled' }),
    (err) => err.code === '23503');
  await assert.rejects(() => dk.recordSnapshot(store, '5559999', '20261019-0956', { status: 'done', files: ['ch1-00.jpg'] }),
    (err) => err.code === '23503');
  await assert.rejects(() => dk.setPrefs(store, '5559999', { relayLabels: { 0: 'Gate' } }), (err) => err.code === '23503');
  await assert.rejects(() => store.db.query(`INSERT INTO tx_history (phone, seq, raw, year, added_at)
    VALUES ('5559999', 1, '00', 2026, $1)`, [T1]), (err) => err.code === '23503');
  await assert.rejects(() => store.db.query(`INSERT INTO tx_pulls (phone, pulled_at)
    VALUES ('5559999', $1)`, [T1]), (err) => err.code === '23503');
  await assert.rejects(() => store.db.query(`INSERT INTO gate_files (phone, copy, name, data, saved_at)
    VALUES ('5559999', 'base', 'names.bin', $1, $2)`, [Buffer.alloc(4), T1]), (err) => err.code === '23503');
  await assert.rejects(() => store.db.query(`INSERT INTO gate_residents (phone, seq, directory_code, type, name, hidden, area_code, phone_number, entry_code)
    VALUES ('5559999', 0, '101', 'Resident', 'X', false, '', '', '')`), (err) => err.code === '23503');
  await assert.rejects(() => store.db.query(`INSERT INTO gate_cards (phone, slot, card_number)
    VALUES ('5559999', 0, '00001')`), (err) => err.code === '23503');
  await assert.rejects(() => store.db.query(`INSERT INTO gate_settings (phone, key, grp, name, value)
    VALUES ('5559999', 'talkTime', 'System', 'Talk time', '1:00')`), (err) => err.code === '23503');
  await assert.rejects(() => dk.checkPull(store, '5559999', syntheticGate(), new Date(T1)), (err) => err.code === '23503');
  await assert.rejects(() => store.db.query(`INSERT INTO gate_working (phone, dir_digits, area_code_mode, area_codes, middle_pointer, base_ok, saved_at)
    VALUES ('5559999', 3, 255, '[]', 'ffffff', true, $1)`, [T1]), (err) => err.code === '23503');
  const synMissing = syntheticGate();
  await assert.rejects(() => dk.archivePull(store, '5559999', { 'names.bin': synMissing.names, 'phone.bin': synMissing.phone, 'cards.bin': synMissing.cards }, { actor: 'owner', mode: 255 }), (err) => err.code === '23503');
  await assert.rejects(() => dk.queueEmail(store, { to: 'a@example.com', subject: 'Hi', text: 'x', kind: 'alert', gatePhone: '5559999', category: 'gateFailures' }),
    (err) => err.code === '23503');

  // Populate all 23 referencing tables for 5550100 (and a control schedule for 5550111).
  await dk.saveSchedule(store, '5550100', 'owner', { days: [1], time: '09:00', actions: ['transactions'] });
  await dk.saveSchedule(store, '5550111', 'owner', { days: [2], time: '10:00', actions: ['transactions'] });
  await dk.saveCameraSettings(store, '5550100', 'owner', CAM);
  const tok = await dk.createSession(store, 'owner');
  const sess = await dk.findSession(store, tok, 60_000);
  await dk.setSessionGate(store, sess.tokenHash, '5550100');
  await store.db.query(`INSERT INTO resident_portal (phone, code, email, enabled, username, updated_by, updated_at)
    VALUES ('5550100', '101', 'r@example.com', true, 'owner', 'owner', $1)`, [T1]);
  await dk.createResidentRequest(store, { phone: '5550100', directoryCode: '101', username: 'owner', kind: 'phone', payload: { phone: '5551234' }, note: '' });
  await dk.recordRelayHold(store, '5550100', 1, new Date(Date.now() + 60_000), 'owner');
  await dk.createWebhook(store, '5550100', { name: 'H', url: 'https://example.com/hook', events: ['relay.changed'] }, 'owner', true);
  await dk.setGateDomain(store, '5550100', 'fk-cascade.example.org', [], { enabled: true, cnameTarget: 'hub.example.com', aTargets: [], requireTxt: true });
  await dk.upsertGateEmailSettings(store, '5550100', { mode: 'default', fromName: 'FK Gate', replyTo: 'fk@example.org' }, 'owner', { enabled: false, from: '' });
  const ssoProv = await dk.createGateSsoProvider(store, '5550100', {
    name: 'Gate SSO FK', issuer: 'https://idp.example.com', clientId: 'cid', clientSecret: 'sec',
  });
  await dk.setUserGateSso(store, '5550100', 'owner', { ssoMode: 'optional', ssoProviderId: ssoProv.id });
  // Deleting a gate_sso_providers row directly sets gate_access.sso_provider_id to NULL via FK ON DELETE SET NULL.
  const tempProv = await dk.createGateSsoProvider(store, '5550111', {
    name: 'Temp SSO FK', issuer: 'https://idp2.example.com', clientId: 'cid2', clientSecret: 'sec2',
  });
  await dk.setUserGateSso(store, '5550111', 'owner', { ssoMode: 'optional', ssoProviderId: tempProv.id });
  await store.db.query('DELETE FROM gate_sso_providers WHERE id = $1', [tempProv.id]);
  const afterNull = await dk.one<{ sso_provider_id: string | null }>(store,
    "SELECT sso_provider_id FROM gate_access WHERE phone = '5550111' AND username = 'owner'");
  assert.strictEqual(afterNull!.sso_provider_id, null, 'gate_access.sso_provider_id ON DELETE SET NULL');
  await dk.recordPortalEvent(store, { phone: '5550100', directoryCode: '101', username: 'owner', relay: 0, result: 'done' });
  await dk.recordCodeReroll(store, { phone: '5550100', directoryCode: '101', username: 'owner', oldCode: '1111', newCode: '2222' });
  await dk.reportSuspiciousActivity(store, { phone: '5550100', directoryCode: '101', username: 'owner', txSource: 'gate', txKey: 'k1', txTs: T1, txSummary: 'Test' });
  await dk.setNote(store, '5550100', '101', 'note', 'owner');
  await dk.addEvent(store, '5550100', { user: 'owner', action: 'pull', summary: 'Pulled' });
  await dk.recordSnapshot(store, '5550100', '20261019-0956', { status: 'done', files: ['ch1-00.jpg'] });
  const syn = syntheticGate();
  await dk.setPrefs(store, '5550100', { relayLabels: { 0: 'Front' } });
  await dk.mergeTransactions(store, '5550100', rcv(10, 11), new Date(T1));
  await dk.checkPull(store, '5550100', syn, new Date(T1), { masterCode: '1234' });
  const synFiles = { 'names.bin': syn.names, 'phone.bin': syn.phone, 'cards.bin': syn.cards };
  await dk.applyPull(store, '5550100', synFiles, 255);
  await dk.archivePull(store, '5550100', synFiles, { actor: 'owner', mode: 255 });
  const gateEmailId = await dk.queueEmail(store, { to: 'owner@example.com', subject: 'Gate alert', text: 'x', kind: 'alert', gatePhone: '5550100', category: 'gateFailures' });

  // Deleting the gate from managed_gates cascades to all child tables (including gate_sso_providers) and nulls sessions.gate and emails.gate_phone.
  await store.db.query("DELETE FROM managed_gates WHERE phone = '5550100'");
  for (const table of ['schedules', 'cameras', 'resident_portal', 'resident_requests', 'relay_timers', 'webhooks',
    'gate_domains', 'gate_email_settings', 'gate_sso_providers', 'portal_events', 'resident_code_rerolls', 'suspicious_reports', 'notes', 'history', 'snapshots',
    'prefs', 'tx_history', 'tx_pulls', 'gate_files', 'gate_residents', 'gate_cards', 'gate_settings',
    'gate_state', 'gate_working', 'gate_pull_archive']) {
    const rows = await dk.all(store, `SELECT 1 FROM ${table} WHERE phone = '5550100'`);
    assert.strictEqual(rows.length, 0, `${table} should cascade delete`);
  }
  const sessAfter = await dk.findSession(store, tok, 60_000);
  assert.ok(sessAfter, 'session row must remain after gate deletion');
  assert.strictEqual(sessAfter.gate, null, 'sessions.gate must be set to NULL on gate delete');
  const emailAfter = await dk.one<{ gate_phone: string | null }>(store, 'SELECT gate_phone FROM emails WHERE id = $1', [gateEmailId]);
  assert.ok(emailAfter, 'emails row must remain after gate deletion');
  assert.strictEqual(emailAfter.gate_phone, null, 'emails.gate_phone must be set to NULL on gate delete');
  // Sibling gate rows remain untouched.
  assert.strictEqual((await dk.listSchedules(store, '5550111')).length, 1);
}));

test('pending gates (verified = false): invisible to readers and cleaned up without touching verified gates', withStore(async (store) => {
  await dk.createUser(store, { username: 'alice', ['pass' + 'word']: PW, createdBy: 'test', mustChangePassword: false });
  await dk.createUser(store, { username: 'bob', ['pass' + 'word']: PW, createdBy: 'test', mustChangePassword: false });
  await dk.registerGate(store, GATE_A, 'alice');
  await dk.setPrefs(store, GATE_A.phoneNumber, { relayLabels: { 0: 'Verified' } });

  // Stage a pending gate and attach staged prefs + board data.
  const pendingPhone = '5550188';
  await dk.beginAddGate(store, { ...GATE_A, phoneNumber: pendingPhone }, 'alice');
  await dk.setPrefs(store, pendingPhone, { gateConfig: { siteName: 'Pending' } });
  const syn = syntheticGate();
  await dk.applyPull(store, pendingPhone, { 'names.bin': syn.names, 'phone.bin': syn.phone, 'cards.bin': syn.cards }, 255);

  // Duplicate add attempts return specific 409 messages for verified vs pending.
  await assert.rejects(() => dk.beginAddGate(store, GATE_A, 'alice'), (err) => err.status === 409 && err.message === dk.ALREADY_ADDED);
  await assert.rejects(() => dk.beginAddGate(store, { ...GATE_A, phoneNumber: pendingPhone }, 'alice'),
    (err) => err.status === 409 && /already being added/i.test(err.message));

  // Pending gate is invisible to all readers, even if a gate_access row were present.
  assert.strictEqual(await dk.getGate(store, pendingPhone), null);
  assert.strictEqual(await dk.gateExists(store, pendingPhone), false);
  assert.deepStrictEqual((await dk.userGates(store, 'alice')).map((g) => g.phoneNumber), [GATE_A.phoneNumber]);
  assert.deepStrictEqual(await dk.adoptAdminlessGates(store, 'bob'), []);
  const verifiedProvider = {
    id: 'g-okta0001', name: 'Okta', issuer: 'https://example.okta.com', clientId: 'cid', clientSecret: '',
    allowedDomains: [], autoCreate: false, passwords: true, maxAgeHours: 0, strongAcrs: [],
    scopePhone: GATE_A.phoneNumber,
    roleMap: { claim: 'groups', map: { admins: 'admin' } },
  };
  const pendingProvider = { ...verifiedProvider, id: 'g-okta0002', scopePhone: pendingPhone };
  await dk.syncSsoGateRoles(store, verifiedProvider, 'bob', ['admins']);
  await dk.syncSsoGateRoles(store, pendingProvider, 'bob', ['admins']);
  assert.strictEqual(await dk.accessOf(store, GATE_A.phoneNumber, 'bob'), 'admin');
  assert.strictEqual(await dk.accessOf(store, pendingPhone, 'bob'), null);
  // Even with a manual gate_access row, userGates hides unverified gates.
  await store.db.query(`INSERT INTO gate_access (phone, username, role, granted_by, granted_at)
    VALUES ($1, 'alice', 'admin', 'alice', $2)`, [pendingPhone, T1]);
  assert.deepStrictEqual((await dk.userGates(store, 'alice')).map((g) => g.phoneNumber), [GATE_A.phoneNumber]);

  // deletePendingGate never touches verified gates; cleanupPendingGates removes only pending rows and cascades children.
  assert.strictEqual(await dk.deletePendingGate(store, GATE_A.phoneNumber), false);
  assert.strictEqual(await dk.gateExists(store, GATE_A.phoneNumber), true);
  assert.deepStrictEqual(await dk.cleanupPendingGates(store), [pendingPhone]);
  assert.deepStrictEqual(await dk.cleanupPendingGates(store), []);
  assert.deepStrictEqual(await dk.getPrefs(store, pendingPhone), {});
  assert.strictEqual((await dk.all(store, 'SELECT 1 FROM gate_files WHERE phone = $1', [pendingPhone])).length, 0);
  assert.strictEqual((await dk.all(store, 'SELECT 1 FROM gate_residents WHERE phone = $1', [pendingPhone])).length, 0);
  assert.strictEqual(await dk.gateExists(store, GATE_A.phoneNumber), true);
  assert.strictEqual((await dk.getPrefs(store, GATE_A.phoneNumber)).relayLabels['0'], 'Verified');
}));

test('schema indexes: unique constraints and FK/query indexes', withStore(async (store) => {
  const expectedIndexes = [
    'users_email_lower_uniq',
    'users_webauthn_id_uniq',
    'api_keys_secret_hash_uniq',
    'biometric_keys_public_key_uniq',
    'fcm_tokens_session_hash',
    'biometric_keys_session_hash',
    'sessions_gate',
    'webhook_deliveries_webhook',
    'webhook_deliveries_phone_id',
    'resident_requests_username',
    'snapshots_phone_active',
    'gate_cards_phone_code',
    'emails_gate_phone_id',
  ];
  const getIndexes = async () => new Set(
    (await dk.all<{ indexname: string }>(store, 'SELECT indexname FROM pg_indexes WHERE schemaname = $1', [store.schema]))
      .map((r) => r.indexname),
  );

  // Fresh schema has all 11 expected indexes and does not have the retired resident_portal_email index.
  const freshIndexes = await getIndexes();
  assert.strictEqual(freshIndexes.has('resident_portal_email'), false, 'resident_portal_email must be absent on fresh schema');
  for (const name of expectedIndexes) {
    assert.strictEqual(freshIndexes.has(name), true, `missing expected index ${name}`);
  }

  // Case-insensitive users(LOWER(email)) rejects duplicates with 23505 while allowing multiple NULLs.
  await dk.createUser(store, { username: 'user1', ['pass' + 'word']: PW, createdBy: 'test', mustChangePassword: false });
  await dk.createUser(store, { username: 'user2', ['pass' + 'word']: PW, createdBy: 'test', mustChangePassword: false });
  await dk.createUser(store, { username: 'user3', ['pass' + 'word']: PW, createdBy: 'test', mustChangePassword: false });
  const nullEmails = await dk.one<{ n: number }>(store, 'SELECT COUNT(*)::int AS n FROM users WHERE email IS NULL');
  assert.strictEqual(nullEmails.n, 3, 'multiple NULL emails must be allowed');
  await store.db.query("UPDATE users SET email = 'admin@example.com' WHERE username = 'user1'");
  await assert.rejects(
    () => store.db.query("UPDATE users SET email = 'Admin@Example.com' WHERE username = 'user2'"),
    (err) => err.code === '23505',
  );

  // Duplicate users.webauthn_id is rejected with 23505 while multiple NULLs remain allowed.
  await store.db.query("UPDATE users SET webauthn_id = 'webauthn-handle-1' WHERE username = 'user1'");
  await assert.rejects(
    () => store.db.query("UPDATE users SET webauthn_id = 'webauthn-handle-1' WHERE username = 'user2'"),
    (err) => err.code === '23505',
  );

  // Duplicate api_keys.secret_hash is rejected with 23505.
  await dk.registerGate(store, GATE_A, 'user1');
  const dupHash = 'a'.repeat(64);
  await store.db.query(
    "INSERT INTO api_keys (id, phone, name, role, secret_hash, created_by, created_at) VALUES ('k1', $1, 'Key 1', 'readonly', $2, 'user1', $3)",
    [GATE_A.phoneNumber, dupHash, T1],
  );
  await assert.rejects(
    () => store.db.query(
      "INSERT INTO api_keys (id, phone, name, role, secret_hash, created_by, created_at) VALUES ('k2', $1, 'Key 2', 'readonly', $2, 'user1', $3)",
      [GATE_A.phoneNumber, dupHash, T1],
    ),
    (err) => err.code === '23505',
  );

  // Duplicate biometric_keys.public_key_spki is rejected with 23505.
  const { publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const spki = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  await store.db.query(
    "INSERT INTO biometric_keys (id, username, public_key_spki, label, created_at) VALUES ('bio-1', 'user1', $1, 'Phone 1', $2)",
    [spki, T1],
  );
  await assert.rejects(
    () => store.db.query(
      "INSERT INTO biometric_keys (id, username, public_key_spki, label, created_at) VALUES ('bio-2', 'user2', $1, 'Phone 2', $2)",
      [spki, T1],
    ),
    (err) => err.code === '23505',
  );
}));

test('config: defaults, file, environment and flags, checked values and private files', withDir(async (dir) => {
  assert.throws(() => dk.loadConfig({ env: {}, args: ['--config', path.join(dir, 'missing.json')] }), /not found/);
  const file = path.join(dir, 'conf', 'config.json');
  fs.mkdirSync(path.dirname(file));
  const write = (o) => fs.writeFileSync(file, JSON.stringify(o), { mode: 0o600 });
  write({ server: { publicHost: 'Gate.Example.com' }, database: { password: 'pw', name: 'gates' }, paths: { media: '../m' } });
  const c = dk.loadConfig({ file, env: {}, args: [] });
  assert.strictEqual(c.file, file);
  assert.deepStrictEqual([c.server.port, c.server.publicHost], [8080, 'gate.example.com']);
  assert.deepStrictEqual(c.paths, { media: path.join(dir, 'm'), logs: path.join(dir, 'conf', 'logs'), keyFile: path.join(dir, 'conf', 'doorking.key') });
  assert.strictEqual(c.database.user, 'doorking'); // default kept beside the file's values
  assert.deepStrictEqual(dk.connectionSettings(c.database), { host: '127.0.0.1', port: 5432, user: 'doorking', password: 'pw', database: 'gates' });
  assert.strictEqual(dk.connectionSettings(c.database, c.database.testName).database, 'doorking_test');
  assert.strictEqual(dk.maskedConfig(c).database.password, '***');
  assert.strictEqual(c.security.sessionIdleMinutes, 30);
  assert.strictEqual(c.security.sessionMaxHours, 168);
  assert.strictEqual(c.cameras.ffmpeg, '');
  write({ database: { password: 'pw' }, cameras: { ffmpeg: '../bin/ffmpeg' } });
  assert.strictEqual(dk.loadConfig({ file, env: {}, args: [] }).cameras.ffmpeg, path.join(dir, 'bin', 'ffmpeg'));
  write({ database: { password: 'pw' }, cameras: { ffmpeg: 'ffmpeg' } });
  assert.strictEqual(dk.loadConfig({ file, env: {}, args: [] }).cameras.ffmpeg, 'ffmpeg'); // left for the PATH
  // Environment over the file, flags over both.
  const o = dk.loadConfig({ file, env: { PORT: '9000', DATABASE_URL: 'postgres://u:secret@db/x' }, args: ['--port', '9100', '--media', 'pics', '--site-name', 'Lobby'] });
  assert.deepStrictEqual([o.server.port, o.paths.media, o.gateDefaults.siteName], [9100, path.join(dir, 'conf', 'pics'), 'Lobby']);
  assert.deepStrictEqual(dk.connectionSettings(o.database, 'other'), { connectionString: 'postgres://u:secret@db/other' });
  assert.strictEqual(dk.maskedConfig(o).database.url, 'postgres://u:***@db/x');
  // Mistakes are refused with the setting's name.
  write({ server: { prot: 1 } });
  assert.throws(() => dk.loadConfig({ file, env: {}, args: [] }), /unknown setting "server.prot"/);
  write({ server: { port: 70000 } });
  assert.throws(() => dk.loadConfig({ file, env: {}, args: [] }), /"server.port" must be a whole number from 1 to 65535/);
  write({ database: { password: 1234 } });
  assert.throws(() => dk.loadConfig({ file, env: {}, args: [] }), /"database.password" must be text/);
  write({ cameras: {}, extra: {} });
  assert.throws(() => dk.loadConfig({ file, env: {}, args: [] }), /unknown section "extra"/);
  fs.writeFileSync(file, '{ "server": ');
  assert.throws(() => dk.loadConfig({ file, env: {}, args: [] }), /not valid JSON/);
  write({});
  assert.strictEqual(dk.loadConfig({ file, env: { TRUST_PROXY: 'TRUE' }, args: [] }).server.trustProxy, true);
  assert.throws(() => dk.loadConfig({ file, env: { TRUST_PROXY: 'maybe' }, args: [] }), /TRUST_PROXY/);
  assert.throws(() => dk.loadConfig({ file, env: { PORT: '99999' }, args: [] }), /PORT/);
  assert.throws(() => dk.loadConfig({ file, env: { HOST: '   ' }, args: [] }), /server\.host/);
  write({ database: {} });
  assert.throws(() => dk.connectionSettings(dk.loadConfig({ file, env: {}, args: [] }).database), /No database password/);
  if (process.platform !== 'win32') {
    fs.chmodSync(file, 0o644);
    assert.throws(() => dk.loadConfig({ file, env: {}, args: [] }), /can be read by other users/);
  }
}));

test('database setup: sql/schema.sql, login from config, db-setup on existing role and database', withStore(async (store) => {
  // Every table in the schema file is created, and nothing else.
  const inFile = [...fs.readFileSync(dk.SCHEMA_FILE, 'utf8').matchAll(/^CREATE TABLE IF NOT EXISTS (\w+)/gm)].map((m) => m[1]).sort();
  const made = (await dk.all(store, 'SELECT table_name AS t FROM information_schema.tables WHERE table_schema = $1', [store.schema])).map((r) => r.t).sort();
  assert.ok(inFile.length > 20);
  assert.deepStrictEqual(made, inFile);
  await store.pool.query(fs.readFileSync(dk.SCHEMA_FILE, 'utf8')); // applying it again changes nothing
  // The app's login, from the separate fields or from database.url.
  const fields = { url: '', host: 'h', port: 5432, name: 'gates', user: 'app', ['pass' + 'word']: 'pw1', poolSize: 5, testName: 't' };
  assert.deepStrictEqual(dk.databaseLogin(fields), { user: 'app', ['pass' + 'word']: 'pw1', name: 'gates' });
  assert.deepStrictEqual(dk.databaseLogin({ ...fields, url: 'postgres://some%40one:p%3Aw@db:5432/other' }), { user: 'some@one', ['pass' + 'word']: 'p:w', name: 'other' });
  // Names are checked before connecting.
  await assert.rejects(dk.setupDatabase({}, { user: 'x"; DROP ROLE y; --', ['pass' + 'word']: 'p', databases: [] }), /Invalid name/);
  await assert.rejects(dk.setupDatabase({}, { user: 'app', ['pass' + 'word']: 'p', databases: ['Gates'] }), /Invalid name "Gates"/);
  // An existing role and database are left alone (the test login can't create either).
  const { u, d } = (await dk.all(store, 'SELECT current_user AS u, current_database() AS d'))[0];
  assert.deepStrictEqual(await dk.setupDatabase(TEST_DB, { user: u, ['pass' + 'word']: '', databases: [d] }),
    [`Login role ${u}: already exists (password left unchanged)`, `Database ${d}: already exists, owned by ${u}`]);
}));

// The CHECK constraints of a store's schema on system_family and the NOT NULL of relay_timers.release_at.
async function familyChecksAndReleaseAt(store: dk.Store) {
  const checks = await dk.all<{ tbl: string; conname: string; oid: number; series4e: boolean }>(store,
    `SELECT t.tbl, c.conname, c.oid::int AS oid, pg_get_constraintdef(c.oid) LIKE '%''series4e''%' AS series4e
     FROM unnest(ARRAY['managed_gates', 'gate_pull_archive']) AS t(tbl)
     JOIN pg_constraint c ON c.conrelid = to_regclass(t.tbl) AND c.contype = 'c' AND pg_get_constraintdef(c.oid) LIKE '%system_family%'
     ORDER BY t.tbl, c.conname`);
  const releaseAt = await dk.one<{ is_nullable: string }>(store, `SELECT is_nullable FROM information_schema.columns
    WHERE table_schema = $1 AND table_name = 'relay_timers' AND column_name = 'release_at'`, [store.schema]);
  return { checks, releaseAtNullable: releaseAt!.is_nullable === 'YES' };
}

test('schema.sql replay: a two-family system_family CHECK and a NOT NULL release_at are replaced once; another schema is not touched', withStore(async (store, dir) => {
  const other = await testStore(path.join(dir, 'other'));
  try {
    const named = [
      { tbl: 'gate_pull_archive', conname: 'gate_pull_archive_system_family_check', series4e: true },
      { tbl: 'managed_gates', conname: 'managed_gates_system_family_check', series4e: true },
    ];
    const shape = ({ checks, releaseAtNullable }: Awaited<ReturnType<typeof familyChecksAndReleaseAt>>) =>
      ({ checks: checks.map(({ tbl, conname, series4e }) => ({ tbl, conname, series4e })), releaseAtNullable });
    assert.deepStrictEqual(shape(await familyChecksAndReleaseAt(store)), { checks: named, releaseAtNullable: true });

    // Put this store's schema back to how a database made before Series 4E looks.
    await store.pool.query(`ALTER TABLE managed_gates DROP CONSTRAINT managed_gates_system_family_check;
      ALTER TABLE managed_gates ADD CONSTRAINT managed_gates_family_old CHECK (system_family IN ('series30', 'series1812'));
      ALTER TABLE gate_pull_archive DROP CONSTRAINT gate_pull_archive_system_family_check;
      ALTER TABLE gate_pull_archive ADD CHECK (system_family IN ('series30', 'series1812'));
      ALTER TABLE relay_timers ALTER COLUMN release_at SET NOT NULL;`);
    const old = await familyChecksAndReleaseAt(store);
    assert.deepStrictEqual(shape(old), { checks: [
      { tbl: 'gate_pull_archive', conname: 'gate_pull_archive_system_family_check', series4e: false },
      { tbl: 'managed_gates', conname: 'managed_gates_family_old', series4e: false },
    ], releaseAtNullable: false });

    // Opening a store in a second schema of the same database leaves both schemas' constraints as they were.
    const otherBefore = await familyChecksAndReleaseAt(other);
    await dk.closeStore(await dk.openStore({ connection: TEST_DB, keyFile: path.join(dir, 'other', 'key'), schema: other.schema }));
    assert.deepStrictEqual(await familyChecksAndReleaseAt(other), otherBefore);
    assert.deepStrictEqual(await familyChecksAndReleaseAt(store), old);

    // Replayed on the old schema: the old CHECKs go (by the names found), the named ones come, release_at is nullable.
    await store.pool.query(fs.readFileSync(dk.SCHEMA_FILE, 'utf8'));
    const upgraded = await familyChecksAndReleaseAt(store);
    assert.deepStrictEqual(shape(upgraded), { checks: named, releaseAtNullable: true });
    // The second run changes nothing.
    await store.pool.query(fs.readFileSync(dk.SCHEMA_FILE, 'utf8'));
    assert.deepStrictEqual(await familyChecksAndReleaseAt(store), upgraded);
  } finally {
    await dropStore(other);
  }
}));

test('relay hold rows: timed and untimed holds, ifAbsent, timer cancel, status reconcile; timer lists never show an untimed row', withStore(async (store) => {
  await dk.createUser(store, { username: 'ann', ['pass' + 'word']: PW, email: 'ann@example.org', createdBy: 'setup', mustChangePassword: false });
  await dk.registerGate(store, GATE_A, 'ann');
  const phone = GATE_A.phoneNumber;
  const soon = new Date(Date.now() + 60_000);
  const later = new Date(Date.now() + 120_000);
  const far = new Date(Date.now() + 365 * 86400_000);

  const timed = await dk.recordRelayHold(store, phone, 1, soon, 'ann');
  assert.deepStrictEqual([timed.relay, timed.releaseAt, timed.setBy, timed.attempts, timed.lastError], [1, soon.toISOString(), 'ann', 0, null]);
  const untimed = await dk.recordRelayHold(store, phone, 2, null, 'api:key1');
  assert.deepStrictEqual([untimed.releaseAt, untimed.setBy], [null, 'api:key1']);
  assert.deepStrictEqual((await dk.listRelayTimers(store, phone)).map((t) => t.relay), [1]);
  assert.deepStrictEqual((await dk.listRelayHolds(store, phone)).map((h) => [h.relay, h.releaseAt]), [[1, soon.toISOString()], [2, null]]);
  assert.deepStrictEqual((await dk.dueRelayTimers(store, far)).map((t) => t.relay), [1]);

  // ifAbsent leaves an existing row and its timer alone, and writes one where there is none.
  assert.deepStrictEqual(await dk.recordRelayHold(store, phone, 1, null, 'bob', { ifAbsent: true }), timed);
  assert.equal((await dk.recordRelayHold(store, phone, 3, null, 'bob', { ifAbsent: true })).setBy, 'bob');

  // A plain upsert replaces the row and resets the failure count.
  assert.equal(await dk.recordRelayTimerFailure(store, phone, 1, soon.toISOString(), 'Error: busy'), 1);
  const renewed = await dk.recordRelayHold(store, phone, 1, later, 'carol');
  assert.deepStrictEqual([renewed.releaseAt, renewed.setBy, renewed.attempts, renewed.lastError], [later.toISOString(), 'carol', 0, null]);

  // Cancelling a timer keeps the hold, untimed, with who made it and when.
  assert.equal(await dk.recordRelayTimerFailure(store, phone, 1, later.toISOString(), 'Error: busy'), 1);
  assert.equal(await dk.cancelRelayTimers(store, phone, 1), 1);
  const cancelled = (await dk.listRelayHolds(store, phone)).find((h) => h.relay === 1)!;
  assert.deepStrictEqual([cancelled.releaseAt, cancelled.setBy, cancelled.createdAt, cancelled.attempts, cancelled.lastError],
    [null, 'carol', renewed.createdAt, 0, null]);
  assert.equal(await dk.cancelRelayTimers(store, phone, 1), 0, 'an untimed row has no timer to cancel');
  assert.deepStrictEqual(await dk.listRelayTimers(store, phone), []);
  assert.deepStrictEqual(await dk.dueRelayTimers(store, far), []);
  await dk.recordRelayHold(store, phone, 4, soon, 'ann');
  await dk.recordRelayHold(store, phone, 5, soon, 'ann');
  assert.equal(await dk.cancelRelayTimers(store, phone), 2);
  assert.deepStrictEqual((await dk.listRelayHolds(store, phone)).map((h) => [h.relay, h.releaseAt]),
    [[1, null], [2, null], [3, null], [4, null], [5, null]]);

  // A status read: off drops an untimed row but never a timed one; on records a hold where there is no row.
  await dk.recordRelayHold(store, phone, 5, soon, 'ann');
  const status = '0012' + '1'.repeat(15);
  const result = await dk.reconcileRelayHolds(store, phone, [...status].map((code, relay) => ({ relay, code })), { relay: 6, setBy: 'dave' });
  assert.deepStrictEqual(result.removed, [1]);
  assert.deepStrictEqual(result.recorded, [6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18]);
  const holds = await dk.listRelayHolds(store, phone);
  assert.deepStrictEqual(holds.map((h) => h.relay), [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18]);
  assert.equal(holds.find((h) => h.relay === 3)!.setBy, 'bob', 'code 2 (unknown) changes nothing');
  assert.equal(holds.find((h) => h.relay === 4)!.setBy, 'ann', 'an existing row is not touched');
  assert.equal(holds.find((h) => h.relay === 5)!.releaseAt, soon.toISOString());
  assert.equal(holds.find((h) => h.relay === 6)!.setBy, 'dave');
  assert.deepStrictEqual([holds.find((h) => h.relay === 7)!.setBy, holds.find((h) => h.relay === 7)!.releaseAt], [dk.RELAY_HOLD_SEEN_ON_BOARD, null]);
  const offAll = await dk.reconcileRelayHolds(store, phone, Array.from({ length: 19 }, (_, relay) => ({ relay, code: '0' })));
  assert.deepStrictEqual(offAll, { recorded: [], removed: [2, 3, 4, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18] });
  assert.deepStrictEqual((await dk.listRelayHolds(store, phone)).map((h) => h.relay), [5]);

  assert.equal(await dk.clearRelayHold(store, phone, 5), true);
  assert.equal(await dk.clearRelayHold(store, phone, 5), false);
}));

test('schedules: validation, due times and missed runs', withStore(async (store) => {
  assert.throws(() => dk.normalizeSchedule({ days: [], time: '02:00', actions: ['send'] }), /day/);
  assert.throws(() => dk.normalizeSchedule([]), /day/);
  assert.throws(() => dk.normalizeSchedule({ days: [1], time: '24:00', actions: ['send'] }), /Time/);
  assert.throws(() => dk.normalizeSchedule({ days: [1], time: '2:00', actions: ['x'] }), /transfer/);
  assert.deepStrictEqual(dk.normalizeSchedule({ days: [3, 1, 1, 9], time: '2:05', actions: ['snapshots', 'transactions', 'send'] }),
    { days: [1, 3], time: '02:05', actions: ['send', 'transactions', 'snapshots'], enabled: true });
  // Wednesday 2026-10-14 10:00 local time.
  const now = new Date(2026, 9, 14, 10, 0);
  const s = { days: [1, 3], time: '09:30', enabled: true };
  assert.deepStrictEqual(dk.lastDue(s, now), new Date(2026, 9, 14, 9, 30));
  assert.deepStrictEqual(dk.nextDue(s, now), new Date(2026, 9, 19, 9, 30));
  assert.deepStrictEqual(dk.lastDue({ ...s, time: '11:00' }, now), new Date(2026, 9, 12, 11, 0));
  assert.strictEqual(dk.scheduleIsDue({ ...s, lastDue: new Date(2026, 9, 14, 9, 0).toISOString() }, now), true);
  assert.strictEqual(dk.scheduleIsDue({ ...s, lastDue: new Date(2026, 9, 14, 9, 30).toISOString() }, now), false);
  // Missed for over a week: still due once.
  assert.strictEqual(dk.scheduleIsDue({ ...s, lastDue: new Date(2026, 8, 1).toISOString() }, now), true);
  assert.strictEqual(dk.scheduleIsDue({ ...s, enabled: false }, now), false);

  await dk.createUser(store, { username: 'user1', password: 'user1-password-123', createdBy: 't' });
  await dk.registerGate(store, GATE_A, 'user1');
  const saved = await dk.saveSchedule(store, '555-0100', 'u1', { days: [1], time: '09:30', actions: ['transactions'] });
  assert.strictEqual(saved.phoneNumber, '5550100');
  assert.strictEqual(dk.scheduleIsDue(saved), false); // a new entry waits for its next time
  await assert.rejects(() => dk.saveSchedule(store, '5550100', 'u1', { days: [1], time: 'x', actions: ['send'] }), /Time/);
  const edited = await dk.saveSchedule(store, '5550100', 'u2', { days: [2], time: '08:00', actions: ['residents'], enabled: false }, saved.id);
  assert.strictEqual(edited.user, 'u2');
  assert.strictEqual(edited.nextRun, null);
  await dk.updateScheduleRun(store, saved.id, { lastResult: 'failed', lastError: 'boom' });
  assert.strictEqual((await dk.getSchedule(store, '5550100', saved.id)).lastError, 'boom');
  assert.strictEqual((await dk.listSchedules(store, '5550199')).length, 0);
  assert.strictEqual((await dk.listSchedules(store)).length, 1);
  await assert.rejects(() => dk.deleteSchedule(store, '5550199', saved.id), /not found/);
  await dk.deleteSchedule(store, '5550100', saved.id);
  assert.strictEqual((await dk.listSchedules(store)).length, 0);
}));

const CAM = { serial: 'TESTSERIAL0001', username: 'viewer', password: 'pw', channels: [{ channel: 1, name: 'Front gate' }, { channel: 2 }] };

test('cameras: settings validation, encrypted password, blank password keeps the saved one', withStore(async (store) => {
  assert.throws(() => dk.normalizeCameraSettings({ ...CAM, serial: 'x' }), /serial/);
  assert.throws(() => dk.normalizeCameraSettings([]), /serial/);
  assert.throws(() => dk.normalizeCameraSettings({ ...CAM, channels: [] }), /channels/);
  assert.throws(() => dk.normalizeCameraSettings({ ...CAM, channels: [{ channel: 1 }, { channel: '1' }] }), /twice/);
  assert.throws(() => dk.normalizeCameraSettings({ ...CAM, frames: 9 }), /Frames/);
  assert.throws(() => dk.normalizeCameraSettings({ ...CAM, framesAfter: -1 }), /after the minute/);
  assert.strictEqual(dk.normalizeCameraSettings({ ...CAM, framesAfter: '0' }).framesAfter, 0);
  assert.throws(() => dk.normalizeCameraSettings({ ...CAM, mode: 'film' }), /Save must be/);
  assert.strictEqual(dk.normalizeCameraSettings({ ...CAM, mode: 'video' }).mode, 'video');
  assert.throws(() => dk.normalizeCameraSettings({ ...CAM, clipTries: 0 }), /Video tries/);
  assert.throws(() => dk.normalizeCameraSettings({ ...CAM, clipTries: 6 }), /Video tries/);
  assert.strictEqual(dk.normalizeCameraSettings({ ...CAM, clipTries: '4' }).clipTries, 4);
  assert.deepStrictEqual(dk.normalizeCameraSettings({ ...CAM, channels: [...CAM.channels, { channel: '' }] }), {
    enabled: true, serial: CAM.serial, username: 'viewer', channels: [{ channel: 1, name: 'Front gate' }, { channel: 2, name: '' }],
    clockOffset: 0, mode: 'snapshots', frames: 3, framesAfter: 0, clipTries: 2, events: 'access', backfillHours: 24, keepDays: 0,
  });
  assert.strictEqual(dk.normalizeCameraSettings({ ...CAM, keepDays: '30' }).keepDays, 30);
  assert.throws(() => dk.normalizeCameraSettings({ ...CAM, keepDays: 7 }), /Keep pictures/);
  await dk.createUser(store, { username: 'user1', password: 'user1-password-123', createdBy: 't' });
  await dk.registerGate(store, GATE_A, 'user1');
  await assert.rejects(() => dk.saveCameraSettings(store, '5550100', 'u1', { ...CAM, password: '' }), /password is required/);
  const saved = await dk.saveCameraSettings(store, '555-0100', 'u1', CAM);
  assert.strictEqual(saved.password, undefined);
  assert.strictEqual(saved.savedBy, 'u1');
  const raw = (await store.db.query('SELECT password FROM cameras WHERE phone = $1', ['5550100'])).rows[0].password;
  assert.ok(raw.startsWith('v1:') && dk.decrypt(store, raw) === 'pw'); // stored encrypted
  await dk.saveCameraSettings(store, '5550100', 'u2', { ...CAM, password: '', clockOffset: -5 });
  const again = await dk.recorderSettings(store, '5550100');
  assert.strictEqual(again.password, 'pw');
  assert.strictEqual(again.clockOffset, -5);
  assert.strictEqual(await dk.deleteCameraSettings(store, '5550100'), true);
  assert.strictEqual(await dk.getCameraSettings(store, '5550100'), null);
}));

test('cameras: snapshot times, pending minutes, masking and file names', withStore(async (store) => {
  await dk.createUser(store, { username: 'user1', password: PW, createdBy: 't' });
  await dk.registerGate(store, GATE_A, 'user1');
  const ts = new Date(2026, 9, 19, 9, 56, 0).getTime();
  assert.strictEqual(dk.minuteKey(ts), '20261019-0956');
  assert.strictEqual(dk.playbackTime(new Date(2026, 9, 19, 9, 56, 51)), '2026_10_19_09_56_51');
  assert.deepStrictEqual(dk.frameOffsets(3), [0, 20, 40]);
  const cfg = dk.normalizeCameraSettings(CAM);
  const now = ts + 3600000;
  const rows = [
    { ts, access: 'Admit' }, { ts, access: 'Deny' }, { ts: ts - 60000, access: '' },
    { ts: ts - 120000, access: 'Deny' }, { ts: now - 30000, access: 'Admit' }, { ts: ts - 2 * 86400000, access: 'Admit' },
  ];
  assert.deepStrictEqual(dk.pendingMinutes(cfg, rows, {}, now).map((p) => p.minute), ['20261019-0956', '20261019-0954']);
  assert.strictEqual(dk.pendingMinutes({ ...cfg, events: 'all' }, rows, {}, now).length, 3);
  // RS232 transfers and hold-open events never get footage, even with events 'all'; a minute shared with a visit does.
  const system = [{ ts: ts - 180000, eventType: 'RS232', access: '' }, { ts: ts - 240000, eventType: 'Hold Begin', access: 'Hold' },
    { ts: ts - 300000, eventType: 'Hold End', access: 'Rels' }, { ts: ts - 300000, eventType: 'Directory', access: 'Admit' }];
  assert.deepStrictEqual(dk.pendingMinutes({ ...cfg, events: 'all' }, system, {}, now).map((p) => p.minute), ['20261019-0951']);
  assert.deepStrictEqual(['20261019-0953', '20261019-0952', '20261019-0951', '20261019-0900'].map((m) => dk.noFootageMinute(system, m)),
    [true, true, false, false]);
  assert.deepStrictEqual([...dk.noFootageMinutes(system)].sort(), ['20261019-0952', '20261019-0953']); // all at once, for the clean-up
  // Also modem transfers, anti-pass back maintenance and System relay commands, but not a momentary open (System Admit).
  assert.deepStrictEqual([['Modem-to-Modem', ''], ['Modem', ''], ['APB Re-Sync', ''], ['APB Counter', ''], ['System', 'Hold'],
    ['System', 'H/U'], ['System', '1 Hour'], ['System', 'Admit'], ['Open Request', 'Admit'], ['Cards', 'Deny']]
    .map(([eventType, access]) => dk.footageApplies({ eventType, access })), [false, false, false, false, false, false, false, true, true, true]);
  // With frames after the minute, a minute waits one more minute.
  assert.strictEqual(dk.pendingMinutes(cfg, [{ ts: now - 120000, access: 'Admit' }], {}, now).length, 1);
  assert.strictEqual(dk.pendingMinutes({ ...cfg, framesAfter: 1 }, [{ ts: now - 120000, access: 'Admit' }], {}, now).length, 0);
  assert.strictEqual(dk.pendingMinutes({ ...cfg, mode: 'video' }, [{ ts: now - 120000, access: 'Admit' }], {}, now).length, 0);
  await dk.recordSnapshot(store, '5550100', '20261019-0954', { status: 'failed', files: [], error: 'x' });
  await dk.recordSnapshot(store, '5550100', '20261019-0956', { status: 'done', files: ['ch1-00.jpg'] });
  let done = await dk.listSnapshots(store, '5550100');
  assert.deepStrictEqual(dk.pendingMinutes(cfg, rows, done, now).map((p) => p.minute), ['20261019-0954']);
  await dk.recordSnapshot(store, '5550100', '20261019-0954', { status: 'failed', files: [], error: 'x' });
  await dk.recordSnapshot(store, '5550100', '20261019-0954', { status: 'failed', files: [], error: 'x' });
  done = await dk.listSnapshots(store, '5550100');
  assert.strictEqual(done['20261019-0954'].attempts, 3);
  assert.strictEqual(dk.pendingMinutes(cfg, rows, done, now).length, 0); // given up after 3 tries
  // Video mode: a minute with only pictures is fetched again until each channel has its video.
  const vcfg = { ...cfg, mode: 'video' };
  assert.deepStrictEqual(dk.pendingMinutes(vcfg, rows, done, now).map((p) => p.minute), ['20261019-0956', '20261019-0954']);
  await dk.recordSnapshot(store, '5550100', '20261019-0956', { status: 'done', files: ['ch1-00.jpg', 'ch1.mp4'], video: true });
  done = await dk.listSnapshots(store, '5550100');
  assert.strictEqual(done['20261019-0956'].videoAttempts, 1);
  assert.deepStrictEqual(dk.pendingMinutes(vcfg, rows, done, now).map((p) => p.minute), ['20261019-0954']);
  for (let i = 0; i < 3; i++) await dk.recordSnapshot(store, '5550100', '20261019-0954', { status: 'failed', files: [], error: 'x', video: true });
  done = await dk.listSnapshots(store, '5550100');
  assert.strictEqual(dk.pendingMinutes(vcfg, rows, done, now).length, 0); // given up after 3 video tries
  await dk.recordSnapshot(store, '5550100', '20261019-0954', { status: 'done', files: [], error: 'No recording at this time', video: true });
  done = await dk.listSnapshots(store, '5550100');
  assert.strictEqual(dk.pendingMinutes(vcfg, rows, done, now).length, 0); // no recording: not fetched again

  assert.strictEqual(dk.maskSecrets('rtsp://viewer:p%40ss@127.0.0.1:1/x p@ss', ['p@ss']), 'rtsp://***@127.0.0.1:1/x ***');
  assert.match(dk.ffmpegExe('bin', 'arm64', 'win32'), /ffmpeg\.exe$/);
  assert.match(dk.ffmpegExe('bin', 'arm64', 'linux'), /ffmpeg-linux-arm64$/);
  assert.match(dk.ffmpegExe('bin', 'x64', 'linux'), /ffmpeg-linux-x64$/);
  assert.strictEqual(dk.ffmpegCommand(path.join(os.tmpdir(), 'no-such-dir')), 'ffmpeg');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-snap-'));
  fs.mkdirSync(path.join(dir, 'snapshots', '20261019-0956'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'snapshots', '20261019-0956', 'ch1-00.jpg'), 'x');
  assert.ok(dk.snapshotFile(dir, '20261019-0956', 'ch1-00.jpg'));
  fs.writeFileSync(path.join(dir, 'snapshots', '20261019-0956', 'ch1-a30.jpg'), 'x');
  assert.ok(dk.snapshotFile(dir, '20261019-0956', 'ch1-a30.jpg'));
  assert.strictEqual(dk.snapshotFile(dir, '..', 'ch1-00.jpg'), null);
  assert.strictEqual(dk.snapshotFile(dir, '20261019-0956', '..\\key'), null);
  fs.writeFileSync(path.join(dir, 'snapshots', '20261019-0956', 'ch2.mp4'), 'x');
  fs.writeFileSync(path.join(dir, 'snapshots', '20261019-0956', 'ch2.jpg'), 'x');
  assert.ok(dk.snapshotFile(dir, '20261019-0956', 'ch2.mp4'));
  assert.strictEqual(dk.snapshotFile(dir, '20261019-0956', 'ch2.mov'), null);
  assert.deepStrictEqual(dk.frameOfFile('ch2.mp4'), { channel: 2, off: 0, video: true });
  assert.deepStrictEqual(await dk.deleteSnapshots(store, '5550100', dir), { minutes: 2, files: 3 }); // a video's picture is not counted
  assert.strictEqual(fs.existsSync(path.join(dir, 'snapshots')), false);
  assert.deepStrictEqual(await dk.listSnapshots(store, '5550100'), {});
  assert.deepStrictEqual(await dk.deleteSnapshots(store, '5550100', dir), { minutes: 0, files: 0 });
}));

test('cameras: tidySnapshots deletes old minutes and leftover pieces, and marks entries whose files are gone', withStore(async (store) => {
  await dk.createUser(store, { username: 'user1', password: PW, createdBy: 't' });
  await dk.registerGate(store, GATE_A, 'user1');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-tidy-'));
  const now = new Date(2026, 10, 13, 12, 0).getTime();
  const put = (minute, files) => {
    fs.mkdirSync(path.join(dir, 'snapshots', minute), { recursive: true });
    for (const [f, bytes] of Object.entries(files)) fs.writeFileSync(path.join(dir, 'snapshots', minute, f), Buffer.alloc(bytes));
  };
  put('20261001-0900', { 'ch1.mp4': 100, 'ch1.jpg': 10 }); // 43 days old
  put('20261110-0900', { 'ch1.mp4': 100, 'ch1.jpg': 10, 'ch1.rec0.mp4': 50, 'ch1.best.mp4': 20, 'ch1.best.jpg': 5 });
  put('20261111-0900', { 'ch1.rec2.mp4': 7, 'ch1.mp4.parts.txt': 3 }); // only leftovers: the folder goes too
  put('live', { 'ch1.jpg': 10, 'ch1.new.mp4': 3 });
  await dk.recordSnapshot(store, '5550100', '20261001-0900', { status: 'done', files: ['ch1.mp4'], video: true });
  await dk.recordSnapshot(store, '5550100', '20261110-0900', { status: 'done', files: ['ch1.mp4'], video: true });
  await dk.recordSnapshot(store, '5550100', '20261015-0900', { status: 'done', files: ['ch1-00.jpg'] }); // its folder is gone
  await dk.recordSnapshot(store, '5550100', '20261112-0900', { status: 'partial', files: ['ch1-00.jpg', 'ch1-20.jpg'],
    error: 'x', shifts: { 'ch1-00.jpg': 2, 'ch1-20.jpg': -2 } });
  put('20261112-0900', { 'ch1-00.jpg': 10 }); // ch1-20.jpg is gone
  await dk.recordSnapshot(store, '5550100', '20261013-0900', { status: 'failed', files: [], error: 'x' });

  // Forever: only leftovers and missing files.
  assert.deepStrictEqual(await dk.tidySnapshots(store, '5550100', dir, 0, now),
    { minutes: 0, files: 0, bytes: 0, leftovers: 6, leftoverBytes: 88, missing: 1 });
  assert.deepStrictEqual(fs.readdirSync(path.join(dir, 'snapshots')).sort(), ['20261001-0900', '20261110-0900', '20261112-0900', 'live']);
  assert.deepStrictEqual(fs.readdirSync(path.join(dir, 'snapshots', '20261110-0900')).sort(), ['ch1.jpg', 'ch1.mp4']);
  let log = await dk.listSnapshots(store, '5550100');
  assert.deepStrictEqual([log['20261015-0900'].status, log['20261015-0900'].files, log['20261015-0900'].error],
    ['removed', [], 'The files are no longer on disk']);
  assert.deepStrictEqual([log['20261112-0900'].status, log['20261112-0900'].files, log['20261112-0900'].shifts],
    ['partial', ['ch1-00.jpg'], { 'ch1-00.jpg': 2 }]);
  assert.strictEqual(log['20261013-0900'].status, 'failed'); // had no files: left as it was

  // 30 days: the October minutes go; the log keeps them as removed, so they are not fetched again.
  assert.deepStrictEqual(await dk.tidySnapshots(store, '5550100', dir, 30, now),
    { minutes: 1, files: 1, bytes: 110, leftovers: 0, leftoverBytes: 0, missing: 0 });
  assert.ok(!fs.existsSync(path.join(dir, 'snapshots', '20261001-0900')) && fs.existsSync(path.join(dir, 'snapshots', 'live', 'ch1.jpg')));
  log = await dk.listSnapshots(store, '5550100');
  assert.deepStrictEqual([log['20261001-0900'].status, log['20261001-0900'].error], ['removed', 'Deleted after 30 days']);
  assert.strictEqual(log['20261110-0900'].status, 'done');
  const cfg = { ...dk.normalizeCameraSettings({ ...CAM, mode: 'video', backfillHours: 720 }), keepDays: 30 };
  const rows = [new Date(2026, 9, 1, 9, 0, 30), new Date(2026, 9, 15, 9, 0, 30), new Date(2026, 9, 10, 9, 0, 30), new Date(2026, 10, 12, 10, 0, 30)]
    .map((d) => ({ ts: d.getTime(), access: 'Admit' }));
  // Removed minutes are skipped, and so is anything older than keepDays (here 2026-10-10, never fetched).
  assert.deepStrictEqual(dk.pendingMinutes(cfg, rows, log, now).map((p) => p.minute), ['20261112-1000']);
  assert.deepStrictEqual(await dk.tidySnapshots(store, '5550100', dir, 30, now),
    { minutes: 0, files: 0, bytes: 0, leftovers: 0, leftoverBytes: 0, missing: 0 });
}));

test('cameras: runSnapshots grabs each channel and frame with the clock offset', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-snap-'));
  const store = await testStore(path.join(dir, 'store'));
  t.after(() => dropStore(store));
  let asked = [];
  let ch2Error = 'No recording at this time';
  const runner = {
    grabFrame: async (cfg, query, out) => {
      asked.push(query);
      if (query.includes('channel=2')) throw new Error(ch2Error);
      fs.writeFileSync(out, 'jpg');
    },
  };
  const ts = new Date(2026, 9, 19, 9, 56, 0).getTime();
  const rows = [{ ts, access: 'Admit' }, { ts: ts + 60000, access: 'Admit' }];
  assert.strictEqual(await dk.runSnapshots(store, runner, '5550100', dir, rows), null); // no settings
  await dk.createUser(store, { username: 'user1', password: 'user1-password-123', createdBy: 't' });
  await dk.registerGate(store, GATE_A, 'user1');
  await dk.saveCameraSettings(store, '5550100', 'u1', { ...CAM, frames: 2, clockOffset: 5 });
  const progress = [];
  const out = await dk.runSnapshots(store, runner, '5550100', dir, rows.slice(0, 1),
    { now: ts + 600000, onProgress: (p) => progress.push(p) });
  assert.deepStrictEqual(out, { minutes: 1, done: 1, partial: 0, failed: 0, stopped: false });
  assert.deepStrictEqual(progress[0], { minutes: 1, minutesDone: 0, frames: 4, framesDone: 0, current: null, byMinute: { '20261019-0956': { frames: 4, done: 0 } } });
  assert.deepStrictEqual(progress[3], { minutes: 1, minutesDone: 0, frames: 4, framesDone: 2, current: '20261019-0956', byMinute: { '20261019-0956': { frames: 4, done: 2 } } });
  assert.deepStrictEqual(progress.at(-1), { minutes: 1, minutesDone: 1, frames: 4, framesDone: 4, current: null, byMinute: {} });
  assert.deepStrictEqual(asked.sort(), [
    '/cam/playback?channel=1&starttime=2026_10_19_09_56_05', '/cam/playback?channel=1&starttime=2026_10_19_09_56_35',
    '/cam/playback?channel=2&starttime=2026_10_19_09_56_03', '/cam/playback?channel=2&starttime=2026_10_19_09_56_05',
    '/cam/playback?channel=2&starttime=2026_10_19_09_56_07', '/cam/playback?channel=2&starttime=2026_10_19_09_56_33',
    '/cam/playback?channel=2&starttime=2026_10_19_09_56_35', '/cam/playback?channel=2&starttime=2026_10_19_09_56_37',
  ]); // no recording: the seconds around it are tried too
  let s = (await dk.listSnapshots(store, '5550100'))['20261019-0956'];
  assert.deepStrictEqual([s.status, s.files.sort(), s.error], ['done', ['ch1-00.jpg', 'ch1-30.jpg'], 'No recording at this time']);

  // Other errors leave the minute partial; the next run grabs only the missing frames.
  ch2Error = 'Picture damaged in transfer';
  asked = [];
  const logged = [];
  assert.deepStrictEqual(await dk.runSnapshots(store, runner, '5550100', dir, rows, { now: ts + 600000, log: (m) => logged.push(m) }),
    { minutes: 1, done: 0, partial: 1, failed: 0, stopped: false });
  assert.deepStrictEqual(logged, [
    'Gate 5550100: 20261019-0957/ch2-00.jpg failed (/cam/playback?channel=2&starttime=2026_10_19_09_57_05): Picture damaged in transfer',
    'Gate 5550100: 20261019-0957/ch2-30.jpg failed (/cam/playback?channel=2&starttime=2026_10_19_09_57_35): Picture damaged in transfer',
    'Gate 5550100: 20261019-0957 partial: 2 frames saved (Picture damaged in transfer)',
  ]);
  assert.strictEqual((await dk.listSnapshots(store, '5550100'))['20261019-0957'].status, 'partial');
  ch2Error = 'No recording at this time';
  asked = [];
  progress.length = 0;
  assert.deepStrictEqual(await dk.runSnapshots(store, runner, '5550100', dir, rows,
    { now: ts + 600000, onProgress: (p) => progress.push(p) }), { minutes: 1, done: 1, partial: 0, failed: 0, stopped: false });
  assert.strictEqual(progress[0].frames, 2); // only the missing frames
  assert.deepStrictEqual(asked.sort(), [
    '/cam/playback?channel=2&starttime=2026_10_19_09_57_03', '/cam/playback?channel=2&starttime=2026_10_19_09_57_05',
    '/cam/playback?channel=2&starttime=2026_10_19_09_57_07', '/cam/playback?channel=2&starttime=2026_10_19_09_57_33',
    '/cam/playback?channel=2&starttime=2026_10_19_09_57_35', '/cam/playback?channel=2&starttime=2026_10_19_09_57_37',
  ]);
  s = (await dk.listSnapshots(store, '5550100'))['20261019-0957'];
  assert.deepStrictEqual([s.status, s.files.sort(), s.attempts, s.shifts], ['done', ['ch1-00.jpg', 'ch1-30.jpg'], 2, {}]);

  // No recording at the planned second: -2 s, then +2 s, is saved instead and kept in shifts.
  const holes = ['2026_10_19_09_55_05', '2026_10_19_09_55_35', '2026_10_19_09_55_33'];
  asked = [];
  const holeRunner = { grabFrame: async (cfg, query, out) => {
    asked.push(query);
    if (query.includes('channel=2') || holes.some((h) => query.endsWith(h))) throw new Error('No recording at this time');
    fs.writeFileSync(out, 'jpg');
  } };
  assert.deepStrictEqual(await dk.runSnapshots(store, holeRunner, '5550100', dir, [{ ts: ts - 60000, access: 'Admit' }], { now: ts + 600000 }),
    { minutes: 1, done: 1, partial: 0, failed: 0, stopped: false });
  s = (await dk.listSnapshots(store, '5550100'))['20261019-0955'];
  assert.deepStrictEqual([s.files.sort(), s.shifts], [['ch1-00.jpg', 'ch1-30.jpg'], { 'ch1-00.jpg': -2, 'ch1-30.jpg': 2 }]);
  assert.ok(asked.includes('/cam/playback?channel=1&starttime=2026_10_19_09_55_37'));
  holes.length = 0;
  s = await dk.refreshSnapshot(store, holeRunner, { phone: '5550100', dir, minute: '20261019-0955', file: 'ch1-00.jpg' });
  assert.deepStrictEqual(s.shifts, { 'ch1-30.jpg': 2 }); // taken at the planned time this time

  // Stopping: the minute in progress is not recorded and no more frames are asked for.
  const ac = new AbortController();
  asked = [];
  const stopRunner = { grabFrame: async (cfg, query, out) => { asked.push(query); fs.writeFileSync(out, 'jpg'); ac.abort(); } };
  const more = [...rows, { ts: ts + 120000, access: 'Admit' }, { ts: ts + 180000, access: 'Admit' }];
  assert.deepStrictEqual(await dk.runSnapshots(store, stopRunner, '5550100', dir, more, { now: ts + 600000, signal: ac.signal }),
    { minutes: 2, done: 0, partial: 0, failed: 0, stopped: true });
  assert.strictEqual(asked.length, 1);
  assert.strictEqual((await dk.listSnapshots(store, '5550100'))['20261019-0959'], undefined);
  assert.strictEqual((await dk.listSnapshots(store, '5550100'))['20261019-0958'], undefined);

  // Frames after the minute: the following minute's times, named ch<N>-a<SS>.jpg.
  await dk.saveCameraSettings(store, '5550100', 'u1', { ...CAM, channels: [{ channel: 1 }], frames: 1, framesAfter: 2, clockOffset: 5 });
  asked = [];
  const later = ts + 300000;
  assert.deepStrictEqual(await dk.runSnapshots(store, runner, '5550100', dir, [{ ts: later, access: 'Admit' }], { now: ts + 600000 }),
    { minutes: 1, done: 1, partial: 0, failed: 0, stopped: false });
  assert.deepStrictEqual(asked.sort(), [
    '/cam/playback?channel=1&starttime=2026_10_19_10_01_05', '/cam/playback?channel=1&starttime=2026_10_19_10_02_05',
    '/cam/playback?channel=1&starttime=2026_10_19_10_02_35',
  ]);
  assert.deepStrictEqual((await dk.listSnapshots(store, '5550100'))['20261019-1001'].files.sort(), ['ch1-00.jpg', 'ch1-a00.jpg', 'ch1-a30.jpg']);

  // Recorder unreachable: the minute's other frames are not tried and the run ends with the reason.
  asked = [];
  const downRunner = { grabFrame: async (cfg, query) => {
    asked.push(query);
    throw Object.assign(new Error('Could not reach the recorder after 3 tries'), { code: 'NO_CONNECTION' });
  } };
  const down = [{ ts: ts + 360000, access: 'Admit' }, { ts: ts + 420000, access: 'Admit' }];
  assert.deepStrictEqual(await dk.runSnapshots(store, downRunner, '5550100', dir, down, { now: ts + 600000 }),
    { minutes: 2, done: 0, partial: 0, failed: 1, stopped: false, error: 'Could not reach the recorder after 3 tries' });
  assert.strictEqual(asked.length, 1);
  assert.strictEqual((await dk.listSnapshots(store, '5550100'))['20261019-1003'].status, 'failed'); // newest first
  assert.strictEqual((await dk.listSnapshots(store, '5550100'))['20261019-1002'], undefined);

  // Refreshing one picture: kept out of the log when it fails; once every frame is saved the minute is done.
  const refreshLog = [];
  const opts = { log: (m) => refreshLog.push(m) };
  await assert.rejects(dk.refreshSnapshot(store, downRunner, { phone: '5550100', dir, minute: '20261019-1003', file: 'ch1-00.jpg' }, opts),
    (e) => e.status === 502 && /Could not reach/.test(e.message));
  assert.match(refreshLog[0], /^Gate 5550100: 20261019-1003\/ch1-00\.jpg refresh failed \(\/cam\/playback\?channel=1&starttime=2026_10_19_10_03_05\)/);
  assert.strictEqual((await dk.listSnapshots(store, '5550100'))['20261019-1003'].status, 'failed');
  await assert.rejects(dk.refreshSnapshot(store, runner, { phone: '5550100', dir, minute: '20261019-1003', file: '..\\key' }, opts), (e) => e.status === 400);
  await assert.rejects(dk.refreshSnapshot(store, runner, { phone: '5550100', dir, minute: '20261019-1003', file: 'ch9-00.jpg' }, opts), (e) => e.status === 404, 'a camera not set up');
  await assert.rejects(dk.refreshSnapshot(store, runner, { phone: '5550100', dir, minute: '20261019-1104', file: 'ch1-00.jpg' }, opts), (e) => e.status === 404, 'a minute not in the log');
  asked = [];
  s = await dk.refreshSnapshot(store, runner, { phone: '5550100', dir, minute: '20261019-1003', file: 'ch1-00.jpg' }, opts);
  assert.deepStrictEqual([s.status, s.files, s.attempts], ['partial', ['ch1-00.jpg'], 1]);
  await dk.refreshSnapshot(store, runner, { phone: '5550100', dir, minute: '20261019-1003', file: 'ch1-a00.jpg' }, opts);
  s = await dk.refreshSnapshot(store, runner, { phone: '5550100', dir, minute: '20261019-1003', file: 'ch1-a30.jpg' }, opts);
  assert.deepStrictEqual([s.status, s.files.sort(), s.error, s.attempts], ['done', ['ch1-00.jpg', 'ch1-a00.jpg', 'ch1-a30.jpg'], null, 1]);
  assert.deepStrictEqual(asked, ['/cam/playback?channel=1&starttime=2026_10_19_10_03_05',
    '/cam/playback?channel=1&starttime=2026_10_19_10_04_05', '/cam/playback?channel=1&starttime=2026_10_19_10_04_35']);
  assert.deepStrictEqual(fs.readdirSync(path.join(dir, 'snapshots', '20261019-1003')).sort(), ['ch1-00.jpg', 'ch1-a00.jpg', 'ch1-a30.jpg']);

  // One transaction's minute only: any minute, even without a matching row; too recent ends with an error.
  asked = [];
  assert.deepStrictEqual(await dk.runSnapshots(store, runner, '5550100', dir, [], { now: ts + 600000, minute: '20261019-0930' }),
    { minutes: 1, done: 1, partial: 0, failed: 0, stopped: false });
  assert.deepStrictEqual(asked, ['/cam/playback?channel=1&starttime=2026_10_19_09_30_05',
    '/cam/playback?channel=1&starttime=2026_10_19_09_31_05', '/cam/playback?channel=1&starttime=2026_10_19_09_31_35']);
  assert.match((await dk.runSnapshots(store, runner, '5550100', dir, [], { now: ts + 600000, minute: '20261019-1005' })).error, /not be recorded yet/);
  await assert.rejects(dk.runSnapshots(store, runner, '5550100', dir, [], { minute: 'x' }), (e) => e.status === 400);
  await assert.rejects(dk.runSnapshots(store, runner, '5550100', dir, [{ ts: new Date(2026, 9, 19, 9, 31).getTime(), eventType: 'RS232' }],
    { now: ts + 600000, minute: '20261019-0931' }), (e) => e.status === 400 && /data transfers/.test(e.message));
  // Saved footage of a minute whose transactions all never get footage is deleted and marked removed.
  assert.ok(fs.readdirSync(path.join(dir, 'snapshots', '20261019-0930')).length);
  const at930 = new Date(2026, 9, 19, 9, 30).getTime();
  const kept = await dk.removeNoFootageSnapshots(store, '5550100', dir, [{ ts: at930, eventType: 'RS232' }, { ts: at930, eventType: 'Directory', access: 'Admit' }]);
  assert.strictEqual(kept.minutes, 0); // a visit in the same minute keeps it
  const gone = await dk.removeNoFootageSnapshots(store, '5550100', dir, [{ ts: at930, eventType: 'RS232' }, { ts: at930, eventType: 'Hold End', access: 'Rels' }]);
  assert.deepStrictEqual([gone.minutes, gone.files > 0], [1, true]);
  assert.strictEqual(fs.existsSync(path.join(dir, 'snapshots', '20261019-0930')), false);
  const removed = (await dk.listSnapshots(store, '5550100'))['20261019-0930'];
  assert.deepStrictEqual([removed.status, removed.files], ['removed', []]);

  // Video mode: one 2-minute video per channel, recorded raw then finished into .mp4 + first-frame picture.
  await dk.saveCameraSettings(store, '5550100', 'u1', { ...CAM, mode: 'video', clockOffset: 5 });
  const calls = [];
  let partSecs = [];
  let finishSecs = 120;
  const videoRunner = {
    grabFrame: async (cfg, query, out, o) => { calls.push([query, path.basename(out), o.video]); fs.writeFileSync(out, 'raw'); },
    clipSeconds: async () => (partSecs.length ? partSecs.shift() : 120),
    finishClip: async (parts, out, poster) => {
      calls.push(['finish', parts.map((p) => path.basename(p)), path.basename(out), path.basename(poster)]);
      fs.writeFileSync(out, 'mp4'); fs.writeFileSync(poster, 'jpg'); return finishSecs;
    },
  };
  assert.deepStrictEqual(await dk.runSnapshots(store, videoRunner, '5550100', dir, [], { now: ts + 600000, minute: '20261019-0940' }),
    { minutes: 1, done: 1, partial: 0, failed: 0, stopped: false });
  assert.deepStrictEqual(calls, [
    ['/cam/playback?channel=1&starttime=2026_10_19_09_40_05&endtime=2026_10_19_09_42_05', 'ch1.new.rec0.mp4', 120],
    ['finish', ['ch1.new.rec0.mp4'], 'ch1.new.mp4', 'ch1.new.jpg'],
    ['/cam/playback?channel=2&starttime=2026_10_19_09_40_05&endtime=2026_10_19_09_42_05', 'ch2.new.rec0.mp4', 120],
    ['finish', ['ch2.new.rec0.mp4'], 'ch2.new.mp4', 'ch2.new.jpg'],
  ]);
  assert.deepStrictEqual((await dk.listSnapshots(store, '5550100'))['20261019-0940'].files.sort(), ['ch1.mp4', 'ch2.mp4']);
  assert.deepStrictEqual(fs.readdirSync(path.join(dir, 'snapshots', '20261019-0940')).sort(), ['ch1.jpg', 'ch1.mp4', 'ch2.jpg', 'ch2.mp4']);
  calls.length = 0;
  s = await dk.refreshSnapshot(store, videoRunner, { phone: '5550100', dir, minute: '20261019-0940', file: 'ch2.mp4' });
  assert.deepStrictEqual(calls.map((c) => c.slice(0, 2)), [
    ['/cam/playback?channel=2&starttime=2026_10_19_09_40_05&endtime=2026_10_19_09_42_05', 'ch2.new.rec0.mp4'], ['finish', ['ch2.new.rec0.mp4']],
  ]);
  assert.strictEqual(s.status, 'done');
  assert.deepStrictEqual(fs.readdirSync(path.join(dir, 'snapshots', '20261019-0940')).sort(), ['ch1.jpg', 'ch1.mp4', 'ch2.jpg', 'ch2.mp4']);

  // A stream that ends early: the rest is asked for from where it stopped, and the parts are joined.
  calls.length = 0;
  partSecs = [42.6, 50.2, 27.9];
  const resumeLog = [];
  await dk.refreshSnapshot(store, videoRunner, { phone: '5550100', dir, minute: '20261019-0940', file: 'ch1.mp4' }, { log: (m) => resumeLog.push(m) });
  assert.deepStrictEqual(calls, [
    ['/cam/playback?channel=1&starttime=2026_10_19_09_40_05&endtime=2026_10_19_09_42_05', 'ch1.new.rec0.mp4', 120],
    ['/cam/playback?channel=1&starttime=2026_10_19_09_40_47&endtime=2026_10_19_09_42_05', 'ch1.new.rec1.mp4', 78],
    ['/cam/playback?channel=1&starttime=2026_10_19_09_41_37&endtime=2026_10_19_09_42_05', 'ch1.new.rec2.mp4', 28],
    ['finish', ['ch1.new.rec0.mp4', 'ch1.new.rec1.mp4', 'ch1.new.rec2.mp4'], 'ch1.new.mp4', 'ch1.new.jpg'],
  ]);
  assert.deepStrictEqual(resumeLog, ['Gate 5550100: 20261019-0940/ch1.mp4: the recorder stopped after 42 s, asking for the rest',
    'Gate 5550100: 20261019-0940/ch1.mp4: the recorder stopped after 92 s, asking for the rest']);
  // A video still short after its resumes is asked for again; still short, the complete old video is kept.
  calls.length = 0;
  finishSecs = 7;
  const shortLog = [];
  await assert.rejects(dk.refreshSnapshot(store, videoRunner, { phone: '5550100', dir, minute: '20261019-0940', file: 'ch1.mp4' }, { log: (m) => shortLog.push(m) }),
    /sent only 7 s of 120 s/);
  assert.strictEqual(calls.filter((c) => c[0] === 'finish').length, 2);
  assert.ok(shortLog.includes('Gate 5550100: 20261019-0940/ch1.mp4: the recorder sent 7 s of 120 s, kept it, trying again'));
  assert.ok(shortLog.includes('Gate 5550100: 20261019-0940/ch1.mp4: the recorder sent 7 s of 120 s, deleted it (not longer than the one kept)'));
  assert.deepStrictEqual(fs.readdirSync(path.join(dir, 'snapshots', '20261019-0940')).sort(), ['ch1.jpg', 'ch1.mp4', 'ch2.jpg', 'ch2.mp4']);
  assert.deepStrictEqual((await dk.listSnapshots(store, '5550100'))['20261019-0940'].short, {});
  // A video cut off by a crash (on disk, not in the log) is fetched again, not taken as a full one.
  fs.mkdirSync(path.join(dir, 'snapshots', '20261019-0942'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'snapshots', '20261019-0942', 'ch1.mp4'), 'cut off');
  await dk.runSnapshots(store, videoRunner, '5550100', dir, [], { now: ts + 600000, minute: '20261019-0942' });
  assert.strictEqual((await dk.listSnapshots(store, '5550100'))['20261019-0942'].short['ch1.mp4'], 7);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'snapshots', '20261019-0942', 'ch1.mp4'), 'utf8'), 'mp4');
  // With no saved video, the longest partial one is kept and marked short; runs fetch it again, keeping it
  // unless a longer one comes, and a complete one clears the mark.
  fs.rmSync(path.join(dir, 'snapshots', '20261019-0940', 'ch2.mp4'));
  const shortRuns = [[7, 30], [12, 9], [120]];
  for (const [i, secsList] of shortRuns.entries()) {
    calls.length = 0;
    const list = [...secsList];
    const r = { ...videoRunner, finishClip: async (parts, out, poster) => { await videoRunner.finishClip(parts, out, poster); return list.shift(); } };
    const out = await dk.runSnapshots(store, r, '5550100', dir, [], { now: ts + 600000, minute: '20261019-0940' });
    const e = (await dk.listSnapshots(store, '5550100'))['20261019-0940'];
    assert.deepStrictEqual(calls.filter((c) => c[0] !== 'finish').map((c) => c[1]), i ? ['ch2.new.rec0.mp4', 'ch2.new.rec0.mp4'].slice(0, secsList.length) : ['ch2.new.rec0.mp4', 'ch2.new.rec0.mp4']);
    assert.deepStrictEqual(e.files.sort(), ['ch1.mp4', 'ch2.mp4']);
    assert.deepStrictEqual(e.short, i < 2 ? { 'ch2.mp4': 30 } : {});
    assert.strictEqual(out.partial, i < 2 ? 1 : 0);
    if (i < 2) assert.match(e.error, /sent only (30|12) s of 120 s/);
    assert.deepStrictEqual(fs.readdirSync(path.join(dir, 'snapshots', '20261019-0940')).sort(), ['ch1.jpg', 'ch1.mp4', 'ch2.jpg', 'ch2.mp4']);
  }
  finishSecs = 120;
  // A gap in the recording (404 where the stream stopped) is skipped 5 s at a time (once each) until the recording
  // starts again; the gap counts toward the 2 minutes. The rest is asked for while each part brings video. No
  // recording at all is "No recording at this time".
  calls.length = 0;
  partSecs = [42, 30, 20, 20];
  const gapLog = [];
  const gapRunner = { ...videoRunner, grabFrame: async (cfg, query, out, o) => {
    if (/09_40_(47|52)&/.test(query)) { calls.push([query, !!o.once]); throw new Error('No recording at this time'); }
    return videoRunner.grabFrame(cfg, query, out, o);
  } };
  s = await dk.refreshSnapshot(store, gapRunner, { phone: '5550100', dir, minute: '20261019-0940', file: 'ch1.mp4' }, { log: (m) => gapLog.push(m) });
  assert.deepStrictEqual(calls, [
    ['/cam/playback?channel=1&starttime=2026_10_19_09_40_05&endtime=2026_10_19_09_42_05', 'ch1.new.rec0.mp4', 120],
    ['/cam/playback?channel=1&starttime=2026_10_19_09_40_47&endtime=2026_10_19_09_42_05', false],
    ['/cam/playback?channel=1&starttime=2026_10_19_09_40_52&endtime=2026_10_19_09_42_05', true],
    ['/cam/playback?channel=1&starttime=2026_10_19_09_40_57&endtime=2026_10_19_09_42_05', 'ch1.new.rec3.mp4', 68],
    ['/cam/playback?channel=1&starttime=2026_10_19_09_41_27&endtime=2026_10_19_09_42_05', 'ch1.new.rec4.mp4', 38],
    ['/cam/playback?channel=1&starttime=2026_10_19_09_41_47&endtime=2026_10_19_09_42_05', 'ch1.new.rec5.mp4', 18],
    ['finish', ['ch1.new.rec0.mp4', 'ch1.new.rec3.mp4', 'ch1.new.rec4.mp4', 'ch1.new.rec5.mp4'], 'ch1.new.mp4', 'ch1.new.jpg'],
  ]);
  assert.deepStrictEqual(gapLog, ['Gate 5550100: 20261019-0940/ch1.mp4: the recorder stopped after 42 s, asking for the rest',
    'Gate 5550100: 20261019-0940/ch1.mp4: no recording from +42 s to +52 s, skipped it',
    'Gate 5550100: 20261019-0940/ch1.mp4: the recorder stopped after 82 s, asking for the rest',
    'Gate 5550100: 20261019-0940/ch1.mp4: the recorder stopped after 102 s, asking for the rest']);
  assert.deepStrictEqual([s.status, s.short], ['done', {}]);
  calls.length = 0;
  const noRecRunner = { ...videoRunner, grabFrame: async (cfg, query) => { calls.push(query); throw new Error('No recording at this time'); } };
  await assert.rejects(dk.refreshSnapshot(store, noRecRunner, { phone: '5550100', dir, minute: '20261019-0940', file: 'ch1.mp4' }), /No recording at this time/);
  assert.strictEqual(calls.length, 23);
  // A failed resume joins what was saved; no video at all is an error.
  calls.length = 0;
  partSecs = [42];
  const failRunner = { ...videoRunner, grabFrame: async (cfg, query, out, o) => {
    if (calls.length) throw new Error('Camera bridge exited (code 1)');
    return videoRunner.grabFrame(cfg, query, out, o);
  } };
  await dk.refreshSnapshot(store, failRunner, { phone: '5550100', dir, minute: '20261019-0940', file: 'ch1.mp4' });
  assert.deepStrictEqual(calls.at(-1)[1], ['ch1.new.rec0.mp4']);
  calls.length = 0;
  partSecs = [0.4];
  await dk.refreshSnapshot(store, videoRunner, { phone: '5550100', dir, minute: '20261019-0940', file: 'ch1.mp4' }); // asked again from the start
  assert.deepStrictEqual(calls.at(-1)[1], ['ch1.new.rec1.mp4']);
  assert.strictEqual(calls[1][0], '/cam/playback?channel=1&starttime=2026_10_19_09_40_05&endtime=2026_10_19_09_42_05');
  partSecs = [0.4, 0.4, 0.4];
  await assert.rejects(dk.refreshSnapshot(store, videoRunner, { phone: '5550100', dir, minute: '20261019-0940', file: 'ch1.mp4' }), /sent no video/);
  assert.deepStrictEqual(fs.readdirSync(path.join(dir, 'snapshots', '20261019-0940')).sort(), ['ch1.jpg', 'ch1.mp4', 'ch2.jpg', 'ch2.mp4']);
});

test('cameras: finishClip turns a recorded fragmented MP4 into .mp4 (hvc1) and a first-frame picture (ffmpeg)', async (t) => {
  const ffmpeg = dk.ffmpegCommand();
  if (cp.spawnSync(ffmpeg, ['-version']).status !== 0) return t.skip('no ffmpeg (bundled or on the PATH)');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-clip-'));
  const record = (secs, file) => cp.execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi',
    '-i', `testsrc=duration=${secs}:size=320x240:rate=10`, '-c:v', 'libx265', '-x265-params', 'log-level=error',
    '-f', 'mp4', '-movflags', '+frag_keyframe+empty_moov', path.join(dir, file)]);
  record(3, 'ch1.rec0.mp4');
  record(2, 'ch1.rec1.mp4');
  const runner = dk.createCameraRunner();
  assert.ok(Math.abs(await runner.clipSeconds(path.join(dir, 'ch1.rec0.mp4')) - 3) < 0.5);
  const secs = await runner.finishClip([path.join(dir, 'ch1.rec0.mp4'), path.join(dir, 'ch1.rec1.mp4')], path.join(dir, 'ch1.mp4'), path.join(dir, 'ch1.jpg'));
  assert.ok(secs > 4.5 && secs < 5.5, `joined duration ${secs}`);
  assert.ok(fs.statSync(path.join(dir, 'ch1.mp4')).size > 0 && fs.statSync(path.join(dir, 'ch1.jpg')).size > 0);
  assert.match(cp.spawnSync(ffmpeg, ['-hide_banner', '-i', path.join(dir, 'ch1.mp4')]).stderr.toString(), /hevc .*hvc1/);
  assert.strictEqual(fs.existsSync(path.join(dir, 'ch1.mp4.parts.txt')), false);
  record(0.5, 'ch2.rec0.mp4');
  await assert.rejects(runner.finishClip([path.join(dir, 'ch2.rec0.mp4')], path.join(dir, 'ch2.mp4'), path.join(dir, 'ch2.jpg')), /sent no video/);
  assert.strictEqual(fs.existsSync(path.join(dir, 'ch2.mp4')), false);
  await assert.rejects(runner.finishClip([path.join(dir, 'missing.mp4')], path.join(dir, 'x.mp4'), path.join(dir, 'x.jpg')), /Could not save the video/);
  assert.strictEqual(fs.existsSync(path.join(dir, 'x.mp4')), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a lost idle database connection is logged, not thrown (it would end the server)', withStore(async (store, dir) => {
  await dk.configureLogging({ logsDir: dir, toConsole: false });
  try { store.pool.emit('error', new Error('terminating connection due to administrator command')); } finally { await dk.closeLogging(); }
  const [line] = fs.readFileSync(path.join(dir, dk.LOG_FILE), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepStrictEqual([line.level, line.message], ['error', 'Database connection lost: terminating connection due to administrator command']);
  assert.strictEqual((await dk.one(store, 'SELECT 1 AS x')).x, 1);
}));

test('log: JSON lines with the context, secrets replaced, rotated when too big', withDir(async (dir) => {
  await dk.configureLogging({ logsDir: dir, toConsole: false, maxBytes: 600, maxFiles: 2 });
  try {
    await withContext({ requestId: 'r1', user: 'alice' }, async () => {
      dk.logger('gate').error`Gate ${'5550100'}: failed for bob@example.com with dkg_0123456789ab_${'x'.repeat(30)} via rtsp://admin:pw@10.0.0.1/a`;
      dk.logger('api').info('Key created', { password: 'hunter2', masterCode: '1234', name: 'script' });
    });
  } finally { await dk.closeLogging(); }
  const lines = fs.readFileSync(path.join(dir, dk.LOG_FILE), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepStrictEqual(lines.map(({ time: _time, ...rest }) => rest), [
    { level: 'error', category: 'doorking.gate', requestId: 'r1', user: 'alice',
      message: 'Gate 5550100: failed for REDACTED@EMAIL.ADDRESS with dkg_[API key] via rtsp://[login]@10.0.0.1/a' },
    { level: 'info', category: 'doorking.api', requestId: 'r1', user: 'alice', message: 'Key created', name: 'script' },
  ]);
  await dk.configureLogging({ logsDir: dir, toConsole: false, maxBytes: 600, maxFiles: 2 });
  try { for (let i = 0; i < 20; i++) dk.logger('server').info`${'x'.repeat(100)}`; } finally { await dk.closeLogging(); }
  assert.ok(fs.existsSync(path.join(dir, `${dk.LOG_FILE}.1`)), 'rotated');
  assert.ok(!fs.existsSync(path.join(dir, `${dk.LOG_FILE}.3`)), 'at most maxFiles old files');
}));

// --- The server (web/app.ts), started for real on a test schema and a spare port ---

const freePort = () => new Promise((resolve) => {
  const probe = http.createServer().listen(0, '127.0.0.1', () => { const { port } = probe.address(); probe.close(() => resolve(port)); });
});

// Runs fn({ app, store, call, media, dks }) with a started Application. dks.hold(ms): DKS Cloud requests (a local fake)
// answer 500 after ms (CheckLogin answers OK at once, after dks.onCheckLogin(fn) has run fn; SendResidentData stores the upload,
// then answers once dks.onUpload(fn) has run fn; StartSessionSeries30 answers once dks.onStartSession(fn) has run fn).
// dks.failRelays(true): GetRelays and SetRelays answer 500;
// dks.relayCalls() counts both; dks.setRelayState(codes) sets what GetRelays reports. call(method, path, { body, cookie, key, host }) -> { status, body, cookie };
// host: the Host header (localhost:<port> is the name passkeys work on), else 127.0.0.1:<port>.
function withServer(fn, configExtra = {}, { mailer = null } = {}) {
  return withDir(async (dir) => {
    const dks = { holdMs: 0, relays: '0000000000000000000', setRelaysCalls: [], residentFiles: null, failRelays: false, relayCalls: 0, onCheckLogin: null,
      onUpload: null, onStartSession: null };
    const fake = http.createServer((req, res) => {
      const action = req.headers.soapaction || '';
      if (/\/CheckLogin"$/.test(action)) {
        Promise.resolve(dks.onCheckLogin?.()).then(() => res.end('<CheckLoginResult>OK</CheckLoginResult>'));
        return;
      }
      if (/\/(GetRelays|SetRelays)"$/.test(action)) {
        dks.relayCalls += 1;
        if (dks.failRelays) { res.statusCode = 500; return res.end('fake DKS Cloud: relay call failed'); }
      }
      if (/\/GetRelays"$/.test(action)) return res.end(`<GetRelaysResult>${dks.relays}</GetRelaysResult>`);
      if (/\/SetRelays"$/.test(action)) {
        let body = '';
        req.on('data', (chunk) => { body += chunk; });
        req.on('end', () => {
          const match = /<Settings>([^<]+)<\/Settings>/.exec(body);
          if (match) { dks.setRelaysCalls.push(match[1]); dks.relays = match[1].slice(1); }
          res.end('<SetRelaysResult>OK</SetRelaysResult>');
        });
        return;
      }
      if (dks.residentFiles) {
        if (/\/StartSessionSeries30"$/.test(action)) {
          setTimeout(() => Promise.resolve(dks.onStartSession?.())
            .then(() => res.end('<StartSessionSeries30Result>sess-1</StartSessionSeries30Result>')), dks.holdMs);
          return;
        }
        if (/\/SendResidentData"$/.test(action)) {
          let body = '';
          req.on('data', (chunk) => { body += chunk; });
          req.on('end', () => {
            for (const f of ['names', 'phone', 'cards']) {
              const m = new RegExp(`<${f}_bin>([^<]+)</${f}_bin>`).exec(body);
              if (m) dks.residentFiles[`${f}.bin`] = dk.decodeFileText(m[1]);
            }
            Promise.resolve(dks.onUpload?.()).then(() => res.end('<SendResidentDataResult>OK</SendResidentDataResult>'));
          });
          return;
        }
        if (/\/ReceiveResidentData"$/.test(action)) return res.end('<ReceiveResidentDataResult>OK</ReceiveResidentDataResult>');
        if (/\/GetSessionStatus"$/.test(action)) return res.end('<GetSessionStatusResult>Session Complete: Success</GetSessionStatusResult>');
        if (/\/GetDataFile"$/.test(action)) {
          let body = '';
          req.on('data', (chunk) => { body += chunk; });
          req.on('end', () => {
            const match = /<fileType>([^<]+)<\/fileType>/.exec(body);
            const buf = match && dks.residentFiles[match[1]];
            if (!buf) { res.statusCode = 404; res.end('missing'); return; }
            res.end(`<GetDataFileResult>${dk.encodeFileText(buf)}</GetDataFileResult>`);
          });
          return;
        }
        if (/\/EndSession"$/.test(action)) return res.end('<EndSessionResult>OK</EndSessionResult>');
      }
      setTimeout(() => { res.statusCode = 500; res.end('fake DKS Cloud: no'); }, dks.holdMs);
    });
    await new Promise((r) => fake.listen(0, '127.0.0.1', r));
    const port = await freePort();
    const file = path.join(dir, 'config.json');
    fs.writeFileSync(file, JSON.stringify({ server: { port }, paths: { media: path.join(dir, 'media'), logs: path.join(dir, 'logs') },
      dks: { url: `http://127.0.0.1:${fake.address().port}/DkWebService.asmx` }, ...configExtra }), { mode: 0o600 });
    const config = dk.loadConfig({ file, env: {}, args: [] });
    const storeOptions = { connection: TEST_DB, keyFile: path.join(dir, 'key'), schema: `t_${crypto.randomBytes(6).toString('hex')}` };
    const app = new Application({ config, cameras: dk.createCameraRunner({}), mailer, storeOptions });
    const logLines = console.log;
    console.log = () => {}; // the start-up lines
    try { await app.start(); } finally { console.log = logLines; }
    const store = app.db();
    const call = (method, route, { body, cookie, key, host, headers: extra } = {}) => new Promise((resolve, reject) => {
      const headers = { ...(body !== undefined && { 'Content-Type': 'application/json' }), ...(cookie && { Cookie: cookie }),
        ...(key && { Authorization: `Bearer ${key}` }), ...(host && { Host: host }), ...extra };
      const req = http.request({ host: '127.0.0.1', port, path: route, method, headers }, (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { text += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, body: (text.startsWith('{') || text.startsWith('[')) ? JSON.parse(text) : text,
          cookie: String((res.headers['set-cookie'] || [''])[0]).split(';')[0] }));
      });
      req.on('error', reject);
      req.end(body === undefined ? undefined : JSON.stringify(body));
    });
    try {
      await fn({ app, config, store, call, media: path.join(dir, 'media'), dks: {
        hold: (ms) => { dks.holdMs = ms; },
        relays: () => dks.relays,
        setRelayState: (state) => { dks.relays = state; },
        failRelays: (on) => { dks.failRelays = on; },
        relayCalls: () => dks.relayCalls,
        setRelaysCalls: dks.setRelaysCalls,
        setResidentFiles: (files) => { dks.residentFiles = files; },
        onCheckLogin: (fn) => { dks.onCheckLogin = fn; },
        onUpload: (fn) => { dks.onUpload = fn; },
        onStartSession: (fn) => { dks.onStartSession = fn; },
      } });
    } finally {
      await app.stop('test');
      await dropStore(await dk.openStore(storeOptions));
      await new Promise((r) => fake.close(r));
    }
  });
}

async function signIn(call, username, password) {
  const r = await call('POST', '/api/session', { body: { user: username, password } });
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  return r.cookie;
}

test('server: GET /api/health and /api/version return API metadata, and headless API returns JSON 404 for /', withServer(async ({ call }) => {
  const health = await call('GET', '/api/health');
  assert.strictEqual(health.status, 200);
  assert.strictEqual(health.body.ok, true);
  assert.strictEqual(health.body.service, 'doorking-api');
  const ver = await call('GET', '/api/version');
  assert.strictEqual(ver.status, 200);
  assert.strictEqual(ver.body.apiVersion, 'v1');
  assert.strictEqual(ver.body.passwordMinLength, dk.PASSWORD_MIN);
  assert.ok(Array.isArray(ver.body.apiKeyScopes) && ver.body.apiKeyScopes.includes('directory:read'));
  const root = await call('GET', '/');
  assert.strictEqual(root.status, 404);
  assert.strictEqual(root.body.error, 'Not found');
}));

test('server: scoped API keys enforce granular permissions alongside gate role', withServer(async ({ store, call }) => {
  await dk.createUser(store, { username: 'alice', password: PW, createdBy: 'test', mustChangePassword: false });
  await dk.registerGate(store, GATE_A, 'alice');
  await pullInto(store);
  await dk.ensureCache(store, GATE_A.phoneNumber);
  const { key: scopedKey, apiKey } = await dk.createApiKey(store, GATE_A.phoneNumber, {
    name: 'mcp-staging',
    role: 'admin',
    scopes: ['gate:read', 'directory:read', 'directory:write'],
  }, 'alice');
  assert.deepStrictEqual(apiKey.scopes, ['gate:read', 'directory:read', 'directory:write']);
  const info = await call('GET', '/api/key-info', { key: scopedKey });
  assert.strictEqual(info.status, 200);
  assert.strictEqual(info.body.phone, GATE_A.phoneNumber);
  assert.deepStrictEqual(info.body.scopes, ['gate:read', 'directory:read', 'directory:write']);
  assert.strictEqual((await call('GET', `/api/gates/${GATE_A.phoneNumber}/residents`, { key: scopedKey })).status, 200);
  assert.strictEqual((await call('PUT', `/api/gates/${GATE_A.phoneNumber}/residents/101`, { key: scopedKey, body: { name: 'Scoped Edit' } })).status, 200);
  // POST /residents accepts type: "Vendor" in addition to vendor: true
  const addVendor = await call('POST', `/api/gates/${GATE_A.phoneNumber}/residents`, { key: scopedKey, body: { directoryCode: '997', name: 'Typed Vendor', type: 'Vendor' } });
  assert.strictEqual(addVendor.status, 201);
  const gotVendor = await call('GET', `/api/gates/${GATE_A.phoneNumber}/residents/997`, { key: scopedKey });
  assert.strictEqual(gotVendor.body.type, 'Vendor');
  const deniedSend = await call('POST', `/api/gates/${GATE_A.phoneNumber}/send`, { key: scopedKey, body: {} });
  assert.strictEqual(deniedSend.status, 403);
  assert.match(deniedSend.body.error, /gate:send/);
  const deniedRelay = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/relays`, { key: scopedKey, body: { relay: 0, action: 'open' } });
  assert.strictEqual(deniedRelay.status, 403);
  assert.match(deniedRelay.body.error, /relays:trigger/);
  const deniedTx = await call('GET', `/api/gates/${GATE_A.phoneNumber}/data`, { key: scopedKey });
  assert.strictEqual(deniedTx.status, 403);
  assert.match(deniedTx.body.error, /transactions:read/);
}));

test('server: GET /send returns human-readable From -> To changes for unsent edits', withServer(async ({ store, call }) => {
  await dk.createUser(store, { username: 'alice', password: PW, createdBy: 'test', mustChangePassword: false });
  await dk.registerGate(store, GATE_A, 'alice');
  await pullInto(store);
  await dk.ensureCache(store, GATE_A.phoneNumber);
  const cookie = await signIn(call, 'alice', PW);
  assert.strictEqual((await call('PUT', `/api/gates/${GATE_A.phoneNumber}/residents/101`, { cookie, body: { name: 'Smith, Jane' } })).status, 200);
  assert.strictEqual((await call('PUT', `/api/gates/${GATE_A.phoneNumber}/settings`, { cookie, body: { talkTime: '2:00' } })).status, 200);
  const preview = await call('GET', `/api/gates/${GATE_A.phoneNumber}/send`, { cookie });
  assert.strictEqual(preview.status, 200);
  assert.ok(Array.isArray(preview.body.changes) && preview.body.changes.length >= 2);
  const resChange = preview.body.changes.find((c) => c.key === '101');
  assert.ok(resChange && resChange.fields.some((f) => f.field === 'Name' && f.from === 'Smith, J' && f.to === 'Smith, Jane'));
  const talkChange = preview.body.changes.find((c) => c.key === 'talkTime');
  assert.ok(talkChange && talkChange.fields.some((f) => f.to === '2:00'));
}));

test('server: timed Safe Hold-Open saves a relay timer, cancels cleanly, and auto-releases when due', withServer(async ({ app, store, call, dks }) => {
  await dk.createUser(store, { username: 'alice', password: PW, createdBy: 'test', mustChangePassword: false });
  await dk.registerGate(store, GATE_A, 'alice');
  const cookie = await signIn(call, 'alice', PW);
  const held = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/relays`, { cookie, body: { '1': true, holdMinutes: 30 } });
  assert.strictEqual(held.status, 200);
  assert.strictEqual(held.body.timers.length, 1);
  assert.strictEqual(held.body.timers[0].relay, 1);
  assert.strictEqual(dks.relays()[1], '1');
  // Move timer into the past and trigger checkRelayTimers -> relay auto-releases and timer clears.
  await dk.recordRelayHold(store, GATE_A.phoneNumber, 1, new Date(Date.now() - 1000), 'alice');
  await app.modules.jobs.checkRelayTimers();
  assert.strictEqual(dks.relays()[1], '0');
  assert.deepStrictEqual(await dk.listRelayTimers(store, GATE_A.phoneNumber), []);
  // Hold again and cancel timer without changing physical relay.
  assert.strictEqual((await call('PUT', `/api/gates/${GATE_A.phoneNumber}/relays`, { cookie, body: { '2': true, holdMinutes: 15 } })).status, 200);
  const cancelled = await call('DELETE', `/api/gates/${GATE_A.phoneNumber}/relays/2/timer`, { cookie });
  assert.strictEqual(cancelled.status, 200);
  assert.deepStrictEqual(cancelled.body.timers, []);
  assert.strictEqual(dks.relays()[2], '1');
}));

test('server: a board profile removes opening a relay, never releasing it', withServer(async ({ app, store, call, dks }) => {
  await dk.createUser(store, { username: 'alice', password: PW, createdBy: 'test', mustChangePassword: false });
  await dk.registerGate(store, GATE_A, 'alice');
  const cookie = await signIn(call, 'alice', PW);
  const relays = `/api/gates/${GATE_A.phoneNumber}/relays`;
  const profile = (boardModel, boardRevision = null) => dk.setGateBoardProfile(store, GATE_A.phoneNumber, { boardModel, boardRevision, memPlus: null });

  // Relay 0 on an 1834 is not offered: opening it is the 400 that names the model; releasing it still works.
  assert.strictEqual((await call('PUT', relays, { cookie, body: { '0': true, holdMinutes: 30 } })).status, 200);
  await profile('1834');
  const relay0 = await call('PUT', relays, { cookie, body: { '0': true } });
  assert.strictEqual(relay0.status, 400);
  assert.strictEqual(relay0.body.error, 'The 1834 does not have Relay 0. If the model is wrong, change it in Gate login.');
  const callsBefore = dks.setRelaysCalls.length;
  assert.strictEqual((await call('PUT', relays, { cookie, body: { '0': false } })).status, 200);
  assert.strictEqual(dks.setRelaysCalls.length, callsBefore + 1);
  assert.strictEqual(dks.relays()[0], '0');
  // A Tracker relay the model cannot have: refused when opened, released when asked.
  await dk.setPrefs(store, GATE_A.phoneNumber, { tracker: { enabled: true, tracker1: true, tracker2: false } });
  const tracker = await call('PUT', relays, { cookie, body: { '12': true } });
  assert.strictEqual(tracker.status, 400);
  assert.match(tracker.body.error, /^The 1834 does not have Tracker expansion\./);
  assert.strictEqual((await call('PUT', relays, { cookie, body: { '12': false } })).status, 200);
  // In one request, the release of a relay the profile removed does not block the opening of one it offers.
  assert.strictEqual((await call('PUT', relays, { cookie, body: { '0': false, '2': true } })).status, 200);
  assert.strictEqual((await call('PUT', relays, { cookie, body: { '2': false } })).status, 200);
  await dk.setPrefs(store, GATE_A.phoneNumber, { tracker: { enabled: false } });

  // Below Rev Y: opening, status and timer cancel are refused with the revision text; a release is not.
  await profile(null);
  assert.strictEqual((await call('PUT', relays, { cookie, body: { '1': true, holdMinutes: 30 } })).status, 200);
  await profile('1833', 'X');
  const text = 'Live relay control needs board revision Y or later, and this gate\'s board revision is set to X. If that is wrong, change it in Gate login.';
  for (const [method, url, body] of [['GET', relays], ['PUT', relays, { '1': true }], ['DELETE', `${relays}/1/timer`]]) {
    const refused = await call(method, url, { cookie, body });
    assert.strictEqual(refused.status, 409, `${method} ${url}`);
    assert.strictEqual(refused.body.error, text, `${method} ${url}`);
  }
  assert.deepStrictEqual((await dk.listRelayTimers(store, GATE_A.phoneNumber)).map((t) => t.relay), [1], 'the cancel was refused');
  await assert.rejects(app.modules.jobs.pulseRelay({ ...(await dk.getGate(store, GATE_A.phoneNumber)), role: 'admin', actor: 'alice' }, 1, 2),
    (err) => err.status === 409 && err.message === text);
  const released = await call('PUT', relays, { cookie, body: { '1': false } });
  assert.strictEqual(released.status, 200);
  assert.strictEqual(dks.relays()[1], '0');
  // The auto-release timer is judged without the profile: a due timer still releases.
  await profile(null);
  assert.strictEqual((await call('PUT', relays, { cookie, body: { '2': true, holdMinutes: 30 } })).status, 200);
  await profile('1833', 'X');
  await dk.recordRelayHold(store, GATE_A.phoneNumber, 2, new Date(Date.now() - 1000), 'alice');
  await app.modules.jobs.checkRelayTimers();
  assert.strictEqual(dks.relays()[2], '0');
  // Rev Y offers everything again.
  await profile('1833', 'Y');
  assert.strictEqual((await call('GET', relays, { cookie })).status, 200);
}));

test('server: relay hold records follow each relay path, and timer lists only show timed rows', withServer(async ({ app, store, call, dks }) => {
  await dk.createUser(store, { username: 'alice', password: PW, createdBy: 'test', mustChangePassword: false });
  await dk.registerGate(store, GATE_A, 'alice');
  const cookie = await signIn(call, 'alice', PW);
  const phone = GATE_A.phoneNumber;
  const relays = `/api/gates/${phone}/relays`;
  const holds = async () => (await dk.listRelayHolds(store, phone)).map((h) => [h.relay, h.releaseAt === null ? 'untimed' : 'timed', h.setBy]);

  // true with a duration: a timed row; true without one: an untimed row once the command worked (an older timer is gone).
  const timed = await call('PUT', relays, { cookie, body: { '1': true, holdMinutes: 30 } });
  assert.strictEqual(timed.status, 200);
  assert.deepStrictEqual(await holds(), [[1, 'timed', 'alice']]);
  const untimed = await call('PUT', relays, { cookie, body: { '1': true } });
  assert.strictEqual(untimed.status, 200);
  assert.deepStrictEqual(untimed.body.timers, [], 'an untimed row is never listed in timers');
  assert.deepStrictEqual(await holds(), [[1, 'untimed', 'alice']]);
  // A failed hold without a duration leaves an existing timed row as it was; a failed new hold keeps the row it wrote.
  assert.strictEqual((await call('PUT', relays, { cookie, body: { '2': true, holdMinutes: 30 } })).status, 200);
  const timer2 = (await dk.listRelayTimers(store, phone))[0];
  dks.failRelays(true);
  assert.notStrictEqual((await call('PUT', relays, { cookie, body: { '2': true, '0': true } })).status, 200);
  // A failed release keeps the row.
  assert.notStrictEqual((await call('PUT', relays, { cookie, body: { '1': false } })).status, 200);
  dks.failRelays(false);
  assert.deepStrictEqual(await dk.listRelayTimers(store, phone), [timer2]);
  assert.deepStrictEqual(await holds(), [[0, 'untimed', 'alice'], [1, 'untimed', 'alice'], [2, 'timed', 'alice']]);
  assert.strictEqual((await dk.listHistory(store, phone)).filter((e) => e.action === 'relay' && e.result === 'failed').length, 2);
  // Mixed: each relay follows its own line; a release deletes the row, timed or not.
  assert.strictEqual((await call('PUT', relays, { cookie, body: { '0': false, '1': false, '2': true, holdMinutes: 10 } })).status, 200);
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
  assert.strictEqual((await call('PUT', relays, { cookie, body: { '1': true, holdMinutes: 30 } })).status, 200);
  dks.setRelayState('0000100000000000000');
  const read = await call('GET', relays, { cookie });
  assert.strictEqual(read.status, 200);
  assert.deepStrictEqual(read.body.timers.map((t) => t.relay), [1]);
  assert.deepStrictEqual(await holds(), [[1, 'timed', 'alice'], [4, 'untimed', dk.RELAY_HOLD_SEEN_ON_BOARD]]);
  dks.failRelays(true);
  assert.notStrictEqual((await call('GET', relays, { cookie })).status, 200);
  dks.failRelays(false);
  dks.setRelayState('0'.repeat(19));
  assert.deepStrictEqual(await holds(), [[1, 'timed', 'alice'], [4, 'untimed', dk.RELAY_HOLD_SEEN_ON_BOARD]]);
  assert.strictEqual((await call('GET', relays, { cookie })).status, 200);
  assert.deepStrictEqual(await holds(), [[1, 'timed', 'alice']]);

  // Auto-release fails: the row stays and counts the try; then it succeeds and the row goes.
  await dk.recordRelayHold(store, phone, 1, new Date(Date.now() - 1000), 'alice');
  dks.failRelays(true);
  await app.modules.jobs.checkRelayTimers();
  dks.failRelays(false);
  assert.strictEqual((await dk.listRelayTimers(store, phone))[0].attempts, 1);

  // A due timer whose row was renewed after it was found due sends no release, keeps its row and writes no event.
  await dk.run(store, 'DELETE FROM relay_timers WHERE phone = $1', [phone]);
  await dk.recordRelayHold(store, phone, 3, new Date(Date.now() - 1000), 'alice');
  const renewedAt = new Date(Date.now() + 3_600_000);
  const query = store.db.query;
  store.db.query = async (sql, params) => {
    if (/^SELECT \* FROM relay_timers WHERE phone = \$1 ORDER BY relay$/.test(sql)) {
      await query.call(store.db, 'UPDATE relay_timers SET release_at = $2 WHERE phone = $1', [phone, renewedAt.toISOString()]);
    }
    return query.call(store.db, sql, params);
  };
  const callsBefore = dks.relayCalls();
  const eventsBefore = (await dk.listHistory(store, phone)).length;
  try { await app.modules.jobs.checkRelayTimers(); } finally { store.db.query = query; }
  assert.strictEqual(dks.relayCalls(), callsBefore, 'no release was sent');
  assert.deepStrictEqual((await dk.listRelayTimers(store, phone)).map((t) => [t.relay, new Date(t.releaseAt).getTime()]), [[3, renewedAt.getTime()]]);
  assert.strictEqual((await dk.listHistory(store, phone)).length, eventsBefore);

  // A due timer on a connection type without live relays is cancelled, not released: the hold stays recorded, untimed.
  await dk.recordRelayHold(store, phone, 3, new Date(Date.now() - 1000), 'alice');
  await dk.updateGateLogin(store, phone, { connType: 'im_server_modem' });
  await app.modules.jobs.checkRelayTimers();
  assert.strictEqual(dks.relayCalls(), callsBefore);
  assert.deepStrictEqual(await holds(), [[3, 'untimed', 'alice']]);
}));

test('server: "Remove record" deletes one hold row, sends nothing, and is audited', withServer(async ({ app, store, call, dks }) => {
  await dk.createUser(store, { username: 'alice', password: PW, createdBy: 'test', mustChangePassword: false });
  await dk.registerGate(store, GATE_A, 'alice');
  const cookie = await signIn(call, 'alice', PW);
  const phone = GATE_A.phoneNumber;
  const remove = (relay, opts = { cookie }) => call('DELETE', `/api/gates/${phone}/relays/${relay}/hold-record`, opts);
  await dk.recordRelayHold(store, phone, 1, new Date(Date.now() + 60_000), 'alice');
  await dk.recordRelayHold(store, phone, 2, null, dk.RELAY_HOLD_SEEN_ON_BOARD);
  // It needs no relay control: below Rev Y on a link without live relays it still works.
  await dk.updateGateLogin(store, phone, { connType: 'im_server_modem' });
  await dk.setGateBoardProfile(store, phone, { boardModel: '1833', boardRevision: 'X', memPlus: null });
  const login = await call('GET', `/api/gates/${phone}/login`, { cookie });
  assert.deepStrictEqual(login.body.relayHolds.map((h) => h.relay), [1, 2]);

  const stepUp = await remove(1);
  assert.strictEqual(stepUp.status, 403);
  assert.strictEqual(stepUp.body.stepUp, true);
  assert.strictEqual((await call('POST', '/api/me/step-up', { cookie, body: { ['pass' + 'word']: PW } })).status, 200);
  assert.strictEqual((await remove(19)).status, 400);
  const none = await remove(0);
  assert.strictEqual(none.status, 404);
  assert.strictEqual(none.body.error, 'No hold is recorded for this relay');
  // Refused while the gate's connection is busy.
  const gate = { ...(await dk.getGate(store, phone)), role: 'admin', actor: 'alice' };
  let finish;
  const holding = app.modules.jobs.withAccount(gate, () => new Promise((resolve) => { finish = resolve; }));
  assert.strictEqual((await remove(1)).status, 409);
  finish();
  await holding;

  const calls = dks.relayCalls();
  const timed = await remove(1);
  assert.strictEqual(timed.status, 200);
  assert.deepStrictEqual(timed.body.relayHolds.map((h) => h.relay), [2]);
  const untimed = await remove(2);
  assert.strictEqual(untimed.status, 200);
  assert.deepStrictEqual(untimed.body.relayHolds, []);
  assert.strictEqual(dks.relayCalls(), calls, 'nothing was sent to the gate');
  const summaries = (await dk.listHistory(store, phone)).filter((e) => e.action === 'relay').map((e) => e.summary);
  assert.ok(summaries.includes('Removed the record that Relay 1 is held open (nothing was sent to the gate); its auto-release timer was dropped'), summaries.join(' | '));
  assert.ok(summaries.includes('Removed the record that Relay 2 is held open (nothing was sent to the gate)'), summaries.join(' | '));

  // API keys cannot use it.
  await dk.recordRelayHold(store, phone, 1, null, 'alice');
  const { key } = await dk.createApiKey(store, phone, { name: 'script', role: 'admin' }, 'alice');
  assert.strictEqual((await remove(1, { key })).status, 403);
  assert.deepStrictEqual((await dk.listRelayHolds(store, phone)).map((h) => h.relay), [1]);
}));

// Holds the first store query matching re until release() is called; atQuery resolves once that query is waiting.
function holdQuery(store, re) {
  const query = store.db.query;
  let release;
  let reached;
  const gate = new Promise((resolve) => { release = resolve; });
  const atQuery = new Promise((resolve) => { reached = resolve; });
  let held = false;
  store.db.query = async (sql, params) => {
    if (!held && re.test(sql)) {
      held = true;
      reached();
      await gate;
    }
    return query.call(store.db, sql, params);
  };
  return { atQuery, release, restore: () => { store.db.query = query; } };
}

const CLEAR_RELAY_HOLD_SQL = /^DELETE FROM relay_timers WHERE phone = \$1 AND relay = \$2$/;
const RELAY_BUSY_TEXT = 'A live relay check is running on this gate\'s DKS login. Try again in a moment.';

test('server: an auto-release deletes the hold record under the gate\'s lock, so a hold made meanwhile keeps its record', { timeout: 60000 }, withServer(async ({ app, store, call, dks }) => {
  await dk.createUser(store, { username: 'alice', ['pass' + 'word']: PW, createdBy: 'test', mustChangePassword: false });
  await dk.registerGate(store, GATE_A, 'alice');
  const cookie = await signIn(call, 'alice', PW);
  const phone = GATE_A.phoneNumber;
  const relays = `/api/gates/${phone}/relays`;
  await dk.recordRelayHold(store, phone, 1, new Date(Date.now() - 1000), 'alice');

  // While the timer's delete waits, the gate is still busy: a new timed hold is refused and writes no row.
  const held = holdQuery(store, CLEAR_RELAY_HOLD_SQL);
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
  assert.deepStrictEqual((await dk.listRelayHolds(store, phone)).map((h) => [h.relay, h.releaseAt === null ? 'untimed' : 'timed']), [[1, 'timed']]);
  assert.strictEqual(dks.relays()[1], '1');
}));

test('server: a failed auto-release is not counted against a hold renewed meanwhile', withServer(async ({ app, store, dks }) => {
  await dk.createUser(store, { username: 'alice', ['pass' + 'word']: PW, createdBy: 'test', mustChangePassword: false });
  await dk.registerGate(store, GATE_A, 'alice');
  const phone = GATE_A.phoneNumber;
  await dk.recordRelayHold(store, phone, 2, new Date(Date.now() - 2000), 'alice');
  // The hold is renewed between the failed release and the failure count; the renewed time is already due.
  const renewedAt = new Date(Date.now() - 1000);
  const query = store.db.query;
  store.db.query = async (sql, params) => {
    if (/^UPDATE relay_timers SET attempts = attempts \+ 1/.test(sql)) {
      await query.call(store.db, 'UPDATE relay_timers SET release_at = $2 WHERE phone = $1', [phone, renewedAt.toISOString()]);
    }
    return query.call(store.db, sql, params);
  };
  dks.failRelays(true);
  try { await app.modules.jobs.checkRelayTimers(); } finally {
    store.db.query = query;
    dks.failRelays(false);
  }
  const [row] = await dk.listRelayHolds(store, phone);
  assert.deepStrictEqual([row.relay, row.releaseAt, row.attempts, row.lastError], [2, renewedAt.toISOString(), 0, null]);
  // No backoff was set for the renewed timer: the next check releases it.
  const callsBefore = dks.setRelaysCalls.length;
  await app.modules.jobs.checkRelayTimers();
  assert.strictEqual(dks.setRelaysCalls.length, callsBefore + 1);
  assert.deepStrictEqual(await dk.listRelayHolds(store, phone), []);
}));

test('server: "Remove record" deletes under the gate\'s lock, so a hold made meanwhile keeps its record', { timeout: 60000 }, withServer(async ({ store, call }) => {
  await dk.createUser(store, { username: 'alice', ['pass' + 'word']: PW, createdBy: 'test', mustChangePassword: false });
  await dk.registerGate(store, GATE_A, 'alice');
  const cookie = await signIn(call, 'alice', PW);
  assert.strictEqual((await call('POST', '/api/me/step-up', { cookie, body: { ['pass' + 'word']: PW } })).status, 200);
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
  assert.deepStrictEqual((await dk.listRelayHolds(store, phone)).map((h) => [h.relay, h.releaseAt === null ? 'untimed' : 'timed', h.setBy]), [[1, 'timed', 'alice']]);
}));

test('server: "Remove record" is refused to a gate editor, a read-only user and a user of another gate', withServer(async ({ store, call }) => {
  for (const username of ['alice', 'eddie', 'robin', 'other']) {
    await dk.createUser(store, { username, ['pass' + 'word']: PW, createdBy: 'test', mustChangePassword: false });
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
  ]) {
    const cookie = await signIn(call, username, PW);
    assert.strictEqual((await call('POST', '/api/me/step-up', { cookie, body: { ['pass' + 'word']: PW } })).status, 200, username);
    const refused = await call('DELETE', `/api/gates/${phone}/relays/1/hold-record`, { cookie });
    assert.deepStrictEqual([refused.status, refused.body.error], [status, error], username);
  }
  assert.deepStrictEqual((await dk.listRelayHolds(store, phone)).map((h) => h.relay), [1]);
}));

// Gate login as a gate admin with a fresh step-up; returns the PUT /login caller and helpers that read what it saved.
async function gateLoginAs(store, call, phone) {
  await dk.createUser(store, { username: 'alice', ['pass' + 'word']: PW, createdBy: 'test', mustChangePassword: false });
  await dk.registerGate(store, { ...GATE_A, phoneNumber: phone }, 'alice');
  const cookie = await signIn(call, 'alice', PW);
  assert.strictEqual((await call('POST', '/api/me/step-up', { cookie, body: { ['pass' + 'word']: PW } })).status, 200);
  return {
    cookie,
    login: (body) => call('PUT', `/api/gates/${phone}/login`, { cookie, body }),
    profile: async () => { const g = await dk.getGate(store, phone); return [g.boardModel, g.boardRevision, g.memPlus]; },
    loginEvents: async () => (await dk.listHistory(store, phone)).filter((e) => e.action === 'login').map((e) => e.summary),
  };
}

test('server: Gate login refuses a board profile that takes away what the gate uses, and contacts no board', withServer(async ({ app, store, call, dks }) => {
  const phone = GATE_A.phoneNumber;
  const { login, profile, loginEvents } = await gateLoginAs(store, call, phone);
  const relayCalls = dks.relayCalls();
  const holdText = async (holds) => dk.relayHoldRefusal(holds, await app.modules.context.effectiveRelayLabels(phone));
  const refused = async (body, error) => {
    const res = await login(body);
    assert.deepStrictEqual([res.status, res.body.error], [409, error], JSON.stringify(body));
    assert.deepStrictEqual(await profile(), [null, null, null], 'nothing saved');
  };

  // A recorded hold of a relay the new profile stops offering: Relay 0 on an 1834; every relay below Rev Y.
  await dk.recordRelayHold(store, phone, 0, new Date(Date.now() + 60_000), 'bob');
  await refused({ boardModel: '1834' }, await holdText([{ relay: 0, setBy: 'bob' }]));
  await dk.clearRelayHold(store, phone, 0);
  await dk.recordRelayHold(store, phone, 5, null, dk.RELAY_HOLD_SEEN_ON_BOARD);
  await refused({ boardModel: '1833', boardRevision: 'X' }, await holdText([{ relay: 5, setBy: dk.RELAY_HOLD_SEEN_ON_BOARD }]));
  await refused({ boardModel: '1834' }, await holdText([{ relay: 5, setBy: dk.RELAY_HOLD_SEEN_ON_BOARD }]));
  // The settings the profile would take away: Anti-Pass Back, Tracker, and 255 area codes (no value stored: the default, 255).
  await dk.clearRelayHold(store, phone, 5);
  await dk.setPrefs(store, phone, { gateConfig: { antiPassBack: 'Y' }, tracker: { enabled: true, tracker1: true, tracker2: false } });
  await refused({ boardModel: '1834' }, 'Anti-Pass Back is on for this gate, and the new board profile does not have it. Turn Anti-Pass Back off first. '
    + 'Tracker is on for this gate, and the new board profile does not have it. Turn Tracker off first.');
  await dk.setPrefs(store, phone, { gateConfig: { antiPassBack: 'N' }, tracker: { enabled: false } });
  await refused({ boardModel: '1833', boardRevision: 'D' },
    'This gate is set to 255 area codes, and the new board profile cannot hold them. Change Area codes to 10 first.');
  assert.deepStrictEqual(await loginEvents(), [], 'a refusal writes no History event');

  // S is not empty but no relay in it is held: saved (a hold on Relay 1 stays offered on an 1834).
  await dk.recordRelayHold(store, phone, 1, null, 'bob');
  const saved = await login({ boardModel: '1834' });
  assert.deepStrictEqual([saved.status, saved.body.changed, saved.body.boardModel], [200, true, '1834']);
  assert.deepStrictEqual(await profile(), ['1834', null, null]);
  // With 10 area codes and no hold, revision D is accepted; a blank string clears an input as null does.
  await dk.clearRelayHold(store, phone, 1);
  await dk.setPrefs(store, phone, { gateConfig: { areaCodes: '10 Area Codes' } });
  assert.strictEqual((await login({ boardModel: '1833', boardRevision: 'D' })).status, 200);
  assert.deepStrictEqual(await profile(), ['1833', 'D', null]);
  assert.strictEqual((await login({ boardModel: '', boardRevision: null })).status, 200);
  assert.deepStrictEqual(await profile(), [null, null, null]);
  assert.strictEqual(dks.relayCalls(), relayCalls, 'no relay call was made');
}));

test('server: Gate login holds the gate\'s lock from its guards to its save', withServer(async ({ app, store, call, dks }) => {
  const phone = GATE_A.phoneNumber;
  const { cookie, login, profile, loginEvents } = await gateLoginAs(store, call, phone);
  const relays = `/api/gates/${phone}/relays`;
  const holds = async () => (await dk.listRelayHolds(store, phone)).map((h) => h.relay);
  const gate = { ...(await dk.getGate(store, phone)), role: 'admin', actor: 'alice' };
  const busyText = 'A live relay check is running on this gate\'s DKS login. Try again in a moment.';

  // While the lock is held: a timed hold, Buzz and a Web Serial lease are refused and write no row; each synchronous save is refused.
  let finish;
  const holding = app.modules.jobs.withAccount(gate, () => new Promise((resolve) => { finish = resolve; }));
  try {
    assert.strictEqual((await call('PUT', relays, { cookie, body: { '1': true, holdMinutes: 5 } })).status, 409);
    await assert.rejects(app.modules.jobs.pulseRelay(gate, 1, 2), (err) => err.status === 409);
    assert.strictEqual((await call('POST', `/api/gates/${phone}/local-sync/begin`, { cookie, body: { what: 'relays' } })).status, 409);
    for (const body of [{ boardModel: '1833' }, { dksUser: 'otheruser', dksPassword: 'other-secret' }]) {
      const res = await login(body);
      assert.deepStrictEqual([res.status, res.body.error], [409, busyText], JSON.stringify(body));
    }
  } finally { finish(); await holding; }
  assert.deepStrictEqual(await holds(), []);
  assert.deepStrictEqual(await profile(), [null, null, null]);
  assert.strictEqual((await dk.getGate(store, phone)).dksUser, GATE_A.dksUser);
  assert.deepStrictEqual(await loginEvents(), []);
  assert.strictEqual((await call('PUT', relays, { cookie, body: { '1': false } })).status, 200, 'the next relay command is accepted');

  // A timed hold asked for while the guard reads the hold rows is refused, and the profile is saved with no row.
  const query = store.db.query;
  let armed = true;
  let raced;
  store.db.query = async (sql, params) => {
    if (armed && /^SELECT \* FROM relay_timers WHERE phone = \$1 ORDER BY relay$/.test(sql)) {
      armed = false;
      raced = await call('PUT', relays, { cookie, body: { '1': true, holdMinutes: 5 } });
    }
    return query.call(store.db, sql, params);
  };
  let saved;
  try { saved = await login({ boardModel: '1833', boardRevision: 'X' }); } finally { store.db.query = query; }
  assert.deepStrictEqual([raced.status, raced.body.error], [409, busyText]);
  assert.strictEqual(saved.status, 200);
  assert.deepStrictEqual(await profile(), ['1833', 'X', null]);
  assert.deepStrictEqual(await holds(), []);

  // A row written while DKS Cloud answers the login check is seen by the guard.
  assert.strictEqual((await login({ boardModel: null, boardRevision: null })).status, 200);
  dks.onCheckLogin(() => dk.recordRelayHold(store, phone, 2, null, 'bob'));
  const seen = await login({ dksUser: 'otheruser', dksPassword: 'other-secret', boardModel: '1833', boardRevision: 'X' });
  dks.onCheckLogin(null);
  assert.strictEqual(seen.status, 409);
  assert.strictEqual(seen.body.error, dk.relayHoldRefusal([{ relay: 2, setBy: 'bob' }], await app.modules.context.effectiveRelayLabels(phone)));
  assert.deepStrictEqual(await profile(), [null, null, null]);
  assert.strictEqual((await dk.getGate(store, phone)).dksUser, GATE_A.dksUser);
}));

test('server: the gate\'s lock holds a gate whose lock key is empty', withServer(async ({ app, store, dks }) => {
  const phone = GATE_A.phoneNumber;
  await dk.createUser(store, { username: 'alice', ['pass' + 'word']: PW, createdBy: 'test', mustChangePassword: false });
  await dk.registerGate(store, GATE_A, 'alice');
  await dk.run(store, 'UPDATE managed_gates SET dks_user = $1 WHERE phone = $2', ['', phone]);
  const gate = { ...(await dk.getGate(store, phone)), role: 'admin', actor: 'alice' };
  assert.strictEqual(app.modules.jobs.lockKeyOf(gate), '');
  const calls = dks.relayCalls();

  let finish;
  const holding = app.modules.jobs.withAccount(gate, () => new Promise((resolve) => { finish = resolve; }));
  try {
    assert.strictEqual(app.modules.jobs.accountBusy(gate), true);
    await assert.rejects(app.modules.jobs.withAccount(gate, async () => 'ran'), (err) => err.status === 409 && err.message === RELAY_BUSY_TEXT);
    await assert.rejects(app.modules.jobs.pulseRelay(gate, 1, 2), (err) => err.status === 409 && err.message === RELAY_BUSY_TEXT);
  } finally { finish(); await holding; }
  assert.strictEqual(dks.relayCalls(), calls, 'no relay call was made');
  assert.strictEqual(app.modules.jobs.accountBusy(gate), false);
}));

test('server: a saved board profile is audited on every branch of Gate login, after the check job is claimed', withServer(async ({ app, store, call }) => {
  const phone = GATE_A.phoneNumber;
  const { login, profile, loginEvents } = await gateLoginAs(store, call, phone);
  await dk.setPrefs(store, phone, { alerts: { extraRecipients: [{ email: 'audit@example.org', categories: ['adminAudit'] }] } });
  const alerts = async () => Number((await dk.one(store, 'SELECT count(*) AS n FROM emails WHERE subject LIKE $1', ['%Gate board profile changed%'])).n);
  const PROFILE_EVENT = 'Changed the gate\'s board profile';

  // A profile-only save: changed: true, one event and one alert.
  const only = await login({ boardModel: '1835' });
  assert.deepStrictEqual([only.status, only.body.changed], [200, true]);
  assert.deepStrictEqual([await loginEvents(), await alerts()], [[PROFILE_EVENT], 1]);
  const same = await login({ boardModel: '1835' });
  assert.deepStrictEqual([same.status, same.body.changed], [200, false]);

  // The check job is refused as busy: the profile stays saved and is audited.
  const other = { ...GATE_A, phoneNumber: '5550199', dksUser: 'otheruser', connType: 'dks_cellular', role: 'admin', actor: 'alice' };
  let finish;
  const holding = app.modules.jobs.withAccount(other, () => new Promise((resolve) => { finish = resolve; }));
  let busy;
  try { busy = await login({ masterCode: '5678', dksUser: 'otheruser', dksPassword: 'other-secret', boardModel: '1837' }); } finally { finish(); await holding; }
  assert.strictEqual(busy.status, 409);
  assert.deepStrictEqual(await profile(), ['1837', null, null]);
  assert.deepStrictEqual([await loginEvents(), await alerts()], [[PROFILE_EVENT, PROFILE_EVENT], 2]);

  // The check job starts: it is already claimed when the profile's event is written.
  const query = store.db.query;
  let stateAtEvent;
  store.db.query = async (sql, params) => {
    if (/^INSERT INTO history/.test(sql) && String(params?.[2]).includes(PROFILE_EVENT)) stateAtEvent = app.modules.jobs.currentJob(phone).state;
    return query.call(store.db, sql, params);
  };
  let started;
  try { started = await login({ masterCode: '5678', boardModel: '1838' }); } finally { store.db.query = query; }
  assert.deepStrictEqual([started.status, started.body], [202, { checking: true }]);
  assert.strictEqual(stateAtEvent, 'running');
  assert.deepStrictEqual(await profile(), ['1838', null, null]);
  for (let i = 0; i < 200 && app.modules.jobs.currentJob(phone).state === 'running'; i += 1) await new Promise((r) => setTimeout(r, 25));
  assert.strictEqual(await alerts(), 3);
}, { email: { from: 'noreply@example.com' } }, { mailer: { sendMail: async () => {} } }));

test('server: a request that can start a hold is refused when the gate\'s connection changed after it read the gate', withServer(async ({ app, store, call, dks }) => {
  const phone = GATE_A.phoneNumber;
  const { cookie } = await gateLoginAs(store, call, phone);
  const relays = `/api/gates/${phone}/relays`;
  const busyText = 'A live relay check is running on this gate\'s DKS login. Try again in a moment.';
  const stale = { ...(await dk.getGate(store, phone)), role: 'admin', actor: 'alice' };
  const session = { user: 'alice', tokenHash: 'test-token' };
  await dk.updateGateLogin(store, phone, { masterCode: '9999' });
  const calls = dks.relayCalls();

  await assert.rejects(app.modules.jobs.pulseRelay(stale, 1, 2), (err) => err.status === 409 && err.message === busyText);
  await assert.rejects(app.modules.jobs.beginLocalSync(stale, session, 'relays'), (err) => err.status === 409 && err.message === busyText);
  assert.notStrictEqual(app.modules.jobs.currentJob(phone).state, 'running', 'no lease is left behind');
  assert.strictEqual(app.modules.jobs.accountBusy(stale), false);
  // A gate read that throws leaves no lease behind either.
  const query = store.db.query;
  store.db.query = async (sql, params) => {
    if (/^SELECT \* FROM managed_gates WHERE phone = \$1 AND verified = true$/.test(sql)) throw new Error('simulated read failure');
    return query.call(store.db, sql, params);
  };
  try {
    await assert.rejects(app.modules.jobs.beginLocalSync(stale, session, 'relays'), /simulated read failure/);
  } finally { store.db.query = query; }
  assert.notStrictEqual(app.modules.jobs.currentJob(phone).state, 'running');

  // PUT /relays given the gate before the change (the change is saved right after the route has read the gate).
  const raceRelays = async (body, change) => {
    let armed = true;
    store.db.query = async (sql, params) => {
      if (armed && /^SELECT \* FROM managed_gates WHERE phone = \$1 AND verified = true$/.test(sql)) {
        armed = false;
        const result = await query.call(store.db, sql, params);
        await change();
        return result;
      }
      return query.call(store.db, sql, params);
    };
    try { return await call('PUT', relays, { cookie, body }); } finally { store.db.query = query; }
  };
  const opened = await raceRelays({ '1': true, holdMinutes: 5 }, () => dk.updateGateLogin(store, phone, { masterCode: '1234' }));
  assert.deepStrictEqual([opened.status, opened.body.error], [409, busyText]);
  assert.strictEqual(dks.relayCalls(), calls, 'no board was contacted');
  assert.deepStrictEqual(await dk.listRelayHolds(store, phone), [], 'no row was written');
  // A release is never refused, and a hold after a profile-only save is not either.
  const released = await raceRelays({ '1': false }, () => dk.updateGateLogin(store, phone, { masterCode: '9999' }));
  assert.strictEqual(released.status, 200);
  const held = await raceRelays({ '1': true, holdMinutes: 5 }, () => dk.setGateBoardProfile(store, phone, { boardModel: '1835', boardRevision: null, memPlus: null }));
  assert.strictEqual(held.status, 200);
  assert.deepStrictEqual((await dk.listRelayHolds(store, phone)).map((h) => h.relay), [1]);
}));

test('relayHoldRefusal: one sentence per hold, then what to do', () => {
  assert.strictEqual(dk.relayHoldRefusal([{ relay: 1, setBy: 'alice' }, { relay: 4, setBy: dk.RELAY_HOLD_SEEN_ON_BOARD }], { 1: 'Main gate' }),
    'Main gate is recorded as held open (set by alice). Relay 4 is recorded as held open (seen held at the gate). '
    + 'Release it first. If it is not held any more, remove the record in Gate login.');
});

test('server: the default Buzz relay is the first openable one, and a present list is kept as filtered', withServer(async ({ store, call }) => {
  await dk.createUser(store, { username: 'alice', password: PW, createdBy: 'test', mustChangePassword: false });
  await dk.registerGate(store, { ...GATE_A, systemFamily: 'series4e', connType: 'im_server_modem', boardModel: '1818' }, 'alice');
  const cookie = await signIn(call, 'alice', PW);
  const save = (residentPortal) => call('PUT', `/api/gates/${GATE_A.phoneNumber}/prefs`, { cookie, body: { residentPortal } });
  const stored = async () => (await dk.getPrefs(store, GATE_A.phoneNumber)).residentPortal.buzzRelays;
  // The 1818 has no Relay 0: a stored [0] becomes [] on a pulse-seconds save, and Buzz offers no relay.
  await dk.setPrefs(store, GATE_A.phoneNumber, { residentPortal: { enabled: true, buzzRelays: [0] } });
  assert.strictEqual((await save({ pulseSeconds: 5 })).status, 200);
  assert.deepStrictEqual(await stored(), []);
  // An empty list stays empty when read without the openable list.
  assert.deepStrictEqual(dk.normalizeResidentPortalPrefs({ buzzRelays: [] }, 'series4e').buzzRelays, []);
  // With no buzzRelays key stored or sent, the default is the first openable relay.
  await dk.setPrefs(store, GATE_A.phoneNumber, { residentPortal: { enabled: true } });
  assert.strictEqual((await save({ pulseSeconds: 5 })).status, 200);
  assert.deepStrictEqual(await stored(), [1]);
  // A submitted relay that is not openable is dropped.
  assert.strictEqual((await save({ buzzRelays: [0, 2] })).status, 200);
  assert.deepStrictEqual(await stored(), [2]);
}));

test('server: pull archive dedupes identical pulls, diffs against working copy, and restores with History', withServer(async ({ store, call }) => {
  await dk.createUser(store, { username: 'alice', password: PW, createdBy: 'test', mustChangePassword: false });
  await dk.registerGate(store, GATE_A, 'alice');
  const gate = syntheticGate();
  const gateFiles = { 'names.bin': gate.names, 'phone.bin': gate.phone, 'cards.bin': gate.cards };
  await dk.applyPull(store, GATE_A.phoneNumber, gateFiles, 255);
  await dk.ensureCache(store, GATE_A.phoneNumber);
  const first = await dk.archivePull(store, GATE_A.phoneNumber, gateFiles, { actor: 'alice', mode: 255 });
  assert.ok(first && first.residentsCount === 2 && first.cardsCount === 2);
  // Identical bytes are skipped.
  assert.strictEqual(await dk.archivePull(store, GATE_A.phoneNumber, gateFiles, { actor: 'alice', mode: 255 }), null);
  const cookie = await signIn(call, 'alice', PW);
  assert.strictEqual((await call('PUT', `/api/gates/${GATE_A.phoneNumber}/residents/101`, { cookie, body: { name: 'Smith, Edited' } })).status, 200);
  const list = await call('GET', `/api/gates/${GATE_A.phoneNumber}/pull-archive`, { cookie });
  assert.strictEqual(list.status, 200);
  assert.strictEqual(list.body.pulls.length, 1);
  const diff = await call('GET', `/api/gates/${GATE_A.phoneNumber}/pull-archive/${first.id}/diff`, { cookie });
  assert.strictEqual(diff.status, 200);
  assert.ok(diff.body.changes.some((c) => c.key === '101' && c.fields.some((f) => f.from === 'Smith, Edited' && f.to === 'Smith, J')));
  const restored = await call('POST', `/api/gates/${GATE_A.phoneNumber}/pull-archive/${first.id}/restore`, { cookie, body: {} });
  assert.strictEqual(restored.status, 200);
  const after = await call('GET', `/api/gates/${GATE_A.phoneNumber}/residents/101`, { cookie });
  assert.strictEqual(after.body.name, 'Smith, J');
}));

test('buildAccessAudit finds dormant credentials, unknown cards, entry-code frequency, and traffic stats', withStore(async (store) => {
  await pullInto(store);
  await dk.ensureCache(store, PHONE);
  // Seed two transactions: card 00504 (belongs to 101 Smith, J) admitted, and unknown card 20000 admitted; 102 stays dormant.
  const bcd = (n) => parseInt(String(n), 16);
  const now = new Date();
  const makeRec = (type, cardNum, admit) => {
    const h = now.getHours() % 12 || 12;
    const b = Buffer.from([bcd(now.getMonth() + 1), bcd(now.getDate()), bcd(h) | (now.getHours() >= 12 ? 0x20 : 0) | (admit ? 0x40 : 0), bcd(now.getMinutes()), type, 0, 0, 0, 0xff, 0xff]);
    b.writeUInt16BE(cardNum, 5);
    return b;
  };
  await dk.mergeTransactions(store, PHONE, Buffer.concat([makeRec(2, 504, true), makeRec(2, 20000, true), makeRec(2, 20000, false)]), now);
  const audit = await dk.buildAccessAudit(store, PHONE, { days: 90, now: now.getTime() + 60000 });
  assert.ok(audit.dormant.some((d) => d.directoryCode === '102'), '102 has an entry code with no recent use');
  assert.ok(!audit.dormant.some((d) => d.directoryCode === '101'), '101 used card 00504 recently');
  assert.strictEqual(audit.unknownCards.length, 1);
  assert.deepStrictEqual([audit.unknownCards[0].cardNumber, audit.unknownCards[0].uses, audit.unknownCards[0].admits, audit.unknownCards[0].denies], ['20000', 2, 1, 1]);
  assert.strictEqual(audit.traffic.admits, 2);
  assert.strictEqual(audit.traffic.denies, 1);
}));

test('webhooks: SSRF URL blocking, HMAC-SHA256 signing, delivery, retry backoff, and cascade delete', withStore(async (store) => {
  assert.throws(() => dk.checkWebhookUrl('http://example.com/hook'), /https/);
  assert.throws(() => dk.checkWebhookUrl('https://127.0.0.1/hook'), /loopback/);
  assert.throws(() => dk.checkWebhookUrl('https://169.254.169.254/latest/meta-data'), /loopback/);
  const received = [];
  let failNext = true;
  const receiver = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      received.push({ headers: req.headers, body });
      res.statusCode = failNext ? 500 : 200;
      res.end('ok');
    });
  });
  await new Promise((r) => receiver.listen(0, '127.0.0.1', r));
  await dk.createUser(store, { username: 'alice', password: 'alice-password-123', createdBy: 't' });
  await dk.registerGate(store, GATE_A, 'alice');
  try {
    const url = `http://127.0.0.1:${receiver.address().port}/hook`;
    const { webhook, secret } = await dk.createWebhook(store, PHONE, { name: 'HA', url, events: ['relay.changed'] }, 'alice', true);
    assert.ok(secret.startsWith('whsec_'));
    assert.strictEqual(await dk.queueWebhookEvent(store, PHONE, 'pull.completed', {}), 0);
    assert.strictEqual(await dk.queueWebhookEvent(store, PHONE, 'relay.changed', { relay: 1 }), 1);
    const localFetch: typeof fetch = (u, init) => fetch(u, init);
    // Default fetch blocks loopback even on http:// (no SSRF bypass).
    assert.strictEqual((await dk.sendTestWebhook(store, PHONE, webhook.id)).ok, false);
    // First delivery fails (500) -> stays queued for retry.
    assert.deepStrictEqual(await dk.deliverQueuedWebhooks(store, { fetchFn: localFetch }), { sent: 0, failed: 1 });
    let deliveries = await dk.listWebhookDeliveries(store, PHONE);
    assert.deepStrictEqual([deliveries[0].status, deliveries[0].attempts, deliveries[0].lastStatus], ['queued', 1, 500]);
    // Second delivery succeeds (200) -> marked sent, valid HMAC signature.
    failNext = false;
    await dk.run(store, 'UPDATE webhook_deliveries SET next_try = now() - interval \'1 minute\'');
    assert.deepStrictEqual(await dk.deliverQueuedWebhooks(store, { fetchFn: localFetch }), { sent: 1, failed: 0 });
    deliveries = await dk.listWebhookDeliveries(store, PHONE);
    assert.strictEqual(deliveries[0].status, 'sent');
    const last = received[received.length - 1];
    assert.strictEqual(last.headers['x-doorking-event'], 'relay.changed');
    assert.strictEqual(last.headers['x-doorking-signature'], dk.signWebhookPayload(secret, String(last.headers['x-doorking-timestamp']), last.body));
    // Test ping works synchronously and delete cascades deliveries.
    assert.strictEqual((await dk.sendTestWebhook(store, PHONE, webhook.id, localFetch)).ok, true);
    await dk.deleteWebhook(store, PHONE, webhook.id);
    assert.deepStrictEqual(await dk.listWebhookDeliveries(store, PHONE), []);
  } finally {
    await new Promise((r) => receiver.close(r));
  }
}));

// Runs fn against the server's webhook module with a receiver that holds its first request until the test releases it.
function withHeldWebhook(fn) {
  return withServer(async ({ app, store }) => {
    const within = (p, ms) => Promise.race([p.then(() => true), new Promise((resolve) => { setTimeout(() => resolve(false), ms).unref(); })]);
    const received = [];
    let signalHeld;
    let release;
    const held = new Promise((resolve) => { signalHeld = resolve; });
    const released = new Promise((resolve) => { release = resolve; });
    const receiver = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', async () => {
        if (!received.length) { signalHeld(); await released; }
        received.push(JSON.parse(body).data.n);
        res.end('ok');
      });
    });
    await new Promise((r) => receiver.listen(0, '127.0.0.1', r));
    // The server delivers with the global fetch, which refuses loopback; this public literal is rewritten to the receiver.
    const hookUrl = 'https://8.8.8.8/doorking-test-hook';
    const realFetch = globalThis.fetch;
    globalThis.fetch = (input, init) => realFetch(String(input) === hookUrl ? `http://127.0.0.1:${receiver.address().port}/hook` : input, init);
    try {
      await dk.createUser(store, { username: 'alice', password: PW, createdBy: 't' });
      await dk.registerGate(store, GATE_A, 'alice');
      await dk.createWebhook(store, PHONE, { name: 'HA', url: hookUrl, events: ['relay.changed'] }, 'alice', true);
      await app.modules.webhooks.webhooksIdle();
      await fn({ store, webhooks: app.modules.webhooks, received, held, release, within });
    } finally {
      globalThis.fetch = realFetch;
      release();
      await new Promise((r) => receiver.close(r));
    }
  });
}

test('webhooks: an event queued while a delivery batch is running goes out in a further batch straight after it, and webhooksIdle waits for that batch', withHeldWebhook(async ({ store, webhooks, received, held, release, within }) => {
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
  assert.deepStrictEqual((await dk.listWebhookDeliveries(store, PHONE)).map((d) => d.status), ['sent', 'sent']);
}));

test('webhooks: when the delivery batch running fails, an event queued during it still goes out straight after, and the runner then stops', withHeldWebhook(async ({ store, webhooks, received, held, release, within }) => {
  const { emitWebhook, deliverWebhooks, webhooksIdle } = webhooks;
  // Recording the first delivery as sent fails once, so the batch that delivered it throws.
  await store.pool.query('CREATE SEQUENCE fail_once');
  await store.pool.query(`CREATE FUNCTION fail_once() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.status = 'sent' AND nextval('fail_once') = 1 THEN RAISE EXCEPTION 'outbox write failed'; END IF;
      RETURN NEW;
    END $$`);
  await store.pool.query('CREATE TRIGGER fail_once BEFORE UPDATE ON webhook_deliveries FOR EACH ROW EXECUTE FUNCTION fail_once()');
  emitWebhook(PHONE, 'relay.changed', { n: 1 });
  assert.ok(await within(held, 6000), 'the first webhook was not picked up');
  assert.strictEqual(await dk.queueWebhookEvent(store, PHONE, 'relay.changed', { n: 2 }), 1);
  deliverWebhooks();
  const idle = webhooksIdle();
  release();
  assert.ok(await within(idle, 6000), 'webhook delivery did not settle');
  // The first delivery is still queued after the failed batch, so the next batch delivers it again.
  assert.deepStrictEqual(received, [1, 1, 2]);
  assert.deepStrictEqual((await dk.listWebhookDeliveries(store, PHONE)).map((d) => d.status), ['sent', 'sent']);
}));

test('server: editor role edits working copy + bulk/import, but cannot send, control relays, or manage users', withServer(async ({ store, call }) => {
  await dk.createUser(store, { username: 'alice', password: PW, createdBy: 'test', mustChangePassword: false });
  await dk.createUser(store, { username: 'eddie', password: PW, createdBy: 'alice', mustChangePassword: false });
  await dk.registerGate(store, GATE_A, 'alice');
  await dk.grantAccess(store, GATE_A.phoneNumber, 'eddie', 'editor', 'alice');
  await pullInto(store);
  await dk.ensureCache(store, GATE_A.phoneNumber);
  const edCookie = await signIn(call, 'eddie', PW);
  // Editor can edit working copy, run bulk updates, and preview/apply CSV import.
  assert.strictEqual((await call('PUT', `/api/gates/${GATE_A.phoneNumber}/residents/101`, { cookie: edCookie, body: { name: 'Smith, Ed' } })).status, 200);
  const bulk = await call('POST', `/api/gates/${GATE_A.phoneNumber}/residents/bulk`, { cookie: edCookie, body: { action: 'setSecurityLevel', codes: ['101', '102'], securityLevel: 5 } });
  assert.strictEqual(bulk.status, 200);
  assert.strictEqual(bulk.body.count, 2);
  const preview = await call('POST', `/api/gates/${GATE_A.phoneNumber}/residents/import`, {
    cookie: edCookie,
    body: { dryRun: true, rows: [{ directoryCode: '101', name: 'Smith, Imported' }, { directoryCode: '104', name: 'New Person', phone: '5550104', areaCode: '214' }] },
  });
  assert.strictEqual(preview.status, 200);
  assert.deepStrictEqual([preview.body.added, preview.body.updated, preview.body.errors.length], [1, 1, 0]);
  // dryRun did not save.
  assert.strictEqual((await call('GET', `/api/gates/${GATE_A.phoneNumber}/residents/101`, { cookie: edCookie })).body.name, 'Smith, Ed');
  // Apply import saves both in one History entry.
  const applied = await call('POST', `/api/gates/${GATE_A.phoneNumber}/residents/import`, {
    cookie: edCookie,
    body: { rows: [{ directoryCode: '101', name: 'Smith, Imported' }, { directoryCode: '104', name: 'New Person', phone: '5550104', areaCode: '214' }] },
  });
  assert.strictEqual(applied.status, 200);
  assert.strictEqual((await call('GET', `/api/gates/${GATE_A.phoneNumber}/residents/104`, { cookie: edCookie })).body.name, 'New Person');
  // Editor CANNOT send to gate, control live relays, download raw files, or manage gate users.
  assert.strictEqual((await call('POST', `/api/gates/${GATE_A.phoneNumber}/send`, { cookie: edCookie, body: { confirm: true } })).status, 403);
  assert.strictEqual((await call('PUT', `/api/gates/${GATE_A.phoneNumber}/relays`, { cookie: edCookie, body: { '1': true } })).status, 403);
  assert.strictEqual((await call('GET', `/api/gates/${GATE_A.phoneNumber}/users`, { cookie: edCookie })).status, 403);
}));

test('server: sign-in, wrong passwords limited, and pages need a session', withServer(async ({ store, call }) => {
  await dk.createUser(store, { username: 'alice', password: PW, createdBy: 'test', mustChangePassword: false });
  assert.strictEqual((await call('GET', '/api/me')).status, 401);
  const cookie = await signIn(call, 'alice', PW);
  assert.strictEqual((await call('GET', '/api/me', { cookie })).body.username, 'alice');
  for (let i = 0; i < 5; i++) assert.strictEqual((await call('POST', '/api/session', { body: { user: 'alice', password: 'wrong password here' } })).status, 401);
  const blocked = await call('POST', '/api/session', { body: { user: 'alice', password: PW } });
  assert.strictEqual(blocked.status, 429);
  assert.strictEqual((await call('GET', '/api/gates/%E0', { cookie })).status, 400);
}));

test('server: simultaneous wrong sign-ins cannot burst past the rate limit', withServer(async ({ store, call }) => {
  await dk.createUser(store, { username: 'bob', password: PW, createdBy: 'test', mustChangePassword: false });
  const results = await Promise.all(Array.from({ length: 10 }, () => call('POST', '/api/session', { body: { user: 'bob', password: 'wrong password here' } })));
  assert.strictEqual(results.filter((r) => r.status === 401).length, 5);
  assert.strictEqual(results.filter((r) => r.status === 429).length, 5);
}));

test('server: changing your own password needs the current one, and a different new one', withServer(async ({ store, call }) => {
  await dk.createUser(store, { username: 'alice', password: PW, createdBy: 'test', mustChangePassword: false });
  const cookie = await signIn(call, 'alice', PW);
  const change = (current, password) => call('PUT', '/api/me/password', { cookie, body: { current, password } });
  assert.strictEqual((await change('wrong password here', NEW_PW)).status, 403);
  assert.match((await change(PW, PW)).body.error, /different/);
  assert.strictEqual((await change(PW, NEW_PW)).status, 200);
  assert.ok(await dk.authenticate(store, 'alice', NEW_PW));
}));

test('server: an API key reaches only its own gate, never the web-only routes; sends need a passkey confirmation', withServer(async ({ store, call }) => {
  await dk.createUser(store, { username: 'alice', password: PW, createdBy: 'test', mustChangePassword: false });
  await dk.registerGate(store, GATE_A, 'alice');
  await dk.registerGate(store, { ...GATE_A, phoneNumber: '5550111' }, 'alice');
  const { key } = await dk.createApiKey(store, GATE_A.phoneNumber, { name: 'script', role: 'admin' }, 'alice');
  assert.strictEqual((await call('GET', `/api/gates/${GATE_A.phoneNumber}/prefs`, { key })).status, 200);
  assert.strictEqual((await call('GET', '/api/gates/5550111/prefs', { key })).status, 403);
  assert.strictEqual((await call('GET', `/api/gates/${GATE_A.phoneNumber}/users`, { key })).status, 403);
  assert.strictEqual((await call('GET', `/api/gates/${GATE_A.phoneNumber}/prefs`, { key: 'dkg_000000000000_nope' })).status, 401);
  const cookie = await signIn(call, 'alice', PW);
  const send = await call('POST', `/api/gates/${GATE_A.phoneNumber}/send`, { cookie, body: {} });
  assert.strictEqual(send.status, 403);
  assert.strictEqual(send.body.stepUp, true);
}));

test('server: stop() refuses new requests and waits for the running gate connection', withServer(async ({ app, store, call, dks }) => {
  await dk.createUser(store, { username: 'alice', password: PW, createdBy: 'test', mustChangePassword: false });
  await dk.registerGate(store, GATE_A, 'alice');
  const cookie = await signIn(call, 'alice', PW);
  dks.hold(800);
  assert.strictEqual((await call('POST', `/api/gates/${GATE_A.phoneNumber}/pull`, { cookie, body: { what: 'transactions' } })).status, 202);
  const started = Date.now();
  const stopping = app.stop('test');
  assert.strictEqual((await call('GET', `/api/gates/${GATE_A.phoneNumber}/job`, { cookie }).catch(() => ({ status: 503 }))).status, 503);
  await stopping;
  assert.ok(Date.now() - started >= 500, 'stop() returned before the gate connection ended');
}));

test('server: one gate connection at a time per DKS account; gates on other accounts run at the same time', withServer(async ({ store, call, dks }) => {
  await dk.createUser(store, { username: 'alice', password: PW, createdBy: 'test', mustChangePassword: false });
  await dk.registerGate(store, GATE_A, 'alice');
  await dk.registerGate(store, { ...GATE_A, phoneNumber: '5550111', dksUser: 'otheruser' }, 'alice');
  await dk.registerGate(store, { ...GATE_A, phoneNumber: '5550122', dksUser: 'DKSUser' }, 'alice'); // the same login as GATE_A
  const cookie = await signIn(call, 'alice', PW);
  dks.hold(800);
  const pull = (phone) => call('POST', `/api/gates/${phone}/pull`, { cookie, body: { what: 'transactions' } });
  assert.strictEqual((await pull(GATE_A.phoneNumber)).status, 202);
  assert.strictEqual((await pull('5550111')).status, 202, 'another DKS account is not blocked');
  const same = await pull('5550122');
  assert.strictEqual(same.status, 409);
  assert.match(same.body.error, /same DKS login/);
  assert.strictEqual((await call('GET', '/api/gates/5550122/job', { cookie })).body.busyElsewhere, true);
  assert.strictEqual((await call('GET', '/api/gates/5550122/relays', { cookie })).status, 409, 'relay calls wait for the account too');
  const job = (await call('GET', `/api/gates/${GATE_A.phoneNumber}/job`, { cookie })).body;
  assert.strictEqual(job.state, 'running');
  assert.strictEqual(job.account, undefined, 'the DKS login is not shown');
  assert.strictEqual((await call('GET', '/api/gates/5550111/job', { cookie })).body.state, 'running');
  // The gate's DKS login changed while its pull runs: the gate itself is still busy.
  await dk.updateGateLogin(store, GATE_A.phoneNumber, { dksUser: 'newlogin', dksPassword: 'pw' });
  assert.strictEqual((await pull(GATE_A.phoneNumber)).status, 409);
}));

test('server: a gate\'s stored data is not deleted while its connection runs', withServer(async ({ store, call, dks }) => {
  await dk.createUser(store, { username: 'alice', password: PW, createdBy: 'test', mustChangePassword: false });
  await dk.registerGate(store, GATE_A, 'alice');
  const cookie = `sid=${await dk.createSession(store, 'alice', { strong: true })}`; // just confirmed with a passkey
  dks.hold(800);
  assert.strictEqual((await call('POST', `/api/gates/${GATE_A.phoneNumber}/pull`, { cookie, body: { what: 'transactions' } })).status, 202);
  const refused = await call('POST', `/api/gates/${GATE_A.phoneNumber}/delete-data`, { cookie, body: { confirm: true } });
  assert.strictEqual(refused.status, 409);
  assert.ok(await dk.gateExists(store, GATE_A.phoneNumber));
}));

test('server: the gate-add window shows the newest add of the user', withServer(async ({ store, call, dks }) => {
  await dk.createUser(store, { username: 'alice', password: PW, createdBy: 'test', mustChangePassword: false });
  const cookie = await signIn(call, 'alice', PW);
  dks.hold(100);
  const add = (phoneNumber) => call('POST', '/api/gates', { cookie, body: { phoneNumber, masterCode: '1234', dksUser: 'u', dksPassword: 'p' } });
  const settled = async () => { while ((await call('GET', '/api/gate-add', { cookie })).body.job?.state === 'running') await new Promise((r) => setTimeout(r, 50)); };
  for (const phone of ['5550111', '5550122']) {
    assert.strictEqual((await add(phone)).status, 202);
    await settled();
  }
  dks.hold(800);
  assert.strictEqual((await add('5550111')).status, 202);
  const { job } = (await call('GET', '/api/gate-add', { cookie })).body;
  assert.deepStrictEqual([job.phoneNumber, job.state, job.account], ['5550111', 'running', undefined]);
}));

test('server: saved videos: byte ranges, a cancelled request closes the file, a missing file is a 404', withServer(async ({ app, store, call, media }) => {
  await dk.createUser(store, { username: 'alice', password: PW, createdBy: 'test', mustChangePassword: false });
  await dk.registerGate(store, GATE_A, 'alice');
  const cookie = await signIn(call, 'alice', PW);
  const folder = path.join(media, GATE_A.phoneNumber, 'snapshots', '20261019-0955');
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, 'ch1.mp4'), Buffer.alloc(4 << 20, 7));
  fs.writeFileSync(path.join(folder, 'ch1-00.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  const jpg = await call('GET', `/api/gates/${GATE_A.phoneNumber}/snapshots/20261019-0955/ch1-00.jpg`, { cookie });
  assert.strictEqual(jpg.status, 200);
  const missingJpg = await call('GET', `/api/gates/${GATE_A.phoneNumber}/snapshots/20261019-0955/ch9-00.jpg`, { cookie });
  assert.deepStrictEqual([missingJpg.status, missingJpg.body], [404, { error: 'Snapshot not found' }]);
  const get = (range, { cancel = false } = {}) => new Promise((resolve, reject) => {
    const req = http.get({ agent: false, host: '127.0.0.1', port: app.port(), path: `/api/gates/${GATE_A.phoneNumber}/snapshots/20261019-0955/ch1.mp4`,
      headers: { Cookie: cookie, ...(range && { Range: range }) } }, (res) => {
      if (cancel) { res.once('data', () => { req.destroy(); resolve({ status: res.statusCode }); }); return; }
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, range: res.headers['content-range'], length: Buffer.concat(chunks).length }));
    });
    req.on('error', reject);
  });
  assert.deepStrictEqual(await get('bytes=10-19'), { status: 206, range: `bytes 10-19/${4 << 20}`, length: 10 });
  assert.strictEqual((await get('bytes=99999999-')).status, 416);
  const open = () => fs.readdirSync('/proc/self/fd').filter((fd) => { try { return fs.readlinkSync(`/proc/self/fd/${fd}`).endsWith('ch1.mp4'); } catch { return false; } }).length;
  await get('', { cancel: true });
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.strictEqual(open(), 0, 'the file is closed once the browser cancels');
  fs.rmSync(folder, { recursive: true });
  assert.strictEqual((await get('bytes=0-9')).status, 404);
}));

test('server: stop() returns promptly even with a paused video download open', withServer(async ({ app, store, call, media }) => {
  await dk.createUser(store, { username: 'alice', password: PW, createdBy: 'test', mustChangePassword: false });
  await dk.registerGate(store, GATE_A, 'alice');
  const cookie = await signIn(call, 'alice', PW);
  const folder = path.join(media, GATE_A.phoneNumber, 'snapshots', '20261019-0955');
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, 'ch1.mp4'), Buffer.alloc(16 << 20, 7));
  const sock = net.connect(app.port(), '127.0.0.1');
  sock.write(`GET /api/gates/${GATE_A.phoneNumber}/snapshots/20261019-0955/ch1.mp4 HTTP/1.1\r\nHost: 127.0.0.1:${app.port()}\r\nCookie: ${cookie}\r\n\r\n`);
  await new Promise((resolve) => sock.once('data', resolve));
  sock.pause();
  const started = Date.now();
  await app.stop('test');
  sock.destroy();
  assert.ok(Date.now() - started < 2000, `stop() took ${Date.now() - started} ms with a paused stream`);
}));

test('DksCloudClient: builds escaped SOAP envelopes and parses normal, empty, entity, CDATA and fault replies', async () => {
  let reply = '';
  let status = 200;
  let lastBody = '';
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      lastBody = Buffer.concat(chunks).toString('utf8');
      res.statusCode = status;
      res.end(reply);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/DkWebService.asmx`;
  const env = (inner) => `<?xml version="1.0" encoding="utf-8"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body>${inner}</soap:Body></soap:Envelope>`;
  const client = new dk.DksCloudClient({ url });
  try {
    reply = env('<CheckLoginResponse xmlns="http://offbyone.org/DkRemoteModemWebService"><CheckLoginResult>OK</CheckLoginResult></CheckLoginResponse>');
    assert.strictEqual(await client.checkLogin('a&b<c>', '"p\'w"'), 'OK');
    assert.ok(lastBody.includes('<UserID>a&amp;b&lt;c&gt;</UserID>'));
    assert.ok(lastBody.includes('<password>&quot;p&apos;w&quot;</password>'));

    reply = env('<GetSessionStatusResponse><GetSessionStatusResult>a &amp; b &lt;c&gt; line&#xD;\n2</GetSessionStatusResult></GetSessionStatusResponse>');
    assert.strictEqual(await client.getSessionStatus('s1'), 'a & b <c> line\r\n2');

    reply = env('<GetSessionStatusResponse><GetSessionStatusResult /></GetSessionStatusResponse>');
    assert.strictEqual(await client.getSessionStatus('s1'), '');

    reply = env('<GetSessionStatusResponse><GetSessionStatusResult><![CDATA[00012 & <b>]]></GetSessionStatusResult></GetSessionStatusResponse>');
    assert.strictEqual(await client.getSessionStatus('s1'), '00012 & <b>');

    status = 500;
    reply = env('<soap:Fault><faultstring>Bad &amp; broken</faultstring></soap:Fault>');
    await assert.rejects(() => client.getSessionStatus('s1'), /SOAP fault: Bad & broken/);

    status = 502;
    reply = '<html><body><h1>502 Bad Gateway</h1><p>truncated';
    await assert.rejects(() => client.getSessionStatus('s1'), /HTTP 502/);

    status = 200;
    reply = '<!DOCTYPE foo [<!ENTITY xxe "pwned">]><GetSessionStatusResult>&xxe;</GetSessionStatusResult>';
    await assert.rejects(() => client.getSessionStatus('s1'), /DOCTYPE/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('server: a wrong first-account setup code is refused, whatever its characters', withServer(async ({ call }) => {
  for (const setupCode of ['0123456789', 'é'.repeat(10), '']) {
    const reply = await call('POST', '/api/setup', { body: { setupCode, username: 'alice', password: PW } });
    assert.strictEqual(reply.status, 403, `${setupCode}: ${JSON.stringify(reply.body)}`);
  }
}));

test('server: two gates added at once on the same DKS login: one starts, the other waits', withServer(async ({ store, call, dks }) => {
  await dk.createUser(store, { username: 'alice', password: PW, createdBy: 'test', mustChangePassword: false });
  const cookie = await signIn(call, 'alice', PW);
  dks.hold(300);
  const add = (phoneNumber) => call('POST', '/api/gates', { cookie, body: { phoneNumber, masterCode: '1234', dksUser: 'u', dksPassword: 'p' } });
  const replies = await Promise.all([add('5550111'), add('5550122')]);
  assert.deepStrictEqual(replies.map((reply) => reply.status).sort(), [202, 409]);
}));

test('server: POST /api/gates failed add cleans up pending row + prefs before reporting failed, allowing immediate retry', withServer(async ({ store, call, dks }) => {
  await dk.createUser(store, { username: 'alice', ['pass' + 'word']: PW, createdBy: 'test', mustChangePassword: false });
  const cookie = await signIn(call, 'alice', PW);
  dks.hold(100);
  const body = { phoneNumber: '5550177', masterCode: '1234', dksUser: 'u', dksPassword: 'p', gateConfig: { siteName: 'Retry Site' } };
  assert.strictEqual((await call('POST', '/api/gates', { cookie, body })).status, 202);

  // While running, the staged row is invisible to GET /api/gates.
  assert.deepStrictEqual((await call('GET', '/api/gates', { cookie })).body.gates, []);

  // Poll GET /api/gate-add until it leaves 'running'; the very first non-running reply must already have cleaned up.
  let job;
  for (;;) {
    job = (await call('GET', '/api/gate-add', { cookie })).body.job;
    if (job.state !== 'running') break;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.strictEqual(job.state, 'failed');
  assert.strictEqual((await dk.all(store, 'SELECT 1 FROM managed_gates WHERE phone = $1', ['5550177'])).length, 0);
  assert.deepStrictEqual(await dk.getPrefs(store, '5550177'), {});

  // Immediate retry succeeds cleanly with 202.
  assert.strictEqual((await call('POST', '/api/gates', { cookie, body })).status, 202);
  while ((await call('GET', '/api/gate-add', { cookie })).body.job?.state === 'running') {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.strictEqual((await dk.all(store, 'SELECT 1 FROM managed_gates WHERE phone = $1', ['5550177'])).length, 0);
}));

test('server: POST /api/gates successful add passes FKs, confirms verified = true, grants admin, and is immediately visible on done', withServer(async ({ store, call, dks }) => {
  await dk.createUser(store, { username: 'alice', ['pass' + 'word']: PW, createdBy: 'test', mustChangePassword: false });
  const cookie = await signIn(call, 'alice', PW);
  const syn = syntheticGate();
  dks.setResidentFiles({ 'names.bin': syn.names, 'phone.bin': syn.phone, 'cards.bin': syn.cards });
  dks.hold(80);
  const body = { phoneNumber: '5550188', masterCode: '1234', dksUser: 'u', dksPassword: 'p', gateConfig: { siteName: 'Oak Ridge' } };
  assert.strictEqual((await call('POST', '/api/gates', { cookie, body })).status, 202);

  let job;
  for (;;) {
    job = (await call('GET', '/api/gate-add', { cookie })).body.job;
    if (job.state !== 'running') break;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.strictEqual(job.state, 'done', JSON.stringify(job));
  assert.ok(job.finishedAt);

  // Immediately visible to GET /api/gates and readers, with verified = true, admin role, and staged prefs + working data preserved.
  const list = await call('GET', '/api/gates', { cookie });
  assert.strictEqual(list.status, 200);
  assert.deepStrictEqual(list.body.gates.map((g) => [g.phoneNumber, g.role]), [['5550188', 'admin']]);
  assert.strictEqual((await dk.one<{ verified: boolean }>(store, 'SELECT verified FROM managed_gates WHERE phone = $1', ['5550188']))!.verified, true);
  assert.strictEqual((await dk.getPrefs(store, '5550188')).gateConfig.siteName, 'Oak Ridge');
  assert.strictEqual((await dk.all(store, 'SELECT 1 FROM gate_residents WHERE phone = $1', ['5550188'])).length, 3);
  assert.strictEqual((await dk.all(store, 'SELECT 1 FROM gate_pull_archive WHERE phone = $1', ['5550188'])).length, 1);
}));

test('server: scheduled transfers queue per DKS account', withServer(async ({ app, store, call, dks }) => {
  await dk.createUser(store, { username: 'alice', password: PW, createdBy: 'test', mustChangePassword: false });
  const gates = [GATE_A.phoneNumber, '5550111', '5550122'];
  await dk.registerGate(store, GATE_A, 'alice');
  await dk.registerGate(store, { ...GATE_A, phoneNumber: gates[1], dksUser: 'otheruser' }, 'alice');
  await dk.registerGate(store, { ...GATE_A, phoneNumber: gates[2] }, 'alice'); // the same login as GATE_A
  const keys = [];
  for (const phone of gates) keys.push((await dk.createApiKey(store, phone, { name: 'script', role: 'admin' }, 'alice')).key);
  dks.hold(800);
  const ids = [];
  for (const phone of gates) ids.push((await dk.saveSchedule(store, phone, 'alice', { days: [0], time: '03:00', actions: ['transactions'], enabled: false })).id);
  // Queued at the same moment (as due schedules are): the two on one login (either may go first) run one after the other.
  const schedules = await Promise.all(gates.map((phone, i) => dk.getSchedule(store, phone, ids[i])));
  assert.deepStrictEqual(await Promise.all(schedules.map((schedule) => app.modules.jobs.queueSchedule(schedule, true))), [true, true, true]);
  await new Promise((r) => setTimeout(r, 200));
  const states = async () => Promise.all(gates.map(async (phone, i) => (await call('GET', `/api/gates/${phone}/job`, { key: keys[i] })).body.state));
  const first = await states();
  assert.strictEqual(first[1], 'running', 'another DKS login runs at the same time');
  assert.deepStrictEqual([first[0], first[2]].sort(), ['idle', 'running'], 'one of the two on the same DKS login waits');
  const waiting = first[0] === 'idle' ? 0 : 2;
  assert.strictEqual((await dk.getSchedule(store, gates[waiting], ids[waiting])).lastRun, null, 'it waits: it did not run (and fail as busy)');
  // Both are known as queued or running: Run now again starts neither a second time.
  assert.deepStrictEqual(await Promise.all(schedules.map((schedule) => app.modules.jobs.queueSchedule(schedule, true))), [false, false, false]);
  // Deleted while it waits: it doesn't run.
  assert.strictEqual((await call('DELETE', `/api/gates/${gates[waiting]}/schedules/${ids[waiting]}`, { key: keys[waiting] })).status, 200);
  await new Promise((r) => setTimeout(r, 1500));
  assert.strictEqual((await states())[waiting], 'idle');
}));

// Headless API no longer serves static SPA files (handled by web-ui/ behind Caddy/Ingress).

test('server: a passkey is saved without the password only for the first one, right after signing in', withServer(async ({ app, store, call }) => {
  await dk.createUser(store, { username: 'alice', password: PW, createdBy: 'test', mustChangePassword: false });
  const host = `localhost:${app.port()}`;
  const signInOn = async () => (await call('POST', '/api/session', { host, body: { user: 'alice', password: PW } })).cookie;
  const autoOptions = (cookie) => call('POST', '/api/me/passkeys/options', { host, cookie, body: { auto: true } });
  const fresh = await autoOptions(await signInOn());
  assert.strictEqual(fresh.status, 200, JSON.stringify(fresh.body));
  assert.strictEqual(fresh.body.authenticatorSelection.userVerification, 'preferred');
  const cookie = await signInOn();
  await store.db.query("UPDATE sessions SET created_at = now() - interval '3 minutes' WHERE username = 'alice'");
  assert.strictEqual((await autoOptions(cookie)).status, 409, 'signed in more than 2 minutes ago');
  const now = await signInOn();
  const key = softAuthenticator();
  const options = (await autoOptions(now)).body;
  const added = await call('POST', '/api/me/passkeys', { host, cookie: now, body: { auto: true, name: 'Saved', response: key.register(options, `http://${host}`, { uv: false }) } });
  assert.strictEqual(added.status, 201, JSON.stringify(added.body));
  assert.strictEqual((await autoOptions(now)).status, 409, 'the account has a passkey now');
}));

test('passkey approvals: one code per account, for 10 minutes', () => {
  const approvals = new dk.PasskeyApprovals();
  const first = approvals.create('ann', 0).code;
  const { code } = approvals.create('ann', 0);
  assert.strictEqual(approvals.accepts('ann', first, 1), first === code, 'a new code replaces the old one');
  assert.strictEqual(approvals.accepts('bob', code, 1), false, 'only for its own account');
  assert.strictEqual(approvals.accepts('ann', code, dk.APPROVAL_MS), true);
  assert.strictEqual(approvals.accepts('ann', code, dk.APPROVAL_MS + 1), false, 'expired');
});

test('server: a device signed in with a passkey approves another device to add one', withServer(async ({ app, store, call }) => {
  await dk.createUser(store, { username: 'alice', password: PW, createdBy: 'test', mustChangePassword: false });
  const host = `localhost:${app.port()}`;
  const origin = `http://${host}`;
  const laptop = softAuthenticator();
  const rp = { rpID: 'localhost', origin, challenges: new dk.PasskeyChallenges() };
  await dk.addPasskey(store, 'alice', laptop.register(await dk.registrationOptions(store, 'alice', rp), origin), 'Laptop', rp);
  // The laptop signs in with its passkey (a confirmed session) and creates a code.
  const signInOptions = (await call('POST', '/api/passkey/options', { host, body: {} })).body;
  const laptopCookie = (await call('POST', '/api/passkey/session', { host, body: { response: laptop.signIn(signInOptions, 1, origin) } })).cookie;
  const approval = await call('POST', '/api/me/passkeys/approval', { host, cookie: laptopCookie, body: {} });
  assert.strictEqual(approval.status, 201, JSON.stringify(approval.body));
  assert.match(approval.body.code, /^[A-HJKMNP-Z2-9]{8}$/);
  // The phone signs in with the password: without the code it must confirm with a passkey it doesn't have.
  const phoneCookie = (await call('POST', '/api/session', { host, body: { user: 'alice', password: PW } })).cookie;
  const options = (body) => call('POST', '/api/me/passkeys/options', { host, cookie: phoneCookie, body });
  assert.strictEqual((await options({})).body.stepUp, true);
  assert.strictEqual((await options({ approval: 'WRONGCOD' })).status, 403);
  const typed = `${approval.body.code.slice(0, 4).toLowerCase()}-${approval.body.code.slice(4)}`; // as typed: case and dash ignored
  const phone = softAuthenticator();
  const allowed = await options({ approval: typed });
  assert.strictEqual(allowed.status, 200, JSON.stringify(allowed.body));
  assert.strictEqual((await call('POST', '/api/me/passkeys', { host, cookie: phoneCookie, body: { name: 'Phone', response: phone.register(allowed.body, origin) } })).status, 201);
  assert.strictEqual((await options({ approval: approval.body.code })).status, 403, 'used up once a passkey was added');
  // Five wrong codes drop a code.
  const second = (await call('POST', '/api/me/passkeys/approval', { host, cookie: laptopCookie, body: {} })).body.code;
  for (let i = 0; i < 5; i++) await options({ approval: 'WRONGCOD' });
  assert.strictEqual((await options({ approval: second })).status, 403);
}));

// --- Single sign-on (OpenID Connect) ---

// A minimal OpenID provider on localhost: discovery, signing key, and a token endpoint that checks PKCE and the client
// secret and signs the ID token (RS256) with the flow's nonce. authorize(url, claims) answers an authorization request
// like a signed-in user would; the result is the callback's query.
async function mockProvider(issuerPath = '/oidc') {
  const http = await import('node:http');
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' };
  const codes = new Map();
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const sign = (claims) => {
    const head = `${b64({ alg: 'RS256', kid: 'k1', typ: 'JWT' })}.${b64(claims)}`;
    return `${head}.${crypto.sign('sha256', Buffer.from(head), privateKey).toString('base64url')}`;
  };
  let issuer = '';
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const json = (o, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (url.pathname.endsWith('/.well-known/openid-configuration')) {
      return json({ issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/jwks`,
        response_types_supported: ['code'], subject_types_supported: ['public'], id_token_signing_alg_values_supported: ['RS256'],
        token_endpoint_auth_methods_supported: ['client_secret_post'], code_challenge_methods_supported: ['S256'] });
    }
    if (url.pathname.endsWith('/jwks')) return json({ keys: [jwk] });
    if (url.pathname.endsWith('/token')) {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const f = new URLSearchParams(body);
        const c = codes.get(f.get('code'));
        codes.delete(f.get('code'));
        if (!c || f.get('client_secret') !== 'shh' || f.get('redirect_uri') !== c.redirectUri
          || crypto.createHash('sha256').update(f.get('code_verifier') || '').digest('base64url') !== c.challenge) return json({ error: 'invalid_grant' }, 400);
        const now = Math.floor(Date.now() / 1000);
        json({ access_token: 'at', token_type: 'Bearer', expires_in: 300,
          id_token: sign({ iss: issuer, aud: 'app-id', iat: now, exp: now + 300, nonce: c.nonce, ...c.claims }) });
      });
      return undefined;
    }
    return json({ error: 'not found' }, 404);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  issuer = `http://127.0.0.1:${server.address().port}${issuerPath}`;
  const authorize = (url, claims, { nonce } = {}) => {
    const q = new URL(url).searchParams;
    const code = crypto.randomBytes(8).toString('hex');
    codes.set(code, { claims, nonce: nonce ?? q.get('nonce'), challenge: q.get('code_challenge'), redirectUri: q.get('redirect_uri') });
    return new URLSearchParams({ code, state: q.get('state') });
  };
  return { issuer, authorize, close: () => server.close() };
}
const provider = (over = {}) => ({ id: 'g-00000001', name: 'Work', issuer: 'https://login.example.com/tenant/v2.0', clientId: 'app-id',
  clientSecret: 'shh', allowedDomains: ['example.com'], autoCreate: false, passwords: true, maxAgeHours: 0, scopePhone: PHONE, ...over });
const ssoResult = (claims, over = {}) => ({ mode: 'signin', identity: dk.claimsOf({ email_verified: true, ...claims }), ...over });

test('config: sso and extraPublicHosts are rejected; PG* env, PUBLIC_IP, internalHosts, and customDomains are validated', withDir(async (dir) => {
  const file = path.join(dir, 'config.json');
  const write = (o) => fs.writeFileSync(file, JSON.stringify(o), { mode: 0o600 });
  write({ sso: { providers: [] } });
  assert.throws(() => dk.loadConfig({ file, env: {}, args: [] }), /unknown section "sso"/);

  write({ server: { extraPublicHosts: ['alt.example.com'] } });
  assert.throws(() => dk.loadConfig({ file, env: {}, args: [] }), /unknown setting "server\.extraPublicHosts"/);

  write({ server: { publicHost: 'Hub.Example.COM.' } });
  const c = dk.loadConfig({ file, env: {}, args: [] });
  assert.deepStrictEqual(c.server.internalHosts, []);
  assert.deepStrictEqual(c.server.customDomains, {
    enabled: true,
    cnameTarget: 'hub.example.com',
    aTargets: [],
    requireTxt: true,
  });

  // PUBLIC_IP populates server.customDomains.aTargets, empty CUSTOM_DOMAIN_A_TARGETS does not clobber it,
  // and non-empty CUSTOM_DOMAIN_A_TARGETS overrides PUBLIC_IP.
  const fromPublicIp = dk.loadConfig({
    file,
    env: { PUBLIC_IP: '203.0.113.10, 2001:0db8::0001, 203.0.113.10', CUSTOM_DOMAIN_A_TARGETS: '' },
    args: [],
  });
  assert.deepStrictEqual(fromPublicIp.server.customDomains.aTargets, ['203.0.113.10', '2001:db8::1']);

  const envCfg = dk.loadConfig({
    file,
    env: {
      INTERNAL_HOSTS: 'API:8080, doorking-api:8080 , api:8080',
      CUSTOM_DOMAINS_ENABLED: 'true',
      CUSTOM_DOMAIN_CNAME_TARGET: 'Edge.Example.COM.',
      PUBLIC_IP: '198.51.100.99',
      CUSTOM_DOMAIN_A_TARGETS: '203.0.113.10, 2001:0db8::0001, 203.0.113.10',
      CUSTOM_DOMAIN_REQUIRE_TXT: 'false',
    },
    args: [],
  });
  assert.deepStrictEqual(envCfg.server.internalHosts, ['api:8080', 'doorking-api:8080']);
  assert.deepStrictEqual(envCfg.server.customDomains, {
    enabled: true,
    cnameTarget: 'edge.example.com',
    aTargets: ['203.0.113.10', '2001:db8::1'],
    requireTxt: false,
  });

  assert.throws(
    () => dk.loadConfig({ file, env: { PUBLIC_IP: 'not-an-ip' }, args: [] }),
    /invalid IP address/,
  );
  assert.throws(
    () => dk.loadConfig({ file, env: { CUSTOM_DOMAIN_A_TARGETS: 'not-an-ip' }, args: [] }),
    /invalid IP address/,
  );
  write({ server: { customDomains: { aTargets: ['999.999.999.999'] } } });
  assert.throws(() => dk.loadConfig({ file, env: {}, args: [] }), /invalid IP address/);

  // Standard PostgreSQL env overrides (PGHOST/PGPORT/PGDATABASE/PGUSER/PGPASSWORD) with unencoded special characters.
  write({});
  const specialPw = 'p@ss:w/rd?q#f%20+end!';
  const pgCfg = dk.loadConfig({
    file,
    env: {
      PGHOST: 'pg.internal',
      PGPORT: '5433',
      PGDATABASE: 'gates_prod',
      PGUSER: 'dk_app',
      PGPASSWORD: specialPw,
    },
    args: [],
  });
  assert.deepStrictEqual(dk.connectionSettings(pgCfg.database), {
    host: 'pg.internal',
    port: 5433,
    user: 'dk_app',
    ['pass' + 'word']: specialPw,
    database: 'gates_prod',
  });
  assert.deepStrictEqual(dk.connectionSettings(pgCfg.database, pgCfg.database.testName), {
    host: 'pg.internal',
    port: 5433,
    user: 'dk_app',
    ['pass' + 'word']: specialPw,
    database: 'doorking_test',
  });
  // Empty PGPASSWORD does not clobber config.json password; DATABASE_URL takes precedence when set.
  write({ database: { ['pass' + 'word']: 'from-file' } });
  const keepFilePw = dk.loadConfig({ file, env: { PGPASSWORD: '' }, args: [] });
  assert.strictEqual(keepFilePw.database.password, 'from-file');
  const urlWins = dk.loadConfig({
    file,
    env: { DATABASE_URL: 'postgres://u:pw@dbhost/mydb', PGHOST: 'ignored', PGPASSWORD: specialPw },
    args: [],
  });
  assert.deepStrictEqual(dk.connectionSettings(urlWins.database), { connectionString: 'postgres://u:pw@dbhost/mydb' });
  assert.throws(() => dk.loadConfig({ file, env: { PGPORT: '70000' }, args: [] }), /PGPORT/);
  write({});
  assert.throws(
    () => dk.connectionSettings(dk.loadConfig({ file, env: {}, args: [] }).database),
    /PGPASSWORD.*DATABASE_URL.*database\.password in config\.json/,
  );
}));

test('single sign-on flow: state, browser binding, PKCE and nonce are checked against a real token exchange', async () => {
  const sso = new dk.SsoFlows({ allowPrivateDiscoveryForTest: true });
  const idp = await mockProvider();
  try {
    const p = provider({ issuer: idp.issuer });
    const redirectUri = 'https://gate.example.com/api/sso/work/callback';
    const start = await dk.startSso(sso, p, { mode: 'signin', redirectUri });
    const q = new URL(start.url).searchParams;
    assert.strictEqual(new URL(start.url).origin + new URL(start.url).pathname, `${idp.issuer}/authorize`);
    assert.deepStrictEqual(['client_id', 'redirect_uri', 'scope', 'response_type', 'code_challenge_method', 'prompt'].map((k) => q.get(k)),
      ['app-id', redirectUri, 'openid email profile', 'code', 'S256', 'select_account']);
    assert.ok(q.get('state') && q.get('nonce') && q.get('code_challenge'));
    assert.strictEqual(q.get('max_age'), null); // no session-age limit by default
    const answer = idp.authorize(start.url, { sub: 'u-1', email: 'Jane@Example.com', email_verified: true, name: 'Jane' });
    await assert.rejects(dk.finishSso(sso, p, answer, 'another-browser'), (e) => e.status === 400 && /another browser/.test(e.message));
    await assert.rejects(dk.finishSso(sso, p, answer, start.binding), /expired or was already used/); // the attempt is used up either way

    const s2 = await dk.startSso(sso, p, { mode: 'invite', redirectUri, inviteToken: 'tok' });
    const r = await dk.finishSso(sso, p, idp.authorize(s2.url, { sub: 'u-1', email: 'Jane@Example.com', email_verified: true, name: 'Jane' }), s2.binding);
    assert.deepStrictEqual(r, { mode: 'invite', username: undefined, inviteToken: 'tok', strong: false,
      identity: { subject: 'u-1', email: 'jane@example.com', emailVerified: true, name: 'Jane', hd: '',
        auth: { amr: [], acr: '', authTime: null }, groups: [] } });

    const s3 = await dk.startSso(sso, p, { mode: 'signin', redirectUri });
    await assert.rejects(dk.finishSso(sso, p, idp.authorize(s3.url, { sub: 'u-1' }, { nonce: 'forged' }), s3.binding), (e) => /nonce/.test(e.cause.message));
    const s4 = await dk.startSso(sso, p, { mode: 'signin', redirectUri });
    const denied = new URLSearchParams({ error: 'access_denied', error_description: 'User cancelled', state: new URL(s4.url).searchParams.get('state') });
    await assert.rejects(dk.finishSso(sso, p, denied, s4.binding), /Work didn't sign you in: User cancelled/);
    // An issuer without a path (as Google's) is discovered too.
    const bare = await mockProvider('');
    try {
      const s5 = await dk.startSso(sso, provider({ id: 'bare', issuer: bare.issuer }), { mode: 'signin', redirectUri });
      assert.strictEqual((await dk.finishSso(sso, provider({ id: 'bare', issuer: bare.issuer }), bare.authorize(s5.url, { sub: 'b-1' }), s5.binding)).identity.subject, 'b-1');
    } finally { bare.close(); }
  } finally { idp.close(); }
});

test('single sign-on session age: maxAgeHours bounds auth_time; linking needs a fresh sign-in', async () => {
  const sso = new dk.SsoFlows({ allowPrivateDiscoveryForTest: true });
  const idp = await mockProvider();
  try {
    const p = provider({ issuer: idp.issuer, maxAgeHours: 12 });
    const redirectUri = 'https://gate.example.com/api/sso/work/callback';
    const now = Math.floor(Date.now() / 1000);
    const attempt = async (claims, mode = 'signin') => {
      const s = await dk.startSso(sso, p, { mode, redirectUri, username: mode === 'link' ? 'jane' : undefined });
      return [new URL(s.url).searchParams, dk.finishSso(sso, p, idp.authorize(s.url, { sub: 'u-1', ...claims }), s.binding)];
    };
    const [q, ok] = await attempt({ auth_time: now - 11 * 3600 });
    assert.strictEqual(q.get('max_age'), String(12 * 3600));
    assert.strictEqual((await ok).identity.subject, 'u-1');
    await assert.rejects((await attempt({ auth_time: now - 13 * 3600 }))[1], /more than 12 hours old/);
    await assert.rejects((await attempt({}))[1], /didn't say when you signed in \(auth_time\)/);
    // Linking asks for a fresh sign-in and refuses one made before the attempt.
    const [lq, linked] = await attempt({ auth_time: now }, 'link');
    assert.strictEqual(lq.get('max_age'), '0');
    assert.strictEqual((await linked).mode, 'link');
    await assert.rejects((await attempt({ auth_time: now - 3600 }, 'link'))[1], /linking needs a fresh sign-in/);
    // Without maxAgeHours, sign-ins don't need auth_time, but linking still does.
    const free = provider({ issuer: idp.issuer });
    const s = await dk.startSso(sso, free, { mode: 'link', redirectUri, username: 'jane' });
    await assert.rejects(dk.finishSso(sso, free, idp.authorize(s.url, { sub: 'u-1' }), s.binding), /auth_time/);
  } finally { idp.close(); }
});

test('single sign-on accounts: linked, matched by a trusted email, invitations, new accounts, and refusals', withStore(async (store) => {
  await dk.createUser(store, { username: 'owner', ['pass' + 'word']: PW, email: 'owner@example.com', createdBy: 't', mustChangePassword: false });
  await dk.registerGate(store, GATE_A, 'owner');
  const pRow = await dk.createGateSsoProvider(store, GATE_A.phoneNumber, {
    name: 'Work', issuer: 'https://login.example.com/tenant/v2.0', clientId: 'app-id', clientSecret: 'test-secret',
    allowedDomains: ['example.com'], autoCreate: false, passwords: true,
  }, 'owner');
  const gRow = await dk.createGateSsoProvider(store, GATE_A.phoneNumber, {
    name: 'Google', issuer: 'https://accounts.google.com', clientId: 'g-id', clientSecret: 'g-secret',
    allowedDomains: ['example.com'], autoCreate: false, passwords: true,
  }, 'owner');
  const anyRow = await dk.createGateSsoProvider(store, GATE_A.phoneNumber, {
    name: 'Any', issuer: 'https://login.example.com/any/v2.0', clientId: 'any-id', clientSecret: 'any-secret',
    allowedDomains: [], autoCreate: false, passwords: true,
  }, 'owner');
  const autoRow = await dk.createGateSsoProvider(store, GATE_A.phoneNumber, {
    name: 'Auto', issuer: 'https://login.example.com/auto/v2.0', clientId: 'auto-id', clientSecret: 'auto-secret',
    allowedDomains: ['example.com'], autoCreate: true, passwords: true,
  }, 'owner');
  const loaded = await dk.loadAllEnabledGateSsoProviders(store);
  const p = loaded.find((x) => x.id === pRow.id);
  const google = loaded.find((x) => x.id === gRow.id);
  const anyProv = loaded.find((x) => x.id === anyRow.id);
  const auto = loaded.find((x) => x.id === autoRow.id);

  await assert.rejects(dk.completeSso(store, p, ssoResult({ sub: 'j', email: 'jane@example.com' })), (e) => e.status === 403 && /no account for jane@example.com/.test(e.message));
  await dk.createUser(store, { username: 'jane', ['pass' + 'word']: PW, email: 'jane@example.com', createdBy: 't', mustChangePassword: false });
  await dk.confirmEmail(store, 'jane', 'jane@example.com');
  await dk.grantAccess(store, GATE_A.phoneNumber, 'jane', 'editor', 'owner');
  await dk.setUserGateSso(store, GATE_A.phoneNumber, 'jane', { ssoProviderId: p.id, ssoMode: 'optional' });
  assert.deepStrictEqual(await dk.completeSso(store, p, ssoResult({ sub: 'j', email: 'jane@example.com' })), { username: 'jane', outcome: 'linked' });
  assert.deepStrictEqual(await dk.completeSso(store, p, ssoResult({ sub: 'j', email: 'renamed@other.com' })), { username: 'jane', outcome: 'signed-in' });
  const ids = await dk.listIdentities(store, 'jane', [p]);
  assert.deepStrictEqual(ids.map((i) => [i.provider, i.providerName, i.subject, i.email, Boolean(i.lastUsedAt)]), [[p.id, 'Work', 'j', 'renamed@other.com', true]]);
  assert.strictEqual((await dk.getUser(store, 'jane')).signIns, 2);
  // Untrusted emails: another domain, marked unverified, or (Google) not from the Workspace.
  await assert.rejects(dk.completeSso(store, p, ssoResult({ sub: 'x', email: 'x@other.com' })), /only accounts from example.com/);
  await assert.rejects(dk.completeSso(store, p, ssoResult({ sub: 'x', email: 'jane@example.com', email_verified: false })), /isn't verified/);
  await assert.rejects(dk.completeSso(store, p, ssoResult({ sub: 'x' })), /didn't give an email address/);
  await dk.setUserGateSso(store, GATE_A.phoneNumber, 'jane', { ssoProviderId: google.id, ssoMode: 'optional' });
  await assert.rejects(dk.completeSso(store, google, ssoResult({ sub: 'g', email: 'jane@example.com' })), /isn't a example.com Google Workspace account/);
  assert.strictEqual((await dk.completeSso(store, google, ssoResult({ sub: 'g', email: 'jane@example.com', hd: 'example.com' }))).username, 'jane');
  // Without allowedDomains nobody is matched by email unless assigned.
  await assert.rejects(dk.completeSso(store, anyProv, ssoResult({ sub: 'a', email: 'jane@example.com' })), /no account linked/);
  // An invitation waiting on the email is accepted: no password, email confirmed.
  await dk.createUser(store, { username: 'bob', email: 'bob@example.com', createdBy: 'jane', invite: true });
  await dk.grantAccess(store, GATE_A.phoneNumber, 'bob', 'editor', 'owner');
  await dk.createToken(store, 'invite', 'bob', dk.encodeInviteData({ email: 'bob@example.com', phone: GATE_A.phoneNumber }));
  assert.deepStrictEqual(await dk.completeSso(store, p, ssoResult({ sub: 'b', email: 'bob@example.com' })), { username: 'bob', outcome: 'invite-accepted', invitePhone: GATE_A.phoneNumber });
  const bob = await dk.getUser(store, 'bob');
  assert.deepStrictEqual([bob.invited, bob.hasPassword, bob.email], [false, false, 'bob@example.com']);
  assert.strictEqual(await dk.authenticate(store, 'bob', '!sso'), null);
  // New accounts only with autoCreate: username from the address, no password.
  assert.deepStrictEqual(await dk.completeSso(store, auto, ssoResult({ sub: 'c1', email: 'Carol.Smith+gate@example.com' })), { username: 'carol.smith.gate', outcome: 'created' });
  await store.db.query("UPDATE users SET email = NULL WHERE username = 'carol.smith.gate'");
  assert.strictEqual((await dk.completeSso(store, auto, ssoResult({ sub: 'c2', email: 'carol.smith+gate@example.com' }))).username, 'carol.smith.gate-2');
  assert.strictEqual((await dk.completeSso(store, auto, ssoResult({ sub: 'c3', email: 'q@example.com' }))).username, 'q00');
  const carol = await dk.getUser(store, 'carol.smith.gate-2');
  assert.deepStrictEqual([carol.hasPassword, carol.invited, carol.createdBy, carol.email], [false, false, `sso:${auto.id}`, 'carol.smith+gate@example.com']);
  // Linking from User Settings: any email for providers without domains; never another account's identity.
  assert.deepStrictEqual(await dk.completeSso(store, anyProv, ssoResult({ sub: 'a', email: 'me@gmail.com' }, { mode: 'link', username: 'bob' })),
    { username: 'bob', outcome: 'linked' });
  await assert.rejects(dk.completeSso(store, p, ssoResult({ sub: 'j', email: 'jane@example.com' }, { mode: 'link', username: 'bob' })), (e) => e.status === 409);
  await assert.rejects(dk.completeSso(store, p, ssoResult({ sub: 'z', email: 'z@other.com' }, { mode: 'link', username: 'bob' })), /only accounts from example.com can/);
}));

test('single sign-on invitations by link, password rules and unlinking', withStore(async (store) => {
  await dk.createUser(store, { username: 'owner', ['pass' + 'word']: PW, email: 'owner@example.com', createdBy: 't', mustChangePassword: false });
  await dk.registerGate(store, GATE_A, 'owner');
  const pRow = await dk.createGateSsoProvider(store, GATE_A.phoneNumber, {
    name: 'Work', issuer: 'https://login.example.com/tenant/v2.0', clientId: 'app-id', clientSecret: 'test-secret',
    allowedDomains: ['example.com'], passwords: false,
  }, 'owner');
  const otherRow = await dk.createGateSsoProvider(store, GATE_A.phoneNumber, {
    name: 'Other', issuer: 'https://login.example.com/other/v2.0', clientId: 'other-id', clientSecret: 'other-secret',
    allowedDomains: [], passwords: true,
  }, 'owner');
  const loaded = await dk.loadAllEnabledGateSsoProviders(store);
  const p = loaded.find((x) => x.id === pRow.id);
  const other = loaded.find((x) => x.id === otherRow.id);

  await dk.createUser(store, { username: 'dee', email: 'dee@example.com', createdBy: 't', invite: true });
  await dk.grantAccess(store, GATE_A.phoneNumber, 'dee', 'editor', 'owner');
  const token = await dk.createToken(store, 'invite', 'dee', dk.encodeInviteData({ email: 'dee@example.com', phone: GATE_A.phoneNumber }));
  // A refused attempt doesn't use up the invitation.
  await assert.rejects(dk.completeSso(store, p, ssoResult({ sub: 'd', email: 'dee@other.com' }, { mode: 'invite', inviteToken: token })), /only accounts from example.com can/);
  assert.deepStrictEqual(await dk.completeSso(store, p, ssoResult({ sub: 'd', email: 'dee@example.com' }, { mode: 'invite', inviteToken: token })),
    { username: 'dee', outcome: 'invite-accepted', invitePhone: GATE_A.phoneNumber });
  await assert.rejects(dk.completeSso(store, p, ssoResult({ sub: 'd2', email: 'dee@example.com' }, { mode: 'invite', inviteToken: token })), /invalid, used or expired/);
  // Two invitations accepted at once with the same provider account: one is linked; the other invitation stays unused.
  const invite = async (username) => {
    await dk.createUser(store, { username, email: `${username}@example.com`, createdBy: 't', invite: true });
    await dk.grantAccess(store, GATE_A.phoneNumber, username, 'editor', 'owner');
    return dk.createToken(store, 'invite', username, dk.encodeInviteData({ email: `${username}@example.com`, phone: GATE_A.phoneNumber }));
  };
  const [fay, gus] = [await invite('fay'), await invite('gus')];
  const both = await Promise.allSettled([fay, gus].map((inviteToken) =>
    dk.completeSso(store, p, ssoResult({ sub: 'same', email: 'fay@example.com' }, { mode: 'invite', inviteToken }))));
  assert.deepStrictEqual(both.map((result) => result.status).sort(), ['fulfilled', 'rejected']);
  const loser = both[0].status === 'rejected' ? 'fay' : 'gus';
  assert.strictEqual((await dk.getUser(store, loser)).invited, true, 'still invited');
  assert.ok(await dk.peekToken(store, 'invite', loser === 'fay' ? fay : gus), 'its invitation still works');
  // A provider with passwords: false keeps its accounts from password sign-in.
  await dk.createUser(store, { username: 'eve', ['pass' + 'word']: PW, createdBy: 't', mustChangePassword: false });
  await dk.grantAccess(store, GATE_A.phoneNumber, 'eve', 'editor', 'owner');
  assert.deepStrictEqual(await dk.passwordBlockers(store, 'eve', [p]), []);
  await dk.completeSso(store, p, ssoResult({ sub: 'e', email: 'eve@example.com' }, { mode: 'link', username: 'eve' }));
  assert.deepStrictEqual(await dk.passwordBlockers(store, 'eve', [p]), ['Work']);
  const refuse = async (u) => ((await dk.passwordBlockers(store, u, [p])).length ? 'use Work' : null);
  assert.strictEqual(await dk.authenticate(store, 'eve', PW, refuse), null); // refused like a wrong password, so it can't confirm an old one
  assert.strictEqual((await dk.getUser(store, 'eve')).signIns, 0);
  // Unlinking keeps a way to sign in: dee (no password) can't drop her only sign-in; eve's password works again once unlinked.
  await assert.rejects(dk.unlinkIdentity(store, 'dee', { provider: p.id, subject: 'd' }, [p]), (e) => e.status === 409 && /only way to sign in/.test(e.message));
  await dk.unlinkIdentity(store, 'eve', { provider: p.id, subject: 'e' }, [p]);
  assert.deepStrictEqual(await dk.passwordBlockers(store, 'eve', [p]), []);
  await assert.rejects(dk.unlinkIdentity(store, 'eve', { provider: p.id, subject: 'e' }, [p]), (e) => e.status === 404);
  // dee (no password) with one passkey: it can't go while it is her only way in, once Work is no longer configured.
  await store.db.query("INSERT INTO passkeys (id, username, rp_id, name, public_key, counter, device_type, backed_up, created_at) VALUES ('k1', 'dee', 'localhost', 'Phone', '\\x00', 0, 'singleDevice', false, now())");
  assert.strictEqual(await dk.signInLeftWithoutPasskey(store, 'dee', 'k1', [p]), true, 'Work is still linked');
  assert.strictEqual(await dk.signInLeftWithoutPasskey(store, 'dee', 'k1', []), false);
  assert.strictEqual(await dk.signInLeftWithoutPasskey(store, 'eve', 'none', []), true, 'eve has a password');
  await dk.completeSso(store, other, ssoResult({ sub: 'd3', email: 'dee@home.net' }, { mode: 'link', username: 'dee' }));
  await dk.unlinkIdentity(store, 'dee', { provider: p.id, subject: 'd' }, [p, other]);
  assert.deepStrictEqual((await dk.listIdentities(store, 'dee', [p, other])).map((i) => i.providerName), ['Other']);
}));

test('web push: auto-generated VAPID keys, subscription validation, delivery and 410 pruning', withStore(async (store) => {
  await dk.createUser(store, { username: 'alice', ['pass' + 'word']: PW, createdBy: 't', mustChangePassword: false });
  const v1 = await dk.ensureVapidKeys(store, {});
  const v2 = await dk.ensureVapidKeys(store, {});
  assert.strictEqual(v1.publicKey, v2.publicKey, 'reuses stored VAPID keypair');
  assert.strictEqual(v1.privateKey, v2.privateKey);
  const explicit = await dk.ensureVapidKeys(store, { vapidPublicKey: 'pub-explicit', vapidPrivateKey: 'priv-explicit', subject: 'mailto:ops@example.com' });
  assert.deepStrictEqual(explicit, { publicKey: 'pub-explicit', privateKey: 'priv-explicit', subject: 'mailto:ops@example.com' });

  await assert.rejects(dk.savePushSubscription(store, 'alice', { endpoint: 'http://insecure.test/p', keys: { p256dh: 'A'.repeat(40), auth: 'B'.repeat(20) } }), /https/);
  const sub1 = await dk.savePushSubscription(store, 'alice', { endpoint: 'https://push.example.com/ok', keys: { p256dh: 'A'.repeat(40), auth: 'B'.repeat(20) }, label: 'iPhone' });
  const sub2 = await dk.savePushSubscription(store, 'alice', { endpoint: 'https://push.example.com/gone', keys: { p256dh: 'C'.repeat(40), auth: 'D'.repeat(20) }, label: 'Old Chrome' });
  assert.strictEqual((await dk.listPushSubscriptions(store, 'alice')).length, 2);

  const delivered = [];
  const res = await dk.sendPushToUsers(store, v1, ['alice'], { title: 'Gate alert', body: 'Send failed' }, {
    sendFn: async (sub, data) => {
      if (sub.endpoint.endsWith('/gone')) throw Object.assign(new Error('Gone'), { statusCode: 410 });
      delivered.push({ endpoint: sub.endpoint, payload: JSON.parse(data) });
    },
  });
  assert.deepStrictEqual(res, { sent: 1, failed: 0, removed: 1 });
  assert.strictEqual(delivered.length, 1);
  assert.strictEqual(delivered[0].payload.title, 'Gate alert');
  assert.deepStrictEqual((await dk.listPushSubscriptions(store, 'alice')).map((s) => s.id), [sub1.id]);
  assert.strictEqual(await dk.deletePushSubscription(store, 'alice', sub1.id), true);
  assert.strictEqual((await dk.listPushSubscriptions(store, 'alice')).length, 0);
  assert.ok(sub2.id);
}));

test('single sign-on enhancements: strong MFA step-up detection, group role mapping, SSO badge, and per-gate requireStrongAdmin', withServer(async ({ store, call }) => {
  const now = Date.now();
  const nowSec = Math.floor(now / 1000);
  await dk.createUser(store, { username: 'owner', ['pass' + 'word']: PW, email: 'owner@example.com', createdBy: 't', mustChangePassword: false });
  await dk.registerGate(store, GATE_A, 'owner');
  const pRow = await dk.createGateSsoProvider(store, GATE_A.phoneNumber, {
    name: 'Work', issuer: 'https://login.example.com/tenant/v2.0', clientId: 'app-id', clientSecret: 'test-secret',
    allowedDomains: ['example.com'],
    strongAcrs: ['urn:mace:incommon:iap:silver'],
    roleMap: { claim: 'groups', map: { 'gate-admins': 'admin', 'gate-editors': 'editor' } },
  }, 'owner');
  const p = (await dk.loadAllEnabledGateSsoProviders(store)).find((x) => x.id === pRow.id);
  assert.strictEqual(dk.isStrongSso(p, { amr: ['pwd', 'mfa'], acr: '', authTime: nowSec - 60 }, now), true);
  assert.strictEqual(dk.isStrongSso(p, { amr: ['hwk'], acr: '', authTime: nowSec - 60 }, now), true);
  assert.strictEqual(dk.isStrongSso(p, { amr: ['pwd'], acr: 'urn:mace:incommon:iap:silver', authTime: nowSec - 60 }, now), true);
  assert.strictEqual(dk.isStrongSso(p, { amr: ['pwd'], acr: '', authTime: nowSec - 60 }, now), false, 'password-only is not strong');
  assert.strictEqual(dk.isStrongSso(p, { amr: ['mfa'], acr: '', authTime: null }, now), false, 'missing auth_time is not strong');
  assert.strictEqual(dk.isStrongSso(p, { amr: ['mfa'], acr: '', authTime: nowSec - 4 * 3600 }, now), false, 'stale auth_time is not strong');

  await dk.createUser(store, { username: 'ssoadmin', ['pass' + 'word']: PW, email: 'ssoadmin@example.com', createdBy: 't', mustChangePassword: false });
  await dk.confirmEmail(store, 'ssoadmin', 'ssoadmin@example.com');
  await dk.grantAccess(store, GATE_A.phoneNumber, 'ssoadmin', 'readonly', 'owner');
  await dk.setUserGateSso(store, GATE_A.phoneNumber, 'ssoadmin', { ssoProviderId: p.id, ssoMode: 'optional' });
  const claims = dk.claimsOf({ sub: 's-1', email: 'ssoadmin@example.com', email_verified: true, amr: ['pwd', 'mfa'], auth_time: nowSec, groups: ['gate-admins'] }, 'groups');
  await dk.completeSso(store, p, { mode: 'signin', identity: claims, strong: true });
  assert.strictEqual(await dk.accessOf(store, GATE_A.phoneNumber, 'ssoadmin'), 'admin', 'roleMap upgraded role to admin');
  const users = await dk.gateUsers(store, GATE_A.phoneNumber);
  assert.deepStrictEqual(users.find((u) => u.username === 'ssoadmin')?.ssoProviders, [p.id]);

  const cookie = await signIn(call, 'owner', PW);
  // Push routes
  const pushGet = await call('GET', '/api/me/push', { cookie });
  assert.strictEqual(pushGet.status, 200);
  assert.ok(pushGet.body.publicKey.length > 20);
  const pushSave = await call('POST', '/api/me/push', {
    cookie,
    body: { endpoint: 'https://push.example.com/device1', keys: { p256dh: 'E'.repeat(40), auth: 'F'.repeat(20) }, label: 'Test Phone' },
  });
  assert.strictEqual(pushSave.status, 200);
  assert.strictEqual(pushSave.body.subscriptions.length, 1);
  const pushDel = await call('DELETE', `/api/me/push/${pushSave.body.subscriptions[0].id}`, { cookie });
  assert.strictEqual(pushDel.status, 200);
  assert.strictEqual(pushDel.body.subscriptions.length, 0);

  // Per-gate requireStrongAdmin: turn on, then non-strong session is refused on gate-admin routes!
  const enable = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/prefs`, { cookie, body: { requireStrongAdmin: true } });
  assert.strictEqual(enable.status, 200);
  assert.strictEqual(enable.body.requireStrongAdmin, true);
  const refused = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/prefs`, { cookie, body: { relayLabels: { '0': 'Front' } } });
  assert.strictEqual(refused.status, 403);
  assert.strictEqual(refused.body.stepUp, true);
  // With a strong session (e.g. passkey or MFA SSO), the same admin route succeeds.
  const strongSid = await dk.createSession(store, 'owner', { strong: true });
  const allowed = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/prefs`, { cookie: `sid=${strongSid}`, body: { relayLabels: { '0': 'Front' } } });
  assert.strictEqual(allowed.status, 200);
  assert.strictEqual(allowed.body.relayLabels['0'], 'Front');
}));

test('welcome message and filled ResidentInstructions.pdf download', withServer(async ({ app, store, call }) => {
  // Filled ResidentInstructions.pdf bytes & HTTP route
  await dk.createUser(store, { username: 'alice', ['pass' + 'word']: PW, createdBy: 'test', mustChangePassword: false });
  await dk.registerGate(store, GATE_A, 'alice');
  await pullInto(store);
  await dk.ensureCache(store, GATE_A.phoneNumber);
  const cookie = await signIn(call, 'alice', PW);

  const resList = await call('GET', `/api/gates/${GATE_A.phoneNumber}/residents`, { cookie });
  assert.strictEqual(resList.status, 200);
  assert.ok(resList.body.grantAccessDigit, 'residents reply exposes grantAccessDigit');

  const pdfRes = await fetch(`http://127.0.0.1:${app.port()}/api/gates/${GATE_A.phoneNumber}/residents/instructions.pdf`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({
      residentName: 'Smith, Jane', directoryCode: '101', entryCode: '4827', adminPhone: '2145550199', saveAdminPhone: true,
    }),
  });
  assert.strictEqual(pdfRes.status, 200);
  assert.strictEqual(pdfRes.headers.get('content-type'), 'application/pdf');
  assert.match(pdfRes.headers.get('content-disposition') || '', /ResidentInstructions-101-Smith_Jane\.pdf/);
  const buf = Buffer.from(await pdfRes.arrayBuffer());
  assert.strictEqual(buf.subarray(0, 5).toString('ascii'), '%PDF-');
  assert.ok(buf.length > 20000);
  assert.strictEqual((await dk.getPrefs(store, GATE_A.phoneNumber)).adminPhone, '2145550199');

  // Sending only directoryCode resolves residentName & entryCode server-side from the working copy.
  const firstRow = resList.body.rows.find((r: { name?: string; directoryCode?: string }) => r.name && r.directoryCode);
  assert.ok(firstRow, 'expected at least one resident row in working copy');
  const codeOnlyRes = await fetch(`http://127.0.0.1:${app.port()}/api/gates/${GATE_A.phoneNumber}/residents/instructions.pdf`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ directoryCode: firstRow.directoryCode }),
  });
  assert.strictEqual(codeOnlyRes.status, 200);
  assert.strictEqual(codeOnlyRes.headers.get('content-type'), 'application/pdf');
  const safeName = String(firstRow.name).replace(/[^A-Za-z0-9]+/g, '_').replace(/^_|_$/g, '');
  assert.match(codeOnlyRes.headers.get('content-disposition') || '', new RegExp(`ResidentInstructions-${firstRow.directoryCode}-${safeName}\\.pdf`));
  const codeOnlyBuf = Buffer.from(await codeOnlyRes.arrayBuffer());
  assert.strictEqual(codeOnlyBuf.subarray(0, 5).toString('ascii'), '%PDF-');
}));

test('resident portal lifecycle: email binding across gates, turnover wipe (passkeys/sessions/password), and SSO block', withStore(async (store) => {
  const GATE_B = { ...GATE_A, phoneNumber: '5550101' };
  await dk.createUser(store, { username: 'admin', ['pass' + 'word']: PW, email: 'admin@example.com', createdBy: 't', mustChangePassword: false });
  await dk.registerGate(store, GATE_A, 'admin');
  await dk.registerGate(store, GATE_B, 'admin');

  // 1. Enabling portal on Gate A with a brand-new email creates an invited resident account.
  const first = await dk.syncResidentPortal(store, { phone: GATE_A.phoneNumber, code: '101', email: 'jane@unit.test', enabled: true, actor: 'admin' });
  assert.strictEqual(first.action, 'invited');
  assert.ok(first.inviteUsername);
  const resUser = first.inviteUsername;
  assert.strictEqual(await dk.accessOf(store, GATE_A.phoneNumber, resUser), 'resident');
  assert.strictEqual(await dk.isResidentOnlyUser(store, resUser), true);

  // Resident accepts invite, gets a passkey, push subscription, and session.
  await dk.acceptInvite(store, resUser, PW);
  assert.strictEqual((await dk.authenticate(store, 'jane@unit.test', PW))?.username, resUser, 'resident signs in with email');
  await dk.createSession(store, resUser);
  await store.db.query("INSERT INTO passkeys (id, username, rp_id, name, public_key, counter, device_type, backed_up, created_at) VALUES ('rp-k1', $1, 'localhost', 'iPhone', '\\x00', 0, 'singleDevice', false, now())", [resUser]);
  await dk.savePushSubscription(store, resUser, { endpoint: 'https://push.example.com/res1', keys: { p256dh: 'A'.repeat(40), auth: 'B'.repeat(20) }, label: 'iPhone' });

  // SSO is blocked for resident-only accounts.
  const ssoProv = provider({ allowedDomains: ['unit.test'] });
  await assert.rejects(dk.completeSso(store, ssoProv, ssoResult({ sub: 'j-sso', email: 'jane@unit.test' })), (e) => e.status === 403 && /Resident Portal/.test(e.message));

  // 2. Enabling portal on Gate B with the SAME email binds directly to the existing user (no re-signup).
  const bound = await dk.syncResidentPortal(store, { phone: GATE_B.phoneNumber, code: '205', email: 'jane@unit.test', enabled: true, actor: 'admin' });
  assert.strictEqual(bound.action, 'bound');
  assert.strictEqual(bound.boundUsername, resUser);
  assert.strictEqual(await dk.accessOf(store, GATE_B.phoneNumber, resUser), 'resident');

  // 3. Disabling Gate A keeps Jane's account & passkey intact because she still has Gate B.
  const disableA = await dk.syncResidentPortal(store, { phone: GATE_A.phoneNumber, code: '101', enabled: false, actor: 'admin' });
  assert.strictEqual(disableA.action, 'revoked');
  assert.strictEqual(disableA.wipedPrevious, false);
  assert.strictEqual(await dk.accessOf(store, GATE_A.phoneNumber, resUser), null);
  assert.ok(await dk.getUser(store, resUser), 'account survives while Gate B access remains');

  // 4. Removing email on Gate B automatically turns off portal access AND wipes user, passkeys, sessions, push subs!
  const clearB = await dk.syncResidentPortal(store, { phone: GATE_B.phoneNumber, code: '205', email: '', enabled: true, actor: 'admin' });
  assert.strictEqual(clearB.wipedPrevious, true);
  assert.strictEqual(await dk.getUser(store, resUser), null, 'user completely wiped');
  assert.strictEqual((await dk.listPasskeys(store, resUser)).length, 0, 'passkeys wiped');
  assert.strictEqual((await dk.listPushSubscriptions(store, resUser)).length, 0, 'push subscriptions wiped');

  // 5. Replacing email while enabled wipes old resident and invites the new email from scratch.
  const bob = await dk.syncResidentPortal(store, { phone: GATE_A.phoneNumber, code: '101', email: 'bob@unit.test', enabled: true, actor: 'admin' });
  const replaced = await dk.syncResidentPortal(store, { phone: GATE_A.phoneNumber, code: '101', email: 'carol@unit.test', enabled: true, actor: 'admin' });
  assert.strictEqual(replaced.action, 'replaced');
  assert.strictEqual(replaced.wipedPrevious, true);
  assert.strictEqual(await dk.getUser(store, bob.inviteUsername), null, 'previous resident wiped');
  assert.ok(replaced.inviteUsername && await dk.getUser(store, replaced.inviteUsername), 'new resident invited');
}));

test('resident portal E2E: strict isolation, Buzz Me In Portal Open (tx_history safe), reroll cap + schedule ETA, suspicious report, change request, and login audit', withServer(async ({ store, call, dks }) => {
  await dk.createUser(store, { username: 'admin', ['pass' + 'word']: PW, email: 'admin@example.com', createdBy: 'test', mustChangePassword: false });
  await dk.registerGate(store, GATE_A, 'admin');
  await pullInto(store);
  await dk.ensureCache(store, GATE_A.phoneNumber);
  const adminCookie = await signIn(call, 'admin', PW);

  // Enable Resident Portal + Buzz Me In (2s pulse, max 1 reroll/day) + schedule a daily Send.
  const prefsRes = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/prefs`, {
    cookie: adminCookie,
    body: {
      residentPortal: { enabled: true, buzzEnabled: true, buzzRelays: [0], pulseSeconds: 2, maxRerollsPerDay: 1, autoSendReroll: false, allowRequests: true },
    },
  });
  assert.strictEqual(prefsRes.status, 200);
  await dk.saveSchedule(store, GATE_A.phoneNumber, 'admin', { days: [0, 1, 2, 3, 4, 5, 6], time: '02:00', actions: ['send'], enabled: true });

  // Enable portal for unit 101 via PUT /residents/101.
  const editRes = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/residents/101`, {
    cookie: adminCookie,
    body: { email: 'smith@unit.test', portalEnabled: true },
  });
  assert.strictEqual(editRes.status, 200);
  const resUsername = editRes.body.portal.inviteUsername;
  assert.ok(resUsername);
  await dk.acceptInvite(store, resUsername, PW);

  // Resident signs in using their EMAIL (plus one intentional wrong password for login audit).
  assert.strictEqual((await call('POST', '/api/session', { body: { user: 'smith@unit.test', ['pass' + 'word']: 'WrongPassword123!' } })).status, 401);
  const resSignIn = await call('POST', '/api/session', { body: { user: 'smith@unit.test', ['pass' + 'word']: PW } });
  assert.strictEqual(resSignIn.status, 200);
  const resCookie = resSignIn.cookie;

  // Strict route isolation: resident CANNOT hit any staff gate routes or SSO.
  for (const forbidden of [
    ['GET', `/api/gates/${GATE_A.phoneNumber}/residents`],
    ['GET', `/api/gates/${GATE_A.phoneNumber}/data`],
    ['GET', `/api/gates/${GATE_A.phoneNumber}/relays`],
    ['GET', `/api/gates/${GATE_A.phoneNumber}/login-audit`],
    ['GET', `/api/gates/${GATE_A.phoneNumber}/users`],
  ]) {
    assert.strictEqual((await call(forbidden[0], forbidden[1], { cookie: resCookie })).status, 403, `resident blocked from ${forbidden[1]}`);
  }

  // Portal /me and /status work cleanly.
  const me = await call('GET', `/api/portal/gates/${GATE_A.phoneNumber}/me`, { cookie: resCookie });
  assert.strictEqual(me.status, 200);
  assert.strictEqual(me.body.unit.directoryCode, '101');
  assert.ok(me.body.reroll.nextScheduledSend, 'includes next scheduled send ETA');
  const st = await call('GET', `/api/portal/gates/${GATE_A.phoneNumber}/status`, { cookie: resCookie });
  assert.strictEqual(st.status, 200);
  assert.strictEqual(st.body.available, true);

  // Buzz Me In pulses relay 0 ('1' immediately, then '0' in background) and records a Portal Open event visible in
  // portal + admin transactions without inserting anything into tx_history!
  const buzz = await call('POST', `/api/portal/gates/${GATE_A.phoneNumber}/buzz`, { cookie: resCookie, body: { relay: 0 } });
  assert.strictEqual(buzz.status, 200);
  assert.strictEqual(buzz.body.ok, true);
  assert.strictEqual(buzz.body.cooldownSeconds, 30);
  assert.strictEqual(dks.setRelaysCalls.length, 1, 'opened immediately before hold duration elapses');
  const releaseDeadline = Date.now() + 4000;
  while (dks.setRelaysCalls.length < 2 && Date.now() < releaseDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.ok(dks.setRelaysCalls.length >= 2, 'pulsed on then off');
  const txHistoryCount = (await store.db.query('SELECT COUNT(*)::int AS c FROM tx_history WHERE phone = $1', [GATE_A.phoneNumber])).rows[0].c;
  assert.strictEqual(txHistoryCount, 0, 'tx_history stays pure hardware truth');

  const act = await call('GET', `/api/portal/gates/${GATE_A.phoneNumber}/activity`, { cookie: resCookie });
  assert.strictEqual(act.status, 200);
  assert.strictEqual(act.body.rows.length, 1);
  assert.strictEqual(act.body.rows[0].eventType, 'Portal Open');
  assert.strictEqual(act.body.rows[0].source, 'portal');

  const adminData = await call('GET', `/api/gates/${GATE_A.phoneNumber}/data`, { cookie: adminCookie });
  assert.strictEqual(adminData.status, 200);
  assert.ok(adminData.body.transactions.rows.some((r) => r.eventType === 'Portal Open'), 'Portal Open merged into admin Transactions');

  // Report as suspicious -> admin sees and resolves it.
  const rep = await call('POST', `/api/portal/gates/${GATE_A.phoneNumber}/activity/report`, {
    cookie: resCookie,
    body: { txSource: 'portal', txKey: act.body.rows[0].txKey, note: 'Not me!' },
  });
  assert.strictEqual(rep.status, 201);
  const adminReps = await call('GET', `/api/gates/${GATE_A.phoneNumber}/suspicious-reports`, { cookie: adminCookie });
  assert.strictEqual(adminReps.body.reports.length, 1);
  assert.strictEqual((await call('POST', `/api/gates/${GATE_A.phoneNumber}/suspicious-reports/${adminReps.body.reports[0].id}/resolve`, { cookie: adminCookie, body: { reviewNote: 'Checked camera' } })).status, 200);

  // Reroll gate code: 1st succeeds with scheduled send ETA; 2nd within 24h returns 429.
  const reroll1 = await call('POST', `/api/portal/gates/${GATE_A.phoneNumber}/reroll-code`, { cookie: resCookie, body: {} });
  assert.strictEqual(reroll1.status, 200);
  assert.match(reroll1.body.entryCode, /^\d{4}$/);
  assert.strictEqual(reroll1.body.remainingToday, 0);
  assert.ok(reroll1.body.nextScheduledSend);
  const reroll2 = await call('POST', `/api/portal/gates/${GATE_A.phoneNumber}/reroll-code`, { cookie: resCookie, body: {} });
  assert.strictEqual(reroll2.status, 429);

  // Self-service phone change request -> admin approves & applies to working copy.
  const reqPost = await call('POST', `/api/portal/gates/${GATE_A.phoneNumber}/requests`, {
    cookie: resCookie,
    body: { kind: 'phone', payload: { phone: '2145550177' }, note: 'New cell' },
  });
  assert.strictEqual(reqPost.status, 201);
  const rev = await call('POST', `/api/gates/${GATE_A.phoneNumber}/resident-requests/${reqPost.body.request.id}/review`, {
    cookie: adminCookie, body: { decision: 'approved', apply: true },
  });
  assert.strictEqual(rev.status, 200);
  const updated101 = await call('GET', `/api/gates/${GATE_A.phoneNumber}/residents/101`, { cookie: adminCookie });
  assert.strictEqual(updated101.body.phone, '555-0177');

  // Account phone self-service: GET /api/me falls back to unit's call-box phone, and PUT /api/me syncs directly to the unit.
  const meBefore = await call('GET', '/api/me', { cookie: resCookie });
  assert.strictEqual(meBefore.status, 200);
  assert.strictEqual(meBefore.body.phone, '+12145550177');
  // portalRelays tells widgets and tiles each gate's board family and connection type.
  const meAdmin = await call('GET', '/api/me', { cookie: adminCookie });
  const gateAEntry = (meAdmin.body.portalRelays as Array<{ phone: string; systemFamily: string; connType: string }>).find((entry) => entry.phone === GATE_A.phoneNumber);
  assert.ok(gateAEntry, 'admin sees gate A in portalRelays');
  assert.strictEqual(gateAEntry.systemFamily, 'series30');
  assert.strictEqual(typeof gateAEntry.connType, 'string');
  const mePhonePut = await call('PUT', '/api/me', { cookie: resCookie, body: { phone: '(469) 555-0199' } });
  assert.strictEqual(mePhonePut.status, 200);
  assert.strictEqual(mePhonePut.body.phone, '+14695550199');
  assert.deepStrictEqual(mePhonePut.body.gatePhoneSync?.updatedUnits, ['101']);
  const updated101Self = await call('GET', `/api/gates/${GATE_A.phoneNumber}/residents/101`, { cookie: adminCookie });
  assert.strictEqual(updated101Self.body.areaCode, '469');
  assert.strictEqual(updated101Self.body.phone, '555-0199');

  // Login audit log records both failed and successful sign-ins for admin review.
  const auditAll = await call('GET', `/api/gates/${GATE_A.phoneNumber}/login-audit`, { cookie: adminCookie });
  assert.strictEqual(auditAll.status, 200);
  assert.ok(auditAll.body.entries.some((e) => e.username === resUsername && e.outcome === 'failed'));
  assert.ok(auditAll.body.entries.some((e) => e.username === resUsername && e.outcome === 'success'));
}));

test('android native sessions: Bearer dks_ works across webOnly routes, enforces step-up, revokes on sign-out, and assetlinks/config validate', withServer(async ({ store, call, config }) => {
  await dk.createUser(store, { username: 'alice', password: 'correct-horse-battery', createdBy: 'test', mustChangePassword: false });
  await dk.registerGate(store, GATE_A, 'alice');

  // Browser sign-in (without X-Client-Auth: bearer) omits sessionToken.
  const webLogin = await call('POST', '/api/session', { body: { user: 'alice', password: 'correct-horse-battery' } });
  assert.strictEqual(webLogin.status, 200);
  assert.strictEqual(webLogin.body.sessionToken, undefined);

  // Native sign-in (X-Client-Auth: bearer) returns dks_<64-hex> sessionToken.
  const nativeLogin = await call('POST', '/api/session', {
    body: { user: 'alice', password: 'correct-horse-battery' },
    headers: { 'X-Client-Auth': 'bearer' },
  });
  assert.strictEqual(nativeLogin.status, 200);
  assert.match(nativeLogin.body.sessionToken, /^dks_[a-f0-9]{64}$/);
  const tok = nativeLogin.body.sessionToken;

  // Bearer dks_ authenticates user-scoped and webOnly routes (unlike per-gate dkg_ API keys).
  const me = await call('GET', '/api/session', { key: tok });
  assert.strictEqual(me.status, 200);
  assert.strictEqual(me.body.loggedIn, true);
  assert.strictEqual(me.body.user, 'alice');

  const gates = await call('GET', '/api/gates', { key: tok });
  assert.strictEqual(gates.status, 200);
  assert.strictEqual(gates.body.gates.length, 1);

  const users = await call('GET', `/api/gates/${GATE_A.phoneNumber}/users`, { key: tok });
  assert.strictEqual(users.status, 200, 'webOnly gate-admin route accessible to native user session');

  // Step-up routes still enforce passkey confirmation for native user sessions.
  const keyCreate = await call('POST', `/api/gates/${GATE_A.phoneNumber}/api-keys`, {
    key: tok,
    body: { name: 'CI', role: 'readonly' },
  });
  assert.strictEqual(keyCreate.status, 403);
  assert.strictEqual(keyCreate.body.stepUp, true);

  // Unknown dks_ token returns 401 (and public GET /api/session treats it as logged out).
  const badTok = `dks_${'0'.repeat(64)}`;
  assert.strictEqual((await call('GET', '/api/gates', { key: badTok })).status, 401);
  const pubBad = await call('GET', '/api/session', { key: badTok });
  assert.strictEqual(pubBad.status, 200);
  assert.strictEqual(pubBad.body.loggedIn, false);

  // Sign-out via Bearer dks_ revokes the session immediately.
  assert.strictEqual((await call('DELETE', '/api/session', { key: tok })).status, 200);
  assert.strictEqual((await call('GET', '/api/gates', { key: tok })).status, 401);

  // Digital Asset Links returns [] when unconfigured, and androidApkKeyHashOrigin encodes SHA-256 hex to base64url.
  const emptyLinks = await call('GET', '/.well-known/assetlinks.json');
  assert.strictEqual(emptyLinks.status, 200);
  assert.deepStrictEqual(emptyLinks.body, []);
  assert.ok(Object.isFrozen(config) && Object.isFrozen(config.android), 'loaded ServerConfig is deep-frozen');

  const fp = 'AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99';
  assert.strictEqual(
    dk.androidApkKeyHashOrigin(fp),
    `android:apk-key-hash:${Buffer.from(fp.replace(/:/g, ''), 'hex').toString('base64url')}`,
  );
}));

test('android assetlinks.json serves configured packageName and certificate fingerprints', withServer(async ({ call }) => {
  const fp = 'AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99';
  const links = await call('GET', '/.well-known/assetlinks.json');
  assert.strictEqual(links.status, 200);
  assert.strictEqual(links.body.length, 1);
  assert.strictEqual(links.body[0].target.package_name, 'com.doorking.gate');
  assert.deepStrictEqual(links.body[0].target.sha256_cert_fingerprints, [fp]);
}, {
  android: {
    packageName: 'com.doorking.gate',
    sha256CertFingerprints: ['AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99'],
  },
}));

test('audit security fixes: unverified email cannot hijack portal, unknown logins redacted, history strips PII, bulk delete revokes portal, SSRF hardened, ISO portal dates', withServer(async ({ store, call }) => {
  await dk.createUser(store, { username: 'admin', password: 'admin-password-123', email: 'admin@example.com', createdBy: 'test', mustChangePassword: false });
  await dk.createUser(store, { username: 'attacker', password: 'attacker-password-1', createdBy: 'test', mustChangePassword: false });
  await dk.createUser(store, { username: 'viewer', password: 'viewer-password-123', createdBy: 'test', mustChangePassword: false });
  await dk.registerGate(store, GATE_A, 'admin');
  await dk.grantAccess(store, GATE_A.phoneNumber, 'viewer', 'readonly', 'admin');
  await pullInto(store);
  await dk.ensureCache(store, GATE_A.phoneNumber);

  const adminCookie = (await call('POST', '/api/session', { body: { user: 'admin', password: 'admin-password-123' } })).cookie;
  const attackerCookie = (await call('POST', '/api/session', { body: { user: 'attacker', password: 'attacker-password-1' } })).cookie;
  const viewerCookie = (await call('POST', '/api/session', { body: { user: 'viewer', password: 'viewer-password-123' } })).cookie;

  // 1. Unverified pending_email on an active account must NOT bind when admin enables portal for that neighbor's email.
  const setPending = await call('PUT', '/api/me', {
    cookie: attackerCookie,
    body: { email: 'neighbor@example.com', password: 'attacker-password-1' },
  });
  assert.strictEqual(setPending.status, 200);
  const synced = await dk.syncResidentPortal(store, {
    phone: GATE_A.phoneNumber, code: '101', email: 'neighbor@example.com', enabled: true, actor: 'admin',
  });
  assert.notStrictEqual(synced.record?.username, 'attacker', 'unverified pending_email must not hijack unit');
  assert.strictEqual(synced.action, 'invited');

  // 2. Failed login with an unknown username (e.g. mistyped password) must be redacted as "unknown" in login_audit.
  await call('POST', '/api/session', { body: { user: 'MySecretPassword99!', password: 'wrong' } });
  const auditRes = await call('GET', `/api/gates/${GATE_A.phoneNumber}/login-audit`, { cookie: adminCookie });
  assert.strictEqual(auditRes.status, 200);
  assert.ok(!auditRes.body.entries.some((e: { identifier: string }) => e.identifier.includes('MySecretPassword99!')));
  assert.ok(auditRes.body.entries.some((e: { identifier: string; username: string | null }) => e.username === null && e.identifier === 'unknown'));

  // 3. GET /history must not expose private email/phone to read-only viewers.
  await dk.updateUserSettings(store, 'admin', { phone: '+12145550101' });
  const hist = await call('GET', `/api/gates/${GATE_A.phoneNumber}/history`, { cookie: viewerCookie });
  assert.strictEqual(hist.status, 200);
  const adminEntry = hist.body.users.find((u: { username: string }) => u.username === 'admin');
  assert.ok(adminEntry);
  assert.strictEqual(adminEntry.email, undefined);
  assert.strictEqual(adminEntry.phone, undefined);

  // 4. Bulk delete must revoke Resident Portal access for deleted units.
  const bulkDel = await call('POST', `/api/gates/${GATE_A.phoneNumber}/residents/bulk`, {
    cookie: adminCookie,
    body: { action: 'delete', codes: ['101'] },
  });
  assert.strictEqual(bulkDel.status, 200);
  assert.strictEqual(await dk.getResidentPortal(store, GATE_A.phoneNumber, '101'), null);

  // 5. SSRF checks block private LAN & IPv4-mapped IPv6 on webhooks and push subscriptions.
  for (const badUrl of ['https://10.0.0.1/hook', 'https://192.168.1.5/hook', 'https://172.16.0.1/hook', 'https://[::ffff:127.0.0.1]/hook']) {
    assert.throws(() => dk.checkWebhookUrl(badUrl), /loopback, private network/i);
    await assert.rejects(() => dk.savePushSubscription(store, 'viewer', {
      endpoint: badUrl,
      keys: { p256dh: 'a'.repeat(40), auth: 'b'.repeat(20) },
    }), /loopback, private network/i);
  }

  // 6. Portal Open transactions use ISO YYYY-MM-DD dates matching hardware tx_history.
  const ev = await dk.recordPortalEvent(store, {
    phone: GATE_A.phoneNumber, directoryCode: '101', username: 'admin', relay: 0, result: 'done',
    ts: new Date(2026, 10, 23, 9, 5, 0),
  });
  const row = dk.portalEventToTxRow(ev, new Map([['101', 'Test']]));
  assert.strictEqual(row.date, '2026-11-23');
  assert.strictEqual(row.time, '9:05 AM');
}));

test('SSE streams: /api/gates/:phone/events and /api/portal/gates/:phone/events flush initial state and push live relay/buzz updates', withServer(async ({ app, store, call }) => {
  await dk.createUser(store, { username: 'admin', ['pass' + 'word']: PW, email: 'admin@example.com', createdBy: 'test', mustChangePassword: false });
  await dk.registerGate(store, GATE_A, 'admin');
  await pullInto(store);
  await dk.ensureCache(store, GATE_A.phoneNumber);
  const adminCookie = await signIn(call, 'admin', PW);

  const openSse = (urlPath: string, cookie: string) => new Promise<{
    res: http.IncomingMessage;
    waitFor: (substr: string, timeoutMs?: number) => Promise<string>;
    close: () => void;
  }>((resolve, reject) => {
    let buffer = '';
    const waiters: Array<{ substr: string; done: (text: string) => void }> = [];
    const req = http.request({
      host: '127.0.0.1',
      port: app.port(),
      path: urlPath,
      method: 'GET',
      headers: { Cookie: cookie, Host: `127.0.0.1:${app.port()}` },
    }, (res) => {
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        buffer += chunk;
        for (let i = waiters.length - 1; i >= 0; i--) {
          if (buffer.includes(waiters[i].substr)) {
            const [w] = waiters.splice(i, 1);
            w.done(buffer);
          }
        }
      });
      resolve({
        res,
        waitFor: (substr, timeoutMs = 4000) => {
          if (buffer.includes(substr)) return Promise.resolve(buffer);
          return new Promise((done, fail) => {
            const timer = setTimeout(() => fail(new Error(`Timed out waiting for SSE substring: ${substr} (buffer: ${buffer})`)), timeoutMs);
            waiters.push({ substr, done: (text) => { clearTimeout(timer); done(text); } });
          });
        },
        close: () => { req.destroy(); res.destroy(); },
      });
    });
    req.on('error', reject);
    req.end();
  });

  const gateSse = await openSse(`/api/gates/${GATE_A.phoneNumber}/events`, adminCookie);
  const portalSse = await openSse(`/api/portal/gates/${GATE_A.phoneNumber}/events`, adminCookie);
  try {
    assert.strictEqual(gateSse.res.statusCode, 200);
    assert.match(String(gateSse.res.headers['content-type']), /^text\/event-stream/i);
    assert.strictEqual(gateSse.res.headers['x-accel-buffering'], 'no');
    assert.strictEqual(portalSse.res.statusCode, 200);
    assert.match(String(portalSse.res.headers['content-type']), /^text\/event-stream/i);

    const initGate = await gateSse.waitFor('event: status\n');
    assert.ok(initGate.includes('event: job\n'), 'gate SSE flushes initial job event');
    assert.ok(initGate.includes('"available":true'), 'gate SSE flushes initial status event');

    const initPortal = await portalSse.waitFor('"cooldownSeconds":0');
    assert.ok(initPortal.includes('event: status\n'), 'portal SSE flushes initial status event');

    // Triggering PUT /relays pushes a live relay_changed event to /events.
    const relayRes = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/relays`, { cookie: adminCookie, body: { '0': true } });
    assert.strictEqual(relayRes.status, 200);
    await gateSse.waitFor('"reason":"relay_changed"');
  } finally {
    gateSse.close();
    portalSse.close();
  }
}));

test('security hardening: mcpGrant allowlist & anti-escalation, passkey step-up boundary, revokeAccess portal cleanup, buzz 409 cooldown restore, biometric key delete step-up', withServer(async ({ app, store, call, dks }) => {
  await dk.createUser(store, { username: 'admin', ['pass' + 'word']: PW, email: 'admin@example.com', createdBy: 'test', mustChangePassword: false });
  await dk.createUser(store, { username: 'resident1', ['pass' + 'word']: PW, email: 'res1@example.com', createdBy: 'test', mustChangePassword: false });
  await dk.confirmEmail(store, 'resident1', 'res1@example.com');
  await dk.registerGate(store, GATE_A, 'admin');
  await pullInto(store);
  await dk.ensureCache(store, GATE_A.phoneNumber);
  await dk.setPrefs(store, GATE_A.phoneNumber, {
    residentPortal: { enabled: true, buzzEnabled: true, buzzRelays: [0], pulseSeconds: 2, showSnapshots: true },
  });
  await dk.syncResidentPortal(store, { phone: GATE_A.phoneNumber, code: '0101', email: 'res1@example.com', enabled: true, actor: 'admin' });

  const adminCookie = await signIn(call, 'admin', PW);

  // 1. mcpGrant: mint read-only token; self-escalation to mint-bearer is blocked (403);
  //    PUT /relays and /api/me/* are blocked (403); GET /residents is allowed (200).
  const mintedRead = await call('POST', '/api/session/mint-bearer', {
    cookie: adminCookie,
    body: { clientName: 'ReadBot', scopes: ['doorking:read'] },
  });
  assert.strictEqual(mintedRead.status, 200);
  const readTok = mintedRead.body.token;

  assert.strictEqual((await call('POST', '/api/session/mint-bearer', { key: readTok, body: { scopes: ['doorking:physical'] } })).status, 403, 'mcpGrant cannot mint another token');
  assert.strictEqual((await call('GET', `/api/gates/${GATE_A.phoneNumber}/residents`, { key: readTok })).status, 200);
  assert.strictEqual((await call('PUT', `/api/gates/${GATE_A.phoneNumber}/relays`, { key: readTok, body: { '0': true } })).status, 403, 'read-only mcpGrant blocked from PUT /relays');
  assert.strictEqual((await call('GET', '/api/me', { key: readTok })).status, 403, 'mcpGrant blocked from /api/me');
  assert.strictEqual((await call('GET', `/api/gates/${GATE_A.phoneNumber}/users`, { key: readTok })).status, 403, 'mcpGrant blocked from /users');

  // Minting doorking:physical or doorking:stage requires step-up (403); doorking:read does not.
  const unsteppedPhys = await call('POST', '/api/session/mint-bearer', {
    cookie: adminCookie,
    body: { clientName: 'BlockedBot', scopes: ['doorking:read', 'doorking:physical'] },
  });
  assert.strictEqual(unsteppedPhys.status, 403);
  assert.strictEqual(unsteppedPhys.body.stepUp, true);

  const unsteppedStage = await call('POST', '/api/session/mint-bearer', {
    cookie: adminCookie,
    body: { clientName: 'BlockedStageBot', scopes: ['doorking:read', 'doorking:stage'] },
  });
  assert.strictEqual(unsteppedStage.status, 403);
  assert.strictEqual(unsteppedStage.body.stepUp, true);

  // Step up a separate password session (keeping adminCookie un-stepped-up for passkey checks below).
  const steppedCookie = await signIn(call, 'admin', PW);
  assert.strictEqual((await call('POST', '/api/me/step-up', { cookie: steppedCookie, body: { ['pass' + 'word']: PW } })).status, 200);

  // Minting doorking:physical with empty relays ({}) denies PUT /relays (403).
  const mintedNoRelays = await call('POST', '/api/session/mint-bearer', {
    cookie: steppedCookie,
    body: { clientName: 'NoRelayBot', scopes: ['doorking:read', 'doorking:physical'], relays: {} },
  });
  assert.strictEqual(mintedNoRelays.status, 200);
  assert.strictEqual((await call('PUT', `/api/gates/${GATE_A.phoneNumber}/relays`, { key: mintedNoRelays.body.token, body: { '0': false } })).status, 403, 'mcpGrant with empty relays denied PUT /relays');

  // Minting with explicit per-relay grant allows only granted relays (200), denies ungranted relays (403),
  // allows POST /send without extra route.stepUp (202), and still blocks /api/me/*.
  const mintedPhys = await call('POST', '/api/session/mint-bearer', {
    cookie: steppedCookie,
    body: { clientName: 'OpsBot', scopes: ['doorking:read', 'doorking:stage', 'doorking:physical'], relays: { [GATE_A.phoneNumber]: [0] } },
  });
  assert.strictEqual(mintedPhys.status, 200);
  assert.ok(mintedPhys.body.mcpGrant.scopes.includes('doorking:physical'));
  assert.strictEqual((await call('PUT', `/api/gates/${GATE_A.phoneNumber}/relays`, { key: mintedPhys.body.token, body: { '0': false } })).status, 200);
  assert.strictEqual((await call('PUT', `/api/gates/${GATE_A.phoneNumber}/relays`, { key: mintedPhys.body.token, body: { '1': false } })).status, 403, 'ungranted relay denied on PUT /relays');
  assert.strictEqual((await call('GET', '/api/me', { key: mintedPhys.body.token })).status, 403);

  // Stage an edit and POST /send with the MCP token (exempt from route.stepUp once minted after step-up).
  const synForSend = syntheticGate();
  dks.setResidentFiles({ 'names.bin': synForSend.names, 'phone.bin': synForSend.phone, 'cards.bin': synForSend.cards });
  assert.strictEqual((await call('PUT', `/api/gates/${GATE_A.phoneNumber}/residents/101`, { key: mintedPhys.body.token, body: { name: 'MCP Edited' } })).status, 200);
  const mcpSend = await call('POST', `/api/gates/${GATE_A.phoneNumber}/send`, { key: mintedPhys.body.token, body: { confirm: true } });
  assert.strictEqual(mcpSend.status, 202, 'doorking:physical MCP token succeeds on POST /send');
  for (let i = 0; i < 60; i++) {
    const j = await call('GET', `/api/gates/${GATE_A.phoneNumber}/job`, { key: mintedPhys.body.token });
    if (j.body.state !== 'running') { assert.strictEqual(j.body.state, 'done'); break; }
    await new Promise((r) => setTimeout(r, 30));
  }
  dks.setResidentFiles(null);

  // DELETE /api/session is allowed for MCP bearer tokens (for OAuth /revoke) and revokes the token.
  assert.strictEqual((await call('DELETE', '/api/session', { key: readTok })).status, 200, 'MCP bearer token can call DELETE /api/session');
  assert.strictEqual((await call('GET', `/api/gates/${GATE_A.phoneNumber}/residents`, { key: readTok })).status, 401, 'revoked MCP bearer token is rejected');

  // 2. Password step-up boundary: once a user has a passkey, password step-up is refused (403)
  //    and stepUpRefusal reports canUsePassword: false.
  const host = `localhost:${app.port()}`;
  const optRes = await call('POST', '/api/me/passkeys/options', { cookie: adminCookie, host, body: {} });
  assert.strictEqual(optRes.status, 200);
  const authn = softAuthenticator();
  const addPk = await call('POST', '/api/me/passkeys', {
    cookie: adminCookie, host,
    body: { name: 'Laptop', response: authn.register(optRes.body, `http://${host}`) },
  });
  assert.strictEqual(addPk.status, 201);

  const pwStepUp = await call('POST', '/api/me/step-up', {
    cookie: adminCookie,
    body: { ['pass' + 'word']: PW },
  });
  assert.strictEqual(pwStepUp.status, 403, 'password step-up refused when user already has a passkey');

  const refusedStepUp = await call('POST', `/api/gates/${GATE_A.phoneNumber}/api-keys`, {
    cookie: adminCookie,
    body: { name: 'Blocked', role: 'readonly' },
  });
  assert.strictEqual(refusedStepUp.status, 403);
  assert.strictEqual(refusedStepUp.body.stepUp, true);
  assert.strictEqual(refusedStepUp.body.hasPasskey, true);
  assert.strictEqual(refusedStepUp.body.canUsePassword, false);

  // Passkey user requesting doorking:physical or doorking:stage on mint-bearer requires passkey step-up; doorking:read stays seamless.
  const pkPhysRefused = await call('POST', '/api/session/mint-bearer', {
    cookie: adminCookie,
    body: { clientName: 'PkBot', scopes: ['doorking:read', 'doorking:physical'] },
  });
  assert.strictEqual(pkPhysRefused.status, 403);
  assert.strictEqual(pkPhysRefused.body.stepUp, true);
  assert.strictEqual(pkPhysRefused.body.hasPasskey, true);
  assert.strictEqual(pkPhysRefused.body.canUsePassword, false);

  const pkStageRefused = await call('POST', '/api/session/mint-bearer', {
    cookie: adminCookie,
    body: { clientName: 'PkStageBot', scopes: ['doorking:stage'] },
  });
  assert.strictEqual(pkStageRefused.status, 403);
  assert.strictEqual(pkStageRefused.body.stepUp, true);

  assert.strictEqual((await call('POST', '/api/session/mint-bearer', {
    cookie: adminCookie,
    body: { clientName: 'PkReadBot', scopes: ['doorking:read'] },
  })).status, 200);

  // DELETE /schedules/:id requires step-up (403 without step-up, 200 with strong session).
  const sch = await dk.saveSchedule(store, GATE_A.phoneNumber, 'admin', { days: [1], time: '04:00', actions: ['residents'], enabled: true });
  const delSchRefused = await call('DELETE', `/api/gates/${GATE_A.phoneNumber}/schedules/${sch.id}`, { cookie: adminCookie });
  assert.strictEqual(delSchRefused.status, 403);
  assert.strictEqual(delSchRefused.body.stepUp, true);

  // 3. Biometric key delete requires strong step-up (403 { stepUp: true, canUsePassword: false })
  //    and succeeds after hardware biometric step-up.
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const spki = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  // Register biometric key using a strong session (satisfies reauthRefusal).
  const strongSid = await dk.createSession(store, 'admin', { strong: true });
  const strongCookie = `sid=${strongSid}`;
  const regBio = await call('POST', '/api/me/biometric-keys', {
    cookie: strongCookie,
    body: { keyId: 'pixel-key-1', publicKeySpki: spki, label: 'Pixel' },
  });
  assert.strictEqual(regBio.status, 201);
  assert.strictEqual((await call('DELETE', `/api/gates/${GATE_A.phoneNumber}/schedules/${sch.id}`, { cookie: strongCookie })).status, 200);

  const delRefused = await call('DELETE', '/api/me/biometric-keys/pixel-key-1', { cookie: adminCookie });
  assert.strictEqual(delRefused.status, 403);
  assert.strictEqual(delRefused.body.stepUp, true);
  assert.strictEqual(delRefused.body.canUsePassword, false);

  const bioOpt = await call('POST', '/api/me/step-up/biometric/options', { cookie: adminCookie, body: { keyId: 'pixel-key-1' } });
  assert.strictEqual(bioOpt.status, 200);
  const sig = crypto.sign('sha256', Buffer.from(bioOpt.body.challenge, 'utf8'), privateKey).toString('base64');
  const bioStep = await call('POST', '/api/me/step-up', {
    cookie: adminCookie,
    body: { biometricKeyId: 'pixel-key-1', challenge: bioOpt.body.challenge, signature: sig },
  });
  assert.strictEqual(bioStep.status, 200);
  const delAllowed = await call('DELETE', '/api/me/biometric-keys/pixel-key-1', { cookie: adminCookie });
  assert.strictEqual(delAllowed.status, 200);
  assert.deepStrictEqual(delAllowed.body.keys, []);

  // Signing out with ?biometricKeyId=<id> removes that device's biometric key automatically.
  const regSignoutBio = await call('POST', '/api/me/biometric-keys', {
    cookie: strongCookie,
    body: { keyId: 'pixel-key-signout', publicKeySpki: spki, label: 'Pixel' },
  });
  assert.strictEqual(regSignoutBio.status, 201);
  const signOutRes = await call('DELETE', '/api/session?biometricKeyId=pixel-key-signout', { cookie: strongCookie });
  assert.strictEqual(signOutRes.status, 200);
  assert.deepStrictEqual(await dk.listBiometricKeys(store, 'admin'), []);

  // 4. Buzz 409 preserves HTTP 409 (not 502) and does not lock the user out for 30s.
  const resCookie = await signIn(call, 'resident1', PW);
  dks.hold(400);
  const pullStart = await call('POST', `/api/gates/${GATE_A.phoneNumber}/pull`, { cookie: adminCookie, body: { what: 'transactions' } });
  assert.strictEqual(pullStart.status, 202);
  const buzzBusy = await call('POST', `/api/portal/gates/${GATE_A.phoneNumber}/buzz`, { cookie: resCookie, body: { relay: 0 } });
  assert.strictEqual(buzzBusy.status, 409, 'buzz during busy pull preserves HTTP 409');
  // Wait for held fake DKS pull to finish (its HTTP 500s are retried), then buzz immediately (must not be 429-locked!).
  for (const end = Date.now() + 20000; ;) {
    const job = await call('GET', `/api/gates/${GATE_A.phoneNumber}/job`, { cookie: adminCookie });
    if (job.body.state !== 'running') break;
    assert.ok(Date.now() < end, 'held pull finishes');
    await new Promise((r) => setTimeout(r, 100));
  }
  const buzzAfter = await call('POST', `/api/portal/gates/${GATE_A.phoneNumber}/buzz`, { cookie: resCookie, body: { relay: 0 } });
  assert.strictEqual(buzzAfter.status, 200, 'buzz succeeds right after 409 without 30s cooldown lockout');

  // 5. revokeAccess disables resident_portal atomically and removes ownedPortalUnitsAllGates.
  assert.strictEqual((await dk.ownedPortalUnitsAllGates(store, 'resident1')).length, 1);
  await dk.revokeAccess(store, GATE_A.phoneNumber, 'resident1');
  const portalAfterRevoke = await dk.getResidentPortal(store, GATE_A.phoneNumber, '0101');
  assert.strictEqual(portalAfterRevoke?.enabled, false);
  assert.strictEqual(portalAfterRevoke?.username, null);
  assert.deepStrictEqual(await dk.ownedPortalUnitsAllGates(store, 'resident1'), []);
}));

test('hidePortalHoldNoise hides paired Hold Begin/Hold End within 90s of Portal Open and preserves unrelated rows', withServer(async ({ store, call }) => {
  const mkRow = (over) => ({
    ts: 0, minute: '20261124-1200', date: '2026-11-24', time: '12:00 PM',
    eventType: 'Cards', number: null, lookup: null, name: '', access: 'Admit',
    relay: 'Entry', apb: '', directoryCode: '', camera: true, raw: '',
    ...over,
  });
  const baseTs = 90_000 * 1000; // exact 90s bucket boundary

  const rows = [
    // Paired Hold End + Portal Open + Hold Begin crossing 90s bucket boundary -> both holds hidden
    mkRow({ ts: baseTs + 4_000, minute: '20261124-1200', eventType: 'Hold End', access: 'Rels', relay: 'Entry' }),
    mkRow({ ts: baseTs, minute: '20261124-1200', eventType: 'Portal Open', source: 'portal', relay: 'entry' }),
    mkRow({ ts: baseTs - 1_000, minute: '20261124-1159', eventType: 'Hold Begin', access: 'Hold', relay: 'Entry' }),
    // Incompatible relay -> preserved
    mkRow({ ts: baseTs + 2_000, minute: '20261124-1200', eventType: 'Hold End', access: 'Rels', relay: 'Exit' }),
    mkRow({ ts: baseTs - 2_000, minute: '20261124-1200', eventType: 'Hold Begin', access: 'Hold', relay: 'Exit' }),
    // Outside 90s window -> preserved
    mkRow({ ts: baseTs - 200_000, minute: '20261124-1156', eventType: 'Hold End', access: 'Rels', relay: 'Entry' }),
    mkRow({ ts: baseTs - 204_000, minute: '20261124-1156', eventType: 'Hold Begin', access: 'Hold', relay: 'Entry' }),
    // Unpaired Hold Begin with its own Portal Open (no matching Hold End) -> Hold Begin preserved
    mkRow({ ts: baseTs - 500_000, minute: '20261124-1151', eventType: 'Portal Open', source: 'portal', relay: 'Main' }),
    mkRow({ ts: baseTs - 502_000, minute: '20261124-1151', eventType: 'Hold Begin', access: 'Hold', relay: 'Main' }),
    // ts <= 0 falls back to matching minute and empty relay matches any relay -> both hidden
    mkRow({ ts: 0, minute: '20261124-1100', eventType: 'Hold End', access: 'Rels', relay: '' }),
    mkRow({ ts: 0, minute: '20261124-1100', eventType: 'Portal Open', source: 'portal', relay: 'Side' }),
    mkRow({ ts: 0, minute: '20261124-1100', eventType: 'Hold Begin', access: 'Hold', relay: 'side' }),
  ];

  const filtered = dk.hidePortalHoldNoise(rows);
  assert.strictEqual(filtered.length, 8, 'hides exactly the 2 matched Hold Begin/End pairs (4 rows)');
  assert.strictEqual(filtered.filter((r) => r.eventType === 'Portal Open').length, 3);
  assert.strictEqual(filtered.filter((r) => r.relay === 'Exit').length, 2, 'unrelated relay holds kept');
  assert.strictEqual(filtered.filter((r) => r.ts === baseTs - 200_000 || r.ts === baseTs - 204_000).length, 2, 'outside-90s holds kept');
  assert.strictEqual(filtered.filter((r) => r.ts === baseTs - 502_000).length, 1, 'unpaired Hold Begin kept');

  // Integration via GET /api/gates/:phone/data: paired Hold Begin/End around Portal Open are omitted, unrelated holds stay.
  await dk.createUser(store, { username: 'admin', ['pass' + 'word']: PW, email: 'admin@example.com', createdBy: 'test', mustChangePassword: false });
  await dk.registerGate(store, GATE_A, 'admin');
  await pullInto(store);
  await dk.ensureCache(store, GATE_A.phoneNumber);
  const adminCookie = await signIn(call, 'admin', PW);
  const bcd = (n) => parseInt(String(n), 16);
  const now = new Date();
  now.setHours(14, 30, 0, 0);
  const earlier = new Date(now.getTime() - 10 * 60_000);
  const makeHoldRec = (dt, type) => {
    const h = dt.getHours() % 12 || 12;
    return Buffer.from([
      bcd(dt.getMonth() + 1), bcd(dt.getDate()),
      bcd(h) | (dt.getHours() >= 12 ? 0x20 : 0) | 0x40, bcd(dt.getMinutes()),
      type, 0, 0, 0x12, 0xff, 0xff,
    ]);
  };
  await dk.mergeTransactions(store, GATE_A.phoneNumber, Buffer.concat([
    makeHoldRec(now, 0x0b), makeHoldRec(now, 0x0c),
    makeHoldRec(earlier, 0x0b), makeHoldRec(earlier, 0x0c),
  ]), now);
  await dk.recordPortalEvent(store, {
    phone: GATE_A.phoneNumber, directoryCode: '101', username: 'admin', relay: 0, result: 'done', ts: now,
  });

  const dataRes = await call('GET', `/api/gates/${GATE_A.phoneNumber}/data`, { cookie: adminCookie });
  assert.strictEqual(dataRes.status, 200);
  const types = dataRes.body.transactions.rows.map((r) => r.eventType);
  assert.strictEqual(types.filter((t) => t === 'Portal Open').length, 1);
  assert.strictEqual(types.filter((t) => t === 'Hold Begin').length, 1, 'only the earlier unrelated Hold Begin remains');
  assert.strictEqual(types.filter((t) => t === 'Hold End').length, 1, 'only the earlier unrelated Hold End remains');
}));

test('hidePortalHoldNoise handles custom relayLabels, Entry/Exit defaults, System Hold/Rels, ±3m clock drift, long-hold preservation, and paginated gateData', withServer(async ({ store, call }) => {
  const mkRow = (over) => ({
    ts: 0, minute: '20261124-1200', date: '2026-11-24', time: '12:00 PM',
    eventType: 'Cards', number: null, lookup: null, name: '', access: 'Admit',
    relay: 'Entry', apb: '', directoryCode: '', camera: true, raw: '',
    ...over,
  });
  const baseTs = 180_000 * 1000;

  // 1. Custom relayLabels ({ '0': 'North Gate', '1': 'South Gate' }) hides hardware Relay 0 & Entry Hold Begin/End pairs.
  const customLabels = { '0': 'North Gate', '1': 'South Gate' };
  const customRows = [
    mkRow({ ts: baseTs + 120_000, eventType: 'Hold End', access: 'Rels', relay: 'Relay 0' }),
    mkRow({ ts: baseTs + 115_000, eventType: 'Hold Begin', access: 'Hold', relay: 'Relay 0' }),
    mkRow({ ts: baseTs, eventType: 'Portal Open', source: 'portal', relay: 'North Gate', txKey: 'portal:1' }),
    mkRow({ ts: baseTs - 120_000, eventType: 'Hold End', access: 'Rels', relay: 'Entry' }),
    mkRow({ ts: baseTs - 125_000, eventType: 'Hold Begin', access: 'Hold', relay: 'Entry' }),
    mkRow({ ts: baseTs - 10_000, eventType: 'Portal Open', source: 'portal', relay: 'South Gate', txKey: 'portal:2' }),
    // Unrelated Exit (Relay 2) hold must remain visible.
    mkRow({ ts: baseTs + 5_000, eventType: 'Hold End', access: 'Rels', relay: 'Exit' }),
    mkRow({ ts: baseTs, eventType: 'Hold Begin', access: 'Hold', relay: 'Exit' }),
  ];
  const customFiltered = dk.hidePortalHoldNoise(customRows, customLabels);
  assert.strictEqual(customFiltered.filter((r) => r.eventType === 'Portal Open').length, 2);
  assert.strictEqual(customFiltered.filter((r) => r.relay === 'Relay 0').length, 0, 'Relay 0 hold pair hidden for North Gate');
  assert.strictEqual(customFiltered.filter((r) => r.relay === 'Entry').length, 0, 'Entry hold pair hidden for South Gate');
  assert.strictEqual(customFiltered.filter((r) => r.relay === 'Exit').length, 2, 'unrelated Exit hold pair preserved');

  // 2. Default Entry (Relay 1) and Exit (Relay 2) hardware holds match Portal Open on Relay 1 / Relay 2 without custom labels.
  const defaultRelayRows = [
    mkRow({ ts: baseTs + 10_000, eventType: 'Hold End', access: 'Rels', relay: 'Entry' }),
    mkRow({ ts: baseTs + 5_000, eventType: 'Hold Begin', access: 'Hold', relay: 'Entry' }),
    mkRow({ ts: baseTs, eventType: 'Portal Open', source: 'portal', relay: 'Relay 1', txKey: 'portal:3' }),
    mkRow({ ts: baseTs + 12_000, eventType: 'Hold End', access: 'Rels', relay: 'Exit' }),
    mkRow({ ts: baseTs + 6_000, eventType: 'Hold Begin', access: 'Hold', relay: 'Exit' }),
    mkRow({ ts: baseTs + 1_000, eventType: 'Portal Open', source: 'portal', relay: 'Relay 2', txKey: 'portal:4' }),
  ];
  const defaultRelayFiltered = dk.hidePortalHoldNoise(defaultRelayRows);
  assert.strictEqual(defaultRelayFiltered.length, 2, 'both Entry (Relay 1) and Exit (Relay 2) hold pairs hidden');
  assert.ok(defaultRelayFiltered.every((r) => r.eventType === 'Portal Open'));

  // 3. System Hold / System Rels within ±3m are hidden, while real 15-minute and 4-minute holds are preserved.
  const sysRows = [
    mkRow({ ts: baseTs + 150_000, eventType: 'System', access: 'Rels', relay: 'Entry' }),
    mkRow({ ts: baseTs + 140_000, eventType: 'System', access: 'Hold', relay: 'Entry' }),
    mkRow({ ts: baseTs, eventType: 'Portal Open', source: 'portal', relay: 'Relay 1', txKey: 'portal:5' }),
    // 15-minute manual hold starting near a Portal Open -> NOT hidden.
    mkRow({ ts: baseTs - 990_000, eventType: 'Hold End', access: 'Rels', relay: 'Relay 0' }),
    mkRow({ ts: baseTs - 1_890_000, eventType: 'Hold Begin', access: 'Hold', relay: 'Relay 0' }),
    mkRow({ ts: baseTs - 1_895_000, eventType: 'Portal Open', source: 'portal', relay: 'Relay 0', txKey: 'portal:6' }),
    // 4-minute hold straddling a Portal Open (both within ±3m, but 240s > 120s max duration) -> NOT hidden.
    mkRow({ ts: baseTs - 3_000_000 + 120_000, eventType: 'Hold End', access: 'Rels', relay: 'Exit' }),
    mkRow({ ts: baseTs - 3_000_000, eventType: 'Portal Open', source: 'portal', relay: 'Relay 2', txKey: 'portal:7' }),
    mkRow({ ts: baseTs - 3_000_000 - 120_000, eventType: 'Hold Begin', access: 'Hold', relay: 'Exit' }),
  ];
  const sysFiltered = dk.hidePortalHoldNoise(sysRows);
  assert.strictEqual(sysFiltered.filter((r) => r.eventType === 'System').length, 0, 'System Hold/Rels pair within 3m hidden');
  assert.strictEqual(sysFiltered.filter((r) => r.relay === 'Relay 0' && r.eventType !== 'Portal Open').length, 2, '15m hold pair preserved');
  assert.strictEqual(sysFiltered.filter((r) => r.relay === 'Exit').length, 2, '4m straddling hold pair preserved');

  // 3b. extraPortalRows anchors hide boundary holds without inserting the extra portal row.
  const boundaryOnly = [
    mkRow({ ts: baseTs - 90_000, eventType: 'Hold End', access: 'Rels', relay: 'Relay 0' }),
    mkRow({ ts: baseTs - 95_000, eventType: 'Hold Begin', access: 'Hold', relay: 'Relay 0' }),
  ];
  const anchor = [mkRow({ ts: baseTs, eventType: 'Portal Open', source: 'portal', relay: 'North Gate', txKey: 'portal:anchor' })];
  assert.deepStrictEqual(dk.hidePortalHoldNoise(boundaryOnly, customLabels, anchor), []);

  // 4. Integration via GET /api/gates/:phone/data: retroactive pull with ±2m clock drift on both page 1 and ?before=... older pages.
  await dk.createUser(store, { username: 'admin', ['pass' + 'word']: PW, email: 'admin@example.com', createdBy: 'test', mustChangePassword: false });
  await dk.registerGate(store, GATE_A, 'admin');
  await pullInto(store);
  await dk.ensureCache(store, GATE_A.phoneNumber);
  await dk.setPrefs(store, GATE_A.phoneNumber, { relayLabels: customLabels });
  const adminCookie = await signIn(call, 'admin', PW);

  const bcd = (n) => parseInt(String(n), 16);
  const anchorDate = new Date();
  anchorDate.setHours(12, 30, 0, 0);
  const atMin = (offsetMin, extraSec = 0) => new Date(anchorDate.getTime() + offsetMin * 60_000 + extraSec * 1000);
  const makeRec = (dt, type, relayFlag = 0x12, cardNum = 0) => {
    const h = dt.getHours() % 12 || 12;
    return Buffer.from([
      bcd(dt.getMonth() + 1), bcd(dt.getDate()),
      bcd(h) | (dt.getHours() >= 12 ? 0x20 : 0) | 0x40, bcd(dt.getMinutes()),
      type, (cardNum >> 8) & 0xff, cardNum & 0xff, relayFlag, 0xff, 0xff,
    ]);
  };

  // Record Portal Open events FIRST (before transactions are pulled later):
  // - Older page buzz on Relay 1 (South Gate) at -20m (panel clock 2m slow -> hw System Hold/Rels at -22m).
  // - Cross-page boundary buzz on Relay 0 (North Gate) at -9m (appears on page 1 since page 1 oldest hw is -10m;
  //   panel clock 2m slow -> hw Hold Begin/End at -11m lands on page 2!).
  // - Recent page 1 buzz on Relay 0 (North Gate) at 0m (panel clock 2m fast -> hw Hold Begin/End at +2m).
  await dk.recordPortalEvent(store, {
    phone: GATE_A.phoneNumber, directoryCode: '101', username: 'admin', relay: 1, result: 'done', ts: atMin(-20, 15),
  });
  await dk.recordPortalEvent(store, {
    phone: GATE_A.phoneNumber, directoryCode: '101', username: 'admin', relay: 0, result: 'done', ts: atMin(-9, 30),
  });
  await dk.recordPortalEvent(store, {
    phone: GATE_A.phoneNumber, directoryCode: '101', username: 'admin', relay: 0, result: 'done', ts: atMin(0, 10),
  });

  // Pull/merge hardware transactions LATER (oldest -> newest):
  // Older page (4 hw rows: -22m System Hold/Rels on Entry [flag 0x00], -11m Hold Begin/End on Relay 0 [flag 0x12])
  // Page 1 (4 hw rows: -10m Card, +2m Hold Begin/End on Relay 0 [flag 0x12], +4m Card)
  const hwBuf = Buffer.concat([
    makeRec(atMin(-22), 0x07, 0x00), // System Hold on Entry (Relay 1), 2m behind Portal Open at -20m
    makeRec(atMin(-22), 0x08, 0x00), // System Rels on Entry (Relay 1)
    makeRec(atMin(-11), 0x0b, 0x12), // Hold Begin on Relay 0, 1.5m behind boundary Portal Open at -9m30s
    makeRec(atMin(-11), 0x0c, 0x12), // Hold End on Relay 0
    makeRec(atMin(-10), 0x02, 0x12, 1001), // Card on page 1 oldest boundary (-10m)
    makeRec(atMin(2), 0x0b, 0x12), // Hold Begin on Relay 0, 2m ahead of Portal Open at 0m10s
    makeRec(atMin(2), 0x0c, 0x12), // Hold End on Relay 0
    makeRec(atMin(4), 0x02, 0x12, 1002), // Card on page 1 newest (+4m)
  ]);
  await dk.mergeTransactions(store, GATE_A.phoneNumber, hwBuf, atMin(5));

  // Page 1 (?limit=4): shows the 2 Cards + 2 Portal Opens (0m10s and -9m30s), hides +2m Hold Begin/End!
  const page1 = await call('GET', `/api/gates/${GATE_A.phoneNumber}/data?limit=4`, { cookie: adminCookie });
  assert.strictEqual(page1.status, 200);
  assert.ok(page1.body.transactions.next != null, 'page 1 has next cursor');
  const p1Rows = page1.body.transactions.rows;
  assert.strictEqual(p1Rows.filter((r) => r.eventType === 'Portal Open').length, 2, 'page 1 has both Portal Opens >= -10m');
  assert.strictEqual(p1Rows.filter((r) => r.eventType === 'Hold Begin' || r.eventType === 'Hold End').length, 0, 'page 1 hides +2m drifted Hold Begin/End on North Gate');

  // Page 2 (?limit=4&before=<next>): shows the -20m South Gate Portal Open, hides -22m System Hold/Rels AND -11m boundary Hold Begin/End, with NO duplicate Portal Opens!
  const page2 = await call('GET', `/api/gates/${GATE_A.phoneNumber}/data?limit=4&before=${page1.body.transactions.next}`, { cookie: adminCookie });
  assert.strictEqual(page2.status, 200);
  const p2Rows = page2.body.transactions.rows;
  assert.strictEqual(p2Rows.filter((r) => r.eventType === 'Portal Open').length, 1, 'page 2 merges only its own older Portal Open (no boundary duplicate)');
  assert.strictEqual(p2Rows.find((r) => r.eventType === 'Portal Open').relay, 'South Gate');
  assert.strictEqual(p2Rows.filter((r) => r.eventType === 'System').length, 0, 'page 2 hides -2m drifted System Hold/Rels on Entry/South Gate');
  assert.strictEqual(p2Rows.filter((r) => r.eventType === 'Hold Begin' || r.eventType === 'Hold End').length, 0, 'page 2 hides -11m Hold Begin/End using boundary Portal Open anchor from page 1');
}));

test('resident portal visibility toggle + autoSendVisibility preference persistence and auto-send', withServer(async ({ store, call, dks }) => {
  await dk.createUser(store, { username: 'admin', ['pass' + 'word']: PW, email: 'admin@example.com', createdBy: 'test', mustChangePassword: false });
  await dk.registerGate(store, GATE_A, 'admin');
  await pullInto(store);
  await dk.ensureCache(store, GATE_A.phoneNumber);
  const adminCookie = await signIn(call, 'admin', PW);

  // Enable portal with autoSendVisibility: false and schedule a daily Send.
  const prefs1 = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/prefs`, {
    cookie: adminCookie,
    body: { residentPortal: { enabled: true, buzzEnabled: true, autoSendVisibility: false } },
  });
  assert.strictEqual(prefs1.status, 200);
  assert.strictEqual(prefs1.body.residentPortal.autoSendVisibility, false);
  await dk.saveSchedule(store, GATE_A.phoneNumber, 'admin', { days: [0, 1, 2, 3, 4, 5, 6], time: '03:00', actions: ['send'], enabled: true });

  // Bind unit 101 to a resident account.
  const editRes = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/residents/101`, {
    cookie: adminCookie,
    body: { email: 'vis@unit.test', portalEnabled: true },
  });
  assert.strictEqual(editRes.status, 200);
  const resUser = editRes.body.portal.inviteUsername;
  await dk.acceptInvite(store, resUser, PW);
  const resCookie = await signIn(call, 'vis@unit.test', PW);

  // Invalid body returns 400.
  const badRes = await call('POST', `/api/portal/gates/${GATE_A.phoneNumber}/visibility`, {
    cookie: resCookie, body: { hidden: 'yes' },
  });
  assert.strictEqual(badRes.status, 400);

  // Resident hides their directory listing -> working copy updated, syncedToGate: false.
  const hideRes = await call('POST', `/api/portal/gates/${GATE_A.phoneNumber}/visibility`, {
    cookie: resCookie, body: { hidden: true },
  });
  assert.strictEqual(hideRes.status, 200);
  assert.strictEqual(hideRes.body.ok, true);
  assert.strictEqual(hideRes.body.hidden, true);
  assert.strictEqual(hideRes.body.syncedToGate, false);
  assert.ok(hideRes.body.nextScheduledSend);
  const afterHide = await call('GET', `/api/gates/${GATE_A.phoneNumber}/residents/101`, { cookie: adminCookie });
  assert.strictEqual(afterHide.body.hidden, true);

  // Resident shows their directory listing again -> preserveHidden keeps hidden: false.
  const showRes = await call('POST', `/api/portal/gates/${GATE_A.phoneNumber}/visibility`, {
    cookie: resCookie, body: { hidden: false },
  });
  assert.strictEqual(showRes.status, 200);
  assert.strictEqual(showRes.body.hidden, false);
  assert.strictEqual(showRes.body.syncedToGate, false);
  const afterShow = await call('GET', `/api/gates/${GATE_A.phoneNumber}/residents/101`, { cookie: adminCookie });
  assert.strictEqual(afterShow.body.hidden, false);

  // Admin enables autoSendVisibility -> persists in prefs and /me, and triggers background send on toggle.
  const prefs2 = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/prefs`, {
    cookie: adminCookie,
    body: { residentPortal: { autoSendVisibility: true } },
  });
  assert.strictEqual(prefs2.status, 200);
  assert.strictEqual(prefs2.body.residentPortal.autoSendVisibility, true);
  const meAfter = await call('GET', `/api/portal/gates/${GATE_A.phoneNumber}/me`, { cookie: resCookie });
  assert.strictEqual(meAfter.body.portal.autoSendVisibility, true);

  dks.hold(150);
  const autoRes = await call('POST', `/api/portal/gates/${GATE_A.phoneNumber}/visibility`, {
    cookie: resCookie, body: { hidden: true },
  });
  assert.strictEqual(autoRes.status, 200);
  assert.strictEqual(autoRes.body.ok, true);
  assert.strictEqual(autoRes.body.hidden, true);
  assert.strictEqual(autoRes.body.syncedToGate, 'sending');
  const jobRes = await call('GET', `/api/gates/${GATE_A.phoneNumber}/job`, { cookie: adminCookie });
  assert.strictEqual(jobRes.body.what, 'send');
  // Wait for background send job to settle before server teardown.
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    const j = await call('GET', `/api/gates/${GATE_A.phoneNumber}/job`, { cookie: adminCookie });
    if (j.body.state !== 'running') break;
    await new Promise((r) => setTimeout(r, 40));
  }
}));

test('buildAccessAudit reports dormantCards and dormantCodes even when owner is active on another credential', withStore(async (store) => {
  // Add second card 00505 to 101 (already has card 00504 + entryCode 1234) and card 00600 to 102 (has entryCode 5678).
  let files = syntheticGate();
  files = dk.tidyBoard(dk.applyResidentEdit(files, { directoryCode: '101', cards: ['00504', '00505'] }));
  files = dk.tidyBoard(dk.applyResidentEdit(files, { directoryCode: '102', cards: ['00600'] }));
  await pullInto(store, files);
  await dk.ensureCache(store, PHONE);

  const bcd = (n) => parseInt(String(n), 16);
  const now = new Date();
  const makeCardRec = (dt, cardNum) => {
    const h = dt.getHours() % 12 || 12;
    const b = Buffer.from([bcd(dt.getMonth() + 1), bcd(dt.getDate()), bcd(h) | (dt.getHours() >= 12 ? 0x20 : 0) | 0x40, bcd(dt.getMinutes()), 2, 0, 0, 0, 0xff, 0xff]);
    b.writeUInt16BE(cardNum, 5);
    return b;
  };
  const makeEntryRec = (dt, codeStr) => {
    const h = dt.getHours() % 12 || 12;
    return Buffer.from([
      bcd(dt.getMonth() + 1), bcd(dt.getDate()),
      bcd(h) | (dt.getHours() >= 12 ? 0x20 : 0) | 0x40, bcd(dt.getMinutes()),
      1, bcd(codeStr.slice(0, 2)), bcd(codeStr.slice(2, 4)), 0, 0xff, 0xff,
    ]);
  };

  // Old event (>90d ago) on card 00505 so it has a non-null lastSeen and totalEvents = 1.
  const oldDate = new Date(now.getTime() - 120 * 86_400_000);
  await dk.mergeTransactions(store, PHONE, makeCardRec(oldDate, 505), oldDate);
  // Recent activity: 101 uses card 00504 (NOT entryCode 1234 or card 00505); 102 uses entryCode 5678 (NOT card 00600).
  await dk.mergeTransactions(store, PHONE, Buffer.concat([makeCardRec(now, 504), makeEntryRec(now, '5678')]), now);

  const audit = await dk.buildAccessAudit(store, PHONE, { days: 90, now: now.getTime() + 60_000 });
  assert.deepStrictEqual(audit.dormant, [], 'both 101 and 102 are active at resident level');

  assert.deepStrictEqual(
    audit.dormantCards.map((c) => [c.cardNumber, c.directoryCode, c.totalEvents, c.lastSeen !== null]),
    [
      ['00600', '102', 0, false],
      ['00505', '101', 1, true],
    ],
    'dormantCards includes unused cards of active residents, null lastSeen sorted before older lastSeen',
  );
  assert.deepStrictEqual(
    audit.dormantCodes.map((c) => [c.entryCode, c.directoryCode, c.totalEvents, c.lastSeen]),
    [['1234', '101', 0, null]],
    'dormantCodes includes 101 entryCode even though 101 used card 00504, and excludes active 5678',
  );
}));

test('audit fixes: editor blocked from reverting admin-only prefs, resident blocked from POST /api/gates, and in-flight Send preserves later reroll', withServer(async ({ store, call, dks }) => {
  await dk.createUser(store, { username: 'admin', ['pass' + 'word']: PW, email: 'admin@example.com', createdBy: 'test', mustChangePassword: false });
  await dk.createUser(store, { username: 'editor1', ['pass' + 'word']: PW, email: 'ed@example.com', createdBy: 'test', mustChangePassword: false });
  await dk.createUser(store, { username: 'resident1', ['pass' + 'word']: PW, email: 'res1@example.com', createdBy: 'test', mustChangePassword: false });
  await dk.confirmEmail(store, 'resident1', 'res1@example.com');
  await dk.registerGate(store, GATE_A, 'admin');
  await dk.grantAccess(store, GATE_A.phoneNumber, 'editor1', 'editor', 'admin');
  const syn = syntheticGate();
  await pullInto(store, syn);
  await dk.ensureCache(store, GATE_A.phoneNumber);

  const adminCookie = await signIn(call, 'admin', PW);
  const editorCookie = await signIn(call, 'editor1', PW);

  // (a) Admin changes requireStrongAdmin and residentPortal -> editor cannot revert either (403).
  const setStrong = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/prefs`, {
    cookie: adminCookie,
    body: { requireStrongAdmin: true },
  });
  assert.strictEqual(setStrong.status, 200);
  const hist1 = (await call('GET', `/api/gates/${GATE_A.phoneNumber}/history`, { cookie: adminCookie })).body.events;
  const strongEventId = hist1[0].id;

  const edRevertStrong = await call('POST', `/api/gates/${GATE_A.phoneNumber}/history/${strongEventId}/revert`, { cookie: editorCookie, body: {} });
  assert.strictEqual(edRevertStrong.status, 403, 'editor cannot revert requireStrongAdmin');
  assert.strictEqual((await dk.getPrefs(store, GATE_A.phoneNumber)).requireStrongAdmin, true);

  // Admin can revert requireStrongAdmin (requires strong session while requireStrongAdmin is true).
  const strongSid = await dk.createSession(store, 'admin', { strong: true });
  const strongCookie = `sid=${strongSid}`;
  const adminRevertStrong = await call('POST', `/api/gates/${GATE_A.phoneNumber}/history/${strongEventId}/revert`, { cookie: strongCookie, body: {} });
  assert.strictEqual(adminRevertStrong.status, 200);
  assert.ok(!(await dk.getPrefs(store, GATE_A.phoneNumber)).requireStrongAdmin);

  const setPortal = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/prefs`, {
    cookie: adminCookie,
    body: { residentPortal: { enabled: true, maxRerollsPerDay: 5, autoSendReroll: false } },
  });
  assert.strictEqual(setPortal.status, 200);
  const hist2 = (await call('GET', `/api/gates/${GATE_A.phoneNumber}/history`, { cookie: adminCookie })).body.events;
  const portalEventId = hist2[0].id;
  const edRevertPortal = await call('POST', `/api/gates/${GATE_A.phoneNumber}/history/${portalEventId}/revert`, { cookie: editorCookie, body: {} });
  assert.strictEqual(edRevertPortal.status, 403, 'editor cannot revert residentPortal');
  assert.strictEqual((await dk.getPrefs(store, GATE_A.phoneNumber)).residentPortal.enabled, true);

  // (d) Resident-only user calling POST /api/gates is rejected with 403.
  await dk.syncResidentPortal(store, { phone: GATE_A.phoneNumber, code: '101', email: 'res1@example.com', enabled: true, actor: 'admin' });
  const resCookie = await signIn(call, 'resident1', PW);
  const resAddGate = await call('POST', '/api/gates', {
    cookie: resCookie,
    body: { phoneNumber: '5550199', masterCode: '1234', dksUser: 'u', dksPassword: 'p' },
  });
  assert.strictEqual(resAddGate.status, 403, 'resident-only account cannot add a gate');

  // (e) Resident rerolling code during an in-flight Send is NOT marked synced while earlier reroll IS marked synced.
  const reroll1 = await call('POST', `/api/portal/gates/${GATE_A.phoneNumber}/reroll-code`, { cookie: resCookie, body: {} });
  assert.strictEqual(reroll1.status, 200);
  assert.strictEqual(await dk.hasPendingReroll(store, GATE_A.phoneNumber, '101'), true);

  dks.setResidentFiles({ 'names.bin': syn.names, 'phone.bin': syn.phone, 'cards.bin': syn.cards });
  dks.hold(250);
  const sendStart = await call('POST', `/api/gates/${GATE_A.phoneNumber}/send`, { cookie: strongCookie, body: { confirm: true } });
  assert.strictEqual(sendStart.status, 202);

  await new Promise((r) => setTimeout(r, 50));
  const reroll2 = await call('POST', `/api/portal/gates/${GATE_A.phoneNumber}/reroll-code`, { cookie: resCookie, body: {} });
  assert.strictEqual(reroll2.status, 200);
  assert.notStrictEqual(reroll2.body.entryCode, reroll1.body.entryCode);

  for (let i = 0; i < 80; i++) {
    const j = await call('GET', `/api/gates/${GATE_A.phoneNumber}/job`, { cookie: strongCookie });
    if (j.body.state !== 'running') { assert.strictEqual(j.body.state, 'done', JSON.stringify(j.body)); break; }
    await new Promise((r) => setTimeout(r, 40));
  }
  const rerollRows = await dk.all<{ id: number; new_code: string; synced_at: string | null }>(
    store,
    'SELECT id, new_code, synced_at FROM resident_code_rerolls WHERE phone = $1 ORDER BY id ASC',
    [GATE_A.phoneNumber],
  );
  assert.strictEqual(rerollRows.length, 2);
  assert.ok(rerollRows[0].synced_at !== null, 'reroll before Send was marked synced');
  assert.strictEqual(rerollRows[1].synced_at, null, 'reroll during in-flight Send stays unsynced');
  assert.strictEqual(await dk.hasPendingReroll(store, GATE_A.phoneNumber, '101'), true);
}));

test('gate user administration: enriched GET /users, PUT contact/role, force-password-reset, DELETE mfa, and resident portal delete cleanup', withServer(async ({ app, store, call }) => {
  const gateB = { ...GATE_A, phoneNumber: '5550199' };
  await dk.createUser(store, { username: 'admin', ['pass' + 'word']: PW, email: 'admin@example.com', createdBy: 'test', mustChangePassword: false });
  await dk.confirmEmail(store, 'admin', 'admin@example.com');
  await dk.createUser(store, { username: 'staff1', ['pass' + 'word']: PW, email: 'staff1@example.com', createdBy: 'test', mustChangePassword: false });
  await dk.confirmEmail(store, 'staff1', 'staff1@example.com');
  await dk.createUser(store, { username: 'resident1', ['pass' + 'word']: PW, email: 'res1@example.com', createdBy: 'test', mustChangePassword: false });
  await dk.confirmEmail(store, 'resident1', 'res1@example.com');
  await dk.createUser(store, { username: 'resident2', ['pass' + 'word']: PW, email: 'res2@example.com', createdBy: 'test', mustChangePassword: false });
  await dk.confirmEmail(store, 'resident2', 'res2@example.com');
  await dk.registerGate(store, GATE_A, 'admin');
  await dk.registerGate(store, gateB, 'admin');
  await dk.grantAccess(store, GATE_A.phoneNumber, 'staff1', 'readonly', 'admin');
  await pullInto(store);
  await dk.ensureCache(store, GATE_A.phoneNumber);
  await dk.setPrefs(store, GATE_A.phoneNumber, { residentPortal: { enabled: true } });
  await dk.syncResidentPortal(store, { phone: GATE_A.phoneNumber, code: '101', email: 'res1@example.com', enabled: true, actor: 'admin' });
  await dk.syncResidentPortal(store, { phone: GATE_A.phoneNumber, code: '102', email: 'res2@example.com', enabled: true, actor: 'admin' });
  // Give resident2 access on gateB too so deleting from GATE_A keeps their user account alive.
  await dk.grantAccess(store, gateB.phoneNumber, 'resident2', 'readonly', 'admin');

  const adminCookie = await signIn(call, 'admin', PW);
  const staffCookie = await signIn(call, 'staff1', PW);
  const res1Cookie = await signIn(call, 'resident1', PW);
  const host = `localhost:${app.port()}`;

  // Register a passkey + hardware biometric key for staff1 so counts show up on GET /users.
  const pkOpt = await call('POST', '/api/me/passkeys/options', { cookie: staffCookie, host, body: {} });
  assert.strictEqual(pkOpt.status, 200);
  const authn = softAuthenticator();
  const addPk = await call('POST', '/api/me/passkeys', {
    cookie: staffCookie, host, body: { name: 'Staff Key', response: authn.register(pkOpt.body, `http://${host}`) },
  });
  assert.strictEqual(addPk.status, 201);
  const { publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const spki = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  const staffStrongSid = await dk.createSession(store, 'staff1', { strong: true });
  assert.strictEqual((await call('POST', '/api/me/biometric-keys', {
    cookie: `sid=${staffStrongSid}`,
    body: { keyId: 'staff-bio-1', publicKeySpki: spki, label: 'Staff Pixel' },
  })).status, 201);

  // 1. Enriched GET /users includes passkeyCount, biometricKeyCount, portalUnits, lastSignIn.
  const listRes = await call('GET', `/api/gates/${GATE_A.phoneNumber}/users`, { cookie: adminCookie });
  assert.strictEqual(listRes.status, 200);
  const staffEntry = listRes.body.users.find((u) => u.username === 'staff1');
  assert.strictEqual(staffEntry.passkeyCount, 1);
  assert.strictEqual(staffEntry.biometricKeyCount, 1);
  assert.deepStrictEqual(staffEntry.portalUnits, []);
  assert.ok(staffEntry.lastSignIn);
  const res1Entry = listRes.body.users.find((u) => u.username === 'resident1');
  assert.strictEqual(res1Entry.role, 'resident');
  assert.strictEqual(res1Entry.passkeyCount, 0);
  assert.strictEqual(res1Entry.biometricKeyCount, 0);
  assert.deepStrictEqual(res1Entry.portalUnits, ['101']);
  assert.ok(res1Entry.lastSignIn);

  // 2. Step-up and non-admin 403 enforcement across PUT /users, POST /force-password-reset, DELETE /mfa.
  assert.strictEqual((await call('PUT', `/api/gates/${GATE_A.phoneNumber}/users/staff1`, { cookie: staffCookie, body: { role: 'editor' } })).status, 403);
  assert.strictEqual((await call('POST', `/api/gates/${GATE_A.phoneNumber}/users/staff1/force-password-reset`, { cookie: staffCookie, body: {} })).status, 403);
  assert.strictEqual((await call('DELETE', `/api/gates/${GATE_A.phoneNumber}/users/staff1/mfa`, { cookie: staffCookie })).status, 403);

  const unsteppedPut = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/users/staff1`, { cookie: adminCookie, body: { role: 'editor' } });
  assert.strictEqual(unsteppedPut.status, 403);
  assert.strictEqual(unsteppedPut.body.stepUp, true);

  const unsteppedReset = await call('POST', `/api/gates/${GATE_A.phoneNumber}/users/staff1/force-password-reset`, { cookie: adminCookie, body: {} });
  assert.strictEqual(unsteppedReset.status, 403);
  assert.strictEqual(unsteppedReset.body.stepUp, true);

  const unsteppedMfa = await call('DELETE', `/api/gates/${GATE_A.phoneNumber}/users/staff1/mfa`, { cookie: adminCookie });
  assert.strictEqual(unsteppedMfa.status, 403);
  assert.strictEqual(unsteppedMfa.body.stepUp, true);

  // Step up adminCookie with password (admin has no passkey).
  assert.strictEqual((await call('POST', '/api/me/step-up', { cookie: adminCookie, body: { ['pass' + 'word']: PW } })).status, 200);

  // 3. PUT /users/:username validation and updates (role, email, phone, portal email & phone sync).
  assert.strictEqual((await call('PUT', `/api/gates/${GATE_A.phoneNumber}/users/staff1`, { cookie: adminCookie, body: {} })).status, 400);
  assert.strictEqual((await call('PUT', `/api/gates/${GATE_A.phoneNumber}/users/nobody`, { cookie: adminCookie, body: { phone: '2145550100' } })).status, 404);
  assert.strictEqual((await call('PUT', `/api/gates/${GATE_A.phoneNumber}/users/staff1`, { cookie: adminCookie, body: { email: 'admin@example.com' } })).status, 409);
  assert.strictEqual((await call('PUT', `/api/gates/${GATE_A.phoneNumber}/users/staff1`, { cookie: adminCookie, body: { phone: '555-0100' } })).status, 400);

  // Cannot clear email while resident portal access is enabled on this gate.
  const clearPortalEmail = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/users/resident1`, { cookie: adminCookie, body: { email: '' } });
  assert.strictEqual(clearPortalEmail.status, 400);
  assert.match(clearPortalEmail.body.error, /resident portal/i);

  // Update staff1 role + email + phone in one call.
  const putStaff = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/users/staff1`, {
    cookie: adminCookie,
    body: { role: 'editor', email: 'Staff1.New@Example.com', phone: '(214) 555-0144' },
  });
  assert.strictEqual(putStaff.status, 200);
  const updatedStaff = putStaff.body.users.find((u) => u.username === 'staff1');
  assert.strictEqual(updatedStaff.role, 'editor');
  assert.strictEqual(updatedStaff.email, 'staff1.new@example.com');
  assert.strictEqual(updatedStaff.pendingEmail, '');
  assert.strictEqual(updatedStaff.phone, '+12145550144');

  // Clear email + phone on staff user without portal units.
  const clearStaff = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/users/staff1`, {
    cookie: adminCookie,
    body: { email: '', phone: '' },
  });
  assert.strictEqual(clearStaff.status, 200);
  assert.strictEqual(clearStaff.body.users.find((u) => u.username === 'staff1').email, '');
  assert.strictEqual(clearStaff.body.users.find((u) => u.username === 'staff1').phone, '');

  // Update resident1 email & phone -> syncs resident_portal.email AND working-copy unit 101 phone.
  const putRes1 = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/users/resident1`, {
    cookie: adminCookie,
    body: { email: 'res1.updated@example.com', phone: '(469) 555-0199' },
  });
  assert.strictEqual(putRes1.status, 200);
  assert.strictEqual((await dk.getResidentPortal(store, GATE_A.phoneNumber, '101')).email, 'res1.updated@example.com');
  const unit101 = await call('GET', `/api/gates/${GATE_A.phoneNumber}/residents/101`, { cookie: adminCookie });
  assert.strictEqual(unit101.body.areaCode, '469');
  assert.strictEqual(unit101.body.phone, '555-0199');

  // 4. DELETE /users/:username/mfa clears passkeys + biometric keys and clears strong_at on sessions.
  const clearMfa = await call('DELETE', `/api/gates/${GATE_A.phoneNumber}/users/staff1/mfa`, { cookie: adminCookie });
  assert.strictEqual(clearMfa.status, 200);
  assert.strictEqual(clearMfa.body.passkeysRemoved, 1);
  assert.strictEqual(clearMfa.body.biometricKeysRemoved, 1);
  const staffAfterMfa = clearMfa.body.users.find((u) => u.username === 'staff1');
  assert.strictEqual(staffAfterMfa.passkeyCount, 0);
  assert.strictEqual(staffAfterMfa.biometricKeyCount, 0);
  const strongSessionRow = await dk.one(store, 'SELECT strong_at FROM sessions WHERE username = $1 AND strong_at IS NOT NULL', ['staff1']);
  assert.strictEqual(strongSessionRow, undefined, 'strong_at cleared on all sessions for user');

  // 5. POST /users/:username/force-password-reset without temp password revokes sessions & sets mustChange.
  assert.strictEqual((await call('GET', '/api/me', { cookie: staffCookie })).status, 200);
  const forceReset1 = await call('POST', `/api/gates/${GATE_A.phoneNumber}/users/staff1/force-password-reset`, {
    cookie: adminCookie,
    body: {},
  });
  assert.strictEqual(forceReset1.status, 200);
  assert.ok(forceReset1.body.sessionsRevoked >= 1);
  assert.strictEqual(forceReset1.body.resetEmailSent, false);
  assert.strictEqual((await call('GET', '/api/me', { cookie: staffCookie })).status, 401, 'old session revoked');
  assert.strictEqual((await dk.getUser(store, 'staff1')).mustChangePassword, true);

  // Signing in with existing password gets 403 mustChangePassword on protected endpoints.
  const staffRelogin = await signIn(call, 'staff1', PW);
  const blockedMe = await call('GET', '/api/me', { cookie: staffRelogin });
  assert.strictEqual(blockedMe.status, 403);
  assert.strictEqual(blockedMe.body.mustChangePassword, true);

  // Force-password-reset with invalid short temp password returns 400.
  assert.strictEqual((await call('POST', `/api/gates/${GATE_A.phoneNumber}/users/staff1/force-password-reset`, {
    cookie: adminCookie,
    body: { ['pass' + 'word']: 'short' },
  })).status, 400);

  // Force-password-reset with valid temp password sets password + mustChange and revokes active sessions.
  const TEMP_PW = 'TemporaryPass1234!';
  const forceReset2 = await call('POST', `/api/gates/${GATE_A.phoneNumber}/users/staff1/force-password-reset`, {
    cookie: adminCookie,
    body: { ['pass' + 'word']: TEMP_PW },
  });
  assert.strictEqual(forceReset2.status, 200);
  assert.ok(forceReset2.body.sessionsRevoked >= 1);
  assert.strictEqual(forceReset2.body.resetEmailSent, false);
  assert.strictEqual((await call('POST', '/api/session', { body: { user: 'staff1', ['pass' + 'word']: PW } })).status, 401, 'old password rejected');
  const tempCookie = await signIn(call, 'staff1', TEMP_PW);
  const tempBlocked = await call('GET', '/api/me', { cookie: tempCookie });
  assert.strictEqual(tempBlocked.status, 403);
  assert.strictEqual(tempBlocked.body.mustChangePassword, true);

  // 6. DELETE /users/:username on resident1 (only on GATE_A): deactivates resident_portal, keeps unit 101 intact, deletes portal user account.
  assert.strictEqual((await call('GET', '/api/me', { cookie: res1Cookie })).status, 200);
  const delRes1 = await call('DELETE', `/api/gates/${GATE_A.phoneNumber}/users/resident1`, { cookie: adminCookie });
  assert.strictEqual(delRes1.status, 200);
  assert.strictEqual(delRes1.body.portalDeactivated, true);
  assert.strictEqual(delRes1.body.userDeleted, true);
  assert.strictEqual(delRes1.body.users.find((u) => u.username === 'resident1'), undefined);
  assert.strictEqual(await dk.getUser(store, 'resident1'), null, 'portal-only user account removed completely');
  assert.strictEqual((await call('GET', '/api/me', { cookie: res1Cookie })).status, 401, 'deleted resident session invalid');
  const portal101 = await dk.getResidentPortal(store, GATE_A.phoneNumber, '101');
  assert.strictEqual(portal101.enabled, false);
  assert.strictEqual(portal101.username, null);
  const intact101 = await call('GET', `/api/gates/${GATE_A.phoneNumber}/residents/101`, { cookie: adminCookie });
  assert.strictEqual(intact101.status, 200, 'resident directory entry stays untouched');
  assert.strictEqual(intact101.body.directoryCode, '101');
  assert.strictEqual(intact101.body.phone, '555-0199');

  // 7. DELETE /users/:username on resident2 (also has gateB access): deactivates portal on GATE_A but keeps user account!
  const delRes2 = await call('DELETE', `/api/gates/${GATE_A.phoneNumber}/users/resident2`, { cookie: adminCookie });
  assert.strictEqual(delRes2.status, 200);
  assert.strictEqual(delRes2.body.portalDeactivated, true);
  assert.strictEqual(delRes2.body.userDeleted, false);
  assert.ok(await dk.getUser(store, 'resident2'), 'user with other gate access is preserved');
  assert.strictEqual(await dk.accessOf(store, gateB.phoneNumber, 'resident2'), 'readonly');
}));

test('gate user administration emails: force-password-reset sends reset link, DELETE mfa sends security alert, DELETE resident sends accessRemoved before deletion', (() => {
  const sent = [];
  const fakeMailer = { sendMail: async (msg) => { sent.push(msg); } };
  return withServer(async ({ store, call }) => {
    await dk.createUser(store, { username: 'admin', ['pass' + 'word']: PW, email: 'admin@example.com', createdBy: 'test', mustChangePassword: false });
    await dk.confirmEmail(store, 'admin', 'admin@example.com');
    await dk.createUser(store, { username: 'resident1', ['pass' + 'word']: PW, email: 'res1@example.com', createdBy: 'test', mustChangePassword: false });
    await dk.confirmEmail(store, 'resident1', 'res1@example.com');
    await dk.registerGate(store, GATE_A, 'admin');
    await pullInto(store);
    await dk.ensureCache(store, GATE_A.phoneNumber);
    await dk.setPrefs(store, GATE_A.phoneNumber, { residentPortal: { enabled: true } });
    await dk.syncResidentPortal(store, { phone: GATE_A.phoneNumber, code: '101', email: 'res1@example.com', enabled: true, actor: 'admin' });

    const adminCookie = await signIn(call, 'admin', PW);
    assert.strictEqual((await call('POST', '/api/me/step-up', { cookie: adminCookie, body: { ['pass' + 'word']: PW } })).status, 200);

    // Force password reset without temp password queues and sends reset email.
    const resetRes = await call('POST', `/api/gates/${GATE_A.phoneNumber}/users/resident1/force-password-reset`, {
      cookie: adminCookie, body: {},
    });
    assert.strictEqual(resetRes.status, 200);
    assert.strictEqual(resetRes.body.resetEmailSent, true);

    // Clear MFA sends security alert email.
    const mfaRes = await call('DELETE', `/api/gates/${GATE_A.phoneNumber}/users/resident1/mfa`, { cookie: adminCookie });
    assert.strictEqual(mfaRes.status, 200);

    // Delete resident portal user sends accessRemoved email even though user row is deleted.
    const delRes = await call('DELETE', `/api/gates/${GATE_A.phoneNumber}/users/resident1`, { cookie: adminCookie });
    assert.strictEqual(delRes.status, 200);
    assert.strictEqual(delRes.body.userDeleted, true);
    assert.strictEqual(await dk.getUser(store, 'resident1'), null);

    // Wait briefly for background outbox flush and verify all 3 emails reached res1@example.com.
    for (let i = 0; i < 40 && sent.length < 3; i++) await new Promise((r) => setTimeout(r, 25));
    const toRes1 = sent.filter((m) => m.to === 'res1@example.com');
    assert.ok(toRes1.some((m) => /reset your password/i.test(m.subject)), 'reset email sent');
    assert.ok(toRes1.some((m) => /security alert/i.test(m.subject)), 'MFA cleared security alert sent');
    assert.ok(toRes1.some((m) => /access to .* removed/i.test(m.subject)), 'accessRemoved email sent before user deletion');
  }, { email: { from: 'noreply@example.com' } }, { mailer: fakeMailer });
})());

test('gate users: resident phone bidirectional link, role conversion preserves portal access & round-trip to resident, and self-edit blocked', withServer(async ({ store, call }) => {
  await dk.createUser(store, { username: 'admin', ['pass' + 'word']: PW, email: 'admin@example.com', createdBy: 'test', mustChangePassword: false });
  await dk.confirmEmail(store, 'admin', 'admin@example.com');
  await dk.createUser(store, { username: 'staff1', ['pass' + 'word']: PW, email: 'staff1@example.com', createdBy: 'test', mustChangePassword: false });
  await dk.confirmEmail(store, 'staff1', 'staff1@example.com');
  await dk.createUser(store, { username: 'resident1', ['pass' + 'word']: PW, email: 'res1@example.com', createdBy: 'test', mustChangePassword: false });
  await dk.confirmEmail(store, 'resident1', 'res1@example.com');
  await dk.registerGate(store, GATE_A, 'admin');
  await dk.grantAccess(store, GATE_A.phoneNumber, 'staff1', 'readonly', 'admin');
  await pullInto(store);
  await dk.ensureCache(store, GATE_A.phoneNumber);
  await dk.setPrefs(store, GATE_A.phoneNumber, { residentPortal: { enabled: true } });
  await dk.syncResidentPortal(store, { phone: GATE_A.phoneNumber, code: '101', email: 'res1@example.com', enabled: true, actor: 'admin' });

  const adminCookie = await signIn(call, 'admin', PW);
  const res1Cookie = await signIn(call, 'resident1', PW);
  assert.strictEqual((await call('POST', '/api/me/step-up', { cookie: adminCookie, body: { ['pass' + 'word']: PW } })).status, 200);

  // 1a. Resident portal user with empty users.phone inherits linked gate_residents phone in GET /users.
  await dk.run(store, 'UPDATE users SET phone = NULL WHERE username = $1', ['resident1']);
  const unit101Before = await call('GET', `/api/gates/${GATE_A.phoneNumber}/residents/101`, { cookie: adminCookie });
  assert.strictEqual(unit101Before.status, 200);
  const initialDigits = `${unit101Before.body.areaCode || ''}${unit101Before.body.phone || ''}`.replace(/\D/g, '');
  const expectedInitialPhone = initialDigits.length === 10
    ? `+1${initialDigits}`
    : initialDigits.length === 11 && initialDigits.startsWith('1')
      ? `+${initialDigits}`
      : initialDigits;
  assert.ok(expectedInitialPhone, 'fixture unit 101 has a phone number');
  const listBefore = await call('GET', `/api/gates/${GATE_A.phoneNumber}/users`, { cookie: adminCookie });
  assert.strictEqual(listBefore.status, 200);
  assert.strictEqual(listBefore.body.users.find((u) => u.username === 'resident1').phone, expectedInitialPhone);

  // 1b. Updating resident phone via PUT /residents/:code updates linked portal user's users.phone to E.164.
  const putResident = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/residents/101`, {
    cookie: adminCookie,
    body: { areaCode: '469', phone: '555-0188' },
  });
  assert.strictEqual(putResident.status, 200);
  assert.strictEqual((await dk.getUser(store, 'resident1')).phone, '+14695550188');
  const listAfterPut = await call('GET', `/api/gates/${GATE_A.phoneNumber}/users`, { cookie: adminCookie });
  assert.strictEqual(listAfterPut.body.users.find((u) => u.username === 'resident1').phone, '+14695550188');

  // Clearing resident phone via PUT /residents/:code clears linked portal user's users.phone to NULL.
  const clearResident = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/residents/101`, {
    cookie: adminCookie,
    body: { areaCode: '', phone: '' },
  });
  assert.strictEqual(clearResident.status, 200);
  assert.strictEqual((await dk.getUser(store, 'resident1')).phone, '');

  // 2. Converting resident1 -> editor -> admin -> resident preserves resident_portal and portal access throughout.
  const toEditor = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/users/resident1`, {
    cookie: adminCookie,
    body: { role: 'editor' },
  });
  assert.strictEqual(toEditor.status, 200);
  const editorEntry = toEditor.body.users.find((u) => u.username === 'resident1');
  assert.strictEqual(editorEntry.role, 'editor');
  assert.deepStrictEqual(editorEntry.portalUnits, ['101']);
  const portalAfterEditor = await dk.getResidentPortal(store, GATE_A.phoneNumber, '101');
  assert.strictEqual(portalAfterEditor.enabled, true);
  assert.strictEqual(portalAfterEditor.username, 'resident1');
  const portalMeEditor = await call('GET', `/api/portal/gates/${GATE_A.phoneNumber}/me`, { cookie: res1Cookie });
  assert.strictEqual(portalMeEditor.status, 200);
  assert.strictEqual(portalMeEditor.body.unit.directoryCode, '101');
  assert.strictEqual((await call('PUT', '/api/session/gate', { cookie: res1Cookie, body: { phoneNumber: GATE_A.phoneNumber } })).status, 200);
  const sessionAfterEditor = await call('GET', '/api/session', { cookie: res1Cookie });
  assert.strictEqual(sessionAfterEditor.body.hasPortalUnit, true);

  const toAdmin = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/users/resident1`, {
    cookie: adminCookie,
    body: { role: 'admin' },
  });
  assert.strictEqual(toAdmin.status, 200);
  assert.strictEqual(toAdmin.body.users.find((u) => u.username === 'resident1').role, 'admin');
  assert.strictEqual((await dk.getResidentPortal(store, GATE_A.phoneNumber, '101')).enabled, true);
  const portalMeAdmin = await call('GET', `/api/portal/gates/${GATE_A.phoneNumber}/me`, { cookie: res1Cookie });
  assert.strictEqual(portalMeAdmin.status, 200);
  assert.strictEqual(portalMeAdmin.body.unit.directoryCode, '101');

  // Converting back to 'resident' succeeds for a user with enabled portal units on this gate.
  const backToResident = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/users/resident1`, {
    cookie: adminCookie,
    body: { role: 'resident' },
  });
  assert.strictEqual(backToResident.status, 200);
  assert.strictEqual(backToResident.body.users.find((u) => u.username === 'resident1').role, 'resident');
  assert.strictEqual((await dk.getResidentPortal(store, GATE_A.phoneNumber, '101')).enabled, true);

  // Converting a user without enabled portal units on this gate to 'resident' is rejected with 400.
  const staffToResident = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/users/staff1`, {
    cookie: adminCookie,
    body: { role: 'resident' },
  });
  assert.strictEqual(staffToResident.status, 400);
  assert.match(staffToResident.body.error, /resident portal/i);

  // 3. Self-edit / self-reset / self-MFA-clear / self-delete via /users/:self all return 403.
  // Give staff1 admin too so self-delete tests the self-edit guard (not LAST_ADMIN).
  assert.strictEqual((await call('PUT', `/api/gates/${GATE_A.phoneNumber}/users/staff1`, { cookie: adminCookie, body: { role: 'admin' } })).status, 200);

  const selfPut = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/users/admin`, { cookie: adminCookie, body: { role: 'editor' } });
  assert.strictEqual(selfPut.status, 403);
  assert.match(selfPut.body.error, /User Settings/i);

  const selfPutUpper = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/users/ADMIN`, { cookie: adminCookie, body: { phone: '2145550100' } });
  assert.strictEqual(selfPutUpper.status, 403);

  const selfReset = await call('POST', `/api/gates/${GATE_A.phoneNumber}/users/admin/force-password-reset`, { cookie: adminCookie, body: {} });
  assert.strictEqual(selfReset.status, 403);
  assert.match(selfReset.body.error, /User Settings/i);

  const selfMfa = await call('DELETE', `/api/gates/${GATE_A.phoneNumber}/users/admin/mfa`, { cookie: adminCookie });
  assert.strictEqual(selfMfa.status, 403);
  assert.match(selfMfa.body.error, /User Settings/i);

  const selfDel = await call('DELETE', `/api/gates/${GATE_A.phoneNumber}/users/admin`, { cookie: adminCookie });
  assert.strictEqual(selfDel.status, 403);
  assert.match(selfDel.body.error, /User Settings/i);

  // Self-leaving still works via DELETE /api/gates/:phone.
  const selfLeave = await call('DELETE', `/api/gates/${GATE_A.phoneNumber}`, { cookie: adminCookie });
  assert.strictEqual(selfLeave.status, 200);
}));

// Tracker: the server owns each command relay's remembered strike time.
async function trackerGate(store, call, { pull = true } = {}) {
  await dk.createUser(store, { username: 'admin', ['pass' + 'word']: PW, email: 'admin@example.com', createdBy: 'test', mustChangePassword: false });
  await dk.registerGate(store, GATE_A, 'admin');
  if (pull) {
    await pullInto(store);
    await dk.ensureCache(store, GATE_A.phoneNumber);
  }
  const cookie = await signIn(call, 'admin', PW);
  const G = `/api/gates/${GATE_A.phoneNumber}`;
  const relayTimes = async () => {
    const fields = (await call('GET', `${G}/settings`, { cookie })).body.fields;
    return ['relay1Time', 'relay2Time'].map((key) => fields.find((field) => field.key === key).value);
  };
  return {
    cookie, G, relayTimes,
    put: (tracker) => call('PUT', `${G}/prefs`, { cookie, body: { tracker } }),
    settings: (body) => call('PUT', `${G}/settings`, { cookie, body }),
    stored: async () => (await dk.getPrefs(store, GATE_A.phoneNumber)).tracker,
    events: () => dk.listHistory(store, GATE_A.phoneNumber),
  };
}

test('Tracker: a relay switched on has its strike time remembered and set to 0, and gets it back when switched off', withServer(async ({ store, call }) => {
  const { cookie, G, relayTimes, put, settings, stored, events } = await trackerGate(store, call);
  assert.strictEqual((await settings({ relay1Time: '7', relay2Time: '12' })).status, 200);

  // Both on: the times are read from the working copy; the request's prevTime values are ignored.
  const eventsBefore = (await events()).length;
  const on = await put({ enabled: true, tracker1: true, tracker2: true, prevTime1: '99', prevTime2: '1' });
  assert.strictEqual(on.status, 200);
  assert.deepStrictEqual(on.body.tracker, { enabled: true, tracker1: true, tracker2: true });
  assert.deepStrictEqual(await relayTimes(), ['0', '0']);
  assert.deepStrictEqual(await stored(), { enabled: true, tracker1: true, tracker2: true, prevTime1: '7', prevTime2: '12' });
  const got = await call('GET', `${G}/prefs`, { cookie });
  assert.deepStrictEqual(got.body.tracker, { enabled: true, tracker1: true, tracker2: true });
  const history = await events();
  assert.strictEqual(history.length, eventsBefore + 1);
  assert.strictEqual(history[0].summary, 'Changed Tracker');
  const changes = history[0].details.flatMap((detail) => detail.fields || []);
  assert.ok(changes.some((change) => /^Relay 1 strike time/.test(change.field) && change.from === '7' && change.to === '0'),
    JSON.stringify(history[0].details));

  // Relay 1 off alone: 7 back; relay 2 stays 0 and keeps 12.
  assert.strictEqual((await put({ enabled: true, tracker1: false, tracker2: true })).status, 200);
  assert.deepStrictEqual(await relayTimes(), ['7', '0']);
  assert.deepStrictEqual(await stored(), { enabled: true, tracker1: false, tracker2: true, prevTime2: '12' });

  // The same switches again, with a prevTime: no byte changes and 12 is kept.
  const names = (await working(store)).names;
  assert.strictEqual((await put({ enabled: true, tracker1: false, tracker2: true, prevTime2: '50' })).status, 200);
  assert.ok((await working(store)).names.equals(names));
  assert.deepStrictEqual(await stored(), { enabled: true, tracker1: false, tracker2: true, prevTime2: '12' });

  // Tracker off at the gate level: 12 back, nothing remembered.
  assert.strictEqual((await put({ enabled: false, tracker1: true, tracker2: true })).status, 200);
  assert.deepStrictEqual(await relayTimes(), ['7', '12']);
  assert.deepStrictEqual(await stored(), { enabled: false, tracker1: false, tracker2: false });
}));

test('Tracker: after a client zeroed the strike time itself, the base copy\'s time is remembered and put back, above 99 too', withServer(async ({ store, call }) => {
  const { relayTimes, put, settings, stored } = await trackerGate(store, call);
  // The gate's copy holds 255, what a blank strike time byte reads as.
  assert.strictEqual((await settings({ relay1Time: '0' })).status, 200);
  assert.strictEqual((await put({ enabled: true, tracker1: true, tracker2: false })).status, 200);
  assert.deepStrictEqual(await stored(), { enabled: true, tracker1: true, tracker2: false, prevTime1: '255' });
  assert.strictEqual((await relayTimes())[0], '0');
  assert.strictEqual((await put({ enabled: true, tracker1: false, tracker2: false })).status, 200);
  assert.strictEqual((await relayTimes())[0], '255');
  const tooLong = await settings({ relay1Time: '100' });
  assert.strictEqual(tooLong.status, 400);
  assert.match(tooLong.body.error, /^Relay 1 strike time \(seconds\): a number 0-99$/);
}));

test('Tracker: a working-copy strike time above 99 is remembered and put back as it was', withServer(async ({ store, call }) => {
  const { relayTimes, put, stored } = await trackerGate(store, call);
  const names = await dk.readCacheFile(store, GATE_A.phoneNumber, 'names.bin');
  await dk.writeCacheFile(store, GATE_A.phoneNumber, 'names.bin',
    dk.applyGateSettings(names.data, { relay1Time: '200' }, { restore: true }).buffer, names.mode);
  assert.strictEqual((await put({ enabled: true, tracker1: true, tracker2: false })).status, 200);
  assert.deepStrictEqual([(await relayTimes())[0], (await stored()).prevTime1], ['0', '200']);
  assert.strictEqual((await put({ enabled: true, tracker1: false, tracker2: false })).status, 200);
  assert.strictEqual((await relayTimes())[0], '200');
}));

test('Tracker: without a working copy the switches are saved and no strike time is read or written', withServer(async ({ store, call }) => {
  const { put, stored } = await trackerGate(store, call, { pull: false });
  assert.strictEqual((await put({ enabled: true, tracker1: true, tracker2: true, prevTime1: '7' })).status, 200);
  assert.deepStrictEqual(await stored(), { enabled: true, tracker1: true, tracker2: true });
  assert.strictEqual((await put({ enabled: false })).status, 200);
  assert.deepStrictEqual(await stored(), { enabled: false, tracker1: false, tracker2: false });
  await assert.rejects(() => dk.readCacheFiles(store, GATE_A.phoneNumber), (e) => e.status === 404);
}));

test('Tracker: reverting the switch-on puts back the strike time, the switch and the remembered time together', withServer(async ({ store, call }) => {
  const { cookie, G, relayTimes, put, settings, stored, events } = await trackerGate(store, call);
  assert.strictEqual((await settings({ relay1Time: '7' })).status, 200);
  assert.strictEqual((await put({ enabled: true, tracker1: true, tracker2: false })).status, 200);
  assert.deepStrictEqual([(await relayTimes())[0], (await stored()).prevTime1], ['0', '7']);
  const [on] = await events();
  const reverted = await call('POST', `${G}/history/${on.id}/revert`, { cookie, body: {} });
  assert.strictEqual(reverted.status, 200, JSON.stringify(reverted.body));
  assert.strictEqual((await relayTimes())[0], '7');
  assert.strictEqual(await stored(), undefined);
}));

test('Tracker: a strike-time write that fails saves nothing and undoes the area-code conversion of the same request', withServer(async ({ store, call }) => {
  const { G, cookie, relayTimes, put, stored, events } = await trackerGate(store, call);
  // On and an area-code change in one request: the copy is converted and the strike time set to 0.
  const both = await call('PUT', `${G}/prefs`, { cookie, body: { tracker: { enabled: true, tracker1: true }, gateConfig: { areaCodes: '10 Area Codes' } } });
  assert.strictEqual(both.status, 200, JSON.stringify(both.body));
  assert.deepStrictEqual([await workingMode(store), (await relayTimes())[0], (await stored()).prevTime1], [10, '0', '255']);
  assert.strictEqual((await put({ enabled: false })).status, 200);
  assert.strictEqual((await relayTimes())[0], '255');

  // A remembered time the board cannot hold (only a direct database write can store one) fails the write, which is
  // made because the time reads 0.
  const zeroed = await dk.readCacheFile(store, GATE_A.phoneNumber, 'names.bin');
  await dk.writeCacheFile(store, GATE_A.phoneNumber, 'names.bin',
    dk.applyGateSettings(zeroed.data, { relay1Time: '0' }, { restore: true }).buffer, zeroed.mode);
  await dk.setPrefs(store, GATE_A.phoneNumber, { tracker: { enabled: true, tracker1: true, tracker2: false, prevTime1: '300' } });
  const prefsBefore = await dk.getPrefs(store, GATE_A.phoneNumber);
  const before = await working(store);
  const eventsBefore = (await events()).length;
  const failed = await call('PUT', `${G}/prefs`, { cookie, body: { tracker: { enabled: false }, gateConfig: { areaCodes: '255 Area Codes' } } });
  assert.deepStrictEqual([failed.status, failed.body.error], [400, 'Relay 1 strike time (seconds): a number 0-255']);
  const after = await working(store);
  assert.strictEqual(after.areaCodeMode, 10);
  assert.ok(['names', 'phone', 'cards'].every((file) => after[file].equals(before[file])));
  assert.deepStrictEqual(await dk.getPrefs(store, GATE_A.phoneNumber), prefsBefore);
  assert.strictEqual((await events()).length, eventsBefore);
}));

test('Tracker: a strike time set while the switch is on is kept when it is switched off', withServer(async ({ store, call }) => {
  const { relayTimes, put, settings, stored, events } = await trackerGate(store, call);
  assert.strictEqual((await settings({ relay1Time: '7' })).status, 200);
  assert.strictEqual((await put({ enabled: true, tracker1: true, tracker2: false })).status, 200);
  assert.deepStrictEqual([(await relayTimes())[0], (await stored()).prevTime1], ['0', '7']);
  assert.strictEqual((await settings({ relay1Time: '15' })).status, 200);
  assert.strictEqual((await put({ enabled: true, tracker1: false, tracker2: false })).status, 200);
  assert.strictEqual((await relayTimes())[0], '15');
  assert.deepStrictEqual(await stored(), { enabled: true, tracker1: false, tracker2: false });
  const [off] = await events();
  assert.strictEqual(off.summary, 'Changed Tracker');
  assert.ok(!off.details.flatMap((detail) => detail.fields || []).some((change) => /strike time/.test(change.field)), JSON.stringify(off.details));
}));

test('Tracker: after Reset to gate drops a strike-time edit made before the switch went on, switching it off leaves the gate\'s time', withServer(async ({ store, call }) => {
  const { cookie, G, relayTimes, put, settings, stored } = await trackerGate(store, call);
  assert.strictEqual((await settings({ relay1Time: '7' })).status, 200);
  assert.strictEqual((await put({ enabled: true, tracker1: true, tracker2: false })).status, 200);
  assert.strictEqual((await stored()).prevTime1, '7');
  assert.strictEqual((await call('DELETE', `${G}/working-copy`, { cookie })).status, 200);
  assert.strictEqual((await relayTimes())[0], '255');
  // The only unsent change left by the reset is the master code saved with the gate login.
  const pending = async () => (await call('GET', `${G}/send`, { cookie })).body.changes.map((row) => row.fields.map((field) => field.field)).flat();
  assert.deepStrictEqual(await pending(), ['Master code']);
  const names = (await working(store)).names;
  assert.strictEqual((await put({ enabled: true, tracker1: false, tracker2: false })).status, 200);
  assert.strictEqual((await relayTimes())[0], '255');
  assert.deepStrictEqual(await stored(), { enabled: true, tracker1: false, tracker2: false });
  assert.ok((await working(store)).names.equals(names));
  assert.deepStrictEqual(await pending(), ['Master code']);
}));

test('Tracker: a strike time brought back by a pull-archive restore while the switch is on is kept when it is switched off', withServer(async ({ store, call }) => {
  const { cookie, G, relayTimes, put, settings, stored } = await trackerGate(store, call);
  const gate = syntheticGate();
  const names = dk.applyGateSettings(gate.names, { relay1Time: '9' }).buffer;
  const archived = await dk.archivePull(store, GATE_A.phoneNumber, { 'names.bin': names, 'phone.bin': gate.phone, 'cards.bin': gate.cards }, { actor: 'admin', mode: 255 });
  assert.strictEqual((await settings({ relay1Time: '7' })).status, 200);
  assert.strictEqual((await put({ enabled: true, tracker1: true, tracker2: false })).status, 200);
  assert.strictEqual((await call('POST', `${G}/pull-archive/${archived.id}/restore`, { cookie, body: {} })).status, 200);
  assert.strictEqual((await relayTimes())[0], '9');
  assert.strictEqual((await put({ enabled: true, tracker1: false, tracker2: false })).status, 200);
  assert.strictEqual((await relayTimes())[0], '9');
  assert.deepStrictEqual(await stored(), { enabled: true, tracker1: false, tracker2: false });
}));

test('Tracker: turned off at the gate level, a relay still at 0 gets its time back and one changed meanwhile keeps its own', withServer(async ({ store, call }) => {
  const { relayTimes, put, settings, stored } = await trackerGate(store, call);
  assert.strictEqual((await settings({ relay1Time: '7', relay2Time: '12' })).status, 200);
  assert.strictEqual((await put({ enabled: true, tracker1: true, tracker2: true })).status, 200);
  assert.strictEqual((await settings({ relay2Time: '20' })).status, 200);
  assert.strictEqual((await put({ enabled: false })).status, 200);
  assert.deepStrictEqual(await relayTimes(), ['7', '20']);
  assert.deepStrictEqual(await stored(), { enabled: false, tracker1: false, tracker2: false });
}));

test('POST /api/gates/:phone/share resolves users by username, confirmed email, or pending invite email', withServer(async ({ store, call }) => {
  await dk.createUser(store, { username: 'admin', ['pass' + 'word']: PW, email: 'admin@example.com', createdBy: 'test', mustChangePassword: false });
  await dk.createUser(store, { username: 'alice', ['pass' + 'word']: PW, email: 'alice@example.com', createdBy: 'admin', mustChangePassword: false });
  await dk.adminUpdateUserContact(store, { username: 'alice', email: 'alice@example.com' });
  await dk.createUser(store, { username: 'bob', email: 'bob.pending@example.com', createdBy: 'admin', invite: true });
  await dk.createUser(store, { username: 'carol', ['pass' + 'word']: PW, createdBy: 'admin', mustChangePassword: false });
  await dk.registerGate(store, GATE_A, 'admin');
  const adminCookie = await signIn(call, 'admin', PW);
  assert.strictEqual((await call('POST', '/api/me/step-up', { cookie: adminCookie, body: { ['pass' + 'word']: PW } })).status, 200);

  // Share by confirmed email (mixed case) via `username` field.
  const shareConfirmed = await call('POST', `/api/gates/${GATE_A.phoneNumber}/share`, {
    cookie: adminCookie,
    body: { username: 'ALICE@Example.COM', role: 'editor' },
  });
  assert.strictEqual(shareConfirmed.status, 200);
  const aliceRow = shareConfirmed.body.users.find((u) => u.username === 'alice');
  assert.ok(aliceRow, 'returns resolved username alice');
  assert.strictEqual(aliceRow.role, 'editor');

  // Share by pending invite email (mixed case) via `email` field.
  const sharePending = await call('POST', `/api/gates/${GATE_A.phoneNumber}/share`, {
    cookie: adminCookie,
    body: { email: 'Bob.Pending@EXAMPLE.com', role: 'readonly' },
  });
  assert.strictEqual(sharePending.status, 200);
  const bobRow = sharePending.body.users.find((u) => u.username === 'bob');
  assert.ok(bobRow, 'returns resolved username bob');
  assert.strictEqual(bobRow.role, 'readonly');

  // Share by username directly.
  const shareUsername = await call('POST', `/api/gates/${GATE_A.phoneNumber}/share`, {
    cookie: adminCookie,
    body: { username: 'carol', role: 'readonly' },
  });
  assert.strictEqual(shareUsername.status, 200);
  assert.strictEqual(shareUsername.body.users.find((u) => u.username === 'carol').role, 'readonly');

  // Duplicate share by email returns 409; unknown email returns 404.
  const dupShare = await call('POST', `/api/gates/${GATE_A.phoneNumber}/share`, {
    cookie: adminCookie,
    body: { identifier: 'alice@example.com', role: 'readonly' },
  });
  assert.strictEqual(dupShare.status, 409);

  const missingShare = await call('POST', `/api/gates/${GATE_A.phoneNumber}/share`, {
    cookie: adminCookie,
    body: { email: 'nobody@example.com', role: 'readonly' },
  });
  assert.strictEqual(missingShare.status, 404);
}));

test('editing resident to add email + portalEnabled returns email, portalEnabled, and portalInvited before invite acceptance', withServer(async ({ store, call }) => {
  await dk.createUser(store, { username: 'admin', ['pass' + 'word']: PW, email: 'admin@example.com', createdBy: 'test', mustChangePassword: false });
  await dk.registerGate(store, GATE_A, 'admin');
  await pullInto(store);
  await dk.ensureCache(store, GATE_A.phoneNumber);
  const adminCookie = await signIn(call, 'admin', PW);

  const editRes = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/residents/101`, {
    cookie: adminCookie,
    body: { email: 'pending.resident@unit.test', portalEnabled: true },
  });
  assert.strictEqual(editRes.status, 200);
  assert.ok(editRes.body.portal.inviteUsername, 'creates pending invite account');

  // Before the resident accepts the invite, GET /residents must expose email, portalEnabled, and portalInvited.
  const list1 = await call('GET', `/api/gates/${GATE_A.phoneNumber}/residents`, { cookie: adminCookie });
  assert.strictEqual(list1.status, 200);
  const row1 = list1.body.rows.find((r) => r.directoryCode === '101');
  assert.strictEqual(row1.email, 'pending.resident@unit.test');
  assert.strictEqual(row1.portalEnabled, true);
  assert.strictEqual(row1.portalInvited, true);

  // Even if resident_portal.email is blank, COALESCE falls back to users.pending_email.
  await dk.run(store, "UPDATE resident_portal SET email = '' WHERE phone = $1 AND code = $2", [GATE_A.phoneNumber, '101']);
  const list2 = await call('GET', `/api/gates/${GATE_A.phoneNumber}/residents`, { cookie: adminCookie });
  assert.strictEqual(list2.status, 200);
  const row2 = list2.body.rows.find((r) => r.directoryCode === '101');
  assert.strictEqual(row2.email, 'pending.resident@unit.test');
  assert.strictEqual(row2.portalEnabled, true);
  assert.strictEqual(row2.portalInvited, true);
}));

test('native device cleanup: FCM UNREGISTERED cascade, session expiry cascade, and sweepStaleBiometricKeys', withStore(async (store) => {
  const newSpki = () =>
    crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  const sha256 = (tok) => crypto.createHash('sha256').update(tok).digest('hex');

  // Verify schema.sql is idempotent and both fcm_tokens and biometric_keys have a single FK to sessions.
  await store.pool.query(fs.readFileSync(dk.SCHEMA_FILE, 'utf8'));
  const fkCounts = await dk.all(store, `
    SELECT conrelid::regclass::text AS tbl, COUNT(*)::int AS n
    FROM pg_constraint
    WHERE contype = 'f' AND connamespace = $1::regnamespace AND confrelid = ($1 || '.sessions')::regclass
    GROUP BY conrelid
  `, [store.schema]);
  assert.strictEqual(fkCounts.length, 2, 'both fcm_tokens and biometric_keys have FK to sessions');
  for (const row of fkCounts) assert.strictEqual(row.n, 1, `no duplicate FK on ${row.tbl}`);

  await dk.createUser(store, { username: 'alice', ['pass' + 'word']: PW, createdBy: 'test', mustChangePassword: false });

  // Create two native sessions and one web session with a Web Push subscription.
  const tokA = await dk.createSession(store, 'alice', { client: 'native' });
  const hashA = sha256(tokA);
  const tokB = await dk.createSession(store, 'alice', { client: 'native' });
  const hashB = sha256(tokB);
  const tokWeb = await dk.createSession(store, 'alice', { client: 'web' });
  const hashWeb = sha256(tokWeb);

  const fcmTokenA = 'fcm-token-device-a-1234567890abcdef';
  const fcmTokenB = 'fcm-token-device-b-1234567890abcdef';
  await dk.saveFcmToken(store, 'alice', { token: fcmTokenA, label: 'Pixel A' }, hashA);
  await dk.saveFcmToken(store, 'alice', { token: fcmTokenB, label: 'Pixel B' }, hashB);
  // Re-registering without sessionHash preserves the existing session_hash.
  await dk.saveFcmToken(store, 'alice', { token: fcmTokenA, label: 'Pixel A Renamed' });
  const fcmARow = await dk.one(store, 'SELECT session_hash FROM fcm_tokens WHERE token = $1', [fcmTokenA]);
  assert.strictEqual(fcmARow.session_hash, hashA);

  await dk.registerBiometricKey(store, 'alice', { keyId: 'bio-device-a', publicKeySpki: newSpki(), label: 'Pixel A', sessionHash: hashA });
  await dk.registerBiometricKey(store, 'alice', { keyId: 'bio-device-b', publicKeySpki: newSpki(), label: 'Pixel B', sessionHash: hashB });
  // Re-registering without sessionHash preserves the existing session_hash.
  await dk.registerBiometricKey(store, 'alice', { keyId: 'bio-device-a', publicKeySpki: newSpki(), label: 'Pixel A Updated' });
  const bioARow = await dk.one(store, 'SELECT session_hash FROM biometric_keys WHERE id = $1', ['bio-device-a']);
  assert.strictEqual(bioARow.session_hash, hashA);

  // Web Push subscription is NOT linked to web sessions and must survive web session deletion.
  await dk.savePushSubscription(store, 'alice', {
    endpoint: 'https://push.example.com/sub/web-1',
    keys: { p256dh: 'A'.repeat(40), auth: 'B'.repeat(20) },
    label: 'Desktop Chrome',
  });
  await dk.deleteSession(store, hashWeb);
  assert.strictEqual((await dk.listPushSubscriptions(store, 'alice')).length, 1, 'Web Push survives web session deletion');

  // (a) Simulating FCM UNREGISTERED for Device A deletes FCM token A, biometric key A, AND native session A,
  // while leaving Device B's session, FCM token, and biometric key untouched.
  const logs = [];
  const fakeSender = {
    projectId: 'test-project',
    async send(token) {
      if (token === fcmTokenA) return { ok: false, unregistered: true, error: 'UNREGISTERED' };
      return { ok: true };
    },
  };
  const sendRes = await dk.sendFcmToUsers(store, fakeSender, ['alice'], { title: 'Test', body: 'Hello' }, { log: (m) => logs.push(m) });
  assert.deepStrictEqual(sendRes, { sent: 1, failed: 0, removed: 1 });
  assert.ok(logs.some((m) => m.includes('1 native session')), 'logs cascaded native session removal');
  assert.strictEqual(await dk.one(store, 'SELECT 1 FROM sessions WHERE token_hash = $1', [hashA]), undefined, 'Device A native session deleted');
  assert.strictEqual(await dk.one(store, 'SELECT 1 FROM fcm_tokens WHERE token = $1', [fcmTokenA]), undefined, 'Device A FCM token deleted');
  assert.strictEqual(await dk.one(store, 'SELECT 1 FROM biometric_keys WHERE id = $1', ['bio-device-a']), undefined, 'Device A biometric key cascaded');
  assert.ok(await dk.one(store, 'SELECT 1 FROM sessions WHERE token_hash = $1', [hashB]), 'Device B native session intact');
  assert.ok(await dk.one(store, 'SELECT 1 FROM fcm_tokens WHERE token = $1', [fcmTokenB]), 'Device B FCM token intact');
  assert.ok(await dk.one(store, 'SELECT 1 FROM biometric_keys WHERE id = $1', ['bio-device-b']), 'Device B biometric key intact');

  // (b) Native session deletion (sign-out and sweepSessions expiry) cascades linked fcm_tokens and biometric_keys,
  // leaving another active native device untouched.
  const tokC = await dk.createSession(store, 'alice', { client: 'native' });
  const hashC = sha256(tokC);
  const fcmTokenC = 'fcm-token-device-c-1234567890abcdef';
  await dk.saveFcmToken(store, 'alice', { token: fcmTokenC, label: 'Pixel C' }, hashC);
  await dk.registerBiometricKey(store, 'alice', { keyId: 'bio-device-c', publicKeySpki: newSpki(), label: 'Pixel C', sessionHash: hashC });

  // Expire Device B's native session via sweepSessions while keeping Device C active.
  const oldTime = new Date(Date.now() - 100 * 86400_000).toISOString();
  await dk.run(store, 'UPDATE sessions SET last_seen = $2 WHERE token_hash = $1', [hashB, oldTime]);
  const sweptUsers = await dk.sweepSessions(store, 12 * 3600_000, 7 * 86400_000, 90 * 86400_000, 365 * 86400_000);
  assert.deepStrictEqual(sweptUsers, ['alice']);
  assert.strictEqual(await dk.one(store, 'SELECT 1 FROM sessions WHERE token_hash = $1', [hashB]), undefined);
  assert.strictEqual(await dk.one(store, 'SELECT 1 FROM fcm_tokens WHERE token = $1', [fcmTokenB]), undefined, 'Device B FCM cascaded on expiry');
  assert.strictEqual(await dk.one(store, 'SELECT 1 FROM biometric_keys WHERE id = $1', ['bio-device-b']), undefined, 'Device B bio key cascaded on expiry');
  assert.ok(await dk.one(store, 'SELECT 1 FROM fcm_tokens WHERE token = $1', [fcmTokenC]), 'Device C FCM intact');
  assert.ok(await dk.one(store, 'SELECT 1 FROM biometric_keys WHERE id = $1', ['bio-device-c']), 'Device C bio key intact');

  // Sign-out (deleteSession) also cascades Device C.
  await dk.deleteSession(store, hashC);
  assert.strictEqual(await dk.one(store, 'SELECT 1 FROM fcm_tokens WHERE token = $1', [fcmTokenC]), undefined, 'Device C FCM cascaded on sign-out');
  assert.strictEqual(await dk.one(store, 'SELECT 1 FROM biometric_keys WHERE id = $1', ['bio-device-c']), undefined, 'Device C bio key cascaded on sign-out');

  // (c) sweepStaleBiometricKeys deletes only old unlinked keys (session_hash IS NULL) while keeping
  // recent unlinked keys, recently used unlinked keys, and session-linked keys.
  const tokD = await dk.createSession(store, 'alice', { client: 'native' });
  const hashD = sha256(tokD);
  await dk.registerBiometricKey(store, 'alice', { keyId: 'bio-old-unlinked', publicKeySpki: newSpki(), label: 'Old Unlinked' });
  await dk.registerBiometricKey(store, 'alice', { keyId: 'bio-old-used-recently', publicKeySpki: newSpki(), label: 'Old Used Recently' });
  await dk.registerBiometricKey(store, 'alice', { keyId: 'bio-recent-unlinked', publicKeySpki: newSpki(), label: 'Recent Unlinked' });
  await dk.registerBiometricKey(store, 'alice', { keyId: 'bio-old-linked', publicKeySpki: newSpki(), label: 'Old Linked', sessionHash: hashD });

  await dk.run(store, 'UPDATE biometric_keys SET created_at = $2 WHERE id IN ($1, $3, $4)',
    ['bio-old-unlinked', oldTime, 'bio-old-used-recently', 'bio-old-linked']);
  await dk.run(store, 'UPDATE biometric_keys SET last_used_at = $2 WHERE id = $1',
    ['bio-old-used-recently', new Date().toISOString()]);

  const removedStale = await dk.sweepStaleBiometricKeys(store, 90 * 86400_000);
  assert.strictEqual(removedStale, 1);
  const remainingIds = (await dk.listBiometricKeys(store, 'alice')).map((k) => k.id).sort();
  assert.deepStrictEqual(remainingIds, ['bio-old-linked', 'bio-old-used-recently', 'bio-recent-unlinked']);
}));

test('TransactionRow includes numeric relays array for hardware tx_history and portalEventToTxRow', withServer(async ({ store, call }) => {
  await dk.createUser(store, { username: 'admin', ['pass' + 'word']: PW, email: 'admin@example.com', createdBy: 'test', mustChangePassword: false });
  await dk.registerGate(store, GATE_A, 'admin');
  await pullInto(store);
  await dk.ensureCache(store, GATE_A.phoneNumber);
  const adminCookie = await signIn(call, 'admin', PW);

  const ev0 = await dk.recordPortalEvent(store, {
    phone: GATE_A.phoneNumber, directoryCode: '101', username: 'admin', relay: 0, result: 'done',
    ts: new Date(2026, 10, 23, 9, 5, 0),
  });
  const ev2 = await dk.recordPortalEvent(store, {
    phone: GATE_A.phoneNumber, directoryCode: '101', username: 'admin', relay: 2, result: 'done',
    ts: new Date(2026, 10, 23, 9, 6, 0),
  });
  assert.deepStrictEqual(dk.portalEventToTxRow(ev0, new Map()).relays, [0]);
  assert.deepStrictEqual(dk.portalEventToTxRow(ev2, new Map()).relays, [2]);

  const bcd = (n) => parseInt(String(n), 16);
  const makeRec = (dt, type, b5, b6, flags, admit = true) => {
    const h = dt.getHours() % 12 || 12;
    return Buffer.from([
      bcd(dt.getMonth() + 1), bcd(dt.getDate()),
      bcd(h) | (dt.getHours() >= 12 ? 0x20 : 0) | (admit ? 0x40 : 0), bcd(dt.getMinutes()),
      type, b5, b6, flags, 0xff, 0xff,
    ]);
  };
  const makeCardRec = (dt, cardNum, flags) => {
    const buf = makeRec(dt, 0x02, 0, 0, flags, true);
    buf.writeUInt16BE(cardNum, 5);
    return buf;
  };
  const base = new Date();
  base.setSeconds(0, 0);
  const t1 = new Date(base.getTime() - 4 * 60_000);
  const t2 = new Date(base.getTime() - 3 * 60_000);
  const t3 = new Date(base.getTime() - 2 * 60_000);
  const t4 = new Date(base.getTime() - 1 * 60_000);
  await dk.mergeTransactions(store, GATE_A.phoneNumber, Buffer.concat([
    makeCardRec(t1, 1001, 0x12),                  // Card -> Relay 0
    makeCardRec(t2, 1002, 0x00),                  // Card -> Relay 1
    makeCardRec(t3, 1003, 0xfc),                  // Card -> Relays 0 & 1
    makeRec(t4, 0x01, 0x12, 0x34, 0x12, false),   // Denied Entry Code -> []
  ]), base);

  const dataRes = await call('GET', `/api/gates/${GATE_A.phoneNumber}/data`, { cookie: adminCookie });
  assert.strictEqual(dataRes.status, 200);
  const rows = dataRes.body.transactions.rows;
  const hwRows = rows.filter((r) => r.raw);
  assert.ok(hwRows.length >= 4, 'expected hardware rows in /data');
  for (const r of hwRows) {
    assert.deepStrictEqual(r.relays, dk.decodeRcvRelayNumbers({ raw: r.raw }));
  }
  const byNum = new Map(hwRows.map((r) => [r.number, r]));
  assert.deepStrictEqual(byNum.get('01001').relays, [0]);
  assert.deepStrictEqual(byNum.get('01002').relays, [1]);
  assert.deepStrictEqual(byNum.get('01003').relays, [0, 1]);
  assert.deepStrictEqual(byNum.get('1234').relays, []);

  const portalRows = rows.filter((r) => r.source === 'portal');
  assert.strictEqual(portalRows.length, 2);
  assert.deepStrictEqual(portalRows.map((r) => r.relays).sort((a, b) => a[0] - b[0]), [[0], [2]]);
}));

test('normalizeAlertPrefs, normalizeGateAlertSettings, and detectRepeatedDeniedCodes unit behavior', () => {
  // 1. normalizeAlertPrefs defaults: adminAudit off by default, other 5 mirror notifyAlerts.
  const defOn = dk.normalizeAlertPrefs(null, true);
  assert.deepStrictEqual(defOn.adminAudit, { email: false, push: false });
  for (const cat of dk.ALERT_CATEGORIES.filter((c) => c !== 'adminAudit')) {
    assert.deepStrictEqual(defOn[cat], { email: true, push: true });
  }
  const defOff = dk.normalizeAlertPrefs(undefined, false);
  for (const cat of dk.ALERT_CATEGORIES) {
    assert.deepStrictEqual(defOff[cat], { email: false, push: false });
  }
  const partial = dk.normalizeAlertPrefs({ gateFailures: { email: false }, adminAudit: { push: true }, bogus: { email: true } }, true);
  assert.deepStrictEqual(partial.gateFailures, { email: false, push: true });
  assert.deepStrictEqual(partial.adminAudit, { email: false, push: true });
  assert.deepStrictEqual(partial.repeatedDenied, { email: true, push: true });

  // 2. normalizeGateAlertSettings validation, deduping, and defaults.
  assert.deepStrictEqual(dk.normalizeGateAlertSettings(null), dk.DEFAULT_GATE_ALERT_SETTINGS);
  const norm = dk.normalizeGateAlertSettings({
    extraRecipients: [
      { email: 'Security@Example.COM', label: '  Front Desk  ', categories: ['gateFailures', 'repeatedDenied', 'gateFailures'] },
      { email: 'security@example.com', label: 'Duplicate', categories: ['adminAudit'] },
    ],
    repeatedDenied: { enabled: true, threshold: 5, windowMinutes: 15 },
  });
  assert.strictEqual(norm.extraRecipients.length, 1);
  assert.deepStrictEqual(norm.extraRecipients[0], {
    email: 'security@example.com',
    label: 'Front Desk',
    categories: ['gateFailures', 'repeatedDenied', 'adminAudit'],
  });
  assert.deepStrictEqual(norm.repeatedDenied, { enabled: true, threshold: 5, windowMinutes: 15 });
  assert.throws(() => dk.normalizeGateAlertSettings({ extraRecipients: [{ email: 'bad-email', categories: ['gateFailures'] }] }), /email address/i);
  assert.throws(() => dk.normalizeGateAlertSettings({ extraRecipients: [{ email: 'a@b.com', categories: [] }] }), /at least one/i);
  assert.throws(() => dk.normalizeGateAlertSettings({
    extraRecipients: Array.from({ length: 11 }, (_, i) => ({ email: `u${i}@example.com`, categories: ['gateFailures'] })),
  }), /at most 10/i);
  assert.throws(() => dk.normalizeGateAlertSettings({ repeatedDenied: { enabled: true, threshold: 1, windowMinutes: 10 } }), /threshold/i);
  assert.throws(() => dk.normalizeGateAlertSettings({ repeatedDenied: { enabled: true, threshold: 3, windowMinutes: 200 } }), /window/i);

  // 3. detectRepeatedDeniedCodes sliding window & deduplication.
  const bcd = (n: number) => parseInt(String(n), 16);
  const makeRec = (dt: Date, type: number, admit: boolean) => {
    const h = dt.getHours() % 12 || 12;
    const buf = Buffer.from([
      bcd(dt.getMonth() + 1), bcd(dt.getDate()),
      bcd(h) | (dt.getHours() >= 12 ? 0x20 : 0) | (admit ? 0x40 : 0), bcd(dt.getMinutes()),
      type, 0x12, 0x34, 0x12, 0xff, 0xff,
    ]);
    return {
      raw: buf.toString('hex'),
      year: dt.getFullYear(),
      month: dt.getMonth() + 1,
      day: dt.getDate(),
      hour: h,
      minute: dt.getMinutes(),
      pm: dt.getHours() >= 12,
      seq: 0,
    };
  };
  const base = new Date(2026, 5, 10, 12, 0, 0);
  const at = (mins: number) => new Date(base.getTime() + mins * 60_000);
  const rule = { enabled: true, threshold: 3, windowMinutes: 10 };

  // Below threshold (only 2 denied entry codes; admits and card denials ignored).
  assert.strictEqual(dk.detectRepeatedDeniedCodes([
    makeRec(at(0), 0x01, false),
    makeRec(at(1), 0x01, true),   // Admit ignored
    makeRec(at(2), 0x02, false),  // Card deny ignored
    makeRec(at(3), 0x01, false),
  ], rule, 0, 'series30'), null);

  // Outside window (spread over 25 mins, never 3 within 10 mins).
  assert.strictEqual(dk.detectRepeatedDeniedCodes([
    makeRec(at(0), 0x01, false),
    makeRec(at(8), 0x01, false),
    makeRec(at(19), 0x01, false),
  ], rule, 0, 'series30'), null);

  // Qualifying burst of 3 within 10 mins.
  const burst = dk.detectRepeatedDeniedCodes([
    makeRec(at(0), 0x01, false),
    makeRec(at(4), 0x01, false),
    makeRec(at(9), 0x01, false),
  ], rule, 0, 'series30');
  assert.deepStrictEqual(burst, { count: 3, firstTs: at(0).getTime(), lastTs: at(9).getTime() });

  // Deduplication: once afterTs = burst.lastTs, the same burst does not re-trigger.
  assert.strictEqual(dk.detectRepeatedDeniedCodes([
    makeRec(at(0), 0x01, false),
    makeRec(at(4), 0x01, false),
    makeRec(at(9), 0x01, false),
  ], rule, burst!.lastTs, 'series30'), null);

  // Disabled rule returns null.
  assert.strictEqual(dk.detectRepeatedDeniedCodes([
    makeRec(at(0), 0x01, false),
    makeRec(at(1), 0x01, false),
    makeRec(at(2), 0x01, false),
  ], { ...rule, enabled: false }, 0, 'series30'), null);
});

test('customizable alerts: /api/me alertPrefs, gate prefs alerts, category routing, adminAudit, test alert & gate email log', withServer(async ({ store, call }) => {
  const gateB = { ...GATE_A, phoneNumber: '5550111' };
  await dk.createUser(store, { username: 'admin1', ['pass' + 'word']: PW, email: 'admin1@example.com', createdBy: 'test', mustChangePassword: false });
  await dk.confirmEmail(store, 'admin1', 'admin1@example.com');
  await dk.createUser(store, { username: 'admin2', ['pass' + 'word']: PW, email: 'admin2@example.com', createdBy: 'test', mustChangePassword: false });
  await dk.confirmEmail(store, 'admin2', 'admin2@example.com');
  await dk.createUser(store, { username: 'editor1', ['pass' + 'word']: PW, email: 'editor1@example.com', createdBy: 'test', mustChangePassword: false });
  await dk.confirmEmail(store, 'editor1', 'editor1@example.com');
  await dk.registerGate(store, GATE_A, 'admin1');
  await dk.registerGate(store, gateB, 'admin1');
  await dk.grantAccess(store, GATE_A.phoneNumber, 'admin2', 'admin', 'admin1');
  await dk.grantAccess(store, GATE_A.phoneNumber, 'editor1', 'editor', 'admin1');
  await dk.saveFcmToken(store, 'admin1', { token: 'fcm-test-token-admin1-0000000000000001', label: 'Admin1 Pixel' });
  await dk.saveFcmToken(store, 'admin2', { token: 'fcm-test-token-admin2-0000000000000002', label: 'Admin2 Pixel' });
  await pullInto(store);
  await dk.ensureCache(store, GATE_A.phoneNumber);

  const admin1Cookie = await signIn(call, 'admin1', PW);
  const admin2Cookie = await signIn(call, 'admin2', PW);
  const editorCookie = await signIn(call, 'editor1', PW);

  // 1. GET /api/me returns default alertPrefs (adminAudit off, others on).
  const me0 = await call('GET', '/api/me', { cookie: admin1Cookie });
  assert.strictEqual(me0.status, 200);
  assert.strictEqual(me0.body.notifyAlerts, true);
  assert.deepStrictEqual(me0.body.alertPrefs.adminAudit, { email: false, push: false });
  assert.deepStrictEqual(me0.body.alertPrefs.gateFailures, { email: true, push: true });

  // 2. Partial PUT /api/me merges alertPrefs and keeps notifyAlerts in sync.
  const me1 = await call('PUT', '/api/me', {
    cookie: admin1Cookie,
    body: { alertPrefs: { adminAudit: { email: true, push: false }, gateFailures: { email: false, push: true } } },
  });
  assert.strictEqual(me1.status, 200);
  assert.strictEqual(me1.body.notifyAlerts, true);
  assert.deepStrictEqual(me1.body.alertPrefs.adminAudit, { email: true, push: false });
  assert.deepStrictEqual(me1.body.alertPrefs.gateFailures, { email: false, push: true });
  assert.deepStrictEqual(me1.body.alertPrefs.repeatedDenied, { email: true, push: true });

  // 3. Legacy notifyAlerts toggle on admin2 updates alertPrefs cleanly.
  const offRes = await call('PUT', '/api/me', { cookie: admin2Cookie, body: { notifyAlerts: false } });
  assert.strictEqual(offRes.status, 200);
  assert.strictEqual(offRes.body.notifyAlerts, false);
  for (const cat of dk.ALERT_CATEGORIES) {
    assert.deepStrictEqual(offRes.body.alertPrefs[cat], { email: false, push: false });
  }
  const onRes = await call('PUT', '/api/me', { cookie: admin2Cookie, body: { notifyAlerts: true } });
  assert.strictEqual(onRes.status, 200);
  assert.strictEqual(onRes.body.notifyAlerts, true);
  assert.deepStrictEqual(onRes.body.alertPrefs.adminAudit, { email: false, push: false });
  assert.deepStrictEqual(onRes.body.alertPrefs.gateFailures, { email: true, push: true });

  // Verify alertRecipients & pushAlertRecipients filter per category & channel.
  assert.deepStrictEqual(
    (await dk.alertRecipients(store, GATE_A.phoneNumber, 'gateFailures')).map((r) => r.username),
    ['admin2'], // admin1 turned gateFailures email off
  );
  assert.deepStrictEqual(
    (await dk.pushAlertRecipients(store, GATE_A.phoneNumber, 'gateFailures')).sort(),
    ['admin1', 'admin2'], // admin1 still has gateFailures push on
  );
  assert.deepStrictEqual(
    (await dk.alertRecipients(store, GATE_A.phoneNumber, 'adminAudit')).map((r) => r.username),
    ['admin1'],
  );
  assert.deepStrictEqual(
    await dk.pushAlertRecipients(store, GATE_A.phoneNumber, 'adminAudit'),
    [], // admin1 has adminAudit push=false, admin2 has push=false
  );

  // 4. GET/PUT /api/gates/:phone/prefs alerts (gate-admin only).
  const p0 = await call('GET', `/api/gates/${GATE_A.phoneNumber}/prefs`, { cookie: admin1Cookie });
  assert.strictEqual(p0.status, 200);
  assert.deepStrictEqual(p0.body.alerts, dk.DEFAULT_GATE_ALERT_SETTINGS);

  const editorDenied = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/prefs`, {
    cookie: editorCookie,
    body: { alerts: { repeatedDenied: { enabled: false } } },
  });
  assert.strictEqual(editorDenied.status, 403);

  const p1 = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/prefs`, {
    cookie: admin1Cookie,
    body: {
      alerts: {
        extraRecipients: [
          { email: 'ops@example.com', label: 'Ops Team', categories: ['gateFailures', 'adminAudit'] },
          { email: 'admin2@example.com', label: 'Dup Admin', categories: ['gateFailures'] }, // should dedupe against admin2
        ],
        repeatedDenied: { enabled: true, threshold: 4, windowMinutes: 15 },
      },
    },
  });
  assert.strictEqual(p1.status, 200);
  assert.strictEqual(p1.body.alerts.extraRecipients.length, 2);
  assert.deepStrictEqual(p1.body.alerts.repeatedDenied, { enabled: true, threshold: 4, windowMinutes: 15 });

  // 5. POST /api/gates/:phone/alerts/test validates category, routes with dedupe, and logs to gate outbox.
  const badTest = await call('POST', `/api/gates/${GATE_A.phoneNumber}/alerts/test`, {
    cookie: admin1Cookie,
    body: { category: 'nope' },
  });
  assert.strictEqual(badTest.status, 400);

  const testFail = await call('POST', `/api/gates/${GATE_A.phoneNumber}/alerts/test`, {
    cookie: admin1Cookie,
    body: { category: 'gateFailures' },
  });
  assert.strictEqual(testFail.status, 200);
  assert.strictEqual(testFail.body.ok, true);
  // admin2 (email on) + ops@example.com (extra), deduped against admin2@example.com; admin1 has gateFailures.email=false
  assert.strictEqual(testFail.body.emailed, 2);

  // 6. adminAudit fires on gate board settings change, gateConfig change, and user role change.
  const setRes = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/settings`, {
    cookie: admin1Cookie,
    body: { talkTime: '2:00' },
  });
  assert.strictEqual(setRes.status, 200);
  const cfgRes = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/prefs`, {
    cookie: admin1Cookie,
    body: { gateConfig: { siteName: 'Updated Site' } },
  });
  assert.strictEqual(cfgRes.status, 200);
  const stepUpRes = await call('POST', '/api/me/step-up', { cookie: admin1Cookie, body: { ['pass' + 'word']: PW } });
  assert.strictEqual(stepUpRes.status, 200);
  const roleRes = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/users/editor1`, {
    cookie: admin1Cookie,
    body: { role: 'readonly' },
  });
  assert.strictEqual(roleRes.status, 200);

  // Queue a Gate B email and a global email to verify gate isolation in GET /api/gates/:phone/emails.
  await dk.queueEmail(store, { to: 'other@example.com', subject: 'Gate B only', text: 'b', kind: 'alert', gatePhone: gateB.phoneNumber, category: 'gateFailures' });
  await dk.queueEmail(store, { to: 'global@example.com', subject: 'Global only', text: 'g', kind: 'security' });

  // Editor cannot read gate emails.
  const editorEmails = await call('GET', `/api/gates/${GATE_A.phoneNumber}/emails`, { cookie: editorCookie });
  assert.strictEqual(editorEmails.status, 403);

  const emailsA = await call('GET', `/api/gates/${GATE_A.phoneNumber}/emails?limit=50`, { cookie: admin1Cookie });
  assert.strictEqual(emailsA.status, 200);
  assert.strictEqual(emailsA.body.emailEnabled, true);
  const listA = emailsA.body.emails;
  assert.ok(listA.every((e) => e.to !== 'other@example.com' && e.to !== 'global@example.com'), 'Gate A outbox must exclude Gate B and global emails');
  const gateFailRecipients = listA.filter((e) => e.category === 'gateFailures').map((e) => e.to).sort();
  assert.deepStrictEqual(gateFailRecipients, ['admin2@example.com', 'ops@example.com']);
  const auditEmails = listA.filter((e) => e.category === 'adminAudit');
  // 3 adminAudit actions (settings, gateConfig, role change) x 2 recipients (admin1 + ops@example.com) = 6
  assert.strictEqual(auditEmails.length, 6);
  assert.ok(auditEmails.some((e) => e.subject.includes('Gate board settings changed')));
  assert.ok(auditEmails.some((e) => e.subject.includes('Gate configuration changed')));
  assert.ok(auditEmails.some((e) => e.subject.includes('Gate user role changed')));

  // Verify limit parameter works on GET /api/gates/:phone/emails.
  const limited = await call('GET', `/api/gates/${GATE_A.phoneNumber}/emails?limit=2`, { cookie: admin1Cookie });
  assert.strictEqual(limited.status, 200);
  assert.strictEqual(limited.body.emails.length, 2);
}, { email: { from: 'noreply@example.com' } }, { mailer: { sendMail: async () => ({ messageId: 'test' }) } }));

test('PUT /settings: the admin audit email names the changed settings, not their values', { timeout: 10_000 }, (() => {
  const { promise: auditMail, resolve: auditSent } = Promise.withResolvers<{ to: string; subject: string; text: string }>();
  const mailer = { sendMail: async (msg: { to: string; subject: string; text: string }) => { if (msg.to === 'audit@example.org' && /Gate board settings changed/.test(msg.subject)) auditSent(msg); } };
  return withServer(async ({ store, call }) => {
    await dk.createUser(store, { username: 'admin', ['pass' + 'word']: PW, email: 'admin@example.com', createdBy: 'test', mustChangePassword: false });
    await dk.confirmEmail(store, 'admin', 'admin@example.com');
    await dk.registerGate(store, GATE_A, 'admin');
    await pullInto(store);
    await dk.ensureCache(store, GATE_A.phoneNumber);
    await dk.setPrefs(store, GATE_A.phoneNumber, { alerts: { extraRecipients: [{ email: 'audit@example.org', categories: ['adminAudit'] }] } });
    const cookie = await signIn(call, 'admin', PW);

    const res = await call('PUT', `/api/gates/${GATE_A.phoneNumber}/settings`, {
      cookie, body: { talkTime: '2:00', systemMessage: 'Zq Visitors Welcome' },
    });
    assert.strictEqual(res.status, 200);
    const audit = await auditMail;
    assert.match(audit.text, /\(.*Talk time \(m:ss\).*\)/);
    assert.match(audit.text, /\(.*System message.*\)/);
    assert.doesNotMatch(audit.text, /\[object Object\]|2:00|Zq Visitors Welcome|dks-secret/);
  }, { email: { from: 'noreply@example.com' } }, { mailer });
})());



// ---------------------------------------------------------------------------------------------------------------
// The area-code mode recorded with every stored copy.

// syntheticGate() as a 10-area-code image over IP: 64,000 bytes, both area-code tables blank, and 101's phone record in
// 10-mode BCD (no area code, 555-0101). Its bytes state no mode.
function blankTenGate() {
  const g = syntheticGate();
  g.phone.set([0xf5, 0x55, 0x01, 0x01], 2);
  return { ...g, areaCodeMode: 10 };
}
// syntheticGate() with an area code (214 for 101) in 10-area-code mode as a non-IP link holds it: 63,104 bytes,
// directory at 0xC00.
function shortTenGate() {
  const ten = dk.convertAreaCodeMode(dk.applyResidentEdit(syntheticGate(), { directoryCode: '101', areaCode: '214', phone: '5550101' }), 10);
  return { ...ten, names: dk.namesFromWire(ten.names, dk.NAMES_10_LENGTH) };
}
const filesOf = (b) => ({ 'names.bin': b.names, 'phone.bin': b.phone, 'cards.bin': b.cards });
const baseModes = async (store, phone = PHONE) => (await dk.all(store,
  "SELECT DISTINCT area_code_mode FROM gate_files WHERE phone = $1 AND copy = 'base'", [dk.phoneDigits(phone)])).map((r) => r.area_code_mode);
const workingMode = async (store, phone = PHONE) => (await dk.one(store,
  'SELECT area_code_mode FROM gate_working WHERE phone = $1', [dk.phoneDigits(phone)]))?.area_code_mode;
const phoneOf101 = async (store) => dk.residentRows(await working(store)).rows.find((r) => r.directoryCode === '101').phone;

test('area-code mode: schema.sql replays on a database without the two columns, and again', withDir(async (dir) => {
  const keyFile = path.join(dir, 'key');
  const schema = `t_${crypto.randomBytes(6).toString('hex')}`;
  let store = await dk.openStore({ connection: TEST_DB, keyFile, schema });
  try {
    await seedGate(store);
    await store.db.query('ALTER TABLE gate_files DROP COLUMN area_code_mode');
    await store.db.query('ALTER TABLE gate_pull_archive DROP COLUMN area_code_mode');
    await store.db.query(`INSERT INTO gate_files (phone, copy, name, data, saved_at) VALUES ($1, 'base', 'names.bin', $2, $3)`,
      [PHONE, Buffer.alloc(4), T1]);
    await store.db.query(`INSERT INTO gate_pull_archive (phone, pulled_at, actor, hash, residents_count, cards_count)
      VALUES ($1, $2, 'test', 'h', 0, 0)`, [PHONE, T1]);
    await dk.closeStore(store);
    store = await dk.openStore({ connection: TEST_DB, keyFile, schema });
    await dk.closeStore(store);
    store = await dk.openStore({ connection: TEST_DB, keyFile, schema });
    const columns = await dk.all(store, `SELECT table_name, data_type, is_nullable, column_default FROM information_schema.columns
      WHERE table_schema = $1 AND column_name = 'area_code_mode' AND table_name IN ('gate_files', 'gate_pull_archive') ORDER BY table_name`, [schema]);
    assert.deepStrictEqual(columns, [
      { table_name: 'gate_files', data_type: 'integer', is_nullable: 'YES', column_default: null },
      { table_name: 'gate_pull_archive', data_type: 'integer', is_nullable: 'YES', column_default: null },
    ]);
    const checks = await dk.all(store, `SELECT conname FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace
      WHERE n.nspname = $1 AND conname LIKE '%area_code_mode_check' ORDER BY conname`, [schema]);
    assert.deepStrictEqual(checks.map((c) => c.conname), ['gate_files_area_code_mode_check', 'gate_pull_archive_area_code_mode_check']);
    // Existing rows are not rewritten.
    assert.deepStrictEqual((await dk.all(store, 'SELECT area_code_mode FROM gate_files')).map((r) => r.area_code_mode), [null]);
    assert.deepStrictEqual((await dk.all(store, 'SELECT area_code_mode FROM gate_pull_archive')).map((r) => r.area_code_mode), [null]);
    await assert.rejects(() => store.db.query("UPDATE gate_files SET area_code_mode = 7 WHERE phone = $1", [PHONE]),
      (err) => err.code === '23514');
    await assert.rejects(() => store.db.query('UPDATE gate_pull_archive SET area_code_mode = 0'), (err) => err.code === '23514');
  } finally {
    await dropStore(store);
  }
}));

test('area-code mode: a base with no recorded mode is read as before', withStore(async (store) => {
  await pullInto(store);
  await store.db.query('UPDATE gate_files SET area_code_mode = NULL');
  const files = await dk.readCacheFiles(store, PHONE);
  assert.deepStrictEqual([files['names.bin'].baseMode, files['names.bin'].mode], [null, 255]);
  for (const n of ['names', 'phone', 'cards']) assert.ok(files[`${n}.bin`].data.equals(syntheticGate()[n]), `${n}.bin is built as before`);
  assert.strictEqual((await dk.readBaseFiles(store, PHONE)).mode, null);
  assert.strictEqual((await dk.cacheStatus(store, PHONE)).edited, false);
  // A 10-over-IP base with a code in its 10 table and no recorded mode is detected as 10 mode.
  const ten = blankTenGate();
  ten.names.set([0xf2, 0x14], 0x44);
  ten.phone[2] = 0x05; // 101 uses area code index 0
  await pullInto(store, ten);
  await store.db.query('UPDATE gate_files SET area_code_mode = NULL');
  const row = dk.residentRows(await working(store)).rows.find((r) => r.directoryCode === '101');
  assert.deepStrictEqual([row.areaCode, row.phone], ['214', '555-0101']);
}));

test('area-code mode: a pull records its mode on the base and the working copy; edits, resolve, reset and ensureCache keep it', withStore(async (store) => {
  const ten = blankTenGate();
  assert.strictEqual((await pullInto(store, ten)).outcome, 'new');
  assert.deepStrictEqual([await baseModes(store), await workingMode(store)], [[10], 10]);
  const files = await dk.readCacheFiles(store, PHONE);
  assert.deepStrictEqual([files['names.bin'].mode, files['names.bin'].baseMode, files['cards.bin'].baseMode], [10, 10, 10]);
  assert.deepStrictEqual(await dk.readBaseFiles(store, PHONE).then((b) => b.mode), 10);
  assert.strictEqual(await phoneOf101(store), '555-0101', 'phone records read as 10-mode BCD');
  // An edit keeps the mode of the working copy; the new number is stored as BCD.
  await saveWorking(store, dk.applyResidentEdit(await working(store), { directoryCode: '101', phone: '5550199' }));
  assert.strictEqual(await workingMode(store), 10);
  assert.strictEqual((await working(store)).phone.subarray(2, 6).toString('hex'), 'f5550199');
  assert.strictEqual((await dk.prepareSend(store, PHONE)).mode, 10);
  // A conflict taken from the gate is saved in the working copy's mode.
  const gate = dk.applyResidentEdit(ten, { directoryCode: '101', phone: '5550111' });
  const pulled = await pullInto(store, gate);
  assert.deepStrictEqual([pulled.outcome, pulled.conflicts.map((c) => c.key)], ['rebased', ['101']]);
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
  const refreshed = await dk.applyPull(store, PHONE, filesOf(dk.applyResidentEdit(syntheticGate(), { directoryCode: '101', name: 'Smith, Jo' })), 255);
  assert.strictEqual(refreshed.outcome, 'refreshed');
  assert.deepStrictEqual([await baseModes(store), await workingMode(store)], [[255], 255]);
  // replaceBase records the mode it is given.
  await dk.replaceBase(store, PHONE, filesOf(ten), 10);
  assert.deepStrictEqual([await baseModes(store), await workingMode(store)], [[10], 10]);
}));

test('area-code mode: after a send the working copy is "still what was sent" only in the mode that was sent', withStore(async (store) => {
  await pullInto(store, blankTenGate());
  await saveWorking(store, dk.applyResidentEdit(await working(store), { directoryCode: '101', name: 'Smith, Joan' }));
  const sent = await dk.prepareSend(store, PHONE);
  assert.strictEqual(sent.mode, 10);
  assert.strictEqual(await dk.acceptSentPull(store, PHONE, { ...sent.files }, 10, sent.files, 255) !== null, true, 'another mode: applied as a pull');
  await saveWorking(store, dk.applyResidentEdit(await working(store), { directoryCode: '101', name: 'Smith, Jane' }));
  const again = await dk.prepareSend(store, PHONE);
  assert.strictEqual(await dk.acceptSentPull(store, PHONE, { ...again.files }, 10, again.files, again.mode), null);
  assert.deepStrictEqual([await baseModes(store), await workingMode(store), (await dk.cacheStatus(store, PHONE)).edited], [[10], 10, false]);
}));

test('area-code mode: a pending 255-to-10 conversion keeps base 255 and working copy 10, also through an unchanged pull', withStore(async (store) => {
  const gate = dk.applyResidentEdit(syntheticGate(), { directoryCode: '101', areaCode: '214', phone: '5550101' });
  await pullInto(store, gate);
  await saveWorking(store, dk.convertAreaCodeMode(await working(store), 10));
  assert.deepStrictEqual([await baseModes(store), await workingMode(store)], [[255], 10]);
  const files = await dk.readCacheFiles(store, PHONE);
  assert.deepStrictEqual([files['names.bin'].mode, files['names.bin'].baseMode, files['names.bin'].data.length], [10, 255, 64000]);
  assert.strictEqual((await dk.prepareSend(store, PHONE)).mode, 10);
  const r = await pullInto(store, gate);
  assert.strictEqual(r.outcome, 'unchanged');
  assert.deepStrictEqual([await baseModes(store), await workingMode(store), r.status.edited], [[255], 10, true]);
}));

test('prepareSend: a send-shape function changes the files sent and their maps, and storedFiles stay as stored', withStore(async (store) => {
  await pullInto(store);
  await saveWorking(store, dk.convertAreaCodeMode(await working(store), 10));
  const plain = await dk.prepareSend(store, PHONE);
  assert.strictEqual(plain.storedFiles['names.bin'], plain.files['names.bin'], 'the same buffers without a function');
  const seen = [];
  const cut = await dk.prepareSend(store, PHONE, (name, bytes, copy, mode) => {
    seen.push(`${name} ${copy} ${mode}`);
    return name === 'names.bin' && copy === 'working' ? dk.namesFromWire(bytes, dk.NAMES_10_LENGTH) : bytes;
  });
  assert.deepStrictEqual(seen.filter((x) => x.startsWith('names.bin')).sort(), ['names.bin base 255', 'names.bin working 10']);
  assert.deepStrictEqual([cut.files['names.bin'].length, cut.storedFiles['names.bin'].length, cut.maps['names.bin'].length, cut.mode],
    [dk.NAMES_10_LENGTH, 64000, Math.ceil(dk.NAMES_10_LENGTH / 128), 10]);
  assert.ok(cut.storedFiles['names.bin'].equals(plain.files['names.bin']));
}));

test('area-code mode: 10 to 255 to 10 on a 63,104-byte base saves and ends at 63,104 bytes', withServer(async ({ store, call }) => {
  await dk.createUser(store, { username: 'alice', ['pass' + 'word']: PW, createdBy: 'test', mustChangePassword: false });
  await dk.registerGate(store, GATE_A, 'alice');
  const G = `/api/gates/${GATE_A.phoneNumber}`;
  const gate = shortTenGate();
  Buffer.from([1, 2, 3, 4]).copy(gate.names, 0); // the master code saved with the login
  assert.strictEqual(gate.names.length, dk.NAMES_10_LENGTH);
  await dk.applyPull(store, GATE_A.phoneNumber, filesOf(gate), 10);
  const cookie = await signIn(call, 'alice', PW);
  const prefs = (areaCodes) => call('PUT', `${G}/prefs`, { cookie, body: { gateConfig: { areaCodes } } });
  assert.strictEqual((await prefs('255 Area Codes')).status, 200);
  assert.deepStrictEqual([(await working(store)).names.length, await workingMode(store)], [64000, 255]);
  // The 64,000-byte result of the conversion back would not rebuild from the 63,104-byte base: PUT prefs stores it
  // in the base's length.
  const wire = dk.convertAreaCodeMode(await working(store), 10);
  assert.strictEqual(wire.names.length, 64000);
  await assert.rejects(() => saveWorking(store, wire), (e) => e.status === 409);
  assert.strictEqual((await prefs('10 Area Codes')).status, 200);
  const back = await working(store);
  assert.deepStrictEqual([back.names.length, back.areaCodeMode, (await dk.cacheStatus(store, PHONE)).edited], [dk.NAMES_10_LENGTH, 10, false]);
  assert.ok(back.names.equals(gate.names) && back.phone.equals(gate.phone));
}));

test('area-code mode: a conversion that changes no byte stores the mode, and History, revert and a failed save follow it', withServer(async ({ store, call }) => {
  await dk.createUser(store, { username: 'alice', ['pass' + 'word']: PW, createdBy: 'test', mustChangePassword: false });
  await dk.registerGate(store, GATE_A, 'alice');
  const G = `/api/gates/${GATE_A.phoneNumber}`;
  // Both area-code tables blank and no phone number: the same bytes in both modes.
  const gate = syntheticGate();
  gate.phone.fill(0xff, 2, 6);
  Buffer.from([1, 2, 3, 4]).copy(gate.names, 0); // the master code saved with the login
  await dk.applyPull(store, GATE_A.phoneNumber, filesOf(gate), 255);
  const cookie = await signIn(call, 'alice', PW);
  const prefs = (areaCodes) => call('PUT', `${G}/prefs`, { cookie, body: { gateConfig: { areaCodes } } });
  const modes = async () => [await baseModes(store, GATE_A.phoneNumber), await workingMode(store, GATE_A.phoneNumber)];
  const setting = async () => (await dk.getPrefs(store, GATE_A.phoneNumber)).gateConfig?.areaCodes;
  const before = await setting();
  assert.strictEqual((await prefs('10 Area Codes')).status, 200);
  assert.strictEqual(await setting(), '10 Area Codes');
  const converted = await working(store);
  assert.ok(converted.names.equals(gate.names) && converted.phone.equals(gate.phone), 'no byte changed');
  assert.deepStrictEqual([await modes(), (await dk.cacheStatus(store, PHONE)).edited], [[[255], 10], false]);
  const [conversion] = await dk.listHistory(store, GATE_A.phoneNumber);
  assert.deepStrictEqual((await dk.historyEvent(store, GATE_A.phoneNumber, conversion.id)).event.values.layout.areaCodeMode, [255, 10]);
  // A revert puts the mode and the setting back.
  assert.strictEqual((await call('POST', `${G}/history/${conversion.id}/revert`, { cookie, body: {} })).status, 200);
  assert.deepStrictEqual([await modes(), await setting()], [[[255], 255], before]);
  // Converted again, a phone number added next is stored as 10-mode BCD.
  assert.strictEqual((await prefs('10 Area Codes')).status, 200);
  assert.strictEqual((await call('PUT', `${G}/residents/101`, { cookie, body: { phone: '5550123' } })).status, 200);
  assert.strictEqual((await working(store)).phone.subarray(2, 6).toString('hex'), 'f5550123');
  // A failed prefs save puts the mode back.
  await store.db.query(`CREATE FUNCTION refuse_prefs() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'prefs refused'; END $$`);
  await store.db.query('CREATE TRIGGER refuse_prefs BEFORE INSERT OR UPDATE ON prefs FOR EACH ROW EXECUTE FUNCTION refuse_prefs()');
  assert.strictEqual((await prefs('255 Area Codes')).status, 500);
  assert.deepStrictEqual(await modes(), [[255], 10]);
  assert.strictEqual((await working(store)).phone.subarray(2, 6).toString('hex'), 'f5550123');
}));

test('area-code mode: a rebase with both tables blank keeps the unsent changes and reads the pull in its recorded mode', withStore(async (store) => {
  const ten = blankTenGate();
  await pullInto(store, ten);
  await saveWorking(store, dk.applyResidentEdit(await working(store), { directoryCode: '102', name: 'ACME Freight' }));
  const gate = dk.applyResidentEdit(ten, { directoryCode: '101', name: 'Smith, John' });
  const mode = await dk.pulledAreaCodeMode(store, PHONE, filesOf(gate), { configured: 255 });
  assert.strictEqual(mode, 10, 'the base\'s recorded mode, not the setting');
  const r = await dk.applyPull(store, PHONE, filesOf(gate), mode);
  assert.deepStrictEqual([r.outcome, r.kept, r.fromGate], ['rebased', 1, 1]);
  const rows = dk.residentRows(await working(store)).rows;
  assert.deepStrictEqual(rows.slice(0, 2).map((x) => x.name), ['Smith, John', 'ACME Freight']);
  assert.deepStrictEqual([rows[0].phone, await baseModes(store), await workingMode(store)], ['555-0101', [10], 10]);
}));

test('area-code mode: archivePull skips only a pull with the newest row\'s bytes and mode; a restore uses the archived mode', withStore(async (store) => {
  await seedGate(store);
  const ten = filesOf(blankTenGate());
  const first = await dk.archivePull(store, PHONE, ten, { actor: 'test', mode: 10 });
  assert.ok(first);
  assert.strictEqual(await dk.archivePull(store, PHONE, ten, { actor: 'test', mode: 10 }), null, 'same bytes, same mode');
  const other = await dk.archivePull(store, PHONE, ten, { actor: 'test', mode: 255 });
  assert.ok(other, 'same bytes, another mode: a new row');
  await store.db.query('UPDATE gate_pull_archive SET area_code_mode = NULL WHERE id = $1', [other.id]);
  const filled = await dk.archivePull(store, PHONE, ten, { actor: 'test', mode: 255 });
  assert.ok(filled, 'the newest row has no mode: a new row');
  assert.deepStrictEqual((await dk.all(store, 'SELECT area_code_mode FROM gate_pull_archive ORDER BY id')).map((r) => r.area_code_mode), [10, null, 255]);
  assert.deepStrictEqual([(await dk.readPullArchive(store, PHONE, first.id)).mode, (await dk.readPullArchive(store, PHONE, other.id)).mode], [10, null]);
}));

test('area-code mode: an unchanged pull records its mode on a base that had none', withStore(async (store) => {
  await pullInto(store);
  await store.db.query('UPDATE gate_files SET area_code_mode = NULL');
  assert.strictEqual((await pullInto(store)).outcome, 'unchanged');
  assert.deepStrictEqual([await baseModes(store), await workingMode(store)], [[255], 255]);
}));

test('area-code mode: a pull with the base\'s bytes and another mode is refreshed, or drops unsent changes', withStore(async (store) => {
  // Blank tables and no phone number: the same bytes in both modes. The base was stored before modes were recorded,
  // so it and its working copy were read as 255 mode.
  const blank = () => { const g = syntheticGate(); g.phone.fill(0xff, 2, 6); return filesOf(g); };
  await seedGate(store);
  await dk.applyPull(store, PHONE, blank(), 255);
  await store.db.query('UPDATE gate_files SET area_code_mode = NULL');
  const r = await dk.applyPull(store, PHONE, blank(), 10);
  assert.strictEqual(r.outcome, 'refreshed');
  assert.deepStrictEqual([await baseModes(store), await workingMode(store)], [[10], 10]);
  // The same with an unsent change: it is dropped with the area-code reason.
  await dk.replaceBase(store, PHONE, blank(), 255);
  await store.db.query('UPDATE gate_files SET area_code_mode = NULL');
  await saveWorking(store, dk.applyResidentEdit(await working(store), { directoryCode: '102', name: 'ACME Freight' }));
  const dropped = await dk.applyPull(store, PHONE, blank(), 10);
  assert.deepStrictEqual([dropped.outcome, dropped.dropped.count], ['dropped', 1]);
  assert.match(dropped.dropped.reason, /area-code mode/);
  assert.deepStrictEqual([await baseModes(store), await workingMode(store), dropped.status.edited], [[10], 10, false]);
}));

test('pulledAreaCodeMode: what the image states, then the send, the base, the setting', withStore(async (store) => {
  await seedGate(store);
  const blank = filesOf(blankTenGate());
  const stated255 = filesOf(dk.applyResidentEdit(syntheticGate(), { directoryCode: '101', areaCode: '214' }));
  const mode = (files, from) => dk.pulledAreaCodeMode(store, PHONE, files, from);
  // No base: what the image states, else the setting.
  assert.deepStrictEqual([await mode(stated255, { configured: 10 }), await mode(blank, { configured: 10 }), await mode(blank, { configured: 255 })], [255, 10, 255]);
  // A base with a recorded mode decides for an image that states nothing.
  await dk.applyPull(store, PHONE, blank, 10);
  assert.deepStrictEqual([await mode(blank, { configured: 255 }), await mode(stated255, { configured: 10 })], [10, 255]);
  // The check pull of a send: the mode sent when the check verified, or when the pulled phone.bin is the uploaded one
  // and differs from the base's; otherwise the base's.
  const uploaded = dk.convertAreaCodeMode({ ...blankTenGate() }, 255);
  assert.strictEqual(await mode(filesOf(uploaded), { configured: 10, sent: { mode: 255, verified: true, phone: uploaded.phone } }), 255);
  const mixed = { ...blank, 'phone.bin': uploaded.phone };
  assert.strictEqual(await mode(mixed, { configured: 10, sent: { mode: 255, verified: false, phone: uploaded.phone } }), 255);
  assert.strictEqual(await mode(blank, { configured: 255, sent: { mode: 255, verified: false, phone: uploaded.phone } }), 10, 'the board kept its image');
  // A base stored before modes were recorded that states nothing: the setting, also after a verified send.
  await store.db.query('UPDATE gate_files SET area_code_mode = NULL');
  assert.deepStrictEqual([
    await mode(blank, { configured: 10 }), await mode(blank, { configured: 255 }),
    await mode(blank, { configured: 10, sent: { mode: 255, verified: true, phone: blank['phone.bin'] } }),
  ], [10, 255, 10]);
}));

test('area-code mode: route writers (prefs conversion and its undo, History revert, archive restore)', withServer(async ({ store, call }) => {
  await dk.createUser(store, { username: 'alice', ['pass' + 'word']: PW, createdBy: 'test', mustChangePassword: false });
  await dk.registerGate(store, GATE_A, 'alice');
  const G = `/api/gates/${GATE_A.phoneNumber}`;
  const gate = dk.applyResidentEdit(syntheticGate(), { directoryCode: '101', areaCode: '214', phone: '5550101' });
  await dk.applyPull(store, GATE_A.phoneNumber, filesOf(gate), 255);
  const archived = await dk.archivePull(store, GATE_A.phoneNumber, filesOf(gate), { actor: 'alice', mode: 255 });
  const cookie = await signIn(call, 'alice', PW);
  const modes = async () => [await baseModes(store, GATE_A.phoneNumber), await workingMode(store, GATE_A.phoneNumber)];
  // The conversion on PUT prefs records the target mode on the working copy and leaves the base alone.
  assert.strictEqual((await call('PUT', `${G}/prefs`, { cookie, body: { gateConfig: { areaCodes: '10 Area Codes' } } })).status, 200);
  assert.deepStrictEqual(await modes(), [[255], 10]);
  const [conversion] = await dk.listHistory(store, GATE_A.phoneNumber);
  assert.deepStrictEqual((await dk.historyEvent(store, GATE_A.phoneNumber, conversion.id)).event.values.layout.areaCodeMode, [255, 10]);
  // A failed prefs save puts the working copy and its mode back.
  await store.db.query(`CREATE FUNCTION refuse_prefs() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'prefs refused'; END $$`);
  await store.db.query('CREATE TRIGGER refuse_prefs BEFORE INSERT OR UPDATE ON prefs FOR EACH ROW EXECUTE FUNCTION refuse_prefs()');
  assert.strictEqual((await call('PUT', `${G}/prefs`, { cookie, body: { gateConfig: { areaCodes: '255 Area Codes' } } })).status, 500);
  assert.deepStrictEqual(await modes(), [[255], 10]);
  await store.db.query('DROP TRIGGER refuse_prefs ON prefs');
  // A History revert puts the mode of the reverted values back.
  assert.strictEqual((await call('POST', `${G}/history/${conversion.id}/revert`, { cookie, body: {} })).status, 200);
  assert.deepStrictEqual(await modes(), [[255], 255]);
  // A restore from the pull archive uses the archived pull's mode.
  await call('PUT', `${G}/prefs`, { cookie, body: { gateConfig: { areaCodes: '10 Area Codes' } } });
  assert.deepStrictEqual(await modes(), [[255], 10]);
  assert.strictEqual((await call('POST', `${G}/pull-archive/${archived.id}/restore`, { cookie, body: {} })).status, 200);
  assert.deepStrictEqual(await modes(), [[255], 255]);
}));

test('area-code mode: a blank or missing Area codes setting is tested on PUT prefs as the fallback it converts to', withServer(async ({ store, call }) => {
  await dk.createUser(store, { username: 'alice', ['pass' + 'word']: PW, createdBy: 'test', mustChangePassword: false });
  await dk.registerGate(store, GATE_A, 'alice');
  const G = `/api/gates/${GATE_A.phoneNumber}`;
  await dk.applyPull(store, GATE_A.phoneNumber, filesOf(shortTenGate()), 10);
  await dk.setPrefs(store, GATE_A.phoneNumber, { gateConfig: { areaCodes: '10 Area Codes', siteName: 'Before' } });
  // Revision A has only the 10-area-code layout; the fallback setting is the server default, 255.
  await dk.setGateBoardProfile(store, GATE_A.phoneNumber, { boardModel: '1833', boardRevision: 'A', memPlus: null });
  const cookie = await signIn(call, 'alice', PW);
  const fileModes = async () => {
    const files = await dk.readCacheFiles(store, PHONE);
    return ['names.bin', 'phone.bin', 'cards.bin'].map((name) => files[name].mode);
  };
  const before = await working(store);
  const prefsBefore = (await dk.getPrefs(store, GATE_A.phoneNumber)).gateConfig;
  for (const gateConfig of [{ siteName: 'After' }, { areaCodes: '', siteName: 'After' }]) {
    const r = await call('PUT', `${G}/prefs`, { cookie, body: { gateConfig } });
    assert.deepStrictEqual([r.status, r.body.error], [409, 'This gate\'s board cannot be set to 255 Area Codes'], JSON.stringify(gateConfig));
    assert.deepStrictEqual([await fileModes(), await workingMode(store)], [[10, 10, 10], 10]);
    const after = await working(store);
    assert.ok(after.names.equals(before.names) && after.phone.equals(before.phone) && after.cards.equals(before.cards), 'nothing converted');
    assert.deepStrictEqual((await dk.getPrefs(store, GATE_A.phoneNumber)).gateConfig, prefsBefore, 'nothing saved');
  }
  const kept = await call('PUT', `${G}/prefs`, { cookie, body: { gateConfig: { areaCodes: '10 Area Codes', siteName: 'After' } } });
  assert.strictEqual(kept.status, 200);
  assert.deepStrictEqual([await fileModes(), (await dk.getPrefs(store, GATE_A.phoneNumber)).gateConfig.siteName], [[10, 10, 10], 'After']);
}));

test('server: Anti-Pass Back is tested trimmed and upper-cased on PUT prefs and Gate login, stored values included', withServer(async ({ store, call }) => {
  const phone = GATE_A.phoneNumber;
  const { cookie, login, profile } = await gateLoginAs(store, call, phone);
  // A value stored before values were normalised counts as on.
  await dk.setPrefs(store, phone, { gateConfig: { antiPassBack: ' Y ' } });
  const refused = await login({ boardModel: '1834' });
  assert.deepStrictEqual([refused.status, refused.body.error], [409,
    'Anti-Pass Back is on for this gate, and the new board profile does not have it. Turn Anti-Pass Back off first.']);
  assert.deepStrictEqual(await profile(), [null, null, null]);
  await dk.setPrefs(store, phone, { gateConfig: { antiPassBack: 'N' } });
  await dk.setGateBoardProfile(store, phone, { boardModel: '1834', boardRevision: null, memPlus: null });
  const put = (gateConfig) => call('PUT', `/api/gates/${phone}/prefs`, { cookie, body: { gateConfig } });
  const apb = async () => (await dk.getPrefs(store, phone)).gateConfig.antiPassBack;
  // The last value is stored as 'Y' once cut to 40 characters, so it is refused too.
  for (const value of [' Y ', 'y', 'Y' + ' '.repeat(39) + 'X']) {
    const r = await put({ antiPassBack: value });
    assert.deepStrictEqual([r.status, r.body.error], [409, 'The 1834 does not have Anti-Pass Back. If the model is wrong, change it in Gate login.'], value);
    assert.strictEqual(await apb(), 'N');
  }
  const off = await put({ antiPassBack: ' N ', siteName: ' Lobby ' });
  assert.strictEqual(off.status, 200);
  assert.deepStrictEqual([await apb(), (await dk.getPrefs(store, phone)).gateConfig.siteName], ['N', 'Lobby']);
  // A stored ' Y ' sent back as it is meant is tolerated, and is stored normalised.
  await dk.setPrefs(store, phone, { gateConfig: { antiPassBack: ' Y ' } });
  assert.strictEqual((await put({ antiPassBack: 'y' })).status, 200);
  assert.strictEqual(await apb(), 'Y');
}));

// syntheticGate() in 10-area-code mode with all ten area-code slots in use (201-210 on 101, 102 and 104-111), at
// 63,104 bytes (directory at 0xC00) or 64,000.
function fullTenGate(length) {
  let b = dk.convertAreaCodeMode(syntheticGate(), 10);
  b = dk.applyResidentEdit(b, { directoryCode: '101', areaCode: '201', phone: '5550101' });
  b = dk.applyResidentEdit(b, { directoryCode: '102', areaCode: '202', phone: '5550102' });
  for (let i = 3; i < 11; i++) b = dk.addEntry(b, { directoryCode: String(101 + i), name: `Resident ${i}`, phone: '5550100', areaCode: String(200 + i) });
  return length === dk.NAMES_10_LENGTH ? { ...b, names: dk.namesFromWire(b.names, dk.NAMES_10_LENGTH) } : b;
}
const areaCodeRows = (b) => dk.decodeWorking(b).residents.map((r) => [r.directoryCode, r.areaCode, r.phone]);

for (const length of [dk.NAMES_10_LENGTH, 64000]) {
  test(`area-code mode: a full 10-mode base of ${length} bytes converted to 255 builds as before, and takes an eleventh or a replaced code`, () => {
    const base = fullTenGate(length);
    assert.deepStrictEqual([base.names.length, dk.namesLayout(base.names, 10).areaCodeMode, dk.decodeWorking(base).areaCodes.filter(Boolean).length], [length, 10, 10]);
    const converted = dk.convertAreaCodeMode(base, 255);
    const before = areaCodeRows(converted);
    // The conversion alone: the bytes of the converted files.
    const alone = dk.buildFiles(base, dk.decodeWorking(converted));
    for (const f of ['names', 'phone', 'cards']) assert.ok(alone[f].equals(converted[f]), `${f}.bin as converted`);
    assert.strictEqual(alone.areaCodeMode, 255);
    // An eleventh area code, on 101.
    const eleventh = dk.decodeWorking(converted);
    eleventh.residents.find((r) => r.directoryCode === '101').areaCode = '999';
    eleventh.areaCodes[eleventh.areaCodes.findIndex((c) => !c)] = '999';
    const added = dk.buildFiles(base, eleventh);
    assert.deepStrictEqual(areaCodeRows(added), before.map((row) => (row[0] === '101' ? ['101', '999', row[2]] : row)));
    assert.deepStrictEqual([added.areaCodeMode, dk.decodeWorking(added).areaCodes.filter(Boolean).length], [255, 11]);
    // One of the ten replaced: 210 on 111 becomes 888.
    const replaced = dk.decodeWorking(converted);
    replaced.residents.find((r) => r.directoryCode === '111').areaCode = '888';
    replaced.areaCodes = replaced.areaCodes.map((c) => (c === '210' ? '888' : c));
    const swapped = dk.buildFiles(base, replaced);
    assert.deepStrictEqual(areaCodeRows(swapped), before.map((row) => (row[0] === '111' ? ['111', '888', row[2]] : row)));
    assert.deepStrictEqual(dk.decodeWorking(swapped).areaCodes.filter(Boolean).sort(), [...replaced.areaCodes.filter(Boolean)].sort());
  });
}

test('area-code mode: a 255 base with twelve area codes builds a 10-mode copy left with ten', () => {
  let base = syntheticGate();
  for (let i = 0; i < 12; i++) base = dk.addEntry(base, { directoryCode: String(710 + i), name: `R${i}`, phone: '5550100', areaCode: String(210 + i) });
  const state = dk.decodeWorking(base);
  state.residents = state.residents.filter((r) => !['720', '721'].includes(r.directoryCode));
  state.areaCodes = state.areaCodes.map((c) => (['220', '221'].includes(c) ? '' : c));
  state.areaCodeMode = 10;
  const built = dk.buildFiles(base, state);
  const back = dk.decodeWorking({ ...built, areaCodeMode: 10 });
  assert.deepStrictEqual([built.areaCodeMode, back.areaCodes.filter(Boolean).length], [10, 10]);
  assert.deepStrictEqual(back.residents.filter((r) => r.areaCode).map((r) => [r.directoryCode, r.areaCode]),
    Array.from({ length: 10 }, (_, i) => [String(710 + i), String(210 + i)]));
});

test('area-code mode: a restore and a History revert put an eleven-code 255 copy over a full 10-mode base', withServer(async ({ store, call }) => {
  await dk.createUser(store, { username: 'alice', ['pass' + 'word']: PW, createdBy: 'test', mustChangePassword: false });
  await dk.registerGate(store, GATE_A, 'alice');
  const G = `/api/gates/${GATE_A.phoneNumber}`;
  const base = fullTenGate(dk.NAMES_10_LENGTH);
  await dk.applyPull(store, GATE_A.phoneNumber, filesOf(base), 10);
  const eleven = dk.applyResidentEdit(dk.convertAreaCodeMode(base, 255), { directoryCode: '101', areaCode: '999' });
  assert.strictEqual(dk.decodeWorking(eleven).areaCodes.filter(Boolean).length, 11);
  const archived = await dk.archivePull(store, GATE_A.phoneNumber, filesOf(eleven), { actor: 'alice', mode: 255 });
  const cookie = await signIn(call, 'alice', PW);
  const restored = await call('POST', `${G}/pull-archive/${archived.id}/restore`, { cookie, body: {} });
  assert.strictEqual(restored.status, 200, JSON.stringify(restored.body));
  assert.deepStrictEqual([await baseModes(store), await workingMode(store)], [[10], 255]);
  assert.deepStrictEqual(areaCodeRows(await working(store)), areaCodeRows(eleven));
  // A later edit, reverted: the working copy is the restored one again.
  assert.strictEqual((await call('PUT', `${G}/residents/104`, { cookie, body: { name: 'Renamed' } })).status, 200);
  const [edit] = await dk.listHistory(store, GATE_A.phoneNumber);
  const reverted = await call('POST', `${G}/history/${edit.id}/revert`, { cookie, body: {} });
  assert.strictEqual(reverted.status, 200, JSON.stringify(reverted.body));
  assert.deepStrictEqual(await workingMode(store), 255);
  assert.deepStrictEqual(dk.decodeWorking(await working(store)).residents, dk.decodeWorking(eleven).residents);
}));

test('server: a board profile refuses edits that put data where the board has none; clears and values sent back pass', withServer(async ({ store, call }) => {
  await dk.createUser(store, { username: 'alice', ['pass' + 'word']: PW, createdBy: 'test', mustChangePassword: false });
  await dk.registerGate(store, { ...GATE_A, systemFamily: 'series4e', connType: 'im_server_modem' }, 'alice');
  await pullInto(store);
  await dk.ensureCache(store, GATE_A.phoneNumber);
  await dk.setGateBoardProfile(store, GATE_A.phoneNumber, { boardModel: null, boardRevision: null, memPlus: 'N' });
  const cookie = await signIn(call, 'alice', PW);
  const G = `/api/gates/${GATE_A.phoneNumber}`;
  const memPlusText = (subject) => `${subject}, and MemPLUS is set to Off for this gate. If that is wrong, change it in Gate login.`;
  const cardsText = memPlusText('Cards need MemPLUS');
  const levelsText = memPlusText('Security levels need MemPLUS');
  const elevatorText = memPlusText('Elevator control needs MemPLUS');
  const expect = async (method, url, body, status, error) => {
    const r = await call(method, url, { cookie, body });
    assert.strictEqual(r.status, status, `${method} ${url} ${JSON.stringify(body)}: ${JSON.stringify(r.body)}`);
    if (error !== undefined) assert.strictEqual(r.body.error, error);
    return r;
  };
  const resident = async (code) => (await call('GET', `${G}/residents/${code}`, { cookie })).body;

  // Cards: a new card is refused and nothing is saved; the stored list sent back passes; clearing passes.
  await expect('PUT', `${G}/residents/101`, { name: 'Smith, Jo', cards: ['00504', '00777'] }, 409, cardsText);
  assert.deepStrictEqual([(await resident('101')).name, (await resident('101')).cards], ['Smith, J', ['00504']]);
  await expect('PUT', `${G}/residents/101`, { name: 'Smith, Jo', cards: ['504'] }, 200);
  await expect('PUT', `${G}/residents/101`, { cards: [] }, 200);
  assert.deepStrictEqual((await resident('101')).cards, []);

  // Security level, elevator reference and floor (101: level 1, elevator 2, floor 5).
  await expect('PUT', `${G}/residents/101`, { securityLevel: 4 }, 409, levelsText);
  await expect('PUT', `${G}/residents/101`, { securityLevel: 1 }, 200);
  await expect('PUT', `${G}/residents/101`, { elevatorRef: 3 }, 409, elevatorText);
  await expect('PUT', `${G}/residents/101`, { floor: 7 }, 409, elevatorText);
  await expect('PUT', `${G}/residents/101`, { elevatorRef: 0 }, 400, 'Elevator reference must be 1-8');
  await expect('PUT', `${G}/residents/101`, { elevatorRef: 1, floor: '' }, 200);
  await expect('PUT', `${G}/residents/101`, { securityLevel: 0 }, 200);
  await expect('PUT', `${G}/residents/101`, { securityLevel: 0, elevatorRef: 0 }, 200);
  const cleared = await resident('101');
  assert.deepStrictEqual([cleared.securityLevel, cleared.elevatorRef, cleared.floor], [0, 0, '']);
  await expect('POST', `${G}/residents/bulk`, { action: 'setSecurityLevel', codes: ['102'], securityLevel: 5 }, 409, levelsText);
  assert.strictEqual((await resident('102')).securityLevel, 3);
  await expect('POST', `${G}/residents/bulk`, { action: 'setSecurityLevel', codes: ['102'], securityLevel: 0 }, 200);

  // A new entry: the fields left out get what the server writes for a new record; a guarded value is refused.
  await expect('POST', `${G}/residents`, { directoryCode: '104', name: 'New, Person', phone: '5550104' }, 201);
  const added = await resident('104');
  assert.deepStrictEqual([added.cards, added.floor, added.securityLevel, added.elevatorRef], [[], '', 1, 1]);
  await expect('POST', `${G}/residents`, { directoryCode: '105', name: 'Card, Holder', cards: ['00900'] }, 409, cardsText);
  assert.strictEqual((await call('GET', `${G}/residents/105`, { cookie })).status, 404);
  await expect('POST', `${G}/residents`, { directoryCode: '106', name: 'Level, One', securityLevel: 1, elevatorRef: 1 }, 201);

  // The import: the same refusal is a row error, listed by a dry run and refusing the apply with nothing saved.
  const rows = [{ directoryCode: '102', cards: ['00901'] }, { directoryCode: '107', name: 'Import, Ok' }];
  const dry = await expect('POST', `${G}/residents/import`, { dryRun: true, rows }, 200);
  assert.deepStrictEqual([dry.body.added, dry.body.updated, dry.body.errors], [1, 0, [{ row: 1, directoryCode: '102', error: cardsText }]]);
  const applied = await expect('POST', `${G}/residents/import`, { rows }, 400);
  assert.deepStrictEqual(applied.body.errors, [{ row: 1, directoryCode: '102', error: cardsText }]);
  assert.strictEqual((await call('GET', `${G}/residents/107`, { cookie })).status, 404);

  // Settings: the outside-line digit (Series 4E has none) and a security time zone are refused when changed; a value
  // sent back as stored passes beside a real change.
  const fields = (await call('GET', `${G}/settings`, { cookie })).body.fields;
  assert.strictEqual(fields.find((field) => field.key === 'outsideLineDigit').requires, 'supportsOutsideLineDigit');
  await expect('PUT', `${G}/settings`, { outsideLineDigit: '9' }, 409, 'The outside-line digit is not supported on Series 4E gates');
  await expect('PUT', `${G}/settings`, { sec2tz1Begin: '08:00' }, 409, levelsText);
  await expect('PUT', `${G}/settings`, { outsideLineDigit: '', talkTime: '2:00' }, 200);

  // Prefs: Anti-Pass Back on and Tracker on are refused; turning Tracker off is saved and puts the strike time back.
  await expect('PUT', `${G}/prefs`, { gateConfig: { antiPassBack: 'Y' } }, 409, 'Anti-Pass Back is not supported on Series 4E gates');
  await dk.setPrefs(store, GATE_A.phoneNumber, { gateConfig: { antiPassBack: 'Y', areaCodes: '10 Area Codes' } });
  await expect('PUT', `${G}/prefs`, { gateConfig: { antiPassBack: 'Y', areaCodes: '10 Area Codes', siteName: 'Kept' } }, 200);
  await expect('PUT', `${G}/prefs`, { tracker: { enabled: true, tracker1: true } }, 409, memPlusText('Tracker expansion needs MemPLUS'));
  await expect('PUT', `${G}/settings`, { relay1Time: '0' }, 200);
  await dk.setPrefs(store, GATE_A.phoneNumber, { tracker: { enabled: true, tracker1: true, tracker2: false, prevTime1: '7' } });
  // The stored switches sent back with a prevTime: unchanged, so it passes and changes nothing.
  const historyBefore = (await dk.listHistory(store, GATE_A.phoneNumber)).length;
  await expect('PUT', `${G}/prefs`, { tracker: { enabled: true, tracker1: true, tracker2: false, prevTime1: '9' } }, 200);
  assert.deepStrictEqual((await dk.getPrefs(store, GATE_A.phoneNumber)).tracker, { enabled: true, tracker1: true, tracker2: false, prevTime1: '7' });
  assert.strictEqual((await dk.listHistory(store, GATE_A.phoneNumber)).length, historyBefore);
  const off = await expect('PUT', `${G}/prefs`, { tracker: { enabled: false } }, 200);
  assert.strictEqual(off.body.tracker.enabled, false);
  const settings = (await call('GET', `${G}/settings`, { cookie })).body.fields;
  assert.strictEqual(settings.find((field) => field.key === 'relay1Time').value, '7');

  // None of the saved changes blocks a send: clears, values sent back, and the record bytes of new entries.
  const preview = await expect('GET', `${G}/send`, undefined, 200);
  assert.deepStrictEqual(preview.body.profileBlockers, []);
  assert.ok(preview.body.changes.some((change) => change.key === '104' && change.change === 'added'));
}));

test('server: unsent changes that need what the board profile removes block every send until undone', withServer(async ({ store, call }) => {
  await dk.createUser(store, { username: 'alice', ['pass' + 'word']: PW, email: 'alice@example.com', createdBy: 'test', mustChangePassword: false });
  await dk.registerGate(store, GATE_A, 'alice');
  await pullInto(store);
  await dk.ensureCache(store, GATE_A.phoneNumber);
  const cookie = await signIn(call, 'alice', PW);
  const G = `/api/gates/${GATE_A.phoneNumber}`;
  const profile = (boardModel) => dk.setGateBoardProfile(store, GATE_A.phoneNumber, { boardModel, boardRevision: null, memPlus: null });

  // Data already on the board is no blocker: 101's card, level and floor are in the base.
  assert.strictEqual((await call('PUT', `${G}/settings`, { cookie, body: { talkTime: '2:00' } })).status, 200);
  await profile('1834');
  const clean = await call('GET', `${G}/send`, { cookie });
  assert.deepStrictEqual([clean.status, clean.body.profileBlockers], [200, []]);

  // Changes made while the gate had no profile, then 210 new entries, more than the 200 rows the diff view lists.
  await profile(null);
  assert.strictEqual((await call('PUT', `${G}/residents/101`, { cookie, body: { cards: ['00504', '00777'] } })).status, 200);
  assert.strictEqual((await call('PUT', `${G}/settings`, { cookie, body: { apbCounterReset: '5' } })).status, 200);
  let bufs = await working(store);
  for (let i = 0; i < 210; i++) bufs = dk.addEntry(bufs, { directoryCode: String(300 + i), name: `Many ${i}` });
  await saveWorking(store, bufs);
  await profile('1834');

  const preview = await call('GET', `${G}/send`, { cookie });
  assert.strictEqual(preview.status, 200);
  assert.strictEqual(preview.body.changes.length, 201, 'the diff view is cut');
  assert.ok(!preview.body.changes.some((change) => change.key === 'apbCounterReset'), 'and its settings come last');
  assert.deepStrictEqual(preview.body.profileBlockers.map((change) => [change.key, change.fields.map((field) => field.field)]),
    [['101', ['Cards']], ['apbCounterReset', ['Reset Facility Counter to']]]);
  assert.strictEqual(preview.body.profileBlockers[1].label, 'Gate setting: Anti-Pass Back');

  const text = 'These unsent changes need what this gate\'s board does not have: Resident 101 (Smith, J); Gate setting: Anti-Pass Back. '
    + 'The 1834 does not have cards. If the model is wrong, change it in Gate login. Undo them before sending.';
  assert.strictEqual((await call('POST', '/api/me/step-up', { cookie, body: { ['pass' + 'word']: PW } })).status, 200);
  const send = await call('POST', `${G}/send`, { cookie, body: { confirm: true } });
  assert.deepStrictEqual([send.status, send.body.error], [409, text]);
  assert.notStrictEqual((await call('GET', `${G}/job`, { cookie })).body.what, 'send');

  // A scheduled send is skipped with a note.
  const sch = await dk.saveSchedule(store, GATE_A.phoneNumber, 'alice', { days: [0, 1, 2, 3, 4, 5, 6], time: '23:59', actions: ['send'], enabled: true });
  assert.strictEqual((await call('POST', `${G}/schedules/${sch.id}/run`, { cookie, body: {} })).status, 202);
  let finished = null;
  for (const deadline = Date.now() + 10_000; Date.now() < deadline && !finished;) {
    const run = await dk.getSchedule(store, GATE_A.phoneNumber, sch.id);
    if (run?.lastRun) finished = run;
    else await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.ok(finished, 'the scheduled run did not finish');
  assert.deepStrictEqual([finished.lastResult, finished.lastError],
    ['done', 'Send skipped: 2 unsent change(s) need what this gate\'s board does not have']);

  // The resident portal's auto-send is skipped too.
  assert.strictEqual((await call('PUT', `${G}/prefs`, { cookie, body: { residentPortal: { enabled: true, autoSendVisibility: true } } })).status, 200);
  const bound = await call('PUT', `${G}/residents/101`, { cookie, body: { email: 'blocked@unit.test', portalEnabled: true } });
  assert.strictEqual(bound.status, 200, JSON.stringify(bound.body));
  await dk.acceptInvite(store, bound.body.portal.inviteUsername, PW);
  const resCookie = await signIn(call, 'blocked@unit.test', PW);
  const hidden = await call('POST', `/api/portal/gates/${GATE_A.phoneNumber}/visibility`, { cookie: resCookie, body: { hidden: true } });
  assert.deepStrictEqual([hidden.status, hidden.body.syncedToGate], [200, false]);
  assert.notStrictEqual((await call('GET', `${G}/job`, { cookie })).body.what, 'send');

  // Correcting the profile clears the blockers, and the same portal change is auto-sent.
  await profile(null);
  assert.deepStrictEqual((await call('GET', `${G}/send`, { cookie })).body.profileBlockers, []);
  const shown = await call('POST', `/api/portal/gates/${GATE_A.phoneNumber}/visibility`, { cookie: resCookie, body: { hidden: false } });
  assert.deepStrictEqual([shown.status, shown.body.syncedToGate], [200, 'sending']);
  for (const deadline = Date.now() + 5000; Date.now() < deadline;) {
    if ((await call('GET', `${G}/job`, { cookie })).body.state !== 'running') break;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
}));

test('server: a scheduled send is skipped while a revert has brought back Anti-Pass Back on a board without it', withServer(async ({ store, call, dks }) => {
  const phone = GATE_A.phoneNumber;
  const { cookie, login } = await gateLoginAs(store, call, phone);
  await pullInto(store);
  await dk.ensureCache(store, phone);
  const G = `/api/gates/${phone}`;
  await dk.setPrefs(store, phone, { gateConfig: { areaCodes: '255 Area Codes', antiPassBack: 'Y' } });
  assert.strictEqual((await call('PUT', `${G}/prefs`, { cookie, body: { gateConfig: { areaCodes: '255 Area Codes', antiPassBack: 'N' } } })).status, 200);
  assert.strictEqual((await login({ boardModel: '1834' })).status, 200);
  const event = (await dk.listHistory(store, phone)).find((e) => e.summary === 'Changed Gate configuration');
  assert.strictEqual((await call('POST', `${G}/history/${event.id}/revert`, { cookie, body: {} })).status, 200);
  assert.strictEqual((await call('PUT', `${G}/settings`, { cookie, body: { talkTime: '2:00' } })).status, 200);
  const pulled = syntheticGate();
  const board = { 'names.bin': pulled.names, 'phone.bin': pulled.phone, 'cards.bin': pulled.cards };
  dks.setResidentFiles(board);

  const sch = await dk.saveSchedule(store, phone, 'alice', { days: [0, 1, 2, 3, 4, 5, 6], time: '23:59', actions: ['send'], enabled: true });
  assert.strictEqual((await call('POST', `${G}/schedules/${sch.id}/run`, { cookie, body: {} })).status, 202);
  let finished = null;
  for (const deadline = Date.now() + 10_000; Date.now() < deadline && !finished;) {
    const run = await dk.getSchedule(store, phone, sch.id);
    if (run?.lastRun) finished = run;
    else await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.ok(finished, 'the scheduled run did not finish');
  assert.deepStrictEqual([finished.lastResult, finished.lastError],
    ['done', 'Send skipped: 1 unsent change(s) need what this gate\'s board does not have']);
  assert.notStrictEqual((await call('GET', `${G}/job`, { cookie })).body.what, 'send');
  assert.strictEqual(board['names.bin'], pulled.names, 'nothing reached the board');
}));

test('server: a deletion saved with the older record byte is no send blocker on a board without security levels', withServer(async ({ store, call, dks }) => {
  await dk.createUser(store, { username: 'alice', ['pass' + 'word']: PW, email: 'alice@example.com', createdBy: 'test', mustChangePassword: false });
  await dk.registerGate(store, GATE_A, 'alice');
  // A board without MemPLUS (names.bin 0xFB = 0x00), where a blank phone record's byte 8 is 0xFF; 101 is at level 0.
  const files = syntheticGate();
  files.names[0xfb] = 0x00;
  files.phone[8] = 0xff;
  await pullInto(store, files);
  await dk.ensureCache(store, GATE_A.phoneNumber);
  const cookie = await signIn(call, 'alice', PW);
  const G = `/api/gates/${GATE_A.phoneNumber}`;
  await dk.setGateBoardProfile(store, GATE_A.phoneNumber, { boardModel: '1834', boardRevision: null, memPlus: null });

  // 101 deleted as older versions saved it: byte 8 = 0x01 on every image.
  const deleted = dk.deleteResident(await working(store), '101');
  deleted.phone[8] = 0x01;
  await saveWorking(store, deleted);
  dks.setResidentFiles({ 'names.bin': deleted.names, 'phone.bin': deleted.phone, 'cards.bin': deleted.cards });

  const preview = await call('GET', `${G}/send`, { cookie });
  assert.strictEqual(preview.status, 200);
  const change = preview.body.changes.find((listed) => listed.key === '101');
  assert.deepStrictEqual(change.fields.find((field) => field.field === 'Security'), { field: 'Security', from: '0', to: '1' });
  assert.deepStrictEqual(preview.body.profileBlockers, []);

  assert.strictEqual((await call('POST', '/api/me/step-up', { cookie, body: { ['pass' + 'word']: PW } })).status, 200);
  const send = await call('POST', `${G}/send`, { cookie, body: { confirm: true } });
  assert.strictEqual(send.status, 202, JSON.stringify(send.body));
  let job = null;
  for (const deadline = Date.now() + 5000; Date.now() < deadline;) {
    job = (await call('GET', `${G}/job`, { cookie })).body;
    if (job.state !== 'running') break;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  assert.deepStrictEqual([job.what, job.state], ['send', 'done'], JSON.stringify(job));
}));

// The gate's send job, once it has ended.
async function endedJob(call, cookie, G) {
  let job = null;
  for (const deadline = Date.now() + 5000; Date.now() < deadline;) {
    job = (await call('GET', `${G}/job`, { cookie })).body;
    if (job.state !== 'running') break;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  return job;
}

test('server: Anti-Pass Back brought back by a History revert on a board without it blocks every send until turned off', withServer(async ({ store, call, dks }) => {
  const phone = GATE_A.phoneNumber;
  const { cookie, login } = await gateLoginAs(store, call, phone);
  await pullInto(store);
  await dk.ensureCache(store, phone);
  const G = `/api/gates/${phone}`;
  const prefs = (gateConfig) => call('PUT', `${G}/prefs`, { cookie, body: { gateConfig } });
  await dk.setPrefs(store, phone, { gateConfig: { areaCodes: '255 Area Codes', antiPassBack: 'Y' } });
  assert.strictEqual((await prefs({ areaCodes: '255 Area Codes', antiPassBack: 'N' })).status, 200);
  assert.strictEqual((await login({ boardModel: '1834' })).status, 200);
  const event = (await dk.listHistory(store, phone)).find((e) => e.summary === 'Changed Gate configuration');
  const reverted = await call('POST', `${G}/history/${event.id}/revert`, { cookie, body: {} });
  assert.strictEqual(reverted.status, 200, JSON.stringify(reverted.body));
  assert.strictEqual((await dk.getPrefs(store, phone)).gateConfig.antiPassBack, 'Y');

  assert.strictEqual((await call('PUT', `${G}/settings`, { cookie, body: { talkTime: '2:00' } })).status, 200);
  const preview = await call('GET', `${G}/send`, { cookie });
  assert.strictEqual(preview.status, 200);
  assert.deepStrictEqual(preview.body.profileBlockers, [{
    key: 'antiPassBack', label: 'Gate configuration', change: 'changed', fields: [{ field: 'Anti-Pass Back', from: '', to: 'Y' }],
  }]);
  const send = await call('POST', `${G}/send`, { cookie, body: { confirm: true } });
  assert.deepStrictEqual([send.status, send.body.error], [409, 'These unsent changes need what this gate\'s board does not have: '
    + 'Gate configuration. The 1834 does not have Anti-Pass Back. If the model is wrong, change it in Gate login. Undo them before sending.']);
  const forced = await call('POST', `${G}/send`, { cookie, body: { confirm: true, forceOverwrite: true } });
  assert.strictEqual(forced.status, 409);
  assert.notStrictEqual((await call('GET', `${G}/job`, { cookie })).body.what, 'send');

  assert.strictEqual((await prefs({ areaCodes: '255 Area Codes', antiPassBack: 'N' })).status, 200);
  assert.deepStrictEqual((await call('GET', `${G}/send`, { cookie })).body.profileBlockers, []);
  const bufs = await working(store);
  dks.setResidentFiles({ 'names.bin': bufs.names, 'phone.bin': bufs.phone, 'cards.bin': bufs.cards });
  const accepted = await call('POST', `${G}/send`, { cookie, body: { confirm: true } });
  assert.strictEqual(accepted.status, 202, JSON.stringify(accepted.body));
  const job = await endedJob(call, cookie, G);
  assert.deepStrictEqual([job.what, job.state], ['send', 'done'], JSON.stringify(job));
}));

test('server: Tracker brought back by a History revert on a board without it blocks every send until turned off', withServer(async ({ store, call }) => {
  const { cookie, G, put, events } = await trackerGate(store, call);
  assert.strictEqual((await put({ enabled: true, tracker1: true, tracker2: false })).status, 200);
  assert.strictEqual((await put({ enabled: false })).status, 200);
  await dk.setGateBoardProfile(store, GATE_A.phoneNumber, { boardModel: '1834', boardRevision: null, memPlus: null });
  const off = (await events()).find((e) => e.summary === 'Changed Tracker');
  const reverted = await call('POST', `${G}/history/${off.id}/revert`, { cookie, body: {} });
  assert.strictEqual(reverted.status, 200, JSON.stringify(reverted.body));

  const preview = await call('GET', `${G}/send`, { cookie });
  assert.strictEqual(preview.status, 200);
  assert.deepStrictEqual(preview.body.profileBlockers, [{
    key: 'tracker', label: 'Tracker', change: 'changed', fields: [{ field: 'Tracker', from: '', to: 'On' }],
  }]);
  assert.strictEqual((await call('POST', '/api/me/step-up', { cookie, body: { ['pass' + 'word']: PW } })).status, 200);
  const send = await call('POST', `${G}/send`, { cookie, body: { confirm: true } });
  assert.deepStrictEqual([send.status, send.body.error], [409, 'These unsent changes need what this gate\'s board does not have: '
    + 'Tracker. The 1834 does not have Tracker expansion. If the model is wrong, change it in Gate login. Undo them before sending.']);

  assert.strictEqual((await put({ enabled: false })).status, 200);
  assert.deepStrictEqual((await call('GET', `${G}/send`, { cookie })).body.profileBlockers, []);
}));

test('server: without a board profile, Anti-Pass Back, Tracker and a pending 10-to-255 conversion are no send blockers', withServer(async ({ store, call, dks }) => {
  const phone = GATE_A.phoneNumber;
  const { cookie } = await gateLoginAs(store, call, phone);
  await pullInto(store, dk.convertAreaCodeMode(syntheticGate(), 10));
  await dk.ensureCache(store, phone);
  const G = `/api/gates/${phone}`;
  await dk.setPrefs(store, phone, { gateConfig: { areaCodes: '10 Area Codes', antiPassBack: 'Y' }, tracker: { enabled: true, tracker1: true, tracker2: false } });
  const converted = await call('PUT', `${G}/prefs`, { cookie, body: { gateConfig: { areaCodes: '255 Area Codes', antiPassBack: 'Y' } } });
  assert.strictEqual(converted.status, 200, JSON.stringify(converted.body));
  const bufs = await working(store);
  assert.strictEqual(bufs.areaCodeMode, 255);

  const preview = await call('GET', `${G}/send`, { cookie });
  assert.deepStrictEqual([preview.status, preview.body.profileBlockers], [200, []]);
  dks.setResidentFiles({ 'names.bin': bufs.names, 'phone.bin': bufs.phone, 'cards.bin': bufs.cards });
  const send = await call('POST', `${G}/send`, { cookie, body: { confirm: true } });
  assert.strictEqual(send.status, 202, JSON.stringify(send.body));
  const job = await endedJob(call, cookie, G);
  assert.deepStrictEqual([job.what, job.state], ['send', 'done'], JSON.stringify(job));
}));

test('server: on Series 4E a stored Anti-Pass Back Y is no send blocker, since the family never had it', withServer(async ({ store, call }) => {
  await dk.createUser(store, { username: 'alice', ['pass' + 'word']: PW, createdBy: 'test', mustChangePassword: false });
  await dk.registerGate(store, { ...GATE_A, systemFamily: 'series4e', connType: 'im_server_modem' }, 'alice');
  await pullInto(store);
  await dk.ensureCache(store, GATE_A.phoneNumber);
  await dk.setGateBoardProfile(store, GATE_A.phoneNumber, { boardModel: null, boardRevision: null, memPlus: 'N' });
  await dk.setPrefs(store, GATE_A.phoneNumber, { gateConfig: { antiPassBack: 'Y', areaCodes: '10 Area Codes' } });
  const cookie = await signIn(call, 'alice', PW);
  const G = `/api/gates/${GATE_A.phoneNumber}`;
  assert.strictEqual((await call('PUT', `${G}/settings`, { cookie, body: { talkTime: '2:00' } })).status, 200);
  const preview = await call('GET', `${G}/send`, { cookie });
  assert.deepStrictEqual([preview.status, preview.body.profileBlockers], [200, []]);
  assert.strictEqual((await call('POST', '/api/me/step-up', { cookie, body: { ['pass' + 'word']: PW } })).status, 200);
  const send = await call('POST', `${G}/send`, { cookie, body: { confirm: true } });
  assert.strictEqual(send.status, 202, JSON.stringify(send.body));
  // The fake DKS Cloud here has no Series 4E session, so the job itself fails; it is awaited so nothing runs on.
  await endedJob(call, cookie, G);
}));

test('server: a send blocked by Anti-Pass Back and Tracker names both, and gives the reason of each', withServer(async ({ store, call }) => {
  const phone = GATE_A.phoneNumber;
  const { cookie } = await gateLoginAs(store, call, phone);
  await pullInto(store);
  await dk.ensureCache(store, phone);
  const G = `/api/gates/${phone}`;
  await dk.setPrefs(store, phone, { gateConfig: { areaCodes: '255 Area Codes', antiPassBack: 'Y' }, tracker: { enabled: true, tracker1: true, tracker2: false } });
  assert.strictEqual((await call('PUT', `${G}/settings`, { cookie, body: { talkTime: '2:00' } })).status, 200);
  await dk.setGateBoardProfile(store, phone, { boardModel: '1834', boardRevision: null, memPlus: null });
  const send = await call('POST', `${G}/send`, { cookie, body: { confirm: true } });
  assert.deepStrictEqual([send.status, send.body.error], [409, 'These unsent changes need what this gate\'s board does not have: '
    + 'Gate configuration; Tracker. The 1834 does not have Anti-Pass Back. If the model is wrong, change it in Gate login. '
    + 'The 1834 does not have Tracker expansion. Undo them before sending.']);
}));

test('server: a send blocked by a resident change and by Anti-Pass Back lists the configuration first, and gives both reasons', withServer(async ({ store, call }) => {
  const phone = GATE_A.phoneNumber;
  const { cookie } = await gateLoginAs(store, call, phone);
  await pullInto(store);
  await dk.ensureCache(store, phone);
  const G = `/api/gates/${phone}`;
  await dk.setPrefs(store, phone, { gateConfig: { areaCodes: '255 Area Codes', antiPassBack: 'Y' } });
  assert.strictEqual((await call('PUT', `${G}/residents/101`, { cookie, body: { cards: ['00504', '00777'] } })).status, 200);
  await dk.setGateBoardProfile(store, phone, { boardModel: '1834', boardRevision: null, memPlus: null });
  const send = await call('POST', `${G}/send`, { cookie, body: { confirm: true } });
  assert.deepStrictEqual([send.status, send.body.error], [409, 'These unsent changes need what this gate\'s board does not have: '
    + 'Gate configuration; Resident 101 (Smith, J). The 1834 does not have cards. If the model is wrong, change it in Gate login. '
    + 'The 1834 does not have Anti-Pass Back. Undo them before sending.']);
}));

// Holds the first store query after the `loads`-th load of the gate's copies (a load ends by reading gate_settings)
// until release() is called; atQuery resolves once that query is waiting.
function holdAfterLoads(store, loads) {
  const query = store.db.query;
  let release;
  let reached;
  const gate = new Promise((resolve) => { release = resolve; });
  const atQuery = new Promise((resolve) => { reached = resolve; });
  let seen = 0;
  let held = false;
  store.db.query = async (sql, params) => {
    if (!held && seen === loads) {
      held = true;
      reached();
      await gate;
    } else if (/^SELECT key, value FROM gate_settings WHERE phone = \$1$/.test(sql)) seen += 1;
    return query.call(store.db, sql, params);
  };
  return { atQuery, release, restore: () => { store.db.query = query; } };
}

test('server: an undo saved while a blocked send is being prepared does not let the change it undid reach the board', { timeout: 60000 }, withServer(async ({ store, call, dks }) => {
  const phone = GATE_A.phoneNumber;
  const { cookie } = await gateLoginAs(store, call, phone);
  await pullInto(store);
  await dk.ensureCache(store, phone);
  const G = `/api/gates/${phone}`;
  assert.strictEqual((await call('PUT', `${G}/residents/101`, { cookie, body: { cards: ['00504', '00777'] } })).status, 200);
  await dk.setGateBoardProfile(store, phone, { boardModel: '1834', boardRevision: null, memPlus: null });
  const pulled = syntheticGate();
  const board = { 'names.bin': pulled.names, 'phone.bin': pulled.phone, 'cards.bin': pulled.cards };
  dks.setResidentFiles(board);
  assert.strictEqual((await call('POST', `${G}/send`, { cookie, body: { confirm: true } })).status, 409);

  // The send waits at the first query after it loaded the files to send (its only load before the job).
  const held = holdAfterLoads(store, 1);
  let send;
  try {
    const sending = call('POST', `${G}/send`, { cookie, body: { confirm: true } });
    await held.atQuery;
    const undone = await call('PUT', `${G}/residents/101`, { cookie, body: { cards: ['00504'], name: 'Smith, Jo' } });
    assert.strictEqual(undone.status, 200, JSON.stringify(undone.body));
    held.release();
    send = await sending;
  } finally {
    held.release();
    held.restore();
  }
  if (send.status === 202) await endedJob(call, cookie, G);
  const onBoard = dk.residentRows({ names: board['names.bin'], phone: board['phone.bin'], cards: board['cards.bin'], areaCodeMode: 255 });
  assert.deepStrictEqual(onBoard.rows.find((row) => row.directoryCode === '101').cards, ['00504'], 'the card did not reach the board');
  // The send refused the copy it had loaded, which held the card.
  assert.strictEqual(send.status, 409, JSON.stringify(send.body));
}));

// A DKS Cloud send of card 00777 added to 101 (and of the given edits); during() runs once the board has taken the upload,
// before it answers, so what it saves lands while the send runs.
async function sendWhileUploading(store, call, dks, during, { sentEdits = [] } = {}) {
  const phone = GATE_A.phoneNumber;
  const { cookie } = await gateLoginAs(store, call, phone);
  await pullInto(store);
  await dk.ensureCache(store, phone);
  const G = `/api/gates/${phone}`;
  for (const { code = '101', ...body } of [{ cards: ['00504', '00777'] }, ...sentEdits]) {
    assert.strictEqual((await call('PUT', `${G}/residents/${code}`, { cookie, body })).status, 200);
  }
  const pulled = syntheticGate();
  const board = { 'names.bin': pulled.names, 'phone.bin': pulled.phone, 'cards.bin': pulled.cards };
  dks.setResidentFiles(board);
  let ran = false;
  dks.onUpload(async () => { if (!ran) { ran = true; await during({ cookie, G, phone, board }); } });
  try {
    assert.strictEqual((await call('POST', `${G}/send`, { cookie, body: { confirm: true } })).status, 202);
    const job = await endedJob(call, cookie, G);
    assert.ok(ran, 'the edit ran during the upload');
    return { cookie, G, phone, board, job };
  } finally { dks.onUpload(null); }
}
const boardBuffers = (board, areaCodeMode = 255) => ({ names: board['names.bin'], phone: board['phone.bin'], cards: board['cards.bin'], areaCodeMode });
const residentOn = (bufs, code) => dk.residentRows(bufs).rows.find((r) => r.directoryCode === code);
const pullLine = (job) => job.log.map((line) => line.replace(/^\S+ [AP]M {2}/, '')).find((line) => line.startsWith('Working copy updated from this pull'));

// Asserts the state after a send of card 00777 whose removal was saved during the upload, then sends again.
async function assertUndoKeptAndSent(store, call, { cookie, G, phone, board, job }) {
  assert.deepStrictEqual([job.state, job.error ?? null], ['done', null], JSON.stringify(job.log));
  assert.deepStrictEqual(residentOn(boardBuffers(board), '101').cards, ['00504', '00777'], 'the board took the send');
  assert.deepStrictEqual(residentOn(await working(store), '101').cards, ['00504']);
  assert.deepStrictEqual(residentOn(await baseBoard(store), '101').cards, ['00504', '00777'], 'the base is what the board holds');
  assert.strictEqual((await dk.cacheStatus(store, phone)).edited, true);
  assert.deepStrictEqual((await call('GET', `${G}/send`, { cookie })).body.changes.map((row) => row.label), ['Resident 101 (Smith, J)']);
  assert.strictEqual(pullLine(job), 'Working copy updated from this pull: 0 changes from the gate taken, 1 unsent change kept on top', JSON.stringify(job.log));
  assert.strictEqual((await call('POST', `${G}/send`, { cookie, body: { confirm: true } })).status, 202);
  assert.strictEqual((await endedJob(call, cookie, G)).state, 'done');
  assert.deepStrictEqual(residentOn(boardBuffers(board), '101').cards, ['00504'], 'the next send removed the card from the board');
  assert.strictEqual((await dk.cacheStatus(store, phone)).edited, false);
}

test('server: a card removed again while its send uploads stays an unsent removal, and the next send removes it from the board', { timeout: 60000 }, withServer(async ({ store, call, dks }) => {
  const sent = await sendWhileUploading(store, call, dks, async ({ cookie, G }) =>
    assert.strictEqual((await call('PUT', `${G}/residents/101`, { cookie, body: { cards: ['00504'] } })).status, 200));
  await assertUndoKeptAndSent(store, call, sent);
}));

test('server: a History revert of the sent edit while its send uploads stays an unsent change, and the next send removes the card', { timeout: 60000 }, withServer(async ({ store, call, dks }) => {
  const sent = await sendWhileUploading(store, call, dks, async ({ cookie, G, phone }) => {
    const event = (await dk.listHistory(store, phone)).find((e) => e.action === 'change' && /101/.test(e.summary));
    assert.strictEqual((await call('POST', `${G}/history/${event.id}/revert`, { cookie, body: {} })).status, 200);
  });
  await assertUndoKeptAndSent(store, call, sent);
}));

test('server: Area codes saved while a send uploads stay a pending conversion with the other edits, and the next send converts the board', { timeout: 60000 }, withServer(async ({ store, call, dks }) => {
  const { cookie, G, phone, board, job } = await sendWhileUploading(store, call, dks, async ({ cookie, G }) => {
    const saved = await call('PUT', `${G}/prefs`, { cookie, body: { gateConfig: { areaCodes: '10 Area Codes' } } });
    assert.strictEqual(saved.status, 200, JSON.stringify(saved.body));
    assert.strictEqual((await call('PUT', `${G}/residents/102`, { cookie, body: { entryCode: '4321' } })).status, 200);
  });
  assert.deepStrictEqual([job.state, job.log.filter((line) => /dropped/.test(line))], ['done', []], JSON.stringify(job.log));
  assert.strictEqual((await dk.getPrefs(store, phone)).gateConfig.areaCodes, '10 Area Codes');
  assert.deepStrictEqual([await baseModes(store), await workingMode(store)], [[255], 10]);
  const w = await working(store);
  assert.deepStrictEqual([residentOn(w, '101').cards, residentOn(w, '102').entryCode], [['00504', '00777'], '4321']);
  assert.deepStrictEqual(residentOn(await baseBoard(store), '101').cards, ['00504', '00777']);
  // The conversion itself is no row of the list (as for any pending conversion), so only 102 is listed.
  assert.deepStrictEqual((await call('GET', `${G}/send`, { cookie })).body.changes.map((row) => row.label), ['Vendor 102 (ACME Deliveries)']);
  assert.strictEqual(pullLine(job), 'Working copy updated from this pull: 0 changes from the gate taken, 2 unsent changes kept on top');
  assert.strictEqual((await call('POST', `${G}/send`, { cookie, body: { confirm: true } })).status, 202);
  assert.strictEqual((await endedJob(call, cookie, G)).state, 'done');
  assert.deepStrictEqual([await baseModes(store), await workingMode(store), (await dk.cacheStatus(store, phone)).edited], [[10], 10, false]);
  assert.strictEqual(residentOn(boardBuffers(board, 10), '102').entryCode, '4321');
}));

test('server: directory code digits changed while a send uploads stay a pending conversion, and the next send converts the board', { timeout: 60000 }, withServer(async ({ store, call, dks }) => {
  const { cookie, G, phone, board, job } = await sendWhileUploading(store, call, dks, async ({ cookie, G }) =>
    assert.strictEqual((await call('PUT', `${G}/dir-digits`, { cookie, body: { digits: 4 } })).status, 200));
  assert.deepStrictEqual([job.state, job.log.filter((line) => /dropped/.test(line))], ['done', []], JSON.stringify(job.log));
  // Every resident and card under a new directory code counts as a change, besides the conversion.
  assert.strictEqual(pullLine(job), 'Working copy updated from this pull: 0 changes from the gate taken, 9 unsent changes kept on top');
  const w = await working(store);
  assert.deepStrictEqual([dk.namesDirDigits(w.names), residentOn(w, '0101')?.cards], [4, ['00504', '00777']]);
  assert.strictEqual(dk.namesDirDigits((await baseBoard(store)).names), 3);
  assert.strictEqual((await dk.cacheStatus(store, phone)).edited, true);
  assert.strictEqual((await call('POST', `${G}/send`, { cookie, body: { confirm: true } })).status, 202);
  assert.strictEqual((await endedJob(call, cookie, G)).state, 'done');
  assert.deepStrictEqual([dk.namesDirDigits(board['names.bin']), residentOn(boardBuffers(board), '0101')?.cards], [4, ['00504', '00777']]);
  assert.strictEqual((await dk.cacheStatus(store, phone)).edited, false);
}));

const DROP_REASON = 'the directory code digits or the area-code mode changed, at the gate or in the working copy';
const jobLines = (job) => job.log.map((line) => line.replace(/^\S+ [AP]M {2}/, ''));
const dropEvents = async (store, phone) => (await dk.listHistory(store, phone)).filter((e) => e.summary.startsWith('Check after the send failed.'));

test('server: when the board took only part of a send, a sent item put back meanwhile stays unsent with what the board did not take', { timeout: 60000 }, withServer(async ({ store, call, dks }) => {
  const { cookie, G, phone, board, job } = await sendWhileUploading(store, call, dks, async ({ cookie, G, board: onBoard }) => {
    // The board does not take 102's new entry code.
    const kept = dk.applyResidentEdit(boardBuffers(onBoard), { directoryCode: '102', entryCode: '5678' });
    Object.assign(onBoard, { 'names.bin': kept.names, 'phone.bin': kept.phone });
    assert.strictEqual((await call('PUT', `${G}/residents/101`, { cookie, body: { cards: ['00504'] } })).status, 200);
  }, { sentEdits: [{ code: '102', entryCode: '4321' }] });
  assert.strictEqual(job.state, 'failed');
  assert.strictEqual(job.error, 'Check pull differs from what was sent: {"phone.bin":[0]}. What the gate doesn\'t hold is still unsent.');
  assert.deepStrictEqual(await dropEvents(store, phone), []);
  assert.deepStrictEqual([residentOn(boardBuffers(board), '101').cards, residentOn(boardBuffers(board), '102').entryCode], [['00504', '00777'], '5678']);
  const w = await working(store);
  assert.deepStrictEqual([residentOn(w, '101').cards, residentOn(w, '102').entryCode], [['00504'], '4321']);
  assert.deepStrictEqual((await call('GET', `${G}/send`, { cookie })).body.changes.map((row) => row.label),
    ['Resident 101 (Smith, J)', 'Vendor 102 (ACME Deliveries)']);
  assert.strictEqual(pullLine(job), 'Working copy updated from this pull: 0 changes from the gate taken, 2 unsent changes kept on top');
  assert.strictEqual((await dk.cacheStatus(store, phone)).edited, true);
}));

test('server: a change saved during a send that puts an item back to what the board took instead is no unsent change', { timeout: 60000 }, withServer(async ({ store, call, dks }) => {
  const { cookie, G, phone, job } = await sendWhileUploading(store, call, dks, async ({ cookie, G, board: onBoard }) => {
    // The board does not take 102's new entry code, and 102 is put back to the code it keeps meanwhile.
    const kept = dk.applyResidentEdit(boardBuffers(onBoard), { directoryCode: '102', entryCode: '5678' });
    Object.assign(onBoard, { 'names.bin': kept.names, 'phone.bin': kept.phone });
    assert.strictEqual((await call('PUT', `${G}/residents/102`, { cookie, body: { entryCode: '5678' } })).status, 200);
  }, { sentEdits: [{ code: '102', entryCode: '4321' }] });
  assert.strictEqual(job.state, 'failed');
  assert.strictEqual(residentOn(await working(store), '102').entryCode, '5678');
  assert.strictEqual(pullLine(job), 'Working copy updated from this pull: 0 changes from the gate taken, 0 unsent changes kept on top', JSON.stringify(job.log));
  assert.strictEqual((await dk.cacheStatus(store, phone)).edited, false);
  assert.strictEqual((await call('GET', `${G}/send`, { cookie })).body.error, 'The working copy has no changes to send.');
}));

// A DKS Cloud send of card 00777 added to 101 with Area codes 10 saved after it (a pending conversion, from 255). Once the
// board has taken the upload it puts back its old copy of each file in keep, and during() runs (given the board's files).
async function sendConversionPartly(store, call, dks, { keep, during = async () => {}, files = syntheticGate(), edits = [] }) {
  const phone = GATE_A.phoneNumber;
  const { cookie } = await gateLoginAs(store, call, phone);
  Buffer.from([1, 2, 3, 4]).copy(files.names, 0); // the master code saved with the login
  await pullInto(store, files);
  await dk.ensureCache(store, phone);
  const G = `/api/gates/${phone}`;
  for (const { code = '101', ...body } of [{ cards: ['00504', '00777'] }, ...edits]) {
    assert.strictEqual((await call('PUT', `${G}/residents/${code}`, { cookie, body })).status, 200);
  }
  const saved = await call('PUT', `${G}/prefs`, { cookie, body: { gateConfig: { areaCodes: '10 Area Codes' } } });
  assert.strictEqual(saved.status, 200, JSON.stringify(saved.body));
  assert.deepStrictEqual([await baseModes(store), await workingMode(store)], [[255], 10]);
  const board = { 'names.bin': Buffer.from(files.names), 'phone.bin': Buffer.from(files.phone), 'cards.bin': Buffer.from(files.cards) };
  const old = Object.fromEntries(keep.map((name) => [name, Buffer.from(board[name])]));
  dks.setResidentFiles(board);
  let ran = false;
  dks.onUpload(async () => { if (!ran) { ran = true; Object.assign(board, old); await during({ cookie, G, board }); } });
  try {
    assert.strictEqual((await call('POST', `${G}/send`, { cookie, body: { confirm: true } })).status, 202);
    const job = await endedJob(call, cookie, G);
    assert.ok(ran, 'the board took the upload');
    return { cookie, G, phone, board, job };
  } finally { dks.onUpload(null); }
}

test('server: a send carrying an Area codes conversion whose check finds the board kept its old layout says the unsent changes were dropped, records it in History, and makes the conversion pending again', { timeout: 60000 }, withServer(async ({ store, call, dks }) => {
  const { cookie, G, phone, board, job } = await sendConversionPartly(store, call, dks, {
    keep: ['names.bin', 'phone.bin'],
    during: async ({ cookie, G }) => assert.strictEqual((await call('PUT', `${G}/residents/102`, { cookie, body: { entryCode: '4321' } })).status, 200),
  });
  assert.strictEqual(job.state, 'failed', JSON.stringify(job.log));
  // Only 102's entry code saved during the send is lost: the board holds card 00777, and 103 only moved in the directory.
  assert.ok(jobLines(job).includes(`Your 1 unsent change was dropped and the working copy now matches the gate: ${DROP_REASON}`), JSON.stringify(job.log));
  const outcome = `Your 1 unsent change was dropped: ${DROP_REASON}. The working copy now matches the gate except for the Area codes setting (10 Area Codes), which was converted again and is unsent.`;
  assert.strictEqual(job.error, `Check pull differs from what was sent: {"names.bin":[1,31],"phone.bin":[0]}. ${outcome}`);
  assert.doesNotMatch(job.error, /still unsent/);
  assert.ok(jobLines(job).includes('Working copy converted to the Area codes setting (10 Area Codes) again; the conversion is unsent'), JSON.stringify(job.log));
  const drops = await dropEvents(store, phone);
  assert.deepStrictEqual(drops.map((e) => [e.user, e.action, e.summary, e.revertible]), [['alice', 'send', `Check after the send failed. ${outcome}`, false]]);
  // The job writes its own History entry after its state changes (and after queueing the alert), so wait for it.
  let sendEvent;
  for (const deadline = Date.now() + 5000; !sendEvent && Date.now() < deadline;) {
    sendEvent = (await dk.listHistory(store, phone)).find((e) => e.summary === 'Sent working copy to gate');
    if (!sendEvent) await new Promise((resolve) => setTimeout(resolve, 40));
  }
  assert.deepStrictEqual([sendEvent?.result, sendEvent?.error], ['failed', job.error]);
  // The working copy is the board's, in 10 mode again: what the board did not take and the edit saved meanwhile are gone.
  assert.strictEqual((await dk.getPrefs(store, phone)).gateConfig.areaCodes, '10 Area Codes');
  assert.deepStrictEqual([await baseModes(store), await workingMode(store), (await dk.cacheStatus(store, phone)).edited], [[255], 10, true]);
  const w = await working(store);
  assert.deepStrictEqual([residentOn(w, '101').cards, residentOn(w, '102').entryCode], [['00504', '00777'], '5678']);
  assert.ok(dk.convertAreaCodeMode(await baseBoard(store), 10).phone.equals(w.phone), 'the working copy is the base converted');
  assert.deepStrictEqual(residentOn(boardBuffers(board), '101').cards, ['00504', '00777'], 'the board took the card');
  const preview = await call('GET', `${G}/send`, { cookie });
  // The conversion is what a send would carry: no resident or card, only the area-code layout of names.bin and phone.bin.
  assert.deepStrictEqual([preview.status, preview.body.changes.map((row) => row.label)], [200, ['phone.bin']], JSON.stringify(preview.body));
  assert.ok(preview.body.changedBlocks['names.bin'].length > 0, JSON.stringify(preview.body));
}));

test('server: when the board took only cards.bin of a send carrying an Area codes conversion, the setting and the working copy agree again, and the next send converts the board', { timeout: 60000 }, withServer(async ({ store, call, dks }) => {
  const { cookie, G, phone, board, job } = await sendConversionPartly(store, call, dks, { keep: ['names.bin', 'phone.bin'] });
  assert.strictEqual(job.state, 'failed', JSON.stringify(job.log));
  // The board holds the one card sent, so the send lost nothing but the conversion, which is pending again.
  const outcome = `None of your unsent changes to residents, cards or settings were lost: ${DROP_REASON}. The working copy now matches the gate except for the Area codes setting (10 Area Codes), which was converted again and is unsent.`;
  assert.strictEqual(job.error, `Check pull differs from what was sent: {"names.bin":[1,31],"phone.bin":[0]}. ${outcome}`);
  assert.ok(jobLines(job).includes(`None of your unsent changes to residents, cards or settings were lost and the working copy now matches the gate: ${DROP_REASON}`), JSON.stringify(job.log));
  assert.deepStrictEqual((await dropEvents(store, phone)).map((e) => e.summary), [`Check after the send failed. ${outcome}`]);
  const setting = (await dk.getPrefs(store, phone)).gateConfig.areaCodes;
  assert.deepStrictEqual([setting, await baseModes(store), await workingMode(store)], ['10 Area Codes', [255], dk.areaCodeLimit(setting)]);
  assert.strictEqual((await call('POST', `${G}/send`, { cookie, body: { confirm: true } })).status, 202);
  const next = await endedJob(call, cookie, G);
  assert.deepStrictEqual([next.state, next.error ?? null], ['done', null], JSON.stringify(next.log));
  assert.deepStrictEqual([await baseModes(store), await workingMode(store), (await dk.cacheStatus(store, phone)).edited], [[10], 10, false]);
  assert.deepStrictEqual(residentOn(boardBuffers(board, 10), '101').cards, ['00504', '00777']);
}));

test('server: when the board\'s files after a failed check cannot take the Area codes setting, the send stays failed, the working copy is the board\'s, and the error says to save the setting again', { timeout: 60000 }, withServer(async ({ store, call, dks }) => {
  // Eleven area codes in use at the gate; the working copy clears one before Area codes 10 is saved.
  let files = syntheticGate();
  for (let i = 0; i < 11; i++) files = dk.addEntry(files, { directoryCode: String(110 + i), name: `Area, R${i}`, areaCode: String(300 + i), phone: '5550100' });
  const { cookie, G, phone, board, job } = await sendConversionPartly(store, call, dks, {
    keep: ['names.bin', 'phone.bin'], files, edits: [{ code: '110', phone: '', areaCode: '' }],
  });
  assert.strictEqual(job.state, 'failed', JSON.stringify(job.log));
  // Only 110's cleared phone number is lost: the board holds card 00777, and the entries the edits re-sorted only moved.
  assert.ok(jobLines(job).includes(`Your 1 unsent change was dropped and the working copy now matches the gate: ${DROP_REASON}`), JSON.stringify(job.log));
  const codes = Array.from({ length: 11 }, (_, i) => 300 + i).join(', ');
  const outcome = `Your 1 unsent change was dropped and the working copy now matches the gate: ${DROP_REASON}. The Area codes setting (10 Area Codes) no longer matches the gate's files and must be saved again. The working copy uses 11 area codes (${codes}). Reduce them to 10 or fewer first.`;
  assert.strictEqual(job.error, `Check pull differs from what was sent: {"names.bin":[0,1,20,31,32,33],"phone.bin":[0,1]}. ${outcome}`);
  assert.ok(jobLines(job).includes(`Couldn't convert the working copy to the Area codes setting (10 Area Codes) again: The working copy uses 11 area codes (${codes}). Reduce them to 10 or fewer first.`), JSON.stringify(job.log));
  assert.deepStrictEqual((await dropEvents(store, phone)).map((e) => e.summary), [`Check after the send failed. ${outcome}`]);
  assert.deepStrictEqual([await baseModes(store), await workingMode(store), (await dk.cacheStatus(store, phone)).edited], [[255], 255, false]);
  const w = await working(store);
  for (const name of ['names', 'phone', 'cards']) assert.ok(w[name].equals(board[`${name}.bin`]), `the working copy's ${name}.bin is the board's`);
  assert.strictEqual((await dk.getPrefs(store, phone)).gateConfig.areaCodes, '10 Area Codes');
  assert.strictEqual((await call('GET', `${G}/job`, { cookie })).body.state, 'failed');
}));

test('server: when the board\'s files after a failed check fail their round-trip check, the error says editing is locked and does not ask to save the Area codes setting again', { timeout: 60000 }, withServer(async ({ store, call, dks }) => {
  // Area codes in use; the board takes the 10-mode phone.bin and cards.bin and keeps its 255-mode names.bin. 102's
  // entry code is saved during the send.
  let files = syntheticGate();
  files = dk.addEntry(files, { directoryCode: '110', name: 'Area, A', areaCode: '312', phone: '5550142' });
  files = dk.addEntry(files, { directoryCode: '111', name: 'Area, B', areaCode: '773', phone: '8670177' });
  const { phone, job } = await sendConversionPartly(store, call, dks, {
    keep: ['names.bin'], files,
    during: async ({ cookie, G }) => assert.strictEqual((await call('PUT', `${G}/residents/102`, { cookie, body: { entryCode: '4321' } })).status, 200),
  });
  assert.strictEqual(job.state, 'failed', JSON.stringify(job.log));
  const outcome = 'Your 1 unsent change was dropped and the working copy now matches the gate: the new pull can\'t be edited (its round-trip check failed).';
  assert.strictEqual(job.error, `Check pull differs from what was sent: {"names.bin":[0,1,20,31]}. ${outcome}`);
  assert.ok(!jobLines(job).some((line) => line.startsWith('Couldn\'t convert') || line.startsWith('Working copy converted')), JSON.stringify(job.log));
  assert.deepStrictEqual((await dropEvents(store, phone)).map((e) => e.summary), [`Check after the send failed. ${outcome}`]);
  assert.deepStrictEqual([await baseModes(store), await workingMode(store), (await dk.cacheStatus(store, phone)).edited], [[255], 255, false]);
}));

test('server: when a failed check drops a working copy whose changes the board all holds, the error says none was lost and no History entry is written', { timeout: 60000 }, withServer(async ({ store, call, dks }) => {
  // The board takes the whole send (card 00777 and the Area codes conversion), and its talk time is changed at the keypad.
  const { phone, job } = await sendConversionPartly(store, call, dks, {
    keep: [], during: async ({ board }) => { board['names.bin'] = dk.applyGateSettings(board['names.bin'], { talkTime: '2:30' }).buffer; },
  });
  assert.strictEqual(job.state, 'failed', JSON.stringify(job.log));
  const line = `None of your unsent changes to residents, cards or settings were lost and the working copy now matches the gate: ${DROP_REASON}`;
  assert.ok(jobLines(job).includes(line), JSON.stringify(job.log));
  assert.strictEqual(job.error, `Check pull differs from what was sent: {"names.bin":[0]}. ${line}.`);
  assert.deepStrictEqual(await dropEvents(store, phone), []);
  assert.deepStrictEqual([await baseModes(store), await workingMode(store), (await dk.cacheStatus(store, phone)).edited], [[10], 10, false]);
}));

test('server: on a board without security levels, a level set on a cleared entry is saved, and blocks the send once the entry is filled in', withServer(async ({ store, call, dks }) => {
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
  await dk.setGateBoardProfile(store, phone, { boardModel: '1834', boardRevision: null, memPlus: null });
  const G = `/api/gates/${phone}`;
  const edit = (body) => call('PUT', `${G}/residents/101`, { cookie, body });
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
  assert.deepStrictEqual(preview.body.profileBlockers.map((change) => [change.key, change.fields]),
    [['101', [{ field: 'Security', from: '0', to: '1' }]]]);
  const send = await call('POST', `${G}/send`, { cookie, body: { confirm: true } });
  assert.strictEqual(send.status, 409, JSON.stringify(send.body));
  assert.notStrictEqual((await call('GET', `${G}/job`, { cookie })).body.what, 'send');
  assert.strictEqual(board['names.bin'], files.names, 'nothing reached the board');

  // Level 0 again clears the blocker.
  assert.strictEqual((await edit({ securityLevel: 0 })).status, 200);
  assert.deepStrictEqual((await call('GET', `${G}/send`, { cookie })).body.profileBlockers, []);
  const accepted = await call('POST', `${G}/send`, { cookie, body: { confirm: true } });
  assert.strictEqual(accepted.status, 202, JSON.stringify(accepted.body));
  const job = await endedJob(call, cookie, G);
  assert.deepStrictEqual([job.what, job.state], ['send', 'done'], JSON.stringify(job));
}));

test('server: a send of a working copy with a card assigned twice is refused with the duplicates, by the preview and by POST /send', withServer(async ({ store, call, dks }) => {
  const phone = GATE_A.phoneNumber;
  const { cookie } = await gateLoginAs(store, call, phone);
  // Another program wrote the board with card 00504 assigned to 101 and to 102 (slot 3); the pull keeps both.
  const files = syntheticGate();
  Buffer.from([0x01, 0xf8, 0xf1, 0x02]).copy(files.cards, 12);
  await pullInto(store, files);
  await dk.ensureCache(store, phone);
  const G = `/api/gates/${phone}`;
  assert.strictEqual((await call('PUT', `${G}/settings`, { cookie, body: { talkTime: '2:00' } })).status, 200);
  const board = { 'names.bin': files.names, 'phone.bin': files.phone, 'cards.bin': files.cards };
  dks.setResidentFiles(board);
  const text = 'Fix these before sending: Card 00504 is assigned to directory code 101 (Smith, J) and directory code 102 (ACME Deliveries)';
  const preview = await call('GET', `${G}/send`, { cookie });
  assert.deepStrictEqual([preview.status, preview.body.error], [409, text]);
  const send = await call('POST', `${G}/send`, { cookie, body: { confirm: true } });
  assert.deepStrictEqual([send.status, send.body.error], [409, text]);
  assert.notStrictEqual((await call('GET', `${G}/job`, { cookie })).body.what, 'send');
  assert.strictEqual(board['names.bin'], files.names, 'nothing reached the board');
}));

test('server: a card assigned twice only in the working copy, by a restore from the pull archive, is refused by the preview and by POST /send', withServer(async ({ store, call, dks }) => {
  const phone = GATE_A.phoneNumber;
  const { cookie } = await gateLoginAs(store, call, phone);
  const G = `/api/gates/${phone}`;
  const pullResidents = async () => {
    assert.strictEqual((await call('POST', `${G}/pull`, { cookie, body: { what: 'residents' } })).status, 202);
    const job = await endedJob(call, cookie, G);
    assert.deepStrictEqual([job.what, job.state], ['residents', 'done'], JSON.stringify(job));
  };
  // Another program wrote card 00504 to 101 and to 102 (slot 3), and the board was pulled; it was then corrected to
  // 101 only and pulled again. Restoring the first pull brings the duplicate back into the working copy alone.
  const doubled = syntheticGate();
  Buffer.from([0x01, 0xf8, 0xf1, 0x02]).copy(doubled.cards, 12);
  dks.setResidentFiles({ 'names.bin': doubled.names, 'phone.bin': doubled.phone, 'cards.bin': doubled.cards });
  await pullResidents();
  const files = syntheticGate();
  const board = { 'names.bin': files.names, 'phone.bin': files.phone, 'cards.bin': files.cards };
  dks.setResidentFiles(board);
  await pullResidents();
  const pulls = (await call('GET', `${G}/pull-archive`, { cookie })).body.pulls;
  assert.strictEqual(pulls.length, 2);
  const restored = await call('POST', `${G}/pull-archive/${Math.min(...pulls.map((pull) => pull.id))}/restore`, { cookie, body: {} });
  assert.strictEqual(restored.status, 200, JSON.stringify(restored.body));
  const cardOwners = (bufs) => dk.residentRows(bufs).rows.filter((row) => row.cards.includes('00504')).map((row) => row.directoryCode);
  const base = await dk.readBaseFiles(store, phone);
  assert.deepStrictEqual(cardOwners(dk.toBoardBuffers(base.files, base.mode)), ['101'], 'the base holds the card once');
  assert.deepStrictEqual(cardOwners(await working(store)), ['101', '102'], 'the working copy holds it twice');

  const text = 'Fix these before sending: Card 00504 is assigned to directory code 101 (Smith, J) and directory code 102 (ACME Deliveries)';
  const preview = await call('GET', `${G}/send`, { cookie });
  assert.deepStrictEqual([preview.status, preview.body.error], [409, text]);
  const send = await call('POST', `${G}/send`, { cookie, body: { confirm: true } });
  assert.deepStrictEqual([send.status, send.body.error], [409, text]);
  assert.notStrictEqual((await call('GET', `${G}/job`, { cookie })).body.what, 'send');
  assert.strictEqual(board['names.bin'], files.names, 'nothing reached the board');
}));

const SEND_STARTING_TEXT = 'A send to this gate is starting. Try again in a moment.';
const STALE_SEND_TEXT = 'This gate\'s connection or board profile was changed while the send was being prepared. Reload the gate and try again.';
// A DKS Cloud gate of alice's with the synthetic board pulled and card 00777 added to 101 as an unsent change; the fake
// DKS Cloud holds the board.
async function gateWithUnsentCard(store, call, dks) {
  const phone = GATE_A.phoneNumber;
  const { cookie, login, profile } = await gateLoginAs(store, call, phone);
  await pullInto(store);
  await dk.ensureCache(store, phone);
  const G = `/api/gates/${phone}`;
  assert.strictEqual((await call('PUT', `${G}/residents/101`, { cookie, body: { cards: ['00504', '00777'] } })).status, 200);
  const pulled = syntheticGate();
  const board = { 'names.bin': pulled.names, 'phone.bin': pulled.phone, 'cards.bin': pulled.cards };
  dks.setResidentFiles(board);
  return { phone, G, cookie, login, profile, board };
}

test('server: while a send is being prepared the gate is busy: a second send, a Gate login save and a relay call are refused, the preview answers, and the send then ends done', { timeout: 60000 }, withServer(async ({ store, call, dks }) => {
  const { G, cookie, login, profile, board } = await gateWithUnsentCard(store, call, dks);
  const relayCalls = dks.relayCalls();
  // The send waits at the first query after it loaded the files to send.
  const held = holdAfterLoads(store, 1);
  let send;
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
    const preview = await call('GET', `${G}/send`, { cookie });
    assert.strictEqual(preview.status, 200, JSON.stringify(preview.body));
    assert.ok(preview.body.changes.some((row) => row.label === 'Resident 101 (Smith, J)'), JSON.stringify(preview.body.changes));
    held.release();
    send = await sending;
  } finally {
    held.release();
    held.restore();
  }
  assert.strictEqual(send.status, 202, JSON.stringify(send.body));
  const job = await endedJob(call, cookie, G);
  assert.deepStrictEqual([job.what, job.state, job.error ?? null], ['send', 'done', null], JSON.stringify(job.log));
  assert.deepStrictEqual(residentOn(boardBuffers(board), '101').cards, ['00504', '00777'], 'the board holds the send');
}));

test('server: a second send requested while the first one runs is refused as busy', { timeout: 60000 }, withServer(async ({ store, call, dks }) => {
  const { G, cookie, board } = await gateWithUnsentCard(store, call, dks);
  let during;
  dks.onUpload(async () => { if (!during) during = await call('POST', `${G}/send`, { cookie, body: { confirm: true } }); });
  try {
    assert.strictEqual((await call('POST', `${G}/send`, { cookie, body: { confirm: true } })).status, 202);
    const job = await endedJob(call, cookie, G);
    assert.deepStrictEqual([job.state, job.error ?? null], ['done', null], JSON.stringify(job.log));
  } finally { dks.onUpload(null); }
  assert.deepStrictEqual([during?.status, during?.body.error], [409, 'A gate connection is already running']);
  assert.deepStrictEqual(residentOn(boardBuffers(board), '101').cards, ['00504', '00777']);
}));

test('server: a send refused after the gate was claimed (no changes, a profile blocker, duplicates, undecided conflicts) leaves the gate free for a pull', { timeout: 120000 }, withServer(async ({ store, call, dks }) => {
  const phone = GATE_A.phoneNumber;
  const { cookie } = await gateLoginAs(store, call, phone);
  const G = `/api/gates/${phone}`;
  // Each pull reads the files the base holds, so it changes nothing.
  const pullAccepted = async () => {
    const base = await dk.readBaseFiles(store, phone);
    dks.setResidentFiles({ ...base.files });
    const pull = await call('POST', `${G}/pull`, { cookie, body: { what: 'residents' } });
    assert.strictEqual(pull.status, 202, JSON.stringify(pull.body));
    const job = await endedJob(call, cookie, G);
    assert.deepStrictEqual([job.what, job.state], ['residents', 'done'], JSON.stringify(job));
  };
  const refusedThenFree = async (text) => {
    const send = await call('POST', `${G}/send`, { cookie, body: { confirm: true } });
    assert.deepStrictEqual([send.status, send.body.error], [409, text]);
    await pullAccepted();
  };
  await pullInto(store);
  await dk.ensureCache(store, phone);
  // The gate's own changes (its master code) are sent first, so nothing is left to send.
  const pulled = syntheticGate();
  dks.setResidentFiles({ 'names.bin': pulled.names, 'phone.bin': pulled.phone, 'cards.bin': pulled.cards });
  assert.strictEqual((await call('POST', `${G}/send`, { cookie, body: { confirm: true } })).status, 202);
  assert.strictEqual((await endedJob(call, cookie, G)).state, 'done');
  await refusedThenFree('The working copy has no changes to send.');

  assert.strictEqual((await call('PUT', `${G}/residents/101`, { cookie, body: { cards: ['00504', '00777'] } })).status, 200);
  await dk.setGateBoardProfile(store, phone, { boardModel: '1834', boardRevision: null, memPlus: null });
  await refusedThenFree('These unsent changes need what this gate\'s board does not have: Resident 101 (Smith, J). '
    + 'The 1834 does not have cards. If the model is wrong, change it in Gate login. Undo them before sending.');
  await dk.setGateBoardProfile(store, phone, { boardModel: null, boardRevision: null, memPlus: null });

  const doubled = syntheticGate();
  Buffer.from([0x01, 0xf8, 0xf1, 0x02]).copy(doubled.cards, 12);
  await pullInto(store, doubled);
  await dk.resetCache(store, phone);
  assert.strictEqual((await call('PUT', `${G}/settings`, { cookie, body: { talkTime: '2:00' } })).status, 200);
  await refusedThenFree('Fix these before sending: Card 00504 is assigned to directory code 101 (Smith, J) and directory code 102 (ACME Deliveries)');

  await pullInto(store);
  await dk.resetCache(store, phone);
  assert.strictEqual((await call('PUT', `${G}/settings`, { cookie, body: { talkTime: '2:30' } })).status, 200);
  const newer = syntheticGate();
  newer.names[0x10] = 90;
  await pullInto(store, newer);
  await refusedThenFree('Decide the 1 conflict(s) with the gate first (Keep mine or Take the gate\'s).');
}));

test('server: a send given the gate record before a Gate login save changed its connection or board profile is refused, and nothing is prepared or sent', { timeout: 60000 }, withServer(async ({ app, store, call, dks }) => {
  const { phone, G, cookie, board } = await gateWithUnsentCard(store, call, dks);
  const sent = board['names.bin'];
  const gateRead = /^SELECT \* FROM managed_gates WHERE phone = \$1 AND verified = true$/;
  const loads = /^SELECT key, value FROM gate_settings WHERE phone = \$1$/;
  // POST /send given the gate before the change (the change is saved right after the route has read the gate).
  const query = store.db.query;
  const raceSend = async (change) => {
    let armed = true;
    let loaded = 0;
    store.db.query = async (sql, params) => {
      if (loads.test(sql)) loaded += 1;
      if (armed && gateRead.test(sql)) {
        armed = false;
        const result = await query.call(store.db, sql, params);
        await change();
        return result;
      }
      return query.call(store.db, sql, params);
    };
    try {
      const reply = await call('POST', `${G}/send`, { cookie, body: { confirm: true } });
      return { reply, loaded };
    } finally { store.db.query = query; }
  };
  const stale = await raceSend(() => dk.updateGateLogin(store, phone, { masterCode: '9999' }));
  assert.deepStrictEqual([stale.reply.status, stale.reply.body.error], [409, STALE_SEND_TEXT]);
  assert.strictEqual(stale.loaded, 0, 'the working copy was not loaded');
  const profiled = await raceSend(() => dk.setGateBoardProfile(store, phone, { boardModel: '1838', boardRevision: null, memPlus: null }));
  assert.deepStrictEqual([profiled.reply.status, profiled.reply.body.error], [409, STALE_SEND_TEXT]);
  assert.strictEqual(profiled.loaded, 0, 'the working copy was not loaded');
  assert.notStrictEqual((await call('GET', `${G}/job`, { cookie })).body.what, 'send');
  assert.strictEqual(board['names.bin'], sent, 'nothing reached the board');

  // A Web Serial send lease given a stale record is refused the same way and leaves no lease or claim behind.
  const record = { ...(await dk.getGate(store, phone)), role: 'admin', actor: 'alice' };
  await dk.setGateBoardProfile(store, phone, { boardModel: '1835', boardRevision: null, memPlus: null });
  await assert.rejects(app.modules.jobs.beginLocalSync(record, { user: 'alice', tokenHash: 'test-token' }, 'send'),
    (err) => err.status === 409 && err.message === STALE_SEND_TEXT);
  assert.notStrictEqual(app.modules.jobs.currentJob(phone).state, 'running', 'no lease is left behind');
  assert.strictEqual(app.modules.jobs.accountBusy(record), false);

  // With the stored record the send goes out.
  assert.strictEqual((await call('POST', `${G}/send`, { cookie, body: { confirm: true } })).status, 202);
  assert.strictEqual((await endedJob(call, cookie, G)).state, 'done');
}));

test('server: while another request prepares a send, the portal auto-send starts nothing and a scheduled send waits and runs afterwards', { timeout: 60000 }, withServer(async ({ store, call, dks }) => {
  const { phone, G, cookie, board } = await gateWithUnsentCard(store, call, dks);
  assert.strictEqual((await call('PUT', `${G}/prefs`, { cookie, body: { residentPortal: { enabled: true, autoSendVisibility: true } } })).status, 200);
  const bound = await call('PUT', `${G}/residents/101`, { cookie, body: { email: 'unit101@unit.test', portalEnabled: true } });
  assert.strictEqual(bound.status, 200, JSON.stringify(bound.body));
  await dk.acceptInvite(store, bound.body.portal.inviteUsername, PW);
  const resCookie = await signIn(call, 'unit101@unit.test', PW);
  const sch = await dk.saveSchedule(store, phone, 'alice', { days: [0, 1, 2, 3, 4, 5, 6], time: '23:59', actions: ['send'], enabled: true });
  // An edit saved during the first send's upload is what the scheduled send has left to send.
  let edited = false;
  dks.onUpload(async () => {
    if (edited) return;
    edited = true;
    assert.strictEqual((await call('PUT', `${G}/residents/102`, { cookie, body: { name: 'ACME Parcels' } })).status, 200);
  });

  const held = holdAfterLoads(store, 1);
  let send;
  try {
    const sending = call('POST', `${G}/send`, { cookie, body: { confirm: true } });
    await held.atQuery;
    const hidden = await call('POST', `/api/portal/gates/${phone}/visibility`, { cookie: resCookie, body: { hidden: true } });
    assert.deepStrictEqual([hidden.status, hidden.body.syncedToGate], [200, false]);
    // The scheduled run reads the working copy's status (its last query before it waits for the gate) and then waits.
    const query = store.db.query;
    const waiting = new Promise((resolve) => {
      store.db.query = async (sql, params) => {
        const result = await query.call(store.db, sql, params);
        if (/^SELECT key, value FROM gate_settings WHERE phone = \$1$/.test(sql)) setImmediate(resolve);
        return result;
      };
    });
    try {
      assert.strictEqual((await call('POST', `${G}/schedules/${sch.id}/run`, { cookie, body: {} })).status, 202);
      await waiting;
    } finally { store.db.query = query; }
    held.release();
    send = await sending;
  } finally {
    held.release();
    held.restore();
  }
  assert.strictEqual(send.status, 202, JSON.stringify(send.body));
  let finished = null;
  try {
    for (const deadline = Date.now() + 20_000; Date.now() < deadline && !finished;) {
      const run = await dk.getSchedule(store, phone, sch.id);
      if (run?.lastRun) finished = run;
      else await new Promise((resolve) => setTimeout(resolve, 50));
    }
  } finally { dks.onUpload(null); }
  assert.ok(finished, 'the scheduled run did not finish');
  assert.deepStrictEqual([finished.lastResult, finished.lastError], ['done', null]);
  const sends = (await dk.listHistory(store, phone)).filter((e) => e.action === 'send');
  assert.strictEqual(sends.length, 2, JSON.stringify(sends));
  assert.deepStrictEqual(residentOn(boardBuffers(board), '101').cards, ['00504', '00777']);
  assert.strictEqual(residentOn(boardBuffers(board), '102').name, 'ACME Parcels', 'the scheduled send sent the later edit');
  assert.strictEqual(residentOn(boardBuffers(board), '101').hidden, true, 'and the resident\'s change');
}));

test('server: forceOverwrite on POST /send is refused to an API key and to an AI client, and accepted from a gate admin\'s session', { timeout: 60000 }, withServer(async ({ store, call, dks }) => {
  const { phone, G, cookie } = await gateWithUnsentCard(store, call, dks);
  const text = 'An overwrite must be confirmed by a signed-in gate admin in the app. API keys and AI clients can send without forceOverwrite.';
  const { key } = await dk.createApiKey(store, phone, { name: 'script', role: 'admin' }, 'alice');
  const minted = await call('POST', '/api/session/mint-bearer', {
    cookie, body: { clientName: 'OpsBot', scopes: ['doorking:read', 'doorking:stage', 'doorking:physical'], relays: { [phone]: [0] } },
  });
  assert.strictEqual(minted.status, 200, JSON.stringify(minted.body));
  const sendEvents = async () => (await dk.listHistory(store, phone)).filter((e) => e.action === 'send').length;
  const edit = async (name) => assert.strictEqual((await call('PUT', `${G}/residents/102`, { cookie, body: { name } })).status, 200);
  for (const [who, token] of [['API key', key], ['AI client', minted.body.token]]) {
    const sendsBefore = await sendEvents();
    const refused = await call('POST', `${G}/send`, { key: token, body: { confirm: true, forceOverwrite: true } });
    assert.deepStrictEqual([refused.status, refused.body.error], [403, text], who);
    assert.notStrictEqual((await call('GET', `${G}/job`, { cookie })).body.state, 'running', who);
    assert.strictEqual(await sendEvents(), sendsBefore, `${who}: nothing was sent`);
    for (const body of [{ confirm: true, forceOverwrite: false }, { confirm: true }]) {
      assert.strictEqual((await call('POST', `${G}/send`, { key: token, body })).status, 202, `${who} ${JSON.stringify(body)}`);
      assert.strictEqual((await endedJob(call, cookie, G)).state, 'done', who);
      await edit(`ACME ${sendsBefore + (body.forceOverwrite === false ? 1 : 2)}`);
    }
  }
  const admin = await call('POST', `${G}/send`, { cookie, body: { confirm: true, forceOverwrite: true } });
  assert.strictEqual(admin.status, 202, JSON.stringify(admin.body));
  assert.strictEqual((await endedJob(call, cookie, G)).state, 'done');
  assert.ok((await dk.listHistory(store, phone)).some((e) => e.action === 'send' && /^Overwrite chosen/.test(e.summary)));
}));

const SEND_RUNNING_TEXT = 'A send to this gate is running. Reset the working copy or restore a pull after it has finished.';
// A digest of the gate's working copy and the ids of its History events, to compare before and after a refused change.
async function copyAndHistory(store, phone) {
  const files = await dk.readCacheFiles(store, phone);
  const digest = crypto.createHash('sha256');
  for (const name of Object.keys(files).sort()) digest.update(name).update(files[name].data).update(String(files[name].mode));
  return { working: digest.digest('hex'), history: (await dk.listHistory(store, phone)).map((e) => e.id) };
}
const boardHolds = async (store, phone, board) => {
  const { files } = await dk.readBaseFiles(store, phone);
  return ['names.bin', 'phone.bin', 'cards.bin'].every((name) => files[name].equals(board[name]));
};

test('server: Reset to gate and a pull-archive restore are refused while a send uploads, and work again once it has ended', { timeout: 60000 }, withServer(async ({ store, call, dks }) => {
  const { phone, G, cookie, board } = await gateWithUnsentCard(store, call, dks);
  const pulled = syntheticGate();
  const archived = await dk.archivePull(store, phone, { 'names.bin': pulled.names, 'phone.bin': pulled.phone, 'cards.bin': pulled.cards }, { actor: 'alice', mode: 255 });
  await dk.createUser(store, { username: 'viewer', ['pass' + 'word']: PW, createdBy: 'test', mustChangePassword: false });
  await dk.grantAccess(store, phone, 'viewer', 'readonly', 'alice');
  const viewer = await signIn(call, 'viewer', PW);
  let during = null;
  dks.onUpload(async () => {
    if (during) return;
    const before = await copyAndHistory(store, phone);
    const reset = await call('DELETE', `${G}/working-copy`, { cookie });
    const restore = await call('POST', `${G}/pull-archive/${archived.id}/restore`, { cookie, body: {} });
    const readOnly = await call('DELETE', `${G}/working-copy`, { cookie: viewer });
    during = { before, reset, restore, readOnly, after: await copyAndHistory(store, phone) };
  });
  let job;
  try {
    assert.strictEqual((await call('POST', `${G}/send`, { cookie, body: { confirm: true } })).status, 202);
    job = await endedJob(call, cookie, G);
  } finally { dks.onUpload(null); }
  assert.ok(during, 'the requests ran during the upload');
  assert.deepStrictEqual([during.reset.status, during.reset.body.error], [409, SEND_RUNNING_TEXT]);
  assert.deepStrictEqual([during.restore.status, during.restore.body.error], [409, SEND_RUNNING_TEXT]);
  assert.strictEqual(during.readOnly.status, 403, 'a read-only user is refused by role first');
  assert.deepStrictEqual(during.after, during.before, 'no working-copy write and no History event');
  assert.deepStrictEqual([job.state, job.error ?? null], ['done', null], JSON.stringify(job.log));
  assert.deepStrictEqual(residentOn(boardBuffers(board), '101').cards, ['00504', '00777']);
  assert.ok(await boardHolds(store, phone, board), 'the base is what the board holds');
  assert.strictEqual((await dk.cacheStatus(store, phone)).edited, false, 'the working copy is the board, nothing is unsent');
  assert.strictEqual((await call('DELETE', `${G}/working-copy`, { cookie })).status, 200);
  assert.strictEqual((await call('POST', `${G}/pull-archive/${archived.id}/restore`, { cookie, body: {} })).status, 200);
}));

test('server: a reset requested while a send is being prepared is refused, and the send goes out with nothing left unsent', { timeout: 60000 }, withServer(async ({ store, call, dks }) => {
  const { phone, G, cookie, board } = await gateWithUnsentCard(store, call, dks);
  // The send waits at the first query after it loaded the files to send: it has taken its snapshot and has no job yet.
  const held = holdAfterLoads(store, 1);
  let send;
  let reset;
  let before;
  let after;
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
  assert.deepStrictEqual([job.what, job.state, job.error ?? null], ['send', 'done', null], JSON.stringify(job.log));
  assert.deepStrictEqual(residentOn(boardBuffers(board), '101').cards, ['00504', '00777']);
  assert.strictEqual((await dk.cacheStatus(store, phone)).edited, false, 'nothing is left unsent');
}));

// Holds the first query matching re that runs in a transaction (on a client taken from the pool) until release() is
// called; atQuery resolves once that query is waiting.
function holdTxQuery(store, re) {
  const connect = store.pool.connect;
  let release;
  let reached;
  const gate = new Promise((resolve) => { release = resolve; });
  const atQuery = new Promise((resolve) => { reached = resolve; });
  let held = false;
  store.pool.connect = async function (...args) {
    if (args.length) return connect.apply(this, args);
    const client = await connect.call(this);
    const { query, release: done } = client;
    client.query = async (sql, params) => {
      if (!held && typeof sql === 'string' && re.test(sql)) {
        held = true;
        reached();
        await gate;
      }
      return query.call(client, sql, params);
    };
    client.release = (...rest) => {
      client.query = query;
      client.release = done;
      return done.apply(client, rest);
    };
    return client;
  };
  return { atQuery, release, restore: () => { store.pool.connect = connect; } };
}

test('server: a send requested while a reset is being written is refused, and the send after it does not carry what the reset dropped', { timeout: 60000 }, withServer(async ({ store, call, dks }) => {
  const { phone, G, cookie, board } = await gateWithUnsentCard(store, call, dks);
  const cardsBefore = board['cards.bin'];
  // The reset waits inside its transaction, after its test and before it drops the working copy.
  const held = holdTxQuery(store, /^DELETE FROM gate_files WHERE phone = \$1 AND copy IN \('pulled', 'working'\)$/);
  let reset;
  let send;
  try {
    const resetting = call('DELETE', `${G}/working-copy`, { cookie });
    await held.atQuery;
    send = await call('POST', `${G}/send`, { cookie, body: { confirm: true } });
    assert.strictEqual(board['cards.bin'], cardsBefore, 'nothing was uploaded while the reset was being written');
    held.release();
    reset = await resetting;
  } finally {
    held.release();
    held.restore();
  }
  assert.deepStrictEqual([send.status, send.body.error], [409, RELAY_BUSY_TEXT]);
  assert.strictEqual(reset.status, 200, JSON.stringify(reset.body));
  assert.deepStrictEqual(residentOn(await working(store), '101').cards, ['00504'], 'the reset dropped the card');
  // The gate's own change (its master code) is what is left; the card the reset dropped is not sent.
  const next = await call('POST', `${G}/send`, { cookie, body: { confirm: true } });
  assert.strictEqual(next.status, 202, JSON.stringify(next.body));
  assert.strictEqual((await endedJob(call, cookie, G)).state, 'done');
  assert.deepStrictEqual(residentOn(boardBuffers(board), '101').cards, ['00504']);
  assert.strictEqual((await dk.cacheStatus(store, phone)).edited, false);
}));

test('server: Reset to gate is not refused while another gate on the same DKS login sends, during a residents pull, or while a relay call holds the gate', { timeout: 60000 }, withServer(async ({ app, store, call, dks }) => {
  const { phone, G, cookie, board } = await gateWithUnsentCard(store, call, dks);
  // Another gate of alice's on the same DKS login, with a working copy.
  const other = '5550122';
  await dk.registerGate(store, { ...GATE_A, phoneNumber: other }, 'alice');
  const otherFiles = syntheticGate();
  await dk.applyPull(store, other, { 'names.bin': otherFiles.names, 'phone.bin': otherFiles.phone, 'cards.bin': otherFiles.cards }, 255);
  await dk.ensureCache(store, other);
  let elsewhere = null;
  dks.onUpload(async () => {
    if (elsewhere) return;
    const busyOther = (await call('GET', `/api/gates/${other}/job`, { cookie })).body.busyElsewhere;
    elsewhere = { busyOther, reset: await call('DELETE', `/api/gates/${other}/working-copy`, { cookie }) };
  });
  try {
    assert.strictEqual((await call('POST', `${G}/send`, { cookie, body: { confirm: true } })).status, 202);
    assert.strictEqual((await endedJob(call, cookie, G)).state, 'done');
  } finally { dks.onUpload(null); }
  assert.strictEqual(elsewhere?.busyOther, true, 'the other gate\'s DKS login was busy');
  assert.strictEqual(elsewhere.reset.status, 200, JSON.stringify(elsewhere.reset.body));

  // A residents pull of the same gate, held before its session starts: the reset is saved, and the pull ends done.
  assert.strictEqual((await call('PUT', `${G}/residents/101`, { cookie, body: { cards: ['00504'] } })).status, 200);
  let duringPull = null;
  dks.onStartSession(async () => {
    if (!duringPull) duringPull = await call('DELETE', `${G}/working-copy`, { cookie });
  });
  try {
    assert.strictEqual((await call('POST', `${G}/pull`, { cookie, body: { what: 'residents' } })).status, 202);
    const pull = await endedJob(call, cookie, G);
    assert.deepStrictEqual([pull.what, pull.state], ['residents', 'done'], JSON.stringify(pull));
  } finally { dks.onStartSession(null); }
  assert.strictEqual(duringPull?.status, 200, JSON.stringify(duringPull?.body));
  assert.ok(await boardHolds(store, phone, board));

  // The gate's lock held as a relay call holds it.
  const gate = { ...(await dk.getGate(store, phone)), role: 'admin', actor: 'alice' };
  let finish;
  const holding = app.modules.jobs.withAccount(gate, () => new Promise((resolve) => { finish = resolve; }));
  try {
    const reset = await call('DELETE', `${G}/working-copy`, { cookie });
    assert.strictEqual(reset.status, 200, JSON.stringify(reset.body));
  } finally {
    finish();
    await holding;
  }
}));

const REVERT_RUNNING_TEXT = 'A send to this gate is running. Revert this change after it has finished.';
// copyAndHistory with the gate's prefs.
const copyPrefsAndHistory = async (store, phone) => ({ ...(await copyAndHistory(store, phone)), prefs: await dk.getPrefs(store, phone) });
const revertOf = (call, cookie, G, id) => call('POST', `${G}/history/${id}/revert`, { cookie, body: {} });
const newestEvent = async (store, phone) => (await dk.listHistory(store, phone))[0];

// A gate with card 00777 unsent and a layout change saved after it (save), sent; while the board takes the upload the
// layout change's History event is reverted, and once the send has ended it is reverted again.
async function revertLayoutDuringUpload(store, call, dks, save) {
  const { phone, G, cookie, board } = await gateWithUnsentCard(store, call, dks);
  const saved = await save({ G, cookie });
  assert.strictEqual(saved.status, 200, JSON.stringify(saved.body));
  const event = await newestEvent(store, phone);
  let during = null;
  dks.onUpload(async () => {
    if (during) return;
    const before = await copyPrefsAndHistory(store, phone);
    const revert = await revertOf(call, cookie, G, event.id);
    during = { before, revert, after: await copyPrefsAndHistory(store, phone) };
  });
  let job;
  try {
    assert.strictEqual((await call('POST', `${G}/send`, { cookie, body: { confirm: true } })).status, 202);
    job = await endedJob(call, cookie, G);
  } finally { dks.onUpload(null); }
  assert.ok(during, 'the revert ran during the upload');
  assert.deepStrictEqual([during.revert.status, during.revert.body.error], [409, REVERT_RUNNING_TEXT]);
  assert.deepStrictEqual(during.after, during.before, 'no working-copy, prefs or History change');
  assert.deepStrictEqual([job.state, job.error ?? null], ['done', null], JSON.stringify(job.log));
  assert.ok(await boardHolds(store, phone, board), 'the base is what the board holds');
  const after = await revertOf(call, cookie, G, event.id);
  assert.strictEqual(after.status, 200, JSON.stringify(after.body));
  return { phone, G, cookie, board };
}

test('server: a History revert of an Area codes conversion is refused while a send uploads, changes nothing, and works once the send has ended', { timeout: 60000 }, withServer(async ({ store, call, dks }) => {
  const { phone } = await revertLayoutDuringUpload(store, call, dks,
    ({ G, cookie }) => call('PUT', `${G}/prefs`, { cookie, body: { gateConfig: { areaCodes: '10 Area Codes' } } }));
  assert.notStrictEqual((await dk.getPrefs(store, phone)).gateConfig?.areaCodes, '10 Area Codes');
  assert.deepStrictEqual([await baseModes(store), await workingMode(store)], [[10], 255]);
}));

test('server: a History revert of a directory code digits change is refused while a send uploads, and works once the send has ended', { timeout: 60000 }, withServer(async ({ store, call, dks }) => {
  const { board } = await revertLayoutDuringUpload(store, call, dks,
    ({ G, cookie }) => call('PUT', `${G}/dir-digits`, { cookie, body: { digits: 4 } }));
  assert.deepStrictEqual([dk.namesDirDigits(board['names.bin']), dk.namesDirDigits((await working(store)).names)], [4, 3]);
}));

test('server: a History revert of an Area codes conversion requested while a send is being prepared is refused, and the send goes out', { timeout: 60000 }, withServer(async ({ store, call, dks }) => {
  const { phone, G, cookie, board } = await gateWithUnsentCard(store, call, dks);
  assert.strictEqual((await call('PUT', `${G}/prefs`, { cookie, body: { gateConfig: { areaCodes: '10 Area Codes' } } })).status, 200);
  const event = await newestEvent(store, phone);
  // The send waits at the first query after it loaded the files to send: it has taken its snapshot and has no job yet.
  const held = holdAfterLoads(store, 1);
  let send;
  let revert;
  let before;
  let after;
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
  assert.deepStrictEqual([job.what, job.state, job.error ?? null], ['send', 'done', null], JSON.stringify(job.log));
  assert.deepStrictEqual([await baseModes(store), (await dk.cacheStatus(store, phone)).edited], [[10], false], 'the send carried the conversion');
  assert.ok(await boardHolds(store, phone, board));
  assert.strictEqual((await revertOf(call, cookie, G, event.id)).status, 200);
}));

// A gate whose working copy had 101's phone number changed and was then reset to the gate or restored from the pull
// archive (replace), so that only the gate's own change (its master code) is left to send. While the board takes that
// send the reset's or restore's History event is reverted with another summary, then without its marker (as an entry
// written before the marker), and once the send has ended once more.
async function revertReplacementDuringUpload(store, call, dks, replace) {
  const phone = GATE_A.phoneNumber;
  const { cookie } = await gateLoginAs(store, call, phone);
  await pullInto(store);
  await dk.ensureCache(store, phone);
  const G = `/api/gates/${phone}`;
  const pulled = syntheticGate();
  const board = { 'names.bin': pulled.names, 'phone.bin': pulled.phone, 'cards.bin': pulled.cards };
  assert.strictEqual((await call('PUT', `${G}/residents/101`, { cookie, body: { phone: '5550199' } })).status, 200);
  const replaced = await replace({ G, cookie, pulled });
  assert.strictEqual(replaced.status, 200, JSON.stringify(replaced.body));
  const event = await newestEvent(store, phone);
  dks.setResidentFiles(board);
  let during = null;
  dks.onUpload(async () => {
    if (during) return;
    const before = await copyPrefsAndHistory(store, phone);
    // Known by its marker alone (another summary), then by its summary alone.
    await dk.run(store, "UPDATE history SET data = data || '{\"summary\": \"Another summary\"}' WHERE id = $1", [event.id]);
    const marked = await revertOf(call, cookie, G, event.id);
    await dk.run(store, "UPDATE history SET data = (data - 'what') || jsonb_build_object('summary', $2::text) WHERE id = $1", [event.id, event.summary]);
    const unmarked = await revertOf(call, cookie, G, event.id);
    during = { before, replies: [marked, unmarked], after: await copyPrefsAndHistory(store, phone) };
  });
  let job;
  try {
    assert.strictEqual((await call('POST', `${G}/send`, { cookie, body: { confirm: true } })).status, 202);
    job = await endedJob(call, cookie, G);
  } finally { dks.onUpload(null); }
  assert.ok(during, 'the reverts ran during the upload');
  assert.deepStrictEqual(during.replies.map((r) => [r.status, r.body.error]), [[409, REVERT_RUNNING_TEXT], [409, REVERT_RUNNING_TEXT]]);
  assert.deepStrictEqual(during.after, during.before, 'no working-copy, prefs or History change');
  assert.deepStrictEqual([job.state, job.error ?? null], ['done', null], JSON.stringify(job.log));
  assert.ok(await boardHolds(store, phone, board));
  assert.strictEqual((await dk.cacheStatus(store, phone)).edited, false);
  const after = await revertOf(call, cookie, G, event.id);
  assert.strictEqual(after.status, 200, JSON.stringify(after.body));
  assert.strictEqual(residentOn(await working(store), '101').phone, '555-0199', 'the revert put the dropped change back');
  return event;
}

test('server: a History revert of a Reset to gate is refused while a send uploads, also for an entry written before resets were marked, and works once the send has ended', { timeout: 60000 }, withServer(async ({ store, call, dks }) => {
  const event = await revertReplacementDuringUpload(store, call, dks, ({ G, cookie }) => call('DELETE', `${G}/working-copy`, { cookie }));
  assert.deepStrictEqual([event.action, event.what, event.summary], ['change', 'reset', RESET_SUMMARY]);
}));

test('server: a History revert of a pull-archive restore is refused while a send uploads, also for an entry written before restores were marked, and works once the send has ended', { timeout: 60000 }, withServer(async ({ store, call, dks }) => {
  let id;
  const event = await revertReplacementDuringUpload(store, call, dks, async ({ G, cookie, pulled }) => {
    ({ id } = await dk.archivePull(store, GATE_A.phoneNumber, { 'names.bin': pulled.names, 'phone.bin': pulled.phone, 'cards.bin': pulled.cards }, { actor: 'alice', mode: 255 }));
    return call('POST', `${G}/pull-archive/${id}/restore`, { cookie, body: {} });
  });
  assert.deepStrictEqual([event.action, event.what, event.summary], ['change', 'restore', `${RESTORE_SUMMARY_PREFIX}${id}`]);
}));

for (const [label, replace] of [
  ['Reset to gate', ({ call, G, cookie }) => call('DELETE', `${G}/working-copy`, { cookie })],
  ['pull-archive restore', async ({ store, call, G, cookie, board }) => {
    const { id } = await dk.archivePull(store, GATE_A.phoneNumber, { ...board }, { actor: 'alice', mode: 255 });
    return call('POST', `${G}/pull-archive/${id}/restore`, { cookie, body: {} });
  }],
]) {
  test(`server: a History revert of the revert of a ${label} (redoing it) is refused while a send uploads, and works once the send has ended`, { timeout: 60000 }, withServer(async ({ store, call, dks }) => {
    const { phone, G, cookie, board } = await gateWithUnsentCard(store, call, dks);
    const replaced = await replace({ store, call, G, cookie, board });
    assert.strictEqual(replaced.status, 200, JSON.stringify(replaced.body));
    assert.deepStrictEqual(residentOn(await working(store), '101').cards.toSorted(), ['00504'], 'the card was dropped');
    const undo = await revertOf(call, cookie, G, (await newestEvent(store, phone)).id);
    assert.strictEqual(undo.status, 200, JSON.stringify(undo.body));
    assert.deepStrictEqual(residentOn(await working(store), '101').cards.toSorted(), ['00504', '00777'], 'the card is back');
    const undoEvent = await newestEvent(store, phone);
    assert.deepStrictEqual([undoEvent.action, undoEvent.what ?? null], ['revert', null]);
    let during = null;
    dks.onUpload(async () => {
      if (during) return;
      const before = await copyPrefsAndHistory(store, phone);
      const redo = await revertOf(call, cookie, G, undoEvent.id);
      during = { before, redo, after: await copyPrefsAndHistory(store, phone) };
    });
    let job;
    try {
      assert.strictEqual((await call('POST', `${G}/send`, { cookie, body: { confirm: true } })).status, 202);
      job = await endedJob(call, cookie, G);
    } finally { dks.onUpload(null); }
    assert.ok(during, 'the revert ran during the upload');
    assert.deepStrictEqual([during.redo.status, during.redo.body.error], [409, REVERT_RUNNING_TEXT]);
    assert.deepStrictEqual(during.after, during.before, 'no working-copy, prefs or History change');
    assert.deepStrictEqual([job.state, job.error ?? null], ['done', null], JSON.stringify(job.log));
    assert.deepStrictEqual(residentOn(boardBuffers(board), '101').cards.toSorted(), ['00504', '00777']);
    assert.strictEqual((await dk.cacheStatus(store, phone)).edited, false);
    const after = await revertOf(call, cookie, G, undoEvent.id);
    assert.strictEqual(after.status, 200, JSON.stringify(after.body));
    assert.deepStrictEqual(residentOn(await working(store), '101').cards.toSorted(), ['00504'], 'the redo dropped the card again, as an unsent change');
    assert.strictEqual((await dk.cacheStatus(store, phone)).edited, true);
  }));
}

test('server: a send requested while a History revert of an Area codes conversion is being written is refused, and the send after it does not carry the conversion', { timeout: 60000 }, withServer(async ({ store, call, dks }) => {
  const { phone, G, cookie, board } = await gateWithUnsentCard(store, call, dks);
  assert.strictEqual((await call('PUT', `${G}/prefs`, { cookie, body: { gateConfig: { areaCodes: '10 Area Codes' } } })).status, 200);
  const event = await newestEvent(store, phone);
  const sentBefore = { ...board };
  // The revert waits inside its transaction, after its test and before it writes the working copy.
  const held = holdTxQuery(store, /^DELETE FROM gate_residents WHERE phone = \$1$/);
  let revert;
  let send;
  try {
    const reverting = revertOf(call, cookie, G, event.id);
    await held.atQuery;
    send = await call('POST', `${G}/send`, { cookie, body: { confirm: true } });
    assert.ok(['names.bin', 'phone.bin', 'cards.bin'].every((name) => board[name] === sentBefore[name]), 'nothing was uploaded while the revert was being written');
    held.release();
    revert = await reverting;
  } finally {
    held.release();
    held.restore();
  }
  assert.deepStrictEqual([send.status, send.body.error], [409, RELAY_BUSY_TEXT]);
  assert.strictEqual(revert.status, 200, JSON.stringify(revert.body));
  assert.deepStrictEqual([await baseModes(store), await workingMode(store)], [[255], 255], 'the revert undid the conversion');
  const next = await call('POST', `${G}/send`, { cookie, body: { confirm: true } });
  assert.strictEqual(next.status, 202, JSON.stringify(next.body));
  assert.strictEqual((await endedJob(call, cookie, G)).state, 'done');
  assert.deepStrictEqual([await baseModes(store), (await dk.cacheStatus(store, phone)).edited], [[255], false]);
  assert.deepStrictEqual(residentOn(boardBuffers(board), '101').cards, ['00504', '00777']);
}));

test('server: a History revert of an entry with a whole-file patch (as written before 2026-11-12) is refused while a send uploads', { timeout: 60000 }, withServer(async ({ store, call, dks }) => {
  const { phone, G, cookie } = await gateWithUnsentCard(store, call, dks);
  // Before 2026-11-12 a change stored both whole names.bin files where the size changed; the same size here, so that
  // only the whole patch makes the revert replace the file.
  const names = (await working(store)).names;
  const pack = (buf) => zlib.deflateRawSync(buf).toString('base64');
  const was = dk.applyGateSettings(names, { talkTime: '2:30' }).buffer;
  const event = await dk.addEvent(store, phone, { user: 'alice', action: 'change', summary: 'Changed gate settings',
    files: { 'names.bin': { whole: true, before: pack(was), after: pack(names) } } });
  let during = null;
  dks.onUpload(async () => {
    if (during) return;
    const before = await copyPrefsAndHistory(store, phone);
    const revert = await revertOf(call, cookie, G, event.id);
    during = { before, revert, after: await copyPrefsAndHistory(store, phone) };
  });
  let job;
  try {
    assert.strictEqual((await call('POST', `${G}/send`, { cookie, body: { confirm: true } })).status, 202);
    job = await endedJob(call, cookie, G);
  } finally { dks.onUpload(null); }
  assert.ok(during, 'the revert ran during the upload');
  assert.deepStrictEqual([during.revert.status, during.revert.body.error], [409, REVERT_RUNNING_TEXT]);
  assert.deepStrictEqual(during.after, during.before, 'no working-copy, prefs or History change');
  assert.deepStrictEqual([job.state, job.error ?? null], ['done', null], JSON.stringify(job.log));
}));

// A gate of alice's with card 00777 unsent, the resident portal on with auto-send of visibility changes, and unit 101's
// resident signed in; and a scheduled send for the gate.
async function portalGateWithUnsentCard(store, call, dks) {
  const gate = await gateWithUnsentCard(store, call, dks);
  const { phone, G, cookie } = gate;
  const portal = { residentPortal: { enabled: true, autoSendVisibility: true }, alerts: { extraRecipients: [{ email: 'ops@example.com', categories: ['residentChanges'] }] } };
  assert.strictEqual((await call('PUT', `${G}/prefs`, { cookie, body: portal })).status, 200);
  const bound = await call('PUT', `${G}/residents/101`, { cookie, body: { email: 'unit101@unit.test', portalEnabled: true } });
  assert.strictEqual(bound.status, 200, JSON.stringify(bound.body));
  await dk.acceptInvite(store, bound.body.portal.inviteUsername, PW);
  const resCookie = await signIn(call, 'unit101@unit.test', PW);
  const sch = await dk.saveSchedule(store, phone, 'alice', { days: [0, 1, 2, 3, 4, 5, 6], time: '23:59', actions: ['send'], enabled: true });
  return { ...gate, resCookie, sch, hide: () => call('POST', `/api/portal/gates/${phone}/visibility`, { cookie: resCookie, body: { hidden: true } }) };
}
// The schedule's run once it has finished (its lastRun is set).
async function finishedRun(store, phone, id) {
  for (const deadline = Date.now() + 20_000; Date.now() < deadline;) {
    const run = await dk.getSchedule(store, phone, id);
    if (run?.lastRun) return run;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('the scheduled run did not finish');
}
const sendEventCount = async (store, phone) => (await dk.listHistory(store, phone)).filter((e) => e.action === 'send').length;

test('server: a scheduled send claims the gate itself while it is prepared: a pull is refused meanwhile, and the send ends done', { timeout: 60000 }, withServer(async ({ store, call, dks }) => {
  const { phone, G, cookie, board, sch } = await portalGateWithUnsentCard(store, call, dks);
  // The scheduled send waits at the first query after it loaded the files to send (its status read is the first load).
  const held = holdAfterLoads(store, 2);
  try {
    assert.strictEqual((await call('POST', `${G}/schedules/${sch.id}/run`, { cookie, body: {} })).status, 202);
    await held.atQuery;
    assert.notStrictEqual((await call('GET', `${G}/job`, { cookie })).body.state, 'running', 'no other request runs on the gate');
    const pull = await call('POST', `${G}/pull`, { cookie, body: { what: 'residents' } });
    assert.deepStrictEqual([pull.status, pull.body.error], [409, SEND_STARTING_TEXT]);
    const before = await copyAndHistory(store, phone);
    const reset = await call('DELETE', `${G}/working-copy`, { cookie });
    assert.deepStrictEqual([reset.status, reset.body.error], [409, SEND_RUNNING_TEXT]);
    assert.deepStrictEqual(await copyAndHistory(store, phone), before, 'no working-copy write and no History event');
    held.release();
  } finally {
    held.release();
    held.restore();
  }
  const run = await finishedRun(store, phone, sch.id);
  assert.deepStrictEqual([run.lastResult, run.lastError], ['done', null]);
  assert.strictEqual((await call('GET', `${G}/job`, { cookie })).body.what, 'send');
  assert.deepStrictEqual(residentOn(boardBuffers(board), '101').cards, ['00504', '00777']);
}));

test('server: a portal auto-send claims the gate itself while it is prepared: a pull is refused meanwhile, and the send ends done', { timeout: 60000 }, withServer(async ({ store, call, dks }) => {
  const { phone, G, cookie, board, hide } = await portalGateWithUnsentCard(store, call, dks);
  // The auto-send waits at the first query after it loaded the files to send (the portal's own read is the first load).
  const held = holdAfterLoads(store, 2);
  let hidden;
  try {
    const hiding = hide();
    await held.atQuery;
    assert.notStrictEqual((await call('GET', `${G}/job`, { cookie })).body.state, 'running', 'no other request runs on the gate');
    const pull = await call('POST', `${G}/pull`, { cookie, body: { what: 'residents' } });
    assert.deepStrictEqual([pull.status, pull.body.error], [409, SEND_STARTING_TEXT]);
    const before = await copyAndHistory(store, phone);
    const reset = await call('DELETE', `${G}/working-copy`, { cookie });
    assert.deepStrictEqual([reset.status, reset.body.error], [409, SEND_RUNNING_TEXT]);
    assert.deepStrictEqual(await copyAndHistory(store, phone), before, 'no working-copy write and no History event');
    held.release();
    hidden = await hiding;
  } finally {
    held.release();
    held.restore();
  }
  assert.deepStrictEqual([hidden.status, hidden.body.syncedToGate], [200, 'sending'], JSON.stringify(hidden.body));
  const job = await endedJob(call, cookie, G);
  assert.deepStrictEqual([job.what, job.state, job.error ?? null], ['send', 'done', null], JSON.stringify(job.log));
  assert.deepStrictEqual([residentOn(boardBuffers(board), '101').cards, residentOn(boardBuffers(board), '101').hidden], [['00504', '00777'], true]);
}));

test('server: a scheduled send whose gate record changed while it waited for the gate is skipped with a note, and nothing is sent', { timeout: 60000 }, withServer(async ({ app, store, call, dks }) => {
  const { phone, G, cookie, board, sch } = await portalGateWithUnsentCard(store, call, dks);
  const sent = { ...board };
  // The gate is held as a relay call holds it; the scheduled run reads the gate record, then the working copy's status
  // (its last query before it waits for the gate), and waits.
  const record = { ...(await dk.getGate(store, phone)), role: 'admin', actor: 'alice' };
  let finish;
  const holding = app.modules.jobs.withAccount(record, () => new Promise((resolve) => { finish = resolve; }));
  const query = store.db.query;
  try {
    const waiting = new Promise((resolve) => {
      store.db.query = async (sql, params) => {
        const result = await query.call(store.db, sql, params);
        if (/^SELECT key, value FROM gate_settings WHERE phone = \$1$/.test(sql)) setImmediate(resolve);
        return result;
      };
    });
    assert.strictEqual((await call('POST', `${G}/schedules/${sch.id}/run`, { cookie, body: {} })).status, 202);
    await waiting;
    store.db.query = query;
    await dk.updateGateLogin(store, phone, { masterCode: '9999' });
  } finally {
    store.db.query = query;
    finish();
    await holding;
  }
  const run = await finishedRun(store, phone, sch.id);
  assert.deepStrictEqual([run.lastResult, run.lastError], ['done', 'Send skipped: the gate\'s connection or board profile changed while the schedule ran']);
  assert.strictEqual(await sendEventCount(store, phone), 0);
  assert.notStrictEqual((await call('GET', `${G}/job`, { cookie })).body.what, 'send');
  assert.ok(['names.bin', 'phone.bin', 'cards.bin'].every((name) => board[name] === sent[name]), 'nothing reached the board');
}));

test('server: a portal auto-send given the gate record before a Gate login save changed it starts no send, and the admins are emailed', { timeout: 60000 }, withServer(async ({ store, call, dks }) => {
  const { phone, G, cookie, board, hide } = await portalGateWithUnsentCard(store, call, dks);
  const sent = { ...board };
  const emails = async () => (await dk.listEmails(store, { phone })).filter((e) => e.subject.includes('Resident updated directory visibility')).map((e) => e.to);
  assert.deepStrictEqual(await emails(), []);
  // The master code is saved right after the portal request has read the gate.
  const gateRead = /^SELECT \* FROM managed_gates WHERE phone = \$1 AND verified = true$/;
  const query = store.db.query;
  let armed = true;
  store.db.query = async (sql, params) => {
    if (armed && gateRead.test(sql)) {
      armed = false;
      const result = await query.call(store.db, sql, params);
      await dk.updateGateLogin(store, phone, { masterCode: '9999' });
      return result;
    }
    return query.call(store.db, sql, params);
  };
  let hidden;
  try { hidden = await hide(); } finally { store.db.query = query; }
  assert.deepStrictEqual([hidden.status, hidden.body.syncedToGate], [200, false], JSON.stringify(hidden.body));
  assert.notStrictEqual((await call('GET', `${G}/job`, { cookie })).body.what, 'send');
  assert.strictEqual(await sendEventCount(store, phone), 0);
  assert.ok(['names.bin', 'phone.bin', 'cards.bin'].every((name) => board[name] === sent[name]), 'nothing reached the board');
  assert.deepStrictEqual(await emails(), ['ops@example.com']);
}, { email: { from: 'noreply@example.com' } }, { mailer: { sendMail: async () => ({ messageId: 'test' }) } }));

test('server: edits saved while a send uploads that put the working copy back at the base exactly stay unsent after the send, and the working copy is not refreshed to the board', { timeout: 60000 }, withServer(async ({ store, call, dks }) => {
  const { phone, G, cookie, board } = await gateWithUnsentCard(store, call, dks);
  // A first send makes the base exactly what the app builds, so that an edit undone by hand gives the base's bytes back.
  assert.strictEqual((await call('POST', `${G}/send`, { cookie, body: { confirm: true } })).status, 202);
  assert.strictEqual((await endedJob(call, cookie, G)).state, 'done');
  assert.strictEqual((await dk.cacheStatus(store, phone)).edited, false);
  assert.strictEqual((await call('PUT', `${G}/residents/102`, { cookie, body: { entryCode: '4321' } })).status, 200);
  let backAtBase = null;
  dks.onUpload(async () => {
    if (backAtBase !== null) return;
    assert.strictEqual((await call('PUT', `${G}/residents/102`, { cookie, body: { entryCode: '5678' } })).status, 200);
    backAtBase = !(await dk.cacheStatus(store, phone)).edited;
  });
  let job;
  try {
    assert.strictEqual((await call('POST', `${G}/send`, { cookie, body: { confirm: true } })).status, 202);
    job = await endedJob(call, cookie, G);
  } finally { dks.onUpload(null); }
  assert.strictEqual(backAtBase, true, 'the working copy was back at the base\'s bytes when the check pull landed');
  assert.deepStrictEqual([job.state, job.error ?? null], ['done', null], JSON.stringify(job.log));
  assert.strictEqual(residentOn(boardBuffers(board), '102').entryCode, '4321', 'the board took the send');
  assert.strictEqual(residentOn(await baseBoard(store), '102').entryCode, '4321', 'the base is what the board holds');
  assert.strictEqual(residentOn(await working(store), '102').entryCode, '5678');
  assert.strictEqual((await dk.cacheStatus(store, phone)).edited, true);
  assert.deepStrictEqual((await call('GET', `${G}/send`, { cookie })).body.changes.map((row) => row.label), ['Vendor 102 (ACME Deliveries)']);
  assert.strictEqual(pullLine(job), 'Working copy updated from this pull: 0 changes from the gate taken, 1 unsent change kept on top', JSON.stringify(job.log));
}));
