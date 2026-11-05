import {readdir} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
const root=fileURLToPath(new URL(process.argv.includes('--knowledge')?'../dist/knowledge/':'../dist/',import.meta.url));
const files=(await readdir(root,{recursive:true})).filter(name=>name.endsWith('.test.js')).sort().map(name=>root+name);
if(!files.length)throw Error('Build tests before running');
const result=spawnSync(process.execPath,['--test','--test-concurrency=1',...files],{stdio:'inherit'});
if(result.error)throw result.error;process.exitCode=result.status??1;
