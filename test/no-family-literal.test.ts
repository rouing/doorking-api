// Run with: node --test test/no-family-literal.test.ts
// Mirrors E3 `api-no-family-literal`: forbids literal 'series1812' comparisons outside src/families/** and test/**.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { must } from './helpers/assert.ts';

const API_ROOT = path.resolve(import.meta.dirname, '..');
const SCAN_DIRS = [path.join(API_ROOT, 'src'), path.join(API_ROOT, 'web')];
const FAMILIES_DIR = path.join(API_ROOT, 'src', 'families') + path.sep;
const FAMILY_LITERAL_RE =
  /(?:===?|!==?)\s*['"]series1812['"]|case\s+['"]series1812['"]|['"]series1812['"]\s*(?:===?|!==?)/g;

function walkTs(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkTs(full, out);
    } else if (entry.isFile() && /\.[cm]?ts$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

test('no literal series1812 comparisons exist outside src/families/ and test/', () => {
  const violations: string[] = [];
  for (const dir of SCAN_DIRS) {
    for (const file of walkTs(dir)) {
      if (file.startsWith(FAMILIES_DIR)) continue;
      const lines = fs.readFileSync(file, 'utf8').split('\n');
      for (let i = 0; i < lines.length; i++) {
        const line = must(lines[i]);
        if (FAMILY_LITERAL_RE.test(line)) {
          violations.push(`${path.relative(API_ROOT, file)}:${i + 1}: ${line.trim()}`);
        }
        FAMILY_LITERAL_RE.lastIndex = 0;
      }
    }
  }
  assert.deepEqual(
    violations,
    [],
    `Unexpected literal 'series1812' comparisons:\n${violations.join('\n')}`,
  );
});
