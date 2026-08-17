import firebaseService from './firebaseService';
import { jsPDF } from 'jspdf';
import autoTable from 'jspdf-autotable';

class TrainingPlanService {
  constructor() {
    this.workoutTypes = {
      EASY: 'Easy Run',
      LONG: 'Long Run',
      TEMPO: 'Tempo Run',
      INTERVALS: 'Intervals',
      FARTLEK: 'Fartlek',
      RECOVERY: 'Recovery Run',
      RACE_PACE: 'Race Pace',
      PROGRESSION: 'Progression Run',
      HILLS: 'Hill Repeats',
      REST: 'Rest Day',
      CROSS_TRAINING: 'Cross Training'
    };
  }

  /**
   * Generate a complete training plan
   */
  async generateTrainingPlan(planConfig) {
    const {
      raceDate,
      raceDistance,
      goalType,
      goalTime,
      runsPerWeek,
      availableDays,
      longRunDay
    } = planConfig;

    // Calculate plan duration
    const weeksUntilRace = this.calculateWeeksUntilRace(raceDate);
    if (weeksUntilRace < 4) {
      throw new Error('Need at least 4 weeks to create a training plan');
    }
    if (weeksUntilRace > 24) {
      throw new Error('Plan is limited to 24 weeks maximum');
    }

    // Get user's training history and capabilities
    const userData = await this.analyzeUserCapabilities();
    
    // Generate base plan structure
    const plan = this.generateBasePlan(
      weeksUntilRace,
      raceDistance,
      goalType,
      goalTime,
      runsPerWeek,
      availableDays,
      longRunDay,
      userData
    );

    // Persist the input config so the plan can be re-edited / progress-updated.
    plan.metadata.raceDate = raceDate;
    plan.metadata.availableDays = availableDays;
    plan.metadata.longRunDay = longRunDay;

    return plan;
  }

  /**
   * Analyze user's recent training to determine capabilities
   */
  async analyzeUserCapabilities() {
    const activities = await firebaseService.getActivities();
    const recentActivities = activities.filter(activity => {
      const daysSince = (new Date() - new Date(activity.start_date)) / (1000 * 60 * 60 * 24);
      return daysSince <= 90 && ['Run', 'TrailRun'].includes(activity.type);
    });

    if (recentActivities.length < 5) {
      // Default values for new runners
      return {
        currentWeeklyVolume: 20,
        longestRun: 10,
        averagePacePerKm: 360, // 6:00/km
        speedworkExperience: false,
        consistencyScore: 0.5
      };
    }

    // Calculate current fitness metrics
    const last4Weeks = recentActivities.filter(a => {
      const daysSince = (new Date() - new Date(a.start_date)) / (1000 * 60 * 60 * 24);
      return daysSince <= 28;
    });

    const weeklyVolume = this.calculateWeeklyAverage(last4Weeks);
    const longestRun = Math.max(...recentActivities.map(a => a.distance / 1000));
    const averagePace = this.calculateAveragePace(last4Weeks);
    const hasSpeedwork = this.detectSpeedwork(recentActivities);
    const consistency = this.calculateConsistency(recentActivities);

    return {
      currentWeeklyVolume: weeklyVolume,
      longestRun: longestRun,
      averagePacePerKm: averagePace,
      speedworkExperience: hasSpeedwork,
      consistencyScore: consistency
    };
  }

  /**
   * Generate the base training plan
   */
  generateBasePlan(weeks, raceDistance, goalType, goalTime, runsPerWeek, availableDays, longRunDay, userData) {
    const plan = {
      metadata: {
        raceDistance,
        goalType,
        totalWeeks: weeks,
        runsPerWeek,
        createdAt: new Date().toISOString(),
        feasibility: this.assessFeasibility(weeks, raceDistance, userData),
        // Distinguishes these from LLM-generated plans in the UI. Plans saved
        // before this field existed simply lack it and render as standard.
        source: 'rule-based'
      },
      weeks: []
    };
    
    // Only add goalTime if it's defined
    if (goalTime !== undefined && goalTime !== null) {
      plan.metadata.goalTime = goalTime;
    }

    // Calculate target paces based on goal
    const paces = this.calculateTrainingPaces(raceDistance, goalType, goalTime, userData);
    
    // Divide plan into phases
    const phases = this.dividePlanIntoPhases(weeks);
    
    // Generate each week
    for (let week = 1; week <= weeks; week++) {
      const phase = this.determinePhase(week, phases);
      const weekPlan = this.generateWeekPlan(
        week,
        phase,
        raceDistance,
        runsPerWeek,
        availableDays,
        longRunDay,
        userData,
        paces,
        weeks
      );
      plan.weeks.push(weekPlan);
    }

    // Taper is handled per-week in calculateWeeklyVolume / calculateLongRunDistance
    // (applying applyTaper here as well would double-taper the final weeks).

    return plan;
  }

