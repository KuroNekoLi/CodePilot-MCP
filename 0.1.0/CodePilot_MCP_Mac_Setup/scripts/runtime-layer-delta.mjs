import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const digestPattern = /^sha256:[0-9a-f]{64}$/;
const manifestTypes = new Set([
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
]);

function layerMap(manifest) {
  if (manifest?.schemaVersion !== 2 || !manifestTypes.has(manifest.mediaType) ||
      !Array.isArray(manifest.layers) || !manifest.layers.length) {
    throw Error("Expected a single-platform image manifest, not an image index");
  }
  const result = new Map();
  for (const layer of manifest.layers) {
    if (!digestPattern.test(layer?.digest ?? "") ||
        !Number.isSafeInteger(layer.size) || layer.size < 0 ||
        typeof layer.mediaType !== "string" || !layer.mediaType.includes("layer")) {
      throw Error("Invalid layer descriptor");
    }
    if (result.has(layer.digest) && result.get(layer.digest) !== layer.size) {
      throw Error("Conflicting descriptor sizes");
    }
    result.set(layer.digest, layer.size);
  }
  return result;
}

export function layerDelta(target, cachedManifests = []) {
  const layers = layerMap(target);
  const cached = new Map();
  for (const manifest of cachedManifests) {
    for (const [digest, size] of layerMap(manifest)) {
      if (cached.has(digest) && cached.get(digest) !== size) throw Error("Conflicting cached sizes");
      cached.set(digest, size);
    }
  }
  const total = [...layers.values()].reduce((sum, size) => sum + size, 0);
  let missing = 0;
  const missingLayers = [];
  for (const [digest, size] of layers) {
    if (cached.has(digest)) {
      if (cached.get(digest) !== size) throw Error("Conflicting target size");
    } else {
      missing += size;
      missingLayers.push({ digest, size });
    }
  }
  if (!Number.isSafeInteger(total) || !Number.isSafeInteger(missing)) throw Error("Layer size overflow");
  return { totalLayerBytes: total, reusedLayerBytes: total - missing,
    missingLayerBytes: missing, missingLayers,
    measurement: "manifest_estimate_not_actual_network_transfer" };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [target, ...cached] = process.argv.slice(2);
  if (!target) throw Error("Usage: node scripts/runtime-layer-delta.mjs TARGET.json [CACHED.json ...]");
  const read = path => JSON.parse(readFileSync(path, "utf8"));
  console.log(JSON.stringify(layerDelta(read(target), cached.map(read)), null, 2));
}
