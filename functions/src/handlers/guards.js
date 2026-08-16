const { allowedEmails } = require('../config');
const { DAYS } = require('../ai/prompts');

/**
 * Auth and payload validation, kept pure so they can be tested without the
 * functions runtime.
 */

class GuardError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = 'GuardError';
    this.code = code;
    this.details = details;
  }
}

/**
 * These functions spend money, so the gate is an allowlist, not merely "is
 * signed in". An empty allowlist denies everyone: failing closed is the only
 * safe default for a spend gate.
 */
function requireAllowedUser(auth) {
  if (!auth || !auth.uid) {
    throw new GuardError('unauthenticated', 'Sign in to use AI generation.');
  }

  const token = auth.token || {};
  const email = String(token.email || '').toLowerCase();

  if (!email || token.email_verified === false) {
    throw new GuardError('permission-denied', 'A verified email address is required.');
  }

  const allowed = allowedEmails();
  if (allowed.length === 0) {
    throw new GuardError(
      'failed-precondition',
      'AI generation is not enabled: no allowlisted accounts are configured.',
      { reason: 'not-configured' }
    );
  }

  if (!allowed.includes(email)) {
    throw new GuardError('permission-denied', 'This account is not allowed to use AI generation.');
  }

  return { userId: auth.uid, email };
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function assert(condition, message) {
  if (!condition) throw new GuardError('invalid-argument', message);
}

/** Validate the plan configuration both features depend on. */
function validateConfig(config) {
  assert(config && typeof config === 'object', 'A plan configuration is required.');

  const {
    raceDate,
    raceDistance,
    goalType,
    goalTime,
    runsPerWeek,
    availableDays,
    longRunDay,
    weeksUntilRace
  } = config;

  assert(ISO_DATE.test(String(raceDate || '')), 'raceDate must be a YYYY-MM-DD date.');
  assert(
    Number.isFinite(raceDistance) && raceDistance >= 1000 && raceDistance <= 200000,
    'raceDistance must be between 1km and 200km, in metres.'
  );
  assert(['completion', 'time'].includes(goalType), 'goalType must be "completion" or "time".');
  if (goalType === 'time') {
    assert(
      Number.isFinite(goalTime) && goalTime > 0 && goalTime <= 24 * 60,
      'goalTime must be a positive number of minutes.'
    );
  }
  assert(
    Number.isInteger(runsPerWeek) && runsPerWeek >= 1 && runsPerWeek <= 7,
    'runsPerWeek must be between 1 and 7.'
  );
  assert(
    Array.isArray(availableDays) && availableDays.length > 0 && availableDays.every((d) => DAYS.includes(d)),
    'availableDays must be a non-empty list of weekday names.'
  );
  assert(
    availableDays.length >= runsPerWeek,
    'There are not enough available days for the requested runs per week.'
  );
  assert(DAYS.includes(longRunDay), 'longRunDay must be a weekday name.');
  assert(availableDays.includes(longRunDay), 'longRunDay must be one of the available days.');

  const weeks = Number(weeksUntilRace);
  assert(
    Number.isInteger(weeks) && weeks >= 4 && weeks <= 24,
    'weeksUntilRace must be between 4 and 24. Plans shorter than 4 weeks are not useful and 24 is the maximum supported.'
  );

  return {
    raceDate,
    raceDistance,
    goalType,
    goalTime: goalType === 'time' ? goalTime : null,
    runsPerWeek,
    availableDays,
    longRunDay,
    weeksUntilRace: weeks
  };
}

/**
 * Validate the target day for a single workout.
 *
 * The client resolves which plan week and weekday a calendar date belongs to,
 * because it is the only side that knows the athlete's timezone — a function
 * running in UTC would be a day out for anyone east of Greenwich.
 */
function validateFocus(focus) {
  assert(focus && typeof focus === 'object', 'A target day is required.');
  assert(ISO_DATE.test(String(focus.date || '')), 'focus.date must be a YYYY-MM-DD date.');
  assert(DAYS.includes(focus.dayName), 'focus.dayName must be a weekday name.');
  assert(
    Number.isInteger(focus.weekNumber) && focus.weekNumber >= 1 && focus.weekNumber <= 24,
    'focus.weekNumber must be a plan week between 1 and 24.'
  );
  return { date: focus.date, dayName: focus.dayName, weekNumber: focus.weekNumber };
}

module.exports = { GuardError, requireAllowedUser, validateConfig, validateFocus };
