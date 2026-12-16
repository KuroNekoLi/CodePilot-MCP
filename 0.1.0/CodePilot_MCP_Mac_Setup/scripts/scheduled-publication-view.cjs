"use strict";
// Protocol v1. The Publisher and ELP ship these identical bytes.
const {createHash}=require("node:crypto");
const id=v=>typeof v==="string"&&/^[A-Za-z0-9_:-]{1,128}$/.test(v);
const hex=v=>typeof v==="string"&&/^[a-f0-9]{64}$/.test(v);
const integer=v=>Number.isSafeInteger(v)&&v>=0;
const key=(...parts)=>createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const collection="scheduledPublicationDecisions";
const scopeKey=(project,bucket,owner)=>key("p422-scope-v1",project,bucket,owner);
const decisionId=(scope,publication)=>key("p422-decision-v1",scope,publication);
function logicalTime(value){
  if(value&&typeof value==="object"&&integer(value.seconds)&&integer(value.nanoseconds)&&value.nanoseconds<1e9)
    return BigInt(value.seconds)*1000000000n+BigInt(value.nanoseconds);
  const m=typeof value==="string"&&/^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?Z$/.exec(value);
  if(!m)return null;
  const ms=Date.parse(m[1]+"Z");
  if(!integer(ms)||new Date(ms).toISOString().slice(0,19)!==m[1])return null;
  return BigInt(ms)*1000000n+BigInt((m[2]??"").padEnd(9,"0"));
}
function dayStart(day){
  if(typeof day!=="string"||!/^\d{4}-\d\d-\d\d$/.test(day))return NaN;
  const ms=Date.parse(day+"T00:00:00+08:00");
  return integer(ms)&&new Date(ms+28800000).toISOString().slice(0,10)===day?ms:NaN;
}
const fields=["schema","scope","owner","publication","material","video","generation","candidate","receipt","media","subtitle","learning",
  "run","permit","revision","worker","fence","day","due","deadline","leaseUntil","permitUntil"];
function pin(value){
  if(!value||value.schema!==1||Object.keys(value).length!==fields.length||
    ![value.scope,value.candidate,value.receipt,value.media,value.subtitle,value.learning].every(hex)||
    ![value.owner,value.publication,value.material,value.run,value.permit,value.worker].every(id)||
    !/^[A-Za-z0-9_-]{11}$/.test(value.video??"")||value.material!=="bbc_"+value.video||
    ![value.generation,value.revision,value.fence].every(n=>integer(n)&&n>0)||
    ![value.due,value.deadline,value.leaseUntil,value.permitUntil].every(integer)||!integer(dayStart(value.day)))
    return null;
  return key("p422-binding-v1",...fields.map(field=>value[field]));
}
function publicationView(doc,lookup){
  const unknown={status:"UNKNOWN"};
  const body=doc?.body, binding=pin(body);
  if(!binding||!lookup||lookup.id!==decisionId(body.scope,body.publication)||
    lookup.owner!==body.owner||lookup.material!==body.material||lookup.binding!==binding)return unknown;
  const created=logicalTime(doc.createTime), updated=logicalTime(doc.updateTime);
  if(created===null||created!==updated)return unknown;
  const ns=ms=>BigInt(ms)*1000000n;
  const start=dayStart(body.day);
  if(created<ns(Math.max(start,body.due))||created>=ns(Math.min(start+86400000,body.deadline,body.leaseUntil,body.permitUntil)))
    return {status:"INVALID"};
  // This receipt identifies two interpretations of one immutable decision.
  const pointer={decisionId:lookup.id,binding,owner:body.owner,publication:body.publication,material:body.material,
    generation:body.generation,candidate:body.candidate,receipt:body.receipt,media:body.media,subtitle:body.subtitle,
    learning:body.learning,day:body.day,effectTimeNanos:created.toString()};
  return {status:"VALID",pointer,debit:pointer};
}
module.exports={collection,scopeKey,decisionId,dayStart,logicalTime,pin,publicationView};
