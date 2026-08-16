const test = require('node:test');
const assert = require('node:assert');

const {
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
} = require('./metrics');

/**
 * These guard the port from src/services/trainingMetricsService.js. If a value
 * here changes, the coach and the fitness dashboard have started disagreeing.
 */

const SETTINGS = { restingHR: 60, maxHR: 190, gender: 'male' };

test('calculateTRIMP matches the Banister formula for a known session', () => {
  // 60 minutes at 150bpm: HR ratio (150-60)/130 = 0.6923
  // 60 * 0.6923 * 0.64 * e^(1.92*0.6923) = 100.4
  const trimp = calculateTRIMP({ average_heartrate: 150, moving_time: 3600 }, SETTINGS);
  assert.ok(Math.abs(trimp - 100.4) < 0.5, `expected ~100.4, got ${trimp}`);
});

test('calculateTRIMP uses the female coefficients when configured', () => {
  const male = calculateTRIMP({ average_heartrate: 150, moving_time: 3600 }, SETTINGS);
  const female = calculateTRIMP({ average_heartrate: 150, moving_time: 3600 }, { ...SETTINGS, gender: 'female' });
  assert.notStrictEqual(male, female);
});

test('calculateTRIMP returns zero without usable heart rate', () => {
  assert.strictEqual(calculateTRIMP({ moving_time: 3600 }, SETTINGS), 0);
  assert.strictEqual(calculateTRIMP({ average_heartrate: 150 }, SETTINGS), 0);
  assert.strictEqual(calculateTRIMP({ average_heartrate: NaN, moving_time: 3600 }, SETTINGS), 0);
});

test('calculateTRIMP clamps a heart rate above max rather than exploding', () => {
  const trimp = calculateTRIMP({ average_heartrate: 250, moving_time: 3600 }, SETTINGS);
  const atMax = calculateTRIMP({ average_heartrate: 190, moving_time: 3600 }, SETTINGS);
  assert.strictEqual(trimp, atMax);
});

test('calculateTRIMP tolerates a nonsensical heart rate range', () => {
  assert.strictEqual(calculateTRIMP({ average_heartrate: 150, moving_time: 3600 }, { restingHR: 200, maxHR: 190 }), 0);
});

test('getDailyTRIMP zero-fills the days between sessions', () => {
  const now = new Date('2026-08-10T12:00:00Z');
  const daily = getDailyTRIMP(
    [
      { start_date: '2026-08-08T06:00:00Z', average_heartrate: 150, moving_time: 3600 },
      { start_date: '2026-08-10T06:00:00Z', average_heartrate: 150, moving_time: 3600 }
    ],
    SETTINGS,
    now
  );

  assert.deepStrictEqual(daily.map((d) => d.date), ['2026-08-08', '2026-08-09', '2026-08-10']);
  assert.strictEqual(daily[1].trimp, 0, 'the rest day is filled in, not skipped');
});

test('getDailyTRIMP sums two sessions on the same day', () => {
  const daily = getDailyTRIMP(
    [
      { start_date: '2026-08-08T06:00:00Z', average_heartrate: 150, moving_time: 3600 },
      { start_date: '2026-08-08T17:00:00Z', average_heartrate: 150, moving_time: 3600 }
    ],
    SETTINGS,
    new Date('2026-08-08T20:00:00Z')
  );
  assert.strictEqual(daily.length, 1);
  assert.ok(daily[0].trimp > 200);
});

test('ATL responds faster than CTL to the same load', () => {
  const daily = Array.from({ length: 30 }, (_, i) => ({
    date: `2026-07-${String(i + 1).padStart(2, '0')}`,
    trimp: 100
  }));

  const ctl = calculateCTL(daily);
  const atl = calculateATL(daily);

  const finalCtl = ctl[ctl.length - 1].ctl;
  const finalAtl = atl[atl.length - 1].atl;

  assert.ok(finalAtl > finalCtl, '7-day average rises faster than the 42-day one');
  assert.ok(finalAtl > 90 && finalAtl < 100, `ATL should approach the daily load, got ${finalAtl}`);
});

test('TSB is CTL minus ATL', () => {
  const daily = [{ date: '2026-07-01', trimp: 100 }, { date: '2026-07-02', trimp: 100 }];
  const tsb = calculateTSB(calculateCTL(daily), calculateATL(daily));
  tsb.forEach((day) => {
    assert.strictEqual(day.tsb, Math.round((day.ctl - day.atl) * 10) / 10);
  });
});

test('formStatus bands match the fitness dashboard', () => {
  assert.strictEqual(formStatus(15), 'fresh');
  assert.strictEqual(formStatus(0), 'optimal');
  assert.strictEqual(formStatus(-15), 'tired');
  assert.strictEqual(formStatus(-30), 'fatigued');
});

test('estimateVDOT reproduces the Daniels value for a 20-minute 5K', () => {
  const vdot = estimateVDOT(5000, 1200);
  assert.ok(Math.abs(vdot - 49.8) < 0.5, `expected ~49.8, got ${vdot}`);
});

test('estimateVDOT rejects results outside the plausible range', () => {
  assert.strictEqual(estimateVDOT(5000, 60), null, 'a 1-minute 5K is not a data point');
  assert.strictEqual(estimateVDOT(5000, 36000), null);
});

test('estimateVDOTFromBests weights longer distances more heavily', () => {
  const result = estimateVDOTFromBests([
    { distance: '5K', distanceMeters: 5000, time: 1200 },
    { distance: '10K', distanceMeters: 10000, time: 2500 }
  ]);
  assert.ok(result.vdot > 40 && result.vdot < 60);
  assert.ok(result.confidence > 0 && result.confidence <= 1);
});

test('estimateVDOTFromBests ignores efforts too short or too long to be reliable', () => {
  const result = estimateVDOTFromBests([
    { distance: '400m', distanceMeters: 400, time: 70 },
    { distance: '50K', distanceMeters: 50000, time: 18000 }
  ]);
  assert.strictEqual(result.vdot, null);
  assert.strictEqual(result.confidence, 0);
});

test('parseTimeString handles both time formats and passes numbers through', () => {
  assert.strictEqual(parseTimeString('20:45'), 1245);
  assert.strictEqual(parseTimeString('1:25:30'), 5130);
  assert.strictEqual(parseTimeString(1245), 1245);
  assert.strictEqual(parseTimeString(null), 0);
});

test('formatPace and formatDuration round-trip sensibly', () => {
  assert.strictEqual(formatPace(330), '5:30');
  assert.strictEqual(formatPace(359.6), '6:00', 'rounding to 60 seconds carries the minute');
  assert.strictEqual(formatPace(null), null);
  assert.strictEqual(formatDuration(1245), '20:45');
  assert.strictEqual(formatDuration(5130), '1:25:30');
});
