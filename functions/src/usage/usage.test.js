const test = require('node:test');
const assert = require('node:assert');

const { consumeRateLimit, RateLimitError } = require('./rateLimit');
const { logUsage } = require('./logUsage');
const { estimateCostUsd } = require('../config');

/** Minimal in-memory stand-in for the bits of Firestore these modules use. */
function fakeDb({ failWrites = false } = {}) {
  const store = new Map();
  const added = [];

  return {
    store,
    added,
    collection(name) {
      return {
        doc: (id) => ({ path: `${name}/${id}` }),
        add: async (data) => {
          if (failWrites) throw new Error('firestore unavailable');
          added.push(data);
          return { id: `${name}_${added.length}` };
        }
      };
    },
    async runTransaction(fn) {
      return fn({
        get: async (ref) => ({ exists: store.has(ref.path), data: () => store.get(ref.path) }),
        set: (ref, data) => store.set(ref.path, data)
      });
    }
  };
}

const T0 = new Date('2026-08-16T10:00:00Z');

test('the first call of a window is allowed and counted', async () => {
  const db = fakeDb();
  const result = await consumeRateLimit({ db, userId: 'u1', feature: 'workout', now: T0 });

  assert.strictEqual(result.used, 1);
  assert.strictEqual(result.limit, 20);
  assert.strictEqual(result.remaining, 19);
  assert.strictEqual(db.store.get('aiRateLimits/u1__workout').count, 1);
});

test('calls accumulate up to the limit and then are refused', async () => {
  const db = fakeDb();
  for (let i = 0; i < 20; i += 1) {
    await consumeRateLimit({ db, userId: 'u1', feature: 'workout', now: T0 });
  }

  await assert.rejects(
    () => consumeRateLimit({ db, userId: 'u1', feature: 'workout', now: T0 }),
    (err) => {
      assert.ok(err instanceof RateLimitError);
      assert.strictEqual(err.limit, 20);
      assert.match(err.message, /20 workout generations per hour/);
      assert.ok(err.retryAfterMinutes > 0, 'the client can tell the user when to come back');
      return true;
    }
  );
});

test('the window resets once the period has elapsed', async () => {
  const db = fakeDb();
  for (let i = 0; i < 20; i += 1) {
    await consumeRateLimit({ db, userId: 'u1', feature: 'workout', now: T0 });
  }

  const later = new Date(T0.getTime() + 61 * 60 * 1000);
  const result = await consumeRateLimit({ db, userId: 'u1', feature: 'workout', now: later });
  assert.strictEqual(result.used, 1, 'a fresh hour starts a fresh count');
});

test('the window does not reset early', async () => {
  const db = fakeDb();
  for (let i = 0; i < 20; i += 1) {
    await consumeRateLimit({ db, userId: 'u1', feature: 'workout', now: T0 });
  }

  const stillInside = new Date(T0.getTime() + 59 * 60 * 1000);
  await assert.rejects(() => consumeRateLimit({ db, userId: 'u1', feature: 'workout', now: stillInside }), RateLimitError);
});

test('plans have their own, much tighter, daily quota', async () => {
  const db = fakeDb();
  for (let i = 0; i < 5; i += 1) {
    await consumeRateLimit({ db, userId: 'u1', feature: 'plan', now: T0 });
  }

  await assert.rejects(
    () => consumeRateLimit({ db, userId: 'u1', feature: 'plan', now: T0 }),
    (err) => /5 full plans per day/.test(err.message)
  );

  // The workout quota is a separate counter and is untouched.
  const workout = await consumeRateLimit({ db, userId: 'u1', feature: 'workout', now: T0 });
  assert.strictEqual(workout.used, 1);
});

test('quotas are per user', async () => {
  const db = fakeDb();
  for (let i = 0; i < 20; i += 1) {
    await consumeRateLimit({ db, userId: 'u1', feature: 'workout', now: T0 });
  }
  const other = await consumeRateLimit({ db, userId: 'u2', feature: 'workout', now: T0 });
  assert.strictEqual(other.used, 1);
});

test('an unknown feature is a programming error, not a silent pass', async () => {
  await assert.rejects(
    () => consumeRateLimit({ db: fakeDb(), userId: 'u1', feature: 'nonsense', now: T0 }),
    /Unknown rate-limited feature/
  );
});

test('logUsage records tokens and an estimated cost', async () => {
  const db = fakeDb();
  const record = await logUsage({
    db,
    userId: 'u1',
    feature: 'workout',
    provider: 'claude',
    model: 'claude-haiku-4-5',
    usage: { inputTokens: 1500, outputTokens: 400 },
    now: T0
  });

  assert.strictEqual(db.added.length, 1);
  assert.strictEqual(record.userId, 'u1');
  assert.strictEqual(record.inputTokens, 1500);
  assert.strictEqual(record.outputTokens, 400);
  // 1500 in at $1/M plus 400 out at $5/M = $0.0035
  assert.strictEqual(record.estimatedCostUsd, 0.0035);
  assert.strictEqual(record.outcome, 'success');
});

test('logUsage records failed attempts too — those tokens were still spent', async () => {
  const db = fakeDb();
  await logUsage({
    db,
    userId: 'u1',
    feature: 'plan',
    provider: 'claude',
    model: 'claude-haiku-4-5',
    usage: { inputTokens: 1500, outputTokens: 8000 },
    outcome: 'validation-failed',
    attempts: 2,
    now: T0
  });

  assert.strictEqual(db.added[0].outcome, 'validation-failed');
  assert.strictEqual(db.added[0].attempts, 2);
  assert.ok(db.added[0].estimatedCostUsd > 0);
});

test('logUsage never throws, so a logging outage cannot fail a generation', async () => {
  const db = fakeDb({ failWrites: true });
  const record = await logUsage({
    db,
    userId: 'u1',
    feature: 'workout',
    provider: 'gemini',
    model: 'gemini-3.7-flash',
    usage: { inputTokens: 1000, outputTokens: 300 },
    now: T0
  });
  assert.strictEqual(record.estimatedCostUsd, 0, 'free-tier Gemini is logged at zero cost');
});

test('estimateCostUsd prices cache reads and writes separately', () => {
  const fresh = estimateCostUsd('claude-haiku-4-5', { inputTokens: 1000000 });
  const cached = estimateCostUsd('claude-haiku-4-5', { cacheReadTokens: 1000000 });
  assert.strictEqual(fresh, 1);
  assert.strictEqual(cached, 0.1, 'cache reads are a tenth of fresh input');
});

test('estimateCostUsd falls back to zero for an unpriced model rather than guessing', () => {
  assert.strictEqual(estimateCostUsd('some-future-model', { inputTokens: 1000, outputTokens: 1000 }), 0);
});
