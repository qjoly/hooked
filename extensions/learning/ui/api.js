import { jget, jpost } from '@hooked/ext/ui';

export const getLearning = () => jget('/api/learning');
export const getLearnedSkill = (name) => jget('/api/learning?name=' + encodeURIComponent(name));
export const learningOp = (op, extra) => jpost('/api/learning', { op, ...extra });
