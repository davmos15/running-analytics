/**
 * Training-load maths, ported from src/services/trainingMetricsService.js.
 *
 * This is duplicated rather than shared because the client version reaches into
 * localStorage and the Firebase web SDK, neither of which exists in a function.
 * The formulas are kept identical on purpose: the number the coach reasons about
 * has to be the number the athlete sees on the fitness dashboard.
 */

const DEFAULT_HR_SETTINGS = { restingHR: 60, maxHR: 190, gender: 'male' };

const round1 = (n) => Math.round(n * 10) / 10;

/** Banister TRIMP for one activity. Zero when there is no usable heart rate. */
function calculateTRIMP(activity, settings = DEFAULT_HR_SETTINGS) {
  const avgHR = activity.average_heartrate || activity.averageHeartRate;
  const duration = activity.moving_time;

  if (!avgHR || !duration || isNaN(avgHR) || isNaN(duration)) return 0;

  const durationMin = duration / 60;
  const restingHR = settings.restingHR || DEFAULT_HR_SETTINGS.restingHR;
  const maxHR = settings.maxHR || DEFAULT_HR_SETTINGS.maxHR;
  const hrRange = maxHR - restingHR;
  if (hrRange <= 0) return 0;

  const clampedHR = Math.max(0, Math.min(1, (avgHR - restingHR) / hrRange));
  if (isNaN(clampedHR)) return 0;

  const trimp =
    settings.gender === 'female'
      ? durationMin * clampedHR * 0.86 * Math.exp(1.67 * clampedHR)
      : durationMin * clampedHR * 0.64 * Math.exp(1.92 * clampedHR);

  return isNaN(trimp) ? 0 : round1(trimp);
}

/** Daily TRIMP totals with zero-filled gaps, oldest first. */
function getDailyTRIMP(activities, settings = DEFAULT_HR_SETTINGS, now = new Date()) {
  const dailyMap = {};

  activities.forEach((activity) => {
    const trimp = calculateTRIMP(activity, settings);
    if (trimp <= 0) return;
    const date = new Date(activity.start_date);
    if (isNaN(date.getTime())) return;
    const key = date.toISOString().split('T')[0];
    dailyMap[key] = (dailyMap[key] || 0) + trimp;
  });

  const dates = Object.keys(dailyMap).sort();
  if (dates.length === 0) return [];

  const result = [];
  const end = new Date(now);
  for (let d = new Date(dates[0]); d <= end; d.setDate(d.getDate() + 1)) {
    const key = d.toISOString().split('T')[0];
    result.push({ date: key, trimp: dailyMap[key] || 0 });
  }
  return result;
}

/** Exponentially weighted moving average over daily TRIMP. */
function emaSeries(dailyTRIMP, decay, key) {
  let value = 0;
  return dailyTRIMP.map((day) => {
    const trimp = isNaN(day.trimp) ? 0 : day.trimp;
    value += (trimp - value) / decay;
    if (isNaN(value)) value = 0;
    return { date: day.date, [key]: round1(value) };
  });
}

/** Chronic training load — 42-day EMA. "Fitness". */
const calculateCTL = (dailyTRIMP) => emaSeries(dailyTRIMP, 42, 'ctl');

/** Acute training load — 7-day EMA. "Fatigue". */
const calculateATL = (dailyTRIMP) => emaSeries(dailyTRIMP, 7, 'atl');

/** Training stress balance — CTL minus ATL. "Form". */
function calculateTSB(ctlData, atlData) {
  return ctlData.map((ctlDay, i) => {
    const atl = atlData[i]?.atl || 0;
    const ctl = ctlDay.ctl || 0;
    const tsb = round1(ctl - atl);
    return { date: ctlDay.date, tsb: isNaN(tsb) ? 0 : tsb, ctl, atl };
  });
}

function formStatus(tsb) {
  if (tsb > 10) return 'fresh';
  if (tsb > -10) return 'optimal';
  if (tsb > -25) return 'tired';
  return 'fatigued';
}

/** Jack Daniels VDOT from a single performance. */
function estimateVDOT(distanceMeters, timeSeconds) {
  const timeMinutes = timeSeconds / 60;
  if (!timeMinutes) return null;
  const velocity = distanceMeters / timeMinutes;

  const vo2 = -4.6 + 0.182258 * velocity + 0.000104 * velocity * velocity;
  const fractionVO2max =
    0.8 + 0.1894393 * Math.exp(-0.012778 * timeMinutes) + 0.2989558 * Math.exp(-0.1932605 * timeMinutes);

  if (fractionVO2max <= 0) return null;

  const vdot = vo2 / fractionVO2max;
  if (vdot < 15 || vdot > 85) return null;
  return round1(vdot);
}

function parseTimeString(timeStr) {
  if (typeof timeStr === 'number') return timeStr;
  if (!timeStr) return 0;
  const parts = String(timeStr).split(':').map(Number);
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return parseFloat(timeStr) || 0;
}

/**
 * Weighted VDOT across best recent efforts. Longer distances are weighted more
 * heavily because they are the more reliable predictor.
 */
function estimateVDOTFromBests(bests) {
  const estimates = [];

  bests.forEach((pb) => {
    if (!pb.distanceMeters || pb.distanceMeters < 1500 || pb.distanceMeters > 42200) return;
    const time = parseTimeString(pb.time);
    if (!time || time <= 0) return;
    const vdot = estimateVDOT(pb.distanceMeters, time);
    if (vdot) estimates.push({ vdot, weight: Math.min(2, pb.distanceMeters / 5000) });
  });

  if (estimates.length === 0) return { vdot: null, confidence: 0 };

  const totalWeight = estimates.reduce((sum, e) => sum + e.weight, 0);
  const weighted = estimates.reduce((sum, e) => sum + e.vdot * e.weight, 0) / totalWeight;

  return { vdot: round1(weighted), confidence: Math.min(1, estimates.length / 3) };
}

/** Seconds per km to "M:SS". */
function formatPace(secondsPerKm) {
  if (!secondsPerKm || !isFinite(secondsPerKm)) return null;
  const minutes = Math.floor(secondsPerKm / 60);
  const seconds = Math.round(secondsPerKm % 60);
  if (seconds === 60) return `${minutes + 1}:00`;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

/** Seconds to "H:MM:SS" or "M:SS". */
function formatDuration(totalSeconds) {
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = Math.floor(totalSeconds % 60);
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  }
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

module.exports = {
  DEFAULT_HR_SETTINGS,
  calculateTRIMP,
  getDailyTRIMP,
  calculateCTL,
  calculateATL,
  calculateTSB,
  formStatus,
  estimateVDOT,
  estimateVDOTFromBests,
  parseTimeString,
  formatPace,
  formatDuration
};
