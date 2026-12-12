import test from 'node:test';
import assert from 'node:assert/strict';
import * as rootExports from '../lib/index.js';
import {
  STRUCTURED_OUTPUT_MODES,
  DEFAULT_STRUCTURED_OUTPUT_MODE,
  MAX_OUTPUT_SCHEMA_BYTES,
  parseStructuredOutputModeStrict,
  resolveStructuredOutputMode,
  structuredOutputFlags,
  validateOutputSchema,
} from '../lib/structured-output.js';

test('constants & re-exports', () => {
  assert.deepEqual(STRUCTURED_OUTPUT_MODES, ['always', 'without_tools', 'off']);
  assert.equal(Object.isFrozen(STRUCTURED_OUTPUT_MODES), true);
  assert.equal(DEFAULT_STRUCTURED_OUTPUT_MODE, 'without_tools');
  assert.equal(MAX_OUTPUT_SCHEMA_BYTES, 32768);
  assert.equal(rootExports.STRUCTURED_OUTPUT_MODES, STRUCTURED_OUTPUT_MODES);
  assert.equal(rootExports.DEFAULT_STRUCTURED_OUTPUT_MODE, DEFAULT_STRUCTURED_OUTPUT_MODE);
  assert.equal(rootExports.MAX_OUTPUT_SCHEMA_BYTES, MAX_OUTPUT_SCHEMA_BYTES);
  assert.equal(rootExports.parseStructuredOutputModeStrict, parseStructuredOutputModeStrict);
  assert.equal(rootExports.resolveStructuredOutputMode, resolveStructuredOutputMode);
  assert.equal(rootExports.structuredOutputFlags, structuredOutputFlags);
  assert.equal(rootExports.validateOutputSchema, validateOutputSchema);
});

test('parseStructuredOutputModeStrict normalizes valid strings and rejects invalid/blank/non-string', () => {
  assert.equal(parseStructuredOutputModeStrict('always'), 'always');
  assert.equal(parseStructuredOutputModeStrict('  ALWAYS  '), 'always');
  assert.equal(parseStructuredOutputModeStrict('Without_Tools'), 'without_tools');
  assert.equal(parseStructuredOutputModeStrict('\tOFF\n'), 'off');
  assert.equal(parseStructuredOutputModeStrict(''), null);
  assert.equal(parseStructuredOutputModeStrict('   '), null);
  assert.equal(parseStructuredOutputModeStrict('unknown'), null);
  assert.equal(parseStructuredOutputModeStrict(null), null);
  assert.equal(parseStructuredOutputModeStrict(undefined), null);
  assert.equal(parseStructuredOutputModeStrict(123), null);
  assert.equal(parseStructuredOutputModeStrict({}), null);
});

test('resolveStructuredOutputMode defaults silently on empty and warns on non-empty invalid', () => {
  const warnings = [];
  const warn = (msg) => warnings.push(msg);

  assert.equal(resolveStructuredOutputMode(undefined, { warn }), 'without_tools');
  assert.equal(resolveStructuredOutputMode(null, { warn }), 'without_tools');
  assert.equal(resolveStructuredOutputMode('', { warn }), 'without_tools');
  assert.equal(resolveStructuredOutputMode('   ', { warn }), 'without_tools');
  assert.equal(resolveStructuredOutputMode(' ALWAYS ', { warn }), 'always');
  assert.equal(resolveStructuredOutputMode('off', { warn }), 'off');
  assert.equal(warnings.length, 0);

  assert.equal(resolveStructuredOutputMode('invalid_mode', { warn }), 'without_tools');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /invalid_mode/);

  assert.equal(resolveStructuredOutputMode(42, { warn }), 'without_tools');
  assert.equal(warnings.length, 2);
});

test('structuredOutputFlags maps modes to native flags', () => {
  assert.deepEqual(structuredOutputFlags('always'), {
    nativeStructuredOutput: true,
    nativeStructuredOutputWithTools: true,
  });
  assert.deepEqual(structuredOutputFlags('without_tools'), {
    nativeStructuredOutput: true,
    nativeStructuredOutputWithTools: false,
  });
  assert.deepEqual(structuredOutputFlags('off'), {
    nativeStructuredOutput: false,
    nativeStructuredOutputWithTools: false,
  });
  assert.deepEqual(structuredOutputFlags(undefined), {
    nativeStructuredOutput: true,
    nativeStructuredOutputWithTools: false,
  });
});

test('validateOutputSchema checks plain non-empty object and 32768-byte UTF-8 limit', () => {
  const INVALID = 'invalid_output_schema: outputSchema must be a non-empty JSON Schema object';
  const TOO_LARGE = 'output_schema_too_large: outputSchema exceeds max size 32768 bytes';

  assert.equal(validateOutputSchema({ type: 'object', properties: { ok: { type: 'boolean' } } }), null);
  assert.equal(validateOutputSchema(null), INVALID);
  assert.equal(validateOutputSchema(undefined), INVALID);
  assert.equal(validateOutputSchema([]), INVALID);
  assert.equal(validateOutputSchema(['a']), INVALID);
  assert.equal(validateOutputSchema({}), INVALID);
  assert.equal(validateOutputSchema('{"type":"object"}'), INVALID);
  assert.equal(validateOutputSchema(123), INVALID);
  assert.equal(validateOutputSchema(new Date()), INVALID);

  const circular = {};
  circular.self = circular;
  assert.equal(validateOutputSchema(circular), INVALID);

  // Exact boundary: {"a":"..."} has 8 bytes overhead
  const exact = { a: 'x'.repeat(MAX_OUTPUT_SCHEMA_BYTES - 8) };
  assert.equal(Buffer.byteLength(JSON.stringify(exact), 'utf8'), MAX_OUTPUT_SCHEMA_BYTES);
  assert.equal(validateOutputSchema(exact), null);

  const overByOne = { a: 'x'.repeat(MAX_OUTPUT_SCHEMA_BYTES - 7) };
  assert.equal(Buffer.byteLength(JSON.stringify(overByOne), 'utf8'), MAX_OUTPUT_SCHEMA_BYTES + 1);
  assert.equal(validateOutputSchema(overByOne), TOO_LARGE);

  // Multibyte UTF-8 (each Chinese char is 3 bytes)
  const multibyteOver = { a: '中'.repeat(11000) };
  assert.equal(validateOutputSchema(multibyteOver), TOO_LARGE);
});
