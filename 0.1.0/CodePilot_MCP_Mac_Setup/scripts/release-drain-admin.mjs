import { spawnSync } from 'node:child_process';
import { isAbsolute } from 'node:path';

// Existing owner-authorized SSH identity; the Admin credential never leaves the VPS.
const script = `set -eu
sudo -n docker exec migration-workflow-coordinator-production node -e 'const t=process.env.WORKFLOW_COORDINATOR_ADMIN_TOKEN;if(!t)process.exit(21);fetch("http://127.0.0.1:8090/api/v1/admin/maintenance",{headers:{"x-coordinator-admin-token":t}}).then(async r=>{if(!r.ok)process.exit(22);console.log(JSON.stringify(await r.json()))}).catch(()=>process.exit(23))'
`;

export function readReleaseAdminDrain(env=process.env, spawn=spawnSync) {
  const target=env.CODEPILOT_RELEASE_DRAIN_SSH_TARGET;
  const identity=env.CODEPILOT_RELEASE_DRAIN_SSH_IDENTITY;
  const generation=env.CODEPILOT_RELEASE_DRAIN_GENERATION;
  if (target===undefined && identity===undefined && generation===undefined) return undefined;
  if (!/^[a-z_][a-z0-9_-]*@[A-Za-z0-9][A-Za-z0-9.-]*$/.test(target??'') ||
      typeof identity!=='string' || !isAbsolute(identity) ||
      !/^[a-f0-9-]{36}$/.test(generation??''))
    throw Error('BBC_RELEASE_ADMIN_SSH_CONFIG_INVALID');
  const result=spawn('ssh',['-T','-o','BatchMode=yes','-o','StrictHostKeyChecking=yes','-o','ConnectTimeout=8','-o','IdentitiesOnly=yes','-i',identity,target,'bash -s'],{
    input:script,encoding:'utf8',timeout:20000,maxBuffer:65536,windowsHide:true
  });
  if(result.error||result.status!==0)throw Error('BBC_RELEASE_ADMIN_DRAIN_UNAVAILABLE');
  try { return {snapshot:JSON.parse(result.stdout),generation}; }
  catch { throw Error('BBC_RELEASE_ADMIN_DRAIN_INVALID'); }
}
