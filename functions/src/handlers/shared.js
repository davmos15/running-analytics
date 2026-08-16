const { planDocumentOwner } = require('../config');
const { DEFAULT_HR_SETTINGS } = require('../context/metrics');
const { HARD_TYPES } = require('../ai/schemas');

/**
 * Settings live in one document the Settings page mirrors from localStorage:
 * the provider preference and the heart-rate parameters the load maths needs.
 */
async function loadSettings(db, owner = planDocumentOwner()) {
  try {
    const snapshot = await db.collection('users').doc(owner).collection('settings').doc('ai').get();
    const data = snapshot.exists ? snapshot.data() : {};
    return {
      aiProvider: data.aiProvider || null,
      hrSettings: {
        restingHR: Number(data.restingHR) || DEFAULT_HR_SETTINGS.restingHR,
        maxHR: Number(data.maxHR) || DEFAULT_HR_SETTINGS.maxHR,
        gender: data.gender === 'female' ? 'female' : 'male'
      }
    };
  } catch (err) {
    console.error('[settings] failed to load AI settings, using defaults', err);
    return { aiProvider: null, hrSettings: DEFAULT_HR_SETTINGS };
  }
}

/** The most recently updated plan, matching what the client loads. */
async function loadLatestPlan(db, owner = planDocumentOwner()) {
  try {
    const snapshot = await db
      .collection('users')
      .doc(owner)
      .collection('trainingPlans')
      .orderBy('updatedAt', 'desc')
      .limit(1)
      .get();

    if (snapshot.empty) return null;
    const doc = snapshot.docs[0];
    return { id: doc.id, ...doc.data() };
  } catch (err) {
    console.error('[plan] failed to load the current plan', err);
    return null;
  }
}

/**
 * Which of the immediate neighbours already hold a hard session.
 *
 * A long run counts as hard when it is more than a quarter of its own week's
 * volume, which is the rule the coaching prompt states.
 */
function adjacentHardDays(surroundingDays = []) {
  const focusIndex = surroundingDays.findIndex((d) => d.isFocus);
  if (focusIndex === -1) return [];

  return [surroundingDays[focusIndex - 1], surroundingDays[focusIndex + 1]]
    .filter((day) => day && day.type)
    .filter((day) => {
      if (HARD_TYPES.has(day.type)) return true;
      return day.type === 'Long Run' && day.weekTotalKm > 0 && day.distance > day.weekTotalKm * 0.25;
    })
    .map((day) => day.day);
}

module.exports = { loadSettings, loadLatestPlan, adjacentHardDays };
