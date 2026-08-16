/**
 * Builds the compact athlete summary that goes into the prompt.
 *
 * This is the single biggest lever on both cost and output quality, so it is
 * deliberately small and deliberately server-side: raw activity history never
 * goes near the model, and a client cannot inflate the prompt.
 *
 * Loading and building are separate so the shaping logic can be tested without
 * Firestore.
 */

const {
  DEFAULT_HR_SETTINGS,
  getDailyTRIMP,
  calculateCTL,
  calculateATL,
  calculateTSB,
  formStatus,
  estimateVDOTFromBests,
  parseTimeString,
  formatPace,
  formatDuration
} = require('./metrics');

const RUN_TYPES = ['Run', 'TrailRun', 'VirtualRun'];

/** Distances worth showing the coach; excludes ad-hoc custom distances. */
const STANDARD_DISTANCES = ['1K', '1.5K', 'Mile', '3K', '5K', '10K', '15K', '21.1K', '42.2K'];

const SUMMARY_WEEKS = 8;

/**
 * CTL is a 42-day exponential average seeded from zero, so a short window
 * understates it badly. Half a year of history costs a few dozen small reads
 * and makes the server's number match the fitness dashboard's.
 */
const HISTORY_WEEKS = 26;
const PB_WEEKS = 12;

const DAY_MS = 24 * 60 * 60 * 1000;
const isoDate = (d) => new Date(d).toISOString().split('T')[0];

/** Monday 00:00 UTC of the week containing `date`. */
function weekStart(date) {
  const d = new Date(date);
  const day = (d.getUTCDay() + 6) % 7; // Monday = 0
  d.setUTCDate(d.getUTCDate() - day);
  d.setUTCHours(0, 0, 0, 0);
  return d;
}

function toDate(value) {
  if (!value) return null;
  if (typeof value.toDate === 'function') return value.toDate();
  const d = new Date(value);
  return isNaN(d.getTime()) ? null : d;
}

/**
 * Read the raw inputs. Both queries are bounded by date so a long training
 * history does not turn into an unbounded read.
 */
async function loadAthleteData({ db, now = new Date(), historyWeeks = HISTORY_WEEKS, pbWeeks = PB_WEEKS }) {
  const activityCutoff = new Date(now.getTime() - historyWeeks * 7 * DAY_MS);
  const pbCutoff = new Date(now.getTime() - pbWeeks * 7 * DAY_MS);

  const [activitySnap, segmentSnap] = await Promise.all([
    db
      .collection('activities')
      .where('start_date', '>=', activityCutoff.toISOString())
      .orderBy('start_date', 'desc')
      .limit(600)
      .get()
      .catch((err) => {
        console.error('[context] activity query failed', err);
        return { docs: [] };
      }),
    db
      .collection('segments')
      .where('date', '>=', pbCutoff)
      .orderBy('date', 'desc')
      .limit(1500)
      .get()
      .catch((err) => {
        console.error('[context] segment query failed', err);
        return { docs: [] };
      })
  ]);

  // start_date is written as an ISO string, but Firestore orders strings before
  // timestamps, so a stray Timestamp-typed document would slip past the range
  // filter. Re-filter in memory rather than trust the type.
  const activities = activitySnap.docs
    .map((doc) => doc.data())
    .filter((a) => {
      if (!RUN_TYPES.includes(a.type)) return false;
      const d = toDate(a.start_date);
      return d && d >= activityCutoff && d <= now;
    });

  const segments = segmentSnap.docs.map((doc) => doc.data());

  return { activities, segments };
}

