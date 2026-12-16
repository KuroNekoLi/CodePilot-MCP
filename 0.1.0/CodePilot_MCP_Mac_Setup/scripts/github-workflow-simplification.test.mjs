import assert from "node:assert/strict";
import {test} from "node:test";
import {readFileSync} from "node:fs";

const coordinator=readFileSync(new URL("../../../.github/workflows/coordinator-cicd.yml",import.meta.url),"utf8");
const publisher=readFileSync(new URL("../../../.github/workflows/publisher-cicd.yml",import.meta.url),"utf8");

function job(source,name){
  const lines=source.split(/\r?\n/),start=lines.findIndex(line=>line===`  ${name}:`);
  assert.notEqual(start,-1,`missing ${name} job`);
  const end=lines.findIndex((line,index)=>index>start&&/^  [a-z0-9-]+:\s*$/.test(line));
  return lines.slice(start,end<0?undefined:end).join("\n");
}

test("V4 shadow routing runs before expensive verification without granting skip authority",()=>{
  const verify=job(coordinator,"verify");
  const plan=verify.indexOf("node scripts/ci-impact-plan.mjs");
  assert.ok(plan>=0&&plan<verify.indexOf("npm ci"));
  assert.match(verify,/fetch-depth: 0/);
  assert.match(verify,/ci-impact-plan.json/);
  assert.match(verify,/Verify Coordinator source and regression tests\n        if: steps\.service-verification\.outputs\.mode != 'reuse'\n        run:/);
  assert.ok(verify.indexOf('node scripts/ci-service-verification.mjs')<verify.indexOf('npm ci'));
  assert.match(verify,/service-verification.json/);
  assert.doesNotMatch(verify,/if:.*ci-impact/);
});
test("delegated publisher skips only fixtures covered by successful Coordinator verification",()=>{
  const c=job(coordinator,"verify"),p=job(publisher,"verify");
  const extract=name=>p.match(new RegExp("- name: "+name+"\\n([\\s\\S]*?)(?=\\n      - name:|$)"))?.[0]??"";
  const release=extract("Verify shared release-script fixtures");
  const regression=extract("Verify shared Coordinator regression fixtures");
  const specific=extract("Verify Publisher-specific contract");
  for(const part of [release,regression])assert.ok(part.includes("inputs.skip_shared_verification != true"));
  for(const check of ["dist/coordinator/maintenance.test.js","dist/coordinator/store.test.js","dist/coordinator/server.test.js","dist/workflows/bbc-firebase-sync.test.js","dist/coordinator/firebase-service-account.test.js"]){
    assert.ok(c.includes(check)&&regression.includes(check)&&!specific.includes(check),check);
  }
  assert.ok(c.includes("bash scripts/deploy-coordinator-ci-command.test.sh")&&release.includes("bash scripts/deploy-coordinator-ci-command.test.sh"));
  assert.ok(c.includes("bash scripts/coordinator-image-release.test.sh")&&release.includes("bash scripts/coordinator-image-release.test.sh coordinator"));
  assert.ok(specific.includes("bash scripts/coordinator-image-release.test.sh publisher"));
  assert.ok(c.includes("FFMPEG_PATH=/usr/bin/ffmpeg")&&regression.includes("FFMPEG_PATH=/usr/bin/ffmpeg"));
  assert.ok(c.includes("FFPROBE_PATH=/usr/bin/ffprobe")&&regression.includes("FFPROBE_PATH=/usr/bin/ffprobe"));
});
test("Memory History retains automatic coverage and independent Windows 2022 verification",()=>{
  const history=readFileSync(new URL("../../../.github/workflows/memory-history-ci.yml",import.meta.url),"utf8");
  const memory=readFileSync(new URL("../../../.github/workflows/memory-v3-ci.yml",import.meta.url),"utf8");
  const filters=s=>s.split("permissions:")[0].split("\n").filter(line=>line.startsWith("      - ")).map(line=>line.trim());
  for(const filter of filters(memory))assert.ok(filters(history).includes(filter),filter);
  assert.match(history,/npm run test:memory-history/);
  assert.match(memory,/npm run test:memory-history\n        if: github.event_name == 'workflow_dispatch' \|\| matrix.os == 'windows-2022'/);
});
const sharedChecks=[
  "scripts/verify-elp-projection-bundle.test.mjs",
  "scripts/coordinator-build-fingerprint.test.mjs",
  "scripts/runtime-base-contract.test.mjs",
  "scripts/runtime-layer-delta.test.mjs",
  "scripts/github-workflow-simplification.test.mjs",
];

