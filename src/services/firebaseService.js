import { initializeApp } from 'firebase/app';
import { 
  getFirestore, 
  collection, 
  doc, 
  setDoc, 
  getDoc, 
  getDocs, 
  query, 
  where, 
  orderBy,
  limit,
  deleteDoc
} from 'firebase/firestore';
import segmentEngine from './segmentEngine';

const firebaseConfig = {
  apiKey: process.env.REACT_APP_FIREBASE_API_KEY,
  authDomain: process.env.REACT_APP_FIREBASE_AUTH_DOMAIN,
  projectId: process.env.REACT_APP_FIREBASE_PROJECT_ID,
  storageBucket: process.env.REACT_APP_FIREBASE_STORAGE_BUCKET,
  messagingSenderId: process.env.REACT_APP_FIREBASE_MESSAGING_SENDER_ID,
  appId: process.env.REACT_APP_FIREBASE_APP_ID
};

const app = initializeApp(firebaseConfig);
const db = getFirestore(app);

// Shared with authService and aiPlanService so the whole app runs on one
// Firebase app instance rather than initialising a second one.
export { app, db };

class FirebaseService {
  constructor() {
    // Simple in-memory cache to prevent duplicate reads
    this.queryCache = new Map();
    this.cacheTimeout = 5 * 60 * 1000; // 5 minutes
  }

  /**
   * Get from cache or execute query
   */
  async getCachedQuery(cacheKey, queryFunction) {
    const cached = this.queryCache.get(cacheKey);
    const now = Date.now();
    
    if (cached && (now - cached.timestamp) < this.cacheTimeout) {
      return cached.data;
    }
    const data = await queryFunction();
    this.queryCache.set(cacheKey, { data, timestamp: now });
    
    return data;
  }

  /**
   * Clear cache
   */
  clearCache() {
    this.queryCache.clear();
  }

  // Activities
  async saveActivity(activityId, activityData, streams = null) {
    try {
      // Calculate enhanced activity metrics from streams if available
      const enhancedData = { ...activityData };
      
      if (streams) {
        const activityMetrics = this.calculateActivityMetrics(streams);
        Object.assign(enhancedData, activityMetrics);
      }
      
      await setDoc(doc(db, 'activities', activityId.toString()), {
        ...enhancedData,
        lastUpdated: new Date()
      });
    } catch (error) {
      console.error('Error saving activity:', error);
      if (error.code === 'resource-exhausted') {
        console.error('🚨 Firebase quota exceeded! Consider upgrading your Firebase plan.');
        throw new Error('Firebase quota exceeded. Please check your Firebase console and consider upgrading your plan.');
      }
      throw error;
    }
  }
  
  // Calculate activity-level metrics from streams (delegates to segmentEngine)
  calculateActivityMetrics(streams) {
    return segmentEngine.calculateActivityMetrics(streams);
  }

  async getActivity(activityId) {
    try {
      const docSnap = await getDoc(doc(db, 'activities', activityId.toString()));
      if (!docSnap.exists()) return null;

      const data = docSnap.data();
      const activity = { ...data };

      // Handle heart rate field naming inconsistency
      if (data.average_heartrate && !data.averageHeartRate) {
        activity.averageHeartRate = data.average_heartrate;
      }
      if (data.max_heartrate && !data.maxHeartRate) {
        activity.maxHeartRate = data.max_heartrate;
      }
      if (data.average_cadence && !data.averageCadence) {
        activity.averageCadence = data.average_cadence;
      }

      return activity;
    } catch (error) {
      console.error('Error getting activity:', error);
      throw error;
    }
  }

  async deleteActivity(activityId) {
    try {
      // Delete the activity document
      await deleteDoc(doc(db, 'activities', activityId.toString()));

      // Delete all associated segments
      const segmentsQuery = query(
        collection(db, 'segments'),
        where('activityId', '==', activityId.toString())
      );
      const segmentsSnapshot = await getDocs(segmentsQuery);

      const deletePromises = segmentsSnapshot.docs.map(segmentDoc =>
        deleteDoc(doc(db, 'segments', segmentDoc.id))
      );

      await Promise.all(deletePromises);

      // Clear cache
      this.queryCache.clear();

      return {
        success: true,
        deletedSegments: deletePromises.length
      };
    } catch (error) {
      console.error('Error deleting activity:', error);
      throw error;
    }
  }

  async getActivities(timeFilter = 'all-time', customDateFrom = null, customDateTo = null) {
    try {
      // Create cache key for activities
      const cacheKey = `activities_${timeFilter}_${customDateFrom}_${customDateTo}`;
      
      const querySnapshot = await this.getCachedQuery(cacheKey, async () => {
        return await getDocs(
          query(collection(db, 'activities'), orderBy('start_date', 'desc'))
        );
      });
      
      let activities = querySnapshot.docs.map(doc => {
        const data = doc.data();
        const activity = { id: doc.id, ...data };
        
        // Handle heart rate field naming inconsistency
        if (data.average_heartrate && !data.averageHeartRate) {
          activity.averageHeartRate = data.average_heartrate;
        }
        if (data.max_heartrate && !data.maxHeartRate) {
          activity.maxHeartRate = data.max_heartrate;
        }
        if (data.average_cadence && !data.averageCadence) {
          activity.averageCadence = data.average_cadence;
        }
        
        return activity;
      });

      // Apply date filters in memory
      if (timeFilter !== 'all-time') {
        let startDate, endDate;
        
        if (timeFilter === 'custom' && customDateFrom && customDateTo) {
          startDate = new Date(customDateFrom);
          endDate = new Date(customDateTo);
          endDate.setHours(23, 59, 59, 999);
        } else {
          startDate = this.getDateFromFilter(timeFilter);
          endDate = new Date();
        }
        
        activities = activities.filter(activity => {
          const activityDate = new Date(activity.start_date);
          return activityDate >= startDate && activityDate <= endDate;
        });
      }

      return activities;
    } catch (error) {
      console.error('Error getting activities:', error);
      throw error;
    }
  }

  // Segments
  async saveSegment(segmentData) {
    try {
      const segmentId = `${segmentData.activityId}_${segmentData.distance}_${segmentData.startTime}`;
      await setDoc(doc(db, 'segments', segmentId), {
        ...segmentData,
        lastUpdated: new Date()
      });
      
      // Check and update PB for this distance
      await this.updatePersonalBestIfNeeded(segmentData);
    } catch (error) {
      console.error('Error saving segment:', error);
      if (error.code === 'resource-exhausted') {
        console.error('🚨 Firebase quota exceeded during segment save!');
        throw new Error('Firebase quota exceeded. Segment processing stopped.');
      }
      throw error;
    }
  }

