const { PROVIDERS, MODELS, resolveProvider } = require('../config');
const { AiProviderError } = require('./errors');
const claudeProvider = require('./claudeProvider');
const geminiProvider = require('./geminiProvider');

const ADAPTERS = {
  [PROVIDERS.GEMINI]: geminiProvider,
  [PROVIDERS.CLAUDE]: claudeProvider
};

/**
 * Single entry point to the models.
 *
 * Both adapters normalise to the same shape:
 *   { json, usage: { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens },
 *     provider, model }
 *
 * @param {object}  args
 * @param {string}  args.system      System prompt (stable; cache breakpoint for Claude).
 * @param {string}  args.user        User prompt, including the athlete context.
 * @param {object}  args.schema      Zod schema describing the expected output.
 * @param {number}  args.maxTokens   Output ceiling.
 * @param {string} [args.provider]   'gemini' | 'claude'. Falls back to config resolution.
 * @param {number} [args.timeoutMs]
 */
async function generate({ system, user, schema, maxTokens, provider, timeoutMs = 60000 }) {
  const selected = resolveProvider(provider);

  if (!selected) {
    throw new AiProviderError(
      'No LLM provider is configured. Set GEMINI_API_KEY or ANTHROPIC_API_KEY.',
      { provider: provider || null, status: 'not-configured' }
    );
  }

  return ADAPTERS[selected].generate({ system, user, schema, maxTokens, timeoutMs });
}

/** Which providers could actually serve a request right now. */
function availableProviders() {
  return Object.values(PROVIDERS).filter((p) => resolveProvider(p) === p);
}

module.exports = { generate, availableProviders, MODELS };
