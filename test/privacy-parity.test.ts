import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const API_ROOT = path.join(import.meta.dirname, '..');
const PRIVACY_MD_PATH = path.join(API_ROOT, 'docs', 'PRIVACY.md');
const PRIVACY_MDX_PATH = path.join(API_ROOT, 'docs7', 'privacy.mdx');

test('privacy.mdx body matches canonical docs/PRIVACY.md', () => {
  const canonical = fs
    .readFileSync(PRIVACY_MD_PATH, 'utf8')
    .replaceAll('\r\n', '\n')
    .replaceAll('\r', '\n')
    .replace(/^# [^\n]+\n+/, '')
    .trim();
  const mirroredRaw = fs
    .readFileSync(PRIVACY_MDX_PATH, 'utf8')
    .replaceAll('\r\n', '\n')
    .replaceAll('\r', '\n');
  const frontmatterMatch = /^---\n[\s\S]*?\n---\n+/.exec(mirroredRaw);
  assert.ok(frontmatterMatch, 'api/docs7/privacy.mdx must begin with YAML frontmatter');
  const mirrored = mirroredRaw.slice(frontmatterMatch[0].length).trim();
  assert.equal(
    mirrored,
    canonical,
    'api/docs7/privacy.mdx must stay in normalized body parity with canonical api/docs/PRIVACY.md',
  );
});
