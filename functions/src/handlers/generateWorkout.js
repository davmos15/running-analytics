const { MAX_TOKENS, TIMEOUT_MS, resolveProvider } = require('../config');
const { generateStructured } = require('../ai/pipeline');
const { SYSTEM_PROMPT, buildWorkoutUserPrompt } = require('../ai/prompts');
const { workoutSchema, normalizeWorkout, makeWorkoutCheck } = require('../ai/schemas');
const { buildAthleteContext, loadAthleteData } = require('../context/buildAthleteContext');
const { consumeRateLimit } = require('../usage/rateLimit');
const { logUsage } = require('../usage/logUsage');
const { requireAllowedUser, validateConfig, validateFocus, GuardError } = require('./guards');
const { loadSettings, loadLatestPlan, adjacentHardDays } = require('./shared');

/**
 * Generate one day's workout.
 *
 * Everything the model sees is assembled here from Firestore; the client sends
 * only which day it wants, and the plan configuration it already holds.
 */
async function generateWorkout({ db, auth, data = {}, now = new Date() }) {
  const { userId } = requireAllowedUser(auth);
  const config = validateConfig(data.config);
  const focus = validateFocus(data.focus);

  await consumeRateLimit({ db, userId, feature: 'workout', now });

  const [settings, plan] = await Promise.all([loadSettings(db), loadLatestPlan(db)]);

  const provider = resolveProvider(settings.aiProvider);
  if (!provider) {
    throw new GuardError(
      'failed-precondition',
      'No AI provider is configured. Falling back to the standard generator.',
      { reason: 'not-configured' }
    );
  }

  const { activities, segments } = await loadAthleteData({ db, now });

  const context = buildAthleteContext({
    activities,
    segments,
    config,
    hrSettings: settings.hrSettings,
    now,
    mode: 'workout',
    focus,
    plan
  });

  const check = makeWorkoutCheck({
    expectedDay: focus.dayName,
    availableDays: config.availableDays,
    adjacentHardDays: adjacentHardDays(context.surroundingWeek),
    weekTotalKm: context.focus?.weekTotalKm || 0
  });

  let result;
  try {
    result = await generateStructured({
      system: SYSTEM_PROMPT,
      user: buildWorkoutUserPrompt(context),
      schema: workoutSchema,
      normalize: normalizeWorkout,
      check,
      maxTokens: MAX_TOKENS.workout,
      providerName: provider,
      timeoutMs: TIMEOUT_MS.workout
    });
  } catch (err) {
    // Tokens spent on a failed generation are still tokens spent.
    if (err.usage) {
      await logUsage({
        db,
        userId,
        feature: 'workout',
        provider: err.provider || provider,
        model: err.model,
        usage: err.usage,
        outcome: err.exhausted ? 'validation-failed' : 'provider-error',
        now
      });
    }
    throw err;
  }

  await logUsage({
    db,
    userId,
    feature: 'workout',
    provider: result.provider,
    model: result.model,
    usage: result.usage,
    attempts: result.attempts,
    now
  });

  return {
    workout: {
      ...result.data,
      source: 'llm',
      provider: result.provider,
      model: result.model,
      generatedAt: now.toISOString()
    },
    provider: result.provider,
    model: result.model,
    usage: result.usage,
    attempts: result.attempts
  };
}

module.exports = { generateWorkout };
