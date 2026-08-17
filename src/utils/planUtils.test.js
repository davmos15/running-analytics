import {
  WEEKDAYS,
  toISODateLocal,
  weekStartDate,
  dateForDay,
  resolveFocus,
  isToday,
  configFromPlan,
  applyWorkoutToPlan,
  restoreWorkoutInPlan
} from './planUtils';

// 17 Aug 2026 is a Monday. Built from local components so the fixture behaves
// the same way a plan generated in the athlete's own timezone does.
const MONDAY = new Date(2026, 7, 17, 0, 0, 0);

const week = (overrides = {}) => ({
  weekNumber: 3,
  startDate: MONDAY.toISOString(),
  phase: 'build',
  totalKm: 46,
  runs: [
    { day: 'Tuesday', type: 'Intervals', distance: 10, description: '6x800m.', segments: [] },
    { day: 'Thursday', type: 'Easy Run', distance: 8, description: 'Easy.', segments: [] },
    { day: 'Sunday', type: 'Long Run', distance: 20, description: 'Long.', segments: [] }
  ],
  ...overrides
});

const plan = (overrides = {}) => ({
  metadata: {
    raceDate: '2026-11-15',
    raceDistance: 42200,
    goalType: 'time',
    goalTime: 225,
    runsPerWeek: 3,
    availableDays: ['Tuesday', 'Thursday', 'Sunday'],
    longRunDay: 'Sunday',
    totalWeeks: 12
  },
  weeks: [week()],
  ...overrides
});

describe('date helpers', () => {
  test('toISODateLocal uses local calendar components, not UTC', () => {
    // Late evening local time can already be tomorrow in UTC; the athlete's
    // calendar is what matters here.
    const lateEvening = new Date(2026, 7, 17, 23, 30, 0);
    expect(toISODateLocal(lateEvening)).toBe('2026-08-17');
  });

  test('toISODateLocal returns null for an unparseable date', () => {
    expect(toISODateLocal('not a date')).toBeNull();
  });

  test('weekStartDate normalises to local midnight on the Monday', () => {
    const start = weekStartDate(week());
    expect(start.getDay()).toBe(1);
    expect(start.getHours()).toBe(0);
    expect(toISODateLocal(start)).toBe('2026-08-17');
  });

  test('dateForDay walks forward from the week start', () => {
    expect(toISODateLocal(dateForDay(week(), 'Monday'))).toBe('2026-08-17');
    expect(toISODateLocal(dateForDay(week(), 'Thursday'))).toBe('2026-08-20');
    expect(toISODateLocal(dateForDay(week(), 'Sunday'))).toBe('2026-08-23');
  });

  test('dateForDay rejects a day that is not a weekday name', () => {
    expect(dateForDay(week(), 'Someday')).toBeNull();
  });

  test('resolveFocus produces exactly what the callable expects', () => {
    expect(resolveFocus(week(), 'Thursday')).toEqual({
      date: '2026-08-20',
      dayName: 'Thursday',
      weekNumber: 3
    });
  });

  test('isToday only matches the current calendar day', () => {
    expect(isToday(new Date())).toBe(true);
    expect(isToday(new Date(Date.now() + 24 * 60 * 60 * 1000))).toBe(false);
    expect(isToday(null)).toBe(false);
  });
});

describe('configFromPlan', () => {
  test('prefers the stored configuration', () => {
    const config = configFromPlan(plan());
    expect(config.availableDays).toEqual(['Tuesday', 'Thursday', 'Sunday']);
    expect(config.longRunDay).toBe('Sunday');
    expect(config.weeksUntilRace).toBe(12);
    expect(config.goalTime).toBe(225);
  });

  test('drops the goal time when the goal is completion', () => {
    expect(configFromPlan(plan({ metadata: { ...plan().metadata, goalType: 'completion' } })).goalTime).toBeNull();
  });

  test('infers the schedule for plans saved before it was persisted', () => {
    const legacy = plan({
      metadata: { raceDate: '2026-11-15', raceDistance: 42200, totalWeeks: 12, runsPerWeek: 3 }
    });

    const config = configFromPlan(legacy);
    expect(config.availableDays).toEqual(['Tuesday', 'Thursday', 'Sunday']);
    expect(config.longRunDay).toBe('Sunday');
  });

  test('keeps inferred days in weekday order regardless of run order', () => {
    const shuffled = plan({
      metadata: { totalWeeks: 12 },
      weeks: [
        week({
          runs: [
            { day: 'Sunday', type: 'Long Run', distance: 20 },
            { day: 'Tuesday', type: 'Intervals', distance: 10 }
          ]
        })
      ]
    });
    expect(configFromPlan(shuffled).availableDays).toEqual(['Tuesday', 'Sunday']);
  });
});

