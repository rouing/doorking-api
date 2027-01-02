// Run with: node --test test/gate-cache.test.ts
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import * as dk from '../index.ts';
import { helpPage, markdownToHtml } from '../src/markdown.ts';
import { loadData } from '../web/editing.ts';
import {
  getGateState,
  gateStateCounts,
  txHistoryCount,
  withStore,
  T1,
  PW,
  NEW_PW,
  GATE_A,
  T2,
  syntheticGate,
  PHONE,
  seedGate,
  pullInto,
  withPull,
  working,
  saveWorking,
  setTalkTime,
  MAP_SIZE,
  fullGate,
  shortTenGate,
  baseBoard,
  rcv,
} from './helpers/gate-cache-harness.ts';
import { must } from './helpers/assert.ts';

interface HttpErr extends Error {
  status?: number;
}
const isErr = (e: unknown): e is HttpErr => e instanceof Error;

test('diffBuffers records changed byte runs and marks length changes as whole', () => {
  const before = Buffer.alloc(64, 0x20);
  const after = Buffer.from(before);
  after.write('Smith', 10, 'latin1');
  const patch = dk.diffBuffers(before, after);
  assert.ok(!patch.whole);
  assert.strictEqual(patch.runs.length, 1);
  const whole = dk.diffBuffers(before, Buffer.alloc(80, 0x20));
  assert.ok(whole.whole);
});

