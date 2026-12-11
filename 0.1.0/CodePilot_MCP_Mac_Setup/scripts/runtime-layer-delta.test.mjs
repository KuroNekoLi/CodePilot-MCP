import assert from "node:assert/strict";
import { test } from "node:test";
import { layerDelta } from "./runtime-layer-delta.mjs";
const layer = (id, size) => ({ mediaType: "application/vnd.oci.image.layer.v1.tar+gzip", digest: "sha256:" + id.repeat(64), size });
const manifest = (...layers) => ({ schemaVersion: 2, mediaType: "application/vnd.oci.image.manifest.v1+json", layers });
const base = layer("a", 200_000_000), deps = layer("b", 50_000_000), oldApp = layer("c", 100_000), newApp = layer("d", 150_000);
test("cold pull estimates all compressed layer bytes", () => {
  assert.equal(layerDelta(manifest(base, deps, newApp)).missingLayerBytes, 250_150_000);
});
test("app-only update transfers only the changed app layer", () => {
  const result = layerDelta(manifest(base, deps, newApp), [manifest(base, deps, oldApp)]);
  assert.equal(result.missingLayerBytes, 150_000);
  assert.equal(result.reusedLayerBytes, 250_000_000);
  assert.deepEqual(result.missingLayers, [{digest: newApp.digest, size: newApp.size}]);
});
test("multiple cached service manifests deduplicate identical layers", () => {
  assert.equal(layerDelta(manifest(base, deps, newApp), [manifest(base, oldApp), manifest(base, deps)]).missingLayerBytes, 150_000);
});
test("unchanged target has zero missing layer bytes", () => {
  assert.equal(layerDelta(manifest(base, newApp), [manifest(base, newApp)]).missingLayerBytes, 0);
});
test("reject indexes, malformed descriptors and conflicting digest sizes", () => {
  assert.throws(() => layerDelta({schemaVersion:2, manifests:[]}));
  assert.throws(() => layerDelta(manifest(layer("g", 3))));
  assert.throws(() => layerDelta(manifest(base), [manifest(layer("a", 3))]));
});