describe('applyWorkoutToPlan', () => {
  const generated = {
    day: 'Thursday',
    type: 'Tempo Run',
    distance: 12,
    description: 'Threshold effort.',
    segments: [{ type: 'Tempo', distance: 12, pace: '4:50' }],
    source: 'llm'
  };

  test('replaces the workout on that day and leaves the others alone', () => {
    const updated = applyWorkoutToPlan(plan(), 3, generated);
    const runs = updated.weeks[0].runs;

    expect(runs).toHaveLength(3);
    expect(runs.find((r) => r.day === 'Thursday')).toMatchObject({ type: 'Tempo Run', source: 'llm' });
    expect(runs.find((r) => r.day === 'Tuesday').type).toBe('Intervals');
  });

  test('recomputes the weekly total so the header cannot lie', () => {
    expect(applyWorkoutToPlan(plan(), 3, generated).weeks[0].totalKm).toBe(42);
  });

  test('inserts a workout on a day that had none, in weekday order', () => {
    const updated = applyWorkoutToPlan(plan(), 3, { ...generated, day: 'Wednesday' });
    expect(updated.weeks[0].runs.map((r) => r.day)).toEqual([
      'Tuesday',
      'Wednesday',
      'Thursday',
      'Sunday'
    ]);
  });

  test('a generated rest day removes the run entirely', () => {
    const updated = applyWorkoutToPlan(plan(), 3, {
      day: 'Thursday',
      type: 'Rest Day',
      distance: 0,
      description: 'Rest.',
      segments: []
    });
    expect(updated.weeks[0].runs.map((r) => r.day)).toEqual(['Tuesday', 'Sunday']);
    expect(updated.weeks[0].totalKm).toBe(30);
  });

  test('does not touch other weeks, or mutate the original plan', () => {
    const original = plan({ weeks: [week(), week({ weekNumber: 4 })] });
    const snapshot = JSON.stringify(original);

    const updated = applyWorkoutToPlan(original, 3, generated);

    expect(JSON.stringify(original)).toBe(snapshot);
    expect(updated.weeks[1].runs.find((r) => r.day === 'Thursday').type).toBe('Easy Run');
  });
});

describe('restoreWorkoutInPlan', () => {
  test('puts the previous workout back', () => {
    const previous = plan().weeks[0].runs.find((r) => r.day === 'Thursday');
    const changed = applyWorkoutToPlan(plan(), 3, {
      day: 'Thursday',
      type: 'Tempo Run',
      distance: 12,
      description: 'Threshold.',
      segments: []
    });

    const reverted = restoreWorkoutInPlan(changed, 3, 'Thursday', previous);
    expect(reverted.weeks[0].runs.find((r) => r.day === 'Thursday')).toEqual(previous);
    expect(reverted.weeks[0].totalKm).toBe(38);
  });

  test('empties the day again when it started empty', () => {
    const added = applyWorkoutToPlan(plan(), 3, {
      day: 'Wednesday',
      type: 'Easy Run',
      distance: 6,
      description: 'Easy.',
      segments: []
    });

    const reverted = restoreWorkoutInPlan(added, 3, 'Wednesday', null);
    expect(reverted.weeks[0].runs.map((r) => r.day)).toEqual(['Tuesday', 'Thursday', 'Sunday']);
    expect(reverted.weeks[0].totalKm).toBe(38);
  });
});

test('WEEKDAYS starts on Monday to match the plan week', () => {
  expect(WEEKDAYS[0]).toBe('Monday');
  expect(WEEKDAYS).toHaveLength(7);
});
