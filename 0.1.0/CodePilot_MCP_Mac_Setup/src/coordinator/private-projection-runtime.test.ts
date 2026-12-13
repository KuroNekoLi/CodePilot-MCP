import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync,writeFileSync,rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadPrivateProjection } from "./private-projection-runtime.js";
test("private projection runtime mode defaults off and explicit verification never activates",async()=>{
 const root=mkdtempSync(join(tmpdir(),"projection-runtime-"));
 try{
  const env={ELP_PRIVATE_PROJECTION_ROOT:root};
  assert.deepEqual(await loadPrivateProjection(env),{mode:"off",projection:undefined});
  await assert.rejects(()=>loadPrivateProjection({...env,ELP_PRIVATE_PROJECTION_MODE:"invalid"}),/MODE_INVALID/);
  await assert.rejects(()=>loadPrivateProjection({...env,ELP_PRIVATE_PROJECTION_MODE:"verify"}),/RUNTIME_MISSING/);
  writeFileSync(join(root,"runtime.cjs"),"module.exports={verifyRuntime:()=>({contractVersion:1}),createRuntime:async()=>{throw Error('must not activate')}}");
  assert.deepEqual(await loadPrivateProjection({...env,ELP_PRIVATE_PROJECTION_MODE:"verify"}),{mode:"verify",projection:undefined});
  await assert.rejects(()=>loadPrivateProjection({...env,ELP_PRIVATE_PROJECTION_MODE:"enabled"}),/OWNER_PROVISIONING_REQUIRED/);
  const credential=join(root,"fixture.json");writeFileSync(credential,"{}");
  const target={project:"demo-fixture",bucket:"demo-fixture.appspot.com",uid:"owner"};
  const configured={...env,ELP_PRIVATE_PROJECTION_MODE:"enabled",ELP_PRIVATE_PROJECTION_CREDENTIAL_FILE:credential,ELP_PRIVATE_PROJECTION_SERVICE_ACCOUNT:"fixture"};
  await assert.rejects(()=>loadPrivateProjection({...configured,FIRESTORE_EMULATOR_HOST:"127.0.0.1:8080"},target),/EMULATOR_FORBIDDEN/);
  await assert.rejects(()=>loadPrivateProjection(configured,target),/must not activate/);
 }finally{rmSync(root,{recursive:true,force:true});}
});
