/**
 * Unit tests for DK Cloud fail-closed configuration parsing, token masking,
 * phase deadline / account-fence calculation, and `capabilitiesFor()` flags.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import * as dk from '../index.ts';

const VALID_TOKEN = 'a1'.repeat(32);

function withConfigFile(data: Record<string, unknown>, fn: (file: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-cloud-cfg-'));
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify(data), { mode: 0o600 });
  try {
    fn(file);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('cloudWeb defaults to disabled with default phase timeouts', () => {
  withConfigFile({}, (file) => {
    const cfg = dk.loadConfig({ file, env: {}, args: [] });
    assert.deepEqual(cfg.cloudWeb, {
      enabled: false,
      sidecarUrl: '',
      sidecarToken: '',
      gridReadTimeoutMs: dk.DEFAULT_CLOUD_GRID_READ_TIMEOUT_MS,
      applyStepTimeoutMs: dk.DEFAULT_CLOUD_APPLY_STEP_TIMEOUT_MS,
      cardNotesOwnerTimeoutMs: dk.DEFAULT_CLOUD_CARD_NOTES_OWNER_TIMEOUT_MS,
      triggerTimeoutMs: dk.DEFAULT_CLOUD_TRIGGER_TIMEOUT_MS,
    });
    assert.equal(dk.maskedConfig(cfg).cloudWeb.sidecarToken, '');
  });
});

test('cloudWeb enables for valid https, loopback http, and single-label internal http URLs and masks token', () => {
  const allowedUrls: Array<[string, string]> = [
    ['https://cloud.example.com:8090/', 'https://cloud.example.com:8090'],
    ['http://127.0.0.1:8090', 'http://127.0.0.1:8090'],
    ['http://[::1]:8090/', 'http://[::1]:8090'],
    ['http://localhost:8090', 'http://localhost:8090'],
    ['http://cloud:8090', 'http://cloud:8090'],
    ['http://doorking-cloud:8090', 'http://doorking-cloud:8090'],
  ];
  withConfigFile({}, (file) => {
    for (const [input, expected] of allowedUrls) {
      const token = input.startsWith('https://') ? VALID_TOKEN.toUpperCase() : VALID_TOKEN;
      const cfg = dk.loadConfig({
        file,
        env: {
          CLOUD_SIDECAR_URL: input,
          CLOUD_SIDECAR_TOKEN: token,
          CLOUD_GRID_READ_TIMEOUT_MS: '120000',
          CLOUD_APPLY_STEP_TIMEOUT_MS: '45000',
          CLOUD_CARD_NOTES_OWNER_TIMEOUT_MS: '25000',
          CLOUD_TRIGGER_TIMEOUT_MS: '45000',
        },
        args: [],
      });
      assert.equal(cfg.cloudWeb.enabled, true, input);
      assert.equal(cfg.cloudWeb.sidecarUrl, expected, input);
      assert.equal(cfg.cloudWeb.sidecarToken, token, input);
      assert.equal(cfg.cloudWeb.gridReadTimeoutMs, 120_000);
      assert.equal(cfg.cloudWeb.applyStepTimeoutMs, 45_000);
      assert.equal(cfg.cloudWeb.cardNotesOwnerTimeoutMs, 25_000);
      assert.equal(cfg.cloudWeb.triggerTimeoutMs, 45_000);

      const masked = dk.maskedConfig(cfg);
      assert.equal(masked.cloudWeb.sidecarToken, '***');
      assert.equal(JSON.stringify(masked).includes(token), false);
    }
  });
});

test('cloudWeb fails closed on invalid URLs, tokens, or timeouts', () => {
  const badUrls = [
    '',
    'not-a-url',
    'ftp://cloud:8090',
    'http://cloud.local:8090',
    'http://example.com:8090',
    'http://10.0.0.5:8090',
    'http://[fd00::1]:8090',
    'http://0x7f000001:8090',
    'http://2130706433:8090',
    'https://user:pass@cloud.example.com:8090',
    'http://@cloud:8090',
    'http://:@cloud:8090',
    'https://cloud.example.com:8090?foo=bar',
    'https://cloud.example.com:8090#frag',
  ];
  const badTokens = [
    '',
    'short',
    'g'.repeat(64),
    'a'.repeat(63),
    'a'.repeat(65),
    ` ${VALID_TOKEN}`,
    `${VALID_TOKEN} `,
    `${VALID_TOKEN}\n`,
  ];
  const badTimeouts = ['0', '-1000', '999', '1800001', 'abc', '1000.5', '1e5'];

  withConfigFile({}, (file) => {
    for (const url of badUrls) {
      const cfg = dk.loadConfig({
        file,
        env: { CLOUD_SIDECAR_URL: url, CLOUD_SIDECAR_TOKEN: VALID_TOKEN },
        args: [],
      });
      assert.equal(cfg.cloudWeb.enabled, false, `expected disabled for URL ${url}`);
      assert.equal(cfg.cloudWeb.sidecarUrl, '');
      assert.equal(cfg.cloudWeb.sidecarToken, '');
    }
    for (const token of badTokens) {
      const cfg = dk.loadConfig({
        file,
        env: { CLOUD_SIDECAR_URL: 'http://cloud:8090', CLOUD_SIDECAR_TOKEN: token },
        args: [],
      });
      assert.equal(cfg.cloudWeb.enabled, false, `expected disabled for token len=${token.length}`);
      assert.equal(cfg.cloudWeb.sidecarToken, '');
    }
    for (const timeout of badTimeouts) {
      for (const envKey of [
        'CLOUD_GRID_READ_TIMEOUT_MS',
        'CLOUD_APPLY_STEP_TIMEOUT_MS',
        'CLOUD_CARD_NOTES_OWNER_TIMEOUT_MS',
        'CLOUD_TRIGGER_TIMEOUT_MS',
      ]) {
        const cfg = dk.loadConfig({
          file,
          env: {
            CLOUD_SIDECAR_URL: 'http://cloud:8090',
            CLOUD_SIDECAR_TOKEN: VALID_TOKEN,
            [envKey]: timeout,
          },
          args: [],
        });
        assert.equal(cfg.cloudWeb.enabled, false, `expected disabled for ${envKey}=${timeout}`);
      }
    }
  });

  // Empty env var overrides a valid config file token and fails closed.
  withConfigFile(
    {
      cloudWeb: {
        sidecarUrl: 'http://cloud:8090',
        sidecarToken: VALID_TOKEN,
      },
    },
    (file) => {
      const fromFile = dk.loadConfig({ file, env: {}, args: [] });
      assert.equal(fromFile.cloudWeb.enabled, true);
      const overridden = dk.loadConfig({ file, env: { CLOUD_SIDECAR_TOKEN: '' }, args: [] });
      assert.equal(overridden.cloudWeb.enabled, false);
      assert.equal(overridden.cloudWeb.sidecarToken, '');
    },
  );

  // Explicit null timeout in config.json fails closed rather than defaulting.
  withConfigFile(
    {
      cloudWeb: {
        sidecarUrl: 'http://cloud:8090',
        sidecarToken: VALID_TOKEN,
        gridReadTimeoutMs: null,
      },
    },
    (file) => {
      const cfg = dk.loadConfig({ file, env: {}, args: [] });
      assert.equal(cfg.cloudWeb.enabled, false);
    },
  );
});

test('computeCloudPhaseDeadlines and computeLeaseGrantWindow use 2x largest + margin across all phases', () => {
  const margin = dk.DEFAULT_CLOUD_LEASE_FENCE_MARGIN_MS;
  const now = Date.UTC(2026, 11, 30, 12, 0, 0);

  // Each setting in turn as the largest one:
  const cases = [
    {
      gridReadTimeoutMs: 180_000,
      applyStepTimeoutMs: 60_000,
      cardNotesOwnerTimeoutMs: 30_000,
      expectedLargest: 180_000,
    },
    {
      gridReadTimeoutMs: 180_000,
      applyStepTimeoutMs: 240_000,
      cardNotesOwnerTimeoutMs: 30_000,
      expectedLargest: 240_000,
    },
    {
      gridReadTimeoutMs: 180_000,
      applyStepTimeoutMs: 60_000,
      cardNotesOwnerTimeoutMs: 300_000,
      expectedLargest: 300_000,
    },
  ];
  for (const cfg of cases) {
    const win = dk.computeLeaseGrantWindow(cfg);
    assert.equal(win.largestItemMs, cfg.expectedLargest);
    assert.equal(win.renewThresholdMs, cfg.expectedLargest + margin);
    assert.equal(win.grantDurationMs, cfg.expectedLargest * 2 + margin);
  }

  const cloudWeb = {
    gridReadTimeoutMs: 180_000,
    applyStepTimeoutMs: 60_000,
    cardNotesOwnerTimeoutMs: 30_000,
    triggerTimeoutMs: 60_000,
  };
  const expectedGrant = 180_000 * 2 + margin;
  const preflight = dk.computeCloudPhaseDeadlines(cloudWeb, 'preflight', 'dks_cellular', now);
  assert.equal('deadlineAt' in preflight, false);
  assert.equal(preflight.accountFenceUntil.getTime(), now + expectedGrant);

  const applying = dk.computeCloudPhaseDeadlines(cloudWeb, 'applying', 'dks_cellular', now);
  assert.equal('deadlineAt' in applying, false);
  assert.equal(applying.accountFenceUntil.getTime(), now + expectedGrant);

  const txCell = dk.computeCloudPhaseDeadlines(cloudWeb, 'transmit_pending', 'dks_cellular', now);
  assert.equal(txCell.deadlineAt.getTime(), now + 60_000);
  assert.equal(txCell.accountFenceUntil.getTime(), now + 60_000 + 15 * 60_000);

  const txModem = dk.computeCloudPhaseDeadlines(cloudWeb, 'transmitting', 'im_server_modem', now);
  assert.equal(txModem.deadlineAt.getTime(), now + 60_000);
  assert.equal(txModem.accountFenceUntil.getTime(), now + 60_000 + 20 * 60_000);
});

test('capabilitiesFor sets supportsDkCloud, supportsLocalSerialSend, and supportsDirDigits', () => {
  const opts = { enable1812Writes: false };
  const s30SoapOff = dk.capabilitiesFor(
    { systemFamily: 'series30', connType: 'dks_cellular' },
    opts,
  );
  assert.equal(s30SoapOff.supportsDkCloud, true);
  assert.equal(s30SoapOff.supportsLocalSerialSend, true);
  assert.equal(s30SoapOff.supportsDirDigits, true);

  const s30SoapOn = dk.capabilitiesFor(
    { systemFamily: 'series30', connType: 'dks_data_ip', dkCloudEnabled: true },
    opts,
  );
  assert.equal(s30SoapOn.supportsDkCloud, true);
  assert.equal(s30SoapOn.supportsLocalSerialSend, false);
  assert.equal(s30SoapOn.supportsDirDigits, false);

  const s30Direct = dk.capabilitiesFor(
    { systemFamily: 'series30', connType: 'network_tcp', dkCloudEnabled: true },
    opts,
  );
  assert.equal(s30Direct.supportsDkCloud, false);
  assert.equal(s30Direct.supportsLocalSerialSend, true);
  assert.equal(s30Direct.supportsDirDigits, true);

  const s4eSoap = dk.capabilitiesFor(
    { systemFamily: 'series4e', connType: 'dks_cellular', dkCloudEnabled: true },
    opts,
  );
  assert.equal(s4eSoap.supportsDkCloud, false);
  assert.equal(s4eSoap.supportsLocalSerialSend, true);

  const s1812Soap = dk.capabilitiesFor(
    { systemFamily: 'series1812', connType: 'dks_cellular', dkCloudEnabled: true },
    opts,
  );
  assert.equal(s1812Soap.supportsDkCloud, false);
  assert.equal(s1812Soap.supportsLocalSerialSend, true);
});
