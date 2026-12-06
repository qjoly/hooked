/*
 * /api/skills: GET lists the skills (`?cwd=` repeatable adds those projects', `?provider=` is a
 * provider id or 'all', none = Claude Code); with `?id=`, one skill with its body and files.
 */
import { useSkillsContext, listSkills, readSkill } from './server/skills.js';

export default (ctx) => {
  useSkillsContext(ctx);
  return {
    '': {
      GET(request) {
        const url = new URL(request.url);
        const cwds = url.searchParams.getAll('cwd');
        const id = url.searchParams.get('id');
        const provider = url.searchParams.get('provider') || undefined;
        if (!id) return ctx.json(listSkills(cwds, provider));
        const skill = readSkill(id, cwds, provider);
        return skill ? ctx.json(skill) : ctx.fail(404, 'skill not found');
      },
    },
  };
};
