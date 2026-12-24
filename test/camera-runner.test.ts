// Run with: node --test test/camera-runner.test.ts
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ffmpegCommand, ffmpegExe, maskSecrets } from '../src/camera-runner.ts';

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
