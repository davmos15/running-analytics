const { Anthropic } = require('@anthropic-ai/sdk');
const { MODELS, PROVIDERS } = require('../config');
const { AiProviderError, AiRetryableError } = require('./errors');
const { parseModelJson } = require('./json');
const { toAnthropicSchema } = require('./schemas');

let client = null;

function getClient() {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    throw new AiProviderError('ANTHROPIC_API_KEY is not configured', { provider: PROVIDERS.CLAUDE });
  }
  // Cached across warm invocations; the key cannot change without a redeploy.
  if (!client) client = new Anthropic({ apiKey });
  return client;
}

/**
 * @returns {Promise<{json: object, usage: object, provider: string, model: string, raw: string}>}
 */
async function generate({ system, user, schema, maxTokens, timeoutMs }) {
  const model = MODELS[PROVIDERS.CLAUDE];

  let response;
  try {
    response = await getClient().messages.create(
      {
        model,
        max_tokens: maxTokens,
        system: [
          {
            type: 'text',
            text: system,
            // Marks the stable coaching prompt as cacheable. Note that Haiku 4.5
            // has a 4,096-token minimum cacheable prefix and this prompt is
            // shorter, so today this is inert rather than beneficial — it costs
            // nothing and starts paying off if the prompt grows.
            cache_control: { type: 'ephemeral' }
          }
        ],
        messages: [{ role: 'user', content: user }],
        output_config: { format: { type: 'json_schema', schema: toAnthropicSchema(schema) } }
      },
      { timeout: timeoutMs }
    );
  } catch (err) {
    throw new AiProviderError(`Anthropic request failed: ${err.message}`, {
      provider: PROVIDERS.CLAUDE,
      status: err.status,
      cause: err
    });
  }

  if (response.stop_reason === 'refusal') {
    throw new AiProviderError('Anthropic declined the request', {
      provider: PROVIDERS.CLAUDE,
      status: 'refusal'
    });
  }

  const usage = {
    inputTokens: response.usage?.input_tokens || 0,
    outputTokens: response.usage?.output_tokens || 0,
    cacheReadTokens: response.usage?.cache_read_input_tokens || 0,
    cacheWriteTokens: response.usage?.cache_creation_input_tokens || 0
  };

  const raw = (response.content || [])
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('');

  if (response.stop_reason === 'max_tokens') {
    throw Object.assign(
      new AiRetryableError(
        'Anthropic response hit the output token limit',
        'Your previous response was cut off before it finished. Return the same structure but more concisely — shorter descriptions and notes.'
      ),
      { usage, model, provider: PROVIDERS.CLAUDE }
    );
  }

  try {
    return { json: parseModelJson(raw), usage, provider: PROVIDERS.CLAUDE, model, raw };
  } catch (err) {
    // Those tokens were spent whether or not we could use the answer, so carry
    // the usage out with the error for the caller to bill.
    throw Object.assign(err, { usage, model, provider: PROVIDERS.CLAUDE });
  }
}

module.exports = { generate };
