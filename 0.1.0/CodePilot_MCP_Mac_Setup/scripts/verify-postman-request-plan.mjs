// Read-only recovery through the actual registered MCP tool, not a separate writer.
import {Client} from '@modelcontextprotocol/client';
import {StdioClientTransport} from '@modelcontextprotocol/client/stdio';
import {writeFile} from 'node:fs/promises';
const [projectId,planId]=process.argv.slice(2);if(!projectId||!planId)throw Error('Expected PROJECT_ID PLAN_ID');
const client=new Client({name:'codepilot-request-verifier',version:'1'});
try{
 const transport=new StdioClientTransport({command:process.execPath,args:[new URL('./codepilot.mjs',import.meta.url).pathname,'start'],stderr:'pipe'});
 await client.connect(transport);const catalog=await client.listTools();const tool=catalog.tools.find(t=>t.name==='postman_request_verify');
 if(tool?.annotations?.readOnlyHint!==true||tool?._meta?.ui)throw Error('VERIFIER_MUST_BE_READ_ONLY_WITHOUT_UI');
 const response=await client.callTool({name:'postman_request_verify',arguments:{project_id:projectId,plan_id:planId}},undefined,{timeout:120000});
 const result=response.structuredContent??JSON.parse(response.content.find(c=>c.type==='text').text);
 await writeFile(new URL('../artifacts/readonly-url-4002-verified.json',import.meta.url),JSON.stringify(result,null,2));console.log(JSON.stringify(result));if(response.isError)process.exitCode=1;
}finally{await client.close();}
