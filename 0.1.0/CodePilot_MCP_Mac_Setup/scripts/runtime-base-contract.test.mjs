import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {test} from "node:test";
const read = p => readFileSync(new URL("../" + p, import.meta.url), "utf8");
const lock=JSON.parse(read("runtime-base.lock.json"));
const upstream=JSON.parse(read("runtime-base-upstream.lock.json"));
const coordinator=read("Dockerfile.coordinator"), publisher=read("Dockerfile.publisher");
test("both services pin the identical published base and the identical upstream build ABI",()=>{
  assert.equal(lock.schema,1);
  assert.equal(lock.platform,"linux/amd64");
  assert.match(lock.image,/^ghcr\.io\/kuronekoli\/codepilot-runtime-base@sha256:[a-f0-9]{64}$/);
  assert.equal(lock.nodeBase,upstream.nodeBase);
  assert.match(lock.nodeBase,/^docker\.io\/library\/node@sha256:[a-f0-9]{64}$/);
  assert.match(lock.sourceCommit,/^[a-f0-9]{40}$/);
  assert.match(lock.runId,/^[1-9][0-9]*$/);
  for(const dockerfile of [coordinator,publisher]){
    assert.ok(dockerfile.includes("FROM "+lock.image+" AS runtime"));
    assert.ok(dockerfile.split("\n")[0].startsWith("FROM "+lock.nodeBase+" AS "));
    const runtime=dockerfile.split(" AS runtime\n")[1];
    assert.doesNotMatch(runtime,/apt-get|npm (ci|install|prune)/);
    assert.match(runtime,/^USER node$/m);
    assert.ok(runtime.indexOf("chatgpt-learning-kit")<runtime.indexOf("/app/dist"));
  }
});
test("Coordinator production dependencies precede source compilation",()=>{
  assert.match(coordinator,/FROM dependencies AS production-dependencies\nRUN npm prune --omit=dev\n\nFROM dependencies AS build/);
  assert.match(coordinator,/COPY --from=production-dependencies \/app\/node_modules/);
  assert.ok(coordinator.indexOf("COPY --from=production-dependencies")<coordinator.indexOf("COPY --from=build /app/dist"));
});
test("Publisher carries only its explicitly allowlisted lockfile-pinned runtime dependency",()=>{
  const runtime=publisher.split(" AS runtime\n")[1];
  const pkg=JSON.parse(read("package-lock.json")).packages["node_modules/zod"];
  assert.ok(pkg&&!pkg.dev&&pkg.version);
  assert.deepEqual(pkg.dependencies??{},{});
  assert.deepEqual(runtime.split("\n").filter(line=>line.includes("node_modules")),["COPY --from=build --chown=node:node /app/node_modules/zod ./node_modules/zod"]);
  assert.ok(runtime.indexOf("/app/node_modules/zod")<runtime.indexOf("/app/dist/publisher"));
  assert.match(runtime,/USER node\n[^\n]*\nRUN node --input-type=module -e "await import\('\.\/dist\/publisher\/content-identity\.js'\); await import\('\.\/dist\/workflows\/bbc-firebase-sync\.js'\);"/);
  assert.match(runtime,/EXPOSE 8091/);
  assert.match(coordinator,/EXPOSE 8090/);
});
