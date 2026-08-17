import { getFunctions, httpsCallable } from 'firebase/functions';
import { app } from './firebaseService';
import authService from './authService';

/**
 * Client side of the LLM features.
 *
 * No API key is present here or anywhere else in the bundle — these are
 * authenticated calls to Cloud Functions, which hold the keys.
 */

// Matches setGlobalOptions({ region: 'us-central1' }) in functions/index.js.
const functions = getFunctions(app);

const callGenerateWorkout = httpsCallable(functions, 'generateWorkout');
const callGenerateTrainingPlan = httpsCallable(functions, 'generateTrainingPlan');

/**
 * A generation failure the UI can act on.
 *
 * `shouldFallback` separates "quietly use the rule-based generator" from
 * "tell the athlete something specific happened".
 */
export class AiError extends Error {
  constructor({ reason, message, shouldFallback = false, details = {} }) {
    super(message);
    this.name = 'AiError';
    this.reason = reason;
    this.shouldFallback = shouldFallback;
    this.details = details;
  }
}

function translate(error) {
  const reason = error?.details?.reason;

  switch (error?.code) {
    case 'functions/unauthenticated':
      return new AiError({
        reason: 'signed-out',
        message: 'Sign in on the Settings page to use AI generation.'
      });

    case 'functions/permission-denied':
      return new AiError({
        reason: 'not-allowed',
        message: 'This account is not on the allowlist for AI generation.'
      });

    case 'functions/resource-exhausted':
      return new AiError({
        reason: 'rate-limited',
        message: `${error.message} Try again in about ${error.details?.retryAfterMinutes ?? 60} minutes.`,
        details: error.details
      });

    case 'functions/failed-precondition':
      if (reason === 'not-configured') {
        // Nothing is wrong from the athlete's point of view — the app simply
        // has no AI configured, which is a supported way to run it.
        return new AiError({
          reason: 'not-configured',
          message: 'AI generation is not configured.',
          shouldFallback: true
        });
      }
      return new AiError({
        reason: 'validation-failed',
        message: 'The AI response did not pass validation, so the standard generator was used instead.',
        shouldFallback: true
      });

    case 'functions/unavailable':
      return new AiError({
        reason: 'provider-down',
        message: 'The AI provider is unavailable right now.',
        shouldFallback: true
      });

    case 'functions/invalid-argument':
      return new AiError({ reason: 'invalid-request', message: error.message });

    default:
      console.error('AI generation failed:', error);
      return new AiError({
        reason: 'unknown',
        message: 'AI generation failed unexpectedly.',
        shouldFallback: true
      });
  }
}

class AiPlanService {
  /** Whether a call is even worth attempting. */
  isSignedIn() {
    return Boolean(authService.getCurrentUser());
  }

  /**
   * Generate one day's workout.
   * @param {object} config Plan configuration, from configFromPlan().
   * @param {object} focus  { date, dayName, weekNumber }, from resolveFocus().
   */
  async generateWorkout({ config, focus }) {
    if (!this.isSignedIn()) {
      throw new AiError({
        reason: 'signed-out',
        message: 'Sign in on the Settings page to use AI generation.'
      });
    }

    try {
      const response = await callGenerateWorkout({ config, focus });
      return response.data;
    } catch (error) {
      throw translate(error);
    }
  }

  /** Generate a full periodised plan. Weeks come back without segments. */
  async generateTrainingPlan({ config }) {
    if (!this.isSignedIn()) {
      throw new AiError({
        reason: 'signed-out',
        message: 'Sign in on the Settings page to use AI generation.'
      });
    }

    try {
      const response = await callGenerateTrainingPlan({ config });
      return response.data;
    } catch (error) {
      throw translate(error);
    }
  }
}

const aiPlanService = new AiPlanService();
export default aiPlanService;
