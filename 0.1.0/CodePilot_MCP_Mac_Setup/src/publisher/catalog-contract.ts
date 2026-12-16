import { commandDigest } from "../coordinator/schedule-policy.js";

export const CATALOG_PROTOCOL_3 = Object.freeze({
  version:3,
  binding:"i04-publication-pointer-v1",
  authority:"synthetic-read-only-v3",
  maxEvidenceAgeMs:30_000,
});
// The reservation pins the contract. Observation binds the actual Catalog generation/revision.
export const CATALOG_PROTOCOL_3_DIGEST=commandDigest(CATALOG_PROTOCOL_3);
