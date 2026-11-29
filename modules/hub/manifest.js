export default {
  id: 'hub',
  label: 'Machines',
  icon: 'monitor',
  // Place among the navigation tabs (src/lib/nav.js), and the colour of the active tab.
  order: 110,
  tint: 'var(--info)',
  page: 'machines',
  // Hidden, stopped and 404 while this feature flag is off (modules/index.js: moduleActive).
  flag: 'multiMachine',
  description: 'A hub for other hooked instances: their sessions in the list, their state on the Machines page.',
};
