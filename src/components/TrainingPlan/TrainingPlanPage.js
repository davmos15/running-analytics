import React, { useState, useEffect } from 'react';
import { Calendar, Target, Download, Play, ChevronRight, Clock, Trash2, FileText, TrendingUp, Edit3, AlertTriangle, Sparkles, RotateCcw, Undo2, Info } from 'lucide-react';
import trainingPlanService from '../../services/trainingPlanService';
import predictionService from '../../services/predictionService';
import aiPlanService from '../../services/aiPlanService';
import authService from '../../services/authService';
import LoadingSpinner from '../common/LoadingSpinner';
import {
  WEEKDAYS,
  configFromPlan,
  resolveFocus,
  dateForDay,
  isToday,
  applyWorkoutToPlan,
  restoreWorkoutInPlan
} from '../../utils/planUtils';

const TrainingPlanPage = () => {
  const [showPlanForm, setShowPlanForm] = useState(false);
  const [currentPlan, setCurrentPlan] = useState(null);
  const [isGenerating, setIsGenerating] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState(null);
  const [goalSuggestion, setGoalSuggestion] = useState(null);
  const [suggestionConfidence, setSuggestionConfidence] = useState(0);
  // Per-day AI generation state, keyed by `${weekNumber}-${dayName}` so a
  // spinner or an error only ever affects the day it belongs to.
  const [generatingDay, setGeneratingDay] = useState(null);
  const [dayErrors, setDayErrors] = useState({});
  const [undoableDays, setUndoableDays] = useState({});
  const [isSignedIn, setIsSignedIn] = useState(false);
  // Explains a silent-looking outcome: the AI was asked but the standard
  // generator produced the plan you are looking at.
  const [planNotice, setPlanNotice] = useState(null);
  
  // Form state
  const [planConfig, setPlanConfig] = useState({
    raceDate: '',
    raceDistance: '5000', // meters
    customDistance: '', // for custom distance input
    goalType: 'completion', // 'completion' or 'time'
    goalTimeHours: '',
    goalTimeMinutes: '',
    runsPerWeek: 4,
    availableDays: ['Tuesday', 'Thursday', 'Saturday', 'Sunday'],
    longRunDay: 'Sunday'
  });

  const raceDistances = [
    { label: '5K', value: 5000 },
    { label: '10K', value: 10000 },
    { label: 'Half Marathon', value: 21100 },
    { label: 'Marathon', value: 42200 },
    { label: 'Custom', value: 'custom' }
  ];

  const weekDays = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

  // Load saved plan on mount
  useEffect(() => {
    const loadSavedPlan = async () => {
      try {
        setIsLoading(true);
        const savedPlan = await trainingPlanService.loadTrainingPlan();
        if (savedPlan) {
          // Update plan based on current progress
          const raceDate = savedPlan.metadata.raceDate || planConfig.raceDate;
          if (raceDate) {
            const updatedPlan = await trainingPlanService.updatePlanBasedOnProgress(savedPlan, raceDate);
            setCurrentPlan(updatedPlan);
          } else {
            setCurrentPlan(savedPlan);
          }
        }
      } catch (err) {
        console.error('Error loading saved plan:', err);
      } finally {
        setIsLoading(false);
      }
    };
    loadSavedPlan();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => authService.onAuthChange((user) => setIsSignedIn(Boolean(user))), []);

  // Load goal suggestions when race distance changes
  useEffect(() => {
    const loadGoalSuggestion = async () => {
      if (!planConfig.raceDistance || planConfig.raceDistance === 'custom') return;
      
      try {
        const raceDistanceKm = planConfig.raceDistance / 1000;
        const distanceKey = raceDistanceKm === 5 ? '5K' :
                          raceDistanceKm === 10 ? '10K' :
                          raceDistanceKm === 21.1 ? '21.1K' :
                          raceDistanceKm === 42.2 ? '42.2K' : null;
        
        if (distanceKey) {
          const prediction = await predictionService.generatePredictionsForRaceDate(
            planConfig.raceDate || new Date(Date.now() + 90 * 24 * 60 * 60 * 1000).toISOString().split('T')[0], 
            []
          );
          
          if (prediction.predictions[distanceKey]) {
            const goalTime = prediction.predictions[distanceKey].prediction;
            const confidence = prediction.predictions[distanceKey].confidence;
            setGoalSuggestion(goalTime);
            setSuggestionConfidence(confidence);
          }
        }
      } catch (err) {
        console.log('Could not load goal suggestion:', err.message);
        setGoalSuggestion(null);
        setSuggestionConfidence(0);
      }
    };
    
    loadGoalSuggestion();
  }, [planConfig.raceDistance, planConfig.raceDate]);

  const useGoalSuggestion = () => {
    if (!goalSuggestion) return;
    const hours = Math.floor(goalSuggestion / 3600);
    const minutes = Math.floor((goalSuggestion % 3600) / 60);
    setPlanConfig({
      ...planConfig,
      goalType: 'time',
      goalTimeHours: hours.toString(),
      goalTimeMinutes: minutes.toString()
    });
  };

  const formatSuggestionTime = (seconds) => {
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    const secs = Math.floor(seconds % 60);
    
    if (hours > 0) {
      return `${hours}:${minutes.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
    }
    return `${minutes}:${secs.toString().padStart(2, '0')}`;
  };

  const getConfidenceColor = (confidence) => {
    if (confidence >= 0.8) return 'text-green-400';
    if (confidence >= 0.6) return 'text-yellow-400';
    return 'text-red-400';
  };

  const handleDayToggle = (day) => {
    const days = [...planConfig.availableDays];
    const index = days.indexOf(day);
    
    if (index > -1) {
      days.splice(index, 1);
    } else {
      days.push(day);
    }
    
    setPlanConfig({ ...planConfig, availableDays: days });
  };

  /**
   * Build the plan with the AI coach, falling back to the rule-based generator.
   *
   * The fallback is unconditional: whatever goes wrong, the athlete still ends
   * up with a usable plan. What changes is whether they are told why. Having no
   * AI configured, or not being signed in, are supported ways to run the app
   * and pass silently; a rate limit or a provider outage is worth explaining.
   */
  const generatePlanWithFallback = async (configWithTime, weeksUntilRace) => {
    if (!aiPlanService.isSignedIn()) {
      return trainingPlanService.generateTrainingPlan(configWithTime);
    }

    try {
      const response = await aiPlanService.generateTrainingPlan({
        config: { ...configWithTime, weeksUntilRace }
      });
      return await trainingPlanService.buildPlanFromLlm(configWithTime, response);
    } catch (err) {
      if (err.reason !== 'not-configured') {
        setPlanNotice(`${err.message} This plan was built with the standard generator instead.`);
      }
      return trainingPlanService.generateTrainingPlan(configWithTime);
    }
  };

  const handleGeneratePlan = async () => {
    setIsGenerating(true);
    setError(null);
    setPlanNotice(null);
    
    try {
      // Validate inputs
      if (!planConfig.raceDate) {
        throw new Error('Please select a race date');
      }
      
      if (planConfig.goalType === 'time' && (!planConfig.goalTimeHours && !planConfig.goalTimeMinutes)) {
        throw new Error('Please enter a goal time');
      }
      
      if (planConfig.availableDays.length < planConfig.runsPerWeek) {
        throw new Error('Not enough available days for the selected runs per week');
      }
      
      if (!planConfig.availableDays.includes(planConfig.longRunDay)) {
        throw new Error('Long run day must be one of your available days');
      }

      // Convert time format and generate the plan
      const configWithTime = { ...planConfig };
      
      // Handle custom distance
      if (planConfig.raceDistance === 'custom') {
        if (!planConfig.customDistance || planConfig.customDistance <= 0) {
          throw new Error('Please enter a valid custom distance');
        }
        configWithTime.raceDistance = parseFloat(planConfig.customDistance) * 1000;
      }
      
      if (planConfig.goalType === 'time') {
        configWithTime.goalTime = (parseInt(planConfig.goalTimeHours || 0) * 60) + parseInt(planConfig.goalTimeMinutes || 0);
      }
      // Don't add goalTime property if it's not a time goal

      // Check the plan length before spending a call: the AI is bound by the
      // same 4-24 week limits and there is no point burning quota to be told so.
      const weeksUntilRace = trainingPlanService.calculateWeeksUntilRace(configWithTime.raceDate);
      if (weeksUntilRace < 4) {
        throw new Error('Need at least 4 weeks to create a training plan');
      }
      if (weeksUntilRace > 24) {
        throw new Error('Plan is limited to 24 weeks maximum');
      }

      const plan = await generatePlanWithFallback(configWithTime, weeksUntilRace);

      // Save plan to Firebase
      await trainingPlanService.saveTrainingPlan(plan);

      setCurrentPlan(plan);
      setShowPlanForm(false);
    } catch (err) {
      setError(err.message);
    } finally {
      setIsGenerating(false);
    }
  };

  const dayKey = (weekNumber, dayName) => `${weekNumber}-${dayName}`;

  /**
   * Generate or regenerate one day.
   *
   * The previous workout is kept in component state so an unwanted result can
   * be reverted without another round trip.
   */
  const handleGenerateDay = async (week, dayName) => {
    const key = dayKey(week.weekNumber, dayName);
    const focus = resolveFocus(week, dayName);

    if (!focus) {
      setDayErrors((errors) => ({ ...errors, [key]: 'Could not work out the date for that day.' }));
      return;
    }

    setGeneratingDay(key);
    setDayErrors((errors) => ({ ...errors, [key]: null }));

    try {
      const { workout } = await aiPlanService.generateWorkout({
        config: configFromPlan(currentPlan),
        focus
      });

      const previousRun = (week.runs || []).find((run) => run.day === dayName) || null;
      const updatedPlan = applyWorkoutToPlan(currentPlan, week.weekNumber, workout);

      setUndoableDays((undoable) => ({ ...undoable, [key]: { previousRun, weekNumber: week.weekNumber, dayName } }));
      setCurrentPlan(updatedPlan);
      await trainingPlanService.saveTrainingPlan(updatedPlan);
    } catch (err) {
      setDayErrors((errors) => ({
        ...errors,
        [key]:
          err.reason === 'not-configured'
            ? 'AI generation is not configured for this app.'
            : err.message || 'Generation failed.'
      }));
    } finally {
      setGeneratingDay(null);
    }
  };

  const handleUndoDay = async (key) => {
    const undo = undoableDays[key];
    if (!undo) return;

    const revertedPlan = restoreWorkoutInPlan(currentPlan, undo.weekNumber, undo.dayName, undo.previousRun);
    setCurrentPlan(revertedPlan);
    setUndoableDays((undoable) => {
      const next = { ...undoable };
      delete next[key];
      return next;
    });

    try {
      await trainingPlanService.saveTrainingPlan(revertedPlan);
    } catch (err) {
      setDayErrors((errors) => ({ ...errors, [key]: 'Reverted here, but saving that change failed.' }));
    }
  };

  const handleDeletePlan = async () => {
    if (window.confirm('Are you sure you want to delete your training plan?')) {
      try {
        await trainingPlanService.deleteTrainingPlan();
        setCurrentPlan(null);
      } catch (err) {
        console.error('Error deleting plan:', err);
        setError('Failed to delete plan');
      }
    }
  };

  // Open the config form pre-filled with the current plan's settings so it can
  // be tweaked and regenerated.
  const handleEditPlan = () => {
    if (!currentPlan) return;
    const m = currentPlan.metadata || {};
    const standard = [5000, 10000, 21100, 42200];
    const goalMins = m.goalTime || 0;
    setPlanConfig({
      ...planConfig,
      raceDate: m.raceDate || planConfig.raceDate,
      raceDistance: standard.includes(m.raceDistance) ? String(m.raceDistance) : 'custom',
      customDistance: standard.includes(m.raceDistance) ? '' : String((m.raceDistance || 0) / 1000),
      goalType: m.goalType || 'completion',
      goalTimeHours: m.goalType === 'time' ? String(Math.floor(goalMins / 60)) : '',
      goalTimeMinutes: m.goalType === 'time' ? String(goalMins % 60) : '',
      runsPerWeek: m.runsPerWeek || planConfig.runsPerWeek,
      availableDays: m.availableDays || planConfig.availableDays,
      longRunDay: m.longRunDay || planConfig.longRunDay
    });
    setShowPlanForm(true);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const handleExportPDF = () => {
    if (!currentPlan) return;
    
    const doc = trainingPlanService.exportToPDF(currentPlan);
    doc.save(`training-plan-${new Date().toISOString().split('T')[0]}.pdf`);
  };

  const handleExportCSV = () => {
    if (!currentPlan) return;
    
    const csv = trainingPlanService.exportToCSV(currentPlan);
    const blob = new Blob([csv], { type: 'text/csv' });
    const url = window.URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `training-plan-${new Date().toISOString().split('T')[0]}.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    window.URL.revokeObjectURL(url);
  };

  const formatDate = (date) => {
    if (!date) return 'N/A';
    const dateObj = new Date(date);
    if (isNaN(dateObj.getTime())) return 'Invalid Date';
    return dateObj.toLocaleDateString('en-US', { 
      month: 'short', 
      day: 'numeric',
      year: 'numeric'
    });
  };

  const getPhaseColor = (phase) => {
    switch (phase) {
      case 'base': return 'bg-blue-500/20 text-blue-400';
      case 'build': return 'bg-orange-500/20 text-orange-400';
      case 'peak': return 'bg-red-500/20 text-red-400';
      case 'taper': return 'bg-green-500/20 text-green-400';
      default: return 'bg-gray-500/20 text-gray-400';
    }
  };

  const paceToSeconds = (paceString) => {
    const parts = paceString.split(':');
    if (parts.length === 2) {
      return parseInt(parts[0]) * 60 + parseInt(parts[1]);
    }
    return 0;
  };

  const calculateRunTime = (run) => {
    if (!run.segments || run.segments.length === 0) {
      // Fallback: use distance and average easy pace
      return formatDuration(run.distance * 350); // 5:50/km default
    }
    
    const totalSeconds = run.segments.reduce((sum, segment) => {
      const paceSeconds = paceToSeconds(segment.pace);
      return sum + (segment.distance * paceSeconds);
    }, 0);
    
    return formatDuration(totalSeconds);
  };

  const formatDuration = (totalSeconds) => {
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = Math.floor(totalSeconds % 60);
    
    let result = '';
    if (hours > 0) result += `${hours}h `;
    if (minutes > 0) result += `${minutes}m `;
    if (seconds > 0 || (hours === 0 && minutes === 0)) result += `${seconds}s`;
    
    return result.trim();
  };

  // Derived from the stored plan so that plans created before availableDays
  // were persisted still know which days are trainable.
  const aiConfig = currentPlan ? configFromPlan(currentPlan) : { availableDays: [] };

  if (isLoading) {
    return (
      <div className="mt-6 space-y-6 mx-4">
        <div className="athletic-card-gradient p-6">
          <div className="flex items-center justify-center py-12">
            <LoadingSpinner />
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="mt-6 space-y-6 mx-4">
      {!showPlanForm && !currentPlan && (
        <div className="athletic-card-gradient p-8 text-center">
          <Calendar className="w-16 h-16 text-orange-400 mx-auto mb-4" />
          <h2 className="text-3xl font-bold text-white mb-4" style={{ fontFamily: 'Rajdhani, sans-serif' }}>
            Training Plan Creator
          </h2>
          <p className="text-slate-300 mb-6 max-w-2xl mx-auto">
            Create a personalized training plan based on your race goals and current fitness level. 
            Our AI analyzes your training history to build the perfect plan for you.
          </p>
          <button
            onClick={() => setShowPlanForm(true)}
            className="px-6 py-3 athletic-button-primary text-white rounded-lg text-lg font-medium flex items-center space-x-2 mx-auto"
          >
            <Play className="w-5 h-5" />
            <span>Create New Plan</span>
          </button>
        </div>
      )}

      {showPlanForm && (
        <div className="athletic-card-gradient p-6">
          <h3 className="text-2xl font-bold text-white mb-6" style={{ fontFamily: 'Rajdhani, sans-serif' }}>
            Configure Your Training Plan
          </h3>

          {error && (
            <div className="mb-4 p-3 bg-red-500/20 text-red-300 rounded-lg border border-red-500/30">
              {error}
            </div>
          )}

          <div className="space-y-6">
            {/* Race Details */}
            <div>
              <h4 className="text-lg font-medium text-white mb-4 flex items-center">
                <Target className="w-5 h-5 mr-2 text-orange-400" />
                Race Details
              </h4>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div>
                  <label className="block text-sm font-medium text-slate-300 mb-2">
                    Race Date
                  </label>
                  <input
                    type="date"
                    value={planConfig.raceDate}
                    onChange={(e) => setPlanConfig({ ...planConfig, raceDate: e.target.value })}
                    min={new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString().split('T')[0]}
                    className="w-full px-4 py-2 bg-slate-700 border border-slate-600 rounded-lg focus:ring-2 focus:ring-orange-500 focus:border-orange-500 text-white"
                  />
                </div>

                <div>
                  <label className="block text-sm font-medium text-slate-300 mb-2">
                    Race Distance
                  </label>
                  <select
                    value={planConfig.raceDistance}
                    onChange={(e) => setPlanConfig({ ...planConfig, raceDistance: e.target.value })}
                    className="w-full px-4 py-2 bg-slate-700 border border-slate-600 rounded-lg focus:ring-2 focus:ring-orange-500 focus:border-orange-500 text-white"
                  >
                    {raceDistances.map(distance => (
                      <option key={distance.value} value={distance.value}>
                        {distance.label}
                      </option>
                    ))}
                  </select>
                  {planConfig.raceDistance === 'custom' && (
                    <input
                      type="number"
                      value={planConfig.customDistance}
                      placeholder="Distance in kilometers"
                      className="mt-2 w-full px-4 py-2 bg-slate-700 border border-slate-600 rounded-lg focus:ring-2 focus:ring-orange-500 focus:border-orange-500 text-white"
                      onChange={(e) => setPlanConfig({ 
                        ...planConfig, 
                        customDistance: e.target.value 
                      })}
                    />
                  )}
                </div>
              </div>
            </div>

            {/* Goal Type */}
            <div>
              <h4 className="text-lg font-medium text-white mb-4 flex items-center">
                <Clock className="w-5 h-5 mr-2 text-orange-400" />
                Goal Type
              </h4>
              <div className="space-y-3">
                <label className="flex items-center space-x-3">
                  <input
                    type="radio"
                    value="completion"
                    checked={planConfig.goalType === 'completion'}
                    onChange={(e) => setPlanConfig({ ...planConfig, goalType: e.target.value })}
                    className="text-orange-500 focus:ring-orange-500"
                  />
                  <span className="text-white">Completion - Focus on finishing the race</span>
                </label>
                <label className="flex items-center space-x-3">
                  <input
                    type="radio"
                    value="time"
                    checked={planConfig.goalType === 'time'}
                    onChange={(e) => setPlanConfig({ ...planConfig, goalType: e.target.value })}
                    className="text-orange-500 focus:ring-orange-500"
                  />
                  <span className="text-white">Time Goal - Train for a specific finish time</span>
                </label>
                
                {planConfig.goalType === 'time' && (
                  <div className="ml-6 mt-2">
                    <label className="block text-sm font-medium text-slate-300 mb-2">
                      Goal Time
                    </label>
                    <div className="flex items-center space-x-2">
                      <input
                        type="number"
                        min="0"
                        max="23"
                        value={planConfig.goalTimeHours}
                        onChange={(e) => setPlanConfig({ ...planConfig, goalTimeHours: e.target.value })}
                        placeholder="0"
                        className="w-20 px-3 py-2 bg-slate-700 border border-slate-600 rounded-lg focus:ring-2 focus:ring-orange-500 focus:border-orange-500 text-white text-center"
                      />
                      <span className="text-slate-300">hours</span>
                      <input
                        type="number"
                        min="0"
                        max="59"
                        value={planConfig.goalTimeMinutes}
                        onChange={(e) => setPlanConfig({ ...planConfig, goalTimeMinutes: e.target.value })}
                        placeholder="25"
                        className="w-20 px-3 py-2 bg-slate-700 border border-slate-600 rounded-lg focus:ring-2 focus:ring-orange-500 focus:border-orange-500 text-white text-center"
                      />
                      <span className="text-slate-300">minutes</span>
                    </div>
                    <p className="text-xs text-slate-400 mt-1">
                      e.g., 0 hours 25 minutes for a 25-minute 5K
                    </p>
                    {goalSuggestion && (
                      <div className="mt-3 p-3 bg-blue-500/10 border border-blue-500/30 rounded-lg">
                        <div className="flex items-center justify-between">
                          <div className="flex items-center space-x-2">
                            <TrendingUp className="w-4 h-4 text-blue-400" />
                            <span className="text-sm font-medium text-blue-400">AI Suggestion:</span>
                            <span className="text-white font-medium">{formatSuggestionTime(goalSuggestion)}</span>
                            <span className={`text-xs px-2 py-1 rounded ${getConfidenceColor(suggestionConfidence)} bg-slate-700`}>
                              {Math.round(suggestionConfidence * 100)}% confidence
                            </span>
                          </div>
                          <button
                            onClick={useGoalSuggestion}
                            className="px-3 py-1 text-xs bg-blue-500 hover:bg-blue-600 text-white rounded transition-colors"
                          >
                            Use This Goal
                          </button>
                        </div>
                        <p className="text-xs text-slate-400 mt-1">
                          Based on your recent training and race performance
                        </p>
                      </div>
                    )}
                  </div>
                )}
                {goalSuggestion && planConfig.goalType === 'completion' && (
                  <div className="mt-4 p-3 bg-blue-500/10 border border-blue-500/30 rounded-lg">
                    <div className="flex items-center justify-between">
                      <div className="flex items-center space-x-2">
                        <TrendingUp className="w-4 h-4 text-blue-400" />
                        <span className="text-sm font-medium text-blue-400">Suggested Goal Time:</span>
                        <span className="text-white font-medium">{formatSuggestionTime(goalSuggestion)}</span>
                        <span className={`text-xs px-2 py-1 rounded ${getConfidenceColor(suggestionConfidence)} bg-slate-700`}>
                          {Math.round(suggestionConfidence * 100)}% confidence
                        </span>
                      </div>
                      <button
                        onClick={() => {
                          const hours = Math.floor(goalSuggestion / 3600);
                          const minutes = Math.floor((goalSuggestion % 3600) / 60);
                          setPlanConfig({
                            ...planConfig,
                            goalType: 'time',
                            goalTimeHours: hours.toString(),
                            goalTimeMinutes: minutes.toString()
                          });
                        }}
                        className="px-3 py-1 text-xs bg-blue-500 hover:bg-blue-600 text-white rounded transition-colors"
                      >
                        Set as Goal
                      </button>
                    </div>
                    <p className="text-xs text-slate-400 mt-1">
                      Based on your recent training and race performance
                    </p>
                  </div>
                )}
              </div>
            </div>

            {/* Training Schedule */}
            <div>
              <h4 className="text-lg font-medium text-white mb-4 flex items-center">
                <Calendar className="w-5 h-5 mr-2 text-orange-400" />
                Training Schedule
              </h4>
              
              <div className="mb-4">
                <label className="block text-sm font-medium text-slate-300 mb-2">
                  Runs Per Week
                </label>
                <select
                  value={planConfig.runsPerWeek}
                  onChange={(e) => setPlanConfig({ ...planConfig, runsPerWeek: parseInt(e.target.value) })}
                  className="w-full md:w-1/3 px-4 py-2 bg-slate-700 border border-slate-600 rounded-lg focus:ring-2 focus:ring-orange-500 focus:border-orange-500 text-white"
                >
                  {[3, 4, 5, 6].map(num => (
                    <option key={num} value={num}>{num} runs</option>
                  ))}
                </select>
              </div>

              <div className="mb-4">
                <label className="block text-sm font-medium text-slate-300 mb-2">
                  Available Training Days
                </label>
                <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                  {weekDays.map(day => (
                    <label key={day} className="flex items-center space-x-2">
                      <input
                        type="checkbox"
                        checked={planConfig.availableDays.includes(day)}
                        onChange={() => handleDayToggle(day)}
                        className="text-orange-500 focus:ring-orange-500 rounded"
                      />
                      <span className="text-white text-sm">{day}</span>
                    </label>
                  ))}
                </div>
              </div>

              <div>
                <label className="block text-sm font-medium text-slate-300 mb-2">
                  Long Run Day
                </label>
                <select
                  value={planConfig.longRunDay}
                  onChange={(e) => setPlanConfig({ ...planConfig, longRunDay: e.target.value })}
                  className="w-full md:w-1/3 px-4 py-2 bg-slate-700 border border-slate-600 rounded-lg focus:ring-2 focus:ring-orange-500 focus:border-orange-500 text-white"
                >
                  {weekDays.map(day => (
                    <option key={day} value={day}>{day}</option>
                  ))}
                </select>
              </div>
            </div>

            {/* Action Buttons */}
            <div className="flex justify-end space-x-3 pt-4 border-t border-slate-600">
              <button
                onClick={() => setShowPlanForm(false)}
                className="px-4 py-2 athletic-button-secondary text-slate-300 rounded-lg"
              >
                Cancel
              </button>
              <button
                onClick={handleGeneratePlan}
                disabled={isGenerating}
                className="px-4 py-2 athletic-button-primary text-white rounded-lg flex items-center space-x-2"
              >
                {isGenerating ? (
                  <>
                    <LoadingSpinner size="small" />
                    <span>Generating...</span>
                  </>
                ) : (
                  <>
                    <Play className="w-4 h-4" />
                    <span>Generate Plan</span>
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {currentPlan && (
        <>
          {/* Plan Overview */}
          <div className="athletic-card-gradient p-6">
            <div className="flex justify-between items-start mb-6">
              <div>
                <h2 className="text-2xl font-bold text-white mb-2" style={{ fontFamily: 'Rajdhani, sans-serif' }}>
                  Your Training Plan
                </h2>
                <p className="text-slate-300">
                  {currentPlan.metadata.totalWeeks} weeks • {currentPlan.metadata.runsPerWeek} runs/week •
                  {currentPlan.metadata.goalType === 'time' ?
                    ` Goal: ${Math.floor(currentPlan.metadata.goalTime / 60)}:${String(currentPlan.metadata.goalTime % 60).padStart(2, '0')}` :
                    ' Goal: Complete the race'}
                </p>
                {currentPlan.metadata.source === 'llm' ? (
                  <span
                    className="inline-flex items-center gap-1 mt-2 text-xs px-2 py-1 rounded bg-purple-500/20 text-purple-300"
                    title={currentPlan.metadata.model ? `Model: ${currentPlan.metadata.model}` : undefined}
                  >
                    <Sparkles className="w-3 h-3" />
                    Built by {currentPlan.metadata.provider === 'claude' ? 'Claude' : 'Gemini'}
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1 mt-2 text-xs px-2 py-1 rounded bg-slate-600/40 text-slate-300">
                    Standard plan
                  </span>
                )}
              </div>
              <div className="flex flex-wrap gap-2">
                <button
                  onClick={handleExportCSV}
                  className="px-4 py-2 athletic-button-secondary text-slate-300 rounded-lg flex items-center space-x-2"
                >
                  <Download className="w-4 h-4" />
                  <span>Export CSV</span>
                </button>
                <button
                  onClick={handleExportPDF}
                  className="px-4 py-2 athletic-button-secondary text-slate-300 rounded-lg flex items-center space-x-2"
                >
                  <FileText className="w-4 h-4" />
                  <span>Export PDF</span>
                </button>
                <button
                  onClick={handleDeletePlan}
                  className="px-4 py-2 athletic-button-secondary text-red-400 hover:text-red-300 rounded-lg flex items-center space-x-2"
                >
                  <Trash2 className="w-4 h-4" />
                  <span>Delete</span>
                </button>
                <button
                  onClick={handleEditPlan}
                  className="px-4 py-2 athletic-button-secondary text-slate-300 rounded-lg flex items-center space-x-2"
                >
                  <Edit3 className="w-4 h-4" />
                  <span>Edit Plan</span>
                </button>
                <button
                  onClick={() => {
                    setCurrentPlan(null);
                    setShowPlanForm(true);
                  }}
                  className="px-4 py-2 athletic-button-primary text-white rounded-lg"
                >
                  New Plan
                </button>
              </div>
            </div>

            {/* Feasibility warning */}
            {currentPlan.metadata.feasibility && currentPlan.metadata.feasibility.level !== 'ok' && (
              <div className={`mb-6 p-4 rounded-lg border ${currentPlan.metadata.feasibility.level === 'high' ? 'bg-red-500/10 border-red-500/30 text-red-300' : 'bg-amber-500/10 border-amber-500/30 text-amber-300'}`}>
                <div className="flex items-start gap-2">
                  <AlertTriangle className="w-5 h-5 mt-0.5 flex-shrink-0" />
                  <p className="text-sm">{currentPlan.metadata.feasibility.message}</p>
                </div>
              </div>
            )}

            {/* AI fallback notice */}
            {planNotice && (
              <div className="mb-6 p-3 rounded-lg bg-amber-500/10 border border-amber-500/30">
                <div className="flex items-start justify-between gap-2">
                  <div className="flex items-start gap-2">
                    <AlertTriangle className="w-4 h-4 mt-0.5 flex-shrink-0 text-amber-400" />
                    <p className="text-sm text-amber-300">{planNotice}</p>
                  </div>
                  <button
                    onClick={() => setPlanNotice(null)}
                    className="text-amber-400 hover:text-amber-300 text-sm flex-shrink-0"
                    aria-label="Dismiss"
                  >
                    ✕
                  </button>
                </div>
              </div>
            )}

            {/* Disclaimer */}
            <div className="mb-6 p-3 rounded-lg bg-slate-700/30 border border-slate-600/50">
              <div className="flex items-start gap-2">
                <Info className="w-4 h-4 mt-0.5 flex-shrink-0 text-slate-400" />
                <p className="text-xs text-slate-400">
                  Generated plans are not personalised medical or coaching advice. They are produced
                  automatically from your training data and can get things wrong. Adjust for how you
                  actually feel, and see a professional for injuries or medical concerns.
                </p>
              </div>
            </div>

            {/* Phase Overview */}
            <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mb-6">
              {['base', 'build', 'peak', 'taper'].map(phase => {
                const phaseWeeks = currentPlan.weeks.filter(w => w.phase === phase);
                if (phaseWeeks.length === 0) return null;
                
                return (
                  <div key={phase} className={`p-3 rounded-lg ${getPhaseColor(phase)}`}>
                    <div className="text-xs font-medium uppercase">{phase} Phase</div>
                    <div className="text-lg font-bold">{phaseWeeks.length} weeks</div>
                  </div>
                );
              })}
            </div>
          </div>

          {/* Weekly Plan Table */}
          <div className="athletic-card-gradient p-6">
            <h3 className="text-xl font-bold text-white mb-4">Weekly Breakdown</h3>
            <div className="overflow-x-auto">
              <table className="w-full">
                <thead>
                  <tr className="border-b border-slate-600">
                    <th className="text-left py-3 px-2 text-slate-300 font-medium">Week</th>
                    <th className="text-left py-3 px-2 text-slate-300 font-medium">Start Date</th>
                    <th className="text-left py-3 px-2 text-slate-300 font-medium">Phase</th>
                    <th className="text-left py-3 px-2 text-slate-300 font-medium">Total Km</th>
                    <th className="text-left py-3 px-2 text-slate-300 font-medium">Key Workouts</th>
                  </tr>
                </thead>
                <tbody>
                  {currentPlan.weeks.map((week, index) => (
                    <React.Fragment key={week.weekNumber}>
                      <tr 
                        className="border-b border-slate-700 cursor-pointer hover:bg-slate-800/50 transition-colors"
                        onClick={() => {
                          const details = document.getElementById(`week-${week.weekNumber}-details`);
                          details.classList.toggle('hidden');
                        }}
                      >
                        <td className="py-3 px-2 text-white font-medium">
                          <div className="flex items-center space-x-2">
                            <ChevronRight className="w-4 h-4 text-slate-400" />
                            <span>Week {week.weekNumber}</span>
                          </div>
                        </td>
                        <td className="py-3 px-2 text-slate-300">
                          {formatDate(week.startDate)}
                        </td>
                        <td className="py-3 px-2">
                          <span className={`px-2 py-1 rounded text-xs font-medium ${getPhaseColor(week.phase)}`}>
                            {week.phase}
                          </span>
                        </td>
                        <td className="py-3 px-2 text-white font-medium">
                          {week.totalKm.toFixed(1)} km
                        </td>
                        <td className="py-3 px-2 text-slate-300 text-sm">
                          {(() => {
                            const keyWorkouts = week.runs.filter(r => r.type !== 'Easy Run' && r.type !== 'Rest Day').map(r => r.type);
                            return keyWorkouts.length > 0 ? keyWorkouts.join(', ') : 'Easy week';
                          })()}
                        </td>
                      </tr>
                      
                      {/* Expandable Week Details */}
                      <tr id={`week-${week.weekNumber}-details`} className="hidden">
                        <td colSpan="5" className="p-3 sm:p-4 bg-slate-800/30">
                          <div className="space-y-3">
                            {WEEKDAYS.map((dayName) => {
                              const run = (week.runs || []).find((r) => r.day === dayName);
                              const key = dayKey(week.weekNumber, dayName);
                              const date = dateForDay(week, dayName);
                              const isAvailableDay = aiConfig.availableDays.includes(dayName);
                              const isGenerating = generatingDay === key;
                              const canGenerate = Boolean(run) || isAvailableDay;

                              return (
                                <div
                                  key={dayName}
                                  className={`rounded-lg p-3 ${isToday(date) ? 'bg-orange-500/10 ring-1 ring-orange-500/30' : 'bg-slate-900/30'}`}
                                >
                                  <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-2">
                                    <div className="flex-1 min-w-0">
                                      <div className="flex flex-wrap items-center gap-2">
                                        <span className="text-sm font-medium text-slate-300">{dayName}</span>
                                        {date && (
                                          <span className="text-xs text-slate-500">
                                            {date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}
                                          </span>
                                        )}
                                        {isToday(date) && (
                                          <span className="text-xs px-1.5 py-0.5 rounded bg-orange-500/20 text-orange-300">
                                            Today
                                          </span>
                                        )}
                                        {run?.source === 'llm' && (
                                          <span
                                            className="text-xs px-1.5 py-0.5 rounded bg-purple-500/20 text-purple-300 flex items-center gap-1"
                                            title={`Generated by ${run.provider || 'AI'}${run.model ? ` (${run.model})` : ''}`}
                                          >
                                            <Sparkles className="w-3 h-3" />
                                            AI
                                          </span>
                                        )}
                                      </div>

                                      {!run ? (
                                        <div className="text-slate-500 text-sm mt-1">
                                          {isAvailableDay ? 'No run scheduled' : 'Rest day'}
                                        </div>
                                      ) : run.type === 'Rest Day' ? (
                                        <div className="text-slate-500 text-sm mt-1">Rest Day</div>
                                      ) : (
                                        <>
                                          <div className="text-white font-medium mt-1">
                                            {run.type} - {(run.distance || 0).toFixed(1)}km
                                          </div>
                                          <div className="text-sm text-slate-400 mt-1">{run.description}</div>
                                          {run.segments?.length > 0 && (
                                            <div className="mt-2 space-y-1">
                                              {run.segments.map((segment, segIndex) => (
                                                <div key={segIndex} className="text-xs text-slate-500">
                                                  • {segment.type}: {(segment.distance || 0).toFixed(1)}km @{' '}
                                                  {segment.paceRange
                                                    ? `${segment.paceRange.min}–${segment.paceRange.max}`
                                                    : segment.pace}
                                                  /km
                                                </div>
                                              ))}
                                            </div>
                                          )}
                                          {run.notes && (
                                            <div className="text-xs text-slate-400 mt-2 italic">{run.notes}</div>
                                          )}
                                          <div className="text-xs text-slate-400 mt-2">
                                            Estimated Time: {calculateRunTime(run)}
                                          </div>
                                        </>
                                      )}
                                    </div>

                                    {canGenerate && (
                                      <div className="flex items-center gap-2 flex-shrink-0">
                                        {undoableDays[key] && !isGenerating && (
                                          <button
                                            onClick={() => handleUndoDay(key)}
                                            className="px-2 py-1.5 athletic-button-secondary text-slate-300 rounded-lg text-xs flex items-center gap-1"
                                            title="Undo this generation"
                                          >
                                            <Undo2 className="w-3 h-3" />
                                            <span>Undo</span>
                                          </button>
                                        )}
                                        <button
                                          onClick={() => handleGenerateDay(week, dayName)}
                                          disabled={isGenerating}
                                          className="px-2 py-1.5 athletic-button-secondary text-slate-300 rounded-lg text-xs flex items-center gap-1 disabled:opacity-60"
                                          title={
                                            isSignedIn
                                              ? 'Generate this workout with the AI coach'
                                              : 'Sign in on the Settings page to use AI generation'
                                          }
                                        >
                                          {isGenerating ? (
                                            <>
                                              <LoadingSpinner size="small" />
                                              <span>Generating…</span>
                                            </>
                                          ) : (
                                            <>
                                              {run ? (
                                                <RotateCcw className="w-3 h-3" />
                                              ) : (
                                                <Sparkles className="w-3 h-3" />
                                              )}
                                              <span>{run ? 'Regenerate' : 'Generate'}</span>
                                            </>
                                          )}
                                        </button>
                                      </div>
                                    )}
                                  </div>

                                  {dayErrors[key] && (
                                    <div className="mt-2 text-xs text-red-300 bg-red-500/10 border border-red-500/30 rounded p-2">
                                      {dayErrors[key]}
                                    </div>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        </td>
                      </tr>
                    </React.Fragment>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}
    </div>
  );
};

export default TrainingPlanPage;