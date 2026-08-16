const test = require('node:test');
const assert = require('node:assert');
const {
  workoutSchema,
  planSchema,
  toAnthropicSchema,
  toGeminiSchema,
  normalizeWorkout,
  normalizePlan,
  makeWorkoutCheck,
  makePlanCheck
} = require('./schemas');

const validWorkout = {
  day: 'Tuesday',
  type: 'Tempo Run',
  distance: 10,
  description: 'Threshold work: comfortably hard, controlled.',
  notes: 'TSB is slightly negative so the tempo block stays short.',
  segments: [
    { type: 'Warm-up', distance: 2, pace: '6:10' },
    { type: 'Tempo', distance: 6, pace: '4:50', paceRange: { min: '4:45', max: '4:55' } },
    { type: 'Cool-down', distance: 2, pace: '6:10' }
  ]
};

test('workoutSchema accepts a well-formed workout', () => {
  assert.strictEqual(workoutSchema.safeParse(validWorkout).success, true);
});

test('workoutSchema rejects unknown workout types and malformed paces', () => {
  assert.strictEqual(
    workoutSchema.safeParse({ ...validWorkout, type: 'Yoga' }).success,
    false
  );
  assert.strictEqual(
    workoutSchema.safeParse({
      ...validWorkout,
      segments: [{ type: 'Tempo', distance: 5, pace: '4:75' }]
    }).success,
    false
  );
  assert.strictEqual(
    workoutSchema.safeParse({
      ...validWorkout,
      segments: [{ type: 'Tempo', distance: 5, pace: '4:45-4:55' }]
    }).success,
    false,
    'a range in the single pace field would zero out every time estimate downstream'
  );
});

test('workoutSchema rejects a description over 200 characters', () => {
  assert.strictEqual(
    workoutSchema.safeParse({ ...validWorkout, description: 'x'.repeat(201) }).success,
    false
  );
});

test('normalizeWorkout forces a rest day to zero distance and no segments', () => {
  const out = normalizeWorkout({
    day: 'Monday',
    type: 'Rest Day',
    distance: 5,
    description: 'Rest.',
    segments: [{ type: 'Easy', distance: 5, pace: '6:00' }]
  });
  assert.strictEqual(out.distance, 0);
  assert.deepStrictEqual(out.segments, []);
});

test('normalizeWorkout reconciles the headline distance with its segments', () => {
  const out = normalizeWorkout({ ...validWorkout, distance: 14 });
  assert.strictEqual(out.distance, 10, 'segments sum to 10, so the headline follows them');
});

test('normalizeWorkout leaves a small rounding difference alone', () => {
  const out = normalizeWorkout({ ...validWorkout, distance: 10.2 });
  assert.strictEqual(out.distance, 10.2);
});

test('normalizeWorkout orders a reversed pace range', () => {
  const out = normalizeWorkout({
    ...validWorkout,
    segments: [{ type: 'Tempo', distance: 10, pace: '4:50', paceRange: { min: '4:55', max: '4:45' } }]
  });
  assert.deepStrictEqual(out.segments[0].paceRange, { min: '4:45', max: '4:55' });
});

test('normalizePlan sorts weeks and recomputes a wrong weekly total', () => {
  const out = normalizePlan({
    weeks: [
      {
        weekNumber: 2,
        phase: 'base',
        totalKm: 99,
        runs: [
          { day: 'Tuesday', type: 'Easy Run', distance: 8, description: 'Easy.' },
          { day: 'Sunday', type: 'Long Run', distance: 16, description: 'Long.' }
        ]
      },
      { weekNumber: 1, phase: 'base', totalKm: 24, runs: [] }
    ]
  });
  assert.deepStrictEqual(out.weeks.map((w) => w.weekNumber), [1, 2]);
  assert.strictEqual(out.weeks[1].totalKm, 24, 'stated 99 but the runs add to 24');
});

test('makeWorkoutCheck rejects a hard session next to an existing hard day', () => {
  const check = makeWorkoutCheck({
    expectedDay: 'Tuesday',
    availableDays: ['Tuesday', 'Thursday', 'Sunday'],
    adjacentHardDays: ['Monday'],
    weekTotalKm: 40
  });
  const problems = check(validWorkout);
  assert.strictEqual(problems.length, 1);
  assert.match(problems[0], /Monday/);
});

test('makeWorkoutCheck allows an easy session next to a hard day', () => {
  const check = makeWorkoutCheck({
    expectedDay: 'Tuesday',
    availableDays: ['Tuesday', 'Thursday', 'Sunday'],
    adjacentHardDays: ['Monday'],
    weekTotalKm: 40
  });
  const easy = { ...validWorkout, type: 'Easy Run' };
  assert.deepStrictEqual(check(easy), []);
});

test('makeWorkoutCheck treats an oversized long run as a hard session', () => {
  const check = makeWorkoutCheck({
    expectedDay: 'Sunday',
    availableDays: ['Sunday'],
    adjacentHardDays: ['Saturday'],
    weekTotalKm: 30
  });
  const long = { ...validWorkout, day: 'Sunday', type: 'Long Run', distance: 16 };
  assert.strictEqual(check(long).length, 1, '16km is over 25% of a 30km week');
});

