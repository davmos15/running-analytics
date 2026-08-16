/**
 * Schemas for LLM output.
 *
 * These deliberately describe *less* than the document we eventually store.
 * The model is asked only for the things it should decide; provenance
 * (`source`, `provider`, `model`), week start dates and — for full plans —
 * segment breakdowns are filled in afterwards by code, so they cannot be
 * hallucinated.
 */

const { z } = require('zod');
const { WORKOUT_TYPES, DAYS } = require('./prompts');

const PACE = /^\d{1,2}:[0-5]\d$/;

/** Workout types that count as a hard session for adjacency purposes. */
const HARD_TYPES = new Set([
  'Tempo Run',
  'Intervals',
  'Race Pace',
  'Hill Repeats',
  'Progression Run',
  'Fartlek'
]);

const dayEnum = z.enum(DAYS);
const typeEnum = z.enum(WORKOUT_TYPES);
const phaseEnum = z.enum(['base', 'build', 'peak', 'taper']);
const paceString = z.string().regex(PACE, 'pace must be M:SS, e.g. 5:30');

const segmentSchema = z.object({
  type: z.string().min(1).max(40),
  distance: z.number().min(0).max(100),
  pace: paceString,
  paceRange: z
    .object({ min: paceString, max: paceString })
    .optional()
});

/** Feature A: a single day's workout, with full segment detail. */
const workoutSchema = z.object({
  day: dayEnum,
  type: typeEnum,
  distance: z.number().min(0).max(100),
  description: z.string().min(1).max(200),
  notes: z.string().max(400).optional(),
  segments: z.array(segmentSchema).max(60)
});

/**
 * Feature B: the plan, without segments.
 *
 * A 24-week plan at 6 runs/week is 144 runs; with segments that exceeds the
 * 8,000 output-token ceiling and would truncate on every long plan. Segments
 * are expanded afterwards by the existing rule-based segment generators, which
 * keeps the stored shape identical and the token cost manageable.
 */
const planRunSchema = z.object({
  day: dayEnum,
  type: typeEnum,
  distance: z.number().min(0).max(100),
  description: z.string().min(1).max(200),
  notes: z.string().max(400).optional()
});

const planWeekSchema = z.object({
  weekNumber: z.number().int().min(1).max(24),
  phase: phaseEnum,
  totalKm: z.number().min(0).max(300),
  runs: z.array(planRunSchema).max(7),
  notes: z.string().max(400).optional()
});

const planSchema = z.object({
  weeks: z.array(planWeekSchema).min(1).max(24)
});

// ---------------------------------------------------------------------------
// JSON Schema for provider-side structured output
// ---------------------------------------------------------------------------

/** Recursively keep only the keywords a provider actually understands. */
function pick(node, keywords, transform) {
  if (Array.isArray(node)) return node.map((n) => pick(n, keywords, transform));
  if (!node || typeof node !== 'object') return node;

  const out = {};
  for (const [key, value] of Object.entries(node)) {
    if (!keywords.has(key)) continue;
    if (key === 'properties') {
      out.properties = Object.fromEntries(
        Object.entries(value).map(([k, v]) => [k, pick(v, keywords, transform)])
      );
    } else if (key === 'items' || key === 'anyOf' || key === 'allOf') {
      out[key] = pick(value, keywords, transform);
    } else {
      out[key] = value;
    }
  }
  return transform ? transform(out) : out;
}

const ANTHROPIC_KEYWORDS = new Set([
  'type',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'enum',
  'const',
  'anyOf',
  'allOf',
  'description'
]);

const GEMINI_KEYWORDS = new Set([
  'type',
  'properties',
  'required',
  'items',
  'enum',
  'description',
  'nullable'
]);

const GEMINI_TYPES = {
  string: 'STRING',
  number: 'NUMBER',
  integer: 'INTEGER',
  boolean: 'BOOLEAN',
  array: 'ARRAY',
  object: 'OBJECT'
};

/**
 * Anthropic structured outputs reject numeric/string constraints such as
 * `minimum`, `maxLength` and `pattern`. Dropping them costs nothing: zod still
 * enforces every one of them once the response comes back.
 */
function toAnthropicSchema(schema) {
  return pick(z.toJSONSchema(schema, { target: 'draft-7' }), ANTHROPIC_KEYWORDS);
}

/**
 * Gemini's responseSchema is a subset of OpenAPI 3.0 and uses the uppercase
 * proto enum names for `type`.
 */
function toGeminiSchema(schema) {
  return pick(z.toJSONSchema(schema, { target: 'draft-7' }), GEMINI_KEYWORDS, (node) =>
    node.type && GEMINI_TYPES[node.type] ? { ...node, type: GEMINI_TYPES[node.type] } : node
  );
}

// ---------------------------------------------------------------------------
// Normalisation — deterministic repair, cheaper than another round trip
// ---------------------------------------------------------------------------

const round1 = (n) => Math.round((Number(n) || 0) * 10) / 10;
const paceToSeconds = (p) => {
  const [m, s] = String(p).split(':').map(Number);
  return m * 60 + s;
};

