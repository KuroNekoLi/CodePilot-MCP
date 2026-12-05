// Called by the launcher with exactly the Gateway's CODEPILOT_DATA_DIR.
import { reserveBbcDeployment, releaseBbcDeployment } from '../dist/workflows/bbc-pipeline.js';
const [action,generation,deploymentId,...rest]=process.argv.slice(2);
if (!process.env.CODEPILOT_DATA_DIR || !generation || rest.length || !['reserve','release'].includes(action) || (action==='reserve' && deploymentId) || (action==='release' && !deploymentId)) throw new Error('BBC_DRAIN_CONTROL_ARGUMENTS_INVALID');
const result=action==='reserve' ? reserveBbcDeployment(generation) : releaseBbcDeployment(generation,deploymentId);
console.log(JSON.stringify(result));