  async updatePersonalBestIfNeeded(segmentData) {
    try {
      // Query for the current PB for this distance
      const pbQuery = query(
        collection(db, 'segments'),
        where('distance', '==', segmentData.distance),
        orderBy('time', 'asc'),
        limit(1)
      );
      
      const pbSnapshot = await getDocs(pbQuery);
      
      // If no PB exists yet, this segment is the first one for this distance
      if (pbSnapshot.empty) {
        return;
      }
      
      const currentPB = pbSnapshot.docs[0].data();
      
      // Check if this segment is faster than the current PB
      if (segmentData.time < currentPB.time) {
        // The segment is already saved, and will be picked up as the new PB in queries
      }
    } catch (error) {
      console.error('Error checking/updating PB:', error);
      // Don't throw here - we still want the segment to be saved even if PB check fails
    }
  }

  async getPersonalBests(distance, timeFilter, customDateFrom, customDateTo, limit = 10) {
    try {
      // Handle custom distance parsing
      let queryDistance = distance;
      if (distance && !['100m', '200m', '400m', '800m', '1K', 'Mile', '1.5K', '2K', '3K', '5K', '10K', '15K', '21.1K', '42.2K'].includes(distance)) {
        const parsed = this.parseCustomDistance(distance);
        if (parsed) {
          queryDistance = parsed.name;
        } else {
          return []; // Invalid custom distance
        }
      }

      // Create cache key (include limit to prevent cached top10 from being used for progression)
      const cacheKey = `segments_${queryDistance}_${timeFilter}_${customDateFrom}_${customDateTo}_${limit}`;
      
      // Use cached query to prevent duplicate Firebase reads
      const querySnapshot = await this.getCachedQuery(cacheKey, async () => {
        const q = query(
          collection(db, 'segments'),
          where('distance', '==', queryDistance)
        );
        return await getDocs(q);
      });
      
      // Convert to array and apply date filters in memory
      let allSegments = querySnapshot.docs.map(doc => ({
        doc: doc,
        data: doc.data()
      }));

      // Apply date filters
      if (timeFilter !== 'all-time') {
        let startDate, endDate;
        
        if (timeFilter === 'custom' && customDateFrom && customDateTo) {
          startDate = new Date(customDateFrom);
          endDate = new Date(customDateTo);
          endDate.setHours(23, 59, 59, 999); // Include the entire end date
        } else {
          startDate = this.getDateFromFilter(timeFilter);
          endDate = new Date(); // Today
        }
        
        allSegments = allSegments.filter(segment => {
          const segmentDate = segment.data.date?.toDate ? segment.data.date.toDate() : new Date(segment.data.date);
          return segmentDate >= startDate && segmentDate <= endDate;
        });
      }
      
      // Sort by time
      allSegments.sort((a, b) => a.data.time - b.data.time);

      
      // Filter out overlapping segments from the same activity
      const nonOverlappingSegments = [];
      const usedRanges = new Map(); // activityId -> array of used ranges
      const seenActivities = new Set(); // Track activities we've already included

      for (const segment of allSegments) {
        const activityId = segment.data.activityId;
        const segmentStart = segment.data.segmentStart || 0;
        const segmentEnd = segment.data.segmentEnd || segment.data.distanceMeters;

        // For full runs (no segment range specified), only allow one per activity
        const isFullRun = !segment.data.segmentStart && !segment.data.segmentEnd;

        if (isFullRun) {
          // Skip if we already have a segment from this activity
          if (seenActivities.has(activityId)) {
            continue;
          }
          nonOverlappingSegments.push(segment);
          seenActivities.add(activityId);
        } else {
          // Check if this segment overlaps with any already selected from the same activity
          if (!usedRanges.has(activityId)) {
            usedRanges.set(activityId, []);
          }

          const activityRanges = usedRanges.get(activityId);
          let overlaps = false;

          for (const range of activityRanges) {
            if (segmentStart < range.end && segmentEnd > range.start) {
              overlaps = true;
              break;
            }
          }

          if (!overlaps) {
            nonOverlappingSegments.push(segment);
            activityRanges.push({ start: segmentStart, end: segmentEnd });
            seenActivities.add(activityId);
          }
        }

        // Stop if we have reached the limit (0 means no limit)
        if (limit > 0 && nonOverlappingSegments.length >= limit) {
          break;
        }
      }

      const topSegments = nonOverlappingSegments;
      let results = await Promise.all(topSegments.map(async (segment, index) => {
        const doc = segment.doc;
        const data = segment.data;
        
        // Get the full run distance from the activity if not in segment
        let fullDistance = data.fullRunDistance || data.totalDistance;
        
        // If we don't have the full distance, fetch it from the activity
        if (!fullDistance && data.activityId) {
          try {
            const activity = await this.getActivity(data.activityId);
            if (activity && activity.distance) {
              fullDistance = `${Math.round(activity.distance / 1000 * 100) / 100}K`;
            }
          } catch (err) {
            console.error('Error fetching activity for distance:', err);
          }
        }
        
        // Format segment range
        let segmentRange = 'Full Run';
        if (data.segmentStart !== undefined && data.segmentEnd !== undefined) {
          const startKm = (data.segmentStart / 1000).toFixed(2);
          const endKm = (data.segmentEnd / 1000).toFixed(2);
          segmentRange = `${startKm}km - ${endKm}km`;
        }
        
        // Map underscore field names to camelCase for frontend consistency
        const result = {
          rank: index + 1,
          id: doc.id,
          time: data.time,
          pace: data.pace,
          date: data.date,
          runName: data.activityName || 'Unknown Run',
          segment: segmentRange,
          fullRunDistance: fullDistance || 'N/A',
          ...data
        };
        
        // Handle heart rate field naming inconsistency
        if (data.average_heartrate && !data.averageHeartRate) {
          result.averageHeartRate = data.average_heartrate;
        }
        if (data.max_heartrate && !data.maxHeartRate) {
          result.maxHeartRate = data.max_heartrate;
        }
        if (data.average_cadence && !data.averageCadence) {
          result.averageCadence = data.average_cadence;
        }
        
        return result;
      }));

      // If no results found for custom distance, try to create segments from existing activities
      if (results.length === 0 && queryDistance !== distance) {
        const parsed = this.parseCustomDistance(distance);
        if (parsed) {
          const activities = await this.getActivities();
          const runningActivities = activities.filter(activity => 
            activity.type && ['Run', 'TrailRun'].includes(activity.type) && 
            activity.distance >= parsed.meters
          );

          for (const activity of runningActivities) {
            await this.createCustomSegment(activity, distance);
          }

          // Re-query for the newly created segments
          const newQuery = query(
            collection(db, 'segments'),
            where('distance', '==', queryDistance)
          );
          const newQuerySnapshot = await getDocs(newQuery);
          results = await Promise.all(newQuerySnapshot.docs.map(async (doc, index) => {
            const data = doc.data();
            
            // Get the full run distance from the activity if not in segment
            let fullDistance = data.fullRunDistance || data.totalDistance;
            
            // If we don't have the full distance, fetch it from the activity
            if (!fullDistance && data.activityId) {
              try {
                const activity = await this.getActivity(data.activityId);
                if (activity && activity.distance) {
                  fullDistance = `${Math.round(activity.distance / 1000 * 100) / 100}K`;
                }
              } catch (err) {
                console.error('Error fetching activity for distance:', err);
              }
            }
            
            // Map underscore field names to camelCase for frontend consistency
            const result = {
              rank: index + 1,
              id: doc.id,
              time: data.time,
              pace: data.pace,
              date: data.date,
              runName: data.activityName || 'Unknown Run',
              fullRunDistance: fullDistance || 'N/A',
              ...data
            };
            
            // Handle heart rate field naming inconsistency
            if (data.average_heartrate && !data.averageHeartRate) {
              result.averageHeartRate = data.average_heartrate;
            }
            if (data.max_heartrate && !data.maxHeartRate) {
              result.maxHeartRate = data.max_heartrate;
            }
            if (data.average_cadence && !data.averageCadence) {
              result.averageCadence = data.average_cadence;
            }
            
            return result;
          }));
        }
      }

      // Format times based on whether the 10th fastest is under an hour
      const shouldShowHours = results.length > 0 && results[Math.min(9, results.length - 1)].time >= 3600;
      
      return results.map(result => ({
        ...result,
        time: this.formatTime(result.time, shouldShowHours)
      }));
    } catch (error) {
      console.error('Error getting personal bests:', error);
      throw error;
    }
  }