  /**
   * Generate a single week's training plan
   */
  generateWeekPlan(weekNumber, phase, raceDistance, runsPerWeek, availableDays, longRunDay, userData, paces, totalWeeks) {
    const weekStart = this.getWeekStartDate(weekNumber);
    const volume = this.calculateWeeklyVolume(weekNumber, phase, raceDistance, userData, totalWeeks);
    
    const week = {
      weekNumber,
      startDate: weekStart,
      phase,
      totalKm: volume,
      runs: []
    };

    // Distribute runs across available days
    const runDays = this.selectRunDays(availableDays, runsPerWeek, longRunDay);
    
    // Allocate workout types based on phase
    const workouts = this.allocateWorkouts(phase, runsPerWeek, weekNumber);
    
    // Generate each run
    runDays.forEach((day, index) => {
      const isLongRun = day === longRunDay;
      const workoutType = isLongRun ? this.workoutTypes.LONG : workouts[index];
      const run = this.generateRun(
        day,
        workoutType,
        volume,
        runsPerWeek,
        isLongRun,
        paces,
        phase,
        weekNumber,
        userData,
        raceDistance,
        totalWeeks
      );
      week.runs.push(run);
    });

    return week;
  }

  /**
   * Generate a single run workout
   */
  generateRun(day, workoutType, weeklyVolume, runsPerWeek, isLongRun, paces, phase, weekNumber, userData, raceDistance, totalWeeks) {
    let distance, description, segments;

    if (workoutType === this.workoutTypes.REST) {
      return {
        day,
        type: workoutType,
        distance: 0,
        description: 'Rest Day',
        segments: []
      };
    }

    // Calculate distance based on workout type
    if (isLongRun) {
      distance = this.calculateLongRunDistance(weeklyVolume, phase, weekNumber, userData, raceDistance, totalWeeks);
      segments = this.generateLongRunSegments(distance, paces);
      description = `Long run at easy pace. Focus on maintaining consistent effort.`;
    } else if (workoutType === this.workoutTypes.TEMPO) {
      distance = Math.min(weeklyVolume * 0.25, 14);
      segments = this.generateTempoSegments(distance, paces);
      description = `Tempo run at threshold pace. Comfortably hard effort.`;
    } else if (workoutType === this.workoutTypes.INTERVALS) {
      distance = Math.min(weeklyVolume * 0.2, 13);
      segments = this.generateIntervalSegments(distance, paces, phase);
      description = `Interval training. Focus on form during fast segments.`;
    } else if (workoutType === this.workoutTypes.FARTLEK) {
      distance = Math.min(weeklyVolume * 0.2, 12);
      segments = this.generateFartlekSegments(distance, paces);
      description = `Fartlek run with varied pace. Play with speed.`;
    } else if (workoutType === this.workoutTypes.RACE_PACE) {
      distance = Math.min(weeklyVolume * 0.25, 20);
      segments = this.generateRacePaceSegments(distance, paces);
      description = `Race pace practice. Lock into goal pace.`;
    } else if (workoutType === this.workoutTypes.PROGRESSION) {
      distance = Math.min(weeklyVolume * 0.22, 16);
      segments = this.generateProgressionSegments(distance, paces);
      description = `Progression run. Start easy, finish fast.`;
    } else if (workoutType === this.workoutTypes.HILLS) {
      distance = Math.min(weeklyVolume * 0.18, 11);
      segments = this.generateHillSegments(distance, paces);
      description = `Hill repeats for strength and power.`;
    } else if (workoutType === this.workoutTypes.RECOVERY) {
      distance = Math.min(weeklyVolume * 0.15, 8);
      segments = this.generateRecoverySegments(distance, paces);
      description = `Recovery run. Very easy effort.`;
    } else {
      // Easy run
      distance = Math.min(weeklyVolume / runsPerWeek, 18);
      segments = this.generateEasySegments(distance, paces);
      description = `Easy run. Conversational pace.`;
    }

    return {
      day,
      type: workoutType,
      distance: Math.round(distance * 10) / 10,
      description,
      segments
    };
  }

  /**
   * Pick the segment breakdown for a workout type.
   *
   * Shared by the rule-based generator and by LLM-generated plans. The model
   * chooses the workout and the distance; the segment structure and paces are
   * derived here so that both kinds of plan produce the same shape, and so a
   * long plan does not have to spend output tokens restating every interval.
   */
  generateSegmentsForType(workoutType, distance, paces, phase) {
    if (!distance || distance <= 0) return [];

    switch (workoutType) {
      case this.workoutTypes.LONG:
        return this.generateLongRunSegments(distance, paces);
      case this.workoutTypes.TEMPO:
        return this.generateTempoSegments(distance, paces);
      case this.workoutTypes.INTERVALS:
        return this.generateIntervalSegments(distance, paces, phase);
      case this.workoutTypes.FARTLEK:
        return this.generateFartlekSegments(distance, paces);
      case this.workoutTypes.RACE_PACE:
        return this.generateRacePaceSegments(distance, paces);
      case this.workoutTypes.PROGRESSION:
        return this.generateProgressionSegments(distance, paces);
      case this.workoutTypes.HILLS:
        return this.generateHillSegments(distance, paces);
      case this.workoutTypes.RECOVERY:
        return this.generateRecoverySegments(distance, paces);
      case this.workoutTypes.REST:
        return [];
      case this.workoutTypes.CROSS_TRAINING:
        return [{ type: 'Cross Training', distance, pace: paces.recovery }];
      default:
        return this.generateEasySegments(distance, paces);
    }
  }

