export default {
  id: 'che',
  label: 'Workspaces',
  icon: 'package',
  // Place among the navigation tabs (src/lib/nav.js): next to Machines (hub, 110).
  order: 112,
  tint: 'var(--warn)',
  page: 'workspaces',
  // Hidden, stopped and 404 while this feature flag is off (modules/index.js: moduleActive).
  flag: 'cheWorkspaces',
  description: 'Sessions in fresh Eclipse Che workspaces on Kubernetes, attached to this hub as ephemeral machines.',
};
