const provider = require('./provider');
const prompts = require('./prompts');
const schemas = require('./schemas');
const pipeline = require('./pipeline');
const errors = require('./errors');
const json = require('./json');

module.exports = {
  generate: provider.generate,
  availableProviders: provider.availableProviders,
  generateStructured: pipeline.generateStructured,

  SYSTEM_PROMPT: prompts.SYSTEM_PROMPT,
  buildWorkoutUserPrompt: prompts.buildWorkoutUserPrompt,
  buildPlanUserPrompt: prompts.buildPlanUserPrompt,
  WORKOUT_TYPES: prompts.WORKOUT_TYPES,
  DAYS: prompts.DAYS,

  workoutSchema: schemas.workoutSchema,
  planSchema: schemas.planSchema,
  normalizeWorkout: schemas.normalizeWorkout,
  normalizePlan: schemas.normalizePlan,
  makeWorkoutCheck: schemas.makeWorkoutCheck,
  makePlanCheck: schemas.makePlanCheck,
  HARD_TYPES: schemas.HARD_TYPES,

  stripFences: json.stripFences,
  parseModelJson: json.parseModelJson,

  AiRetryableError: errors.AiRetryableError,
  AiProviderError: errors.AiProviderError
};