  /**
   * Assemble a full plan document from the compact weeks an LLM returned.
   *
   * The model supplies the periodisation, workout selection and distances. Week
   * start dates, segment breakdowns and the feasibility assessment are computed
   * here by the same code the rule-based generator uses, so the stored document
   * is identical in shape to every plan already in Firestore and the CSV, PDF
   * and progress-update paths keep working untouched.
   */
  async buildPlanFromLlm(planConfig, llmResponse) {
    const { raceDate, raceDistance, goalType, goalTime, runsPerWeek, availableDays, longRunDay } = planConfig;

    const userData = await this.analyzeUserCapabilities();
    const paces = this.calculateTrainingPaces(raceDistance, goalType, goalTime, userData);

    const weeks = llmResponse.plan.weeks.map((week) => ({
      weekNumber: week.weekNumber,
      startDate: this.getWeekStartDate(week.weekNumber),
      phase: week.phase,
      totalKm: week.totalKm,
      ...(week.notes ? { notes: week.notes } : {}),
      runs: week.runs.map((run) => ({
        day: run.day,
        type: run.type,
        distance: run.distance,
        description: run.description,
        ...(run.notes ? { notes: run.notes } : {}),
        segments: this.generateSegmentsForType(run.type, run.distance, paces, week.phase),
        source: 'llm'
      }))
    }));

    const plan = {
      metadata: {
        raceDistance,
        goalType,
        totalWeeks: weeks.length,
        runsPerWeek,
        createdAt: new Date().toISOString(),
        feasibility: this.assessFeasibility(weeks.length, raceDistance, userData),
        raceDate,
        availableDays,
        longRunDay,
        source: 'llm',
        provider: llmResponse.provider,
        model: llmResponse.model,
        generatedAt: llmResponse.plan.generatedAt
      },
      weeks
    };

    if (goalTime !== undefined && goalTime !== null) {
      plan.metadata.goalTime = goalTime;
    }

    return plan;
  }

  /**
   * Generate workout segments with warm-up and cool-down
   */
  generateTempoSegments(totalDistance, paces) {
    const warmup = Math.min(2, totalDistance * 0.2);
    const cooldown = Math.min(2, totalDistance * 0.2);
    const tempo = totalDistance - warmup - cooldown;

    return [
      { type: 'Warm-up', distance: warmup, pace: paces.easy },
      { type: 'Tempo', distance: tempo, pace: paces.tempo },
      { type: 'Cool-down', distance: cooldown, pace: paces.easy }
    ];
  }

  generateIntervalSegments(totalDistance, paces, phase) {
    const warmup = Math.min(2, totalDistance * 0.25);
    const cooldown = Math.min(1.5, totalDistance * 0.2);
    const workDistance = Math.max(0, totalDistance - warmup - cooldown);
    
    // Vary interval length based on phase
    const intervalOptions = phase === 'peak' ? 
      [0.4, 0.8, 1.0] : // Shorter, faster intervals in peak phase
      [0.8, 1.0, 1.6]; // Longer intervals in build phase
    
    const intervalDistance = intervalOptions[Math.floor(Math.random() * intervalOptions.length)];
    const recoveryDistance = intervalDistance * 0.5;
    const reps = Math.floor(workDistance / (intervalDistance + recoveryDistance));

    const segments = [
      { type: 'Warm-up', distance: warmup, pace: paces.easy }
    ];

    for (let i = 0; i < reps; i++) {
      segments.push(
        { type: `Interval ${i + 1}`, distance: intervalDistance, pace: paces.interval },
        { type: 'Recovery', distance: recoveryDistance, pace: paces.recovery }
      );
    }

    segments.push({ type: 'Cool-down', distance: cooldown, pace: paces.easy });
    return segments;
  }

  generateFartlekSegments(totalDistance, paces) {
    const warmup = 1.5;
    const cooldown = 1.5;
    const segments = [
      { type: 'Warm-up', distance: warmup, pace: paces.easy }
    ];

    let remainingDistance = totalDistance - warmup - cooldown;
    let segmentCount = 0;

    while (remainingDistance > 0.5) {
      const isFast = segmentCount % 2 === 0;
      const distance = Math.min(remainingDistance, Math.random() * 1 + 0.5);
      segments.push({
        type: isFast ? 'Fast' : 'Easy',
        distance: Math.round(distance * 10) / 10,
        pace: isFast ? paces.tempo : paces.easy
      });
      remainingDistance -= distance;
      segmentCount++;
    }

    segments.push({ type: 'Cool-down', distance: cooldown, pace: paces.easy });
    return segments;
  }

  generateProgressionSegments(totalDistance, paces) {
    const thirds = totalDistance / 3;
    return [
      { type: 'Easy', distance: thirds, pace: paces.easy },
      { type: 'Moderate', distance: thirds, pace: paces.marathon },
      { type: 'Fast', distance: thirds, pace: paces.tempo }
    ];
  }

  generateRacePaceSegments(totalDistance, paces) {
    const warmup = Math.min(2, totalDistance * 0.25);
    const cooldown = Math.min(1.5, totalDistance * 0.2);
    const racePaceDistance = Math.max(0, totalDistance - warmup - cooldown);

    return [
      { type: 'Warm-up', distance: warmup, pace: paces.easy },
      { type: 'Race Pace', distance: racePaceDistance, pace: paces.race },
      { type: 'Cool-down', distance: cooldown, pace: paces.easy }
    ];
  }

