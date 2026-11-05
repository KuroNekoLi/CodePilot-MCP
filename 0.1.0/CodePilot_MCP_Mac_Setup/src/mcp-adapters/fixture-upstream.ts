import {McpServer} from '@modelcontextprotocol/server';import {StdioServerTransport} from '@modelcontextprotocol/server/stdio';import {z} from 'zod';import sharp from 'sharp';
const server=new McpServer({name:'adapter-fixture',version:'1'});
server.registerTool('observe',{inputSchema:{value:z.string().default('ok')}},async({value})=>({content:[{type:'text' as const,text:JSON.stringify({value,password:'fixture-password',token:'fixture-token'})}],structuredContent:{value,password:'fixture-password',token:'fixture-token'}}));
server.registerTool('act',{inputSchema:{text:z.string()}},async({text})=>({content:[{type:'text' as const,text:'acted '+text}]}));
server.registerTool('image',{inputSchema:{}},async()=>({content:[{type:'text' as const,text:'image before'},{type:'image' as const,data:(await sharp({create:{width:16,height:12,channels:3,background:'#2468ab'}}).png().toBuffer()).toString('base64'),mimeType:'image/png'},{type:'text' as const,text:'image after'}],structuredContent:{width:16,height:12},isError:false}));
server.registerTool('slow',{inputSchema:{delay:z.number().min(1).max(10000).default(1000)}},async({delay})=>{await new Promise(r=>setTimeout(r,delay));return {content:[{type:'text' as const,text:'late'}]};});
server.registerTool('error',{inputSchema:{}},async()=>({isError:true,content:[{type:'text' as const,text:'fixture error'}],structuredContent:{reason:'expected'}}));
await server.connect(new StdioServerTransport());
