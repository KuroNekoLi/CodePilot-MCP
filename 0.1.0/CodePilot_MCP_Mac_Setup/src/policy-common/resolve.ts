/** A shared resolver for optional audit and additional development preferences.
 * It is not used by execution authorization, credential validation or integrity gates.
 */
export type PreferenceMode = "enabled" | "disabled";
export type ResolvedPreference = { enabled: boolean; source: "global" | "project" };
export function resolvePreference(globalEnabled:boolean, override:PreferenceMode|undefined):ResolvedPreference {
  return {enabled:override===undefined?globalEnabled:override==="enabled",source:override===undefined?"global":"project"};
}
