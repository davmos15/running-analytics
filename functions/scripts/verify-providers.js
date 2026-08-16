#!/usr/bin/env node
/**
 * Make one real call to each configured provider and print what came back.
 *
 * This is the check that cannot be done in unit tests: that the model IDs are
 * current, that structured output actually produces schema-valid JSON, and what
 * a call really costs.
 *
 *   cd functions
 *   GEMINI_API_KEY=... ANTHROPIC_API_KEY=... node scripts/verify-providers.js
 *
 * It also lists the Gemini models your key can use, so the configured ID can be
 * pinned from the live list rather than from documentation.
 */

const { PROVIDERS, MODELS, MAX_TOKENS, estimateCostUsd, providerConfigured } = require('../src/config');
const { generateStructured } = require('../src/ai/pipeline');
const { SYSTEM_PROMPT, buildWorkoutUserPrompt } = require('../src/ai/prompts');
const { workoutSchema, normalizeWorkout, makeWorkoutCheck } = require('../src/ai/schemas');
const { buildAthleteContext } = require('../src/context/buildAthleteContext');

const NOW = new Date();
const DAY_MS = 24 * 60 * 60 * 1000;

function fixtureContext() {
  const activities = [];
  for (let week = 0; week < 26; week += 1) {
    for (let run = 0; run < 4; run += 1) {
      const km = run === 0 ? 18 : 10;
      activities.push({
        type: 'Run',
        start_date: new Date(NOW.getTime() - (week * 7 + run) * DAY_MS).toISOString(),
        distance: km * 1000,
        moving_time: km * 330,
        average_heartrate: 150
      });
    }
  }

  const focusDate = new Date(NOW.getTime() + 4 * DAY_MS);
  const dayName = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][
    focusDate.getUTCDay()
  ];

  return buildAthleteContext({
    activities,
    segments: [
      { distance: '5K', distanceMeters: 5000, time: 1245, date: new Date(NOW.getTime() - 20 * DAY_MS) },
      { distance: '10K', distanceMeters: 10000, time: 2680, date: new Date(NOW.getTime() - 40 * DAY_MS) }
    ],
    config: {
      raceDate: new Date(NOW.getTime() + 84 * DAY_MS).toISOString().split('T')[0],
      raceDistance: 42200,
      goalType: 'time',
      goalTime: 225,
      runsPerWeek: 4,
      availableDays: ['Tuesday', 'Thursday', 'Saturday', 'Sunday'],
      longRunDay: 'Sunday',
      weeksUntilRace: 12
    },
    now: NOW,
    mode: 'workout',
    focus: { date: focusDate.toISOString().split('T')[0], dayName, weekNumber: 1 },
    plan: {
      weeks: [
        {
          weekNumber: 1,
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
    }
  });
}

async function listGeminiModels() {
  if (!providerConfigured(PROVIDERS.GEMINI)) return;

  console.log('\n── Gemini models available to this key ──');
  try {
    const response = await fetch('https://generativelanguage.googleapis.com/v1beta/models', {
      headers: { 'x-goog-api-key': process.env.GEMINI_API_KEY }
    });
    if (!response.ok) {
      console.log(`  could not list models: ${response.status} ${(await response.text()).slice(0, 200)}`);
      return;
    }
    const { models = [] } = await response.json();
    const usable = models
      .filter((m) => (m.supportedGenerationMethods || []).includes('generateContent'))
      .map((m) => m.name.replace(/^models\//, ''))
      .sort();

    usable.filter((id) => id.includes('flash')).forEach((id) => console.log(`  ${id}`));

    const configured = MODELS[PROVIDERS.GEMINI];
    console.log(
      usable.includes(configured)
        ? `\n  configured GEMINI_MODEL "${configured}" is available ✓`
        : `\n  configured GEMINI_MODEL "${configured}" is NOT in the list above ✗\n` +
            '  set GEMINI_MODEL to one of them (functions:secrets or env) before deploying'
    );
  } catch (err) {
    console.log(`  could not list models: ${err.message}`);
  }
}

async function verify(providerName) {
  console.log(`\n── ${providerName} (${MODELS[providerName]}) ──`);

  if (!providerConfigured(providerName)) {
    console.log('  no key configured, skipping');
    return;
  }

  const context = fixtureContext();
  const started = Date.now();

  try {
    const result = await generateStructured({
      system: SYSTEM_PROMPT,
      user: buildWorkoutUserPrompt(context),
      schema: workoutSchema,
      normalize: normalizeWorkout,
      check: makeWorkoutCheck({
        expectedDay: context.focus.dayName,
        availableDays: context.config.availableDays,
        adjacentHardDays: [],
        weekTotalKm: context.focus.weekTotalKm
      }),
      maxTokens: MAX_TOKENS.workout,
      providerName,
      timeoutMs: 60000
    });

    const cost = estimateCostUsd(result.model, result.usage);
    console.log(`  ok in ${((Date.now() - started) / 1000).toFixed(1)}s after ${result.attempts} attempt(s)`);
    console.log(
      `  tokens: ${result.usage.inputTokens} in / ${result.usage.outputTokens} out` +
        (result.usage.cacheReadTokens ? ` (${result.usage.cacheReadTokens} cached)` : '') +
        `  ≈ $${cost.toFixed(6)}`
    );
    console.log(`  ${result.data.type}, ${result.data.distance}km — ${result.data.description}`);
    if (result.data.notes) console.log(`  notes: ${result.data.notes}`);
    result.data.segments.forEach((s) => {
      const range = s.paceRange ? ` (${s.paceRange.min}–${s.paceRange.max})` : '';
      console.log(`    • ${s.type}: ${s.distance}km @ ${s.pace}${range}/km`);
    });
  } catch (err) {
    console.log(`  FAILED: ${err.name}: ${err.message}`);
    if (err.usage) console.log(`  tokens spent anyway: ${JSON.stringify(err.usage)}`);
    process.exitCode = 1;
  }
}

(async () => {
  console.log('Verifying LLM providers with a real single-workout generation.\n');
  await listGeminiModels();
  await verify(PROVIDERS.GEMINI);
  await verify(PROVIDERS.CLAUDE);
  console.log('');
})();