test('makeWorkoutCheck rejects the wrong day and unavailable days', () => {
  const check = makeWorkoutCheck({
    expectedDay: 'Wednesday',
    availableDays: ['Tuesday', 'Thursday'],
    adjacentHardDays: [],
    weekTotalKm: 40
  });
  const problems = check({ ...validWorkout, day: 'Tuesday' });
  assert.strictEqual(problems.length, 2, 'wrong day, and Wednesday is not available');
});

function buildPlan(weekCount, overrides = {}) {
  return {
    weeks: Array.from({ length: weekCount }, (_, i) => ({
      weekNumber: i + 1,
      phase: 'base',
      totalKm: 40,
      runs: [
        { day: 'Tuesday', type: 'Easy Run', distance: 8, description: 'Easy.' },
        { day: 'Thursday', type: 'Tempo Run', distance: 10, description: 'Tempo.' },
        { day: 'Sunday', type: 'Long Run', distance: 22, description: 'Long.' }
      ],
      ...overrides
    }))
  };
}

const planCheckArgs = {
  expectedWeeks: 4,
  availableDays: ['Tuesday', 'Thursday', 'Sunday'],
  runsPerWeek: 3,
  longRunDay: 'Sunday'
};

test('makePlanCheck accepts a conforming plan', () => {
  assert.deepStrictEqual(makePlanCheck(planCheckArgs)(buildPlan(4)), []);
});

test('makePlanCheck rejects the wrong number of weeks', () => {
  const problems = makePlanCheck(planCheckArgs)(buildPlan(3));
  assert.ok(problems.some((p) => /exactly 4 weeks/.test(p)));
});

test('makePlanCheck rejects runs on unavailable days', () => {
  const plan = buildPlan(4, {
    runs: [
      { day: 'Monday', type: 'Easy Run', distance: 8, description: 'Easy.' },
      { day: 'Thursday', type: 'Tempo Run', distance: 10, description: 'Tempo.' },
      { day: 'Sunday', type: 'Long Run', distance: 22, description: 'Long.' }
    ]
  });
  const problems = makePlanCheck(planCheckArgs)(plan);
  assert.ok(problems.some((p) => /unavailable days \(Monday\)/.test(p)));
});

test('makePlanCheck rejects the wrong runs per week', () => {
  const plan = buildPlan(4, {
    runs: [{ day: 'Sunday', type: 'Long Run', distance: 22, description: 'Long.' }]
  });
  const problems = makePlanCheck(planCheckArgs)(plan);
  assert.ok(problems.some((p) => /exactly 3 runs/.test(p)));
});

test('makePlanCheck tolerates one week without a long run but not most', () => {
  const noLongRun = buildPlan(4, {
    runs: [
      { day: 'Tuesday', type: 'Easy Run', distance: 8, description: 'Easy.' },
      { day: 'Thursday', type: 'Tempo Run', distance: 10, description: 'Tempo.' },
      { day: 'Sunday', type: 'Easy Run', distance: 22, description: 'Not long.' }
    ]
  });
  assert.ok(makePlanCheck(planCheckArgs)(noLongRun).some((p) => /Long Run/.test(p)));

  const mostlyFine = buildPlan(4);
  mostlyFine.weeks[3].runs[2] = { day: 'Sunday', type: 'Race Pace', distance: 5, description: 'Race week.' };
  assert.deepStrictEqual(makePlanCheck(planCheckArgs)(mostlyFine), []);
});

test('toAnthropicSchema drops keywords Anthropic structured outputs reject', () => {
  const json = JSON.stringify(toAnthropicSchema(workoutSchema));
  for (const keyword of ['minimum', 'maximum', 'maxLength', 'minLength', 'pattern', 'minItems', '$schema']) {
    assert.ok(!json.includes(`"${keyword}"`), `${keyword} should have been stripped`);
  }
  const schema = toAnthropicSchema(workoutSchema);
  assert.strictEqual(schema.additionalProperties, false);
  assert.ok(schema.required.includes('day'));
  assert.ok(schema.properties.segments.items.properties.pace);
});

test('toGeminiSchema uses proto type names and drops unsupported keywords', () => {
  const schema = toGeminiSchema(workoutSchema);
  assert.strictEqual(schema.type, 'OBJECT');
  assert.strictEqual(schema.properties.distance.type, 'NUMBER');
  assert.strictEqual(schema.properties.segments.type, 'ARRAY');
  assert.strictEqual(schema.properties.segments.items.type, 'OBJECT');
  assert.deepStrictEqual(schema.properties.day.enum.length, 7);

  const json = JSON.stringify(schema);
  for (const keyword of ['additionalProperties', '$schema', 'pattern', 'maxLength']) {
    assert.ok(!json.includes(`"${keyword}"`), `${keyword} should have been stripped`);
  }
});

test('planSchema rejects a plan longer than the 24-week cap', () => {
  assert.strictEqual(planSchema.safeParse(buildPlan(25)).success, false);
});
