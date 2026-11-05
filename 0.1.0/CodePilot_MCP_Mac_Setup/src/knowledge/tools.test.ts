import assert from 'node:assert/strict';import {test} from 'node:test';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';import {tmpdir} from 'node:os';import {join} from 'node:path';
import {Client} from '@modelcontextprotocol/client';import {StdioClientTransport} from '@modelcontextprotocol/client/stdio';
import {requestProjectRegistration,approveProjectRegistration} from '../workspace/registry.js';

test('real MCP registration validates strict schemas, authorization, bounded summaries and persistent restart',async()=>{
 const temp=await mkdtemp(join(tmpdir(),'ppi-tools-')),prior=process.env.CODEPILOT_DATA_DIR;process.env.CODEPILOT_DATA_DIR=join(temp,'data');
 try{const root=join(temp,'root');await mkdir(root);await writeFile(join(root,'screen.ts'),`class S{constructor(private http:HttpClient){}run(){this.http.post('/one',{});}}`);const project=await approveProjectRegistration((await requestProjectRegistration(root)).request_id,'read_only');
 let id:unknown;
 for(let i=0;i<2;i++){
  const client=new Client({name:'ppi-test',version:'1'}),transport=new StdioClientTransport({command:process.execPath,args:[new URL('../index.js',import.meta.url).pathname],env:{...process.env,CODEPILOT_DATA_DIR:process.env.CODEPILOT_DATA_DIR!} as Record<string,string>,stderr:'pipe'});
  try{await client.connect(transport);const tools=await client.listTools();const tool=tools.tools.find(t=>t.name==='project_knowledge');assert.ok(tool);assert.ok(tool.outputSchema);assert.equal(tool.inputSchema.additionalProperties,false);
   const result=await client.callTool({name:'project_knowledge',arguments:{project_id:project.project_id,action:'lookup',source_path:'screen.ts'}});assert.equal(result.isError,undefined);const data=(result.structuredContent as any).data;assert.equal(data.cache_state,i===0?'FULL_REANALYSIS':'CACHE_HIT');if(i===0)id=data.analysis_id;else assert.equal(data.analysis_id,id);assert.equal(data.runtime_state,'RUNTIME_UNVERIFIED');assert.ok(JSON.stringify(data).length<12000);
   const denied=await client.callTool({name:'project_knowledge',arguments:{project_id:'unapproved',action:'lookup',source_path:'screen.ts'}});assert.equal(denied.isError,true);assert.equal((denied.structuredContent as any).error.code,'PROJECT_NOT_APPROVED');
   const invalid=await client.callTool({name:'project_knowledge',arguments:{project_id:project.project_id,action:'lookup',source_path:'screen.ts',credential:'do-not-accept'}});assert.equal(invalid.isError,true);
   const recipes=await client.callTool({name:'postman_recipe',arguments:{project_id:project.project_id,action:'lookup',source_path:'screen.ts'}});assert.equal((recipes.structuredContent as any).ok,true);
  }finally{await client.close();}
 }
 }finally{if(prior===undefined)delete process.env.CODEPILOT_DATA_DIR;else process.env.CODEPILOT_DATA_DIR=prior;await rm(temp,{recursive:true,force:true});}
});
