import svc from './trainingPlanService';

// Plain functions rather than jest.fn(): Create React App sets resetMocks,
// which would strip any mockResolvedValue before the first test runs.
jest.mock('./firebaseService', () => ({
  __esModule: true,
  default: {
    getActivities: () => Promise.resolve([]),
    saveTrainingPlan: () => Promise.resolve(),
    getTrainingPlan: () => Promise.resolve(null),
    deleteTrainingPlan: () => Promise.resolve()
  }
}));

const CONFIG = {
  raceDate: '2026-11-15',
  raceDistance: 42200,
  goalType: 'time',
  goalTime: 225,
  runsPerWeek: 4,
  availableDays: ['Tuesday', 'Thursday', 'Saturday', 'Sunday'],
  longRunDay: 'Sunday'
};

const llmResponse = (weekCount = 12) => ({
  provider: 'gemini',
  model: 'gemini-3.7-flash',
  plan: {
    source: 'llm',
    provider: 'gemini',
    model: 'gemini-3.7-flash',
    generatedAt: '2026-08-16T09:00:00.000Z',
    weeks: Array.from({ length: weekCount }, (_, i) => ({
      weekNumber: i + 1,
      phase: i < 6 ? 'base' : 'build',
      totalKm: 46,
      notes: i === 3 ? 'Down week to absorb the last block.' : undefined,
      runs: [
        { day: 'Tuesday', type: 'Intervals', distance: 10, description: '6x800m at 5K effort.' },
        { day: 'Thursday', type: 'Easy Run', distance: 8, description: 'Easy aerobic running.' },
        { day: 'Saturday', type: 'Easy Run', distance: 8, description: 'Easy aerobic running.' },
        {
          day: 'Sunday',
          type: 'Long Run',
          distance: 20,
          description: 'Steady long run.',
          notes: 'Keep it conversational throughout.'
        }
      ]
    }))
  }
});

describe('buildPlanFromLlm', () => {
  test('produces the same document shape as the rule-based generator', async () => {
    const plan = await svc.buildPlanFromLlm(CONFIG, llmResponse());

    expect(plan.metadata).toMatchObject({
      raceDistance: 42200,
      goalType: 'time',
      goalTime: 225,
      totalWeeks: 12,
      runsPerWeek: 4,
      raceDate: '2026-11-15',
      availableDays: CONFIG.availableDays,
      longRunDay: 'Sunday'
    });
    expect(plan.metadata.feasibility).toHaveProperty('level');
    expect(plan.weeks).toHaveLength(12);
  });

  test('records provenance so the UI can distinguish it from a standard plan', async () => {
    const plan = await svc.buildPlanFromLlm(CONFIG, llmResponse());
    expect(plan.metadata.source).toBe('llm');
    expect(plan.metadata.provider).toBe('gemini');
    expect(plan.metadata.model).toBe('gemini-3.7-flash');
    expect(plan.weeks[0].runs[0].source).toBe('llm');
  });

  test('adds week start dates the model never sees', async () => {
    const plan = await svc.buildPlanFromLlm(CONFIG, llmResponse());

    plan.weeks.forEach((week) => {
      expect(typeof week.startDate).toBe('string');
      expect(new Date(week.startDate).toString()).not.toBe('Invalid Date');
      expect(new Date(week.startDate).getDay()).toBe(1);
    });

    const first = new Date(plan.weeks[0].startDate);
    const second = new Date(plan.weeks[1].startDate);
    expect(Math.round((second - first) / (24 * 60 * 60 * 1000))).toBe(7);
  });

  test('expands segments so exports and time estimates keep working', async () => {
    const plan = await svc.buildPlanFromLlm(CONFIG, llmResponse());

    plan.weeks[0].runs.forEach((run) => {
      expect(Array.isArray(run.segments)).toBe(true);
      expect(run.segments.length).toBeGreaterThan(0);
      run.segments.forEach((segment) => {
        expect(segment.pace).toMatch(/^\d{1,2}:\d{2}$/);
        expect(segment.distance).toBeGreaterThanOrEqual(0);
      });
    });

    const intervals = plan.weeks[0].runs.find((r) => r.type === 'Intervals');
    expect(intervals.segments.some((s) => /Interval/.test(s.type))).toBe(true);
    expect(intervals.segments[0].type).toBe('Warm-up');
  });

  test('keeps the coaching notes the model wrote', async () => {
    const plan = await svc.buildPlanFromLlm(CONFIG, llmResponse());
    expect(plan.weeks[3].notes).toBe('Down week to absorb the last block.');
    expect(plan.weeks[0].runs.find((r) => r.type === 'Long Run').notes).toBe(
      'Keep it conversational throughout.'
    );
  });

  test('omits the goal time for a completion goal', async () => {
    const plan = await svc.buildPlanFromLlm(
      { ...CONFIG, goalType: 'completion', goalTime: null },
      llmResponse()
    );
    expect(plan.metadata).not.toHaveProperty('goalTime');
  });

  test('a generated plan still exports to CSV', async () => {
    const csv = svc.exportToCSV(await svc.buildPlanFromLlm(CONFIG, llmResponse(4)));
    expect(csv).toContain('Week 1');
    expect(csv).toContain('Intervals');
    expect(csv).toContain('Estimated Time');
    expect(csv).not.toContain('NaN');
  });

  test('a generated plan still supports progress updates', async () => {
    const plan = await svc.buildPlanFromLlm(CONFIG, llmResponse());
    const updated = await svc.updatePlanBasedOnProgress(plan, '2026-11-15');
    expect(updated.weeks).toHaveLength(12);
    updated.weeks.forEach((week) => expect(Number.isFinite(week.totalKm)).toBe(true));
  });

  test('estimated run time is computable for every generated run', async () => {
    const plan = await svc.buildPlanFromLlm(CONFIG, llmResponse(4));
    plan.weeks.flatMap((w) => w.runs).forEach((run) => {
      const seconds = svc.calculateRunTime(run);
      expect(Number.isFinite(seconds)).toBe(true);
      expect(seconds).toBeGreaterThan(0);
    });
  });
});

describe('generateSegmentsForType', () => {
  const paces = {
    easy: '5:19',
    tempo: '4:23',
    race: '4:37',
    interval: '4:10',
    recovery: '5:47',
    marathon: '4:50'
  };

  test('returns nothing for a rest day or a zero-distance run', () => {
    expect(svc.generateSegmentsForType('Rest Day', 0, paces, 'base')).toEqual([]);
    expect(svc.generateSegmentsForType('Easy Run', 0, paces, 'base')).toEqual([]);
  });

  test('falls back to easy segments for an unrecognised type', () => {
    const segments = svc.generateSegmentsForType('Something New', 10, paces, 'base');
    expect(segments).toHaveLength(1);
    expect(segments[0].pace).toBe(paces.easy);
  });

  test('never produces a negative segment distance', () => {
    const types = [
      'Easy Run',
      'Long Run',
      'Tempo Run',
      'Intervals',
      'Fartlek',
      'Recovery Run',
      'Race Pace',
      'Progression Run',
      'Hill Repeats',
      'Cross Training'
    ];

    types.forEach((type) => {
      [1, 3, 8, 20].forEach((distance) => {
        svc.generateSegmentsForType(type, distance, paces, 'build').forEach((segment) => {
          expect(segment.distance).toBeGreaterThanOrEqual(0);
        });
      });
    });
  });
});
