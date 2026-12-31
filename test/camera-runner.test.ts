// Run with: node --test test/camera-runner.test.ts
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import test from 'node:test';
import { createCameraRunner, ffmpegCommand, ffmpegExe, maskSecrets } from '../src/camera-runner.ts';

test('maskSecrets redacts RTSP credentials and raw/URI-encoded secrets', () => {
  const masked = maskSecrets(
    'ffmpeg rtsp://admin:s3cr%2Ft@127.0.0.1:554/stream token=s3cr/t enc=s3cr%2Ft',
    ['s3cr/t'],
  );
  assert.equal(masked, 'ffmpeg rtsp://***@127.0.0.1:554/stream token=*** enc=***');
  assert.equal(maskSecrets('', ['unused']), '');
});

test('ffmpegExe picks platform- and arch-specific binary names', () => {
  assert.equal(ffmpegExe('/bin/dir', 'x64', 'win32'), path.join('/bin/dir', 'ffmpeg.exe'));
  assert.equal(
    ffmpegExe('/bin/dir', 'arm64', 'linux'),
    path.join('/bin/dir', 'ffmpeg-linux-arm64'),
  );
  assert.equal(ffmpegExe('/bin/dir', 'x64', 'linux'), path.join('/bin/dir', 'ffmpeg-linux-x64'));
});

test('ffmpegCommand returns bundled binary when present, else PATH ffmpeg', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-cam-runner-'));
  try {
    assert.equal(ffmpegCommand(tmp), 'ffmpeg');
    const bundled = ffmpegExe(tmp);
    fs.writeFileSync(bundled, '');
    assert.equal(ffmpegCommand(tmp), bundled);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('GG-6: stopAll permanently stops the camera runner so new liveStream and grabFrame calls refuse immediately', async () => {
  const runner = createCameraRunner({});
  runner.stopAll();
  const out = new Writable({
    write(_chunk, _enc, cb) {
      cb();
    },
  });
  await runner.liveStream({ serial: 'SYNTH', username: 'u', password: 'p' }, 1, out);
  await assert.rejects(
    () =>
      runner.grabFrame(
        { serial: 'SYNTH', username: 'u', password: 'p' },
        '/cam/snap',
        '/tmp/never.jpg',
      ),
    /Stopped/,
  );
});

test('HH-4: stopAll rejects liveStream and grabFrame waiting on a pending openTunnel immediately', async () => {
  const runner = createCameraRunner({
    readyMs: 10_000,
    openTunnel: () => new Promise(() => {}),
  });
  const out = new Writable({
    write(_chunk, _enc, cb) {
      cb();
    },
  });
  const started = Date.now();
  const livePromise = runner.liveStream({ serial: 'SYNTH', username: 'u', password: 'p' }, 1, out);
  const grabPromise = runner.grabFrame(
    { serial: 'SYNTH', username: 'u', password: 'p' },
    '/cam/snap',
    '/tmp/never-hh4.jpg',
  );
  await new Promise((r) => setTimeout(r, 20));
  runner.stopAll();
  await livePromise;
  await assert.rejects(() => grabPromise, /Stopped|stopped/);
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 1_000, `expected immediate stop rejection, took ${elapsed}ms`);
});
