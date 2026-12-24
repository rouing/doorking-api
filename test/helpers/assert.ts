import assert from 'node:assert/strict';

// Asserts that a value is neither null nor undefined and returns it narrowed.
export function must<T>(value: T | null | undefined, message?: string): T {
  assert.notEqual(value, null, message ?? 'Expected non-null value');
  assert.notEqual(value, undefined, message ?? 'Expected defined value');
  return value as T;
}

// Narrowing assertion helper for test invariants.
export function assertDefined<T>(
  value: T | null | undefined,
  message?: string,
): asserts value is T {
  assert.notEqual(value, null, message ?? 'Expected non-null value');
  assert.notEqual(value, undefined, message ?? 'Expected defined value');
}
