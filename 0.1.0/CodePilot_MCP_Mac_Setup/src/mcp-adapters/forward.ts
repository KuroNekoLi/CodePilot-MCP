import sharp from 'sharp';
import type {CallToolResult} from '@modelcontextprotocol/client';
import {scrub} from '../memory/tasks.js';
const secret=/authorization|cookie|password|passwd|secret|token|api.?key|private.?key|session.?id|otp/i;
export function redact(value:unknown,depth=0):unknown{
 if(depth>12)return '[DEPTH_LIMIT]';
 if(typeof value==='string')return scrub(value).replace(/\b(?:PMAK-|sk-)[A-Za-z0-9_-]{12,}\b/g,'[REDACTED]').replace(/https?:\/\/[^\s"<>]+/g,s=>{try{const u=new URL(s);u.username='';u.password='';u.search='';u.hash='';return u.toString();}catch{return '[URL]';}}).slice(0,30000);
 if(Array.isArray(value))return value.slice(0,200).map(v=>redact(v,depth+1));
 if(value&&typeof value==='object'&&/secure.?text|password/i.test(String((value as any).role??'')))return {role:(value as any).role,content_redacted:true};
 if(value&&typeof value==='object'&&/AXTextField|AXSearchField/.test(String((value as any).role??''))){const record=value as Record<string,unknown>;return Object.fromEntries(Object.entries(record).map(([k,v])=>[k,k==='value'?'[REDACTED]':redact(v,depth+1)]));}
 if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).slice(0,200).map(([k,v])=>[k,secret.test(k)?'[REDACTED]':redact(v,depth+1)]));
 return value;
}
export function resultJson(result:CallToolResult):Record<string,any>{
 if(result.structuredContent&&typeof result.structuredContent==='object')return result.structuredContent as Record<string,any>;
 for(const c of result.content){if(c.type!=='text')continue;const candidates=[c.text,...[...c.text.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)].map(m=>m[1]!)];for(const text of candidates)try{const v=JSON.parse(text);if(v&&typeof v==='object')return v;}catch{}}
 throw new Error('MCP_UPSTREAM_DATA_INVALID');
}
export async function forwardResult(result:CallToolResult):Promise<CallToolResult>{
 if(result.content.length>20)throw new Error('MCP_RESULT_LIMIT');
 const content:CallToolResult['content']=[];let imageBytes=0,textBytes=0;
 for(const block of result.content){
  if(block.type==='text'){
   let text:string;try{text=JSON.stringify(redact(JSON.parse(block.text)));}catch{text=String(redact(block.text));}
   textBytes+=Buffer.byteLength(text);if(textBytes>100000)throw new Error('MCP_RESULT_LIMIT');content.push({type:'text',text});
  }else if(block.type==='image'){
   if(!['image/png','image/jpeg','image/webp'].includes(block.mimeType)||block.data.length>24*1024*1024||!/^[A-Za-z0-9+/]*={0,2}$/.test(block.data))throw new Error('MCP_IMAGE_INVALID');
   const bytes=Buffer.from(block.data,'base64');const pipeline=sharp(bytes,{limitInputPixels:32000000});const meta=await pipeline.metadata();
   if(!meta.width||!meta.height||!['png','jpeg','webp'].includes(meta.format??''))throw new Error('MCP_IMAGE_INVALID');
   const compressed=await pipeline.resize({width:1600,height:1600,fit:'inside',withoutEnlargement:true}).jpeg({quality:78}).toBuffer({resolveWithObject:true});imageBytes+=compressed.data.length;
   if(imageBytes>4*1024*1024)throw new Error('MCP_IMAGE_LIMIT');
   content.push({type:'image',data:compressed.data.toString('base64'),mimeType:'image/jpeg'});
   if(meta.width!==compressed.info.width||meta.height!==compressed.info.height)content.push({type:'text',text:JSON.stringify({gateway_image_transform:{source_width:meta.width,source_height:meta.height,width:compressed.info.width,height:compressed.info.height,instruction:'Upstream coordinate mapping refers to source image pixels. Scale displayed image coordinates by source/output ratio before applying that mapping.'}})});
  }else throw new Error('MCP_CONTENT_TYPE_DENIED');
 }
 let structuredContent:Record<string,unknown>|undefined;
 if(result.structuredContent!==undefined){const clean=redact(result.structuredContent);if(Buffer.byteLength(JSON.stringify(clean))>100000)throw new Error('MCP_RESULT_LIMIT');structuredContent=clean as Record<string,unknown>;}
 return {content,...(structuredContent?{structuredContent}:{}),...(result.isError!==undefined?{isError:result.isError}:{})};
}
