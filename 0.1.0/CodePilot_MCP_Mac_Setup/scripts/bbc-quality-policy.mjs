// Worker-side evidence record checker; does not authorize a Coordinator transition.
import {readFileSync} from "node:fs";
import {assessBbcQualityPolicyV2} from "../dist/workflows/bbc-quality.js";
try {
  if (process.argv.length !== 3) throw new Error("Usage: node scripts/bbc-quality-policy.mjs <decision.json>");
  const record = JSON.parse(readFileSync(process.argv[2], "utf8").replace(/^\uFEFF/, ""));
  const result = assessBbcQualityPolicyV2(record);
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = result.decision === "SEMANTIC_ACCEPTED" ? 0 : 2;
} catch (error) {
  console.error(String(error));
  process.exitCode = 2;
}
