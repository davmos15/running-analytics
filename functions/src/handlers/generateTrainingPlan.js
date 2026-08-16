const { MAX_TOKENS, TIMEOUT_MS, resolveProvider } = require('../config');
const { generateStructured } = require('../ai/pipeline');
const { SYSTEM_PROMPT, buildPlanUserPrompt } = require('../ai/prompts');
const { planSchema, normalizePlan, makePlanCheck } = require('../ai/schemas');
const { buildAthleteContext, loadAthleteData } = require('../context/buildAthleteContext');
const { consumeRateLimit } = require('../usage/rateLimit');
const { logUsage } = require('../usage/logUsage');
const { requireAllowedUser, validateConfig, GuardError } = require('./guards');
const { loadSettings } = require('./shared');

/**
 * Generate a full periodised plan.
 *
 * The returned weeks carry no segments and no start dates. Segments would blow
 * the output budget on a long plan — 24 weeks at 6 runs is around 11k tokens
 * against an 8k ceiling — and dates depend on the athlete's timezone. Both are
 * filled in client-side by the existing rule-based helpers, which keeps the
 * stored document identical in shape to every plan already in Firestore.
 */
async function generateTrainingPlan({ db, auth, data = {}, now = new Date() }) {
  const { userId } = requireAllowedUser(auth);
  const config = validateConfig(data.config);

  await consumeRateLimit({ db, userId, feature: 'plan', now });

  const settings = await loadSettings(db);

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
    mode: 'plan'
  });

  const check = makePlanCheck({
    expectedWeeks: config.weeksUntilRace,
    availableDays: config.availableDays,
    runsPerWeek: config.runsPerWeek,
    longRunDay: config.longRunDay
  });

  let result;
  try {
    result = await generateStructured({
      system: SYSTEM_PROMPT,
      user: buildPlanUserPrompt(context),
      schema: planSchema,
      normalize: normalizePlan,
      check,
      maxTokens: MAX_TOKENS.plan,
      providerName: provider,
      timeoutMs: TIMEOUT_MS.plan
    });
  } catch (err) {
    if (err.usage) {
      await logUsage({
        db,
        userId,
        feature: 'plan',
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
    feature: 'plan',
    provider: result.provider,
    model: result.model,
    usage: result.usage,
    attempts: result.attempts,
    now
  });

  return {
    plan: {
      weeks: result.data.weeks,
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

module.exports = { generateTrainingPlan };
