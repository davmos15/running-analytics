const { RATE_LIMITS } = require('../config');

/**
 * Raised when a user is over quota. Carries enough detail for the client to
 * say what happened and when to try again, rather than failing silently.
 */
class RateLimitError extends Error {
  constructor({ feature, limit, label, retryAfterMs }) {
    super(`Rate limit reached: ${label}.`);
    this.name = 'RateLimitError';
    this.feature = feature;
    this.limit = limit;
    this.retryAfterMs = retryAfterMs;
    this.retryAfterMinutes = Math.max(1, Math.ceil(retryAfterMs / 60000));
  }
}

/**
 * Claim one unit of quota, or throw.
 *
 * Counters live in a server-only collection: a client that could write here
 * could reset its own quota. The read-modify-write runs in a transaction so
 * two concurrent calls cannot both slip through the last slot.
 *
 * The window is fixed rather than sliding — it resets in full once the period
 * elapses. Cruder than a rolling window, but it costs one document read and
 * the failure mode is generous rather than restrictive.
 */
async function consumeRateLimit({ db, userId, feature, now = new Date() }) {
  const config = RATE_LIMITS[feature];
  if (!config) throw new Error(`Unknown rate-limited feature: ${feature}`);

  const ref = db.collection('aiRateLimits').doc(`${userId}__${feature}`);
  const nowMs = now.getTime();

  return db.runTransaction(async (tx) => {
    const snapshot = await tx.get(ref);
    const existing = snapshot.exists ? snapshot.data() : null;

    const windowStart = existing?.windowStart ? new Date(existing.windowStart).getTime() : 0;
    const expired = nowMs - windowStart >= config.windowMs;
    const count = expired ? 0 : existing?.count || 0;

    if (count >= config.limit) {
      throw new RateLimitError({
        feature,
        limit: config.limit,
        label: config.label,
        retryAfterMs: windowStart + config.windowMs - nowMs
      });
    }

    tx.set(ref, {
      userId,
      feature,
      count: count + 1,
      windowStart: new Date(expired ? nowMs : windowStart).toISOString(),
      updatedAt: now.toISOString()
    });

    return { used: count + 1, limit: config.limit, remaining: config.limit - count - 1 };
  });
}

module.exports = { consumeRateLimit, RateLimitError };
