const { MODELS, PROVIDERS } = require('../config');
const { AiProviderError, AiRetryableError } = require('./errors');
const { parseModelJson } = require('./json');
const { toGeminiSchema } = require('./schemas');

const API_ROOT = 'https://generativelanguage.googleapis.com/v1beta';

/**
 * Called over REST rather than through a client library: the surface we need is
 * one POST, and this keeps the deployed function free of an SDK whose release
 * cadence tracks a fast-moving model line.
 */
async function post(model, body, timeoutMs) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new AiProviderError('GEMINI_API_KEY is not configured', { provider: PROVIDERS.GEMINI });
  }

  let response;
  try {
    response = await fetch(`${API_ROOT}/models/${model}:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (err) {
    throw new AiProviderError(`Gemini request failed: ${err.message}`, {
      provider: PROVIDERS.GEMINI,
      cause: err
    });
  }

  const text = await response.text();
  if (!response.ok) {
    return { ok: false, status: response.status, text };
  }

  try {
    return { ok: true, data: JSON.parse(text) };
  } catch (err) {
    throw new AiProviderError(`Gemini returned a non-JSON envelope: ${err.message}`, {
      provider: PROVIDERS.GEMINI
    });
  }
}

/**
 * @returns {Promise<{json: object, usage: object, provider: string, model: string, raw: string}>}
 */
async function generate({ system, user, schema, maxTokens, timeoutMs }) {
  const model = MODELS[PROVIDERS.GEMINI];

  const body = {
    systemInstruction: { parts: [{ text: system }] },
    contents: [{ role: 'user', parts: [{ text: user }] }],
    generationConfig: {
      maxOutputTokens: maxTokens,
      responseMimeType: 'application/json',
      responseSchema: toGeminiSchema(schema)
    }
  };

  // Flash models reason by default, and those thinking tokens come out of the
  // same output budget — on a 1,000-token workout call that alone can truncate
  // the answer. The field name has moved between model generations, so ask for
  // it and drop it if this model rejects it rather than pinning a guess.
  const thinkingBudget = process.env.GEMINI_THINKING_BUDGET;
  const withThinking = { ...body, generationConfig: { ...body.generationConfig, thinkingConfig: { thinkingBudget: thinkingBudget === undefined ? 0 : Number(thinkingBudget) } } };

  let result = await post(model, withThinking, timeoutMs);
  if (!result.ok && result.status === 400 && /thinking/i.test(result.text)) {
    console.warn(`[gemini] ${model} rejected thinkingConfig; retrying without it`);
    result = await post(model, body, timeoutMs);
  }

  if (!result.ok) {
    throw new AiProviderError(
      `Gemini returned ${result.status}: ${result.text.slice(0, 300)}`,
      { provider: PROVIDERS.GEMINI, status: result.status }
    );
  }

  const data = result.data;

  const usage = {
    inputTokens: data.usageMetadata?.promptTokenCount || 0,
    // Thinking tokens are billed as output but reported separately when present.
    outputTokens:
      (data.usageMetadata?.candidatesTokenCount || 0) + (data.usageMetadata?.thoughtsTokenCount || 0),
    cacheReadTokens: data.usageMetadata?.cachedContentTokenCount || 0,
    cacheWriteTokens: 0
  };

  if (data.promptFeedback?.blockReason) {
    throw new AiProviderError(`Gemini blocked the prompt: ${data.promptFeedback.blockReason}`, {
      provider: PROVIDERS.GEMINI,
      status: 'blocked'
    });
  }

  const candidate = (data.candidates || [])[0];
  if (!candidate) {
    throw new AiProviderError('Gemini returned no candidates', { provider: PROVIDERS.GEMINI });
  }

  if (candidate.finishReason === 'MAX_TOKENS') {
    throw Object.assign(
      new AiRetryableError(
        'Gemini response hit the output token limit',
        'Your previous response was cut off before it finished. Return the same structure but more concisely — shorter descriptions and notes.'
      ),
      { usage, model, provider: PROVIDERS.GEMINI }
    );
  }

  if (candidate.finishReason && !['STOP', 'MAX_TOKENS'].includes(candidate.finishReason)) {
    throw new AiProviderError(`Gemini stopped early: ${candidate.finishReason}`, {
      provider: PROVIDERS.GEMINI,
      status: candidate.finishReason
    });
  }

  const raw = (candidate.content?.parts || [])
    .map((part) => part.text)
    .filter(Boolean)
    .join('');

  try {
    return { json: parseModelJson(raw), usage, provider: PROVIDERS.GEMINI, model, raw };
  } catch (err) {
    throw Object.assign(err, { usage, model, provider: PROVIDERS.GEMINI });
  }
}

module.exports = { generate };