function normalizeWorkout(workout) {
  const out = { ...workout };

  if (out.type === 'Rest Day') {
    return { ...out, distance: 0, segments: [] };
  }

  out.segments = (out.segments || []).map((seg) => {
    const s = { ...seg, distance: round1(seg.distance) };
    // A "range" written fastest-last is still a range; just order it.
    if (s.paceRange && paceToSeconds(s.paceRange.min) > paceToSeconds(s.paceRange.max)) {
      s.paceRange = { min: s.paceRange.max, max: s.paceRange.min };
    }
    return s;
  });

  out.distance = round1(out.distance);

  // The headline distance and the segments below it are shown together, so they
  // must agree. Trust the segments — they are the thing the athlete runs.
  const segmentTotal = round1(out.segments.reduce((sum, s) => sum + s.distance, 0));
  if (segmentTotal > 0 && Math.abs(segmentTotal - out.distance) > Math.max(0.5, out.distance * 0.05)) {
    out.distance = segmentTotal;
  }

  return out;
}

function normalizePlan(plan) {
  const weeks = [...(plan.weeks || [])]
    .sort((a, b) => a.weekNumber - b.weekNumber)
    .map((week) => {
      const runs = (week.runs || []).map((run) => ({
        ...run,
        distance: run.type === 'Rest Day' ? 0 : round1(run.distance)
      }));
      const runTotal = round1(runs.reduce((sum, r) => sum + r.distance, 0));
      const stated = round1(week.totalKm);
      return {
        ...week,
        runs,
        totalKm:
          runTotal > 0 && Math.abs(runTotal - stated) > Math.max(1, stated * 0.05) ? runTotal : stated
      };
    });

  return { ...plan, weeks };
}

// ---------------------------------------------------------------------------
// Semantic checks — structural rules zod cannot express without the request
// ---------------------------------------------------------------------------

/**
 * Build the Feature A checker. Failures here are fed back to the model for one
 * retry, which is why each message says exactly what to change.
 */
function makeWorkoutCheck({ expectedDay, availableDays, adjacentHardDays = [], weekTotalKm }) {
  return (workout) => {
    const problems = [];

    if (workout.day !== expectedDay) {
      problems.push(`"day" must be "${expectedDay}", not "${workout.day}".`);
    }

    const isRest = workout.type === 'Rest Day';
    if (!isRest && availableDays && !availableDays.includes(expectedDay)) {
      problems.push(`${expectedDay} is not an available training day, so "type" must be "Rest Day".`);
    }

    // The acceptance criterion for this feature: a generated day must not turn
    // into a second hard session back to back with an existing one.
    const isLongAndHard =
      workout.type === 'Long Run' && weekTotalKm > 0 && workout.distance > weekTotalKm * 0.25;
    if ((HARD_TYPES.has(workout.type) || isLongAndHard) && adjacentHardDays.length > 0) {
      problems.push(
        `${adjacentHardDays.join(' and ')} already holds a hard session next to this day, so ${expectedDay} must be easy, recovery or rest — not "${workout.type}".`
      );
    }

    if (!isRest && workout.segments.length === 0) {
      problems.push('A run must have at least one segment.');
    }

    return problems;
  };
}

/** Build the Feature B checker. */
function makePlanCheck({ expectedWeeks, availableDays, runsPerWeek, longRunDay }) {
  return (plan) => {
    const problems = [];
    const weeks = plan.weeks || [];

    if (weeks.length !== expectedWeeks) {
      problems.push(`Return exactly ${expectedWeeks} weeks; you returned ${weeks.length}.`);
    }

    const numbers = weeks.map((w) => w.weekNumber);
    const expectedNumbers = Array.from({ length: weeks.length }, (_, i) => i + 1);
    if (numbers.join(',') !== expectedNumbers.join(',')) {
      problems.push(`"weekNumber" must run 1 to ${expectedWeeks} with no gaps or duplicates.`);
    }

    const badDays = new Set();
    const badCounts = [];
    let missingLongRun = 0;

    weeks.forEach((week) => {
      const running = week.runs.filter((r) => r.type !== 'Rest Day');
      running.forEach((run) => {
        if (!availableDays.includes(run.day)) badDays.add(run.day);
      });
      if (running.length !== runsPerWeek) {
        badCounts.push(`week ${week.weekNumber} has ${running.length}`);
      }
      if (!running.some((r) => r.day === longRunDay && r.type === 'Long Run')) {
        missingLongRun += 1;
      }
    });

    if (badDays.size > 0) {
      problems.push(
        `Runs were scheduled on unavailable days (${[...badDays].join(', ')}). Only use: ${availableDays.join(', ')}.`
      );
    }
    if (badCounts.length > 0) {
      problems.push(
        `Every week needs exactly ${runsPerWeek} runs (${badCounts.slice(0, 4).join('; ')}).`
      );
    }
    // Tolerate the odd taper or race week without a long run; a systematic miss
    // means the instruction was ignored.
    if (missingLongRun > Math.max(1, Math.floor(weeks.length * 0.2))) {
      problems.push(`Most weeks need a "Long Run" on ${longRunDay}; ${missingLongRun} weeks are missing one.`);
    }

    return problems;
  };
}

module.exports = {
  HARD_TYPES,
  workoutSchema,
  planSchema,
  toAnthropicSchema,
  toGeminiSchema,
  normalizeWorkout,
  normalizePlan,
  makeWorkoutCheck,
  makePlanCheck,
  paceToSeconds
};
