const test = require('node:test');
const assert = require('node:assert');
const { z } = require('zod');

const provider = require('./provider');
const { generateStructured } = require('./pipeline');
const { AiRetryableError, AiProviderError } = require('./errors');

const schema = z.object({ value: z.number(), label: z.string() });
const usage = { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 };

/** Replace the provider with a scripted sequence of responses. */
function stubProvider(responses) {
  const calls = [];
  const original = provider.generate;
  provider.generate = async (args) => {
    calls.push(args);
    const next = responses[calls.length - 1];
    if (typeof next === 'function') return next(args);
    if (next instanceof Error) throw next;
    return { json: next, usage, provider: 'gemini', model: 'test-model' };
  };
  return {
    calls,
    restore: () => {
      provider.generate = original;
    }
  };
}

const baseArgs = { system: 'sys', user: 'do the thing', schema, maxTokens: 500 };

test('returns validated data on the first attempt', async (t) => {
  const stub = stubProvider([{ value: 1, label: 'ok' }]);
  t.after(stub.restore);

  const result = await generateStructured(baseArgs);

  assert.deepStrictEqual(result.data, { value: 1, label: 'ok' });
  assert.strictEqual(result.attempts, 1);
  assert.strictEqual(result.provider, 'gemini');
  assert.strictEqual(result.model, 'test-model');
  assert.strictEqual(result.usage.inputTokens, 100);
  assert.strictEqual(stub.calls.length, 1);
});

test('retries once with the validation error appended, then succeeds', async (t) => {
  const stub = stubProvider([{ value: 'not a number', label: 'x' }, { value: 2, label: 'fixed' }]);
  t.after(stub.restore);

  const result = await generateStructured(baseArgs);

  assert.strictEqual(result.attempts, 2);
  assert.deepStrictEqual(result.data, { value: 2, label: 'fixed' });

  const retryPrompt = stub.calls[1].user;
  assert.match(retryPrompt, /previous response was rejected/i);
  assert.match(retryPrompt, /value/, 'the offending field is named for the model');
  assert.ok(retryPrompt.startsWith(baseArgs.user), 'the original prompt is preserved');

  assert.strictEqual(result.usage.inputTokens, 200, 'both attempts are billed');
  assert.strictEqual(result.usage.outputTokens, 40);
});

test('throws after a second schema failure so the caller can fall back', async (t) => {
  const stub = stubProvider([{ value: 'bad' }, { value: 'still bad' }]);
  t.after(stub.restore);

  await assert.rejects(
    () => generateStructured(baseArgs),
    (err) => {
      assert.strictEqual(err.exhausted, true);
      assert.strictEqual(err.usage.inputTokens, 200, 'wasted tokens are still reported');
      assert.match(err.message, /failed schema validation twice/);
      return true;
    }
  );
  assert.strictEqual(stub.calls.length, 2, 'exactly one retry, never a third call');
});

test('semantic check failures drive the retry the same way', async (t) => {
  const stub = stubProvider([{ value: 1, label: 'wrong' }, { value: 1, label: 'right' }]);
  t.after(stub.restore);

  const result = await generateStructured({
    ...baseArgs,
    check: (data) => (data.label === 'right' ? [] : ['label must be "right"'])
  });

  assert.strictEqual(result.attempts, 2);
  assert.match(stub.calls[1].user, /label must be "right"/);
});

test('normalize runs before the semantic check', async (t) => {
  const stub = stubProvider([{ value: 1, label: 'RIGHT' }]);
  t.after(stub.restore);

  const result = await generateStructured({
    ...baseArgs,
    normalize: (data) => ({ ...data, label: data.label.toLowerCase() }),
    check: (data) => (data.label === 'right' ? [] : ['label must be lowercase'])
  });

  assert.strictEqual(result.data.label, 'right');
  assert.strictEqual(stub.calls.length, 1);
});

test('a retryable provider error (truncation) is retried and its usage carried', async (t) => {
  const truncated = Object.assign(
    new AiRetryableError('cut off', 'Be more concise.'),
    { usage, model: 'test-model', provider: 'gemini' }
  );
  const stub = stubProvider([truncated, { value: 3, label: 'ok' }]);
  t.after(stub.restore);

  const result = await generateStructured(baseArgs);

  assert.strictEqual(result.attempts, 2);
  assert.strictEqual(result.usage.inputTokens, 200, 'the truncated attempt was still billed');
  assert.match(stub.calls[1].user, /Be more concise\./);
});

test('a provider error is not retried', async (t) => {
  const stub = stubProvider([new AiProviderError('401 unauthorized', { provider: 'claude', status: 401 })]);
  t.after(stub.restore);

  await assert.rejects(
    () => generateStructured(baseArgs),
    (err) => err.name === 'AiProviderError' && err.status === 401
  );
  assert.strictEqual(stub.calls.length, 1, 'retrying an auth failure would just burn latency');
});

test('the provider preference is passed through to the adapter', async (t) => {
  const stub = stubProvider([{ value: 1, label: 'ok' }]);
  t.after(stub.restore);

  await generateStructured({ ...baseArgs, providerName: 'claude' });

  assert.strictEqual(stub.calls[0].provider, 'claude');
});
