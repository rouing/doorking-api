import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import ts from 'typescript';
import { BridgeOtaValidationError, BridgeOtaVariantMismatchError } from '../src/bridge-ota.ts';

const UPPER_SNAKE_RE = /^[A-Z][A-Z0-9_]*$/;
const CAMEL_CASE_RE = /^[a-z][a-zA-Z0-9]*$/;
const OPENAPI_PATH = path.join(import.meta.dirname, '..', 'docs', 'openapi.json');

interface JsonNode {
  [key: string]: unknown;
}

const OPENAPI_SPEC = JSON.parse(fs.readFileSync(OPENAPI_PATH, 'utf8')) as JsonNode;

function walkOpenApiProperties(
  node: unknown,
  ptr: string,
  onProperty: (key: string, propSchema: unknown, path: string) => void,
): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) walkOpenApiProperties(node[i], `${ptr}/${i}`, onProperty);
    return;
  }
  const obj = node as JsonNode;
  if (obj.properties && typeof obj.properties === 'object' && !Array.isArray(obj.properties)) {
    for (const [key, val] of Object.entries(obj.properties as JsonNode)) {
      const propPtr = `${ptr}/properties/${key}`;
      onProperty(key, val, propPtr);
      walkOpenApiProperties(val, propPtr, onProperty);
    }
  }
  for (const [key, val] of Object.entries(obj)) {
    if (key === 'properties') continue;
    walkOpenApiProperties(val, `${ptr}/${key}`, onProperty);
  }
}

function parseSource(filePath: string): ts.SourceFile {
  return ts.createSourceFile(
    filePath,
    fs.readFileSync(filePath, 'utf8'),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
}

const RFC6749_ALEXA_SCHEMA_PREFIXES = [
  '/components/schemas/AlexaTokenRequest/properties/',
  '/components/schemas/AlexaTokenRequest/allOf/',
  '/components/schemas/AlexaTokenResponse/properties/',
  '/components/schemas/AlexaRevokeRequest/properties/',
  '/components/schemas/AlexaOAuthError/properties/',
];

test('OpenAPI contract: every named JSON property key is camelCase', () => {
  const violations: string[] = [];
  walkOpenApiProperties(OPENAPI_SPEC, '', (key, _val, propPtr) => {
    if (RFC6749_ALEXA_SCHEMA_PREFIXES.some((prefix) => propPtr.startsWith(prefix))) return;
    if (!CAMEL_CASE_RE.test(key)) violations.push(propPtr);
  });
  assert.deepEqual(violations, [], `non-camelCase OpenAPI property keys: ${violations.join(', ')}`);
});

test('OpenAPI contract: all documented error code enums, route error replies, and BridgeOta error codes are UPPER_SNAKE_CASE', () => {
  const violations: string[] = [];
  walkOpenApiProperties(OPENAPI_SPEC, '', (key, val, propPtr) => {
    if (key !== 'code' || !val || typeof val !== 'object') return;
    const enumVals = (val as JsonNode).enum;
    if (!Array.isArray(enumVals)) return;
    for (const entry of enumVals) {
      if (typeof entry === 'string' && !UPPER_SNAKE_RE.test(entry)) {
        violations.push(`${propPtr}: ${entry}`);
      }
    }
  });
  assert.deepEqual(
    violations,
    [],
    `non-UPPER_SNAKE_CASE OpenAPI error codes: ${violations.join(', ')}`,
  );

  // Firmware-board notices (`fw_*`) live in src/settings-1812.ts and are intentionally excluded.
  const routesDir = path.join(import.meta.dirname, '..', 'web', 'routes');
  const routeFiles = fs
    .readdirSync(routesDir, { recursive: true, encoding: 'utf8' })
    .filter((f) => f.endsWith('.ts'))
    .sort();
  const routeCodeViolations: string[] = [];
  let routeCodesChecked = 0;
  for (const rel of routeFiles) {
    const filePath = path.join(routesDir, rel);
    const sf = parseSource(filePath);
    const visit = (node: ts.Node): void => {
      if (
        ts.isPropertyAssignment(node) &&
        ((ts.isIdentifier(node.name) && node.name.text === 'code') ||
          (ts.isStringLiteralLike(node.name) && node.name.text === 'code')) &&
        ts.isStringLiteralLike(node.initializer)
      ) {
        routeCodesChecked++;
        const code = node.initializer.text;
        if (!UPPER_SNAKE_RE.test(code)) {
          const { line } = sf.getLineAndCharacterOfPosition(node.initializer.getStart(sf));
          routeCodeViolations.push(`web/routes/${rel}:${line + 1}: ${code}`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  assert.ok(routeCodesChecked > 0, 'expected at least one route { code } literal in web/routes/');
  assert.deepEqual(
    routeCodeViolations,
    [],
    `non-UPPER_SNAKE_CASE route error codes: ${routeCodeViolations.join(', ')}`,
  );

  assert.match(new BridgeOtaValidationError('test').code, UPPER_SNAKE_RE);
  assert.match(new BridgeOtaVariantMismatchError('p4-eth', 'p4-wifi6').code, UPPER_SNAKE_RE);

  for (const relPath of ['../src/bridge-ota.ts', '../web/routes/bridges/ota-routes.ts']) {
    const sf = parseSource(path.join(import.meta.dirname, relPath));
    let matched = 0;
    const visit = (node: ts.Node): void => {
      if (ts.isNewExpression(node)) {
        const expr = node.expression;
        const ctorName = ts.isIdentifier(expr)
          ? expr.text
          : ts.isPropertyAccessExpression(expr)
            ? expr.name.text
            : '';
        if (
          ctorName === 'BridgeOtaValidationError' &&
          node.arguments &&
          node.arguments.length >= 2
        ) {
          const codeArg = node.arguments[1];
          if (codeArg && ts.isStringLiteralLike(codeArg)) {
            matched++;
            assert.match(
              codeArg.text,
              UPPER_SNAKE_RE,
              `${relPath} throws non-UPPER_SNAKE_CASE code ${codeArg.text}`,
            );
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    assert.ok(matched > 0, `expected at least one BridgeOtaValidationError call in ${relPath}`);
  }
});