  async getProgressionData(distance, timeFilter, customDateFrom, customDateTo) {
    try {
      // Handle custom distance parsing
      let queryDistance = distance;
      if (distance && !['100m', '200m', '400m', '800m', '1K', 'Mile', '1.5K', '2K', '3K', '5K', '10K', '15K', '21.1K', '42.2K'].includes(distance)) {
        const parsed = this.parseCustomDistance(distance);
        if (parsed) {
          queryDistance = parsed.name;
        } else {
          return []; // Invalid custom distance
        }
      }

      // Get all segments for the distance
      const q = query(
        collection(db, 'segments'),
        where('distance', '==', queryDistance)
      );

      const querySnapshot = await getDocs(q);
      
      // Convert to array for filtering
      let allResults = querySnapshot.docs.map(doc => ({
        id: doc.id,
        ...doc.data()
      }));

      // Apply date filters in memory
      if (timeFilter !== 'all-time') {
        let startDate, endDate;
        
        if (timeFilter === 'custom' && customDateFrom && customDateTo) {
          startDate = new Date(customDateFrom);
          endDate = new Date(customDateTo);
          endDate.setHours(23, 59, 59, 999); // Include the entire end date
        } else {
          startDate = this.getDateFromFilter(timeFilter);
          endDate = new Date(); // Today
        }
        
        allResults = allResults.filter(result => {
          const resultDate = result.date?.toDate ? result.date.toDate() : new Date(result.date);
          return resultDate >= startDate && resultDate <= endDate;
        });
      }
      
      // Sort by date ascending for progression tracking
      allResults.sort((a, b) => {
        const dateA = a.date?.toDate ? a.date.toDate() : new Date(a.date);
        const dateB = b.date?.toDate ? b.date.toDate() : new Date(b.date);
        return dateA - dateB;
      });

      // If no results found for custom distance, try to create segments from existing activities
      if (allResults.length === 0 && queryDistance !== distance) {
        const parsed = this.parseCustomDistance(distance);
        if (parsed) {
          const activities = await this.getActivities();
          const runningActivities = activities.filter(activity => 
            activity.type && ['Run', 'TrailRun'].includes(activity.type) && 
            activity.distance >= parsed.meters
          );

          for (const activity of runningActivities) {
            await this.createCustomSegment(activity, distance);
          }

          // Re-query for the newly created segments
          const newQuery = query(
            collection(db, 'segments'),
            where('distance', '==', queryDistance)
          );
          const newQuerySnapshot = await getDocs(newQuery);
          return newQuerySnapshot.docs.map(doc => ({
            id: doc.id,
            ...doc.data()
          }));
        }
      }

      // Track personal best progression over time
      const progressionData = [];
      let bestTime = Infinity;

      allResults.forEach(result => {
        if (result.time < bestTime) {
          bestTime = result.time;
          progressionData.push({
            time: result.time,
            date: result.date,
            activityName: result.activityName,
            id: result.id,
            pace: result.pace
          });
        }
      });

      return progressionData;
    } catch (error) {
      console.error('Error getting progression data:', error);
      throw error;
    }
  }

