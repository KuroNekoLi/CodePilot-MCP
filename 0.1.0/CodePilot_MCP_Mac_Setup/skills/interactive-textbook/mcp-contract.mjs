import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
const scratch=process.argv[2],dist=process.argv[3];
const transport=new StdioClientTransport({command:process.execPath,args:[path.join(dist,'index.js')],cwd:process.cwd(),env:{...process.env,CODEPILOT_DATA_DIR:scratch,CODEPILOT_MCP_PROTOCOL_DIAGNOSTICS:'0'},stderr:'pipe'});
const client=new Client({name:'textbook-discovery-contract',version:'1.0.0'});
try{await client.connect(transport);const {tools}=await client.listTools();for(const n of ['interactive_textbook_workflow','learning_content_workflow','bbc_news_pipeline'])assert.ok(tools.find(t=>t.name===n),n);
const tool=tools.find(t=>t.name==='interactive_textbook_workflow');assert.equal(tool.annotations.readOnlyHint,true);
const result=await client.callTool({name:'interactive_textbook_workflow',arguments:{}});assert.equal(result.isError,undefined);const data=result.structuredContent;assert.equal(data.skillVersion,'1.0.0');assert.equal(data.adapter,'nia-v1');for(const k of ['skillPath','buildPath','schemaPath','verifyPath','servePath','researchPath'])assert.ok(fs.statSync(data[k]).isFile(),k);assert.match(data.workflow,/--require-complete/);assert.match(data.workflow,/LOCAL\/PRIVATE/);console.log(JSON.stringify({pass:true,tool:tool.name,version:data.skillVersion,allThreeWorkflowsDiscovered:true,readOnly:true,pathsVerified:6},null,2));
}finally{await client.close()}
