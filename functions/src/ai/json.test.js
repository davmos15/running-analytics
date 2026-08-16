const test = require('node:test');
const assert = require('node:assert');
const { stripFences, parseModelJson } = require('./json');

test('stripFences removes markdown fences', () => {
  assert.strictEqual(stripFences('```json\n{"a":1}\n```'), '{"a":1}');
  assert.strictEqual(stripFences('```\n{"a":1}\n```'), '{"a":1}');
});

test('stripFences removes prose either side of the JSON body', () => {
  assert.strictEqual(stripFences('Here is your workout:\n{"a":1}'), '{"a":1}');
  assert.strictEqual(stripFences('{"a":1}\n\nHope that helps!'), '{"a":1}');
});

test('stripFences leaves clean JSON untouched', () => {
  assert.strictEqual(stripFences('{"a":1}'), '{"a":1}');
  assert.strictEqual(stripFences('  [1,2]  '), '[1,2]');
});

test('parseModelJson returns an object for fenced JSON', () => {
  assert.deepStrictEqual(parseModelJson('```json\n{"day":"Monday"}\n```'), { day: 'Monday' });
});

test('parseModelJson raises a retryable error with actionable feedback', () => {
  assert.throws(
    () => parseModelJson('not json at all'),
    (err) => err.retryable === true && /valid JSON/i.test(err.feedback)
  );
  assert.throws(() => parseModelJson(''), (err) => err.retryable === true);
  assert.throws(() => parseModelJson(null), (err) => err.retryable === true);
});