test("Publisher automatic runs are delegated to successful Coordinator verification",()=>{
  const publisherTriggers=publisher.slice(publisher.indexOf("on:"),publisher.indexOf("permissions:"));
  assert.match(publisherTriggers,/^  workflow_call:/m);
  assert.match(publisherTriggers,/^  workflow_dispatch:/m);
  assert.doesNotMatch(publisherTriggers,/^  (?:pull_request|push):/m);
  assert.match(publisherTriggers,/skip_shared_verification:[\s\S]*?type: boolean[\s\S]*?default: false/);

  const caller=job(coordinator,"publisher");
  assert.match(caller,/needs: \[verify, runtime-verification-gate, runtime-service-readback\]/);
  assert.match(caller,/needs\.runtime-service-readback\.result == 'skipped'/);
  assert.match(caller,/uses: \.\/\.github\/workflows\/publisher-cicd\.yml/);
  assert.match(caller,/skip_shared_verification: true/);
  assert.match(caller,/packages: write/);
  assert.match(caller,/github\.event_name == 'pull_request'/);
  assert.match(caller,/github\.event_name == 'push'/);
  assert.match(caller,/refs\/heads\/main/);
  assert.match(caller,/refs\/heads\/fix\/elp-content-vnext/);
  assert.doesNotMatch(caller,/workflow_dispatch|schedule/);
});

test("only Coordinator-covered contract tests are skipped by the delegated Publisher run",()=>{
  const coordinatorVerify=job(coordinator,"verify");
  const publisherVerify=job(publisher,"verify");
  const sharedStep=publisherVerify.match(/- name: Verify shared Coordinator contract\n([\s\S]*?)(?=\n      - name:|$)/)?.[0]??"";
  const publisherStep=publisherVerify.match(/- name: Verify Publisher-specific contract\n([\s\S]*?)(?=\n      - name:|$)/)?.[0]??"";
  assert.ok(sharedStep,"missing conditional shared-contract step");
  assert.match(sharedStep,/if: \$\{\{ inputs\.skip_shared_verification != true \}\}/);
  assert.ok(publisherStep,"missing Publisher-specific verification step");
  assert.doesNotMatch(publisherStep,/skip_shared_verification/);
  assert.match(publisherStep,/npm run build/);
  assert.match(publisherStep,/tsc -p tsconfig\.publisher\.json/);
  assert.match(publisherStep,/scripts\/publisher-build-fingerprint\.test\.mjs/);
  for(const check of sharedChecks){
    assert.ok(coordinatorVerify.includes(check),`Coordinator does not run ${check}`);
    assert.ok(sharedStep.includes(check),`Publisher shared step does not run ${check}`);
    assert.ok(!publisherStep.includes(check),`Publisher-specific step duplicates ${check}`);
  }
});

test("Publisher manual validation and deployment protections remain intact",()=>{
  const manualTrigger=publisher.split("  workflow_dispatch:")[1]?.split("\n\npermissions:")[0]??"";
  const publisherVerify=job(publisher,"verify");
  const publish=job(publisher,"publish");
  const deploy=job(publisher,"deploy");
  assert.match(manualTrigger,/inputs:/);
  assert.match(manualTrigger,/deploy:/);
  assert.doesNotMatch(manualTrigger,/skip_shared_verification/);
  assert.match(publisherVerify,/Install Node dependencies/);
  assert.match(publisherVerify,/if: \$\{\{ inputs\.skip_shared_verification != true \}\}/);
  assert.match(publish,/needs: verify/);
  assert.match(publish,/github\.ref == 'refs\/heads\/main'/);
  assert.match(publish,/github\.ref == 'refs\/heads\/fix\/elp-content-vnext'/);
  assert.match(deploy,/needs: \[verify, publish\]/);
  assert.match(deploy,/environment: coordinator-production/);
  assert.match(deploy,/needs\.publish\.result == 'success'/);
  assert.match(deploy,/vars\.PUBLISHER_AUTO_DEPLOY == 'true'/);
  assert.match(deploy,/inputs\.deploy/);
});

