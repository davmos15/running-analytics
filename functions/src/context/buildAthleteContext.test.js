const test = require('node:test');
const assert = require('node:assert');

const {
  buildAthleteContext,
  weeklySummaries,
  personalBests,
  fitnessSnapshot,
  surroundingWeek,
  recentlyCompleted
} = require('./buildAthleteContext');
const { renderContext, buildWorkoutUserPrompt, buildPlanUserPrompt, SYSTEM_PROMPT } = require('../ai/prompts');
const { CONTEXT_TOKEN_BUDGET } = require('../config');

const NOW = new Date('2026-08-16T09:00:00Z'); // a Sunday
const DAY_MS = 24 * 60 * 60 * 1000;

/** Deterministic training history: `weeks` weeks of `runsPerWeek` runs. */
function buildActivities({ weeks = 26, runsPerWeek = 4, km = 10, withHeartRate = true } = {}) {
  const activities = [];
  for (let w = 0; w < weeks; w += 1) {
    for (let r = 0; r < runsPerWeek; r += 1) {
      const date = new Date(NOW.getTime() - (w * 7 + r) * DAY_MS);
      const distanceKm = r === 0 ? km * 1.8 : km;
      activities.push({
        type: 'Run',
        name: `Run ${w}-${r}`,
        start_date: date.toISOString(),
        distance: distanceKm * 1000,
        moving_time: distanceKm * 330,
        ...(withHeartRate ? { average_heartrate: 150 } : {})
      });
    }
  }
  return activities;
}

const SEGMENTS = [
  { distance: '5K', distanceMeters: 5000, time: 1290, date: new Date('2026-07-01T00:00:00Z') },
  { distance: '5K', distanceMeters: 5000, time: 1245, date: new Date('2026-08-01T00:00:00Z') },
  { distance: '10K', distanceMeters: 10000, time: 2680, date: new Date('2026-07-15T00:00:00Z') },
  { distance: '21.1K', distanceMeters: 21100, time: 6100, date: new Date('2026-06-20T00:00:00Z') },
  { distance: '3.7K', distanceMeters: 3700, time: 900, date: new Date('2026-07-20T00:00:00Z') }
];

const CONFIG = {
  raceDate: '2026-11-15',
  raceDistance: 42200,
  goalType: 'time',
  goalTime: 225,
  runsPerWeek: 4,
  availableDays: ['Tuesday', 'Thursday', 'Saturday', 'Sunday'],
  longRunDay: 'Sunday'
};

