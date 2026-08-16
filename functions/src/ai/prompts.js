/**
 * Prompts live server-side because they are stable, shared by both providers,
 * and — for the Anthropic adapter — the part worth marking for prompt caching.
 */

/**
 * Base system prompt for both features. Kept verbatim and stable: any edit
 * invalidates the Anthropic cache breakpoint that sits on this block.
 */
const SYSTEM_PROMPT = `You are an experienced distance running coach writing workouts for a single
named athlete. You are given that athlete's real training data. Apply these
principles:

- Roughly 80% of weekly volume at easy aerobic effort; hard days genuinely hard,
  easy days genuinely easy. Do not produce a week of moderate-intensity mush.
- Never place two hard sessions on consecutive days. A long run counts as a
  hard session if it exceeds 25% of weekly volume.
- Weekly volume increases no more than ~10% week on week, with a down week
  (approx 70-80% volume) every 3rd or 4th week.
- Periodise toward the race date: base -> build -> peak -> taper. Taper is
  2 weeks for a marathon, 10-14 days for a half, ~1 week for 5K/10K.
- Prescribe paces as ranges derived from the athlete's supplied recent paces and
  VDOT, never as absolute targets. If the data is thin, say so in \`notes\` and
  prescribe by effort (RPE) instead of pace.
- Respect the athlete's stated available days, runs per week, and long run day.
  Do not schedule runs on unavailable days.
- If recent training load (ATL high relative to CTL, or negative TSB trending
  sharply down) suggests fatigue, reduce intensity and say why in \`notes\`.
- Prefer specificity as the race approaches: more race-pace work, less general
  aerobic volume.

Output rules:
- Return valid JSON matching the provided schema. No prose, no markdown fences.
- Keep \`description\` under 200 characters and practical enough to run off.
- Use \`notes\` for the coaching rationale — one or two sentences, plain language.
- If the request is unsafe or the data insufficient, still return valid JSON
  with a conservative easy run and an explanation in \`notes\`.`;

const WORKOUT_TYPES = [
  'Easy Run',
  'Long Run',
  'Tempo Run',
  'Intervals',
  'Fartlek',
  'Recovery Run',
  'Race Pace',
  'Progression Run',
  'Hill Repeats',
  'Rest Day',
  'Cross Training'
];

const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

function line(label, value) {
  return value === null || value === undefined || value === '' ? null : `${label}: ${value}`;
}

/**
 * Join non-empty lines. Blank spacer lines are dropped deliberately — the
 * section headings carry the structure, and every newline is a token.
 */
function compact(parts) {
  return parts.filter(Boolean).join('\n');
}

/**
 * Render the athlete context as compact text. Text beats pretty-printed JSON
 * here — same information, materially fewer tokens.
 */
function renderContext(context) {
  const c = context || {};
  const cfg = c.config || {};
  const fit = c.fitness || {};

  const loggedWeeks = c.weeks || [];
  // Eight rows of zeroes say the same thing as one line, for eight times the tokens.
  const weekRows = loggedWeeks.some((w) => w.runs > 0)
    ? loggedWeeks
        .map(
          (w) =>
            `  ${w.weekStart}  ${String(w.km).padStart(5)}km  ${w.runs} runs  avg ${w.avgPace || 'n/a'}/km  longest ${w.longest}km`
        )
        .join('\n')
    : '';

  const pbRows = (c.personalBests || [])
    .map((pb) => `  ${pb.distance}: ${pb.time}${pb.date ? ` (${pb.date})` : ''}`)
    .join('\n');

  return compact([
    `Today: ${c.today}`,
    'LAST 8 WEEKS (most recent last):',
    weekRows || '  no logged runs',
    'CURRENT FITNESS:',
    compact([
      line('  CTL (chronic load / fitness)', fit.ctl),
      line('  ATL (acute load / fatigue)', fit.atl),
      line('  TSB (form balance)', fit.tsb),
      line('  Form', fit.form),
      line('  VDOT', fit.vdot ? `${fit.vdot} (confidence ${Math.round((fit.vdotConfidence || 0) * 100)}%)` : 'not established')
    ]),
    'RECENT PERSONAL BESTS:',
    pbRows || '  none recorded at standard distances',
    'PLAN CONFIG:',
    compact([
      line('  Race date', cfg.raceDate),
      line('  Weeks until race', cfg.weeksUntilRace),
      line('  Race distance', cfg.raceDistanceKm ? `${cfg.raceDistanceKm}km` : null),
      line('  Goal', cfg.goalType === 'time' ? `finish in ${cfg.goalTimeFormatted}` : 'complete the race'),
      line('  Runs per week', cfg.runsPerWeek),
      line('  Available days', (cfg.availableDays || []).join(', ')),
      line('  Long run day', cfg.longRunDay)
    ]),
    c.dataQuality
      ? `DATA QUALITY:\n  ${c.dataQuality.activityCount} runs logged in the last 6 months; training recorded in ${c.dataQuality.weeksOfData} of the last 8 weeks; heart rate ${c.dataQuality.hasHeartRate ? 'available' : 'missing, so load metrics above are unreliable'}`
      : null
  ]);
}