  generateHillSegments(totalDistance, paces) {
    const warmup = Math.min(2, totalDistance * 0.25);
    const cooldown = Math.min(1.5, totalDistance * 0.2);
    const hillWork = Math.max(0, totalDistance - warmup - cooldown);
    const reps = Math.floor(hillWork / 0.5);

    const segments = [
      { type: 'Warm-up', distance: warmup, pace: paces.easy }
    ];

    for (let i = 0; i < reps; i++) {
      segments.push(
        { type: `Hill ${i + 1}`, distance: 0.2, pace: paces.interval },
        { type: 'Recovery', distance: 0.3, pace: paces.recovery }
      );
    }

    segments.push({ type: 'Cool-down', distance: cooldown, pace: paces.easy });
    return segments;
  }

  generateLongRunSegments(distance, paces) {
    return [{ type: 'Long Run', distance, pace: paces.easy }];
  }

  generateEasySegments(distance, paces) {
    return [{ type: 'Easy Run', distance, pace: paces.easy }];
  }

  generateRecoverySegments(distance, paces) {
    return [{ type: 'Recovery', distance, pace: paces.recovery }];
  }

  /**
   * Calculate training paces based on goal
   */
  calculateTrainingPaces(raceDistance, goalType, goalTime, userData) {
    let racePacePerKm;
    
    if (goalType === 'time' && goalTime) {
      // Calculate pace from goal time
      racePacePerKm = (goalTime * 60) / (raceDistance / 1000); // seconds per km
    } else {
      // Use current fitness for completion goal
      racePacePerKm = userData.averagePacePerKm * 1.1; // Slightly slower than current average
    }

    return {
      recovery: this.formatPace(racePacePerKm * 1.25),
      easy: this.formatPace(racePacePerKm * 1.15),
      marathon: this.formatPace(racePacePerKm * 1.05),
      race: this.formatPace(racePacePerKm),
      tempo: this.formatPace(racePacePerKm * 0.95),
      interval: this.formatPace(racePacePerKm * 0.90)
    };
  }

  /**
   * Format pace from seconds to mm:ss
   */
  formatPace(secondsPerKm) {
    const minutes = Math.floor(secondsPerKm / 60);
    const seconds = Math.round(secondsPerKm % 60);
    return `${minutes}:${seconds.toString().padStart(2, '0')}`;
  }

  /**
   * Divide plan into training phases
   */
  dividePlanIntoPhases(totalWeeks) {
    const baseWeeks = Math.floor(totalWeeks * 0.4);
    const buildWeeks = Math.floor(totalWeeks * 0.35);
    const peakWeeks = Math.floor(totalWeeks * 0.15);

    return {
      base: { start: 1, end: baseWeeks },
      build: { start: baseWeeks + 1, end: baseWeeks + buildWeeks },
      peak: { start: baseWeeks + buildWeeks + 1, end: baseWeeks + buildWeeks + peakWeeks },
      taper: { start: baseWeeks + buildWeeks + peakWeeks + 1, end: totalWeeks }
    };
  }

  /**
   * Determine which phase a week belongs to
   */
  determinePhase(weekNumber, phases) {
    if (weekNumber <= phases.base.end) return 'base';
    if (weekNumber <= phases.build.end) return 'build';
    if (weekNumber <= phases.peak.end) return 'peak';
    return 'taper';
  }

  /**
   * Calculate weekly volume based on phase and progression
   */
  calculateWeeklyVolume(weekNumber, phase, raceDistance, userData, totalWeeks) {
    const peak = this.calculatePeakVolume(raceDistance, userData);
    const start = Math.min(userData.currentWeeklyVolume || 20, peak);
    const phases = this.dividePlanIntoPhases(totalWeeks);
    const buildEnd = Math.max(phases.build.end, 1); // volume peaks by end of build

    let volume;
    if (phase === 'base' || phase === 'build') {
      // Ramp from the athlete's current base up to the distance-appropriate peak.
      const frac = Math.min(weekNumber / buildEnd, 1);
      volume = start + (peak - start) * frac;
    } else if (phase === 'peak') {
      volume = peak;
    } else {
      // Taper: wind volume down over the final weeks (race week ~40% of peak).
      const weeksUntilRace = totalWeeks - weekNumber + 1; // 1 == race week
      volume = peak * Math.max(0.4, Math.min(0.75, 0.25 + 0.15 * weeksUntilRace));
    }

    // Every 4th week is an easier down/recovery week (outside the taper).
    if (phase !== 'taper' && weekNumber % 4 === 0) volume *= 0.85;

    return Math.round(volume * 10) / 10;
  }

  /**
   * Calculate peak training volume based on race distance
   */
  calculatePeakVolume(raceDistance, userData) {
    const distanceKm = raceDistance / 1000;
    const current = userData.currentWeeklyVolume || 20;

    // Distance-appropriate peak weekly volume (km/week).
    const targets = { 5: 32, 10: 42, 21.1: 55, 42.2: 72 };
    const target = targets[distanceKm] || Math.max(distanceKm * 2, 30);

    // Reach the full target for athletes with a decent base; for a low base,
    // still peak at a substantial, distance-appropriate volume (>= 75% of target).
    const peak = Math.max(target * 0.75, Math.min(target, current * 3));
    return Math.round(peak);
  }

  /**
   * Distance-appropriate peak long-run distance (km).
   */
  peakLongRun(raceDistance) {
    const distanceKm = (raceDistance || 42200) / 1000;
    const targets = { 5: 12, 10: 16, 21.1: 22, 42.2: 32 };
    return targets[distanceKm] || Math.min(distanceKm * 0.9, 32);
  }

