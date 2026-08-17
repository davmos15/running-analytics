import React, { useState, useEffect, useCallback } from 'react';
import { Settings as SettingsIcon, Calendar, Database, Plus, X, Globe, ChevronDown, ChevronRight, Columns, Sparkles, LogIn, LogOut, Heart } from 'lucide-react';
import firebaseService from '../../services/firebaseService';
import authService from '../../services/authService';
import trainingMetricsService from '../../services/trainingMetricsService';
import { AVAILABLE_COLUMNS, COLUMN_CATEGORIES } from '../../utils/constants';
import FirebaseQuotaChecker from './FirebaseQuotaChecker';
import CacheManager from './CacheManager';

const AI_PROVIDERS = [
  { value: 'gemini', label: 'Google Gemini', detail: 'Free tier' },
  { value: 'claude', label: 'Claude Haiku', detail: 'Paid, ~$0.02 per plan' }
];

const DEFAULT_AI_SETTINGS = { aiProvider: 'gemini', restingHR: 60, maxHR: 190, gender: 'male' };

const SettingsWorking = () => {
  const [dateFormat, setDateFormat] = useState('DD MMM YYYY');
  const [isReprocessing, setIsReprocessing] = useState(false);
  const [showSuccessMessage, setShowSuccessMessage] = useState(false);
  const [customDistances, setCustomDistances] = useState([]);
  const [newDistance, setNewDistance] = useState('');
  const [unitSystem, setUnitSystem] = useState('metric'); // 'metric' or 'imperial'
  const [isAddingDistance, setIsAddingDistance] = useState(false);
  const [columnSettings, setColumnSettings] = useState({});
  const [expandedCategories, setExpandedCategories] = useState({});
  const [isSearchingOldRuns, setIsSearchingOldRuns] = useState(false);
  const [oldRuns, setOldRuns] = useState([]);
  const [authUser, setAuthUser] = useState(null);
  const [authError, setAuthError] = useState(null);
  const [isSigningIn, setIsSigningIn] = useState(false);
  const [aiSettings, setAiSettings] = useState(DEFAULT_AI_SETTINGS);
  const [aiUsage, setAiUsage] = useState(null);
  const [aiSaveError, setAiSaveError] = useState(null);
  const [homepageSettings, setHomepageSettings] = useState({
    showGraphs: true,
    showTotals: true,
    showPBs: true,
    selectedGraphs: ['avg-speed', 'total-distance'],
    pbDistances: ['5K', '10K', '21.1K', '42.2K'],
    defaultHomeRange: 'all-time',
    goal: { enabled: true, period: 'yearly', metric: 'distance', target: 2000 }
  });

  // Load settings from localStorage
  useEffect(() => {
    const savedDateFormat = localStorage.getItem('dateFormat');
    if (savedDateFormat) {
      setDateFormat(savedDateFormat);
    }
    
    const savedDistances = localStorage.getItem('customDistances');
    if (savedDistances) {
      setCustomDistances(JSON.parse(savedDistances));
    }
    
    const savedUnitSystem = localStorage.getItem('unitSystem');
    if (savedUnitSystem) {
      setUnitSystem(savedUnitSystem);
    }

    // Load column settings
    const savedColumnSettings = localStorage.getItem('columnSettings');
    if (savedColumnSettings) {
      setColumnSettings(JSON.parse(savedColumnSettings));
    } else {
      // Initialize with default enabled state
      const initialSettings = {};
      AVAILABLE_COLUMNS.forEach(col => {
        initialSettings[col.key] = col.enabled;
      });
      setColumnSettings(initialSettings);
    }
    
    // Load homepage settings
    const savedHomepageSettings = localStorage.getItem('homepageSettings');
    if (savedHomepageSettings) {
      setHomepageSettings(JSON.parse(savedHomepageSettings));
    }
  }, []);

  // AI settings live in Firestore because the Cloud Functions read them, but
  // the heart-rate values are also used by the client-side fitness maths, so
  // localStorage seeds the form until Firestore answers.
  useEffect(() => {
    const localHr = trainingMetricsService.getSettings();
    setAiSettings((current) => ({ ...current, ...localHr }));

    firebaseService.getAiSettings().then((stored) => {
      setAiSettings((current) => ({ ...current, ...localHr, ...stored }));
    });
  }, []);

  useEffect(() => authService.onAuthChange(setAuthUser), []);

  useEffect(() => {
    if (!authUser) {
      setAiUsage(null);
      return;
    }
    firebaseService.getAiUsageSummary(authUser.uid).then(setAiUsage);
  }, [authUser]);

  const handleAiSettingChange = useCallback(async (key, value) => {
    const next = { ...aiSettings, [key]: value };
    setAiSettings(next);
    setAiSaveError(null);

    // Keep the client-side fitness maths in step with what the coach will see.
    if (['restingHR', 'maxHR', 'gender'].includes(key)) {
      localStorage.setItem(
        'trainingMetricsSettings',
        JSON.stringify({ restingHR: next.restingHR, maxHR: next.maxHR, gender: next.gender })
      );
      trainingMetricsService.clearCache();
    }

    try {
      await firebaseService.saveAiSettings(next);
    } catch (err) {
      setAiSaveError('Could not save that setting. Check your connection and try again.');
    }
  }, [aiSettings]);

  const handleSignIn = async () => {
    setIsSigningIn(true);
    setAuthError(null);
    try {
      await authService.signInWithGoogle();
    } catch (err) {
      setAuthError(err.message);
    } finally {
      setIsSigningIn(false);
    }
  };

  const handleSignOut = async () => {
    setAuthError(null);
    try {
      await authService.signOutUser();
    } catch (err) {
      setAuthError('Sign-out failed. Please try again.');
    }
  };

  const handleDateFormatChange = (format) => {
    setDateFormat(format);
    localStorage.setItem('dateFormat', format);
    setShowSuccessMessage(true);
    setTimeout(() => setShowSuccessMessage(false), 3000);
  };

  const updateHomepageSettings = (patch) => {
    const next = { ...homepageSettings, ...patch };
    setHomepageSettings(next);
    localStorage.setItem('homepageSettings', JSON.stringify(next));
    setShowSuccessMessage(true);
    setTimeout(() => setShowSuccessMessage(false), 3000);
  };

  const updateGoal = (patch) => {
    updateHomepageSettings({ goal: { ...(homepageSettings.goal || {}), ...patch } });
  };

  const handleReprocessActivities = async () => {
    if (window.confirm('This will reprocess ALL your activities to find the correct fastest segments (PBs) and generate Mile distance segments. This may take a few minutes. Continue?')) {
      setIsReprocessing(true);
      try {
        // Use the new fixed reprocessing method - process all activities (1000 should cover most users)
        const result = await firebaseService.reprocessActivitiesForPBs(1000);
        alert(`Activities reprocessed successfully! Processed ${result.processedCount} activities and updated ${result.segmentsUpdated} segments. Your Personal Bests should now be accurate!`);
      } catch (error) {
        alert('Error reprocessing activities: ' + error.message);
      } finally {
        setIsReprocessing(false);
      }
    }
  };

  const handleAddDistance = async () => {
    if (!newDistance || isNaN(parseFloat(newDistance))) {
      alert('Please enter a valid distance in kilometers');
      return;
    }
    
    const distanceKm = parseFloat(newDistance);
    const distanceMeters = distanceKm * 1000;
    const distanceLabel = distanceKm >= 1 ? `${distanceKm}K` : `${distanceMeters}m`;
    
    if (customDistances.some(d => d.meters === distanceMeters)) {
      alert('This distance already exists');
      return;
    }
    
    setIsAddingDistance(true);
    try {
      // Add the new distance
      const newDistanceObj = { label: distanceLabel, meters: distanceMeters };
      const updatedDistances = [...customDistances, newDistanceObj].sort((a, b) => a.meters - b.meters);
      setCustomDistances(updatedDistances);
      localStorage.setItem('customDistances', JSON.stringify(updatedDistances));
      
      // Generate segments for this new distance
      await firebaseService.generateSegmentsForDistance(distanceMeters);
      
      setNewDistance('');
      setShowSuccessMessage(true);
      setTimeout(() => setShowSuccessMessage(false), 3000);
    } catch (error) {
      alert('Error creating distance: ' + error.message);
    } finally {
      setIsAddingDistance(false);
    }
  };
  
  const handleDeleteDistance = (distanceToDelete) => {
    const updatedDistances = customDistances.filter(d => d.meters !== distanceToDelete.meters);
    setCustomDistances(updatedDistances);
    localStorage.setItem('customDistances', JSON.stringify(updatedDistances));
    setShowSuccessMessage(true);
    setTimeout(() => setShowSuccessMessage(false), 3000);
  };
  
  const handleUnitSystemChange = (newSystem) => {
    setUnitSystem(newSystem);
    localStorage.setItem('unitSystem', newSystem);
    setShowSuccessMessage(true);
    setTimeout(() => setShowSuccessMessage(false), 3000);
  };

  const handleColumnToggle = (columnKey) => {
    const newSettings = {
      ...columnSettings,
      [columnKey]: !columnSettings[columnKey]
    };
    setColumnSettings(newSettings);
    localStorage.setItem('columnSettings', JSON.stringify(newSettings));
  };

  const toggleCategory = (categoryKey) => {
    setExpandedCategories(prev => ({
      ...prev,
      [categoryKey]: !prev[categoryKey]
    }));
  };


  const handleFindOldRuns = async () => {
    setIsSearchingOldRuns(true);
    try {
      const activities = await firebaseService.getActivities();
      const runningActivities = activities.filter(activity =>
        activity.type && ['Run', 'TrailRun'].includes(activity.type)
      );

      // Find runs from 2013 or earlier
      const old = runningActivities.filter(activity => {
        const date = activity.start_date?.toDate ? activity.start_date.toDate() : new Date(activity.start_date);
        return date.getFullYear() <= 2013;
      });

      setOldRuns(old);
      if (old.length === 0) {
        alert('No runs from 2013 or earlier found.');
      }
    } catch (error) {
      alert('Error finding old runs: ' + error.message);
    } finally {
      setIsSearchingOldRuns(false);
    }
  };

  const handleDeleteRun = async (activityId, activityName) => {
    if (window.confirm(`Are you sure you want to delete "${activityName}"? This will also delete all associated segments.`)) {
      try {
        const result = await firebaseService.deleteActivity(activityId);
        alert(`Activity deleted successfully! Removed ${result.deletedSegments} associated segments.`);
        // Refresh the list
        setOldRuns(oldRuns.filter(run => run.id !== activityId));
      } catch (error) {
        alert('Error deleting activity: ' + error.message);
      }
    }
  };

  const dateFormatOptions = [
    { value: 'DD MMM YYYY', label: '28 Jan 2025' },
    { value: 'MM/DD/YYYY', label: '01/28/2025' },
    { value: 'DD/MM/YYYY', label: '28/01/2025' },
    { value: 'YYYY-MM-DD', label: '2025-01-28' },
    { value: 'MMM DD, YYYY', label: 'Jan 28, 2025' },
    { value: 'DD.MM.YYYY', label: '28.12.2025' }
  ];

  return (
    <div className="mt-6 space-y-6 mx-4">
      <div className="athletic-card-gradient p-6">
        <div className="flex items-center space-x-2 mb-4">
          <SettingsIcon className="w-5 h-5 text-orange-400" />
          <h2 className="text-2xl font-bold text-white" style={{ fontFamily: 'Rajdhani, sans-serif' }}>Settings</h2>
        </div>

        {showSuccessMessage && (
          <div className="mb-4 p-3 bg-green-500/20 text-green-300 rounded-lg border border-green-500/30">
            Settings saved successfully!
          </div>
        )}

        {/* Date Format Settings */}
        <div className="mb-8">
          <div className="flex items-center space-x-2 mb-3">
            <Calendar className="w-4 h-4 text-orange-400" />
            <h3 className="text-md font-medium text-white">Date Format</h3>
          </div>
          <p className="text-sm text-slate-300 mb-4">
            Choose how dates are displayed throughout the application
          </p>
          <select
            value={dateFormat}
            onChange={(e) => handleDateFormatChange(e.target.value)}
            className="w-full md:w-1/2 px-4 py-3 bg-slate-700 border border-slate-600 rounded-lg focus:ring-2 focus:ring-orange-500 focus:border-orange-500 text-white"
          >
            {dateFormatOptions.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label} ({option.value})
              </option>
            ))}
          </select>
        </div>

        {/* Unit System Settings */}
        <div className="border-t border-blue-500/20 pt-6">
          <div className="flex items-center space-x-2 mb-3">
            <Globe className="w-4 h-4 text-orange-400" />
            <h3 className="text-md font-medium text-white">Unit System</h3>
          </div>
          <p className="text-sm text-slate-300 mb-4">
            Choose between metric (kilometers) and imperial (miles) units
          </p>
          <div className="flex space-x-3">
            <button
              onClick={() => handleUnitSystemChange('metric')}
              className={`px-4 py-2 rounded-lg font-medium transition-all ${
                unitSystem === 'metric'
                  ? 'athletic-button-primary text-white'
                  : 'athletic-button-secondary text-slate-300'
              }`}
            >
              Metric (km)
            </button>
            <button
              onClick={() => handleUnitSystemChange('imperial')}
              className={`px-4 py-2 rounded-lg font-medium transition-all ${
                unitSystem === 'imperial'
                  ? 'athletic-button-primary text-white'
                  : 'athletic-button-secondary text-slate-300'
              }`}
            >
              Imperial (miles)
            </button>
          </div>
        </div>

        {/* Column Management Settings */}
        <div className="border-t border-blue-500/20 pt-6" id="column-management">
          <div className="flex items-center space-x-2 mb-3">
            <Columns className="w-4 h-4 text-orange-400" />
            <h3 className="text-md font-medium text-white">Column Management</h3>
          </div>
          <p className="text-sm text-slate-300 mb-4">
            Control which columns are available in the Personal Bests table. Enabled columns will appear in the column selector.
          </p>
          
          <div className="space-y-3">
            {Object.entries(COLUMN_CATEGORIES).map(([categoryKey, category]) => {
              const categoryColumns = AVAILABLE_COLUMNS.filter(col => col.category === categoryKey);
              const isExpanded = expandedCategories[categoryKey];
              
              return (
                <div key={categoryKey} className="athletic-card rounded-lg">
                  <button
                    onClick={() => toggleCategory(categoryKey)}
                    className="w-full flex items-center justify-between p-4 text-left hover:bg-blue-500/10 transition-colors"
                  >
                    <div>
                      <h4 className="text-sm font-medium text-white">{category.label}</h4>
                      <p className="text-xs text-slate-400 mt-1">{category.description}</p>
                    </div>
                    <div className="flex items-center space-x-2">
                      <span className="text-xs text-slate-500">
                        {categoryColumns.filter(col => columnSettings[col.key]).length}/{categoryColumns.length} enabled
                      </span>
                      {isExpanded ? (
                        <ChevronDown className="w-4 h-4 text-slate-400" />
                      ) : (
                        <ChevronRight className="w-4 h-4 text-slate-400" />
                      )}
                    </div>
                  </button>
                  
                  {isExpanded && (
                    <div className="px-4 pb-4 space-y-2 border-t border-blue-500/20">
                      {categoryColumns.map(column => (
                        <label
                          key={column.key}
                          className={`flex items-start space-x-3 p-2 rounded cursor-pointer hover:bg-blue-500/10 ${
                            column.key === 'rank' ? 'opacity-50 cursor-not-allowed' : ''
                          }`}
                        >
                          <input
                            type="checkbox"
                            checked={columnSettings[column.key] || false}
                            onChange={() => column.key !== 'rank' && handleColumnToggle(column.key)}
                            disabled={column.key === 'rank'}
                            className="mt-1 h-4 w-4 text-orange-500 focus:ring-orange-500 border-slate-600 bg-slate-700 rounded disabled:opacity-50"
                          />
                          <div className="flex-1">
                            <div className="flex items-center space-x-2">
                              <span className="text-sm font-medium text-white">
                                {column.label}
                              </span>
                              {column.key === 'rank' && (
                                <span className="text-xs text-slate-500">(Always enabled)</span>
                              )}
                            </div>
                            <div className="text-xs text-slate-300 mt-1">
                              {column.description}
                            </div>
                          </div>
                        </label>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>

        {/* Homepage Customization */}
        <div className="border-t border-blue-500/20 pt-6">
          <div className="flex items-center space-x-2 mb-3">
            <SettingsIcon className="w-4 h-4 text-orange-400" />
            <h3 className="text-md font-medium text-white">Homepage Customization</h3>
          </div>
          <p className="text-sm text-slate-300 mb-4">
            Customize what appears on your homepage dashboard
          </p>
          
          <div className="space-y-4">
            {/* Show/Hide Sections */}
            <div>
              <h4 className="text-sm font-medium text-white mb-2">Display Sections</h4>
              <div className="space-y-2">
                <label className="flex items-center space-x-3">
                  <input
                    type="checkbox"
                    checked={homepageSettings.showTotals}
                    onChange={(e) => {
                      const newSettings = { ...homepageSettings, showTotals: e.target.checked };
                      setHomepageSettings(newSettings);
                      localStorage.setItem('homepageSettings', JSON.stringify(newSettings));
                    }}
                    className="h-4 w-4 text-orange-500 focus:ring-orange-500 border-slate-600 bg-slate-700 rounded"
                  />
                  <span className="text-sm text-white">Total Statistics Cards</span>
                </label>
                <label className="flex items-center space-x-3">
                  <input
                    type="checkbox"
                    checked={homepageSettings.showPBs}
                    onChange={(e) => {
                      const newSettings = { ...homepageSettings, showPBs: e.target.checked };
                      setHomepageSettings(newSettings);
                      localStorage.setItem('homepageSettings', JSON.stringify(newSettings));
                    }}
                    className="h-4 w-4 text-orange-500 focus:ring-orange-500 border-slate-600 bg-slate-700 rounded"
                  />
                  <span className="text-sm text-white">Personal Best Cards</span>
                </label>
                <label className="flex items-center space-x-3">
                  <input
                    type="checkbox"
                    checked={homepageSettings.showGraphs}
                    onChange={(e) => {
                      const newSettings = { ...homepageSettings, showGraphs: e.target.checked };
                      setHomepageSettings(newSettings);
                      localStorage.setItem('homepageSettings', JSON.stringify(newSettings));
                    }}
                    className="h-4 w-4 text-orange-500 focus:ring-orange-500 border-slate-600 bg-slate-700 rounded"
                  />
                  <span className="text-sm text-white">Performance Graphs</span>
                </label>
              </div>
            </div>
            
            {/* Graph Selection */}
            {homepageSettings.showGraphs && (
              <div>
                <h4 className="text-sm font-medium text-white mb-2">Selected Graphs</h4>
                <div className="space-y-2">
                  {[
                    { id: 'avg-speed', label: 'Average Speed' },
                    { id: 'total-distance', label: 'Monthly Distance' },
                    { id: 'distance-threshold', label: 'Distance Analysis' }
                  ].map(graph => (
                    <label key={graph.id} className="flex items-center space-x-3">
                      <input
                        type="checkbox"
                        checked={homepageSettings.selectedGraphs.includes(graph.id)}
                        onChange={(e) => {
                          let newGraphs;
                          if (e.target.checked) {
                            newGraphs = [...homepageSettings.selectedGraphs, graph.id];
                          } else {
                            newGraphs = homepageSettings.selectedGraphs.filter(g => g !== graph.id);
                          }
                          const newSettings = { ...homepageSettings, selectedGraphs: newGraphs };
                          setHomepageSettings(newSettings);
                          localStorage.setItem('homepageSettings', JSON.stringify(newSettings));
                        }}
                        className="h-4 w-4 text-orange-500 focus:ring-orange-500 border-slate-600 bg-slate-700 rounded"
                      />
                      <span className="text-sm text-white">{graph.label}</span>
                    </label>
                  ))}
                </div>
              </div>
            )}
            
          </div>
        </div>

        {/* Home Page */}
        <div className="border-t border-blue-500/20 pt-6">
          <h3 className="text-md font-medium text-white mb-4">Home Page</h3>

          <div className="mb-6">
            <label className="block text-sm font-medium text-slate-300 mb-2">Default totals range</label>
            <select
              value={homepageSettings.defaultHomeRange || 'all-time'}
              onChange={(e) => updateHomepageSettings({ defaultHomeRange: e.target.value })}
              className="px-3 py-2 bg-slate-700 border border-slate-600 rounded text-white text-sm"
            >
              <option value="all-time">All Time</option>
              <option value="this-year">This Year</option>
            </select>
          </div>

          <div className="space-y-3">
            <label className="flex items-center space-x-3 cursor-pointer">
              <input
                type="checkbox"
                checked={homepageSettings.goal?.enabled !== false}
                onChange={(e) => updateGoal({ enabled: e.target.checked })}
                className="w-4 h-4 text-orange-500 bg-slate-700 border-slate-600 rounded"
              />
              <span className="text-sm text-slate-300">Show goal card</span>
            </label>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div>
                <label className="block text-xs text-slate-400 mb-1">Period</label>
                <select
                  value={homepageSettings.goal?.period || 'yearly'}
                  onChange={(e) => updateGoal({ period: e.target.value })}
                  className="w-full px-3 py-2 bg-slate-700 border border-slate-600 rounded text-white text-sm"
                >
                  <option value="weekly">Weekly</option>
                  <option value="monthly">Monthly</option>
                  <option value="yearly">Yearly</option>
                </select>
              </div>
              <div>
                <label className="block text-xs text-slate-400 mb-1">Metric</label>
                <select
                  value={homepageSettings.goal?.metric || 'distance'}
                  onChange={(e) => updateGoal({ metric: e.target.value })}
                  className="w-full px-3 py-2 bg-slate-700 border border-slate-600 rounded text-white text-sm"
                >
                  <option value="distance">Distance (km)</option>
                  <option value="time">Time (hours)</option>
                </select>
              </div>
              <div>
                <label className="block text-xs text-slate-400 mb-1">Target</label>
                <input
                  type="number"
                  value={homepageSettings.goal?.target ?? ''}
                  onChange={(e) => updateGoal({ target: e.target.value ? Number(e.target.value) : 0 })}
                  className="w-full px-3 py-2 bg-slate-700 border border-slate-600 rounded text-white text-sm"
                />
              </div>
            </div>
          </div>
        </div>

        {/* Custom Distances */}
        <div className="border-t border-blue-500/20 pt-6">
          <div className="flex items-center space-x-2 mb-3">
            <Plus className="w-4 h-4 text-orange-400" />
            <h3 className="text-md font-medium text-white">Custom Distances</h3>
          </div>
          <p className="text-sm text-slate-300 mb-4">
            Add custom distances for Personal Bests tracking (enter values in kilometers)
          </p>
          
          <div className="space-y-3">
            <div className="flex space-x-2">
              <input
                type="number"
                step="0.1"
                placeholder="Enter distance in km (e.g., 7.5)"
                value={newDistance}
                onChange={(e) => setNewDistance(e.target.value)}
                className="flex-1 px-3 py-2 bg-slate-700 border border-slate-600 rounded-lg focus:ring-2 focus:ring-orange-500 focus:border-orange-500 text-white placeholder-slate-400"
              />
              <button
                onClick={handleAddDistance}
                disabled={isAddingDistance || !newDistance}
                className="px-4 py-2 athletic-button-primary text-white rounded-lg disabled:bg-gray-600 disabled:cursor-not-allowed flex items-center space-x-2"
              >
                <Plus className="w-4 h-4" />
                <span>{isAddingDistance ? 'Adding...' : 'Add'}</span>
              </button>
            </div>
            
            {customDistances.length > 0 && (
              <div className="space-y-2 mt-4">
                <p className="text-sm font-medium text-slate-300">Your custom distances:</p>
                {customDistances.map((distance) => (
                  <div key={distance.meters} className="flex items-center justify-between p-3 athletic-card rounded-lg">
                    <span className="font-medium text-white">{distance.label}</span>
                    <button
                      onClick={() => handleDeleteDistance(distance)}
                      className="p-1 text-red-400 hover:text-red-300 hover:bg-red-500/20 rounded transition-colors"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>

        {/* AI Coach */}
        <div className="border-t border-blue-500/20 pt-6">
          <div className="flex items-center space-x-2 mb-3">
            <Sparkles className="w-4 h-4 text-orange-400" />
            <h3 className="text-md font-medium text-white">AI Coach</h3>
          </div>
          <p className="text-sm text-slate-300 mb-4">
            Generates training plans and individual workouts from your actual training data.
            API keys are held server-side and are never sent to your browser.
          </p>

          {/* Account */}
          <div className="athletic-card rounded-lg p-4 mb-4">
            {authUser ? (
              <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-sm font-medium text-white truncate">{authUser.email}</p>
                  <p className="text-xs text-slate-400">Signed in — AI generation is available</p>
                </div>
                <button
                  onClick={handleSignOut}
                  className="px-3 py-2 athletic-button-secondary text-slate-300 rounded-lg text-sm flex items-center justify-center space-x-2"
                >
                  <LogOut className="w-4 h-4" />
                  <span>Sign out</span>
                </button>
              </div>
            ) : (
              <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
                <div>
                  <p className="text-sm font-medium text-white">Not signed in</p>
                  <p className="text-xs text-slate-400">
                    Sign in to use AI generation. Everything else works without an account.
                  </p>
                </div>
                <button
                  onClick={handleSignIn}
                  disabled={isSigningIn}
                  className="px-3 py-2 athletic-button-primary text-white rounded-lg text-sm flex items-center justify-center space-x-2 disabled:opacity-60"
                >
                  <LogIn className="w-4 h-4" />
                  <span>{isSigningIn ? 'Signing in…' : 'Sign in with Google'}</span>
                </button>
              </div>
            )}
            {authError && (
              <p className="mt-3 text-sm text-red-300 bg-red-500/10 border border-red-500/30 rounded-lg p-2">
                {authError}
              </p>
            )}
          </div>

          {/* Provider */}
          <div className="mb-4">
            <label className="block text-sm font-medium text-slate-300 mb-2">Model provider</label>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              {AI_PROVIDERS.map((option) => (
                <button
                  key={option.value}
                  onClick={() => handleAiSettingChange('aiProvider', option.value)}
                  className={`px-4 py-3 rounded-lg text-left border transition-colors ${
                    aiSettings.aiProvider === option.value
                      ? 'bg-orange-500/20 border-orange-500/50 text-white'
                      : 'athletic-card border-slate-600 text-slate-300 hover:border-slate-500'
                  }`}
                >
                  <span className="block text-sm font-medium">{option.label}</span>
                  <span className="block text-xs text-slate-400">{option.detail}</span>
                </button>
              ))}
            </div>
            <p className="text-xs text-slate-400 mt-2">
              Takes effect on the next generation. No redeploy needed.
            </p>
          </div>

          {/* Heart rate parameters */}
          <div className="mb-4">
            <div className="flex items-center space-x-2 mb-2">
              <Heart className="w-4 h-4 text-orange-400" />
              <label className="text-sm font-medium text-slate-300">Heart rate profile</label>
            </div>
            <p className="text-xs text-slate-400 mb-3">
              Used for training load (CTL, ATL, form). The coach and the fitness page share these values.
            </p>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div>
                <label className="block text-xs text-slate-400 mb-1">Resting HR</label>
                <input
                  type="number"
                  min="30"
                  max="120"
                  value={aiSettings.restingHR}
                  onChange={(e) => handleAiSettingChange('restingHR', parseInt(e.target.value, 10) || 0)}
                  className="w-full px-3 py-2 bg-slate-700 border border-slate-600 rounded-lg text-white focus:ring-2 focus:ring-orange-500 focus:border-orange-500"
                />
              </div>
              <div>
                <label className="block text-xs text-slate-400 mb-1">Max HR</label>
                <input
                  type="number"
                  min="120"
                  max="230"
                  value={aiSettings.maxHR}
                  onChange={(e) => handleAiSettingChange('maxHR', parseInt(e.target.value, 10) || 0)}
                  className="w-full px-3 py-2 bg-slate-700 border border-slate-600 rounded-lg text-white focus:ring-2 focus:ring-orange-500 focus:border-orange-500"
                />
              </div>
              <div>
                <label className="block text-xs text-slate-400 mb-1">Sex</label>
                <select
                  value={aiSettings.gender}
                  onChange={(e) => handleAiSettingChange('gender', e.target.value)}
                  className="w-full px-3 py-2 bg-slate-700 border border-slate-600 rounded-lg text-white focus:ring-2 focus:ring-orange-500 focus:border-orange-500"
                >
                  <option value="male">Male</option>
                  <option value="female">Female</option>
                </select>
              </div>
            </div>
          </div>

          {aiSaveError && (
            <p className="mb-4 text-sm text-red-300 bg-red-500/10 border border-red-500/30 rounded-lg p-2">
              {aiSaveError}
            </p>
          )}

          {/* Spend */}
          <div className="athletic-card rounded-lg p-4">
            <p className="text-sm font-medium text-white mb-1">This month</p>
            {!authUser ? (
              <p className="text-xs text-slate-400">Sign in to see your usage.</p>
            ) : aiUsage === null ? (
              <p className="text-xs text-slate-400">Loading…</p>
            ) : aiUsage.error ? (
              <p className="text-xs text-slate-400">Usage is unavailable right now.</p>
            ) : (
              <>
                <p className="text-2xl font-bold text-white">${aiUsage.costUsd.toFixed(3)}</p>
                <p className="text-xs text-slate-400">
                  {aiUsage.calls} generation{aiUsage.calls === 1 ? '' : 's'} •{' '}
                  {(aiUsage.inputTokens + aiUsage.outputTokens).toLocaleString()} tokens
                  {Object.keys(aiUsage.byProvider).length > 0 && (
                    <>
                      {' • '}
                      {Object.entries(aiUsage.byProvider)
                        .map(([name, cost]) => `${name} $${cost.toFixed(3)}`)
                        .join(', ')}
                    </>
                  )}
                </p>
                <p className="text-xs text-slate-500 mt-2">
                  Estimated from token counts. Set a hard monthly cap in your provider's console —
                  only billing limits can protect you from a leaked key.
                </p>
              </>
            )}
          </div>
        </div>

        {/* Firebase Status */}
        <div className="border-t border-blue-500/20 pt-6">
          <div className="flex items-center space-x-2 mb-3">
            <Database className="w-4 h-4 text-orange-400" />
            <h3 className="text-md font-medium text-white">Firebase Status</h3>
          </div>
          <p className="text-sm text-slate-300 mb-4">
            Monitor your Firebase database usage and quota status
          </p>
          <FirebaseQuotaChecker />
          <div className="mt-6">
            <CacheManager />
          </div>
        </div>

        {/* Data Management */}
        <div className="border-t border-blue-500/20 pt-6">
          <div className="flex items-center space-x-2 mb-3">
            <Database className="w-4 h-4 text-orange-400" />
            <h3 className="text-md font-medium text-white">Data Management</h3>
          </div>
          
          <div className="space-y-4">
            <div>
              <h4 className="text-sm font-medium text-white mb-2">
                Automatic Garmin Sync
              </h4>
              <p className="text-sm text-slate-300 mb-3">
                Your activities sync automatically from Garmin Connect every day.
                No manual import needed.
              </p>
            </div>

            <div>
              <h4 className="text-sm font-medium text-white mb-2">
                Reprocess All Activities
              </h4>
              <p className="text-sm text-slate-300 mb-3">
                Re-analyze all your activities to regenerate segments and update Personal Bests.
                Useful if you want to recalculate all data or fix any issues.
              </p>
              <button
                onClick={handleReprocessActivities}
                disabled={isReprocessing}
                className="px-4 py-2 athletic-button-primary text-white rounded-lg disabled:bg-gray-600 disabled:cursor-not-allowed text-sm"
              >
                {isReprocessing ? 'Processing...' : 'Reprocess All Activities'}
              </button>
            </div>

            <div className="border-t border-blue-500/20 pt-4">
              <h4 className="text-sm font-medium text-white mb-2">
                Find and Delete Old Activities
              </h4>
              <p className="text-sm text-slate-300 mb-3">
                Find activities from 2013 or earlier and delete them if needed.
              </p>
              <button
                onClick={handleFindOldRuns}
                disabled={isSearchingOldRuns}
                className="px-4 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 disabled:bg-gray-600 disabled:cursor-not-allowed text-sm"
              >
                {isSearchingOldRuns ? 'Searching...' : 'Find Old Runs'}
              </button>

              {oldRuns.length > 0 && (
                <div className="mt-4 space-y-2">
                  <p className="text-sm font-medium text-white">Found {oldRuns.length} old run(s):</p>
                  {oldRuns.map(run => {
                    const date = run.start_date?.toDate ? run.start_date.toDate() : new Date(run.start_date);
                    return (
                      <div key={run.id} className="flex items-center justify-between p-3 athletic-card rounded-lg">
                        <div>
                          <p className="font-medium text-white">{run.name || 'Unnamed Run'}</p>
                          <p className="text-sm text-slate-400">
                            {date.toLocaleDateString()} - {(run.distance / 1000).toFixed(2)}km
                          </p>
                        </div>
                        <button
                          onClick={() => handleDeleteRun(run.id, run.name || 'Unnamed Run')}
                          className="px-3 py-1 bg-red-600 text-white rounded hover:bg-red-700 text-sm"
                        >
                          Delete
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};

export default SettingsWorking;