'use strict';
// This file is installed as runtime.cjs in the immutable projection bundle.
// It is not a callable, and no client request supplies credential paths.
const fs=require('node:fs');
const path=require('node:path');
const {pathToFileURL}=require('node:url');
const {initializeApp,applicationDefault}=require('firebase-admin/app');
const {getFirestore}=require('firebase-admin/firestore');
const {getStorage}=require('firebase-admin/storage');
const {createPrivateProjection}=require('./content-private-projection.cjs');
const fail=code=>{throw Error(code);};
const id=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(v);
async function verifyRuntime(){
 const builder=path.join(__dirname,'builder','publisher','content-candidate.js');
 if(!fs.existsSync(builder)||fs.lstatSync(builder).isSymbolicLink())fail('CONTENT_PROJECTION_BUILDER_MISSING');
 const mod=await import(pathToFileURL(builder).href);
 if(typeof mod.prepareContentCandidate!=='function')fail('CONTENT_PROJECTION_BUILDER_INVALID');
 return {contractVersion:1};
}
function validateCredential(config,value){
 const expected='elp-content-projection@'+config.project+'.iam.gserviceaccount.com';
 if(config.serviceAccountEmail!==expected)fail('CONTENT_PROJECTION_DEDICATED_IDENTITY_REQUIRED');
 if(value.type==='service_account'){
  if(value.client_email!==expected||value.project_id!==config.project||typeof value.private_key!=='string')fail('CONTENT_PROJECTION_CREDENTIAL_MISMATCH');
 }else if(value.type==='external_account'){
  const url='https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/'+expected+':generateAccessToken';
  if(value.service_account_impersonation_url!==url)fail('CONTENT_PROJECTION_CREDENTIAL_MISMATCH');
 }else fail('CONTENT_PROJECTION_CREDENTIAL_TYPE');
}
async function createRuntime(config){
 await verifyRuntime();
 if(!/^[a-z][a-z0-9-]{4,29}$/.test(config.project)||!id(config.ownerId)||
   ![config.project+'.appspot.com',config.project+'.firebasestorage.app'].includes(config.bucket)||
   !path.isAbsolute(config.credentialFile))fail('CONTENT_PROJECTION_CONFIG_INVALID');
 if(process.env.FIRESTORE_EMULATOR_HOST||process.env.FIREBASE_STORAGE_EMULATOR_HOST||process.env.FIREBASE_AUTH_EMULATOR_HOST)fail('CONTENT_PROJECTION_EMULATOR_FORBIDDEN');
 const stat=fs.lstatSync(config.credentialFile);
 if(!stat.isFile()||stat.isSymbolicLink()||stat.size>65536)fail('CONTENT_PROJECTION_CREDENTIAL_INVALID');
 const value=JSON.parse(fs.readFileSync(config.credentialFile,'utf8'));
 validateCredential(config,value);
 // Explicit provider credential file, never ambient user ADC or Publisher key.
 if(process.env.GOOGLE_APPLICATION_CREDENTIALS&&process.env.GOOGLE_APPLICATION_CREDENTIALS!==config.credentialFile)fail('CONTENT_PROJECTION_ADC_CONFLICT');
 process.env.GOOGLE_APPLICATION_CREDENTIALS=config.credentialFile;
 const {prepareContentCandidate}=await import(pathToFileURL(path.join(__dirname,'builder','publisher','content-candidate.js')).href);
 const app=initializeApp({projectId:config.project,storageBucket:config.bucket,credential:applicationDefault()},'elp-private-projection');
 const projection=createPrivateProjection({db:getFirestore(app),bucket:getStorage(app).bucket(),project:config.project,buildCandidate:prepareContentCandidate});
 return async input=>{
  if(input.target.project!==config.project||input.target.bucket!==config.bucket||input.target.uid!==config.ownerId)fail('CONTENT_PROJECTION_TARGET_INVALID');
  return projection(input);
 };
}
module.exports={verifyRuntime,createRuntime,validateCredential};