  /**
   * Assess how realistic the plan is given the athlete's current base and the
   * time available. Returns { level: 'ok'|'moderate'|'high', message }.
   */
  assessFeasibility(weeks, raceDistance, userData) {
    const start = userData.currentWeeklyVolume || 20;
    const peak = this.calculatePeakVolume(raceDistance, userData);
    const peakLong = this.peakLongRun(raceDistance);
    const longest = userData.longestRun || 8;
    const phases = this.dividePlanIntoPhases(weeks);
    const buildWeeks = Math.max(phases.build.end, 1);
    const weeklyGrowth = Math.pow(peak / Math.max(start, 1), 1 / buildWeeks) - 1;

    if (weeklyGrowth > 0.15 || longest < peakLong * 0.5) {
      return {
        level: 'high',
        message: `Ambitious plan: it ramps from about ${Math.round(start)}km to ${Math.round(peak)}km per week, and long runs from ${Math.round(longest)}km to ${Math.round(peakLong)}km, in ${weeks} weeks — faster than the usual ~10%/week guideline. Build up gradually, don't force every distance, and consider a longer lead-in or a more conservative goal to lower injury risk.`
      };
    }
    if (weeklyGrowth > 0.10) {
      return {
        level: 'moderate',
        message: `This is an aggressive build from your current ~${Math.round(start)}km/week. Progress steadily and add extra recovery if you feel run down.`
      };
    }
    return { level: 'ok', message: '' };
  }

  /**
   * Calculate long run distance
   */
  calculateLongRunDistance(weeklyVolume, phase, weekNumber, userData, raceDistance, totalWeeks) {
    const peakLong = this.peakLongRun(raceDistance);
    const startLong = userData.longestRun || 8;
    const phases = this.dividePlanIntoPhases(totalWeeks || 12);
    const longPeakWeek = Math.max(phases.peak.end, 1); // long run peaks by end of peak phase

    let dist;
    if (phase === 'taper') {
      // Wind long runs down before the race.
      const weeksUntilRace = (totalWeeks || 12) - weekNumber + 1;
      dist = peakLong * Math.max(0.35, Math.min(0.7, 0.2 + 0.17 * weeksUntilRace));
    } else {
      // Ramp from the athlete's current longest toward the distance-appropriate peak.
      const frac = Math.min(weekNumber / longPeakWeek, 1);
      dist = startLong + (peakLong - startLong) * frac;
      if (weekNumber % 4 === 0) dist *= 0.85; // easier on down weeks
    }

    // Never exceed the peak long run.
    dist = Math.min(dist, peakLong);
    return Math.round(dist * 10) / 10;
  }

  /**
   * Allocate workout types for the week
   */
  allocateWorkouts(phase, runsPerWeek, weekNumber) {
    const workouts = [];
    const isRecoveryWeek = weekNumber % 4 === 0; // Every 4th week is easier

    if (isRecoveryWeek) {
      // Recovery week - mostly easy runs
      for (let i = 0; i < runsPerWeek - 1; i++) {
        workouts.push(i === 0 ? this.workoutTypes.RECOVERY : this.workoutTypes.EASY);
      }
    } else {
      switch (phase) {
        case 'base':
          // Focus on easy miles and building endurance
          workouts.push(this.workoutTypes.EASY);
          if (runsPerWeek >= 3) workouts.push(this.workoutTypes.FARTLEK);
          if (runsPerWeek >= 4) workouts.push(this.workoutTypes.EASY);
          if (runsPerWeek >= 5) workouts.push(this.workoutTypes.TEMPO);
          break;
          
        case 'build':
          // Add more quality workouts
          workouts.push(this.workoutTypes.TEMPO);
          if (runsPerWeek >= 3) workouts.push(this.workoutTypes.INTERVALS);
          if (runsPerWeek >= 4) workouts.push(this.workoutTypes.EASY);
          if (runsPerWeek >= 5) workouts.push(this.workoutTypes.PROGRESSION);
          break;
          
        case 'peak':
          // Race-specific training
          workouts.push(this.workoutTypes.RACE_PACE);
          if (runsPerWeek >= 3) workouts.push(this.workoutTypes.INTERVALS);
          if (runsPerWeek >= 4) workouts.push(this.workoutTypes.TEMPO);
          if (runsPerWeek >= 5) workouts.push(this.workoutTypes.EASY);
          break;
          
        case 'taper':
          // Maintain fitness, reduce volume
          workouts.push(this.workoutTypes.RACE_PACE);
          if (runsPerWeek >= 3) workouts.push(this.workoutTypes.EASY);
          if (runsPerWeek >= 4) workouts.push(this.workoutTypes.FARTLEK);
          break;
          
        default:
          // Default to easy runs for unknown phases
          workouts.push(this.workoutTypes.EASY);
          break;
      }
    }

    // Fill remaining with easy runs
    while (workouts.length < runsPerWeek - 1) {
      workouts.push(this.workoutTypes.EASY);
    }

    return workouts;
  }

