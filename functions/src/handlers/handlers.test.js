const test = require('node:test');
const assert = require('node:assert');

const provider = require('../ai/provider');
const { generateWorkout } = require('./generateWorkout');
const { generateTrainingPlan } = require('./generateTrainingPlan');
const { requireAllowedUser, validateConfig, validateFocus, GuardError } = require('./guards');
const { RateLimitError } = require('../usage/rateLimit');
const { AiProviderError } = require('../ai/errors');

const NOW = new Date('2026-08-16T09:00:00Z');
const DAY_MS = 24 * 60 * 60 * 1000;

const CONFIG = {
  raceDate: '2026-11-15',
  raceDistance: 42200,
  goalType: 'time',
  goalTime: 225,
  runsPerWeek: 4,
  availableDays: ['Tuesday', 'Thursday', 'Saturday', 'Sunday'],
  longRunDay: 'Sunday',
  weeksUntilRace: 12
};

const AUTH = { uid: 'user-1', token: { email: 'me@example.com', email_verified: true } };

const PLAN_DOC = {
  metadata: { totalWeeks: 12, runsPerWeek: 4 },
  weeks: [
    {
      weekNumber: 3,
      phase: 'build',
      totalKm: 46,
      runs: [
        { day: 'Tuesday', type: 'Intervals', distance: 10, description: '6x800m.' },
        { day: 'Thursday', type: 'Easy Run', distance: 8, description: 'Easy.' },
        { day: 'Saturday', type: 'Easy Run', distance: 8, description: 'Easy.' },
        { day: 'Sunday', type: 'Long Run', distance: 20, description: 'Long.' }
      ]
    }
  ]
};

const VALID_WORKOUT = {
  day: 'Thursday',
  type: 'Easy Run',
  distance: 8,
  description: 'Easy aerobic running, conversational throughout.',
  notes: 'Kept easy because Tuesday was intervals.',
  segments: [{ type: 'Easy Run', distance: 8, pace: '6:00', paceRange: { min: '5:45', max: '6:15' } }]
};

function buildValidPlan(weeks = 12) {
  return {
    weeks: Array.from({ length: weeks }, (_, i) => ({
      weekNumber: i + 1,
      phase: 'base',
      totalKm: 46,
      runs: [
        { day: 'Tuesday', type: 'Easy Run', distance: 8, description: 'Easy.' },
        { day: 'Thursday', type: 'Tempo Run', distance: 10, description: 'Tempo.' },
        { day: 'Saturday', type: 'Easy Run', distance: 8, description: 'Easy.' },
        { day: 'Sunday', type: 'Long Run', distance: 20, description: 'Long.' }
      ]
    }))
  };
}

/** Fake Firestore covering the query shapes these handlers use. */
function fakeDb({ activities = [], segments = [], settings = {}, plan = PLAN_DOC } = {}) {
  const rateLimits = new Map();
  const usage = [];

  const snapshotOf = (rows) => ({
    empty: rows.length === 0,
    docs: rows.map((data, i) => ({ id: `doc-${i}`, data: () => data }))
  });

  const query = (rows) => {
    const chain = {
      where: () => chain,
      orderBy: () => chain,
      limit: () => chain,
      get: async () => snapshotOf(rows)
    };
    return chain;
  };

  const db = {
    usage,
    rateLimits,
    collection(name) {
      if (name === 'activities') return query(activities);
      if (name === 'segments') return query(segments);
      if (name === 'aiUsage') {
        return { add: async (record) => usage.push(record) };
      }
      if (name === 'aiRateLimits') {
        return { doc: (id) => ({ path: `aiRateLimits/${id}` }) };
      }
      if (name === 'users') {
        return {
          doc: () => ({
            collection: (sub) => {
              if (sub === 'settings') {
                return {
                  doc: () => ({
                    get: async () => ({ exists: true, data: () => settings })
                  })
                };
              }
              return query(plan ? [plan] : []);
            }
          })
        };
      }
      throw new Error(`unexpected collection: ${name}`);
    },
    async runTransaction(fn) {
      return fn({
        get: async (ref) => ({ exists: rateLimits.has(ref.path), data: () => rateLimits.get(ref.path) }),
        set: (ref, data) => rateLimits.set(ref.path, data)
      });
    }
  };

  return db;
}

function buildActivities(count = 60) {
  return Array.from({ length: count }, (_, i) => ({
    type: 'Run',
    start_date: new Date(NOW.getTime() - i * 2 * DAY_MS).toISOString(),
    distance: 10000,
    moving_time: 3300,
    average_heartrate: 150
  }));
}