/** Weekly distance, run count, average pace and longest run, oldest first. */
function weeklySummaries(activities, now, weeks = SUMMARY_WEEKS) {
  const currentWeekStart = weekStart(now);
  const buckets = [];

  for (let i = weeks - 1; i >= 0; i -= 1) {
    const start = new Date(currentWeekStart.getTime() - i * 7 * DAY_MS);
    buckets.push({ start, end: new Date(start.getTime() + 7 * DAY_MS), distance: 0, time: 0, runs: 0, longest: 0 });
  }

  activities.forEach((activity) => {
    const date = toDate(activity.start_date);
    if (!date) return;
    const bucket = buckets.find((b) => date >= b.start && date < b.end);
    if (!bucket) return;

    const km = (activity.distance || 0) / 1000;
    bucket.distance += km;
    bucket.time += activity.moving_time || 0;
    bucket.runs += 1;
    if (km > bucket.longest) bucket.longest = km;
  });

  return buckets.map((b) => ({
    weekStart: isoDate(b.start),
    km: Math.round(b.distance * 10) / 10,
    runs: b.runs,
    avgPace: b.distance > 0 ? formatPace(b.time / b.distance) : null,
    longest: Math.round(b.longest * 10) / 10
  }));
}

/** Best effort per standard distance in the PB window. */
function personalBests(segments, limit = 6) {
  const best = {};

  segments.forEach((segment) => {
    if (!STANDARD_DISTANCES.includes(segment.distance)) return;
    const time = parseTimeString(segment.time);
    if (!time || time <= 0) return;
    const existing = best[segment.distance];
    if (!existing || time < existing.seconds) {
      best[segment.distance] = {
        distance: segment.distance,
        distanceMeters: segment.distanceMeters,
        seconds: time,
        time: formatDuration(time),
        date: toDate(segment.date) ? isoDate(toDate(segment.date)) : null
      };
    }
  });

  return STANDARD_DISTANCES.map((d) => best[d])
    .filter(Boolean)
    .slice(-limit);
}

function fitnessSnapshot(activities, hrSettings, now) {
  const daily = getDailyTRIMP(activities, hrSettings, now);
  if (daily.length === 0) {
    return { ctl: null, atl: null, tsb: null, form: null };
  }

  const ctlSeries = calculateCTL(daily);
  const atlSeries = calculateATL(daily);
  const tsbSeries = calculateTSB(ctlSeries, atlSeries);
  const latest = tsbSeries[tsbSeries.length - 1];

  return { ctl: latest.ctl, atl: latest.atl, tsb: latest.tsb, form: formStatus(latest.tsb) };
}

const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

/**
 * The three days either side of the day being written.
 *
 * This crosses plan-week boundaries on purpose. A calendar-week view would show
 * a Monday workout nothing before it, and "hard intervals the morning after
 * Sunday's long run" is precisely the mistake this context exists to prevent.
 */
function surroundingWeek({ plan, focus, availableDays }) {
  const focusWeek = (plan?.weeks || []).find((w) => w.weekNumber === focus.weekNumber);
  if (!focusWeek) return { days: [], weekTotalKm: null, phase: null };

  const weeks = plan?.weeks || [];
  const focusIndex = WEEKDAYS.indexOf(focus.dayName);
  const focusDate = new Date(`${focus.date}T00:00:00Z`);

  const days = [];
  for (let offset = -3; offset <= 3; offset += 1) {
    const absolute = focusIndex + offset;
    const weekShift = Math.floor(absolute / 7);
    const day = WEEKDAYS[((absolute % 7) + 7) % 7];
    const week = weeks.find((w) => w.weekNumber === focus.weekNumber + weekShift);
    const run = week ? (week.runs || []).find((r) => r.day === day) : null;

    days.push({
      day,
      date: isoDate(new Date(focusDate.getTime() + offset * DAY_MS)),
      type: run ? run.type : null,
      distance: run ? run.distance : null,
      weekTotalKm: week ? week.totalKm : null,
      isFocus: offset === 0,
      available: availableDays ? availableDays.includes(day) : true
    });
  }

  return { days, weekTotalKm: focusWeek.totalKm, phase: focusWeek.phase };
}

