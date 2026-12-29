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

const RFC_MCP_OAUTH_SCHEMA_PREFIXES = [
  '/components/schemas/OAuthAuthorizationServerMetadata/properties/',
  '/components/schemas/OAuthClientRegistrationRequest/properties/',
  '/components/schemas/OAuthClientRegistrationResponse/properties/',
  '/components/schemas/OAuthTokenRequest/properties/',
  '/components/schemas/OAuthTokenRequest/allOf/',
  '/components/schemas/OAuthTokenResponse/properties/',
  '/components/schemas/OAuthRevokeRequest/properties/',
  '/components/schemas/OAuthError/properties/',
];

const ALLOWED_SNAKE_CASE_PREFIXES = [
  ...RFC6749_ALEXA_SCHEMA_PREFIXES,
  ...RFC_MCP_OAUTH_SCHEMA_PREFIXES,
];

test('OpenAPI contract: every named JSON property key is camelCase', () => {
  const violations: string[] = [];
  walkOpenApiProperties(OPENAPI_SPEC, '', (key, _val, propPtr) => {
    if (ALLOWED_SNAKE_CASE_PREFIXES.some((prefix) => propPtr.startsWith(prefix))) return;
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

function isJsonNode(value: unknown): value is JsonNode {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function resolveRef(ref: string): JsonNode | null {
  if (!ref.startsWith('#/')) return null;
  let current: unknown = OPENAPI_SPEC;
  for (const part of ref.slice(2).split('/')) {
    if (!isJsonNode(current)) return null;
    current = current[part];
  }
  return isJsonNode(current) ? current : null;
}

function requestSchemaOf(method: string, routePath: string): JsonNode {
  const paths = OPENAPI_SPEC.paths;
  assert.ok(isJsonNode(paths), 'expected openapi paths object');
  const item = paths[routePath];
  assert.ok(isJsonNode(item), `missing path ${routePath}`);
  const op = item[method.toLowerCase()];
  assert.ok(isJsonNode(op), `missing operation ${method.toUpperCase()} ${routePath}`);
  let rb = op.requestBody;
  if (isJsonNode(rb) && typeof rb.$ref === 'string') rb = resolveRef(rb.$ref);
  assert.ok(isJsonNode(rb), `missing requestBody for ${method.toUpperCase()} ${routePath}`);
  const content = rb.content;
  assert.ok(
    isJsonNode(content),
    `missing requestBody.content for ${method.toUpperCase()} ${routePath}`,
  );
  const json = content['application/json'];
  assert.ok(
    isJsonNode(json),
    `missing application/json requestBody for ${method.toUpperCase()} ${routePath}`,
  );
  assert.ok(
    isJsonNode(json.schema),
    `missing application/json schema for ${method.toUpperCase()} ${routePath}`,
  );
  return json.schema;
}

function responseSchemaOf(method: string, routePath: string, status: string): JsonNode {
  const paths = OPENAPI_SPEC.paths;
  assert.ok(isJsonNode(paths), 'expected openapi paths object');
  const item = paths[routePath];
  assert.ok(isJsonNode(item), `missing path ${routePath}`);
  const op = item[method.toLowerCase()];
  assert.ok(isJsonNode(op), `missing operation ${method.toUpperCase()} ${routePath}`);
  const responses = op.responses;
  assert.ok(isJsonNode(responses), `missing responses for ${method.toUpperCase()} ${routePath}`);
  let resp = responses[status];
  if (isJsonNode(resp) && typeof resp.$ref === 'string') resp = resolveRef(resp.$ref);
  assert.ok(
    isJsonNode(resp),
    `missing response ${status} for ${method.toUpperCase()} ${routePath}`,
  );
  const content = resp.content;
  assert.ok(
    isJsonNode(content),
    `missing response.content for ${method.toUpperCase()} ${routePath} ${status}`,
  );
  const json = content['application/json'];
  assert.ok(
    isJsonNode(json),
    `missing application/json response for ${method.toUpperCase()} ${routePath} ${status}`,
  );
  assert.ok(
    isJsonNode(json.schema),
    `missing schema for ${method.toUpperCase()} ${routePath} ${status}`,
  );
  return json.schema;
}

test('OpenAPI contract: 100% of fixed JSON request object schemas are closed and response schemas stay open', () => {
  const openRequests: string[] = [];
  const checkRequestNode = (
    schema: unknown,
    ptr: string,
    visited: Set<string>,
    closedByParentAllOf: boolean,
  ): void => {
    if (!isJsonNode(schema)) return;
    if (typeof schema.$ref === 'string') {
      if (visited.has(schema.$ref)) return;
      const target = resolveRef(schema.$ref);
      assert.ok(target, `unresolved $ref ${schema.$ref} at ${ptr}`);
      checkRequestNode(
        target,
        schema.$ref,
        new Set([...visited, schema.$ref]),
        closedByParentAllOf,
      );
      return;
    }
    if (Array.isArray(schema.allOf)) {
      const objAllOf = schema.allOf.some((branch) => {
        if (!isJsonNode(branch)) return false;
        const target = typeof branch.$ref === 'string' ? resolveRef(branch.$ref) : branch;
        if (!target) return false;
        return (
          target.type === 'object' ||
          (isJsonNode(target.properties) && Object.keys(target.properties).length > 0)
        );
      });
      if (
        objAllOf &&
        !closedByParentAllOf &&
        schema.unevaluatedProperties !== false &&
        schema.additionalProperties !== false
      ) {
        openRequests.push(`${ptr} [allOf]`);
      }
      schema.allOf.forEach((sub, idx) =>
        checkRequestNode(sub, `${ptr}/allOf/${idx}`, visited, objAllOf || closedByParentAllOf),
      );
    }
    if (Array.isArray(schema.oneOf)) {
      schema.oneOf.forEach((sub, idx) =>
        checkRequestNode(sub, `${ptr}/oneOf/${idx}`, visited, false),
      );
    }
    if (Array.isArray(schema.anyOf)) {
      schema.anyOf.forEach((sub, idx) =>
        checkRequestNode(sub, `${ptr}/anyOf/${idx}`, visited, false),
      );
    }
    if (schema.items) checkRequestNode(schema.items, `${ptr}/items`, visited, false);
    if (isJsonNode(schema.additionalProperties)) {
      checkRequestNode(schema.additionalProperties, `${ptr}/additionalProperties`, visited, false);
    }
    if (isJsonNode(schema.patternProperties)) {
      for (const [pat, val] of Object.entries(schema.patternProperties)) {
        checkRequestNode(val, `${ptr}/patternProperties/${pat}`, visited, false);
      }
    }
    const hasProps = isJsonNode(schema.properties) && Object.keys(schema.properties).length > 0;
    const isObj =
      schema.type === 'object' ||
      (Array.isArray(schema.type) && schema.type.includes('object')) ||
      hasProps;
    const isDynamicMap =
      isJsonNode(schema.additionalProperties) ||
      schema.additionalProperties === true ||
      isJsonNode(schema.patternProperties);
    if (
      isObj &&
      !isDynamicMap &&
      !Array.isArray(schema.allOf) &&
      !Array.isArray(schema.oneOf) &&
      !Array.isArray(schema.anyOf) &&
      !closedByParentAllOf
    ) {
      if (schema.additionalProperties !== false && schema.unevaluatedProperties !== false) {
        openRequests.push(ptr);
      }
    }
    if (isJsonNode(schema.properties)) {
      for (const [key, val] of Object.entries(schema.properties)) {
        checkRequestNode(val, `${ptr}/properties/${key}`, visited, false);
      }
    }
  };

  const paths = OPENAPI_SPEC.paths;
  assert.ok(isJsonNode(paths), 'expected openapi paths');
  let requestBodiesChecked = 0;
  for (const [routePath, item] of Object.entries(paths)) {
    if (!isJsonNode(item)) continue;
    for (const method of ['get', 'post', 'put', 'patch', 'delete']) {
      const op = item[method];
      if (!isJsonNode(op) || !op.requestBody) continue;
      let rb: unknown = op.requestBody;
      if (isJsonNode(rb) && typeof rb.$ref === 'string') rb = resolveRef(rb.$ref);
      if (!isJsonNode(rb) || !isJsonNode(rb.content)) continue;
      const json = rb.content['application/json'];
      if (!isJsonNode(json) || !isJsonNode(json.schema)) continue;
      requestBodiesChecked++;
      checkRequestNode(json.schema, `${method.toUpperCase()} ${routePath}`, new Set(), false);
    }
  }
  assert.ok(requestBodiesChecked > 0, 'expected at least one JSON requestBody schema');
  assert.deepEqual(
    openRequests,
    [],
    `fixed JSON request object schemas missing closure: ${openRequests.join(', ')}`,
  );

  const closedResponses = new Set<string>();
  const checkResponseNode = (schema: unknown, ptr: string, visited: Set<string>): void => {
    if (!isJsonNode(schema)) return;
    if (typeof schema.$ref === 'string') {
      if (visited.has(schema.$ref)) return;
      const target = resolveRef(schema.$ref);
      if (target) checkResponseNode(target, schema.$ref, new Set([...visited, schema.$ref]));
      return;
    }
    if (schema.additionalProperties === false || schema.unevaluatedProperties === false) {
      closedResponses.add(ptr);
    }
    for (const kw of ['allOf', 'oneOf', 'anyOf'] as const) {
      const arr = schema[kw];
      if (Array.isArray(arr)) {
        arr.forEach((sub, idx) => checkResponseNode(sub, `${ptr}/${kw}/${idx}`, visited));
      }
    }
    if (schema.items) checkResponseNode(schema.items, `${ptr}/items`, visited);
    if (isJsonNode(schema.properties)) {
      for (const [key, val] of Object.entries(schema.properties)) {
        checkResponseNode(val, `${ptr}/properties/${key}`, visited);
      }
    }
    if (isJsonNode(schema.additionalProperties)) {
      checkResponseNode(schema.additionalProperties, `${ptr}/additionalProperties`, visited);
    }
  };
  for (const [routePath, item] of Object.entries(paths)) {
    if (!isJsonNode(item)) continue;
    for (const method of ['get', 'post', 'put', 'patch', 'delete']) {
      const op = item[method];
      if (!isJsonNode(op) || !isJsonNode(op.responses)) continue;
      for (const [status, rawResp] of Object.entries(op.responses)) {
        const resp =
          isJsonNode(rawResp) && typeof rawResp.$ref === 'string'
            ? resolveRef(rawResp.$ref)
            : rawResp;
        if (!isJsonNode(resp) || !isJsonNode(resp.content)) continue;
        const json = resp.content['application/json'];
        if (!isJsonNode(json) || !isJsonNode(json.schema)) continue;
        checkResponseNode(json.schema, `${method.toUpperCase()} ${routePath} ${status}`, new Set());
      }
    }
  }
  assert.deepEqual(
    [...closedResponses].sort(),
    [],
    `response schemas must remain open: ${[...closedResponses].join(', ')}`,
  );
});

interface ValidationResult {
  errors: string[];
  evaluatedProps: Set<string>;
}

function matchesType(value: unknown, expected: string): boolean {
  switch (expected) {
    case 'null':
      return value === null;
    case 'boolean':
      return typeof value === 'boolean';
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'string':
      return typeof value === 'string';
    case 'array':
      return Array.isArray(value);
    case 'object':
      return isJsonNode(value);
    default:
      return true;
  }
}

// Local JSON Schema 2020-12 / OpenAPI 3.1 subset validator supporting allOf + unevaluatedProperties.
function validateSchema(schema: JsonNode, value: unknown, ptr: string): ValidationResult {
  if (typeof schema.$ref === 'string') {
    const target = resolveRef(schema.$ref);
    if (!target)
      return { errors: [`${ptr}: unresolved $ref ${schema.$ref}`], evaluatedProps: new Set() };
    return validateSchema(target, value, ptr);
  }
  const errors: string[] = [];
  const evaluatedProps = new Set<string>();

  if (Object.hasOwn(schema, 'const') && JSON.stringify(value) !== JSON.stringify(schema.const)) {
    errors.push(`${ptr}: expected const ${JSON.stringify(schema.const)}`);
  }
  if (
    Array.isArray(schema.enum) &&
    !schema.enum.some((e) => JSON.stringify(value) === JSON.stringify(e))
  ) {
    errors.push(`${ptr}: value ${JSON.stringify(value)} not in enum`);
  }
  if (typeof schema.type === 'string') {
    if (!matchesType(value, schema.type)) {
      errors.push(`${ptr}: expected type ${schema.type}`);
      return { errors, evaluatedProps };
    }
  } else if (Array.isArray(schema.type)) {
    if (!schema.type.some((t) => typeof t === 'string' && matchesType(value, t))) {
      errors.push(`${ptr}: expected one of types ${schema.type.join('|')}`);
      return { errors, evaluatedProps };
    }
  }

  if (Array.isArray(schema.allOf)) {
    for (const sub of schema.allOf.filter(isJsonNode)) {
      const res = validateSchema(sub, value, ptr);
      errors.push(...res.errors);
      for (const prop of res.evaluatedProps) evaluatedProps.add(prop);
    }
  }
  if (Array.isArray(schema.anyOf)) {
    const branchResults = schema.anyOf
      .filter(isJsonNode)
      .map((sub) => validateSchema(sub, value, ptr));
    const passing = branchResults.filter((r) => r.errors.length === 0);
    if (passing.length === 0) {
      errors.push(`${ptr}: did not match anyOf`);
    } else {
      for (const res of passing) {
        for (const prop of res.evaluatedProps) evaluatedProps.add(prop);
      }
    }
  }
  if (Array.isArray(schema.oneOf)) {
    const branchResults = schema.oneOf
      .filter(isJsonNode)
      .map((sub) => validateSchema(sub, value, ptr));
    const passing = branchResults.filter((r) => r.errors.length === 0);
    if (passing.length !== 1) {
      errors.push(`${ptr}: expected exactly 1 oneOf match, got ${passing.length}`);
    } else if (passing[0]) {
      for (const prop of passing[0].evaluatedProps) evaluatedProps.add(prop);
    }
  }

  if (typeof value === 'string') {
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) {
      errors.push(`${ptr}: length ${value.length} < minLength ${schema.minLength}`);
    }
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) {
      errors.push(`${ptr}: length ${value.length} > maxLength ${schema.maxLength}`);
    }
    if (typeof schema.pattern === 'string') {
      const re = new RegExp(schema.pattern);
      if (!re.test(value)) errors.push(`${ptr}: "${value}" does not match /${schema.pattern}/`);
    }
  }
  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      errors.push(`${ptr}: ${value} < minimum ${schema.minimum}`);
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      errors.push(`${ptr}: ${value} > maximum ${schema.maximum}`);
    }
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
      errors.push(`${ptr}: items ${value.length} < minItems ${schema.minItems}`);
    }
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
      errors.push(`${ptr}: items ${value.length} > maxItems ${schema.maxItems}`);
    }
    if (isJsonNode(schema.items)) {
      for (let i = 0; i < value.length; i++) {
        errors.push(...validateSchema(schema.items, value[i], `${ptr}[${i}]`).errors);
      }
    }
  }
  if (isJsonNode(value)) {
    const keys = Object.keys(value);
    if (typeof schema.minProperties === 'number' && keys.length < schema.minProperties) {
      errors.push(`${ptr}: properties ${keys.length} < minProperties ${schema.minProperties}`);
    }
    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required) {
        if (typeof reqKey === 'string' && !Object.hasOwn(value, reqKey)) {
          errors.push(`${ptr}: missing required property "${reqKey}"`);
        }
      }
    }
    const localEvaluated = new Set<string>();
    if (isJsonNode(schema.properties)) {
      for (const [propKey, propSchema] of Object.entries(schema.properties)) {
        if (!Object.hasOwn(value, propKey) || !isJsonNode(propSchema)) continue;
        localEvaluated.add(propKey);
        evaluatedProps.add(propKey);
        errors.push(...validateSchema(propSchema, value[propKey], `${ptr}.${propKey}`).errors);
      }
    }
    if (isJsonNode(schema.patternProperties)) {
      const entries = Object.entries(schema.patternProperties).filter(([, s]) => isJsonNode(s));
      for (const [pat, patSchema] of entries) {
        const re = new RegExp(pat);
        for (const key of keys.filter((k) => re.test(k))) {
          localEvaluated.add(key);
          evaluatedProps.add(key);
          errors.push(...validateSchema(patSchema as JsonNode, value[key], `${ptr}.${key}`).errors);
        }
      }
    }
    if (schema.additionalProperties === false) {
      for (const key of keys) {
        if (!localEvaluated.has(key)) errors.push(`${ptr}: unexpected property "${key}"`);
      }
    } else if (isJsonNode(schema.additionalProperties)) {
      for (const key of keys) {
        if (localEvaluated.has(key)) continue;
        evaluatedProps.add(key);
        errors.push(
          ...validateSchema(schema.additionalProperties, value[key], `${ptr}.${key}`).errors,
        );
      }
    }
    if (schema.unevaluatedProperties === false) {
      for (const key of keys) {
        if (!evaluatedProps.has(key)) errors.push(`${ptr}: unexpected property "${key}"`);
      }
    }
  }
  return { errors, evaluatedProps };
}

