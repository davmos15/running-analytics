const { onCall, HttpsError } = require('firebase-functions/v2/https');
const { defineSecret } = require('firebase-functions/params');
const { setGlobalOptions } = require('firebase-functions/v2');
const admin = require('firebase-admin');

const { generateWorkout } = require('./src/handlers/generateWorkout');
const { generateTrainingPlan } = require('./src/handlers/generateTrainingPlan');
const { GuardError } = require('./src/handlers/guards');
const { RateLimitError } = require('./src/usage/rateLimit');
const { AiProviderError, AiRetryableError } = require('./src/ai/errors');

admin.initializeApp();
const db = admin.firestore();

// us-central1 is the Firebase default and what getFunctions(app) resolves to on
// the client with no region argument. Changing it here means changing it there.
setGlobalOptions({ region: 'us-central1', maxInstances: 5 });

/**
 * Secrets are read from Secret Manager and injected into process.env at
 * runtime, so no key is ever present in the browser bundle.
 *
 * All three must exist before deploy, even in a single-provider setup — set the
 * unused key to the literal `unset` and the config layer treats it as absent.
 */
const secrets = [
  defineSecret('GEMINI_API_KEY'),
  defineSecret('ANTHROPIC_API_KEY'),
  defineSecret('AI_ALLOWED_EMAILS')
];

/**
 * Translate internal errors into callable error codes the client can act on.
 *
 * The distinction that matters to the UI is "fall back quietly to the
 * rule-based generator" (failed-precondition) versus "tell the athlete
 * something specific" (resource-exhausted, permission-denied).
 */
function toHttpsError(err, feature) {
  if (err instanceof GuardError) {
    return new HttpsError(err.code, err.message, err.details);
  }

  if (err instanceof RateLimitError) {
    return new HttpsError('resource-exhausted', err.message, {
      reason: 'rate-limited',
      feature: err.feature,
      limit: err.limit,
      retryAfterMinutes: err.retryAfterMinutes
    });
  }

  if (err instanceof AiRetryableError) {
    // Two attempts both produced output that failed validation. The model does
    // not get a third go; the client falls back to the deterministic generator.
    console.error(`[${feature}] validation failed twice`, err.message);
    return new HttpsError('failed-precondition', 'The AI response could not be validated.', {
      reason: 'validation-failed'
    });
  }

  if (err instanceof AiProviderError) {
    console.error(`[${feature}] provider error`, err.message);
    if (err.status === 'not-configured') {
      return new HttpsError('failed-precondition', err.message, { reason: 'not-configured' });
    }
    return new HttpsError('unavailable', 'The AI provider is unavailable.', {
      reason: 'provider-error'
    });
  }

  console.error(`[${feature}] unexpected error`, err);
  return new HttpsError('internal', 'Generation failed unexpectedly.', { reason: 'internal' });
}

const callableOptions = { secrets, memory: '512MiB' };

/** Feature A — generate or regenerate a single day's workout. */
exports.generateWorkout = onCall({ ...callableOptions, timeoutSeconds: 120 }, async (request) => {
  try {
    return await generateWorkout({ db, auth: request.auth, data: request.data });
  } catch (err) {
    throw toHttpsError(err, 'generateWorkout');
  }
});

/** Feature B — generate a full periodised plan from the athlete's history. */
exports.generateTrainingPlan = onCall(
  { ...callableOptions, timeoutSeconds: 300 },
  async (request) => {
    try {
      return await generateTrainingPlan({ db, auth: request.auth, data: request.data });
    } catch (err) {
      throw toHttpsError(err, 'generateTrainingPlan');
    }
  }
);