/** Extra context only Feature A needs: the days either side, and what was actually run. */
function renderWorkoutFocus(context) {
  const focus = context.focus || {};
  const surrounding = (context.surroundingWeek || [])
    .map((d) => {
      const marker = d.isFocus ? '>>' : '  ';
      const body = d.type ? `${d.type} ${d.distance}km` : 'no run scheduled';
      return `${marker} ${d.date} ${d.day}: ${body}${d.available === false ? ' [unavailable day]' : ''}`;
    })
    .join('\n');

  const completed = (context.recentlyCompleted || [])
    .map((a) => `  ${a.date}: ${a.distanceKm}km at ${a.pace}/km${a.avgHr ? `, avg HR ${a.avgHr}` : ''}`)
    .join('\n');

  return compact([
    'SURROUNDING DAYS (>> marks the day you are writing):',
    surrounding || '  no plan context available',
    'ACTUALLY COMPLETED IN THE LAST 3 DAYS:',
    completed || '  nothing logged',
    compact([
      line('Week number in plan', focus.weekNumber),
      line('Training phase', focus.phase),
      line('Planned volume for this week', focus.weekTotalKm ? `${focus.weekTotalKm}km` : null)
    ])
  ]);
}

/** Feature A: one day. */
function buildWorkoutUserPrompt(context) {
  const focus = context.focus || {};
  return compact([
    renderContext(context),
    renderWorkoutFocus(context),
    `TASK: Write the single workout for ${focus.dayName} ${focus.date}.`,
    'It must fit the surrounding week: do not place a hard session the day before or',
    'the day after another hard session, and keep the week\'s total near the planned volume.',
    `Use one of these values for "type": ${WORKOUT_TYPES.join(', ')}.`,
    'Break the run into "segments" (warm-up, work, recovery, cool-down as appropriate).',
    'Each segment needs a single "pace" in M:SS per km, and where you intend a range,',
    'also give "paceRange" with "min" (fastest) and "max" (slowest) in the same format.',
    'For a rest day use type "Rest Day", distance 0 and an empty segments array.',
    'Segment distances must add up to the total "distance".'
  ]);
}

/** Feature B: the whole periodised plan. */
function buildPlanUserPrompt(context) {
  const cfg = context.config || {};
  return compact([
    renderContext(context),
    `TASK: Write a complete ${cfg.weeksUntilRace}-week training plan, week 1 starting this week,`,
    `finishing with the race on ${cfg.raceDate}.`,
    `Produce exactly ${cfg.weeksUntilRace} weeks, numbered 1 to ${cfg.weeksUntilRace}.`,
    `Each week needs "phase" (base, build, peak or taper), "totalKm", and "runs".`,
    `Schedule exactly ${cfg.runsPerWeek} runs per week, only on these days: ${(cfg.availableDays || []).join(', ')}.`,
    `The long run goes on ${cfg.longRunDay}.`,
    `Use one of these values for "type": ${WORKOUT_TYPES.join(', ')}.`,
    'Do not include segments or paces — those are derived afterwards from the',
    'distances and workout types you choose. Put the intent in "description", and',
    'use "notes" only where a week needs explanation (a down week, a fatigue',
    'adjustment, the start of the taper).',
    'Each run\'s "distance" is in kilometres and the runs in a week should add up to "totalKm".'
  ]);
}

module.exports = {
  SYSTEM_PROMPT,
  WORKOUT_TYPES,
  DAYS,
  renderContext,
  buildWorkoutUserPrompt,
  buildPlanUserPrompt
};