const PLAN = {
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

// --- weekly summaries -------------------------------------------------------

test('weeklySummaries returns eight buckets, oldest first', () => {
  const weeks = weeklySummaries(buildActivities(), NOW);
  assert.strictEqual(weeks.length, 8);
  assert.ok(weeks[0].weekStart < weeks[7].weekStart, 'oldest week comes first');
  weeks.forEach((w) => assert.match(w.weekStart, /^\d{4}-\d{2}-\d{2}$/));
});

test('weeklySummaries totals distance, counts runs and finds the longest', () => {
  const weeks = weeklySummaries(buildActivities({ runsPerWeek: 4, km: 10 }), NOW);
  const recent = weeks[weeks.length - 1];
  assert.strictEqual(recent.runs, 4);
  assert.strictEqual(recent.km, 48, '3 runs of 10km plus one of 18km');
  assert.strictEqual(recent.longest, 18);
  assert.strictEqual(recent.avgPace, '5:30');
});

test('weeklySummaries copes with no training at all', () => {
  const weeks = weeklySummaries([], NOW);
  assert.strictEqual(weeks.length, 8);
  assert.ok(weeks.every((w) => w.km === 0 && w.runs === 0 && w.avgPace === null));
});

// --- personal bests ---------------------------------------------------------

test('personalBests keeps the fastest effort per standard distance', () => {
  const bests = personalBests(SEGMENTS);
  const fiveK = bests.find((b) => b.distance === '5K');
  assert.strictEqual(fiveK.time, '20:45', 'the faster of the two 5Ks');
  assert.ok(bests.some((b) => b.distance === '21.1K'));
});

test('personalBests ignores non-standard distances', () => {
  assert.ok(!personalBests(SEGMENTS).some((b) => b.distance === '3.7K'));
});

// --- fitness ----------------------------------------------------------------

test('fitnessSnapshot reports nulls when there is no heart rate data', () => {
  const snapshot = fitnessSnapshot(buildActivities({ withHeartRate: false }), undefined, NOW);
  assert.strictEqual(snapshot.ctl, null);
  assert.strictEqual(snapshot.form, null);
});

test('fitnessSnapshot produces a plausible CTL/ATL/TSB from steady training', () => {
  const snapshot = fitnessSnapshot(buildActivities(), { restingHR: 60, maxHR: 190, gender: 'male' }, NOW);
  assert.ok(snapshot.ctl > 0, 'steady training builds chronic load');
  assert.ok(snapshot.atl > 0);
  assert.strictEqual(Math.round((snapshot.ctl - snapshot.atl) * 10) / 10, snapshot.tsb);
  assert.ok(['fresh', 'optimal', 'tired', 'fatigued'].includes(snapshot.form));
});

test('fitnessSnapshot registers fatigue after a hard block', () => {
  const steady = buildActivities({ weeks: 26, runsPerWeek: 3, km: 8 });
  const spike = buildActivities({ weeks: 1, runsPerWeek: 6, km: 20 });
  const snapshot = fitnessSnapshot([...spike, ...steady], undefined, NOW);
  assert.ok(snapshot.tsb < 0, 'a sudden load spike should push form negative');
});

// --- workout-only context ---------------------------------------------------

test('surroundingWeek reaches into the previous plan week for a Monday focus', () => {
  const plan = {
    weeks: [
      {
        weekNumber: 2,
        phase: 'build',
        totalKm: 44,
        runs: [{ day: 'Sunday', type: 'Long Run', distance: 20, description: 'Long.' }]
      },
      ...PLAN.weeks
    ]
  };

  const result = surroundingWeek({
    plan,
    focus: { date: '2026-08-17', dayName: 'Monday', weekNumber: 3 },
    availableDays: CONFIG.availableDays
  });

  const previousSunday = result.days.find((d) => d.date === '2026-08-16');
  assert.strictEqual(previousSunday.day, 'Sunday');
  assert.strictEqual(
    previousSunday.type,
    'Long Run',
    'a Monday workout must be able to see the long run it follows'
  );
});

test('surroundingWeek marks the focus day and dates the rest of the week around it', () => {
  const result = surroundingWeek({
    plan: PLAN,
    focus: { date: '2026-08-20', dayName: 'Thursday', weekNumber: 3 },
    availableDays: CONFIG.availableDays
  });

  assert.strictEqual(result.days.length, 7);
  assert.strictEqual(result.weekTotalKm, 46);
  assert.strictEqual(result.phase, 'build');

  const focusDay = result.days.find((d) => d.isFocus);
  assert.strictEqual(focusDay.day, 'Thursday');
  assert.strictEqual(focusDay.date, '2026-08-20');

  assert.strictEqual(result.days.find((d) => d.day === 'Monday').date, '2026-08-17');
  assert.strictEqual(result.days.find((d) => d.day === 'Sunday').date, '2026-08-23');
});

test('surroundingWeek carries existing workouts and flags unavailable days', () => {
  const result = surroundingWeek({
    plan: PLAN,
    focus: { date: '2026-08-20', dayName: 'Thursday', weekNumber: 3 },
    availableDays: CONFIG.availableDays
  });

  assert.strictEqual(result.days.find((d) => d.day === 'Tuesday').type, 'Intervals');
  assert.strictEqual(result.days.find((d) => d.day === 'Monday').type, null);
  assert.strictEqual(result.days.find((d) => d.day === 'Monday').available, false);
  assert.strictEqual(result.days.find((d) => d.day === 'Sunday').available, true);
});

test('surroundingWeek degrades gracefully when the week is missing', () => {
  const result = surroundingWeek({
    plan: { weeks: [] },
    focus: { date: '2026-08-20', dayName: 'Thursday', weekNumber: 9 },
    availableDays: CONFIG.availableDays
  });
  assert.deepStrictEqual(result.days, []);
});

test('recentlyCompleted only reaches back three days', () => {
  const recent = recentlyCompleted(buildActivities({ weeks: 2, runsPerWeek: 7, km: 6 }), '2026-08-16');
  assert.ok(recent.length > 0);
  assert.ok(recent.every((a) => a.date >= '2026-08-13' && a.date <= '2026-08-16'));
  assert.match(recent[0].pace, /^\d{1,2}:\d{2}$/);
});

// --- full context -----------------------------------------------------------

test('buildAthleteContext assembles the plan-mode summary', () => {
  const context = buildAthleteContext({
    activities: buildActivities(),
    segments: SEGMENTS,
    config: CONFIG,
    now: NOW,
    mode: 'plan'
  });

  assert.strictEqual(context.today, '2026-08-16');
  assert.strictEqual(context.weeks.length, 8);
  assert.ok(context.fitness.vdot > 30 && context.fitness.vdot < 70);
  assert.strictEqual(context.config.raceDistanceKm, 42.2);
  assert.strictEqual(context.config.goalTimeFormatted, '3h 45m');
  assert.strictEqual(context.config.weeksUntilRace, 12);
  assert.strictEqual(context.dataQuality.hasHeartRate, true);
  assert.ok(!context.focus, 'plan mode carries no single-day context');
});

test('buildAthleteContext adds focus, surrounding week and recent runs in workout mode', () => {
  const context = buildAthleteContext({
    activities: buildActivities(),
    segments: SEGMENTS,
    config: CONFIG,
    now: NOW,
    mode: 'workout',
    focus: { date: '2026-08-20', dayName: 'Thursday', weekNumber: 3 },
    plan: PLAN
  });

  assert.strictEqual(context.focus.dayName, 'Thursday');
  assert.strictEqual(context.focus.phase, 'build');
  assert.strictEqual(context.focus.weekTotalKm, 46);
  assert.strictEqual(context.surroundingWeek.length, 7);
  assert.ok(Array.isArray(context.recentlyCompleted));
});

test('buildAthleteContext survives an athlete with no history at all', () => {
  const context = buildAthleteContext({ activities: [], segments: [], config: CONFIG, now: NOW });
  assert.strictEqual(context.fitness.vdot, null);
  assert.strictEqual(context.dataQuality.activityCount, 0);
  assert.strictEqual(context.dataQuality.weeksOfData, 0);
  assert.ok(renderContext(context).includes('no logged runs'));
});

// --- the thing that actually controls cost ----------------------------------

/** Deliberately pessimistic: real tokenisers average nearer 4 chars/token. */
const estimateTokens = (text) => Math.ceil(text.length / 3.5);

test('the rendered context stays inside the token budget', () => {
  const context = buildAthleteContext({
    activities: buildActivities({ weeks: 26, runsPerWeek: 7 }),
    segments: SEGMENTS,
    config: CONFIG,
    now: NOW,
    mode: 'workout',
    focus: { date: '2026-08-20', dayName: 'Thursday', weekNumber: 3 },
    plan: PLAN
  });

  const workoutPrompt = buildWorkoutUserPrompt(context);
  const planPrompt = buildPlanUserPrompt(context);

  assert.ok(
    estimateTokens(workoutPrompt) < CONTEXT_TOKEN_BUDGET,
    `workout prompt is ~${estimateTokens(workoutPrompt)} tokens, budget ${CONTEXT_TOKEN_BUDGET}`
  );
  assert.ok(
    estimateTokens(planPrompt) < CONTEXT_TOKEN_BUDGET,
    `plan prompt is ~${estimateTokens(planPrompt)} tokens, budget ${CONTEXT_TOKEN_BUDGET}`
  );
});

test('the prompt never contains raw activity history', () => {
  const activities = buildActivities();
  const context = buildAthleteContext({ activities, segments: SEGMENTS, config: CONFIG, now: NOW });
  const prompt = buildPlanUserPrompt(context);

  assert.ok(!prompt.includes('Run 0-0'), 'individual activity names must not leak into the prompt');
  assert.ok(!prompt.includes('moving_time'));
  assert.ok(prompt.split('\n').length < 80, 'the context is a summary, not a log');
});

test('the system prompt is stable and complete', () => {
  assert.match(SYSTEM_PROMPT, /experienced distance running coach/);
  assert.match(SYSTEM_PROMPT, /Never place two hard sessions on consecutive days/);
  assert.match(SYSTEM_PROMPT, /No prose, no markdown fences/);
});
