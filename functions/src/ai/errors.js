/**
 * Two failure classes, because they lead to different behaviour.
 *
 * A retryable error means the model produced something we could not use —
 * unparseable, truncated, or schema-invalid. We hand the reason back to the
 * model once. A provider error means the call itself failed (auth, network,
 * refusal); retrying the same prompt will not help, so we fall through to the
 * deterministic generator instead.
 */

class AiRetryableError extends Error {
  constructor(message, feedback) {
    super(message);
    this.name = 'AiRetryableError';
    /** Text appended to the retry prompt so the model can correct itself. */
    this.feedback = feedback || message;
    this.retryable = true;
  }
}

class AiProviderError extends Error {
  constructor(message, { provider, status, cause } = {}) {
    super(message);
    this.name = 'AiProviderError';
    this.provider = provider;
    this.status = status;
    this.cause = cause;
    this.retryable = false;
  }
}

module.exports = { AiRetryableError, AiProviderError };