test('OpenAPI contract: 4-consumer synthetic payloads pass and unknown properties are rejected', () => {
  const cases: Array<{ consumer: string; method: string; path: string; payload: JsonNode }> = [
    // Web
    {
      consumer: 'web',
      method: 'PUT',
      path: '/api/gates/{phone}/prefs',
      payload: {
        requireStrongAdmin: true,
        gateConfig: { siteName: 'Synthetic Gate', areaCodes: '10 Area Codes' },
        features: { floors: false, elevators: true },
        tracker: { enabled: true, tracker1: true, tracker2: false },
        alerts: {
          extraRecipients: [{ email: 'ops@example.test', categories: ['gateFailures'] }],
          repeatedDenied: { enabled: true, threshold: 5, windowMinutes: 10 },
        },
        residentPortal: { enabled: true, buzzEnabled: false, maxRerollsPerDay: 2 },
      },
    },
    {
      consumer: 'web',
      method: 'POST',
      path: '/api/gates/{phone}/residents',
      payload: {
        directoryCode: '105',
        name: 'Doe, Jane',
        areaCode: '214',
        phone: '5550142',
        entryCode: '4821',
        email: 'jane@example.test',
        portalEnabled: true,
      },
    },
    {
      consumer: 'web',
      method: 'PUT',
      path: '/api/gates/{phone}/residents/{code}',
      payload: {
        name: 'Doe, Jane',
        email: 'jane@example.test',
        portalEnabled: false,
      },
    },
    {
      consumer: 'web',
      method: 'POST',
      path: '/api/gates/{phone}/share',
      payload: { email: 'helper@example.test', role: 'editor' },
    },
    {
      consumer: 'web',
      method: 'DELETE',
      path: '/api/me',
      payload: { confirm: true },
    },
    {
      consumer: 'web',
      method: 'POST',
      path: '/api/gates/{phone}/bridges/ota/releases',
      payload: {
        version: '1.2.3',
        boardVariant: 'p4-eth',
        binaryBase64: 'AAAA',
        pqSig: { alg: 'ml-dsa-65', keyId: 'key-1', sigB64: 'AQIDBA==' },
      },
    },
    {
      consumer: 'web',
      method: 'POST',
      path: '/api/sso/start',
      payload: { provider: 'corp-sso', invite: 'inv-token-123' },
    },
    {
      consumer: 'web',
      method: 'POST',
      path: '/api/me/sso/start',
      payload: { provider: 'corp-sso', password: 'synthetic-password' },
    },
    // Android
    {
      consumer: 'android',
      method: 'POST',
      path: '/api/sso/native-exchange',
      payload: { code: 'auth-code-1', verifier: 'pkce-verifier-1' },
    },
    {
      consumer: 'android',
      method: 'POST',
      path: '/api/social/native-exchange',
      payload: { code: 'social-code-1', verifier: 'pkce-verifier-2' },
    },
    {
      consumer: 'android',
      method: 'POST',
      path: '/api/gates/{phone}/relays/{relay}/pulse',
      payload: { pulseSeconds: 4, reason: 'Synthetic arrival' },
    },
    {
      consumer: 'android',
      method: 'POST',
      path: '/api/me/fcm',
      payload: { token: 'synthetic-fcm-token', label: 'Synthetic Phone' },
    },
    // Windows
    {
      consumer: 'windows',
      method: 'PUT',
      path: '/api/gates/{phone}/relays',
      payload: { '1': true, holdMinutes: 10, reason: 'Delivery truck' },
    },
    {
      consumer: 'windows',
      method: 'PUT',
      path: '/api/gates/{phone}/relays',
      payload: { '1': false, reason: 'Cleared' },
    },
    {
      consumer: 'windows',
      method: 'POST',
      path: '/api/gates/{phone}/send',
      payload: { confirm: true, expectedDiffHash: 'abc123' },
    },
    {
      consumer: 'windows',
      method: 'POST',
      path: '/api/gates/{phone}/local-sync/begin',
      payload: { what: 'residents' },
    },
    // MCP
    {
      consumer: 'mcp',
      method: 'PUT',
      path: '/api/gates/{phone}/relays',
      payload: { '0': true, holdMinutes: 5, reason: 'Courier arriving' },
    },
    {
      consumer: 'mcp',
      method: 'POST',
      path: '/api/gates/{phone}/relays/{relay}/pulse',
      payload: { pulseSeconds: 4, reason: 'Visitor access' },
    },
    {
      consumer: 'mcp',
      method: 'POST',
      path: '/api/gates/{phone}/send',
      payload: { confirm: true, expectedDiffHash: 'deadbeef' },
    },
  ];

  for (const tc of cases) {
    const schema = requestSchemaOf(tc.method, tc.path);
    const label = `${tc.consumer} ${tc.method} ${tc.path}`;
    const valid = validateSchema(schema, tc.payload, '$');
    assert.deepEqual(
      valid.errors,
      [],
      `expected valid payload for ${label}: ${valid.errors.join('; ')}`,
    );

    const bad = validateSchema(schema, { ...tc.payload, __unexpectedField: true }, '$');
    assert.ok(
      bad.errors.some((e) => e.includes('__unexpectedField')),
      `expected unknown property rejection for ${label}, got: ${bad.errors.join('; ')}`,
    );
  }

  // Non-digit relay key must be rejected by PUT /api/gates/{phone}/relays patternProperties.
  const relaysSchema = requestSchemaOf('PUT', '/api/gates/{phone}/relays');
  const badRelayKey = validateSchema(relaysSchema, { notARelay: true }, '$');
  assert.ok(
    badRelayKey.errors.some((e) => e.includes('notARelay')),
    `expected non-digit relay key rejection, got: ${badRelayKey.errors.join('; ')}`,
  );
});

