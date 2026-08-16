const provider = require('./provider');
const { AiRetryableError, AiProviderError } = require('./errors');

/** Turn zod issues into instructions the model can act on. */
function formatZodIssues(issues) {
  return issues
    .slice(0, 12)
    .map((issue) => {
      const path = issue.path.length ? issue.path.join('.') : '(root)';
      return `- ${path}: ${issue.message}`;
    })
    .join('\n');
}

function sumUsage(a, b) {
  return {
    inputTokens: (a.inputTokens || 0) + (b.inputTokens || 0),
    outputTokens: (a.outputTokens || 0) + (b.outputTokens || 0),
    cacheReadTokens: (a.cacheReadTokens || 0) + (b.cacheReadTokens || 0),
    cacheWriteTokens: (a.cacheWriteTokens || 0) + (b.cacheWriteTokens || 0)
  };
}

/**
 * Call the model and refuse to return anything that is not schema-valid.
 *
 *   call -> strip fences -> parse -> validate -> (retry once with the error)
 *        -> throw
 *
 * Throwing is deliberate: the caller falls back to the deterministic generator,
 * so malformed model output never reaches Firestore or the UI.
 *
 * @param {object}   args
 * @param {string}   args.system
 * @param {string}   args.user
 * @param {object}   args.schema     Zod schema.
 * @param {Function} [args.check]    Extra semantic validation; returns string[] of problems.
 * @param {Function} [args.normalize] Deterministic repair applied before `check`.
 * @param {number}   args.maxTokens
 * @param {string}  [args.providerName]
 * @param {number}  [args.timeoutMs]
 */
async function generateStructured({
  system,
  user,
  schema,
  check,
  normalize,
  maxTokens,
  providerName,
  timeoutMs
}) {
  let usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  let lastProblem = null;
  let resolvedProvider = providerName || null;
  let resolvedModel = null;

  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const prompt =
      attempt === 1
        ? user
        : `${user}\n\nYour previous response was rejected. Fix exactly these problems and return the corrected JSON:\n${lastProblem}`;

    let result;
    try {
      result = await provider.generate({
        system,
        user: prompt,
        schema,
        maxTokens,
        provider: providerName,
        timeoutMs
      });
    } catch (err) {
      // Usage rides along on retryable errors — those tokens were still spent.
      if (err.usage) usage = sumUsage(usage, err.usage);
      if (err.provider) resolvedProvider = err.provider;
      if (err.model) resolvedModel = err.model;

      if (err instanceof AiRetryableError && attempt === 1) {
        lastProblem = err.feedback;
        continue;
      }
      throw Object.assign(err, { usage });
    }

    usage = sumUsage(usage, result.usage);
    resolvedProvider = result.provider;
    resolvedModel = result.model;

    const parsed = schema.safeParse(result.json);
    if (!parsed.success) {
      lastProblem = formatZodIssues(parsed.error.issues);
      if (attempt === 1) continue;
      throw Object.assign(
        new AiRetryableError(`Model output failed schema validation twice:\n${lastProblem}`),
        { usage, provider: resolvedProvider, model: resolvedModel, exhausted: true }
      );
    }

    const data = normalize ? normalize(parsed.data) : parsed.data;

    const problems = check ? check(data) : [];
    if (problems.length > 0) {
      lastProblem = problems.map((p) => `- ${p}`).join('\n');
      if (attempt === 1) continue;
      throw Object.assign(
        new AiRetryableError(`Model output failed validation twice:\n${lastProblem}`),
        { usage, provider: resolvedProvider, model: resolvedModel, exhausted: true }
      );
    }

    return {
      data,
      usage,
      provider: resolvedProvider,
      model: resolvedModel,
      attempts: attempt
    };
  }

  /* istanbul ignore next — the loop above always returns or throws. */
  throw new AiProviderError('Unreachable: generation loop exited without a result');
}

module.exports = { generateStructured, formatZodIssues };
