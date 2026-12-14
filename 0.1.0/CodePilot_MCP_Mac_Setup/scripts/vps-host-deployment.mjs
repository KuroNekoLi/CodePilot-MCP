// Unified entry for the existing, protected GitHub deployment workflows.
// Does not access VPS credentials or run host commands.
import {spawnSync} from "node:child_process";
const repository="KuroNekoLi/CodePilot-MCP";
const services=Object.freeze({
 coordinator:Object.freeze({workflow:"coordinator-cicd.yml",scope:"GLOBAL",environment:"coordinator-production",mode:"EXISTING_CI",rollback:"OWNER_REVIEW_OR_EXISTING_AUTOMATIC_ROLLBACK"}),
 publisher:Object.freeze({workflow:"publisher-cicd.yml",scope:"PUBLISHER",environment:"coordinator-production",mode:"EXISTING_CI",rollback:"EXISTING_RECEIPT_BACKED_WORKFLOW"}),
 "muse-vps":Object.freeze({workflow:null,scope:null,environment:null,mode:"OWNER_PROVISIONING_REQUIRED",rollback:"NOT_PROVISIONED"}),
});
const run=(args)=>{
 const r=spawnSync("gh",args,{encoding:"utf8",windowsHide:true,timeout:30000,maxBuffer:1024*1024,stdio:["ignore","pipe","ignore"],env:{...process.env,GH_PROMPT_DISABLED:"1"}});
 if(r.error||r.status!==0)throw Error("GITHUB_OPERATION_UNAVAILABLE");
 return r.stdout.trim();
};
const mainRevision=()=>{
 const value=run(["api","repos/"+repository+"/git/ref/heads/main","--jq",".object.sha"]);
 if(!/^[0-9a-f]{40}$/.test(value))throw Error("MAIN_REVISION_UNVERIFIED");
 return value;
};
const listRuns=service=>JSON.parse(run(["run","list","--repo",repository,"--workflow",service.workflow,"--branch","main","--limit","10","--json","databaseId,status,conclusion,headSha,event,url"]));
function select(name){
 if(!Object.hasOwn(services,name))throw Error("UNKNOWN_SERVICE");
 return services[name];
}
function output(value){console.log(JSON.stringify(value,null,2));}
try{
 const [operation="catalog",name,...rest]=process.argv.slice(2);
 if(operation==="catalog"&&!name){
  output({schema:1,repository,services,notes:["Only existing protected workflows are supported.","No host installation, new privileges, or arbitrary commands."]});
 }else if(operation==="status"&&name&&!rest.length){
  const service=select(name);
  output({service:name,...service,main_revision:mainRevision(),runs:service.workflow?listRuns(service):[],live_host_verified:false,notes:["Workflow success alone is not production readback.","Check deployment job and receipt, then the existing read-only VPS status."]});
 }else if(operation==="request"&&name&&rest.length===1&&rest[0]==="--latest-main"){
  const service=select(name);
  if(!service.workflow)throw Error("SERVICE_NOT_AUTHORIZED_FOR_CI_DEPLOYMENT");
  const observed=mainRevision();
  if(listRuns(service).some(r=>r.status!=="completed"))throw Error("EXISTING_WORKFLOW_ACTIVE");
  if(mainRevision()!==observed)throw Error("MAIN_CHANGED_REVIEW_REQUIRED");
  // Dispatch only the existing fixed workflow. GitHub environment rules and
  // deployment checks remain authoritative. The request targets latest main,
  // not an atomically pinned SHA; concurrent main changes are possible.
  run(["workflow","run",service.workflow,"--repo",repository,"--ref","main","-f","deploy=true"]);
  output({service:name,state:"WORKFLOW_REQUESTED",observed_main:observed,target:"latest main",workflow:service.workflow,environment:service.environment,production_verified:false,actions:"https://github.com/"+repository+"/actions"});
 }else throw Error("USAGE_CATALOG_STATUS_OR_REQUEST_LATEST_MAIN");
}catch(e){
 console.error(e instanceof Error&&/^[A-Z0-9_]+$/.test(e.message)?e.message:"DEPLOYMENT_REQUEST_REVIEW_REQUIRED");
 process.exitCode=1;
}
