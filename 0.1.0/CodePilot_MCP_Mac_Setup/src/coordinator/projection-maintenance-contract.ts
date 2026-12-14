// Configuration-only cutovers retain existing native ADMIN authority.
export const PROJECTION_REASON = "PROJECTION_CONFIG_CUTOVER";
const hex=/^[a-f0-9]{64}$/;
const digest=/^sha256:[a-f0-9]{64}$/;
const material=/^[A-Za-z0-9_-]{1,128}$/;
export type ProjectionMode="OFF"|"CANARY"|"ON";
export type ProjectionIntent={previous_sha256:string;target_sha256:string;material_id:string;publisher_image_id:string;previous_mode:ProjectionMode;target_mode:ProjectionMode;publication_id?:string;acceptance_sha256?:string};
export type ProjectionProof={config_sha256:string;mode:ProjectionMode;material_id:string;publisher_image_id:string};
export type InterruptedProjection={config_sha256:string;material_id:string;publisher_image_id:string;coordinator_mode:ProjectionMode;publisher_mode:"OFF"|"ENABLED"|"MISSING"};
type Binding={reason_code:string;reason?:string|null;scope_type?:string;scope_id?:string;target_revision?:string|null;previous_revision?:string|null};
function reject():never{throw Error("MAINTENANCE_PROJECTION_EVIDENCE_MISMATCH");}
function exactKeys(value:object,keys:string[]){return Object.keys(value).length===keys.length&&keys.every(k=>Object.hasOwn(value,k));}
const allowedTransition=(a:ProjectionMode,b:ProjectionMode)=>(a==="OFF"&&b==="CANARY")||(a==="CANARY"&&(b==="ON"||b==="OFF"));
export function projectionIntent(s:Binding):ProjectionIntent|undefined{
 if(s.reason_code!==PROJECTION_REASON)return undefined;
 if(s.scope_type!=="GLOBAL"||s.scope_id!=="GLOBAL"||typeof s.target_revision!=="string"||!digest.test(s.target_revision)||s.target_revision!==s.previous_revision||typeof s.reason!=="string")reject();
 let raw:any;try{raw=JSON.parse(s.reason);}catch{return reject();}
 const legacy=raw&&exactKeys(raw,["previous_sha256","target_sha256","material_id","publisher_image_id"]);
 const current=raw&&exactKeys(raw,["previous_sha256","target_sha256","material_id","publisher_image_id","previous_mode","target_mode"]);
 const promoted=raw&&exactKeys(raw,["previous_sha256","target_sha256","material_id","publisher_image_id","previous_mode","target_mode","publication_id","acceptance_sha256"]);
 if(!legacy&&!current&&!promoted)reject();
 const x:ProjectionIntent={...raw,previous_mode:legacy?"OFF":raw.previous_mode,target_mode:legacy?"CANARY":raw.target_mode};
 if(typeof x.previous_sha256!=="string"||!hex.test(x.previous_sha256)||typeof x.target_sha256!=="string"||!hex.test(x.target_sha256)||x.previous_sha256===x.target_sha256||
    typeof x.material_id!=="string"||!material.test(x.material_id)||typeof x.publisher_image_id!=="string"||!digest.test(x.publisher_image_id)||
    !["OFF","CANARY","ON"].includes(x.previous_mode)||!["OFF","CANARY","ON"].includes(x.target_mode)||!allowedTransition(x.previous_mode,x.target_mode))reject();
 if(x.target_mode==="ON"){
  if(!promoted||x.previous_mode!=="CANARY"||typeof x.publication_id!=="string"||!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/.test(x.publication_id)||typeof x.acceptance_sha256!=="string"||!hex.test(x.acceptance_sha256))reject();
 }else if(promoted)reject();
 return x;
}
export function projectionExpectedMode(s:Binding,side:"previous"|"target"):"OFF"|"CANARY"|"ON"|"EITHER"{
 const i=projectionIntent(s);return i?i[side==="previous"?"previous_mode":"target_mode"]:"EITHER";
}
export function verifyInterruptedProjection(s:Binding,proof:InterruptedProjection|undefined){
 const i=projectionIntent(s);if(!i){if(proof!==undefined)reject();return;}
 const validCoordinator=proof&&[i.previous_mode,i.target_mode].includes(proof.coordinator_mode);
 const allowedPublisherModes=[i.previous_mode,i.target_mode].map(mode=>mode==="OFF"?"OFF":"ENABLED");
 const validPublisher=proof&&(proof.publisher_mode==="MISSING"||allowedPublisherModes.includes(proof.publisher_mode));
 if(!proof||!exactKeys(proof,["config_sha256","material_id","publisher_image_id","coordinator_mode","publisher_mode"])||
    ![i.previous_sha256,i.target_sha256].includes(proof.config_sha256)||proof.material_id!==i.material_id||proof.publisher_image_id!==i.publisher_image_id||!validCoordinator||!validPublisher)reject();
}
export function verifyProjectionProof(s:Binding,proof:ProjectionProof|undefined,expected:ProjectionMode|"EITHER"){
 const i=projectionIntent(s);if(!i){if(proof!==undefined)reject();return;}
 if(!proof||!exactKeys(proof,["config_sha256","mode","material_id","publisher_image_id"])||proof.publisher_image_id!==i.publisher_image_id)reject();
 const side=expected==="EITHER"?undefined:(expected===i.previous_mode?"previous":expected===i.target_mode?"target":undefined);
 if(!side){if(expected!=="EITHER")reject();const matches=(candidate:"previous"|"target")=>{const mode=i[candidate==="previous"?"previous_mode":"target_mode"];return proof.mode===mode&&proof.material_id===(mode==="CANARY"?i.material_id:"")&&proof.config_sha256===i[candidate==="previous"?"previous_sha256":"target_sha256"];};if(!matches("previous")&&!matches("target"))reject();return;}
 const prefix=side==="previous"?"previous":"target",mode=i[prefix==="previous"?"previous_mode":"target_mode"];
 if(proof.mode!==mode||proof.material_id!==(mode==="CANARY"?i.material_id:"")||proof.config_sha256!==i[prefix==="previous"?"previous_sha256":"target_sha256"])reject();
}