test("Coordinator release and deployment continue to require their existing verification gates",()=>{
  const publisher=job(coordinator,"publisher");
  const publish=job(coordinator,"publish");
  const deploy=job(coordinator,"deploy");
  assert.match(publisher,/needs\.verify\.result == 'success'/);
  assert.match(publisher,/needs\.runtime-verification-gate\.result == 'success'/);
  assert.match(publish,/needs: \[verify, runtime-verification-gate, runtime-service-readback\]/);
  assert.match(publish,/needs\.runtime-service-readback\.result == 'skipped'/);
  assert.match(deploy,/needs: \[verify, publish\]/);
  assert.match(deploy,/needs\.publish\.result == 'success'/);
  assert.match(deploy,/vars\.COORDINATOR_MAINTENANCE_V2_CUTOVER_COMPLETE == 'true'/);
  assert.match(deploy,/vars\.COORDINATOR_AUTO_DEPLOY == 'true'/);
});

test("pull requests skip native runtime verification but release-capable pushes still require it",()=>{
  const plan=job(coordinator,"plan-runtime");
  const matrix=job(coordinator,"verify-runtime");
  const gate=job(coordinator,"runtime-verification-gate");
  const publisher=job(coordinator,"publisher");
  const publish=job(coordinator,"publish");

  assert.match(plan,/if: github\.event_name != 'pull_request'/);
  assert.match(matrix,/if: github\.event_name != 'pull_request'/);
  assert.match(gate,/if: always\(\) && github\.event_name != 'pull_request'/);
  assert.match(publisher,/github\.event_name == 'pull_request' && needs\.runtime-verification-gate\.result == 'skipped'/);
  assert.match(publisher,/github\.event_name == 'push'[\s\S]*needs\.runtime-verification-gate\.result == 'success'/);
  assert.match(publish,/needs\.runtime-verification-gate\.result == 'success'/);
  assert.match(coordinator,/^  schedule:/m);
  assert.match(coordinator,/^  workflow_dispatch:/m);
});
test("independent runtime path requires both platform evidence and explicit protected live readback",()=>{
  const verify=job(coordinator,"verify"),readback=job(coordinator,"runtime-service-readback"),approval=job(coordinator,"approve-runtime");
  assert.match(verify,/independent_eligible: \$\{\{ steps\.service-verification\.outputs\.independent_eligible \}\}/);
  assert.match(readback,/needs: \[verify, runtime-verification-gate\]/);
  for(const requirement of ["needs.verify.result == 'success'","needs.runtime-verification-gate.result == 'success'","github.event_name == 'push'","github.ref == 'refs/heads/main'","needs.verify.outputs.independent_eligible == 'true'","vars.CODEPILOT_RUNTIME_INDEPENDENT_RELEASE_ENABLED == 'true'","vars.CODEPILOT_RUNTIME_AUTO_UPDATE_ENABLED == 'true'","vars.COORDINATOR_MAINTENANCE_V2_CUTOVER_COMPLETE == 'true'"])
    assert.ok(readback.includes(requirement),requirement);
  assert.match(readback,/environment: coordinator-production/);
  assert.match(readback,/node scripts\/runtime-service-readback\.mjs "\$identity"/);
  assert.doesNotMatch(readback,/docker (?:pull|build|compose up)|deploy-coordinator-production\.mjs|publisher-deploy/);
  for(const name of ["publish","publisher"])assert.match(job(coordinator,name),/needs\.runtime-service-readback\.result == 'skipped'/);
  for(const requirement of ["needs.runtime-service-readback.result == 'success'","needs.runtime-service-readback.outputs.verified == 'true'","needs.publish.result == 'skipped'","needs.deploy.result == 'skipped'","RUNTIME_READBACK_EXPIRED","git rev-parse origin/main","git push origin"])
    assert.ok(approval.includes(requirement),requirement);
});
test("Coordinator verifies explicit media binaries before running Firebase publication fixtures",()=>{
  const verify=job(coordinator,"verify");
  const ffmpeg=verify.indexOf("export FFMPEG_PATH=/usr/bin/ffmpeg");
  const ffprobe=verify.indexOf("export FFPROBE_PATH=/usr/bin/ffprobe");
  const fixture=verify.indexOf("dist/workflows/bbc-firebase-sync.test.js");
  assert.ok(ffmpeg>=0&&ffprobe>=0&&fixture>ffmpeg&&fixture>ffprobe);
  assert.match(verify,/sudo apt-get install -y ffmpeg/);
  assert.ok(verify.includes('"$FFMPEG_PATH" -version'));
  assert.ok(verify.includes('"$FFPROBE_PATH" -version'));
});
