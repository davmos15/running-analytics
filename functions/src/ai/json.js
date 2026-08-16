const { AiRetryableError } = require('./errors');

/**
 * Strip markdown fences and any chat surrounding the JSON body.
 *
 * Structured output modes make this unnecessary most of the time, but "most of
 * the time" is not a guarantee, and a stray fence should never cost a fallback.
 */
function stripFences(text) {
  let out = String(text == null ? '' : text).trim();

  const fenced = out.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  if (fenced) out = fenced[1].trim();

  // Some models still prepend a sentence. Take the outermost JSON value.
  const firstBrace = out.indexOf('{');
  const firstBracket = out.indexOf('[');
  const start =
    firstBrace === -1 ? firstBracket : firstBracket === -1 ? firstBrace : Math.min(firstBrace, firstBracket);
  if (start > 0) out = out.slice(start);

  const lastBrace = out.lastIndexOf('}');
  const lastBracket = out.lastIndexOf(']');
  const end = Math.max(lastBrace, lastBracket);
  if (end !== -1 && end < out.length - 1) out = out.slice(0, end + 1);

  return out.trim();
}

/** Parse a model response into an object, or raise a retryable error. */
function parseModelJson(text) {
  const cleaned = stripFences(text);
  if (!cleaned) {
    throw new AiRetryableError(
      'Model returned an empty response',
      'Your previous response was empty. Return the JSON object described by the schema.'
    );
  }
  try {
    return JSON.parse(cleaned);
  } catch (err) {
    throw new AiRetryableError(
      `Model returned unparseable JSON: ${err.message}`,
      `Your previous response was not valid JSON (${err.message}). Return only the JSON object, with no prose and no markdown fences.`
    );
  }
}

module.exports = { stripFences, parseModelJson };
