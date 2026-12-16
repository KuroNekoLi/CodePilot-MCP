/** Copy the qualified Dart VM project and resolve its existing offline packages inside the runtime. */
import { cp,lstat,mkdir,readFile,realpath,writeFile } from "node:fs/promises";
import { basename,isAbsolute,join,relative,resolve,sep } from "node:path";
import { fileURLToPath } from "node:url";

const [source,cache,runtime]=process.argv.slice(2);
for(const path of [source,cache,runtime]){
  if(!path||!isAbsolute(path)||await realpath(path)!==resolve(path))throw Error("BBC_STAGING_ELP_SEAL_PATH");
}
const dest=join(runtime,"native","elp"),configFile=join(source,".dart_tool","package_config.json");
const config=JSON.parse(await readFile(configFile,"utf8"));
const accepted=new Set(["collection","crypto","typed_data"]);
if(config.configVersion!==2||config.packages?.length!==4)throw Error("BBC_STAGING_ELP_PACKAGE_CONTRACT");
const plan=config.packages.map(entry=>{
  if(entry.name==="english_learning_player"&&entry.rootUri==="../"&&entry.packageUri==="lib/")return {entry};
  if(!accepted.delete(entry.name)||entry.packageUri!=="lib/"||!entry.rootUri.startsWith("file:"))
    throw Error("BBC_STAGING_ELP_PACKAGE_CONTRACT");
  const path=fileURLToPath(entry.rootUri), rel=relative(cache,path);
  if(!rel.startsWith(entry.name+"-")||rel.includes(sep)||isAbsolute(rel)||!/^[-.a-z0-9_]+$/.test(rel))
    throw Error("BBC_STAGING_ELP_PACKAGE_CONTRACT");
  return {entry:{...entry,rootUri:"../packages/"+rel+"/"},path,name:rel};
});
if(accepted.size||!plan.some(row=>!row.path))throw Error("BBC_STAGING_ELP_PACKAGE_CONTRACT");
await mkdir(join(runtime,"native"),{recursive:true});
await mkdir(dest);
async function copy(path,target){
  await cp(path,target,{recursive:true,errorOnExist:true,force:false,filter:async item=>{
    const stat=await lstat(item);
    if(await realpath(item)!==resolve(item)||(!stat.isDirectory()&&(!stat.isFile()||stat.nlink!==1)))
      throw Error("BBC_STAGING_ELP_PACKAGE_PATH");
    return true;
  }});
}
for(const name of ["lib","tool","pubspec.yaml","pubspec.lock"])await copy(join(source,name),join(dest,name));
await mkdir(join(dest,".dart_tool"));
await mkdir(join(dest,"packages"));
for(const dep of plan)if(dep.path){
  if(basename(dep.path)!==dep.name)throw Error("BBC_STAGING_ELP_PACKAGE_PATH");
  await mkdir(join(dest,"packages",dep.name));
  await copy(join(dep.path,"lib"),join(dest,"packages",dep.name,"lib"));
  await copy(join(dep.path,"LICENSE"),join(dest,"packages",dep.name,"LICENSE"));
}
await writeFile(join(dest,".dart_tool","package_config.json"),JSON.stringify({
  configVersion:2,packages:plan.map(row=>row.entry)
},null,2)+"\n",{flag:"wx"});
console.log(JSON.stringify({qualifiedPackages:plan.map(row=>row.name??row.entry.name),network:false}));
