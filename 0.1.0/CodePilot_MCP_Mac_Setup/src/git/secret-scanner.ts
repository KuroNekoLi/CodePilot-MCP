// Compatibility facade: existing tool validation and policy remain unchanged.
export {hasSecretText,inspectSecretText} from './credential-detector.js';
export {hasSecretDiff,inspectSecretDiff} from './git-secret-detector.js';
export {classifySecretReview} from './secret-risk-classifier.js';
