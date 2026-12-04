// Feature flags (settings.featureFlags, the list is FEATURE_FLAGS in server/settings.js): opt-in UI
// under test, off unless the settings say exactly `true`. Pure, shared by the server and the page.
export function flagOn(settings, name) {
  return !!name && settings?.featureFlags?.[name] === true;
}
