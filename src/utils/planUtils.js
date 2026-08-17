/**
 * Calendar and plan-shape helpers for the training plan.
 *
 * The date maths lives on the client on purpose: a plan week's `startDate` is
 * an ISO instant produced from a local Monday, so only a browser in the
 * athlete's own timezone can turn it back into the right calendar day. A Cloud
 * Function running in UTC would be a day out for anyone east of Greenwich.
 */

export const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

/** YYYY-MM-DD from local components, not UTC. */
export function toISODateLocal(date) {
  const d = new Date(date);
  if (isNaN(d.getTime())) return null;
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${month}-${day}`;
}

/** Local midnight on the Monday of a plan week. */
export function weekStartDate(week) {
  const start = new Date(week.startDate);
  if (isNaN(start.getTime())) return null;
  start.setHours(0, 0, 0, 0);
  return start;
}

/** The calendar date a named day falls on within a plan week. */
export function dateForDay(week, dayName) {
  const start = weekStartDate(week);
  if (!start) return null;
  const offset = WEEKDAYS.indexOf(dayName);
  if (offset === -1) return null;
  const date = new Date(start);
  date.setDate(date.getDate() + offset);
  return date;
}

/** Everything the callable needs to identify one day. */
export function resolveFocus(week, dayName) {
  const date = dateForDay(week, dayName);
  if (!date) return null;
  return { date: toISODateLocal(date), dayName, weekNumber: week.weekNumber };
}

export function isToday(date) {
  return date ? toISODateLocal(date) === toISODateLocal(new Date()) : false;
}

export function isPast(date) {
  return date ? toISODateLocal(date) < toISODateLocal(new Date()) : false;
}

/**
 * Rebuild the plan configuration from a stored plan.
 *
 * Older plan documents predate `availableDays` and `longRunDay` being
 * persisted, so both are inferred from the plan itself when missing —
 * otherwise a plan created before that change could never be regenerated.
 */
export function configFromPlan(plan) {
  const metadata = plan?.metadata || {};

  const scheduledDays = new Set();
  (plan?.weeks || []).forEach((week) => {
    (week.runs || []).forEach((run) => {
      if (run.type !== 'Rest Day' && WEEKDAYS.includes(run.day)) scheduledDays.add(run.day);
    });
  });

  const availableDays =
    metadata.availableDays?.length > 0
      ? metadata.availableDays
      : WEEKDAYS.filter((day) => scheduledDays.has(day));

  const longRunDay =
    metadata.longRunDay ||
    (plan?.weeks || [])
      .flatMap((week) => week.runs || [])
      .find((run) => run.type === 'Long Run')?.day ||
    availableDays[availableDays.length - 1];

  return {
    raceDate: metadata.raceDate,
    raceDistance: metadata.raceDistance,
    goalType: metadata.goalType || 'completion',
    goalTime: metadata.goalType === 'time' ? metadata.goalTime : null,
    runsPerWeek: metadata.runsPerWeek || availableDays.length,
    availableDays,
    longRunDay,
    weeksUntilRace: metadata.totalWeeks || (plan?.weeks || []).length
  };
}

const round1 = (n) => Math.round((Number(n) || 0) * 10) / 10;

/**
 * Replace (or insert) one day's workout, returning a new plan.
 *
 * The weekly total is recomputed so the week header cannot disagree with the
 * runs listed beneath it.
 */
export function applyWorkoutToPlan(plan, weekNumber, workout) {
  return {
    ...plan,
    weeks: plan.weeks.map((week) => {
      if (week.weekNumber !== weekNumber) return week;

      const others = (week.runs || []).filter((run) => run.day !== workout.day);
      const runs =
        workout.type === 'Rest Day'
          ? others
          : [...others, workout].sort((a, b) => WEEKDAYS.indexOf(a.day) - WEEKDAYS.indexOf(b.day));

      return { ...week, runs, totalKm: round1(runs.reduce((sum, run) => sum + (run.distance || 0), 0)) };
    })
  };
}

/**
 * Put back whatever was on that day before a regeneration.
 * A null `previousRun` means the day was empty, so it becomes empty again.
 */
export function restoreWorkoutInPlan(plan, weekNumber, dayName, previousRun) {
  return {
    ...plan,
    weeks: plan.weeks.map((week) => {
      if (week.weekNumber !== weekNumber) return week;

      const others = (week.runs || []).filter((run) => run.day !== dayName);
      const runs = previousRun
        ? [...others, previousRun].sort((a, b) => WEEKDAYS.indexOf(a.day) - WEEKDAYS.indexOf(b.day))
        : others;

      return { ...week, runs, totalKm: round1(runs.reduce((sum, run) => sum + (run.distance || 0), 0)) };
    })
  };
}
