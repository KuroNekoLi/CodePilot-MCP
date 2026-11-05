import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdtemp,mkdir,writeFile,readFile,rm,symlink,stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {traceFullStack} from '../api/fullstack-analyzer.js';
import {requestProjectRegistration,approveProjectRegistration} from '../workspace/registry.js';
import {JavaDependencyReader,normalizeArchiveItem,validateJarDescriptor,validateClassName,chooseDependencyClass} from './java-dependencies.js';

test('dependency resolution requires exact class entry and refuses version ambiguity',()=>{
 assert.throws(()=>validateClassName('../secret'),/JAVA_CLASS_NAME_INVALID/);
 assert.equal(normalizeArchiveItem('/repo','/cache/lib.jar!/other/Example.class','sample.Example'),null);
 assert.deepEqual(normalizeArchiveItem('/repo','../cache/lib.jar!/sample/Example.class','sample.Example'),{class_name:'sample.Example',jar_path:'/cache/lib.jar',entry:'sample/Example.class'});
 assert.throws(()=>chooseDependencyClass('/repo',[{filePath:'/cache/1.jar!/sample/Example.class'},{filePath:'/cache/2.jar!/sample/Example.class'}],'sample.Example'),/VERSION_AMBIGUOUS/);
});
test('bound JAR decompilation reads implementation and hashes without executing target code',async(t)=>{
 const cfr='/Users/linli/Library/Application Support/CodePilot-MCP/tools/cfr-0.152/cfr-0.152.jar';
 try{await stat(cfr);execFileSync('javac',['-version'],{stdio:'ignore'});}catch{t.skip('Pinned CFR and JDK required for integration fixture');return;}
 const scratch=await mkdtemp(join(tmpdir(),'codepilot-jar-test-'));const before=process.env.CODEPILOT_DATA_DIR;const oldIde=process.env.CODEPILOT_JETBRAINS_URL;process.env.CODEPILOT_DATA_DIR=join(scratch,'data');delete process.env.CODEPILOT_JETBRAINS_URL;
 let reader:JavaDependencyReader|undefined;
 try{
  const root=join(scratch,'project'),repo=join(scratch,'repo'),classes=join(scratch,'classes');await mkdir(root);await mkdir(repo);await mkdir(classes);
  const marker=join(scratch,'EXECUTED');const java=join(scratch,'Example.java');await writeFile(java,`package sample; public class Example { static { try { java.nio.file.Files.writeString(java.nio.file.Path.of("${marker}"),"executed"); } catch(Exception e) {throw new RuntimeException(e);} } public String sql() { return createNativeQuery("SELECT LABEL FROM FIXTURE_TABLE WHERE ID=:id").toString(); } private Object createNativeQuery(String text) { return text; } }`);
  execFileSync('javac',['--release','17','-d',classes,java]);const jar=join(repo,'fixture-1.jar');execFileSync('jar',['--create','--file',jar,'-C',classes,'.']);
  const request=await requestProjectRegistration(root);const project=await approveProjectRegistration(request.request_id,'read_only');
  const binding={canonical_root:project.canonical_root,jar_roots:[repo],cfr_path:cfr};const descriptor={class_name:'sample.Example',jar_path:jar,entry:'sample/Example.class',jar_sha256:createHash('sha256').update(await readFile(jar)).digest('hex')};
  const data=process.env.CODEPILOT_DATA_DIR!;await mkdir(join(data,'project-dependencies'),{recursive:true});await writeFile(join(data,'project-dependencies',project.project_id+'.json'),JSON.stringify(binding));await mkdir(join(data,'dependency-resolution',project.project_id),{recursive:true});await writeFile(join(data,'dependency-resolution',project.project_id,'sample.Example.json'),JSON.stringify(descriptor));
  const outside=join(scratch,'outside.jar');await writeFile(outside,'not allowed');await symlink(outside,join(repo,'escape.jar'));
  await assert.rejects(validateJarDescriptor(binding,{...descriptor,jar_path:join(repo,'escape.jar')}),/SCOPE_DENIED/);
  await assert.rejects(validateJarDescriptor(binding,{...descriptor,entry:'../Example.class'}),/ENTRY_DENIED/);
  reader=await JavaDependencyReader.create(project.project_id);const source=await reader.inspect('sample.Example');
  assert.match(source.text,/SELECT LABEL FROM FIXTURE_TABLE/);assert.equal(source.provenance.provider,'cfr_0.152');assert.equal(source.provenance.class_major_version,61);assert.equal(source.provenance.jar_sha256,descriptor.jar_sha256);assert.match(source.provenance.class_sha256,/^[a-f0-9]{64}$/);await assert.rejects(stat(marker),/ENOENT/);
  await writeFile(join(root,'Shim.java'),'package app; import sample.Example; public class Shim extends Example { public String sql() { return super.sql(); } }');
  const flow=await traceFullStack(project.project_id,'Shim');
  assert.ok(flow.nodes.some(n=>n.kind==='embedded_sql' && n.evidence.origin==='decompiled' && (n.details.tables as string[]).includes('FIXTURE_TABLE')));
  assert.ok(flow.edges.some(e=>flow.nodes.find(n=>n.id===e.from)?.name==='Shim.sql' && flow.nodes.find(n=>n.id===e.to)?.name==='Example.sql'));
  await assert.rejects(stat(marker),/ENOENT/);
  await writeFile(jar,'changed');await assert.rejects(reader.inspect('sample.Example'),/CACHED_ARTIFACT_CHANGED/);
 }finally{await reader?.close();if(before===undefined)delete process.env.CODEPILOT_DATA_DIR;else process.env.CODEPILOT_DATA_DIR=before;if(oldIde===undefined)delete process.env.CODEPILOT_JETBRAINS_URL;else process.env.CODEPILOT_JETBRAINS_URL=oldIde;await rm(scratch,{recursive:true,force:true});}
});