/** What the athlete actually ran in the last three days. */
function recentlyCompleted(activities, referenceDate, days = 3) {
  const reference = new Date(`${referenceDate}T00:00:00Z`);
  const from = new Date(reference.getTime() - days * DAY_MS);

  return activities
    .filter((a) => {
      const d = toDate(a.start_date);
      return d && d >= from && d <= reference;
    })
    .sort((a, b) => new Date(a.start_date) - new Date(b.start_date))
    .slice(-4)
    .map((a) => {
      const km = (a.distance || 0) / 1000;
      return {
        date: isoDate(toDate(a.start_date)),
        distanceKm: Math.round(km * 10) / 10,
        pace: km > 0 ? formatPace((a.moving_time || 0) / km) : null,
        avgHr: a.average_heartrate ? Math.round(a.average_heartrate) : null
      };
    });
}

function formatGoalTime(goalTimeMinutes) {
  if (!goalTimeMinutes && goalTimeMinutes !== 0) return null;
  const hours = Math.floor(goalTimeMinutes / 60);
  const minutes = goalTimeMinutes % 60;
  return hours > 0 ? `${hours}h ${String(minutes).padStart(2, '0')}m` : `${minutes}m`;
}

/**
 * @param {object}   args
 * @param {Array}    args.activities   Run activities, newest first.
 * @param {Array}    args.segments     Segment documents for PBs.
 * @param {object}   args.config       Plan configuration from the client.
 * @param {object}  [args.hrSettings]  { restingHR, maxHR, gender }.
 * @param {Date}    [args.now]
 * @param {string}   args.mode         'workout' | 'plan'.
 * @param {object}  [args.focus]       { date, dayName, weekNumber } for 'workout'.
 * @param {object}  [args.plan]        The stored plan, for 'workout'.
 */
function buildAthleteContext({
  activities = [],
  segments = [],
  config = {},
  hrSettings = DEFAULT_HR_SETTINGS,
  now = new Date(),
  mode = 'plan',
  focus = null,
  plan = null
}) {
  const bests = personalBests(segments);
  const vdot = estimateVDOTFromBests(bests);
  const weeks = weeklySummaries(activities, now);

  const raceDate = config.raceDate ? new Date(config.raceDate) : null;
  const weeksUntilRace =
    config.weeksUntilRace ||
    (raceDate ? Math.max(0, Math.floor((raceDate - now) / (7 * DAY_MS))) : null);

  const context = {
    today: isoDate(now),
    weeks,
    fitness: {
      ...fitnessSnapshot(activities, hrSettings, now),
      vdot: vdot.vdot,
      vdotConfidence: vdot.confidence
    },
    personalBests: bests.map(({ distance, time, date }) => ({ distance, time, date })),
    config: {
      raceDate: config.raceDate || null,
      weeksUntilRace,
      raceDistanceKm: config.raceDistance ? Math.round((config.raceDistance / 1000) * 10) / 10 : null,
      goalType: config.goalType || 'completion',
      goalTimeFormatted: formatGoalTime(config.goalTime),
      runsPerWeek: config.runsPerWeek || null,
      availableDays: config.availableDays || [],
      longRunDay: config.longRunDay || null
    },
    dataQuality: {
      activityCount: activities.length,
      weeksOfData: weeks.filter((w) => w.runs > 0).length,
      hasHeartRate: activities.some((a) => a.average_heartrate || a.averageHeartRate)
    }
  };

  if (mode === 'workout' && focus) {
    const surrounding = surroundingWeek({ plan, focus, availableDays: config.availableDays });
    context.focus = {
      date: focus.date,
      dayName: focus.dayName,
      weekNumber: focus.weekNumber,
      phase: surrounding.phase,
      weekTotalKm: surrounding.weekTotalKm
    };
    context.surroundingWeek = surrounding.days;
    context.recentlyCompleted = recentlyCompleted(activities, focus.date);
  }

  return context;
}

module.exports = {
  buildAthleteContext,
  loadAthleteData,
  weeklySummaries,
  personalBests,
  fitnessSnapshot,
  surroundingWeek,
  recentlyCompleted,
  weekStart,
  SUMMARY_WEEKS,
  HISTORY_WEEKS,
  PB_WEEKS,
  STANDARD_DISTANCES
};
