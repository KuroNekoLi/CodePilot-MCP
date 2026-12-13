'use strict';
// Only called inside the existing authorized Firebase Publisher process.
// Reuse its configured Firebase service-account identity via the Admin SDK;
// never create, export, rotate, or install credentials here.
const {initializeApp,cert}=require('firebase-admin/app');
const {getFirestore}=require('firebase-admin/firestore');
const {getStorage}=require('firebase-admin/storage');
const {createPrivateProjection}=require('./content-private-projection.cjs');
const {join,isAbsolute}=require('node:path');
const {lstatSync}=require('node:fs');
const {pathToFileURL}=require('node:url');
async function verifyPublisherRuntime(){
 const builder=join(__dirname,'builder','publisher','content-candidate.js');
 const info=lstatSync(builder);
 if(!info.isFile()||info.isSymbolicLink())throw Error('CONTENT_PUBLISHER_BUILDER_INVALID');
 const {prepareContentCandidate}=await import(pathToFileURL(builder).href);
 if(typeof prepareContentCandidate!=='function')throw Error('CONTENT_PUBLISHER_BUILDER_INVALID');
 return {contractVersion:1,prepareContentCandidate};
}
function validatePublisherIdentity(credential,project){
 if(credential?.projectId!==project||credential?.clientEmail!=='bbc-workflow-publisher@'+project+'.iam.gserviceaccount.com')throw Error('CONTENT_PUBLISHER_IDENTITY_MISMATCH');
}
async function createPublisherProjection({project,bucket,ownerId,serviceAccountFile}){
 if(!/^[a-z][a-z0-9-]{4,29}$/.test(project)||!['.appspot.com','.firebasestorage.app'].some(s=>bucket===project+s)||! /^[A-Za-z0-9_-]{1,128}$/.test(ownerId)||!isAbsolute(serviceAccountFile))throw Error('CONTENT_PUBLISHER_CONFIG_INVALID');
 if(process.env.FIRESTORE_EMULATOR_HOST||process.env.FIREBASE_STORAGE_EMULATOR_HOST||process.env.FIREBASE_AUTH_EMULATOR_HOST)throw Error('CONTENT_PUBLISHER_EMULATOR_FORBIDDEN');
 const {prepareContentCandidate}=await verifyPublisherRuntime();
 const info=lstatSync(serviceAccountFile);
 if(!info.isFile()||info.isSymbolicLink())throw Error('CONTENT_PUBLISHER_IDENTITY_FILE_INVALID');
 const credential=cert(serviceAccountFile);
 validatePublisherIdentity(credential,project);
 const app=initializeApp({projectId:project,storageBucket:bucket,credential},'elp-publisher-projection');
 const projection=createPrivateProjection({db:getFirestore(app),bucket:getStorage(app).bucket(),project,buildCandidate:prepareContentCandidate});
 return async input=>{
  if(input.target.project!==project||input.target.bucket!==bucket||input.target.uid!==ownerId)throw Error('CONTENT_PROJECTION_TARGET_INVALID');
  return projection(input);
 };
}
module.exports={createPublisherProjection,verifyPublisherRuntime,validatePublisherIdentity};
