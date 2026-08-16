/**
 * Central configuration for the LLM layer.
 *
 * Everything here is overridable by environment variable so that a provider
 * model release does not require a code change and a redeploy.
 */

const PROVIDERS = Object.freeze({ GEMINI: 'gemini', CLAUDE: 'claude' });

/** Provider used when the user has expressed no preference. */
const DEFAULT_PROVIDER = PROVIDERS.GEMINI;

/**
 * Model IDs. Defaults are the cheapest current model in each family:
 * Gemini's free-tier Flash and Anthropic's cheapest Haiku.
 */
const MODELS = {
  get [PROVIDERS.GEMINI]() {
    return process.env.GEMINI_MODEL || 'gemini-3.7-flash';
  },
  get [PROVIDERS.CLAUDE]() {
    return process.env.CLAUDE_MODEL || 'claude-haiku-4-5';
  }
};

/**
 * USD per million tokens, used to estimate the cost we log per call.
 *
 * Anthropic bills cached reads at ~0.1x the input rate and cache writes at
 * ~1.25x, so those are tracked separately rather than folded into input.
 * Gemini free-tier usage costs nothing; override if you move to a paid tier.
 */
const PRICING = {
  'claude-haiku-4-5': { input: 1.0, output: 5.0, cacheRead: 0.1, cacheWrite: 1.25 },
  'claude-haiku-4-5-20251001': { input: 1.0, output: 5.0, cacheRead: 0.1, cacheWrite: 1.25 },
  __default__: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
};

/** Output token ceilings. A single workout is small; a full plan is not. */
const MAX_TOKENS = { workout: 1000, plan: 8000 };

/** Wall-clock ceiling per provider call. */
const TIMEOUT_MS = { workout: 60000, plan: 150000 };

/** Per-user quotas. */
const RATE_LIMITS = {
  workout: { limit: 20, windowMs: 60 * 60 * 1000, label: '20 workout generations per hour' },
  plan: { limit: 5, windowMs: 24 * 60 * 60 * 1000, label: '5 full plans per day' }
};

/** Target size of the athlete context we put in the prompt. */
const CONTEXT_TOKEN_BUDGET = 1500;

function pricingFor(model) {
  return PRICING[model] || PRICING.__default__;
}

/**
 * Estimate the USD cost of one call. Token counts are whatever the provider
 * reported; missing counts are treated as zero rather than guessed.
 */
function estimateCostUsd(model, usage = {}) {
  const p = pricingFor(model);
  const cost =
    ((usage.inputTokens || 0) * p.input +
      (usage.outputTokens || 0) * p.output +
      (usage.cacheReadTokens || 0) * p.cacheRead +
      (usage.cacheWriteTokens || 0) * p.cacheWrite) /
    1e6;
  // Sub-cent precision matters here: a single workout costs well under a cent.
  return Math.round(cost * 1e6) / 1e6;
}

/**
 * Firebase requires every secret bound to a function to exist before deploy, so
 * a single-provider setup still has to create a placeholder for the other one.
 * These sentinels let that placeholder mean "not configured".
 */
const UNSET_SENTINELS = new Set(['', 'unset', 'none', 'disabled', 'placeholder']);

function keyConfigured(value) {
  return Boolean(value) && !UNSET_SENTINELS.has(String(value).trim().toLowerCase());
}

/** Whether a given provider has a usable key configured. */
function providerConfigured(provider) {
  if (provider === PROVIDERS.CLAUDE) return keyConfigured(process.env.ANTHROPIC_API_KEY);
  if (provider === PROVIDERS.GEMINI) return keyConfigured(process.env.GEMINI_API_KEY);
  return false;
}

/**
 * Resolve which provider to use.
 *
 * Order: the user's stored preference, then the server env default, then
 * Gemini. A provider with no key configured is skipped rather than allowed to
 * fail at call time, so a half-configured deployment still works.
 */
function resolveProvider(userPreference) {
  const candidates = [
    userPreference,
    process.env.AI_PROVIDER,
    DEFAULT_PROVIDER,
    PROVIDERS.GEMINI,
    PROVIDERS.CLAUDE
  ];
  for (const candidate of candidates) {
    const normalized = typeof candidate === 'string' ? candidate.trim().toLowerCase() : null;
    if (!normalized || !Object.values(PROVIDERS).includes(normalized)) continue;
    if (providerConfigured(normalized)) return normalized;
  }
  return null;
}

/** Email addresses permitted to spend money, from the AI_ALLOWED_EMAILS secret. */
function allowedEmails() {
  return (process.env.AI_ALLOWED_EMAILS || '')
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter((e) => e && !UNSET_SENTINELS.has(e));
}

/**
 * Whose documents the functions read.
 *
 * The app has no per-user data model — firebaseService.getUserId() returns the
 * fixed key 'default' and plans are stored under it. This mirrors that rather
 * than trusting a client-supplied owner, which would let any allowlisted caller
 * read someone else's plan if the app ever grows real users.
 */
function planDocumentOwner() {
  return process.env.PLAN_USER_ID || 'default';
}

module.exports = {
  PROVIDERS,
  DEFAULT_PROVIDER,
  MODELS,
  PRICING,
  MAX_TOKENS,
  TIMEOUT_MS,
  RATE_LIMITS,
  CONTEXT_TOKEN_BUDGET,
  pricingFor,
  estimateCostUsd,
  providerConfigured,
  resolveProvider,
  allowedEmails,
  planDocumentOwner
};
