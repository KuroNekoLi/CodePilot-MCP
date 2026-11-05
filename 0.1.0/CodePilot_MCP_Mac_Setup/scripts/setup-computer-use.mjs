import {readFile,chmod,writeFile,mkdir} from 'node:fs/promises';import {createHash} from 'node:crypto';import {fileURLToPath} from 'node:url';import {dirname} from 'node:path';
import {builtinRegistry} from '../dist/mcp-adapters/config.js';import {getDataDirectory} from '../dist/storage.js';
const modules=new URL('../../../tools/computer-use/node_modules/',import.meta.url);
const chrome=JSON.parse(await readFile(new URL('chrome-devtools-mcp/package.json',modules),'utf8'));if(chrome.version!=='1.12.0')throw Error('Unverified Chrome DevTools MCP version');
if(process.platform==='darwin'){
 const mac=JSON.parse(await readFile(new URL('mac-use-mcp/package.json',modules),'utf8'));if(mac.version!=='1.1.1')throw Error('Unverified mac-use-mcp version');
 const helper=new URL('mac-use-mcp/dist/bin/input-helper',modules),hash=createHash('sha256').update(await readFile(helper)).digest('hex');
 if(hash!=='10452861d4f32f129d07c08e1352f54f0aa789f658160746c596de16e579d3ff')throw Error('Unverified mac-use-mcp helper; refusing to change executable mode');await chmod(helper,0o755);
}
if(process.argv.includes('--write-config')){const path=getDataDirectory()+'/mcp-adapters.json';await mkdir(dirname(path),{recursive:true,mode:0o700});await writeFile(path,JSON.stringify(builtinRegistry(),null,2)+'\n',{flag:'wx',mode:0o600});console.log('Created owner-only adapter registry; existing files are never overwritten.');}
console.log(JSON.stringify({chrome:chrome.version,mac:process.platform==='darwin'?'1.1.1':'unavailable_on_this_platform',pinned_helper_verified:process.platform==='darwin',registry:'builtin defaults unless owner config exists',os_permissions:'must be granted through macOS; never modified by this script'}));
