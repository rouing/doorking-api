// Contract-parity test validating @rouing/doorking-protocol + api/src/types.ts against api/docs/openapi.json.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONN_TYPES, SYSTEM_FAMILIES } from '@rouing/doorking-protocol/contracts';
import * as apiTypes from '../src/types.ts';
import * as dk from '../index.ts';
import { packFullHttpBin } from '../src/board-files.ts';
import { RADIO_FIELDS } from '../src/bridge-admin.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OPENAPI = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs', 'openapi.json'), 'utf8'));

test('api/src/types.ts re-exports canonical protocol enums verbatim', () => {
  assert.deepEqual(apiTypes.CONN_TYPES, CONN_TYPES);
  assert.deepEqual(apiTypes.SYSTEM_FAMILIES, SYSTEM_FAMILIES);
  assert.deepEqual([...OPENAPI.components.schemas.ConnType.enum].sort(), [...CONN_TYPES].sort());
  assert.deepEqual([...OPENAPI.components.schemas.SystemFamily.enum].sort(), [...SYSTEM_FAMILIES].sort());
});

test('OpenAPI GateInfo, GateCapabilities, BoardInfo, Job, and SendPreview match protocol contracts', () => {
  const schemas = OPENAPI.components.schemas;

  const expectedGateInfoRequired = [
    'phoneNumber', 'siteName', 'addedAt', 'role',
    'logoUrl', 'logoDarkUrl', 'bannerUrl', 'bannerDarkUrl',
    'logoMode', 'logoSlug', 'customDomain',
    'systemFamily', 'connType', 'capabilities', 'openableRelays',
    'boardModel', 'boardRevision', 'memPlus',
  ];
  assert.deepEqual([...schemas.GateInfo.required].sort(), expectedGateInfoRequired.sort());

  assert.ok('manualRelayRefreshOnly' in schemas.GateCapabilities.properties);
  assert.ok(schemas.GateCapabilities.required.includes('manualRelayRefreshOnly'));
  assert.ok('liveRelaysMessage' in schemas.GateCapabilities.properties);

  assert.ok('notices' in schemas.BoardInfo.properties);
  assert.deepEqual([...schemas.BoardNotice.required].sort(), ['code', 'message', 'severity']);

  assert.ok('percent' in schemas.Job.properties);
  assert.ok('phase' in schemas.Job.properties);

  const sendFieldProps = schemas.SendPreview.properties.changes.items.properties.fields.items.properties;
  assert.ok('fieldKey' in sendFieldProps);
  assert.ok('secret' in sendFieldProps);

  const historyFieldProps = schemas.HistoryEvent.properties.details.items.properties.fields.items.properties;
  assert.ok('fieldKey' in historyFieldProps);
  assert.ok('secret' in historyFieldProps);

  const entryHistoryFieldProps = OPENAPI.paths['/api/gates/{phone}/residents/{code}/history'].get
    .responses['200'].content['application/json'].schema
    .properties.changes.items.properties.fields.items.properties;
  assert.ok('fieldKey' in entryHistoryFieldProps);
  assert.ok('secret' in entryHistoryFieldProps);

  const expectedRadioKeys = RADIO_FIELDS.map((f) => f.key).sort();
  assert.deepEqual(Object.keys(schemas.RadioSettingsValues.properties).sort(), expectedRadioKeys);
  const updateRadioProps = schemas.BridgeRadioUpdateRequest.properties;
  assert.deepEqual(Object.keys(updateRadioProps).filter((k) => k !== 'farUnitAcknowledged').sort(), expectedRadioKeys);
  for (const spec of RADIO_FIELDS) {
    assert.equal(schemas.RadioSettingsValues.properties[spec.key].minimum, spec.min, `RadioSettingsValues.${spec.key}.minimum`);
    assert.equal(schemas.RadioSettingsValues.properties[spec.key].maximum, spec.max, `RadioSettingsValues.${spec.key}.maximum`);
    assert.equal(updateRadioProps[spec.key].minimum, spec.min, `BridgeRadioUpdateRequest.${spec.key}.minimum`);
    assert.equal(updateRadioProps[spec.key].maximum, spec.max, `BridgeRadioUpdateRequest.${spec.key}.maximum`);
  }

  assert.ok(schemas.SettingField.required.includes('kind'));

  assert.equal('/api/gates/{phone}/bridge' in OPENAPI.paths, false);
  assert.equal('/api/gates/{phone}/bridge/identify' in OPENAPI.paths, false);
  assert.equal('/api/gates/{phone}/bridge/revoke' in OPENAPI.paths, false);
  assert.equal('/api/download' in OPENAPI.paths, false);
});

test('series30Adapter resident diffs attach fieldKey without setting secret', () => {
  const names = Buffer.alloc(dk.FULLHTTP_NAMES_LEN, 0xff);
  const phone = Buffer.alloc(dk.FULLHTTP_PHONE_LEN, 0xff);
  const cards = Buffer.alloc(dk.FULLHTTP_CARDS_LEN, 0xff);
  names.writeUInt8(3, 0x10);
  const before = dk.unpackFullHttpBin(packFullHttpBin({ 'names.bin': names, 'phone.bin': phone, 'cards.bin': cards }));
  const emptyBufs = { names: Buffer.from(before['names.bin']), phone: Buffer.from(before['phone.bin']), cards: Buffer.from(before['cards.bin']), areaCodeMode: 255 as const };
  const added = dk.addEntry(emptyBufs, { directoryCode: '101', name: 'Doe, Jane', phone: '5550101', entryCode: '1234', type: 'Resident' });
  const after = { 'names.bin': added.names, 'phone.bin': added.phone, 'cards.bin': added.cards };
  const changes = dk.series30Adapter.directory.changeDetails(before, null, after, null);
  const resident = changes.find((c) => c.key === '101');
  assert.ok(resident);
  const entryCodeField = resident.fields.find((f) => f.fieldKey === 'entryCode');
  assert.ok(entryCodeField);
  assert.equal(entryCodeField.field, 'Entry code');
  assert.equal(entryCodeField.secret, undefined);
});
