import { jget, jpost } from '#lib/api.js';

export const getLearning = () => jget('/api/learning');
export const getLearnedSkill = (name) => jget('/api/learning?name=' + encodeURIComponent(name));
export const learningOp = (op, extra) => jpost('/api/learning', { op, ...extra });
