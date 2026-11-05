// Diagnostic migration: preserve remote request content internally; never print credentials/body/script.
import {execFileSync} from 'node:child_process';
import {PostmanReadAdapter} from '../dist/adapters/postman.js';
import {normalizedRequest,previewRequest} from '../dist/workflows/postman-request.js';
import {buildReadinessRequest} from '../dist/workflows/readiness.js';
const [project,analysis,collection,requestId,referenceId]=process.argv.slice(2);
if(!project||!analysis||!collection||!requestId||!referenceId)throw Error('Expected project analysis collection request reference IDs');
try{process.env.POSTMAN_API_KEY=execFileSync('/bin/bash',[new URL('./tunnel-key-macos.sh',import.meta.url).pathname,'load','postman'],{encoding:'utf8',timeout:20000,stdio:['ignore','pipe','ignore']}).trim();}catch{console.log(JSON.stringify({error:'POSTMAN_KEY_UNAVAILABLE'}));process.exit(1);}
process.env.CODEPILOT_POSTMAN_COMMAND=process.execPath;process.env.CODEPILOT_POSTMAN_ARGS_JSON=JSON.stringify([new URL('../../../tools/postman-mcp/node_modules/@postman/postman-mcp-server/dist/src/index.js',import.meta.url).pathname,'--quiet','--region','us']);
let adapter;try{adapter=await PostmanReadAdapter.connect(project);const current=normalizedRequest(await adapter.getRequestRaw(collection.replace(/^\d+-/,''),requestId,collection));
const desired=await buildReadinessRequest(project,analysis,{name:current.name,dataMode:current.dataMode,rawModeData:current.rawModeData,queryParams:current.queryParams});
const preview=await previewRequest(project,{collection_id:collection.replace(/^\d+-(?=[a-f0-9]{8}-)/i,''),collection_uid:collection,request_id:requestId,reference_request_id:referenceId},desired,adapter,analysis);console.log(JSON.stringify(preview));
}catch(e){console.log(JSON.stringify({error:/^(GBP|POSTMAN)_[A-Z_]+$/.test(e.message)?e.message:'PREVIEW_FAILED'}));process.exitCode=1;}finally{await adapter?.close();delete process.env.POSTMAN_API_KEY;}
