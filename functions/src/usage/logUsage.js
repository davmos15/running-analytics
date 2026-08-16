const { estimateCostUsd } = require('../config');

/**
 * Record what a call cost.
 *
 * Written for every call, including the ones that failed validation and fell
 * back — those tokens were spent too, and a fallback that is quietly costing
 * money is exactly the thing you want visible.
 *
 * Never throws: a logging failure must not turn a successful generation into
 * an error for the athlete.
 */
async function logUsage({
  db,
  userId,
  feature,
  provider,
  model,
  usage = {},
  outcome = 'success',
  attempts = 1,
  now = new Date()
}) {
  const record = {
    userId,
    feature,
    provider: provider || null,
    model: model || null,
    inputTokens: usage.inputTokens || 0,
    outputTokens: usage.outputTokens || 0,
    cacheReadTokens: usage.cacheReadTokens || 0,
    cacheWriteTokens: usage.cacheWriteTokens || 0,
    estimatedCostUsd: estimateCostUsd(model, usage),
    outcome,
    attempts,
    createdAt: now
  };

  try {
    await db.collection('aiUsage').add(record);
  } catch (err) {
    console.error('[usage] failed to record AI usage', err);
  }

  // Also emit to Cloud Logging so spend is greppable without a Firestore query.
  console.log(
    `[usage] ${feature} ${provider}/${model} in=${record.inputTokens} out=${record.outputTokens} ` +
      `cost=$${record.estimatedCostUsd.toFixed(6)} outcome=${outcome} attempts=${attempts}`
  );

  return record;
}

module.exports = { logUsage };