  /**
   * Apply taper to final weeks
   */
  applyTaper(weeks, raceDistance) {
    const taperWeeks = raceDistance >= 42000 ? 3 : 2;
    const startTaper = weeks.length - taperWeeks;

    for (let i = startTaper; i < weeks.length; i++) {
      const week = weeks[i];
      const reduction = 1 - ((i - startTaper + 1) / (taperWeeks + 1)) * 0.5;
      
      week.totalKm *= reduction;
      week.runs.forEach(run => {
        if (run.distance > 0) {
          run.distance *= reduction;
          run.segments.forEach(segment => {
            segment.distance *= reduction;
          });
        }
      });
    }
  }

  /**
   * Helper functions
   */
  calculateWeeksUntilRace(raceDate) {
    const today = new Date();
    const race = new Date(raceDate);
    const diffTime = race - today;
    const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24));
    return Math.floor(diffDays / 7);
  }

  getWeekStartDate(weekNumber) {
    const today = new Date();
    const daysUntilMonday = (today.getDay() + 6) % 7;
    const nextMonday = new Date(today);
    nextMonday.setDate(today.getDate() - daysUntilMonday + (weekNumber - 1) * 7);
    // ISO string so it survives Firestore round-trips (a JS Date becomes a
    // Timestamp on save, which new Date(...) can't parse back -> "Invalid Date").
    return nextMonday.toISOString();
  }

  selectRunDays(availableDays, runsPerWeek, longRunDay) {
    const days = [...availableDays];
    
    // Ensure long run day is included
    if (!days.includes(longRunDay)) {
      days.push(longRunDay);
    }

    // Select run days evenly distributed
    while (days.length > runsPerWeek) {
      const removeIndex = Math.floor(Math.random() * days.length);
      if (days[removeIndex] !== longRunDay) {
        days.splice(removeIndex, 1);
      }
    }

    return days.sort((a, b) => {
      const dayOrder = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
      return dayOrder.indexOf(a) - dayOrder.indexOf(b);
    });
  }

  calculateWeeklyAverage(activities) {
    if (activities.length === 0) return 20;
    
    const totalDistance = activities.reduce((sum, a) => sum + (a.distance / 1000), 0);
    return totalDistance / 4; // 4 weeks
  }

  calculateAveragePace(activities) {
    if (activities.length === 0) return 360; // 6:00/km default
    
    const totalPace = activities.reduce((sum, a) => {
      const pace = a.moving_time / (a.distance / 1000);
      return sum + pace;
    }, 0);
    
    return totalPace / activities.length;
  }

  detectSpeedwork(activities) {
    // Look for high-intensity efforts
    return activities.some(activity => {
      const pace = activity.moving_time / (activity.distance / 1000);
      const avgHR = activity.average_heartrate;
      return pace < 300 || (avgHR && avgHR > 160); // Fast pace or high HR
    });
  }

  calculateConsistency(activities) {
    // Group by week and check consistency
    const weeks = {};
    activities.forEach(activity => {
      const week = Math.floor((new Date() - new Date(activity.start_date)) / (7 * 24 * 60 * 60 * 1000));
      weeks[week] = (weeks[week] || 0) + 1;
    });
    
    const activeWeeks = Object.keys(weeks).length;
    const totalWeeks = 52; // Last 52 weeks for consistency
    
    return activeWeeks / totalWeeks;
  }

  /**
   * Export plan to CSV format with detailed workout information
   */
  exportToCSV(plan) {
    const headers = ['Week', 'Start Date', 'Phase', 'Total Km', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
    const rows = [headers];

    plan.weeks.forEach(week => {
      const row = [
        `Week ${week.weekNumber}`,
        new Date(week.startDate).toLocaleDateString(),
        week.phase.charAt(0).toUpperCase() + week.phase.slice(1),
        `${week.totalKm.toFixed(1)}km`
      ];

      const dayOrder = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
      
      dayOrder.forEach(day => {
        const run = week.runs.find(r => r.day === day);
        if (run && run.distance > 0) {
          // Create detailed workout description
          let workoutDetails = `${run.type} - ${run.distance.toFixed(1)}km\n`;
          workoutDetails += `${run.description}\n`;
          
          if (run.segments && run.segments.length > 0) {
            run.segments.forEach(segment => {
              workoutDetails += `• ${segment.type}: ${segment.distance.toFixed(1)}km @ ${segment.pace}/km\n`;
            });
            
            // Calculate and add estimated time
            const totalTime = this.calculateRunTime(run);
            workoutDetails += `Estimated Time: ${this.formatDuration(totalTime)}`;
          } else {
            // For runs without segments, estimate time
            const totalTime = this.calculateRunTime(run);
            workoutDetails += `Estimated Time: ${this.formatDuration(totalTime)}`;
          }
          
          row.push(workoutDetails.trim());
        } else {
          row.push('Rest Day\nNo training scheduled');
        }
      });

      rows.push(row);
    });

    // Add summary information at the end
    rows.push([]);
    rows.push(['TRAINING PLAN SUMMARY']);
    rows.push(['Race Distance:', plan.metadata.raceDistance ? `${plan.metadata.raceDistance / 1000}K` : 'N/A']);
    rows.push(['Goal Type:', plan.metadata.goalType === 'time' ? `Time Goal: ${Math.floor(plan.metadata.goalTime / 60)}:${String(plan.metadata.goalTime % 60).padStart(2, '0')}` : 'Completion']);
    rows.push(['Total Weeks:', plan.metadata.totalWeeks]);
    rows.push(['Runs Per Week:', plan.metadata.runsPerWeek]);
    rows.push(['Plan Created:', new Date(plan.metadata.createdAt).toLocaleDateString()]);
    
    // Calculate total volume
    const totalVolume = plan.weeks.reduce((sum, week) => sum + week.totalKm, 0);
    rows.push(['Total Volume:', `${totalVolume.toFixed(1)}km`]);
    
    // Phase breakdown
    const phases = {};
    plan.weeks.forEach(week => {
      phases[week.phase] = (phases[week.phase] || 0) + 1;
    });
    
    rows.push([]);
    rows.push(['PHASE BREAKDOWN']);
    Object.entries(phases).forEach(([phase, weeks]) => {
      rows.push([`${phase.charAt(0).toUpperCase() + phase.slice(1)} Phase:`, `${weeks} weeks`]);
    });

    // Convert to CSV string
    const csvContent = rows.map(row => 
      row.map(cell => {
        if (cell === undefined || cell === null) return '';
        // Escape quotes and wrap in quotes if contains comma or newline
        const escaped = String(cell).replace(/"/g, '""');
        return /[,\n"]/.test(escaped) ? `"${escaped}"` : escaped;
      }).join(',')
    ).join('\n');

    return csvContent;
  }

  /**
   * Convert pace string (MM:SS) to seconds
   */
  paceToSeconds(paceString) {
    const parts = paceString.split(':');
    if (parts.length === 2) {
      return parseInt(parts[0]) * 60 + parseInt(parts[1]);
    }
    return 0;
  }

  /**
   * Calculate estimated time for a run based on its segments
   */
  calculateRunTime(run) {
    if (!run.segments || run.segments.length === 0) {
      // Fallback: use distance and average easy pace
      return run.distance * 350; // 5:50/km default
    }
    
    return run.segments.reduce((sum, segment) => {
      const paceSeconds = this.paceToSeconds(segment.pace);
      return sum + (segment.distance * paceSeconds);
    }, 0);
  }

  /**
   * Format time in seconds to readable format (Xh Ym Zs)
   */
  formatDuration(totalSeconds) {
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = Math.floor(totalSeconds % 60);
    
    let result = '';
    if (hours > 0) result += `${hours}h `;
    if (minutes > 0) result += `${minutes}m `;
    if (seconds > 0 || (hours === 0 && minutes === 0)) result += `${seconds}s`;
    
    return result.trim();
  }

  /**
   * Remove undefined values from objects recursively
   */
  sanitizeForFirebase(obj) {
    if (obj === null || obj === undefined) {
      return null;
    }
    
    if (Array.isArray(obj)) {
      return obj.map(item => this.sanitizeForFirebase(item)).filter(item => item !== undefined);
    }
    
    if (typeof obj === 'object') {
      const sanitized = {};
      for (const [key, value] of Object.entries(obj)) {
        const cleanValue = this.sanitizeForFirebase(value);
        if (cleanValue !== undefined) {
          sanitized[key] = cleanValue;
        }
      }
      return sanitized;
    }
    
    return obj;
  }

  /**
   * Save training plan to Firebase
   */
  async saveTrainingPlan(plan) {
    try {
      // Single-user app: training plans are stored under a fixed user key.
      const userId = 'default';

      // A plan loaded from Firestore carries its document id. Reuse it so that
      // editing a single day updates the plan in place — otherwise every
      // regeneration would leave another orphaned plan document behind.
      const { id, ...planData } = plan;
      const planId = id || `plan_${Date.now()}`;

      // Sanitize the plan to remove undefined values
      const sanitizedPlan = this.sanitizeForFirebase(planData);

      await firebaseService.saveTrainingPlan(userId, planId, sanitizedPlan);
      return planId;
    } catch (error) {
      console.error('Error saving training plan:', error);
      throw error;
    }
  }

  /**
   * Load saved training plan from Firebase
   */
  async loadTrainingPlan() {
    try {
      // Single-user app: training plans are stored under a fixed user key.
      const userId = 'default';
      
      const plan = await firebaseService.getTrainingPlan(userId);
      return plan;
    } catch (error) {
      console.error('Error loading training plan:', error);
      return null;
    }
  }

  /**
   * Delete training plan from Firebase
   */
  async deleteTrainingPlan() {
    try {
      // Single-user app: training plans are stored under a fixed user key.
      const userId = 'default';
      
      await firebaseService.deleteTrainingPlan(userId);
    } catch (error) {
      console.error('Error deleting training plan:', error);
      throw error;
    }
  }

  /**
   * Update training plan logic based on current progress
   */
  async updatePlanBasedOnProgress(plan, raceDate) {
    try {
      const today = new Date();
      const race = new Date(raceDate);
      const daysUntilRace = Math.ceil((race - today) / (1000 * 60 * 60 * 24));
      const weeksUntilRace = Math.ceil(daysUntilRace / 7);
      
      // Get recent training data
      const userData = await this.analyzeUserCapabilities();
      
      // Determine current training phase based on weeks until race
      let currentPhase;
      if (weeksUntilRace > 12) {
        currentPhase = 'base';
      } else if (weeksUntilRace > 6) {
        currentPhase = 'build';
      } else if (weeksUntilRace > 2) {
        currentPhase = 'peak';
      } else {
        currentPhase = 'taper';
      }
      
      // Update remaining weeks in the plan
      const currentWeek = plan.metadata.totalWeeks - weeksUntilRace + 1;
      
      // Adjust future weeks based on current progress
      for (let i = currentWeek; i < plan.weeks.length; i++) {
        const week = plan.weeks[i];
        
        // Update phase
        week.phase = currentPhase;
        
        // Adjust volume based on current fitness
        const volumeAdjustment = userData.consistencyScore > 0.7 ? 1.1 : 0.9;
        week.totalKm *= volumeAdjustment;
        
        // Update workouts based on phase
        week.runs.forEach(run => {
          if (run.type !== this.workoutTypes.REST) {
            run.distance *= volumeAdjustment;
            run.segments.forEach(segment => {
              segment.distance *= volumeAdjustment;
            });
          }
        });
      }
      
      return plan;
    } catch (error) {
      console.error('Error updating plan:', error);
      return plan;
    }
  }

  /**
   * Export training plan to PDF
   */
  exportToPDF(plan) {
    const doc = new jsPDF();
    
    // Title and metadata
    doc.setFontSize(20);
    doc.text('Training Plan', 105, 20, { align: 'center' });
    
    doc.setFontSize(12);
    const raceDistance = plan.metadata.raceDistance ? `${(plan.metadata.raceDistance / 1000).toFixed(1)}K` : 'N/A';
    const goalText = plan.metadata.goalType === 'time' 
      ? `Time Goal: ${Math.floor(plan.metadata.goalTime / 60)}:${String(plan.metadata.goalTime % 60).padStart(2, '0')}`
      : 'Completion';
    
    doc.text(`Race Distance: ${raceDistance}`, 20, 35);
    doc.text(`Goal: ${goalText}`, 20, 42);
    doc.text(`Duration: ${plan.metadata.totalWeeks} weeks`, 20, 49);
    doc.text(`Created: ${new Date(plan.metadata.createdAt).toLocaleDateString()}`, 20, 56);
    
    // Create detailed week-by-week table data
    const tableData = [];
    
    plan.weeks.forEach(week => {
      const weekRow = [
        `Week ${week.weekNumber}`,
        new Date(week.startDate).toLocaleDateString(),
        week.phase.charAt(0).toUpperCase() + week.phase.slice(1),
        `${week.totalKm.toFixed(1)}km`
      ];
      tableData.push(weekRow);
      
      // Add each run as a sub-row
      week.runs.forEach(run => {
        if (run.distance > 0) {
          let workoutDetails = `${run.day}: ${run.type} - ${run.distance.toFixed(1)}km\n`;
          workoutDetails += `${run.description}\n`;
          
          if (run.segments && run.segments.length > 0) {
            run.segments.forEach(segment => {
              workoutDetails += `• ${segment.type}: ${segment.distance.toFixed(1)}km @ ${segment.pace}/km\n`;
            });
          }
          
          // Calculate and add estimated time
          const totalTime = this.calculateRunTime(run);
          workoutDetails += `Estimated Time: ${this.formatDuration(totalTime)}`;
          
          tableData.push(['', '', '', workoutDetails]);
        } else if (run.type === 'Rest Day') {
          tableData.push(['', '', '', `${run.day}: Rest Day`]);
        }
      });
      
      // Add spacing row
      tableData.push(['', '', '', '']);
    });
    
    // Add table to PDF
    autoTable(doc, {
      head: [['Week', 'Start Date', 'Phase', 'Details']],
      body: tableData,
      startY: 65,
      styles: {
        fontSize: 8,
        cellPadding: 2
      },
      columnStyles: {
        0: { cellWidth: 20 },
        1: { cellWidth: 30 },
        2: { cellWidth: 25 },
        3: { cellWidth: 'auto' }
      },
      didDrawPage: function (data) {
        // Add page numbers
        const pageCount = doc.internal.getNumberOfPages();
        doc.setFontSize(10);
        for (let i = 1; i <= pageCount; i++) {
          doc.setPage(i);
          doc.text(`Page ${i} of ${pageCount}`, doc.internal.pageSize.width / 2, 
            doc.internal.pageSize.height - 10, { align: 'center' });
        }
      }
    });
    
    // Add summary page if needed
    const lastPageY = doc.lastAutoTable?.finalY || 250;
    if (lastPageY > 250) {
      doc.addPage();
    }
    
    // Add training summary
    const summaryY = lastPageY > 250 ? 20 : lastPageY + 15;
    doc.setFontSize(14);
    doc.text('Training Summary', 20, summaryY);
    
    doc.setFontSize(10);
    const totalVolume = plan.weeks.reduce((sum, week) => sum + week.totalKm, 0);
    doc.text(`Total Volume: ${totalVolume.toFixed(1)}km`, 20, summaryY + 10);
    
    // Phase breakdown
    const phases = {};
    plan.weeks.forEach(week => {
      phases[week.phase] = (phases[week.phase] || 0) + 1;
    });
    
    let phaseY = summaryY + 20;
    doc.text('Phase Breakdown:', 20, phaseY);
    Object.entries(phases).forEach(([phase, weeks], index) => {
      doc.text(`${phase.charAt(0).toUpperCase() + phase.slice(1)}: ${weeks} weeks`, 30, phaseY + 7 * (index + 1));
    });
    
    return doc;
  }
}

const trainingPlanService = new TrainingPlanService();
export default trainingPlanService;