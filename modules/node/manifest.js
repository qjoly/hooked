export default {
  id: 'node',
  label: 'Node',
  icon: 'monitor',
  // No page: `order` only places the module in the Modules card.
  order: 120,
  // Hidden, stopped and 404 while this feature flag is off (modules/index.js: moduleActive).
  flag: 'multiMachine',
  description: 'Lets a hooked hub reach this machine: its identity at /api/node/info, and the tunnel to the hub.',
};