test('OpenAPI contract: Wave 2 endpoints and schema fields are documented', () => {
  const schemas = OPENAPI_SPEC.components;
  assert.ok(isJsonNode(schemas) && isJsonNode(schemas.schemas), 'missing components.schemas');
  const compSchemas = schemas.schemas;

  const sessionReply = compSchemas.SessionReply;
  assert.ok(isJsonNode(sessionReply) && isJsonNode(sessionReply.properties));
  assert.ok(Object.hasOwn(sessionReply.properties, 'isServerAdmin'));
  assert.ok(Object.hasOwn(sessionReply.properties, 'pendingShareInviteCount'));

  const meSchema = responseSchemaOf('GET', '/api/me', '200');
  assert.ok(isJsonNode(meSchema.properties));
  assert.ok(Object.hasOwn(meSchema.properties, 'isServerAdmin'));
  assert.ok(Object.hasOwn(meSchema.properties, 'pendingShareInviteCount'));

  const otaRelease = compSchemas.BridgeOtaRelease;
  assert.ok(isJsonNode(otaRelease) && isJsonNode(otaRelease.properties));
  assert.ok(Object.hasOwn(otaRelease.properties, 'gatePhone'));
  assert.ok(Object.hasOwn(otaRelease.properties, 'source'));
  assert.ok(!Object.hasOwn(otaRelease.properties, 'filePath'));

  const shareInvite = compSchemas.GateShareInvite;
  assert.ok(isJsonNode(shareInvite) && isJsonNode(shareInvite.properties));
  for (const field of [
    'id',
    'phone',
    'targetUsername',
    'role',
    'portalCode',
    'invitedBy',
    'invitedByKind',
    'status',
    'createdAt',
    'expiresAt',
    'respondedAt',
  ]) {
    assert.ok(Object.hasOwn(shareInvite.properties, field), `GateShareInvite missing ${field}`);
  }

  const errorSchema = compSchemas.Error;
  assert.ok(isJsonNode(errorSchema) && isJsonNode(errorSchema.properties));
  assert.ok(Object.hasOwn(errorSchema.properties, 'reauthProvider'));
  assert.ok(Object.hasOwn(errorSchema.properties, 'strongRequired'));

  const sendPreview = compSchemas.SendPreview;
  assert.ok(isJsonNode(sendPreview) && isJsonNode(sendPreview.properties));
  assert.ok(Object.hasOwn(sendPreview.properties, 'diffHash'));

  const prefs = compSchemas.Prefs;
  assert.ok(isJsonNode(prefs) && isJsonNode(prefs.properties));
  assert.ok(Object.hasOwn(prefs.properties, 'features'));

  const paths = OPENAPI_SPEC.paths;
  assert.ok(isJsonNode(paths), 'missing paths');
  for (const [method, routePath] of [
    ['get', '/api/gates/{phone}/share-invites'],
    ['delete', '/api/gates/{phone}/share-invites/{id}'],
    ['get', '/api/me/share-invites'],
    ['post', '/api/me/share-invites/{id}/accept'],
    ['post', '/api/me/share-invites/{id}/decline'],
    ['post', '/api/gates/{phone}/bridges/ota/releases'],
    ['get', '/api/admin/login-audit'],
    ['delete', '/api/me'],
    ['get', '/api/sso/begin'],
  ] as const) {
    const item = paths[routePath];
    assert.ok(
      isJsonNode(item) && isJsonNode(item[method]),
      `missing ${method.toUpperCase()} ${routePath}`,
    );
  }

  for (const [method, routePath, statuses] of [
    ['post', '/api/gates/{phone}/share', ['200', '202', '400', '401', '403', '404', '409']],
    [
      'put',
      '/api/gates/{phone}/users/{username}',
      ['200', '202', '400', '401', '403', '404', '409'],
    ],
    ['post', '/api/gates/{phone}/users', ['201', '400', '401', '403', '409', '502']],
    ['delete', '/api/gates/{phone}/users/{username}', ['200', '401', '403', '404', '409']],
    [
      'post',
      '/api/gates/{phone}/users/{username}/invite',
      ['200', '401', '403', '404', '409', '503'],
    ],
    [
      'post',
      '/api/gates/{phone}/users/{username}/force-password-reset',
      ['200', '400', '401', '403', '404', '409'],
    ],
    ['delete', '/api/gates/{phone}/users/{username}/mfa', ['200', '401', '403', '404', '409']],
  ] as const) {
    const item = paths[routePath];
    assert.ok(isJsonNode(item) && isJsonNode(item[method]), `missing ${method} ${routePath}`);
    const responses = item[method].responses;
    assert.ok(isJsonNode(responses), `missing responses for ${method} ${routePath}`);
    for (const status of statuses) {
      assert.ok(
        Object.hasOwn(responses, status),
        `missing ${status} on ${method.toUpperCase()} ${routePath}`,
      );
    }
  }

  const shareBody = requestSchemaOf('POST', '/api/gates/{phone}/share');
  assert.ok(isJsonNode(shareBody.properties) && isJsonNode(shareBody.properties.role));
  assert.deepEqual(shareBody.properties.role.enum, ['admin', 'editor', 'readonly']);

  const putUserBodyRef = requestSchemaOf('PUT', '/api/gates/{phone}/users/{username}');
  const putUserBody =
    typeof putUserBodyRef.$ref === 'string' ? resolveRef(putUserBodyRef.$ref) : putUserBodyRef;
  assert.ok(
    putUserBody && isJsonNode(putUserBody.properties) && isJsonNode(putUserBody.properties.role),
  );
  assert.deepEqual(putUserBody.properties.role.enum, ['admin', 'editor', 'readonly', 'resident']);

  const put202 = responseSchemaOf('PUT', '/api/gates/{phone}/users/{username}', '202');
  const share202 = responseSchemaOf('POST', '/api/gates/{phone}/share', '202');
  assert.deepEqual(put202, share202);
});
