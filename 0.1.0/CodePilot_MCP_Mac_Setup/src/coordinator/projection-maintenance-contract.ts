// Configuration-only cutovers retain the existing native ADMIN authority.
// The commitment is stored in the existing session reason field. No new identity,
// credential, database migration or alternate maintenance admission path.
export const PROJECTION_REASON = "PROJECTION_CONFIG_CUTOVER";
const hex = /^[a-f0-9]{64}$/;
const digest = /^sha256:[a-f0-9]{64}$/;
const material = /^[A-Za-z0-9_-]{1,128}$/;

export type ProjectionIntent = {
 previous_sha256:string; target_sha256:string; material_id:string; publisher_image_id:string;
};
export type ProjectionProof = {
 config_sha256:string; mode:"OFF"|"CANARY"; material_id:string; publisher_image_id:string;
};
export type InterruptedProjection = {config_sha256:string; material_id:string; publisher_image_id:string; coordinator_mode:"OFF"|"CANARY"; publisher_mode:"OFF"|"CANARY"|"MISSING"};
type Binding = {
 reason_code:string; reason?:string|null; scope_type?:string; scope_id?:string;
 target_revision?:string|null; previous_revision?:string|null;
};

function reject():never { throw Error("MAINTENANCE_PROJECTION_EVIDENCE_MISMATCH"); }
function exactKeys(value:object,keys:string[]) {
 return Object.keys(value).length===keys.length&&keys.every(k=>Object.hasOwn(value,k));
}
export function projectionIntent(s:Binding):ProjectionIntent|undefined {
 if(s.reason_code!==PROJECTION_REASON)return undefined;
 if(s.scope_type!=="GLOBAL"||s.scope_id!=="GLOBAL"||typeof s.target_revision!=="string"||
    !digest.test(s.target_revision)||s.target_revision!==s.previous_revision||typeof s.reason!=="string")reject();
 let x:ProjectionIntent;
 try {x=JSON.parse(s.reason) as ProjectionIntent;} catch {return reject();}
 if(!x||typeof x!=="object"||!exactKeys(x,["previous_sha256","target_sha256","material_id","publisher_image_id"])||
    typeof x.previous_sha256!=="string"||!hex.test(x.previous_sha256)||
    typeof x.target_sha256!=="string"||!hex.test(x.target_sha256)||x.previous_sha256===x.target_sha256||
    typeof x.material_id!=="string"||!material.test(x.material_id)||
    typeof x.publisher_image_id!=="string"||!digest.test(x.publisher_image_id))reject();
 return x;
}
// Partial observations authorize rollback only; never accept them as a completion receipt.
export function verifyInterruptedProjection(s:Binding,proof:InterruptedProjection|undefined) {
 const i=projectionIntent(s);
 if(!i||!proof||!exactKeys(proof,["config_sha256","material_id","publisher_image_id","coordinator_mode","publisher_mode"])||
    ![i.previous_sha256,i.target_sha256].includes(proof.config_sha256)||proof.material_id!==i.material_id||proof.publisher_image_id!==i.publisher_image_id||
    !["OFF","CANARY"].includes(proof.coordinator_mode)||!["OFF","CANARY","MISSING"].includes(proof.publisher_mode))reject();
}
export function verifyProjectionProof(s:Binding,proof:ProjectionProof|undefined,expected:"OFF"|"CANARY"|"EITHER") {
 const i=projectionIntent(s);
 if(!i){if(proof!==undefined)reject();return;}
 if(!proof||!exactKeys(proof,["config_sha256","mode","material_id","publisher_image_id"])||
    proof.publisher_image_id!==i.publisher_image_id)reject();
 const off=proof.mode==="OFF"&&proof.material_id===""&&proof.config_sha256===i.previous_sha256;
 const canary=proof.mode==="CANARY"&&proof.material_id===i.material_id&&proof.config_sha256===i.target_sha256;
 if(!(expected==="OFF"?off:expected==="CANARY"?canary:off||canary))reject();
}
