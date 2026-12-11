// Source references are namespaced so the existing memory lifecycle and DB remain compatible.
// Historical evidence integrity is not an attestation of current implementation.
export const ENGINEERING_HISTORY_PREFIX = "engineering-history-v1:";
export const ENGINEERING_LINK_PREFIX = "engineering-link-v1:";
export function isEngineeringHistory(ref: string) { return ref.startsWith(ENGINEERING_HISTORY_PREFIX); }
export function isEngineeringLink(ref: string) { return ref.startsWith(ENGINEERING_LINK_PREFIX); }
export function isEngineeringLead(ref: string) { return isEngineeringHistory(ref) || isEngineeringLink(ref); }