  formatTime(seconds, forceHours = false) {
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    const secs = Math.floor(seconds % 60);
    
    if (forceHours || hours > 0) {
      return `${hours}:${minutes.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
    } else {
      return `${minutes}:${secs.toString().padStart(2, '0')}`;
    }
  }

  getDateFromFilter(filter) {
    const now = new Date();
    switch (filter) {
      case 'this-year':
        return new Date(now.getFullYear(), 0, 1);
      case 'last-12-months':
        return new Date(now.setMonth(now.getMonth() - 12));
      case 'last-6-months':
        return new Date(now.setMonth(now.getMonth() - 6));
      case 'last-3-months':
        return new Date(now.setMonth(now.getMonth() - 3));
      default:
        return new Date(0);
    }
  }

  // Segment processing methods
  async processActivityForSegments(activity, streams = null) {
    try {
      // Only process running activities
      if (!activity.type || !['Run', 'TrailRun'].includes(activity.type)) {
        return;
      }

      // Use streams if available, otherwise fall back to basic extraction
      const segments = streams 
        ? await this.findBestSegmentsFromStreams(activity, streams)
        : this.extractSegmentsFromActivity(activity);
      
      // Save each segment
      for (const segment of segments) {
        await this.saveSegment(segment);
      }
    } catch (error) {
      console.error('Error processing activity for segments:', error);
    }
  }

  parseCustomDistance(distanceString) {
    if (!distanceString) return null;
    
    const trimmed = distanceString.trim().toLowerCase();
    
    // Handle patterns like "5K", "10k"
    if (trimmed.endsWith('k')) {
      const num = parseFloat(trimmed.slice(0, -1));
      return isNaN(num) ? null : { name: trimmed.toUpperCase(), meters: num * 1000 };
    }
    
    // Handle patterns like "5000m", "3000M"
    if (trimmed.endsWith('m')) {
      const num = parseFloat(trimmed.slice(0, -1));
      return isNaN(num) ? null : { name: trimmed, meters: num };
    }
    
    // Handle just numbers (assume meters)
    const num = parseFloat(trimmed);
    if (!isNaN(num)) {
      return { name: `${num}m`, meters: num };
    }
    
    return null;
  }

  extractSegmentsFromActivity(activity) {
    return segmentEngine.extractSegmentsFromActivity(activity);
  }

  // Find best segments using GPS streams (delegates to segmentEngine)
  async findBestSegmentsFromStreams(activity, streams) {
    return segmentEngine.findBestSegmentsFromStreams(activity, streams);
  }

  // Calculate enhanced metrics for a segment from stream data (delegates)
  calculateSegmentMetrics(segment, heartRateStream, cadenceStream, altitudeStream, wattsStream = null, velocityStream = null) {
    return segmentEngine.calculateSegmentMetrics(
      segment, heartRateStream, cadenceStream, altitudeStream, wattsStream, velocityStream
    );
  }

  // Sliding window algorithm to find fastest segment (delegates to segmentEngine)
  findFastestSegment(distanceStream, timeStream, targetDistance) {
    return segmentEngine.findFastestSegment(distanceStream, timeStream, targetDistance);
  }

  // Method to create segment for any custom distance
  async createCustomSegment(activity, customDistanceString) {
    const parsed = this.parseCustomDistance(customDistanceString);
    if (!parsed || activity.distance < parsed.meters) {
      return null;
    }

    const activityDate = new Date(activity.start_date);
    const distance = activity.distance;
    const time = activity.moving_time;
    const estimatedTime = (time * parsed.meters) / distance;

    const segment = {
      activityId: activity.id,
      activityName: activity.name,
      distance: parsed.name,
      distanceMeters: parsed.meters,
      time: Math.round(estimatedTime),
      pace: this.calculatePace(estimatedTime, parsed.meters),
      date: activityDate,
      startTime: activity.start_date,
      averageSpeed: parsed.meters / estimatedTime,
      fullRunDistance: `${Math.round(distance / 1000 * 100) / 100}K`,
      fullRunTime: time,
      createdAt: new Date()
    };

    await this.saveSegment(segment);
    return segment;
  }

  calculatePace(timeSeconds, distanceMeters) {
    return segmentEngine.calculatePace(timeSeconds, distanceMeters);
  }

  // Enhanced activity saving with segment processing
  async saveActivityWithSegments(activityId, activityData) {
    try {
      // Save the activity
      await this.saveActivity(activityId, activityData);
      
      // Process segments
      await this.processActivityForSegments(activityData);
    } catch (error) {
      console.error('Error saving activity with segments:', error);
      throw error;
    }
  }

  // Check if activity already exists to avoid reprocessing
  async activityExists(activityId) {
    try {
      const activity = await this.getActivity(activityId);
      return activity !== null;
    } catch (error) {
      console.error('Error checking if activity exists:', error);
      return false;
    }
  }

  // Reprocess all activities to ensure all distance segments exist
  async reprocessAllActivitiesForSegments() {
    try {
      const activities = await this.getActivities();
      const runningActivities = activities.filter(activity => 
        ['Run', 'TrailRun'].includes(activity.type)
      );

      let processed = 0;
      for (const activity of runningActivities) {
        await this.processActivityForSegments(activity);
        processed++;
      }

      return processed;
    } catch (error) {
      console.error('Error reprocessing activities:', error);
      throw error;
    }
  }

  // Generate segments for a specific distance across all activities
  async generateSegmentsForDistance(distanceMeters) {
    try {
      const activities = await this.getActivities();
      const runningActivities = activities.filter(activity => 
        ['Run', 'TrailRun'].includes(activity.type) && activity.distance >= distanceMeters
      );

      const distanceLabel = distanceMeters >= 1000 ? `${distanceMeters / 1000}K` : `${distanceMeters}m`;
      
      for (const activity of runningActivities) {
        const activityDate = new Date(activity.start_date);
        const distance = activity.distance;
        const time = activity.moving_time;
        const estimatedTime = (time * distanceMeters) / distance;

        const segment = {
          activityId: activity.id,
          activityName: activity.name,
          distance: distanceLabel,
          distanceMeters: distanceMeters,
          time: Math.round(estimatedTime),
          pace: this.calculatePace(estimatedTime, distanceMeters),
          date: activityDate,
          startTime: activity.start_date,
          averageSpeed: distanceMeters / estimatedTime,
          fullRunDistance: `${Math.round(distance / 1000 * 100) / 100}K`,
          fullRunTime: time,
          createdAt: new Date()
        };

        await this.saveSegment(segment);
      }

      return runningActivities.length;
    } catch (error) {
      console.error('Error generating segments for distance:', error);
      throw error;
    }
  }

  // Ensure all distances have PBs calculated from existing segments
  async ensureAllDistancesHavePBs() {
    try {
      
      // Get all unique distances from segments
      const segmentsSnapshot = await getDocs(collection(db, 'segments'));
      const distanceMap = new Map();
      
      segmentsSnapshot.forEach(doc => {
        const segment = doc.data();
        if (!distanceMap.has(segment.distance)) {
          distanceMap.set(segment.distance, []);
        }
        distanceMap.get(segment.distance).push(segment);
      });
      
      return { distancesChecked: distanceMap.size };
    } catch (error) {
      console.error('Error ensuring all distances have PBs:', error);
      throw error;
    }
  }

  /**
   * Get activity streams from the Firestore `streams` collection (a gzipped
   * bytes field written by the Garmin sync). Replaces the old Strava streams API.
   */
  async getActivityStreams(activityId) {
    try {
      const snap = await getDoc(doc(db, 'streams', activityId.toString()));
      if (!snap.exists()) return null;
      const gz = snap.data().gz; // Firestore Bytes
      const bytes = gz && gz.toUint8Array ? gz.toUint8Array() : gz;
      // Inflate gzip in the browser via DecompressionStream
      const ds = new DecompressionStream('gzip');
      const stream = new Blob([bytes]).stream().pipeThrough(ds);
      const text = await new Response(stream).text();
      return JSON.parse(text);
    } catch (error) {
      console.error(`No stored streams for activity ${activityId}:`, error);
      return null;
    }
  }

  /**
   * Reprocess activities to find correct PBs with the fixed algorithm
   * This will re-extract segments from activities that have GPS streams
   */
  async reprocessActivitiesForPBs(activityLimit = 100) {
    try {
      
      // Get recent activities
      const activities = await this.getActivities();
      const runActivities = activities
        .filter(activity => activity.type && ['Run', 'TrailRun', 'VirtualRun'].includes(activity.type))
        .slice(0, activityLimit);
      
      
      let processedCount = 0;
      let segmentsUpdated = 0;
      
      for (const activity of runActivities) {
        try {
          // Check if we have streams for this activity
          const streams = await this.getActivityStreams(activity.id);
          
          if (streams && streams.distance && streams.time) {
            
            // Find best segments using the corrected algorithm
            const segments = await this.findBestSegmentsFromStreams(activity, streams);
            
            // Save each segment (this will also update PBs if needed)
            for (const segment of segments) {
              await this.saveSegment(segment);
              segmentsUpdated++;
            }
            
            processedCount++;
          } else {
          }
        } catch (error) {
          console.error(`Error reprocessing activity ${activity.id}:`, error);
        }
      }
      
      return { processedCount, segmentsUpdated };
    } catch (error) {
      console.error('Error reprocessing activities:', error);
      throw error;
    }
  }

  // Prediction-related methods

  /**
   * Classify runs into races, hard efforts, and training runs
   */
  classifyRuns(activities) {
    const races = [];
    const hardEfforts = [];
    const trainingRuns = [];
    
    activities.forEach(activity => {
      if (!activity.distance || !activity.moving_time) return;
      
      const pacePerKm = (activity.moving_time / 60) / (activity.distance / 1000);
      
      // Check if it's labeled as a race or has race keywords
      const isRace = 
        activity.workout_type === 1 || // Strava race workout type
        (activity.name && (
          activity.name.toLowerCase().includes('race') ||
          activity.name.toLowerCase().includes('parkrun') ||
          activity.name.toLowerCase().includes('time trial') ||
          activity.name.toLowerCase().includes('tt') ||
          activity.name.toLowerCase().includes('5k') ||
          activity.name.toLowerCase().includes('10k') ||
          activity.name.toLowerCase().includes('half marathon') ||
          activity.name.toLowerCase().includes('marathon')
        ));
      
      // Check if it's a hard effort based on more restrictive criteria
      const isHardEffort = !isRace && (
        // Only very fast paces (much more restrictive)
        (activity.distance >= 5000 && pacePerKm < 4.5) || // Sub 4:30/km for 5K+ (very fast)
        (activity.distance >= 10000 && pacePerKm < 5.0) || // Sub 5:00/km for 10K+ (very fast)
        // Specifically named workout types (most reliable indicator)
        (activity.name && (
          activity.name.toLowerCase().includes('tempo') ||
          activity.name.toLowerCase().includes('threshold') ||
          activity.name.toLowerCase().includes('interval') ||
          activity.name.toLowerCase().includes('fartlek') ||
          activity.name.toLowerCase().includes('speed work') ||
          activity.name.toLowerCase().includes('track')
        )) ||
        // Strava workout type for training
        activity.workout_type === 3 // Strava workout type
      );
      
      if (isRace) {
        races.push(activity);
      } else if (isHardEffort) {
        hardEfforts.push(activity);
      } else {
        trainingRuns.push(activity);
      }
    });
    
    return { races, hardEfforts, trainingRuns };
  }
  
  /**
   * Get comprehensive data for race predictions
   */
  async getPredictionData(weeksBack = 52) {
    try {
      const cutoffDate = new Date();
      cutoffDate.setDate(cutoffDate.getDate() - (weeksBack * 7));

      // Get all activities and segments from the time period
      const activities = await this.getActivities();
      
      const recentActivities = activities.filter(activity => {
        const activityDate = new Date(activity.start_date);
        const isRecentRun = activityDate >= cutoffDate && activity.type && ['Run', 'TrailRun'].includes(activity.type);
        return isRecentRun;
      });

      // Classify runs into races, hard efforts, and training runs for ratio calculation
      const { races, hardEfforts, trainingRuns } = this.classifyRuns(recentActivities);
      
      // Use ALL activities for predictions (with very minimal filtering)
      const raceActivities = recentActivities.filter(activity => {
        return activity.distance >= 500 && // At least 0.5K (very inclusive)
               activity.moving_time >= 180;   // At least 3 minutes (very inclusive)
      });
      
      // Calculate training pace statistics for calibration
      const trainingPaceStats = this.calculateTrainingPaceStats(trainingRuns);

      // Get personal bests that could serve as race times
      const personalBests = await this.getAllPersonalBests(weeksBack);
      
      // Combine race activities and PBs into race performances
      const recentRaces = [];
      
      // Add ALL qualifying activities (not just races)
      raceActivities.forEach(activity => {
        recentRaces.push({
          activityId: activity.id,
          date: activity.start_date,
          distanceMeters: activity.distance,
          time: activity.moving_time,
          pace: activity.moving_time / (activity.distance / 1000),
          type: 'activity',
          name: activity.name,
          averageHeartRate: activity.averageHeartRate || activity.average_heartrate,
          elevationGain: activity.total_elevation_gain_calculated || activity.total_elevation_gain
        });
      });

      // Add personal best segments as race equivalents
      personalBests.forEach(pb => {
        recentRaces.push({
          activityId: pb.activityId,
          date: pb.date,
          distanceMeters: pb.distanceMeters,
          time: pb.time,
          pace: pb.pace,
          type: 'segment',
          name: `${pb.distance} PB from ${pb.activityName}`,
          averageHeartRate: pb.averageHeartRate,
          elevationGain: pb.elevationGain
        });
      });

      // Sort by date (most recent first) and remove duplicates
      const uniqueRaces = this.deduplicateRaces(recentRaces)
        .sort((a, b) => new Date(b.date) - new Date(a.date));

      return {
        activities: recentActivities,
        recentRaces: uniqueRaces,
        trainingVolume: this.calculateTrainingVolume(recentActivities),
        consistency: await this.getTrainingConsistency(weeksBack),
        dataRange: {
          startDate: cutoffDate,
          endDate: new Date(),
          weeksBack
        },
        runClassification: {
          totalRuns: recentActivities.length,
          races: races.length,
          hardEfforts: hardEfforts.length,
          trainingRuns: trainingRuns.length,
          usedForPredictions: raceActivities.length
        },
        trainingPaceStats,
        raceToTrainingRatio: this.calculateRaceToTrainingRatio(races, hardEfforts, trainingRuns)
      };
    } catch (error) {
      console.error('Error getting prediction data:', error);
      throw error;
    }
  }

  /**
   * Get all personal bests for prediction analysis - OPTIMIZED VERSION
   * This does ONE Firebase query instead of 13+ separate queries
   */
  async getAllPersonalBests(weeksBack = 52) {
    try {
      const cutoffDate = new Date();
      cutoffDate.setDate(cutoffDate.getDate() - (weeksBack * 7));

      
      // Single query to get ALL segments within date range
      const querySnapshot = await getDocs(
        query(
          collection(db, 'segments'),
          where('date', '>=', cutoffDate),
          orderBy('date', 'desc')
        )
      );
      
      
      const personalBests = querySnapshot.docs.map(doc => ({
        id: doc.id,
        ...doc.data()
      }));

      return personalBests;
    } catch (error) {
      console.error('Error getting all personal bests (optimized):', error);
      // Fallback to empty array to prevent cascade failures
      return [];
    }
  }

  /**
   * Calculate training pace statistics
   */
  calculateTrainingPaceStats(trainingRuns) {
    if (trainingRuns.length === 0) return null;
    
    const paces = trainingRuns
      .filter(run => run.distance >= 1000) // At least 1K
      .map(run => (run.moving_time / 60) / (run.distance / 1000)); // min/km
    
    if (paces.length === 0) return null;
    
    paces.sort((a, b) => a - b);
    const avgPace = paces.reduce((sum, p) => sum + p, 0) / paces.length;
    const medianPace = paces[Math.floor(paces.length / 2)];
    
    return {
      averagePace: avgPace,
      medianPace: medianPace,
      fastestPace: paces[0],
      slowestPace: paces[paces.length - 1],
      paceRange: paces[paces.length - 1] - paces[0]
    };
  }
  
  /**
   * Calculate race to training ratio for adjustment factor
   */
  calculateRaceToTrainingRatio(races, hardEfforts, trainingRuns) {
    // Combine races and hard efforts for "race pace"
    const raceEfforts = [...races, ...hardEfforts];
    
    if (raceEfforts.length === 0 || trainingRuns.length === 0) {
      return 0.0; // No adjustment if we don't have both types
    }
    
    // Get average pace for race efforts vs training runs (similar distances only)
    const racePaces = raceEfforts
      .filter(r => r.distance >= 3000 && r.distance <= 25000) // 3K to 25K for fair comparison
      .map(r => (r.moving_time / 60) / (r.distance / 1000)); // min/km
    
    const trainingPaces = trainingRuns
      .filter(r => r.distance >= 3000 && r.distance <= 25000) // Same distance range
      .map(r => (r.moving_time / 60) / (r.distance / 1000));
    
    if (racePaces.length === 0 || trainingPaces.length === 0) {
      return 0.0; // No adjustment if insufficient data
    }
    
    // Use median to avoid outliers
    racePaces.sort((a, b) => a - b);
    trainingPaces.sort((a, b) => a - b);
    
    const medianRacePace = racePaces[Math.floor(racePaces.length / 2)];
    const medianTrainingPace = trainingPaces[Math.floor(trainingPaces.length / 2)];
    
    // Calculate how much faster races are than training runs
    // If race pace is faster (lower time), this will be negative (good for time prediction)
    const improvement = (medianTrainingPace - medianRacePace) / medianTrainingPace;
    
    // Typical improvement is 5-15% (0.05-0.15)
    // Bound to reasonable limits and return as time improvement
    return Math.max(0.0, Math.min(0.20, improvement));
  }
  
  /**
   * Remove duplicate race performances
   */
  deduplicateRaces(races) {
    const seen = new Set();
    return races.filter(race => {
      const key = `${race.activityId}-${race.distanceMeters}`;
      if (seen.has(key)) {
        return false;
      }
      seen.add(key);
      return true;
    });
  }

  /**
   * Calculate training volume metrics
   */
  calculateTrainingVolume(activities) {
    const now = new Date();
    const volumes = {
      week1: 0,
      week2: 0,
      week3: 0,
      week4: 0,
      total: 0
    };

    activities.forEach(activity => {
      const daysSince = (now - new Date(activity.start_date)) / (1000 * 60 * 60 * 24);
      volumes.total += activity.distance;
      
      if (daysSince <= 7) volumes.week1 += activity.distance;
      else if (daysSince <= 14) volumes.week2 += activity.distance;
      else if (daysSince <= 21) volumes.week3 += activity.distance;
      else if (daysSince <= 28) volumes.week4 += activity.distance;
    });

    return {
      ...volumes,
      weeklyAverage: volumes.total / 4,
      consistency: this.calculateVolumeConsistency([
        volumes.week1, volumes.week2, volumes.week3, volumes.week4
      ])
    };
  }

  /**
   * Calculate volume consistency from weekly volumes
   */
  calculateVolumeConsistency(weeklyVolumes) {
    if (weeklyVolumes.length < 2) return 0;
    
    const mean = weeklyVolumes.reduce((sum, vol) => sum + vol, 0) / weeklyVolumes.length;
    if (mean === 0) return 0;
    
    const variance = weeklyVolumes.reduce((sum, vol) => sum + Math.pow(vol - mean, 2), 0) / weeklyVolumes.length;
    const cv = Math.sqrt(variance) / mean; // Coefficient of variation
    
    return Math.max(0, Math.min(1, 1 - cv)); // Convert to 0-1 scale
  }

  /**
   * Get training consistency metrics
   */
  async getTrainingConsistency(weeksBack = 52) {
    try {
      const activities = await this.getActivities();
      const cutoffDate = new Date();
      cutoffDate.setDate(cutoffDate.getDate() - (weeksBack * 7));

      const recentActivities = activities.filter(activity => {
        const activityDate = new Date(activity.start_date);
        return activityDate >= cutoffDate && activity.type && ['Run', 'TrailRun'].includes(activity.type);
      });

      // Group activities by week
      const weeklyData = {};
      recentActivities.forEach(activity => {
        const week = this.getWeekKey(new Date(activity.start_date));
        if (!weeklyData[week]) {
          weeklyData[week] = { runs: 0, distance: 0, time: 0 };
        }
        weeklyData[week].runs++;
        weeklyData[week].distance += activity.distance;
        weeklyData[week].time += activity.moving_time;
      });

      const weeks = Object.values(weeklyData);
      
      return {
        averageRunsPerWeek: weeks.reduce((sum, w) => sum + w.runs, 0) / Math.max(1, weeks.length),
        averageDistancePerWeek: weeks.reduce((sum, w) => sum + w.distance, 0) / Math.max(1, weeks.length),
        consistencyScore: this.calculateConsistencyScore(weeks),
        activeWeeks: weeks.length,
        totalWeeks: weeksBack
      };
    } catch (error) {
      console.error('Error getting training consistency:', error);
      return {
        averageRunsPerWeek: 0,
        averageDistancePerWeek: 0,
        consistencyScore: 0,
        activeWeeks: 0,
        totalWeeks: weeksBack
      };
    }
  }

  /**
   * Calculate consistency score from weekly training data
   */
  calculateConsistencyScore(weeklyData) {
    if (weeklyData.length < 4) return 0;

    const distances = weeklyData.map(w => w.distance);
    const runs = weeklyData.map(w => w.runs);

    // Calculate coefficient of variation for both distance and run frequency
    const distanceCV = this.coefficientOfVariation(distances);
    const runsCV = this.coefficientOfVariation(runs);

    // Lower CV = higher consistency
    const distanceConsistency = Math.max(0, 1 - distanceCV);
    const runsConsistency = Math.max(0, 1 - runsCV);

    // Weight distance consistency more heavily
    return (distanceConsistency * 0.7 + runsConsistency * 0.3);
  }

  /**
   * Calculate coefficient of variation
   */
  coefficientOfVariation(values) {
    if (values.length === 0) return 1;
    
    const mean = values.reduce((sum, val) => sum + val, 0) / values.length;
    if (mean === 0) return 1;
    
    const variance = values.reduce((sum, val) => sum + Math.pow(val - mean, 2), 0) / values.length;
    return Math.sqrt(variance) / mean;
  }

  /**
   * Get distance-specific experience
   */
  async getDistanceExperience(targetDistance) {
    try {
      const personalBests = await this.getAllPersonalBests(52); // Look back 1 year
      
      // Count experiences at similar distances (50%-150% of target)
      const similarExperiences = personalBests.filter(pb => {
        const ratio = targetDistance / pb.distanceMeters;
        return ratio >= 0.5 && ratio <= 1.5;
      });

      const exactExperiences = personalBests.filter(pb => 
        Math.abs(pb.distanceMeters - targetDistance) < targetDistance * 0.1
      );

      return {
        total: similarExperiences.length,
        exact: exactExperiences.length,
        score: Math.min(1, similarExperiences.length / 5), // Max score at 5+ experiences
        mostRecent: similarExperiences.length > 0 ? 
          Math.max(...similarExperiences.map(pb => new Date(pb.date))) : null
      };
    } catch (error) {
      console.error('Error getting distance experience:', error);
      return { total: 0, exact: 0, score: 0, mostRecent: null };
    }
  }

  /**
   * Get recent form trend analysis
   */
  async getRecentFormTrend(weeksBack = 6) {
    try {
      const activities = await this.getActivities();
      const cutoffDate = new Date();
      cutoffDate.setDate(cutoffDate.getDate() - (weeksBack * 7));

      const recentActivities = activities.filter(activity => {
        const activityDate = new Date(activity.start_date);
        return activityDate >= cutoffDate && 
               ['Run', 'TrailRun'].includes(activity.type) &&
               activity.distance >= 3000; // Focus on meaningful distances
      });

      if (recentActivities.length < 4) {
        return { trend: 'insufficient_data', score: 0, confidence: 0 };
      }

      // Sort by date and calculate pace trends
      const sortedActivities = recentActivities
        .sort((a, b) => new Date(a.start_date) - new Date(b.start_date));

      const paces = sortedActivities.map(activity => 
        activity.moving_time / (activity.distance / 1000) // seconds per km
      );

      // Calculate trend using linear regression
      const trend = this.calculateTrend(paces);
      
      return {
        trend: trend.slope < -1 ? 'improving' : trend.slope > 1 ? 'declining' : 'stable',
        score: -trend.slope / 10, // Negative slope = improvement
        confidence: trend.r2,
        paceChange: trend.slope,
        sampleSize: paces.length
      };
    } catch (error) {
      console.error('Error getting recent form trend:', error);
      return { trend: 'unknown', score: 0, confidence: 0 };
    }
  }

  /**
   * Calculate linear trend from data points
   */
  calculateTrend(values) {
    const n = values.length;
    if (n < 2) return { slope: 0, r2: 0 };

    const x = values.map((_, i) => i);
    const xMean = x.reduce((sum, val) => sum + val, 0) / n;
    const yMean = values.reduce((sum, val) => sum + val, 0) / n;

    let numerator = 0;
    let denominator = 0;
    let ssTotal = 0;

    for (let i = 0; i < n; i++) {
      const xDiff = x[i] - xMean;
      const yDiff = values[i] - yMean;
      numerator += xDiff * yDiff;
      denominator += xDiff * xDiff;
      ssTotal += yDiff * yDiff;
    }

    const slope = denominator === 0 ? 0 : numerator / denominator;
    const intercept = yMean - slope * xMean;

    // Calculate R²
    let ssRes = 0;
    for (let i = 0; i < n; i++) {
      const predicted = slope * x[i] + intercept;
      ssRes += Math.pow(values[i] - predicted, 2);
    }

    const r2 = ssTotal === 0 ? 0 : 1 - (ssRes / ssTotal);

    return { slope, intercept, r2: Math.max(0, r2) };
  }

  /**
   * Get week key for grouping activities
   */
  getWeekKey(date) {
    const year = date.getFullYear();
    const week = Math.floor((date - new Date(year, 0, 1)) / (7 * 24 * 60 * 60 * 1000));
    return `${year}-W${week}`;
  }

  /**
   * Save training plan to Firebase
   */
  async saveTrainingPlan(userId, planId, plan) {
    try {
      const planRef = doc(db, 'users', userId, 'trainingPlans', planId);
      await setDoc(planRef, {
        ...plan,
        updatedAt: new Date().toISOString()
      });
    } catch (error) {
      console.error('Error saving training plan:', error);
      throw error;
    }
  }

  /**
   * Get the latest training plan from Firebase
   */
  async getTrainingPlan(userId) {
    try {
      const plansRef = collection(db, 'users', userId, 'trainingPlans');
      const q = query(plansRef, orderBy('updatedAt', 'desc'), limit(1));
      const querySnapshot = await getDocs(q);
      
      if (!querySnapshot.empty) {
        const doc = querySnapshot.docs[0];
        return { id: doc.id, ...doc.data() };
      }
      return null;
    } catch (error) {
      console.error('Error getting training plan:', error);
      return null;
    }
  }

  /**
   * Delete training plan from Firebase
   */
  async deleteTrainingPlan(userId) {
    try {
      const plan = await this.getTrainingPlan(userId);
      if (plan && plan.id) {
        const planRef = doc(db, 'users', userId, 'trainingPlans', plan.id);
        await deleteDoc(planRef);
      }
    } catch (error) {
      console.error('Error deleting training plan:', error);
      throw error;
    }
  }

  /**
   * Generate and store homepage summary data
   */
  async generateHomepageSummary() {
    try {
      // Get all activities
      const activities = await this.getActivities();
      const runActivities = activities.filter(activity => 
        activity.type && ['Run', 'TrailRun', 'VirtualRun'].includes(activity.type)
      );

      // Calculate totals
      const totalStats = {
        totalDistance: runActivities.reduce((sum, activity) => sum + (activity.distance || 0), 0) / 1000,
        totalTime: runActivities.reduce((sum, activity) => sum + (activity.moving_time || 0), 0),
        totalRuns: runActivities.length,
        lastUpdated: new Date().toISOString()
      };

      // Get key PBs for homepage (5K, 10K, Half, Marathon)
      const keyDistances = ['5K', '10K', '21.1K', '42.2K'];
      const keyPBs = {};
      
      for (const distance of keyDistances) {
        try {
          const pbs = await this.getPersonalBests(distance, 'all-time');
          keyPBs[distance] = pbs.length > 0 ? pbs[0] : null;
        } catch (error) {
          console.error(`Error loading PB for ${distance}:`, error);
          keyPBs[distance] = null;
        }
      }

      // Store in Firebase using existing activities collection
      const summaryData = {
        totalStats,
        keyPBs,
        generatedAt: new Date().toISOString(),
        type: 'homepage_summary' // Special marker
      };

      await setDoc(doc(db, 'activities', 'homepage_summary'), summaryData);
      return summaryData;
    } catch (error) {
      console.error('Error generating homepage summary:', error);
      throw error;
    }
  }

  /**
   * Get homepage summary data
   */
  async getHomepageSummary() {
    try {
      const summaryDoc = await getDoc(doc(db, 'activities', 'homepage_summary'));
      if (summaryDoc.exists()) {
        return summaryDoc.data();
      }
      
      // If no summary exists, generate it
      return await this.generateHomepageSummary();
    } catch (error) {
      console.error('Error getting homepage summary:', error);
      throw error;
    }
  }

  /**
   * Store predictions data
   */
  async storePredictions(predictionsData) {
    try {
      const predictionDoc = {
        ...predictionsData,
        storedAt: new Date().toISOString(),
        type: 'predictions_data' // Special marker
      };
      
      await setDoc(doc(db, 'segments', 'predictions_summary'), predictionDoc);
      return predictionDoc;
    } catch (error) {
      console.error('Error storing predictions:', error);
      throw error;
    }
  }

  /**
   * Get stored predictions data
   */
  async getStoredPredictions() {
    try {
      const predictionDoc = await getDoc(doc(db, 'segments', 'predictions_summary'));
      if (predictionDoc.exists()) {
        return predictionDoc.data();
      }
      return null;
    } catch (error) {
      console.error('Error getting stored predictions:', error);
      throw error;
    }
  }

  /**
   * Get running stats summary (optimized for homepage)
   */
  async getRunningStatsSummary() {
    try {
      return await this.getCachedQuery('running_stats_summary', async () => {
        const activities = await this.getActivities();
        const runActivities = activities.filter(activity => 
          activity.type && ['Run', 'TrailRun', 'VirtualRun'].includes(activity.type)
        );
        
        return {
          totalDistance: runActivities.reduce((sum, activity) => sum + (activity.distance || 0), 0) / 1000,
          totalTime: runActivities.reduce((sum, activity) => sum + (activity.moving_time || 0), 0),
          totalRuns: runActivities.length
        };
      });
    } catch (error) {
      console.error('Error getting running stats:', error);
      return { totalDistance: 0, totalTime: 0, totalRuns: 0 };
    }
  }

  /**
   * Get user ID for data storage (simplified approach)
   */
  getUserId() {
    // Single-user app (no login): use a fixed key so saved courses and training
    // plans are consistent across devices.
    return 'default';
  }

  /**
   * AI settings: which provider to use, plus the heart-rate parameters the
   * Cloud Functions need for training-load maths.
   *
   * These live in Firestore rather than localStorage because the functions have
   * to read them — localStorage exists only in the browser.
   */
  async getAiSettings() {
    try {
      const snapshot = await getDoc(doc(db, 'users', this.getUserId(), 'settings', 'ai'));
      return snapshot.exists() ? snapshot.data() : {};
    } catch (error) {
      console.error('Error loading AI settings:', error);
      return {};
    }
  }

  async saveAiSettings(settings) {
    try {
      await setDoc(doc(db, 'users', this.getUserId(), 'settings', 'ai'), settings, { merge: true });
    } catch (error) {
      console.error('Error saving AI settings:', error);
      throw error;
    }
  }

  /**
   * Month-to-date LLM spend for the signed-in account.
   *
   * Records are written server-side and are readable only by their owner, so
   * this returns zeroes rather than failing when nobody is signed in.
   */
  async getAiUsageSummary(userId) {
    if (!userId) return { calls: 0, costUsd: 0, inputTokens: 0, outputTokens: 0, byProvider: {} };

    try {
      const monthStart = new Date();
      monthStart.setDate(1);
      monthStart.setHours(0, 0, 0, 0);

      const snapshot = await getDocs(
        query(
          collection(db, 'aiUsage'),
          where('userId', '==', userId),
          where('createdAt', '>=', monthStart),
          orderBy('createdAt', 'desc'),
          limit(500)
        )
      );

      return snapshot.docs.reduce(
        (summary, docSnap) => {
          const record = docSnap.data();
          const provider = record.provider || 'unknown';
          summary.calls += 1;
          summary.costUsd += record.estimatedCostUsd || 0;
          summary.inputTokens += record.inputTokens || 0;
          summary.outputTokens += record.outputTokens || 0;
          summary.byProvider[provider] = (summary.byProvider[provider] || 0) + (record.estimatedCostUsd || 0);
          return summary;
        },
        { calls: 0, costUsd: 0, inputTokens: 0, outputTokens: 0, byProvider: {} }
      );
    } catch (error) {
      console.error('Error loading AI usage summary:', error);
      return { calls: 0, costUsd: 0, inputTokens: 0, outputTokens: 0, byProvider: {}, error: true };
    }
  }

  /**
   * Save course predictions to Firebase
   */
  async saveCourses(courses) {
    try {
      const userId = this.getUserId();

      await setDoc(doc(db, 'users', userId, 'data', 'saved_courses'), {
        courses: courses,
        updatedAt: new Date().toISOString()
      });

      // Courses saved successfully
    } catch (error) {
      console.error('Error saving courses:', error);
      throw error;
    }
  }

  /**
   * Get saved courses from Firebase
   */
  async getSavedCourses() {
    try {
      const userId = this.getUserId();

      const coursesDoc = await getDoc(doc(db, 'users', userId, 'data', 'saved_courses'));
      if (coursesDoc.exists()) {
        return coursesDoc.data().courses || [];
      }
      return [];
    } catch (error) {
      console.error('Error getting saved courses:', error);
      return [];
    }
  }

  /**
   * Helper method to fix specific activities by name or date
   */
  async reprocessActivityByNameAndDate(activityName, targetDate = null) {
    try {
      const activities = await this.getActivities();
      const matchingActivities = activities.filter(activity => {
        const nameMatches = activity.name?.toLowerCase().includes(activityName.toLowerCase());

        if (!nameMatches) return false;

        if (targetDate) {
          const activityDate = new Date(activity.start_date);
          const target = new Date(targetDate);
          return activityDate.toDateString() === target.toDateString();
        }

        return true;
      });

      console.log(`Found ${matchingActivities.length} activities matching "${activityName}"${targetDate ? ` on ${targetDate}` : ''}`);

      for (const activity of matchingActivities) {
        console.log(`Reprocessing activity: ${activity.name} (${activity.id}) from ${activity.start_date}`);
        await this.processActivityForSegments(activity);
      }

      return matchingActivities.length;
    } catch (error) {
      console.error('Error reprocessing activity by name:', error);
      throw error;
    }
  }
}

const firebaseService = new FirebaseService();

// Make firebaseService available globally for debugging
if (typeof window !== 'undefined') {
  window.firebaseService = firebaseService;
}

export default firebaseService;