/** Script the model's replies. */
function stubProvider(responses) {
  const calls = [];
  const original = provider.generate;
  provider.generate = async (args) => {
    calls.push(args);
    const next = responses[Math.min(calls.length - 1, responses.length - 1)];
    if (next instanceof Error) throw next;
    return {
      json: next,
      usage: { inputTokens: 800, outputTokens: 300, cacheReadTokens: 0, cacheWriteTokens: 0 },
      provider: 'gemini',
      model: 'gemini-test'
    };
  };
  return { calls, restore: () => { provider.generate = original; } };
}

function withEnv(overrides) {
  const previous = {};
  Object.entries(overrides).forEach(([key, value]) => {
    previous[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  });
  return () => {
    Object.entries(previous).forEach(([key, value]) => {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    });
  };
}

const ALLOWED = { AI_ALLOWED_EMAILS: 'me@example.com', GEMINI_API_KEY: 'test-key', ANTHROPIC_API_KEY: 'unset' };

// --- guards -----------------------------------------------------------------

test('an unauthenticated caller is rejected', () => {
  const restore = withEnv(ALLOWED);
  try {
    assert.throws(() => requireAllowedUser(null), (err) => err.code === 'unauthenticated');
    assert.throws(() => requireAllowedUser({}), (err) => err.code === 'unauthenticated');
  } finally {
    restore();
  }
});

test('a signed-in but non-allowlisted account is rejected', () => {
  const restore = withEnv(ALLOWED);
  try {
    assert.throws(
      () => requireAllowedUser({ uid: 'x', token: { email: 'someone@else.com', email_verified: true } }),
      (err) => err.code === 'permission-denied'
    );
  } finally {
    restore();
  }
});

test('an unverified email is rejected', () => {
  const restore = withEnv(ALLOWED);
  try {
    assert.throws(
      () => requireAllowedUser({ uid: 'x', token: { email: 'me@example.com', email_verified: false } }),
      (err) => err.code === 'permission-denied'
    );
  } finally {
    restore();
  }
});

test('an empty allowlist denies everyone rather than allowing everyone', () => {
  const restore = withEnv({ ...ALLOWED, AI_ALLOWED_EMAILS: '' });
  try {
    assert.throws(() => requireAllowedUser(AUTH), (err) => err.details?.reason === 'not-configured');
  } finally {
    restore();
  }
});

test('the allowlist ignores case and surrounding whitespace', () => {
  const restore = withEnv({ ...ALLOWED, AI_ALLOWED_EMAILS: ' Me@Example.com , other@x.com ' });
  try {
    assert.deepStrictEqual(requireAllowedUser(AUTH), { userId: 'user-1', email: 'me@example.com' });
  } finally {
    restore();
  }
});

test('validateConfig rejects configurations the plan generator cannot honour', () => {
  assert.throws(() => validateConfig({ ...CONFIG, raceDate: '15/11/2026' }), GuardError);
  assert.throws(() => validateConfig({ ...CONFIG, runsPerWeek: 9 }), GuardError);
  assert.throws(
    () => validateConfig({ ...CONFIG, runsPerWeek: 5, availableDays: ['Monday', 'Tuesday'] }),
    /not enough available days/
  );
  assert.throws(() => validateConfig({ ...CONFIG, longRunDay: 'Monday' }), /one of the available days/);
  assert.throws(() => validateConfig({ ...CONFIG, weeksUntilRace: 2 }), /between 4 and 24/);
  assert.throws(() => validateConfig({ ...CONFIG, weeksUntilRace: 40 }), /between 4 and 24/);
  assert.throws(() => validateConfig({ ...CONFIG, goalType: 'time', goalTime: 0 }), /positive number of minutes/);
});

test('validateConfig accepts a sound configuration and drops a stale goal time', () => {
  const clean = validateConfig({ ...CONFIG, goalType: 'completion', goalTime: 225 });
  assert.strictEqual(clean.goalTime, null);
  assert.strictEqual(clean.weeksUntilRace, 12);
});

test('validateFocus requires a resolved calendar day', () => {
  assert.throws(() => validateFocus({ date: '2026-08-20', dayName: 'Funday', weekNumber: 3 }), GuardError);
  assert.throws(() => validateFocus({ date: 'tomorrow', dayName: 'Thursday', weekNumber: 3 }), GuardError);
  assert.throws(() => validateFocus({ date: '2026-08-20', dayName: 'Thursday', weekNumber: 0 }), GuardError);
  assert.deepStrictEqual(validateFocus({ date: '2026-08-20', dayName: 'Thursday', weekNumber: 3 }), {
    date: '2026-08-20',
    dayName: 'Thursday',
    weekNumber: 3
  });
});

// --- generateWorkout --------------------------------------------------------

test('generateWorkout returns a validated workout tagged with its provenance', async (t) => {
  const restore = withEnv(ALLOWED);
  const stub = stubProvider([VALID_WORKOUT]);
  t.after(() => { stub.restore(); restore(); });

  const db = fakeDb({ activities: buildActivities(), settings: { aiProvider: 'gemini' } });
  const result = await generateWorkout({
    db,
    auth: AUTH,
    data: { config: CONFIG, focus: { date: '2026-08-20', dayName: 'Thursday', weekNumber: 3 } },
    now: NOW
  });

  assert.strictEqual(result.workout.day, 'Thursday');
  assert.strictEqual(result.workout.source, 'llm');
  assert.strictEqual(result.workout.provider, 'gemini');
  assert.strictEqual(result.workout.model, 'gemini-test');
  assert.strictEqual(result.workout.generatedAt, NOW.toISOString());
  assert.strictEqual(db.usage.length, 1, 'the call is logged');
  assert.strictEqual(db.usage[0].feature, 'workout');
});

test('generateWorkout tells the model which neighbouring days are already hard', async (t) => {
  const restore = withEnv(ALLOWED);
  // Wednesday is not an available training day, so a rest day is the only
  // acceptable answer here.
  const restDay = {
    day: 'Wednesday',
    type: 'Rest Day',
    distance: 0,
    description: 'Rest between Tuesday intervals and Thursday easy running.',
    segments: []
  };
  const stub = stubProvider([restDay]);
  t.after(() => { stub.restore(); restore(); });

  const result = await generateWorkout({
    db: fakeDb({ activities: buildActivities() }),
    auth: AUTH,
    // Wednesday sits between Tuesday's intervals and Thursday's easy run.
    data: { config: CONFIG, focus: { date: '2026-08-19', dayName: 'Wednesday', weekNumber: 3 } },
    now: NOW
  });

  const prompt = stub.calls[0].user;
  assert.match(prompt, />> 2026-08-19 Wednesday/);
  assert.match(prompt, /Tuesday: Intervals 10km/);
  assert.match(prompt, /Thursday: Easy Run 8km/);
  assert.strictEqual(result.workout.type, 'Rest Day');
});

test('generateWorkout will not schedule a run on an unavailable day', async (t) => {
  const restore = withEnv(ALLOWED);
  const easyOnWednesday = { ...VALID_WORKOUT, day: 'Wednesday' };
  const stub = stubProvider([easyOnWednesday, easyOnWednesday]);
  t.after(() => { stub.restore(); restore(); });

  await assert.rejects(
    () =>
      generateWorkout({
        db: fakeDb({ activities: buildActivities() }),
        auth: AUTH,
        data: { config: CONFIG, focus: { date: '2026-08-19', dayName: 'Wednesday', weekNumber: 3 } },
        now: NOW
      }),
    (err) => err.exhausted === true
  );
  assert.match(stub.calls[1].user, /not an available training day/);
});

test('generateWorkout rejects a hard session next to an existing one, then falls through', async (t) => {
  const restore = withEnv(ALLOWED);
  // The model insists on intervals the day after Tuesday's intervals, twice.
  const stubborn = { ...VALID_WORKOUT, day: 'Wednesday', type: 'Intervals' };
  const stub = stubProvider([stubborn, stubborn]);
  t.after(() => { stub.restore(); restore(); });

  const db = fakeDb({ activities: buildActivities() });

  await assert.rejects(
    () =>
      generateWorkout({
        db,
        auth: AUTH,
        data: { config: CONFIG, focus: { date: '2026-08-19', dayName: 'Wednesday', weekNumber: 3 } },
        now: NOW
      }),
    (err) => err.exhausted === true
  );

  assert.strictEqual(stub.calls.length, 2, 'one retry, no more');
  assert.match(stub.calls[1].user, /already holds a hard session/);
  assert.strictEqual(db.usage[0].outcome, 'validation-failed', 'the wasted tokens are still recorded');
});

test('generateWorkout refuses to run when no provider is configured', async (t) => {
  const restore = withEnv({ AI_ALLOWED_EMAILS: 'me@example.com', GEMINI_API_KEY: 'unset', ANTHROPIC_API_KEY: '' });
  t.after(restore);

  await assert.rejects(
    () =>
      generateWorkout({
        db: fakeDb(),
        auth: AUTH,
        data: { config: CONFIG, focus: { date: '2026-08-20', dayName: 'Thursday', weekNumber: 3 } },
        now: NOW
      }),
    (err) => err.details?.reason === 'not-configured'
  );
});

test('generateWorkout enforces the hourly quota', async (t) => {
  const restore = withEnv(ALLOWED);
  const stub = stubProvider([VALID_WORKOUT]);
  t.after(() => { stub.restore(); restore(); });

  const db = fakeDb({ activities: buildActivities() });
  const call = () =>
    generateWorkout({
      db,
      auth: AUTH,
      data: { config: CONFIG, focus: { date: '2026-08-20', dayName: 'Thursday', weekNumber: 3 } },
      now: NOW
    });

  for (let i = 0; i < 20; i += 1) await call();
  await assert.rejects(call, RateLimitError);
});

test('generateWorkout does not consume quota for an unauthorised caller', async (t) => {
  const restore = withEnv(ALLOWED);
  t.after(restore);

  const db = fakeDb();
  await assert.rejects(
    () => generateWorkout({ db, auth: null, data: { config: CONFIG }, now: NOW }),
    (err) => err.code === 'unauthenticated'
  );
  assert.strictEqual(db.rateLimits.size, 0);
});

test('a provider outage surfaces as a provider error, not a validation failure', async (t) => {
  const restore = withEnv(ALLOWED);
  const stub = stubProvider([new AiProviderError('503 upstream', { provider: 'gemini', status: 503 })]);
  t.after(() => { stub.restore(); restore(); });

  await assert.rejects(
    () =>
      generateWorkout({
        db: fakeDb({ activities: buildActivities() }),
        auth: AUTH,
        data: { config: CONFIG, focus: { date: '2026-08-20', dayName: 'Thursday', weekNumber: 3 } },
        now: NOW
      }),
    (err) => err.name === 'AiProviderError' && err.status === 503
  );
});

// --- generateTrainingPlan ---------------------------------------------------

test('generateTrainingPlan returns the requested number of weeks, without segments', async (t) => {
  const restore = withEnv(ALLOWED);
  const stub = stubProvider([buildValidPlan(12)]);
  t.after(() => { stub.restore(); restore(); });

  const db = fakeDb({ activities: buildActivities() });
  const result = await generateTrainingPlan({ db, auth: AUTH, data: { config: CONFIG }, now: NOW });

  assert.strictEqual(result.plan.weeks.length, 12);
  assert.strictEqual(result.plan.source, 'llm');
  assert.ok(!('startDate' in result.plan.weeks[0]), 'dates are the client’s job — it knows the timezone');
  assert.ok(!('segments' in result.plan.weeks[0].runs[0]), 'segments are expanded client-side');
  assert.strictEqual(db.usage[0].feature, 'plan');
});

test('generateTrainingPlan retries a short plan and then gives up', async (t) => {
  const restore = withEnv(ALLOWED);
  const stub = stubProvider([buildValidPlan(8), buildValidPlan(8)]);
  t.after(() => { stub.restore(); restore(); });

  await assert.rejects(
    () => generateTrainingPlan({ db: fakeDb({ activities: buildActivities() }), auth: AUTH, data: { config: CONFIG }, now: NOW }),
    (err) => err.exhausted === true
  );

  assert.match(stub.calls[1].user, /Return exactly 12 weeks; you returned 8/);
});

test('generateTrainingPlan recovers when the retry is correct', async (t) => {
  const restore = withEnv(ALLOWED);
  const stub = stubProvider([buildValidPlan(8), buildValidPlan(12)]);
  t.after(() => { stub.restore(); restore(); });

  const result = await generateTrainingPlan({
    db: fakeDb({ activities: buildActivities() }),
    auth: AUTH,
    data: { config: CONFIG },
    now: NOW
  });

  assert.strictEqual(result.plan.weeks.length, 12);
  assert.strictEqual(result.attempts, 2);
});

test('generateTrainingPlan enforces the daily quota', async (t) => {
  const restore = withEnv(ALLOWED);
  const stub = stubProvider([buildValidPlan(12)]);
  t.after(() => { stub.restore(); restore(); });

  const db = fakeDb({ activities: buildActivities() });
  const call = () => generateTrainingPlan({ db, auth: AUTH, data: { config: CONFIG }, now: NOW });

  for (let i = 0; i < 5; i += 1) await call();
  await assert.rejects(call, (err) => err instanceof RateLimitError && /5 full plans per day/.test(err.message));
});

test('the user setting picks the provider, and a client cannot override it', async (t) => {
  const restore = withEnv({ ...ALLOWED, ANTHROPIC_API_KEY: 'test-claude-key' });
  const stub = stubProvider([buildValidPlan(12)]);
  t.after(() => { stub.restore(); restore(); });

  await generateTrainingPlan({
    db: fakeDb({ activities: buildActivities(), settings: { aiProvider: 'claude' } }),
    auth: AUTH,
    // A client trying to force the other provider is simply ignored.
    data: { config: CONFIG, provider: 'gemini' },
    now: NOW
  });

  assert.strictEqual(stub.calls[0].provider, 'claude');
});
