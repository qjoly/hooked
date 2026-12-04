// Review filters (contributes.reviewFilter, docs/extensions.md): toggles that extensions add to the
// Review lens's file rail. A filter switched on hides the changed files whose path matches one of
// its patterns. Hide tests is one.

export function reviewFilters(extensionList) {
  return extensionList.filter((e) => e.active).flatMap((e) => (e.reviewFilter || []).map((f) => ({
    key: e.id + ':' + f.id, // names the persisted on/off state across extensions
    label: f.label,
    title: f.title || '',
    patterns: [].concat(f.match).map((m) => new RegExp(m)),
  })));
}

// A file inside the project is matched on its path from there, so a project that lives under a
// `tests/` folder does not have every file hidden. A file outside it is matched on its full path.
export function filterMatches(filter, file, project = '') {
  const root = project ? project.replace(/\/+$/, '') + '/' : '';
  const rel = root && file.startsWith(root) ? file.slice(root.length) : file;
  return filter.patterns.some((re) => re.test(rel));
}