test('help page: the user guide renders, every "#section" link has its heading, text is escaped', () => {
  const html = helpPage(
    fs.readFileSync(path.join(import.meta.dirname, '..', 'docs', 'MANUAL.md'), 'utf8'),
  );
  const ids = new Set([...html.matchAll(/ id="([^"]+)"/g)].map((m) => m[1]));
  const links = [...html.matchAll(/href="#([^"]+)"/g)].map((m) => m[1]);
  assert.ok(links.length > 10);
  assert.deepStrictEqual(
    links.filter((l) => !ids.has(l)),
    [],
  );
  assert.ok(html.includes('<table>') && html.includes('<blockquote>') && html.includes('<ol>'));
  assert.strictEqual(
    markdownToHtml('hi <script>x</script> **b** `<c>`'),
    '<p>hi &lt;script&gt;x&lt;/script&gt; <strong>b</strong> <code>&lt;c&gt;</code></p>',
  );
  assert.strictEqual(markdownToHtml('[x](javascript:alert(1))'), '<p>[x](javascript:alert(1))</p>'); // only #… and http(s) links
  assert.strictEqual(
    markdownToHtml('![x](javascript:alert(1))'),
    '<p>![x](javascript:alert(1))</p>',
  ); // no javascript: images
  assert.strictEqual(
    markdownToHtml('- one\n  more\n- two').replace(/\s+/g, ' '),
    '<ul> <li>one more</li> <li>two</li> </ul>',
  );
});
test(
  'ensureCache makes a working copy from the pull: files stored encrypted, the working copy as values',
  withPull(async (store) => {
    const status = await dk.ensureCache(store, PHONE);
    assert.deepStrictEqual([status.exists, status.edited, status.conflicts], [true, false, []]);
    const pulled = syntheticGate();
    const w = await working(store);
    for (const n of ['names', 'phone', 'cards'] as const)
      assert.ok(w[n].equals(pulled[n]), `${n}.bin is built back exactly`);
    const raw = must(
      await dk.one<{ data: Buffer }>(
        store,
        "SELECT data FROM gate_files WHERE copy = 'base' AND name = 'names.bin'",
      ),
    ).data;
    assert.ok(!raw.includes(Buffer.from('Smith, J')), 'stored encrypted');
    assert.strictEqual(
      must(
        await dk.one<{ n: number }>(
          store,
          "SELECT COUNT(*) AS n FROM gate_files WHERE copy = 'working'",
        ),
      ).n,
      0,
    );
    assert.deepStrictEqual(await gateStateCounts(store, PHONE), {
      gate_residents: 3,
      gate_cards: 2,
      gate_settings: dk.GATE_SETTING_FIELDS.length - 1,
    });
  }),
);

test(
  'ensureCache returns 404 for a registered gate without a pull',
  withStore(async (store) => {
    await seedGate(store);
    await assert.rejects(dk.ensureCache(store, PHONE), {
      status: 404,
      message: 'No resident files yet. Pull residents from the gate.',
    });
  }),
);

test(
  'an edit is stored as values; the files and change map are built from base + values',
  withPull(async (store) => {
    await dk.ensureCache(store, PHONE);
    assert.deepStrictEqual(await setTalkTime(store, '2:30'), { changedBlocks: [0] });
    const map = must(await dk.cacheFileData(store, PHONE, 'names.map'));
    assert.strictEqual(map.length, MAP_SIZE);
    assert.deepStrictEqual(
      [...map.keys()].filter((i) => map[i]),
      [0],
    );
    assert.strictEqual(
      must(
        await dk.one<{ value: string }>(
          store,
          "SELECT value FROM gate_settings WHERE key = 'talkTime'",
        ),
      ).value,
      '2:30',
    );
    assert.ok(
      must(must(await dk.readBaseFiles(store, PHONE)).files['names.bin']).equals(
        syntheticGate().names,
      ),
      "the gate's copy is unchanged",
    );
    assert.strictEqual((await dk.cacheStatus(store, PHONE)).edited, true);
  }),
);

test(
  'resident edits, adds, deletes and removed codes are stored as values and rebuild exactly',
  withPull(async (store) => {
    await dk.ensureCache(store, PHONE);
    let b = dk.applyResidentEdit(await working(store), {
      directoryCode: '101',
      name: 'Smith, Joan',
      entryCode: '4711',
      cards: ['00508', '12001'],
    });
    await saveWorking(store, b);
    b = dk.addEntry(await working(store), {
      directoryCode: '105',
      name: 'Adams, A',
      phone: '5551234',
      areaCode: '512',
    });
    await saveWorking(store, b);
    b = dk.removeDirectoryCode(dk.deleteResident(await working(store), '102'), '103');
    await saveWorking(store, b);
    const w = await working(store);
    assert.ok(w.names.equals(b.names) && w.phone.equals(b.phone) && w.cards.equals(b.cards));
    const res = (
      await store.db.query(
        'SELECT directory_code, name, type, entry_code, area_code FROM gate_residents ORDER BY directory_code',
      )
    ).rows;
    assert.deepStrictEqual(res, [
      {
        directory_code: '101',
        name: 'Smith, Joan',
        type: 'Resident',
        entry_code: '4711',
        area_code: '',
      },
      { directory_code: '102', name: '', type: 'Resident', entry_code: '', area_code: '' },
      {
        directory_code: '105',
        name: 'Adams, A',
        type: 'Resident',
        entry_code: '',
        area_code: '512',
      },
    ]);
    assert.deepStrictEqual(
      (
        await dk.all<{ card_number: string }>(
          store,
          'SELECT card_number FROM gate_cards ORDER BY slot',
        )
      ).map((r) => r.card_number),
      ['12001', '00508', '20001'],
    );
  }),
);

test(
  'a new code added after a rename keeps its place, and a digit-count decrease wipes the directory',
  withPull(async (store) => {
    await dk.ensureCache(store, PHONE);
    await saveWorking(
      store,
      dk.applyResidentEdit(await working(store), { directoryCode: '101', name: 'Zed, Smith' }),
    );
    const added = dk.addEntry(await working(store), { directoryCode: '104', name: 'Moore, M' });
    await saveWorking(store, added);
    assert.ok((await working(store)).names.equals(added.names));
    const wiped = dk.convertDirDigits(await working(store), 2);
    await saveWorking(store, wiped);
    const w = await working(store);
    assert.ok(w.names.equals(wiped.names) && w.phone.equals(wiped.phone));
    assert.strictEqual(
      must(await dk.one<{ n: number }>(store, 'SELECT COUNT(*) AS n FROM gate_residents')).n,
      0,
    );
  }),
);

test(
  'an edit that the values cannot describe is refused, and nothing is saved',
  withPull(async (store) => {
    await dk.ensureCache(store, PHONE);
    const names = Buffer.from((await working(store)).names);
    names[0x2000] = (names[0x2000] ?? 0) ^ 0xff; // free space after the directory: no value describes it
    await assert.rejects(
      () => dk.writeCacheFile(store, PHONE, 'names.bin', names, 255),
      (e) => isErr(e) && e.status === 409 && /can't be stored/.test(e.message),
    );
    assert.strictEqual((await dk.cacheStatus(store, PHONE)).edited, false);
    await assert.rejects(
      () => dk.writeCacheFile(store, PHONE, 'names.bin', Buffer.alloc(100), 255),
      /must stay 64000 bytes/,
    );
    await assert.rejects(
      () => dk.writeCacheFile(store, PHONE, 'rcv_out.bin', Buffer.alloc(100), 255),
      (e) => isErr(e) && e.status === 404,
    );
  }),
);

test(
  'editing is locked when the pull fails the round-trip check',
  withStore(async (store) => {
    const gate = syntheticGate();
    gate.names[0xf94 + 15] = 0x21; // vendor entry with shown bit set: fails round-trip
    await pullInto(store, gate);
    await dk.ensureCache(store, PHONE);
    await assert.rejects(
      () => setTalkTime(store, '2:30'),
      (e) => isErr(e) && e.status === 409 && /locked/.test(e.message),
    );
  }),
);

test(
  'names.bin may switch area-code layout: a 63,104-byte base converted to 255 grows by 0x380',
  withStore(async (store) => {
    await pullInto(store, shortTenGate());
    const s1 = dk.convertAreaCodeMode(await working(store), 255);
    assert.strictEqual(s1.names.length, 64000);
    await saveWorking(store, s1);
    assert.strictEqual((await working(store)).names.length, 64000);
    assert.strictEqual(
      must(await dk.cacheFileData(store, PHONE, 'names.map')).length,
      Math.ceil(64000 / 128),
    );
    assert.ok(must((await dk.prepareSend(store, PHONE)).changedBlocks['names.bin']).length > 0);
    // A 64,000-byte image converted to 10 area codes keeps its length.
    assert.strictEqual(dk.convertAreaCodeMode(syntheticGate(), 10).names.length, 64000);
  }),
);

test(
  "a residents pull updates the working copy at once, with unsent changes kept on top of the gate's",
  withStore(async (store) => {
    assert.strictEqual((await pullInto(store)).outcome, 'new');
    assert.strictEqual((await pullInto(store)).outcome, 'unchanged');
    const g1 = dk.applyResidentEdit(syntheticGate(), { directoryCode: '101', name: 'Smith, Jo' });
    assert.strictEqual((await pullInto(store, g1)).outcome, 'refreshed'); // no unsent changes: the working copy is the pull
    assert.ok((await working(store)).names.equals(g1.names));
    // Unsent here: talk time and 102's phone. Meanwhile at the gate: the outside line digit and 101's name.
    await setTalkTime(store, '2:30');
    await saveWorking(
      store,
      dk.applyResidentEdit(await working(store), { directoryCode: '102', phone: '5550142' }),
    );
    const g2 = dk.applyResidentEdit(g1, { directoryCode: '101', name: 'Smith, John' });
    g2.names[0x1d] = 9;
    const r = await pullInto(store, g2);
    assert.deepStrictEqual(
      [r.outcome, r.kept, r.fromGate, r.conflicts, r.notKept, r.status.conflicts],
      ['rebased', 2, 2, [], [], []],
    );
    const w = dk.decodeWorking(await working(store));
    assert.deepStrictEqual([w.settings.talkTime, w.settings.outsideLineDigit], ['2:30', '9']);
    const res = (code: string) => must(w.residents.find((x) => x.directoryCode === code));
    assert.deepStrictEqual(
      [res('101').name, res('102').phone],
      [
        'Smith, John',
        must(
          dk.decodeWorking(dk.applyResidentEdit(g2, { directoryCode: '102', phone: '5550142' }))
            .residents[1],
        ).phone,
      ],
    );
    // The gate's copy is the pull, and only the unsent changes differ from it.
    assert.ok(must(must(await dk.readBaseFiles(store, PHONE)).files['names.bin']).equals(g2.names));
    const unsent = must(dk.diffStates(dk.decodeWorking(g2), w));
    assert.deepStrictEqual(
      [Object.keys(must(unsent.residents)), Object.keys(must(unsent.settings))],
      [['102'], ['talkTime']],
    );
    // After a send the gate confirmed, nothing is unsent.
    await dk.replaceBase(store, PHONE, (await dk.prepareSend(store, PHONE)).files, 255);
    assert.deepStrictEqual(
      [
        (await dk.cacheStatus(store, PHONE)).edited,
        must(must(await dk.readBaseFiles(store, PHONE)).files['names.bin']).equals(g2.names),
      ],
      [false, false],
    );
  }),
);

test(
  'an item changed differently at the gate and here is a conflict: the change here is kept until decided, sends wait',
  withPull(async (store) => {
    await setTalkTime(store, '2:30');
    await saveWorking(
      store,
      dk.applyResidentEdit(await working(store), { directoryCode: '101', name: 'Smith, Jane' }),
    );
    const g = dk.applyResidentEdit(syntheticGate(), { directoryCode: '101', name: 'Smith, Joan' });
    g.names[0x10] = 90; // talk time 1:30 at the gate
    const r = await pullInto(store, g);
    assert.deepStrictEqual(
      [r.outcome, r.kept, r.conflicts.map((c) => c.label)],
      ['rebased', 2, ['Directory code 101 (Smith, Jane)', 'Talk time (m:ss)']],
    );
    assert.deepStrictEqual(
      r.status.conflicts.map((c) => [c.kind, c.key, c.gate, c.mine]),
      [
        ['resident', '101', 'Name "Smith, Joan"', 'Name "Smith, Jane"'],
        ['setting', 'talkTime', '"1:30"', '"2:30"'],
      ],
    );
    await assert.rejects(
      () => dk.prepareSend(store, PHONE),
      (e: unknown) => isErr(e) && e.status === 409 && /2 conflict/.test(e.message),
    );
    assert.strictEqual((await pullInto(store, g)).outcome, 'unchanged');
    assert.strictEqual((await dk.cacheStatus(store, PHONE)).conflicts.length, 2); // still to decide
    let st = await dk.resolveConflict(store, PHONE, {
      kind: 'setting',
      key: 'talkTime',
      choice: 'gate',
    });
    assert.deepStrictEqual(
      st.conflicts.map((c) => c.key),
      ['101'],
    );
    assert.strictEqual(dk.decodeWorking(await working(store)).settings.talkTime, '1:30');
    st = await dk.resolveConflict(store, PHONE, { kind: 'resident', key: '101', choice: 'mine' });
    assert.deepStrictEqual(st.conflicts, []);
    assert.strictEqual(
      must(dk.decodeWorking(await working(store)).residents.find((x) => x.directoryCode === '101'))
        .name,
      'Smith, Jane',
    );
    assert.ok(must((await dk.prepareSend(store, PHONE)).changedBlocks['names.bin']).length);
    await assert.rejects(
      () => dk.resolveConflict(store, PHONE, { kind: 'resident', key: '101', choice: 'mine' }),
      (e: unknown) => isErr(e) && e.status === 404,
    );
    await assert.rejects(
      () => dk.resolveConflict(store, PHONE, { kind: 'resident', key: '101', choice: 'both' }),
      (e: unknown) => isErr(e) && e.status === 400,
    );
  }),
);

test(
  "a resident removed at the gate but changed here is a conflict; taking the gate's removes it",
  withPull(async (store) => {
    await saveWorking(
      store,
      dk.applyResidentEdit(await working(store), { directoryCode: '102', entryCode: '4321' }),
    );
    const r = await pullInto(store, dk.removeDirectoryCode(syntheticGate(), '102'));
    assert.deepStrictEqual(
      r.status.conflicts.map((c) => [c.key, c.gate, c.mine]),
      [['102', 'removed', 'ACME Deliveries']],
    );
    await dk.resolveConflict(store, PHONE, { kind: 'resident', key: '102', choice: 'gate' });
    assert.deepStrictEqual(
      dk.decodeWorking(await working(store)).residents.map((x) => x.directoryCode),
      ['101', '103'],
    );
    assert.strictEqual((await dk.cacheStatus(store, PHONE)).edited, false);
  }),
);

test(
  "a layout change drops unsent changes; a change the files can't take is reported and left out",
  withPull(async (store) => {
    await setTalkTime(store, '2:30');
    const r = await pullInto(store, dk.convertDirDigits(syntheticGate(), 4));
    assert.deepStrictEqual(
      [r.outcome, must(r.dropped).count, (await dk.cacheStatus(store, PHONE)).edited],
      ['dropped', 1, false],
    );
    assert.match(must(r.dropped).reason, /digits/);
    // Here a new code 1104 gets entry code 9999; at the gate someone else (1105) got 9999 meanwhile.
    const base = await working(store);
    await saveWorking(
      store,
      dk.addEntry(base, { directoryCode: '1104', name: 'New, Person', entryCode: '9999' }),
    );
    const g = dk.addEntry(base, { directoryCode: '1105', name: 'Gate, Added', entryCode: '9999' });
    const r2 = await pullInto(store, g);
    assert.deepStrictEqual(
      [r2.outcome, r2.kept, r2.notKept.map((n) => n.label)],
      ['rebased', 0, ['Directory code 1104 (New, Person)']],
    );
    assert.match(must(r2.notKept[0]).error, /9999/);
    assert.ok((await working(store)).names.equals(g.names));
  }),
);

test(
  'a layout change counts as dropped only the unsent changes the gate does not hold',
  withPull(async (store) => {
    // A card added to 101 and 102 renamed; the gate, now in 10 area-code mode, renamed 102 the same way.
    const edited = dk.applyResidentEdit(
      dk.applyResidentEdit(await working(store), {
        directoryCode: '101',
        cards: ['00508', '00777'],
      }),
      { directoryCode: '102', name: 'ACME Freight' },
    );
    await saveWorking(store, edited);
    const renamed = dk.applyResidentEdit(syntheticGate(), {
      directoryCode: '102',
      name: 'ACME Freight',
    });
    const r = await pullInto(store, dk.convertAreaCodeMode(renamed, 10));
    assert.deepStrictEqual(
      [r.outcome, must(r.dropped).count, r.status.edited],
      ['dropped', 1, false],
    );
    // A removed entry stays a dropped change when the gate's directory code digits changed (its codes are other ones).
    await dk.resetCache(store, PHONE);
    await saveWorking(
      store,
      dk.removeDirectoryCode(dk.deleteResident(await working(store), '102'), '102'),
    );
    const digits = await pullInto(store, dk.convertDirDigits(syntheticGate(), 4));
    assert.deepStrictEqual([digits.outcome, must(digits.dropped).count], ['dropped', 1]);
  }),
);

test(
  'resetCache replaces saved edits with the last pull',
  withPull(async (store) => {
    await dk.ensureCache(store, PHONE);
    await setTalkTime(store, '2:30');
    const status = await dk.resetCache(store, PHONE);
    assert.deepStrictEqual([status.edited, status.conflicts], [false, []]);
    assert.ok((await working(store)).names.equals(syntheticGate().names));
    assert.ok(
      must(await dk.cacheFileData(store, PHONE, 'names.map')).equals(Buffer.alloc(MAP_SIZE)),
    );
  }),
);

test(
  'resetCache drops the working copy when a gate file is missing',
  withPull(async (store) => {
    await dk.ensureCache(store, PHONE);
    await store.db.query("DELETE FROM gate_files WHERE copy = 'base' AND name = 'cards.bin'");
    const status = await dk.resetCache(store, PHONE);
    assert.strictEqual(must(status.files.find((f) => f.name === 'cards.bin')).cached, false);
    assert.strictEqual(await dk.cacheFileData(store, PHONE, 'cards.bin'), null);
  }),
);

test(
  'cacheFileData only serves working-copy .bin and .map files',
  withPull(async (store) => {
    await dk.ensureCache(store, PHONE);
    assert.ok(await dk.cacheFileData(store, PHONE, 'names.bin'));
    assert.ok(await dk.cacheFileData(store, PHONE, 'phone.map'));
    for (const name of ['../names.bin', 'base/names.bin', 'rcv_out.bin', 'ACCOUNT.DAT', '']) {
      assert.strictEqual(await dk.cacheFileData(store, PHONE, name), null);
    }
  }),
);

test(
  'prepareSend returns every file with its .map and the changed blocks',
  withPull(async (store) => {
    await dk.ensureCache(store, PHONE);
    await dk.writeCacheFile(
      store,
      PHONE,
      'names.bin',
      dk.applyGateSettings((await working(store)).names, { displayLine1: 'Welcome' }).buffer,
      255,
    );
    const { files, maps, changedBlocks } = await dk.prepareSend(store, PHONE);
    assert.deepStrictEqual(Object.keys(files).sort(), [...dk.CACHE_FILES].sort());
    assert.deepStrictEqual(changedBlocks, { 'names.bin': [3], 'phone.bin': [], 'cards.bin': [] });
    assert.strictEqual(must(maps['names.bin'])[3], 1);
    assert.ok(must(files['names.bin']).equals((await working(store)).names));
  }),
);

test(
  'prepareSend refuses when nothing changed, files are missing, or conflicts wait',
  withPull(async (store) => {
    await dk.ensureCache(store, PHONE);
    await assert.rejects(
      () => dk.prepareSend(store, PHONE),
      (e: unknown) => isErr(e) && e.status === 409 && /no changes/.test(e.message),
    );
    await setTalkTime(store, '2:30');
    const newer = syntheticGate();
    newer.names[0x10] = 90;
    await pullInto(store, newer);
    await assert.rejects(
      () => dk.prepareSend(store, PHONE),
      (e: unknown) => isErr(e) && e.status === 409 && /conflict/.test(e.message),
    );
    await store.db.query("DELETE FROM gate_files WHERE copy = 'base' AND name = 'cards.bin'");
    await dk.resetCache(store, PHONE);
    await assert.rejects(
      () => dk.prepareSend(store, PHONE),
      (e: unknown) => isErr(e) && e.status === 409 && /missing files/.test(e.message),
    );
  }),
);

test(
  'tidied edits save to the working copy and are what a send writes',
  withPull(async (store) => {
    await dk.ensureCache(store, PHONE);
    // Fill the empty 103 with a name that sorts first, move card 508 to it, and give it an area code.
    let b = dk.applyResidentEdit(await working(store), { directoryCode: '101', cards: [] });
    b = dk.tidyBoard(
      dk.applyResidentEdit(b, {
        directoryCode: '103',
        name: 'Adams, A',
        cards: ['508', '7'],
        areaCode: '214',
        phone: '5550100',
      }),
    );
    await saveWorking(store, b);
    const w = await working(store);
    assert.ok(w.names.equals(b.names) && w.cards.equals(b.cards) && w.phone.equals(b.phone));
    assert.deepStrictEqual(
      dk.parseNamesBin(w.names, w.areaCodeMode).directory.map((e) => e.directoryCode),
      ['103', '101', '102'],
    );
    assert.deepStrictEqual(
      [0, 4, 8, 12].map((o) => w.cards.subarray(o, o + 4).toString('hex')),
      ['0007f103', '01fcf103', '4e21ffff', 'ffffffff'],
    );
    const sent = (await dk.prepareSend(store, PHONE)).files;
    assert.ok(must(sent['names.bin']).equals(b.names) && must(sent['cards.bin']).equals(b.cards));
  }),
);

test(
  'after a send, an edit saved while it ran is kept on top of the check pull',
  withPull(async (store) => {
    await dk.ensureCache(store, PHONE);
    await saveWorking(
      store,
      dk.applyResidentEdit(await working(store), { directoryCode: '101', name: 'Smith, Joan' }),
    );
    const sent = (await dk.prepareSend(store, PHONE)).files;
    await saveWorking(
      store,
      dk.applyResidentEdit(await working(store), { directoryCode: '102', entryCode: '4321' }),
    ); // during the send
    const pulled = { ...sent }; // the gate now holds what was sent
    assert.strictEqual((await dk.verifySend(store, PHONE, pulled, sent)).matches, true);
    assert.strictEqual((await dk.verifySend(store, PHONE, sent)).matches, false); // the working copy moved on
    const r = await dk.acceptSentPull(store, PHONE, pulled, 255, sent, 255);
    assert.deepStrictEqual([must(r).outcome, must(r).kept, must(r).conflicts], ['rebased', 1, []]);
    const rows = dk.residentRows(await working(store)).rows;
    assert.deepStrictEqual(
      [
        must(rows.find((x) => x.directoryCode === '101')).name,
        must(rows.find((x) => x.directoryCode === '102')).entryCode,
      ],
      ['Smith, Joan', '4321'],
    );
    assert.ok(
      must(must(await dk.readBaseFiles(store, PHONE)).files['names.bin']).equals(
        must(sent['names.bin']),
      ),
    );
  }),
);

// A send of card 00777 added to 101, the given edits saved while it runs, and the check pull holding what was sent.
async function sendCardWithLaterEdits(
  store: dk.Store,
  ...later: Array<(b: dk.BoardBuffers) => dk.BoardBuffers>
) {
  await dk.ensureCache(store, PHONE);
  await saveWorking(
    store,
    dk.tidyBoard(
      dk.applyResidentEdit(await working(store), {
        directoryCode: '101',
        cards: ['00508', '00777'],
      }),
    ),
  );
  const sent = await dk.prepareSend(store, PHONE);
  for (const edit of later) await saveWorking(store, edit(await working(store)));
  return dk.acceptSentPull(store, PHONE, { ...sent.storedFiles }, 255, sent.storedFiles, sent.mode);
}
const cardsOf101 = (b: dk.BoardBuffers) =>
  must(dk.residentRows(b).rows.find((r) => r.directoryCode === '101')).cards;
const withoutCard777 = (b: dk.BoardBuffers) =>
  dk.tidyBoard(dk.applyResidentEdit(b, { directoryCode: '101', cards: ['00508'] }));
const newEntryCode102 = (b: dk.BoardBuffers) =>
  dk.applyResidentEdit(b, { directoryCode: '102', entryCode: '4321' });
// The unsent changes as GET /send lists them: rows of the working copy against the base.
async function unsentRows(store: dk.Store) {
  const adapter = dk.getFamilyAdapter('series30');
  const files = await dk.readCacheFiles(store, PHONE);
  return adapter.directory
    .changeDetails(
      dk.extractFiles(adapter, files, 'base'),
      dk.extractMode(adapter, files, 'base'),
      dk.extractFiles(adapter, files, 'data'),
      dk.extractMode(adapter, files, 'data'),
    )
    .map((row) => row.label);
}

test(
  'after a send, an edit saved while it ran that puts a sent item back stays an unsent change',
  withPull(async (store) => {
    const r = await sendCardWithLaterEdits(store, withoutCard777);
    assert.deepStrictEqual([r?.outcome, r?.kept, r?.fromGate, r?.conflicts], ['rebased', 1, 0, []]);
    assert.deepStrictEqual(cardsOf101(await working(store)), ['00508']);
    assert.deepStrictEqual(
      cardsOf101(await baseBoard(store)),
      ['00508', '00777'],
      'the base is what the board holds',
    );
    assert.deepStrictEqual(await unsentRows(store), ['Resident 101 (Smith, J)']);
  }),
);

test(
  'after a send, a sent item put back and an unrelated edit saved while it ran both stay unsent',
  withPull(async (store) => {
    const r = await sendCardWithLaterEdits(store, withoutCard777, newEntryCode102);
    assert.deepStrictEqual([r?.outcome, r?.kept, r?.fromGate, r?.conflicts], ['rebased', 2, 0, []]);
    const w = await working(store);
    assert.deepStrictEqual(
      [
        cardsOf101(w),
        must(dk.residentRows(w).rows.find((x) => x.directoryCode === '102')).entryCode,
      ],
      [['00508'], '4321'],
    );
    assert.deepStrictEqual(cardsOf101(await baseBoard(store)), ['00508', '00777']);
    assert.deepStrictEqual(await unsentRows(store), [
      'Resident 101 (Smith, J)',
      'Vendor 102 (ACME Deliveries)',
    ]);
  }),
);

test(
  'after a send, an unrelated edit saved while it ran is the only unsent change, and nothing is taken from the gate',
  withPull(async (store) => {
    const r = await sendCardWithLaterEdits(store, newEntryCode102);
    assert.deepStrictEqual([r?.outcome, r?.kept, r?.fromGate, r?.conflicts], ['rebased', 1, 0, []]);
    const w = await working(store);
    assert.deepStrictEqual(
      [
        cardsOf101(w),
        must(dk.residentRows(w).rows.find((x) => x.directoryCode === '102')).entryCode,
      ],
      [['00508', '00777'], '4321'],
    );
    assert.deepStrictEqual(await unsentRows(store), ['Vendor 102 (ACME Deliveries)']);
  }),
);

// A send of card 00777 added to 101 and 102's entry code 4321, the given edits saved while it runs, and a check pull
// of what was sent changed by gate(); the check does not verify.
async function sendWithFailedCheck(
  store: dk.Store,
  gate: (b: dk.BoardBuffers) => dk.BoardBuffers,
  ...later: Array<(b: dk.BoardBuffers) => dk.BoardBuffers>
) {
  await dk.ensureCache(store, PHONE);
  await saveWorking(
    store,
    newEntryCode102(
      dk.tidyBoard(
        dk.applyResidentEdit(await working(store), {
          directoryCode: '101',
          cards: ['00508', '00777'],
        }),
      ),
    ),
  );
  const sent = await dk.prepareSend(store, PHONE);
  for (const edit of later) await saveWorking(store, edit(await working(store)));
  const board = gate(dk.toBoardBuffers(sent.storedFiles, sent.mode));
  return dk.applyPull(
    store,
    PHONE,
    { 'names.bin': board.names, 'phone.bin': board.phone, 'cards.bin': board.cards },
    255,
    new Date(),
    { files: sent.storedFiles, mode: sent.mode, verified: false },
  );
}
const entryCodeOf102 = (b: dk.BoardBuffers) =>
  must(dk.residentRows(b).rows.find((x) => x.directoryCode === '102')).entryCode;

test(
  'after a failed check, a sent change the board did not take and that was changed again during the send is one unsent change with the later value',
  withPull(async (store) => {
    const r = await sendWithFailedCheck(
      store,
      (b) => dk.applyResidentEdit(b, { directoryCode: '102', entryCode: '5678' }),
      (b) => dk.applyResidentEdit(b, { directoryCode: '102', entryCode: '9999' }),
    );
    assert.deepStrictEqual(
      [r.outcome, r.kept, r.fromGate, r.conflicts, r.notKept],
      ['rebased', 1, 0, [], []],
    );
    const w = await working(store);
    assert.deepStrictEqual([cardsOf101(w), entryCodeOf102(w)], [['00508', '00777'], '9999']);
    assert.strictEqual(
      entryCodeOf102(await baseBoard(store)),
      '5678',
      'the base is what the board holds',
    );
    assert.deepStrictEqual(await unsentRows(store), ['Vendor 102 (ACME Deliveries)']);
  }),
);

test(
  'after a failed check, a sent card the board did not take is reported as not kept when the gate filled every card slot meanwhile, and an edit saved during the send is kept',
  withPull(async (store) => {
    // The board kept its cards.bin, and another program filled every free slot with a card of no directory code.
    const filled = (b: dk.BoardBuffers) => {
      const cards = Buffer.from(syntheticGate().cards);
      for (let slot = 0; slot < cards.length / 4; slot++) {
        if (cards[slot * 4] !== 0xff) continue;
        const number = 20000 + slot;
        Buffer.from([number >> 8, number & 0xff, 0xff, 0xff]).copy(cards, slot * 4);
      }
      return { ...b, cards };
    };
    const r = await sendWithFailedCheck(store, filled, (b) =>
      dk.applyResidentEdit(b, { directoryCode: '102', entryCode: '9999' }),
    );
    assert.deepStrictEqual(
      [r.outcome, r.kept, r.conflicts, r.notKept.map((item) => [item.kind, item.key])],
      ['rebased', 1, [], [['card', '00777']]],
    );
    const w = await working(store);
    assert.deepStrictEqual([cardsOf101(w), entryCodeOf102(w)], [['00508'], '9999']);
    assert.ok(
      w.cards.equals((await baseBoard(store)).cards),
      "the working copy holds the gate's cards",
    );
    assert.deepStrictEqual(await unsentRows(store), ['Vendor 102 (ACME Deliveries)']);
  }),
);

test('a phone record whose directory code is not decimal is left out instead of breaking the gate', () => {
  const g = syntheticGate();
  Buffer.from([0x1a, 0x23, 0xff, 0xff, 0xff, 0xff, 0x99, 0x99, 0x01, 0xff]).copy(g.phone, 30);
  assert.deepStrictEqual(
    dk.residentRows(g).rows.map((r) => r.directoryCode),
    ['101', '102', '103'],
  );
  assert.strictEqual(dk.checkRoundTrip(g).ok, true); // its bytes are kept as they are
});

test('a new area code after an unsent area-code mode change rebuilds against the new table', () => {
  let base: dk.BoardBuffers = syntheticGate(); // 255 mode, table 805, 213 (now unused), 310
  base = dk.applyResidentEdit(base, { directoryCode: '101', areaCode: '805' });
  base = dk.applyResidentEdit(base, { directoryCode: '102', areaCode: '213', phone: '5550142' });
  base = dk.applyResidentEdit(base, { directoryCode: '102', areaCode: '310' });
  let work = dk.convertAreaCodeMode(base, 10);
  work = dk.tidyBoard(
    dk.applyResidentEdit(work, { directoryCode: '101', areaCode: '415' }, { areaCodeSlots: 10 }),
  );
  assert.deepStrictEqual(dk.parseNamesBin(work.names, work.areaCodeMode).areaCodes, [
    '805',
    '310',
    '415',
  ]);
  assert.deepStrictEqual(dk.fileDifferences(dk.buildFiles(base, dk.decodeWorking(work)), work), []);
});

test('entry codes swapped between residents rebuild without a duplicate error', () => {
  const g = syntheticGate();
  const w = dk.decodeWorking(g);
  const code = (c: string) => must(w.residents.find((r) => r.directoryCode === c));
  [code('101').entryCode, code('102').entryCode] = [code('102').entryCode, code('101').entryCode];
  const rows = dk.residentRows(dk.buildFiles(g, w)).rows;
  assert.deepStrictEqual(
    rows.slice(0, 2).map((r) => r.entryCode),
    ['5678', '1234'],
  );
});

test(
  'saveCacheFiles and readCache give the same files and status as the separate reads',
  withPull(async (store) => {
    const first = await dk.readCache(store, PHONE); // makes the working copy
    assert.deepStrictEqual(first.status, await dk.cacheStatus(store, PHONE));
    const edited = dk.applyResidentEdit(await working(store), {
      directoryCode: '101',
      name: 'Smith, Joan',
    });
    const saved = await dk.saveCacheFiles(
      store,
      PHONE,
      { 'names.bin': edited.names, 'phone.bin': edited.phone, 'cards.bin': edited.cards },
      edited.areaCodeMode,
    );
    const status = await dk.cacheStatus(store, PHONE);
    const blocksOf = (files: Awaited<ReturnType<typeof dk.cacheStatus>>['files']) =>
      files.map((f) => (f.cached ? f.changedBlocks : []));
    assert.deepStrictEqual(blocksOf(saved.status.files), blocksOf(status.files));
    assert.strictEqual(saved.status.edited, true);
    const again = await dk.readCache(store, PHONE);
    assert.ok(must(again.files['names.bin']).data.equals(edited.names));
    assert.deepStrictEqual(blocksOf(again.status.files), blocksOf(status.files));
  }),
);

test(
  'after a send with no edits meanwhile, the check pull becomes the base and the working copy',
  withPull(async (store) => {
    await dk.ensureCache(store, PHONE);
    await saveWorking(
      store,
      dk.applyResidentEdit(await working(store), { directoryCode: '101', name: 'Smith, Joan' }),
    );
    const sent = (await dk.prepareSend(store, PHONE)).files;
    assert.strictEqual(await dk.acceptSentPull(store, PHONE, { ...sent }, 255, sent, 255), null);
    assert.strictEqual((await dk.cacheStatus(store, PHONE)).edited, false);
    assert.ok(
      must(must(await dk.readBaseFiles(store, PHONE)).files['names.bin']).equals(
        must(sent['names.bin']),
      ),
    );
  }),
);

test(
  'cards are matched by card number, so re-packed slots never make a false conflict',
  withPull(async (store) => {
    await dk.ensureCache(store, PHONE);
    const cardsOf = (b: dk.BoardBuffers) =>
      Object.fromEntries(
        dk.residentRows(b).rows.map((r) => [r.directoryCode, [...r.cards].sort()]),
      );
    // Here: card 200 added to 101 (tidied: it takes slot 0). At the gate: card 50 added to 102 (also slot 0).
    await saveWorking(
      store,
      dk.tidyBoard(
        dk.applyResidentEdit(await working(store), { directoryCode: '101', cards: ['508', '200'] }),
      ),
    );
    const r = await pullInto(
      store,
      dk.tidyBoard(dk.applyResidentEdit(syntheticGate(), { directoryCode: '102', cards: ['50'] })),
    );
    assert.deepStrictEqual([r.outcome, r.conflicts, r.notKept], ['rebased', [], []]);
    const w = await working(store);
    assert.deepStrictEqual(cardsOf(w), { 101: ['00200', '00508'], 102: ['00050'], 103: [] });
    assert.deepStrictEqual(dk.residentRows(w).unassignedCards, ['20001']);
  }),
);

test('reverting a card change still works after a later edit re-packed the slots', () => {
  const gate = syntheticGate();
  const b1 = dk.tidyBoard(
    dk.applyResidentEdit(gate, { directoryCode: '101', cards: ['508', '900'] }),
  );
  const p1 = must(dk.diffStates(dk.decodeWorking(gate), dk.decodeWorking(b1)));
  assert.deepStrictEqual(Object.keys(must(p1.cards)), ['00900']); // 20001 only moved slot: not a change
  const b2 = dk.tidyBoard(dk.applyResidentEdit(b1, { directoryCode: '102', cards: ['100'] })); // moves 900 to another slot
  const undone = dk.undoValues(dk.decodeWorking(b2), p1);
  assert.ok(undone);
  const rows = dk.residentRows(dk.buildFiles(b2, undone)).rows;
  assert.deepStrictEqual(
    rows.map((x) => [x.directoryCode, x.cards]),
    [
      ['101', ['00508']],
      ['102', ['00100']],
      ['103', []],
    ],
  );
});

test(
  'verifySend reports matching files and the blocks that differ',
  withPull(async (store) => {
    await dk.ensureCache(store, PHONE);
    await setTalkTime(store, '2:30');
    const w = await working(store);
    const pulled = { 'names.bin': w.names, 'phone.bin': w.phone, 'cards.bin': w.cards };
    assert.deepStrictEqual(await dk.verifySend(store, PHONE, pulled), {
      matches: true,
      differentBlocks: {},
    });
    const names = Buffer.from(w.names);
    names[0x300] = (names[0x300] ?? 0) ^ 0xff;
    const result = await dk.verifySend(store, PHONE, {
      ...pulled,
      'names.bin': names,
      'cards.bin': Buffer.alloc(10),
    });
    assert.strictEqual(result.matches, false);
    assert.deepStrictEqual(result.differentBlocks, {
      'names.bin': [6],
      'cards.bin': 'size differs',
    });
  }),
);

test('rebuild check: the files come out of the values alone, with the master code from managed_gates', () => {
  const gate = fullGate();
  const w = dk.decodeWorking(gate);
  assert.deepStrictEqual(w.extra, { '037': '01', '043': '01', '230': '12' });
  assert.deepStrictEqual(w.sizes, { names: 64000, phone: 30080, cards: 32000 });
  assert.strictEqual(must(w.residents.find((r) => r.directoryCode === '103')).name, ''); // the gate's empty slot
  assert.deepStrictEqual(dk.checkRebuild(gate, { masterCode: '1209' }), { ok: true, problems: [] });
  // Without the master code only its 4 bytes are missing.
  assert.deepStrictEqual(dk.checkRebuild(gate).problems, [
    {
      file: 'names.bin',
      bytes: 4,
      offsets: ['0x0', '0x1', '0x2', '0x3'],
      settings: ['masterCode'],
    },
  ]);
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
  assert.deepStrictEqual(dk.checkRebuild(junk, { masterCode: '1209' }).problems, [
    { file: 'names.bin', bytes: 1, offsets: ['0x2000'] },
  ]);
  // Without recorded sizes there is nothing to build from.
  assert.throws(() => dk.buildFromValues({ ...w, sizes: undefined }), /sizes are not recorded/);
});

test(
  'working copies and sends carry the master code saved with the gate login, 0 written as 00',
  withStore(async (store) => {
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
    const namesFile = must(
      (await dk.cacheStatus(store, PHONE)).files.find((f) => f.name === 'names.bin'),
    );
    assert.ok(namesFile.cached);
    assert.deepStrictEqual(namesFile.changedBlocks, [0]);
    await setTalkTime(store, '2:30'); // a save rebuilds with the same code
    const { files, changedBlocks } = await dk.prepareSend(store, PHONE);
    assert.deepStrictEqual([...must(files['names.bin']).subarray(0, 4)], [1, 2, 0, 9]);
    assert.deepStrictEqual(changedBlocks['names.bin'], [0]);
    assert.throws(
      () => dk.buildFiles(same, dk.decodeWorking(same), { masterCode: '12a9' }),
      /4 digits/,
    );
  }),
);

test('buildFiles writes read-only settings and extra bytes from their stored values', () => {
  const gate = fullGate();
  const w = dk.decodeWorking(gate);
  const built = dk.buildFiles(gate, {
    ...w,
    settings: { ...w.settings, dialType: 'Rotary', memoryChips: '? (0x7)' },
    extra: { ...w.extra, '037': '02' },
  });
  assert.deepStrictEqual(
    [built.names[0x0f], built.names[0xfb], built.names[0x37]],
    [0x01, 0x07, 0x02],
  );
  assert.ok(dk.buildFiles(gate, w).names.equals(gate.names));
  // Every read-only value, including the raw "? (...)" form, writes back the bytes it came from.
  for (const f of dk.WRITTEN_FIELDS.filter((x) => !x.editable)) {
    for (const bytes of [
      gate.names.subarray(f.offset, f.offset + f.type.size),
      Buffer.alloc(f.type.size, 0xff),
      Buffer.alloc(f.type.size, 0x07),
    ]) {
      assert.ok(
        f.type.encode && f.type.decode && f.type.encode(f.type.decode(bytes)).equals(bytes),
        `${f.key} ${bytes.toString('hex')}`,
      );
    }
  }
  assert.throws(() => dk.applyGateSettings(gate.names, { dialType: 'Rotary' }), /read-only/);
});

test(
  'checkPull records the rebuild check next to the round-trip check',
  withStore(async (store) => {
    await seedGate(store, PHONE);
    const gate = fullGate();
    const check = await dk.checkPull(store, PHONE, gate, new Date(T1), { masterCode: '1209' });
    assert.deepStrictEqual(
      [check.ok, check.rebuild.ok, check.carried],
      [true, true, ['masterCode']],
    );
    const s = await getGateState(store, PHONE);
    assert.deepStrictEqual([s.roundTripOk, s.rebuildOk, s.rebuildProblems], [true, true, []]);
    gate.names[0x2000] = 0;
    await dk.checkPull(store, PHONE, gate, new Date(T1));
    const t = await getGateState(store, PHONE);
    assert.deepStrictEqual(
      [t.roundTripOk, t.rebuildOk, t.rebuildProblems.map((p) => p.offsets)],
      [true, false, [['0x0', '0x1', '0x2', '0x3', '0x2000']]],
    );
  }),
);

test('round-trip check: the files rebuild byte for byte from their decoded values, and a lost byte is caught', () => {
  const gate = syntheticGate();
  assert.deepStrictEqual(dk.checkRoundTrip(gate).problems, []);
  assert.deepStrictEqual(dk.cardSlots(gate.cards), [
    { slot: 2, cardNumber: '00508', directoryCode: '101' },
    { slot: 3, cardNumber: '20001', directoryCode: '' },
  ]);
  assert.ok(dk.buildCards(gate.cards.length, dk.cardSlots(gate.cards)).equals(gate.cards));
  const names = Buffer.from(gate.names);
  names[0xf94 + 15] = 0x21; // vendor entry with shown bit set: fails round-trip
  const rtProblems = dk.checkRoundTrip({ ...gate, names }).problems;
  assert.strictEqual(rtProblems.length, 1);
  assert.strictEqual(rtProblems[0]?.file, 'names.bin');
  assert.ok(rtProblems[0]?.offsets.includes('0xfa3'), JSON.stringify(rtProblems));
  assert.equal(rtProblems[0]?.settings, undefined);
  const phone = Buffer.from(gate.phone);
  phone[8] = 0x3f; // security level 31: kept verbatim on round-trip
  assert.strictEqual(dk.checkRoundTrip({ ...gate, phone }).ok, true);
});

test('day fields keep "not set" (FF) apart from "no days" (00)', () => {
  const f = must(dk.GATE_SETTING_FIELDS.find((x) => x.key === 'holdOpen1Days'));
  assert.ok(f.type.encode);
  assert.strictEqual(f.type.decode(Buffer.from([0xff])), '');
  assert.deepStrictEqual([...f.type.encode('')], [0xff]);
  assert.strictEqual(f.type.decode(Buffer.from([0x00])), '0000000');
  assert.deepStrictEqual([...f.type.encode('0000000')], [0x00]);
  assert.deepStrictEqual([...f.type.encode('1000001')], [0x82]); // Sun and Sat
});

test('transactions take names from the working copy values: directory code, entry code, card', () => {
  // Records as the gate writes them: directory code 108, entry code 4821, card 12345; then card 04369 (0x1111, not on file).
  const rcv = {
    data: Buffer.from(
      '1112a35300f10800ffff' +
        '1112e54401482100ffff' +
        '1112e53802303900ffff' +
        '1112e53802111100ffff',
      'hex',
    ),
    mtime: new Date(2026, 10, 12, 18),
  };
  const res = (directoryCode: string, name: string, entryCode = '') => ({
    directoryCode,
    name,
    entryCode,
    type: 'Resident' as const,
    hidden: false,
    areaCode: '',
    phone: '',
    securityLevel: '' as const,
    floor: '' as const,
    elevatorRef: '' as const,
  });
  const values: dk.WorkingState = {
    dirDigits: 3,
    areaCodeMode: 255,
    areaCodes: [],
    middlePointer: '',
    settings: {},
    residents: [res('108', 'Lee, K'), res('201', 'Diaz, R', '4821')],
    cards: [{ slot: 0, cardNumber: '12345', directoryCode: '305' }],
  };
  const history = dk.orderRcvOut(rcv.data, rcv.mtime); // as readTransactionPage returns the saved history
  const tx = must(loadData(rcv.mtime, values, null, history, undefined, 'series30').transactions);
  assert.deepStrictEqual(tx.rows.map((r) => [r.number, r.name, r.directoryCode]).reverse(), [
    ['108', 'Lee, K', '108'],
    ['4821', 'Diaz, R', '201'],
    ['12345', '', '305'],
    ['04369', 'Unknown', ''],
  ]);
  assert.ok(tx.rows.every((r) => r.camera));
  const system = dk.orderRcvOut(
    Buffer.from('1112a35316000000ffff' + '1112e3530b000000ffff' + '1112e3530c000000ffff', 'hex'),
    rcv.mtime,
  );
  assert.deepStrictEqual(
    must(loadData(rcv.mtime, values, null, system, undefined, 'series30').transactions)
      .rows.map((r) => [r.eventType, r.camera])
      .reverse(),
    [
      ['RS232', false],
      ['Hold Begin', false],
      ['Hold End', false],
    ],
  );
  assert.strictEqual(tx.updated, rcv.mtime);
  assert.strictEqual(
    loadData(null, values, null, undefined, undefined, 'series30').transactions,
    null,
  ); // never pulled
  assert.deepStrictEqual(
    must(loadData(rcv.mtime, values, null, [], undefined, 'series30').transactions).rows,
    [],
  ); // pulled, no events
});

test('transaction years: worked out backwards from the pull, allowing a gate clock a little ahead', () => {
  const rec = (mmdd: string) => `${mmdd}a35300f10800ffff`;
  const years = (dates: string[], pulledAt: Date) =>
    dk
      .orderRcvOut(Buffer.from(dates.map(rec).join(''), 'hex'), pulledAt)
      .map((record) => record.year);
  const nov21 = new Date(2026, 10, 21, 23, 59);
  assert.deepStrictEqual(
    years(['1120', '1122'], nov21),
    [2026, 2026],
    'gate a few minutes ahead past midnight',
  );
  assert.deepStrictEqual(
    years(['1225', '1120', '1121'], nov21),
    [2025, 2026, 2026],
    'later in the year: the year before',
  );
  assert.deepStrictEqual(
    years(['1120', '0000', '1121'], nov21),
    [2026, 2026, 2026],
    'a record with no date changes nothing',
  );
  assert.deepStrictEqual(
    years(['1230', '0101'], new Date(2026, 11, 31, 23, 59)),
    [2026, 2027],
    'gate already in the new year',
  );
});

test('History values patches: only what changed, reverted exactly, refused when a later change touched it', () => {
  const gate = syntheticGate();
  const w0 = dk.decodeWorking(gate);
  const renamed = dk.applyResidentEdit(gate, { directoryCode: '101', name: 'Smith, Joan' });
  const p1 = must(dk.diffStates(w0, dk.decodeWorking(renamed)));
  assert.deepStrictEqual(Object.keys(must(p1.residents)), ['101']);
  assert.deepStrictEqual(Object.keys(must(p1.layout)), ['middlePointer']); // the directory changed, so the pointer was recomputed
  assert.ok(!p1.cards && !p1.settings);
  const r101 = must(must(p1.residents)['101']);
  assert.deepStrictEqual([r101[0]?.name, r101[1]?.name], ['Smith, J', 'Smith, Joan']);
  assert.strictEqual(dk.diffStates(w0, dk.decodeWorking(gate)), null);
  // A later, unrelated change is kept; the rename is undone.
  const later = {
    ...renamed,
    names: dk.applyGateSettings(renamed.names, { talkTime: '2:30' }).buffer,
  };
  const undone = must(dk.undoValues(dk.decodeWorking(later), p1));
  const back = dk.buildFiles(gate, undone);
  assert.strictEqual(
    must(dk.residentRows(back).rows.find((r) => r.directoryCode === '101')).name,
    'Smith, J',
  );
  assert.strictEqual(
    must(dk.decodeGateSettings(back.names).find((x) => x.key === 'talkTime')).value,
    '2:30',
  );
  // A later change to the same resident blocks it.
  const again = dk.applyResidentEdit(renamed, { directoryCode: '101', name: 'Smith, Jane' });
  assert.strictEqual(dk.undoValues(dk.decodeWorking(again), p1), null);
  // An added code: the patch has the new row (and any entries it moved); undoing removes it.
  const added = dk.addEntry(gate, { directoryCode: '100', name: 'Adams, A' });
  const p2 = must(dk.diffStates(w0, dk.decodeWorking(added)));
  const r100 = must(must(p2.residents)['100']);
  assert.ok(r100[0] === null && r100[1]?.name === 'Adams, A');
  assert.deepStrictEqual(
    dk.fileDifferences(dk.buildFiles(gate, must(dk.undoValues(dk.decodeWorking(added), p2))), gate),
    [],
  );
  // Digit count: layout and every code change; undoing restores 3 digits.
  const four = dk.convertDirDigits(gate, 4);
  const p3 = must(dk.diffStates(w0, dk.decodeWorking(four)));
  assert.deepStrictEqual(must(p3.layout).dirDigits, [3, 4]);
  assert.deepStrictEqual(
    dk.fileDifferences(dk.buildFiles(gate, must(dk.undoValues(dk.decodeWorking(four), p3))), gate),
    [],
  );
});

test(
  'reverting a values patch goes through the same save check as an edit',
  withPull(async (store) => {
    await dk.ensureCache(store, PHONE);
    const before = await working(store);
    const edited = dk.applyResidentEdit(before, {
      directoryCode: '102',
      name: 'FedEx',
      entryCode: '9999',
    });
    await saveWorking(store, edited);
    const patch = must(
      dk.diffStates(dk.decodeWorking(before), dk.decodeWorking(await working(store))),
    );
    const undone = must(dk.undoValues(dk.decodeWorking(await working(store)), patch));
    await saveWorking(store, dk.buildFiles(syntheticGate(), undone));
    assert.strictEqual((await dk.cacheStatus(store, PHONE)).edited, false);
    assert.deepStrictEqual(
      (
        await store.db.query(
          "SELECT name, entry_code FROM gate_residents WHERE directory_code = '102'",
        )
      ).rows,
      [{ name: 'ACME Deliveries', entry_code: '5678' }],
    );
  }),
);

test(
  'checkPull records the round-trip check of a pull',
  withStore(async (store) => {
    await seedGate(store, PHONE);
    assert.strictEqual((await dk.checkPull(store, PHONE, syntheticGate(), new Date(T1))).ok, true);
    const state = await getGateState(store, PHONE);
    assert.deepStrictEqual([state.pulledAt, state.roundTripOk, state.problems], [T1, true, []]);
    const bad = syntheticGate();
    bad.names[0xf94 + 15] = 0x21;
    assert.strictEqual((await dk.checkPull(store, PHONE, bad, new Date(T2))).ok, false);
    assert.deepStrictEqual(
      [(await getGateState(store, PHONE)).pulledAt, (await getGateState(store, PHONE)).roundTripOk],
      [T2, false],
    );
  }),
);

test(
  'deleteGateData removes every row about one gate, all access to it, and nothing else',
  withStore(async (store) => {
    await dk.createUser(store, { username: 'user1', password: PW, createdBy: 't' });
    await dk.createUser(store, { username: 'user2', password: PW, createdBy: 't' });
    await dk.registerGate(store, GATE_A, 'user1');
    await dk.registerGate(store, { ...GATE_A, phoneNumber: '5550111' }, 'user1');
    await dk.grantAccess(store, '5550100', 'user2', 'readonly', 'user1');
    const tok = await dk.createSession(store, 'user2');
    const sess = must(await dk.findSession(store, tok, 60000));
    await dk.setSessionGate(store, sess.tokenHash, '5550100', 'user2');
    await dk.setPrefs(store, '5550100', { relayLabels: { 0: 'Gate' } });
    await dk.setPrefs(store, '5550111', { relayLabels: { 0: 'Other' } });
    await dk.setNote(store, '5550100', '101', 'note', 'user1');
    await dk.addEvent(store, '5550100', {
      user: 'user1',
      action: 'pull',
      summary: 'Pulled residents',
    });
    const emailCtx = { enabled: true, from: 'noreply@example.com' };
    await dk.upsertGateEmailSettings(
      store,
      '5550100',
      { mode: 'default', fromName: 'Gate A', replyTo: 'a@example.com' },
      'user1',
      emailCtx,
    );
    await dk.upsertGateEmailSettings(
      store,
      '5550111',
      { mode: 'default', fromName: 'Gate B', replyTo: 'b@example.com' },
      'user1',
      emailCtx,
    );
    const removed = await dk.deleteGateData(store, '555-0100');
    assert.deepStrictEqual(removed, { managedGates: 1, userIdentities: 0 });
    assert.deepStrictEqual(await dk.getNotes(store, '5550100'), {});
    assert.deepStrictEqual(await dk.listHistory(store, '5550100'), []);
    assert.deepStrictEqual(await dk.userGates(store, 'user2'), []);
    assert.deepStrictEqual(
      (await dk.userGates(store, 'user1')).map((g) => g.phoneNumber),
      ['5550111'],
    );
    assert.strictEqual(must(await dk.findSession(store, tok, 60000)).gate, null);
    assert.deepStrictEqual(await dk.getPrefs(store, '5550100'), {});
    assert.strictEqual((await dk.getPrefs(store, '5550111')).relayLabels?.['0'], 'Other');
    assert.strictEqual((await dk.getGateEmailSettings(store, '5550100', emailCtx)).fromName, '');
    assert.strictEqual(
      (await dk.getGateEmailSettings(store, '5550111', emailCtx)).fromName,
      'Gate B',
    );
    await assert.rejects(() => dk.deleteGateData(store, ''), /phone number required/);
  }),
);

test(
  'history lists newest first, hides patches and marks reverted events',
  withStore(async (store) => {
    await dk.createUser(store, { username: 'user1', password: PW, createdBy: 't' });
    await dk.registerGate(store, GATE_A, 'user1');
    await dk.registerGate(store, { ...GATE_A, phoneNumber: '5550199' }, 'user1');
    const a = await dk.addEvent(store, '555-0100', {
      user: 'user1',
      action: 'change',
      summary: 'first',
      files: { 'names.bin': { runs: [] } },
    });
    await dk.addEvent(store, '5550100', {
      user: 'user2',
      action: 'pull',
      summary: 'Pulled residents',
      result: 'done',
    });
    await dk.addEvent(store, '5550100', {
      user: 'user2',
      action: 'revert',
      revertOf: a.id,
      summary: 'Reverted: first',
      files: { 'names.bin': { runs: [] } },
    });
    await dk.addEvent(store, '5550199', { user: 'u3', action: 'pull', summary: 'other gate' });
    const list = await dk.listHistory(store, '5550100');
    assert.deepStrictEqual(
      list.map((e) => e.summary),
      ['Reverted: first', 'Pulled residents', 'first'],
    );
    assert.ok(list.every((e) => !('files' in e)));
    assert.strictEqual(must(list[2]).revertible, false);
    assert.strictEqual(must(must(list[2]).revertedBy).user, 'user2');
    assert.strictEqual(must(list[0]).revertible, false);
    assert.strictEqual(must(list[1]).revertible, false);
    assert.ok(
      must(must(await dk.historyEvent(store, '5550100', must(list.at(-1)).id)).event).files,
    ); // kept viewable for audit
  }),
);

test(
  "entryHistory: one directory code's changes, newest first, with who and when, and reverts marked",
  withStore(async (store) => {
    await dk.createUser(store, { username: 'user1', password: PW, createdBy: 't' });
    await dk.registerGate(store, GATE_A, 'user1');
    await dk.registerGate(store, { ...GATE_A, phoneNumber: '5550199' }, 'user1');
    const det = (
      key: string,
      fields: Array<{ field: string; from: string; to: string }>,
      change = 'changed',
    ) => ({ key, label: `Resident ${key}`, change, fields });
    const a = await dk.addEvent(store, '5550100', {
      user: 'ann',
      action: 'change',
      summary: 'Edited directory code 101',
      details: [det('101', [{ field: 'Name', from: 'Smith, J', to: 'Smith, Jo' }])],
    });
    await dk.addEvent(store, '5550100', {
      user: 'bob',
      action: 'change',
      summary: 'Edited directory code 102',
      details: [det('102', [])],
    });
    await dk.addEvent(store, '5550100', {
      user: 'bob',
      action: 'note',
      summary: 'Changed the note for directory code 101',
      details: [
        {
          key: '101',
          label: 'Directory code 101',
          change: 'changed',
          fields: [{ field: 'Note', from: '', to: 'Back gate' }],
        },
      ],
    });
    await dk.addEvent(store, '5550100', {
      user: 'cy',
      action: 'revert',
      revertOf: a.id,
      summary: 'Reverted',
      details: [det('101', [])],
    });
    await dk.addEvent(store, '5550199', {
      user: 'zed',
      action: 'change',
      summary: 'other gate',
      details: [det('101', [])],
    });
    const h = await dk.entryHistory(store, '5550100', '101');
    assert.deepStrictEqual(
      h.map((c) => [c.user, c.action]),
      [
        ['cy', 'revert'],
        ['bob', 'note'],
        ['ann', 'change'],
      ],
    );
    assert.deepStrictEqual(must(h[2]).fields, [
      { field: 'Name', from: 'Smith, J', to: 'Smith, Jo' },
    ]);
    assert.strictEqual(must(must(h[2]).revertedBy).user, 'cy');
    assert.strictEqual(must(h[1]).revertedBy, null);
    assert.deepStrictEqual(await dk.entryHistory(store, '5550100', '999'), []);
  }),
);

test(
  'resident notes are kept per gate and directory code, ignoring leading zeros',
  withStore(async (store) => {
    await dk.createUser(store, { username: 'user1', password: PW, createdBy: 't' });
    await dk.registerGate(store, GATE_A, 'user1');
    assert.strictEqual(
      await dk.setNote(store, '555-0100', '701', '  Gate code given to the cleaner  ', 'user1'),
      'Gate code given to the cleaner',
    );
    assert.strictEqual(
      await dk.getNote(store, '5550100', '0701'),
      'Gate code given to the cleaner',
    );
    assert.deepStrictEqual(await dk.getNotes(store, '5550100'), {
      701: 'Gate code given to the cleaner',
    });
    assert.deepStrictEqual(await dk.getNotes(store, '5550199'), {});
    assert.strictEqual(dk.noteKey('000'), '0');
    await assert.rejects(
      () => dk.setNote(store, '5550100', '701', 'x'.repeat(dk.NOTE_MAX + 1), 'user1'),
      /at most 500/,
    );
    assert.strictEqual(await dk.setNote(store, '5550100', '0701', ' ', 'user1'), '');
    assert.deepStrictEqual(await dk.getNotes(store, '5550100'), {});
  }),
);

test(
  'transaction history keeps events that leave the gate buffer and adds only new ones',
  withStore(async (store) => {
    await seedGate(store, PHONE);
    const at = new Date(2026, 9, 21);
    assert.deepStrictEqual(await dk.mergeTransactions(store, '555-0100', rcv(10, 11, 12), at), {
      added: 3,
      kept: 0,
      gap: false,
    });
    assert.deepStrictEqual(await dk.mergeTransactions(store, '5550100', rcv(11, 12, 13, 14), at), {
      added: 2,
      kept: 2,
      gap: false,
    });
    assert.deepStrictEqual(await dk.mergeTransactions(store, '5550100', rcv(13, 14), at), {
      added: 0,
      kept: 2,
      gap: false,
    });
    assert.deepStrictEqual(await dk.mergeTransactions(store, '5550100', rcv(30, 31), at), {
      added: 2,
      kept: 0,
      gap: true,
    });
    const saved = (await dk.readTransactionPage(store, '5550100')).records;
    assert.deepStrictEqual(
      saved.map((t) => t.minute),
      [10, 11, 12, 13, 14, 30, 31],
    );
    assert.ok(saved.every((t) => t.year === 2026 && t.code === '12345'));
    // Pages, newest first: 3, then the 3 before them, then the last one.
    const p1 = await dk.readTransactionPage(store, '5550100', { limit: 3 });
    const p2 = await dk.readTransactionPage(store, '5550100', {
      limit: 3,
      before: p1.next ?? undefined,
    });
    const p3 = await dk.readTransactionPage(store, '5550100', {
      limit: 3,
      before: p2.next ?? undefined,
    });
    assert.deepStrictEqual(
      [p1, p2, p3].map((p) => p.records.map((t) => t.minute)),
      [[14, 30, 31], [11, 12, 13], [10]],
    );
    assert.strictEqual(p3.next, null);
    assert.strictEqual(await txHistoryCount(store, '5550100'), 7);
    assert.strictEqual(await txHistoryCount(store, '5550199'), 0);
    // The last pull time is recorded even when a pull adds nothing; an older time never replaces a newer one.
    const later = new Date(2026, 9, 22);
    assert.deepStrictEqual(await dk.mergeTransactions(store, '5550100', rcv(30, 31), later), {
      added: 0,
      kept: 2,
      gap: false,
    });
    assert.strictEqual(must(await dk.txPulledAt(store, '5550100')).getTime(), later.getTime());
    await dk.mergeTransactions(store, '5550100', rcv(31), at);
    assert.strictEqual(must(await dk.txPulledAt(store, '5550100')).getTime(), later.getTime());
    assert.strictEqual(await dk.txPulledAt(store, '5550199'), null);
  }),
);

// The same, of a type the transaction list does not show (0x03, 0x1F).
const rcvHidden = (type: number, minute: number) =>
  Buffer.from([0x10, 0x20, 0x09, Number(`0x${minute}`), type, 0x30, 0x39, 0, 0xff, 0xff]);

test(
  'transaction history stores 0x03 / 0x1F records, so later pulls overlap them, but never reads them',
  withStore(async (store) => {
    await seedGate(store, PHONE);
    const at = new Date(2026, 9, 21);
    assert.deepStrictEqual(
      await dk.mergeTransactions(store, PHONE, Buffer.concat([rcv(10), rcvHidden(0x03, 11)]), at),
      { added: 2, kept: 0, gap: false },
    );
    // The saved tail ends with the 0x03 record; the next pulls include it again.
    assert.deepStrictEqual(
      await dk.mergeTransactions(
        store,
        PHONE,
        Buffer.concat([rcv(10), rcvHidden(0x03, 11), rcv(12), rcvHidden(0x1f, 13)]),
        at,
      ),
      { added: 2, kept: 2, gap: false },
    );
    assert.deepStrictEqual(
      await dk.mergeTransactions(
        store,
        PHONE,
        Buffer.concat([rcvHidden(0x03, 11), rcv(12), rcvHidden(0x1f, 13), rcv(14)]),
        at,
      ),
      { added: 1, kept: 3, gap: false },
    );
    assert.strictEqual(await txHistoryCount(store, PHONE), 5);
    assert.strictEqual(
      must(
        await dk.one<{ n: number }>(
          store,
          'SELECT COUNT(DISTINCT raw) AS n FROM tx_history WHERE phone = $1',
          [PHONE],
        ),
      ).n,
      5,
    );

    const minutes = (page: { records: Array<{ minute: number }> }) =>
      page.records.map((t) => t.minute);
    const all = await dk.readTransactionPage(store, PHONE);
    assert.deepStrictEqual(minutes(all), [10, 12, 14]);
    assert.strictEqual(all.next, null);
    // Pages count shown records only; the hidden ones between them are skipped.
    const p1 = await dk.readTransactionPage(store, PHONE, { limit: 1 });
    const p2 = await dk.readTransactionPage(store, PHONE, {
      limit: 1,
      before: p1.next ?? undefined,
    });
    const p3 = await dk.readTransactionPage(store, PHONE, {
      limit: 1,
      before: p2.next ?? undefined,
    });
    assert.deepStrictEqual([p1, p2, p3].map(minutes), [[14], [12], [10]]);
    assert.strictEqual(p3.next, null);
    const q1 = await dk.readTransactionPage(store, PHONE, { limit: 2 });
    assert.deepStrictEqual(minutes(q1), [12, 14]);
    assert.deepStrictEqual(
      minutes(
        await dk.readTransactionPage(store, PHONE, { limit: 2, before: q1.next ?? undefined }),
      ),
      [10],
    );
    assert.deepStrictEqual(await dk.readTransactionsForMinute(store, PHONE, '20261020-0911'), []);
    assert.deepStrictEqual(
      (await dk.readTransactionsForMinute(store, PHONE, '20261020-0912')).map((t) => t.minute),
      [12],
    );
    const audit = await dk.buildAccessAudit(store, PHONE, { now: at.getTime() });
    assert.strictEqual(audit.traffic.totalEvents, 3);
  }),
);

test(
  'database encrypts master codes and DKS logins, and keeps prefs per gate',
  withStore(async (store) => {
    assert.strictEqual(dk.decrypt(store, dk.encrypt(store, 'secret')), 'secret');
    assert.notStrictEqual(dk.encrypt(store, 'secret'), dk.encrypt(store, 'secret'));
    await dk.createUser(store, { username: 'user1', password: PW, createdBy: 't' });
    await dk.registerGate(store, { ...GATE_A, phoneNumber: '555-0100' }, 'USER1');
    const g = must(await dk.getGate(store, '5550100'));
    assert.deepStrictEqual(
      [g.masterCode, g.dksUser, g.dksPassword, g.addedBy],
      ['1234', 'dksuser', 'dks-secret', 'user1'],
    );
    const raw = must(
      await dk.one<{ master_code: string; dks_password: string }>(
        store,
        'SELECT master_code, dks_password FROM managed_gates',
      ),
    );
    assert.ok(!raw.master_code.includes('1234') && !raw.dks_password.includes('dks-secret'));
    await dk.setPrefs(store, '555-0100', { relayLabels: { 0: 'Gate' } });
    await dk.setPrefs(store, '5550100', { gateConfig: { siteName: 'A' } });
    assert.deepStrictEqual(await dk.getPrefs(store, '5550100'), {
      relayLabels: { 0: 'Gate' },
      gateConfig: { siteName: 'A' },
    });
    assert.deepStrictEqual(await dk.setPrefs(store, '5550100', { gateConfig: undefined }), {
      relayLabels: { 0: 'Gate' },
    });
    assert.deepStrictEqual(await dk.getPrefs(store, '5550199'), {});
  }),
);

test(
  'accounts: the same username created twice at once gives one account and one refusal',
  withStore(async (store) => {
    const make = () => dk.createUser(store, { username: 'alex', password: PW, createdBy: 't' });
    const results = await Promise.allSettled([make(), make()]);
    assert.deepStrictEqual(results.map((result) => result.status).sort(), [
      'fulfilled',
      'rejected',
    ]);
    const rej = must(
      results.find((result): result is PromiseRejectedResult => result.status === 'rejected'),
    );
    assert.strictEqual(isErr(rej.reason) && rej.reason.status, 409);
  }),
);

test(
  'accounts: rules, scrypt hashes, unique usernames and emails, own settings and password',
  withStore(async (store) => {
    assert.throws(() => dk.checkUsername('ab'), /3-32/);
    assert.throws(() => dk.checkUsername('bad name'), /3-32/);
    assert.strictEqual(dk.checkUsername(' Jane.Doe '), 'jane.doe');
    assert.throws(() => dk.checkPassword('short'), /at least 12/);
    assert.throws(() => dk.checkEmail('nope'), /email/);
    assert.strictEqual(await dk.userCount(store), 0);
    const u = await dk.createUser(store, {
      username: 'Jane',
      password: PW,
      email: 'Jane@Example.com',
      createdBy: 'admin',
    });
    assert.deepStrictEqual(
      [u.username, u.email, u.pendingEmail, u.mustChangePassword, u.createdBy],
      ['jane', '', 'jane@example.com', true, 'admin'],
    );
    const hash = must(
      await dk.one<{ password_hash: string }>(store, 'SELECT password_hash FROM users'),
    ).password_hash;
    assert.ok(hash.startsWith('scrypt$') && !hash.includes(PW));
    await assert.rejects(
      () => dk.createUser(store, { username: 'JANE', password: PW, createdBy: 'x' }),
      (e: unknown) => isErr(e) && e.status === 409 && /already taken/.test(e.message),
    );
    await dk.confirmEmail(store, 'jane', 'jane@example.com');
    assert.strictEqual(must(await dk.getUser(store, 'jane')).email, 'jane@example.com');
    await assert.rejects(
      () =>
        dk.createUser(store, {
          username: 'john',
          password: PW,
          email: 'jane@EXAMPLE.com',
          createdBy: 'x',
        }),
      /already used/,
    );
    assert.strictEqual(await dk.authenticate(store, 'jane', 'wrong password!!'), null);
    assert.strictEqual(await dk.authenticate(store, 'nobody', PW), null);
    const signed = must(await dk.authenticate(store, 'JANE', PW));
    assert.deepStrictEqual(
      [signed.username, signed.signIns, Boolean(signed.lastSignIn)],
      ['jane', 1, true],
    );
    // Own settings: email (unique once confirmed, '' removes) and dark mode.
    await dk.createUser(store, {
      username: 'john',
      password: PW,
      email: 'john@example.com',
      createdBy: 'x',
    });
    await dk.confirmEmail(store, 'john', 'john@example.com');
    await assert.rejects(
      () => dk.updateUserSettings(store, 'jane', { email: 'john@example.com' }),
      /already used/,
    );
    assert.deepStrictEqual(
      await dk
        .updateUserSettings(store, 'jane', { email: '', dark: true })
        .then((x) => [x.email, x.dark]),
      ['', true],
    );
    // Phone: international form; 10 digits = US/Canada; '' removes it; not unique.
    assert.strictEqual(dk.checkUserPhone('(214) 555-0100'), '+12145550100');
    assert.strictEqual(dk.checkUserPhone('1-214-555-0100'), '+12145550100');
    assert.strictEqual(dk.checkUserPhone('+44 20 7946 0958'), '+442079460958');
    assert.strictEqual(dk.checkUserPhone('  '), '');
    assert.throws(() => dk.checkUserPhone('555-0100'), /10-digit/);
    assert.throws(() => dk.checkUserPhone('+0 123 456 789'), /country code/);
    assert.throws(() => dk.checkUserPhone('214 555 01OO'), /only have digits/);
    assert.strictEqual(
      (await dk.updateUserSettings(store, 'jane', { phone: '214.555.0100' })).phone,
      '+12145550100',
    );
    assert.strictEqual(
      (await dk.updateUserSettings(store, 'john', { phone: '+1 214 555 0100' })).phone,
      '+12145550100',
    );
    assert.strictEqual(
      (await dk.updateUserSettings(store, 'jane', { dark: false })).phone,
      '+12145550100',
    ); // untouched
    assert.strictEqual((await dk.updateUserSettings(store, 'jane', { phone: '' })).phone, '');
    // Own password change (the route checks the current one): ends the other sessions, keeps this one; clears must-change.
    const keep = must(await dk.findSession(store, await dk.createSession(store, 'jane'), 60000));
    assert.ok(Math.abs(keep.createdAt - Date.now()) < 60000); // when it signed in (passkey changes on SSO-only accounts)
    const othertoken = await dk.createSession(store, 'jane');
    await assert.rejects(
      () =>
        dk.changeOwnPassword(store, 'jane', { current: PW, next: PW, keepSession: keep.tokenHash }),
      /different/,
    );
    await dk.changeOwnPassword(store, 'jane', {
      current: PW,
      next: NEW_PW,
      keepSession: keep.tokenHash,
    });
    assert.strictEqual(await dk.findSession(store, othertoken, 60000), null);
    assert.ok((await dk.findSession(store, '0'.repeat(64), 60000)) === null);
    assert.strictEqual(must(await dk.getUser(store, 'jane')).mustChangePassword, false);
    assert.ok(await dk.authenticate(store, 'jane', NEW_PW));
    // The CLI's reset: a temporary password the user must change; every session ends.
    await dk.setPassword(store, 'jane', PW, { mustChange: true });
    assert.strictEqual(must(await dk.getUser(store, 'jane')).mustChangePassword, true);
    assert.strictEqual(
      must(
        await dk.one<{ n: number }>(
          store,
          "SELECT COUNT(*)::int AS n FROM sessions WHERE username = 'jane'",
        ),
      ).n,
      0,
    );
  }),
);

test(
  'email: confirmation, unconfirmed addresses never block, reset lookup, invitations, notifications switch',
  withStore(async (store) => {
    await dk.createUser(store, {
      username: 'ann',
      password: PW,
      createdBy: 't',
      mustChangePassword: false,
    });
    // A new address waits for its link; the confirmed one stays meanwhile.
    let u = await dk.updateUserSettings(store, 'ann', { email: 'Ann@Example.com' });
    assert.deepStrictEqual([u.email, u.pendingEmail], ['', 'ann@example.com']);
    const t1 = await dk.createToken(store, 'verify', 'ann', 'ann@example.com');
    assert.strictEqual(await dk.useToken(store, 'reset', t1), null); // wrong kind: refused, and left unused
    assert.ok(await dk.peekToken(store, 'verify', t1));
    const t2 = await dk.createToken(store, 'verify', 'ann', 'ann@example.com');
    const t3 = await dk.createToken(store, 'verify', 'ann', 'ann@example.com'); // replaces t2
    assert.strictEqual(await dk.useToken(store, 'verify', t2), null);
    assert.deepStrictEqual(await dk.useToken(store, 'verify', t3), {
      username: 'ann',
      data: 'ann@example.com',
    });
    assert.strictEqual(await dk.useToken(store, 'verify', t3), null); // once only
    assert.ok(
      !(await dk.all<{ token_hash: string }>(store, 'SELECT token_hash FROM email_tokens')).some(
        (r) => r.token_hash === t3,
      ),
    );
    u = await dk.confirmEmail(store, 'ann', 'ann@example.com');
    assert.deepStrictEqual([u.email, u.pendingEmail], ['ann@example.com', '']);
    u = await dk.updateUserSettings(store, 'ann', { email: 'new@example.com' });
    assert.deepStrictEqual([u.email, u.pendingEmail], ['ann@example.com', 'new@example.com']);
    // Someone typing ann's address (or a stranger's) doesn't take it: only confirming does, and only once.
    await dk.createUser(store, {
      username: 'bob',
      password: PW,
      createdBy: 't',
      email: 'new@example.com',
    });
    await dk.confirmEmail(store, 'bob', 'new@example.com');
    await assert.rejects(() => dk.confirmEmail(store, 'ann', 'new@example.com'), /already used/);
    await assert.rejects(
      () => dk.confirmEmail(store, 'ann', 'other@example.com'),
      /no longer waiting/,
    );
    // Expired links don't work.
    const t4 = await dk.createToken(store, 'reset', 'ann');
    await store.db.query("UPDATE email_tokens SET expires_at = now() - interval '1 second'");
    assert.strictEqual(await dk.useToken(store, 'reset', t4), null);
    assert.strictEqual(await dk.deleteExpiredTokens(store), 0); // useToken already removed it
    // Reset: by username or confirmed email; never for an account without one.
    assert.strictEqual(must(await dk.userForReset(store, 'ANN@example.com')).username, 'ann');
    assert.strictEqual(must(await dk.userForReset(store, 'ann')).username, 'ann');
    await dk.createUser(store, {
      username: 'cyd',
      password: PW,
      createdBy: 't',
      email: 'cyd@example.com',
    });
    assert.strictEqual(await dk.userForReset(store, 'cyd'), null); // unconfirmed
    assert.strictEqual(await dk.userForReset(store, 'nobody'), null);
    // Invitations: no password until accepted (can't sign in), then the email counts as confirmed.
    await assert.rejects(
      () => dk.createUser(store, { username: 'dee', createdBy: 'ann', invite: true }),
      /needs an email/,
    );
    const dee = await dk.createUser(store, {
      username: 'dee',
      createdBy: 'ann',
      email: 'dee@example.com',
      invite: true,
    });
    assert.deepStrictEqual(
      [dee.invited, dee.mustChangePassword, dee.pendingEmail],
      [true, false, 'dee@example.com'],
    );
    assert.strictEqual(await dk.authenticate(store, 'dee', '!'), null);
    assert.strictEqual(await dk.userForReset(store, 'dee'), null);
    // Accepted twice at once (link and single sign-on): only one wins.
    const both = await Promise.allSettled([
      dk.acceptInvite(store, 'dee', NEW_PW),
      dk.acceptInviteWithSso(store, 'dee'),
    ]);
    assert.deepStrictEqual(both.map((x) => x.status).sort(), ['fulfilled', 'rejected']);
    const accepted = must(await dk.getUser(store, 'dee'));
    if (!(await dk.authenticate(store, 'dee', NEW_PW))) await dk.setPassword(store, 'dee', NEW_PW); // the SSO one won
    assert.deepStrictEqual(
      [accepted.invited, accepted.email, accepted.pendingEmail],
      [false, 'dee@example.com', ''],
    );
    await assert.rejects(() => dk.acceptInvite(store, 'dee', NEW_PW), /already used/);
    assert.ok(await dk.authenticate(store, 'dee', NEW_PW));
    // Gate alerts go to admins with a confirmed email and alerts on.
    await dk.registerGate(store, GATE_A, 'ann');
    await dk.grantAccess(store, '5550100', 'dee', 'admin', 'ann');
    await dk.grantAccess(store, '5550100', 'bob', 'readonly', 'ann');
    assert.deepStrictEqual(
      (await dk.alertRecipients(store, '5550100')).map((r) => r.username).sort(),
      ['ann', 'dee'],
    );
    await dk.updateUserSettings(store, 'dee', { notifyAlerts: false, notifyAccess: false });
    assert.deepStrictEqual(
      (await dk.alertRecipients(store, '5550100')).map((r) => r.username),
      ['ann'],
    );
    assert.strictEqual(must(await dk.getUser(store, 'dee')).notifyAccess, false);
    assert.ok((await dk.gateUsers(store, '5550100')).every((g) => g.invited === false));
    await dk.updateUserSettings(store, 'bob', { phone: '2145550100' });
    assert.strictEqual(
      must((await dk.gateUsers(store, '5550100')).find((g) => g.username === 'bob')).phone,
      '+12145550100',
    );
  }),
);

test(
  'email outbox: bodies encrypted until sent, retries with a growing wait, then given up',
  withStore(async (store) => {
    const sent: Array<Parameters<dk.Mailer['sendMail']>[0]> = [];
    let fail = false;
    const mailer: dk.Mailer = {
      sendMail: async (m) => {
        if (fail) throw new Error('SMTP 421 try later');
        sent.push(m);
      },
    };
    const id = await dk.queueEmail(store, {
      to: 'a@example.com',
      subject: 'Hi',
      text: 'secret link https://x/#reset=abc',
      kind: 'reset',
    });
    const raw = must(
      await dk.one<{ body: string }>(store, 'SELECT body FROM emails WHERE id = $1', [id]),
    ).body;
    assert.ok(raw.startsWith('v1:') && !raw.includes('reset=abc'));
    assert.deepStrictEqual(await dk.sendQueued(store, mailer, 'Gate <gate@example.com>'), {
      sent: 1,
      failed: 0,
    });
    const s0 = must(sent[0]);
    assert.deepStrictEqual(
      [s0.to, s0.from, s0.text],
      ['a@example.com', 'Gate <gate@example.com>', 'secret link https://x/#reset=abc'],
    );
    const sentRow = must(
      await dk.one<{ status: string; body: string | null; sent_at: string | null }>(
        store,
        'SELECT status, body, sent_at FROM emails WHERE id = $1',
        [id],
      ),
    );
    assert.deepStrictEqual(
      [sentRow.status, sentRow.body, Boolean(sentRow.sent_at)],
      ['sent', null, true],
    );
    fail = true;
    const id2 = await dk.queueEmail(store, {
      to: 'b@example.com',
      subject: 'Hi',
      text: 'x',
      kind: 'access',
    });
    const logs: string[] = [];
    for (let i = 0; i < 6; i++) {
      await dk.sendQueued(store, mailer, 'g@example.com', (m) => logs.push(m));
      await store.db.query(
        "UPDATE emails SET next_try = now() WHERE id = $1 AND status = 'queued'",
        [id2],
      ); // skip the wait
    }
    const failRow = must(
      await dk.one<{ status: string; attempts: number; error: string | null; body: string | null }>(
        store,
        'SELECT status, attempts, error, body FROM emails WHERE id = $1',
        [id2],
      ),
    );
    assert.deepStrictEqual(
      [failRow.status, failRow.attempts, failRow.error, failRow.body],
      ['failed', 6, 'SMTP 421 try later', null],
    );
    assert.match(must(logs[0]), /trying again in 1 min/);
    assert.match(must(logs[5]), /given up/);
    assert.deepStrictEqual(
      (await dk.listEmails(store)).map((e) => [e.to, e.status]),
      [
        ['b@example.com', 'failed'],
        ['a@example.com', 'sent'],
      ],
    );
    assert.match(
      dk.messages.reset('https://gate.example.com', 'ann', 'TOK').text,
      /https:\/\/gate\.example\.com\/#reset=TOK/,
    );
  }),
);

test(
  'sessions: stored hashed, found by token, ended when idle, open gate kept',
  withStore(async (store) => {
    await dk.createUser(store, { username: 'jane', password: PW, createdBy: 't' });
    const tok = await dk.createSession(store, 'jane');
    assert.match(tok, /^[a-f0-9]{64}$/);
    const row = must(
      await dk.one<{ token_hash: string }>(store, 'SELECT token_hash FROM sessions'),
    );
    assert.ok(row.token_hash !== tok);
    const sess = must(await dk.findSession(store, tok, 60000));
    assert.deepStrictEqual([sess.username, sess.gate], ['jane', null]);
    await dk.registerGate(store, GATE_A, 'jane');
    await dk.setSessionGate(store, sess.tokenHash, '5550100', 'jane');
    assert.strictEqual(must(await dk.findSession(store, tok, 60000)).gate, '5550100');
    await store.db.query("UPDATE sessions SET last_seen = now() - interval '2 hours'");
    assert.deepStrictEqual(await dk.sweepSessions(store, 3600000), ['jane']);
    assert.strictEqual(await dk.findSession(store, tok, 3600000), null);
    const t2 = await dk.createSession(store, 'jane');
    await store.db.query("UPDATE sessions SET last_seen = now() - interval '2 hours'");
    assert.strictEqual(await dk.findSession(store, t2, 3600000), null); // idle: refused and deleted
    assert.strictEqual(
      must(await dk.one<{ n: number }>(store, 'SELECT COUNT(*)::int AS n FROM sessions')).n,
      0,
    );
  }),
);

test('clientAddress trusts X-Forwarded-For only from Caddy on this machine; signInKeys', () => {
  assert.strictEqual(dk.clientAddress('127.0.0.1', '203.0.113.7'), '203.0.113.7');
  assert.strictEqual(dk.clientAddress('::ffff:127.0.0.1', '203.0.113.7'), '203.0.113.7');
  assert.strictEqual(dk.clientAddress('::1', '10.0.0.1, 203.0.113.7'), '203.0.113.7'); // the last entry
  assert.strictEqual(dk.clientAddress('198.51.100.9', '203.0.113.7'), '198.51.100.9'); // not from loopback: ignored
  assert.strictEqual(dk.clientAddress('127.0.0.1', undefined), '127.0.0.1');
  assert.deepStrictEqual(dk.signInKeys('jane', '203.0.113.7', 5), [
    ['jane|203.0.113.7', 5],
    ['ip:203.0.113.7', 20],
    ['jane', 50],
  ]);
});

test('reauthNeeded: who must re-confirm before an email or passkey change', () => {
  const H = 3600000;
  const base = {
    strong: false,
    hasPassword: true,
    passkeys: 0,
    signedInAt: 0,
    resetAt: null,
    now: 4 * H,
    windowMs: 3 * H,
  };
  const need = (
    over: Record<string, unknown>,
    change: 'email' | 'add-passkey' | 'remove-passkey',
  ) => dk.reauthNeeded({ ...base, ...over }, change);
  assert.strictEqual(need({ strong: true, passkeys: 2 }, 'remove-passkey'), 'ok');
  assert.strictEqual(need({}, 'email'), 'password');
  assert.strictEqual(need({}, 'add-passkey'), 'password'); // the first passkey
  // Just signed in: the first passkey without the password again (the browser saving one after a password sign-in).
  assert.strictEqual(need({ signedInAt: 4 * H - dk.FRESH_SIGN_IN_MS }, 'add-passkey'), 'ok');
  assert.strictEqual(
    need({ signedInAt: 4 * H - dk.FRESH_SIGN_IN_MS - 1 }, 'add-passkey'),
    'password',
  );
  assert.strictEqual(
    need({ signedInAt: 4 * H, passkeys: 1 }, 'add-passkey'),
    'step-up',
    'not when the account already has one',
  );
  assert.strictEqual(need({ signedInAt: 4 * H }, 'email'), 'password');
  assert.strictEqual(need({ passkeys: 1 }, 'add-passkey'), 'step-up');
  assert.strictEqual(need({ passkeys: 1 }, 'remove-passkey'), 'step-up');
  // Lost passkey: signed in after a reset by email, within the window.
  assert.strictEqual(
    need({ passkeys: 1, resetAt: 2 * H, signedInAt: 2 * H + 1 }, 'remove-passkey'),
    'ok',
  );
  assert.strictEqual(
    need({ passkeys: 1, resetAt: 2 * H, signedInAt: 2 * H + 1 }, 'add-passkey'),
    'password',
  );
  assert.strictEqual(
    need({ passkeys: 1, resetAt: 2 * H, signedInAt: 2 * H - 1 }, 'remove-passkey'),
    'step-up',
  ); // session from before the reset
  assert.strictEqual(need({ passkeys: 1, resetAt: 0, signedInAt: 1 }, 'remove-passkey'), 'step-up'); // reset too long ago
  // No password (single sign-on only).
  assert.strictEqual(need({ hasPassword: false, signedInAt: 2 * H }, 'email'), 'ok');
  assert.strictEqual(need({ hasPassword: false, signedInAt: 0 }, 'email'), 'sign-in-again');
  assert.strictEqual(
    need({ hasPassword: false, passkeys: 1, signedInAt: 4 * H }, 'email'),
    'step-up',
  );
});

test(
  'sessions end after their maximum age; a reset by email stops older reset links and is recorded',
  withStore(async (store) => {
    await dk.createUser(store, {
      username: 'jane',
      password: PW,
      createdBy: 't',
      email: 'jane@example.com',
    });
    const tok = await dk.createSession(store, 'jane');
    await store.db.query("UPDATE sessions SET created_at = now() - interval '8 days'");
    assert.ok(await dk.findSession(store, tok, 3600000)); // no maximum age given
    assert.strictEqual(await dk.findSession(store, tok, 3600000, 7 * 86400000), null); // too old: refused and deleted
    await dk.createSession(store, 'jane');
    await store.db.query("UPDATE sessions SET created_at = now() - interval '8 days'");
    assert.deepStrictEqual(await dk.sweepSessions(store, 3600000, 7 * 86400000), ['jane']);
    const old = await dk.createToken(store, 'reset', 'jane');
    assert.strictEqual(must(await dk.getUser(store, 'jane')).resetAt, null);
    await dk.setPassword(store, 'jane', NEW_PW, { byEmail: true });
    assert.ok(must(await dk.getUser(store, 'jane')).resetAt);
    assert.strictEqual(await dk.useToken(store, 'reset', old), null);
  }),
);

test(
  'gates: added once, roles, sharing, and a gate always keeps an admin',
  withStore(async (store) => {
    for (const u of ['ann', 'bob', 'cyd'])
      await dk.createUser(store, { username: u, password: PW, createdBy: 't' });
    await assert.rejects(
      () => dk.registerGate(store, { ...GATE_A, masterCode: '12' }, 'ann'),
      /Master code/,
    );
    await assert.rejects(
      () => dk.registerGate(store, { ...GATE_A, dksUser: '' }, 'ann'),
      /DKS user and password/,
    );
    await dk.registerGate(store, GATE_A, 'ann');
    assert.strictEqual(await dk.gateExists(store, '555-0100'), true);
    await assert.rejects(
      () => dk.registerGate(store, GATE_A, 'bob'),
      (e: unknown) => isErr(e) && e.status === 409 && e.message === dk.ALREADY_ADDED,
    );
    assert.strictEqual(await dk.accessOf(store, '5550100', 'ann'), 'admin');
    assert.strictEqual(await dk.accessOf(store, '5550100', 'bob'), null);
    // Sharing: existing users only, once.
    await assert.rejects(
      () => dk.grantAccess(store, '5550100', 'nobody', 'readonly', 'ann'),
      (e: unknown) => isErr(e) && e.status === 404,
    );
    await assert.rejects(
      () => dk.grantAccess(store, '5550100', 'bob', 'owner', 'ann'),
      /admin, editor or readonly/,
    );
    await dk.grantAccess(store, '5550100', 'BOB', 'readonly', 'ann');
    await assert.rejects(
      () => dk.grantAccess(store, '5550100', 'bob', 'admin', 'ann'),
      (e: unknown) => isErr(e) && e.status === 409 && /already has access/.test(e.message),
    );
    assert.deepStrictEqual(
      (await dk.userGates(store, 'bob')).map((g) => [g.phoneNumber, g.role]),
      [['5550100', 'readonly']],
    );
    assert.deepStrictEqual(
      (await dk.gateUsers(store, '5550100')).map((u) => [u.username, u.role, u.grantedBy]),
      [
        ['ann', 'admin', 'ann'],
        ['bob', 'readonly', 'ann'],
      ],
    );
    // The last admin can't be demoted or removed (or leave); with a second admin they can.
    await assert.rejects(
      () => dk.setRole(store, '5550100', 'ann', 'readonly'),
      /keep at least one admin/,
    );
    await assert.rejects(() => dk.revokeAccess(store, '5550100', 'ann'), /keep at least one admin/);
    await dk.setRole(store, '5550100', 'bob', 'admin');
    await dk.revokeAccess(store, '5550100', 'ann');
    assert.deepStrictEqual(
      (await dk.gateUsers(store, '5550100')).map((u) => u.username),
      ['bob'],
    );
    await assert.rejects(
      () => dk.revokeAccess(store, '5550100', 'cyd'),
      (e: unknown) => isErr(e) && e.status === 404,
    );
    // The gate's login: blank password keeps the saved one; master code checked.
    const g = await dk.updateGateLogin(store, '5550100', { dksUser: 'other', dksPassword: '' });
    assert.deepStrictEqual(
      [g.dksUser, g.dksPassword, g.masterCode],
      ['other', 'dks-secret', '1234'],
    );
    await assert.rejects(
      () => dk.updateGateLogin(store, '5550100', { masterCode: '99' }),
      /Master code/,
    );
    assert.strictEqual(
      (await dk.updateGateLogin(store, '5550100', { masterCode: '4321' })).masterCode,
      '4321',
    );
  }),
);

test(
  'API keys: per gate, shown once, stored hashed, role and expiry, revoked at once, gone with the gate',
  withStore(async (store) => {
    await dk.createUser(store, { username: 'ann', password: PW, createdBy: 't' });
    await dk.registerGate(store, GATE_A, 'ann');
    await dk.registerGate(store, { ...GATE_A, phoneNumber: '5550111' }, 'ann');
    await assert.rejects(
      () => dk.createApiKey(store, '5550100', { name: '', role: 'readonly' }, 'ann'),
      /name/,
    );
    await assert.rejects(
      () => dk.createApiKey(store, '5550100', { name: 'x', role: 'owner' }, 'ann'),
      /admin, editor or readonly/,
    );
    await assert.rejects(
      () =>
        dk.createApiKey(store, '5550100', { name: 'x', role: 'readonly', expiresDays: 7 }, 'ann'),
      /Expiry/,
    );
    const { key, apiKey } = await dk.createApiKey(
      store,
      '555-0100',
      { name: 'Home Assistant', role: 'readonly' },
      'ANN',
    );
    assert.match(key, /^dkg_[0-9a-f]{12}_[A-Za-z0-9_-]{43}$/);
    assert.deepStrictEqual(
      [apiKey.name, apiKey.role, apiKey.createdBy, apiKey.expiresAt, apiKey.lastUsedAt],
      ['Home Assistant', 'readonly', 'ann', null, null],
    );
    const row = must(await dk.one<Record<string, unknown>>(store, 'SELECT * FROM api_keys'));
    assert.ok(!JSON.stringify(row).includes(key.slice(17))); // the secret after dkg_<id>_
    assert.deepStrictEqual(await dk.findApiKey(store, key), {
      id: apiKey.id,
      phone: '5550100',
      name: 'Home Assistant',
      role: 'readonly',
      scopes: null,
    });
    assert.ok(must((await dk.listApiKeys(store, '5550100'))[0]).lastUsedAt);
    assert.strictEqual(
      await dk.findApiKey(store, `${key.slice(0, -1)}${key.endsWith('A') ? 'B' : 'A'}`),
      null,
    ); // wrong secret
    assert.strictEqual(await dk.findApiKey(store, 'dkg_nothex'), null);
    // Not tied to its creator: it keeps working when they lose access.
    await dk.createUser(store, { username: 'bob', password: PW, createdBy: 't' });
    await dk.grantAccess(store, '5550100', 'bob', 'admin', 'ann');
    const bobs = await dk.createApiKey(
      store,
      '5550100',
      { name: 'Bob script', role: 'admin', expiresDays: 30 },
      'bob',
    );
    await dk.revokeAccess(store, '5550100', 'bob');
    assert.strictEqual(must(await dk.findApiKey(store, bobs.key)).role, 'admin');
    assert.ok(new Date(must(bobs.apiKey.expiresAt)).getTime() > Date.now() + 29 * 86400000);
    await store.db.query(
      "UPDATE api_keys SET expires_at = now() - interval '1 minute' WHERE id = $1",
      [bobs.apiKey.id],
    );
    assert.strictEqual(await dk.findApiKey(store, bobs.key), null); // expired
    // Revoking is per gate and immediate; deleting the gate's data removes its keys.
    await assert.rejects(
      () => dk.revokeApiKey(store, '5550111', apiKey.id),
      (e: unknown) => isErr(e) && e.status === 404,
    );
    assert.strictEqual(await dk.revokeApiKey(store, '5550100', apiKey.id), 'Home Assistant');
    assert.strictEqual(await dk.findApiKey(store, key), null);
    const other = await dk.createApiKey(
      store,
      '5550111',
      { name: 'Other', role: 'readonly' },
      'ann',
    );
    assert.strictEqual((await dk.deleteGateData(store, '5550111')).managedGates, 1);
    assert.strictEqual(await dk.findApiKey(store, other.key), null);
  }),
);

// A software authenticator (ES256) that answers WebAuthn registration and sign-in like a real passkey would.
