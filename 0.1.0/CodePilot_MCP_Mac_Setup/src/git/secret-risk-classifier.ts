import {inspectSecretText} from './credential-detector.js';
import {inspectSecretDiff} from './git-secret-detector.js';

// Separate detection confidence from the existing enforcement decision.
// A historical finding is not an automatic permission to publish or display a diff.
export function classifySecretReview(previous:string,proposed:string,diff:string,path:string){
 const before=inspectSecretText(previous,path),after=inspectSecretText(proposed,path),changes=inspectSecretDiff(diff,path);
 const strongFinding=changes.raw_signature||[before.rule,after.rule,...changes.old_rules,...changes.new_rules,...changes.other_rules].includes("KNOWN_FORMAT");
 const historical=before.blocked&&!after.blocked&&changes.new_rules.length===0&&changes.other_rules.length===0;
 const blocked=before.blocked||after.blocked||changes.blocked;
 return {
  schema_version:2,
  risk:strongFinding?"HIGH_CONFIDENCE":blocked?"REVIEW_REQUIRED":"CLEAR",
  scope:after.blocked||changes.new_rules.length?"PROPOSED_CONTENT":historical?"HISTORICAL_ONLY":blocked?"DIFF_OR_UNCLASSIFIED":"NONE",
  previous:before,proposed:after,diff:changes,
  decision:blocked?"BLOCKED":"CLEAR",
  next_action:strongFinding?"LOCAL_SECURITY_REVIEW_AND_ROTATION_IF_EXPOSED":historical?"LOCAL_OWNER_HISTORICAL_REVIEW":blocked?"REVIEW_PROPOSED_CONTENT":"NORMAL_GIT_REVIEW",
  authorization_granted:false
 } as const;
}
