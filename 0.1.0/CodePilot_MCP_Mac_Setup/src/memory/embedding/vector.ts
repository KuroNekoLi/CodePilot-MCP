import { createHash } from "node:crypto";
import { normalizeText } from "../retrieval/normalize.js";
import { scrubMemoryText } from "../retrieval/redaction.js";

export const EMBEDDING_NORMALIZATION_VERSION = 1;
export const EMBEDDING_MAX_CHUNKS = 64;
export const EMBEDDING_BATCH_SIZE = 8;
const CHUNK_BUDGET = 300;
const OVERLAP = 40;
const segmenter = new Intl.Segmenter("und", { granularity: "grapheme" });

function units(text: string) {
  return [...segmenter.segment(text)].map(({ segment }) => ({
    segment,
    weight: /\p{Script=Han}/u.test(segment) ? 2 : /^[\x00-\x7f]$/u.test(segment) ? 0.45 : 2,
    boundary: /[。？！.!?;；\n\s]/u.test(segment),
  }));
}

export function chunkMemory(title: string, body: string, version = EMBEDDING_NORMALIZATION_VERSION) {
  const normalizedTitle = normalizeText(scrubMemoryText(title));
  const headingUnits = units(normalizedTitle);
  let headingCost = 0;
  let heading = "";
  for (const unit of headingUnits) {
    if (headingCost + unit.weight > 65) break;
    heading += unit.segment;
    headingCost += unit.weight;
  }
  const cleanBody = scrubMemoryText(body).normalize("NFKC");
  const contentHash = createHash("sha256").update(JSON.stringify([version, normalizedTitle, cleanBody])).digest("hex");
  const bodyUnits = units(cleanBody);
  const chunks: string[] = [];
  const budget = CHUNK_BUDGET - Math.ceil(headingCost);
  let start = 0;
  while (start < bodyUnits.length && chunks.length < EMBEDDING_MAX_CHUNKS) {
    let end = start;
    let cost = 0;
    let boundary = start;
    while (end < bodyUnits.length && cost + bodyUnits[end]!.weight <= budget) {
      const current = bodyUnits[end++]!;
      cost += current.weight;
      if (current.boundary && cost >= budget * 0.73) boundary = end;
    }
    if (end < bodyUnits.length && boundary > start) end = boundary;
    const text = normalizeText(bodyUnits.slice(start, end).map(({ segment }) => segment).join(""));
    if (text) chunks.push(heading + "\n" + text);
    if (end === bodyUnits.length) break;
    let overlap = 0;
    let next = end;
    while (next > start + 1 && overlap < OVERLAP) overlap += bodyUnits[--next]!.weight;
    start = next;
  }
  if (!chunks.length && heading) chunks.push(heading);
  if (!chunks.length) throw new Error("EMBEDDING_EMPTY_DOCUMENT");
  return { contentHash, chunks };
}

export function encodeVector(values: readonly number[], dimension: number) {
  if (values.length !== dimension || values.some((value) => !Number.isFinite(value))) throw new Error("EMBEDDING_INVALID_VECTOR");
  const norm = Math.hypot(...values);
  if (!Number.isFinite(norm) || norm < 1e-12) throw new Error("EMBEDDING_INVALID_VECTOR");
  const vector = Buffer.alloc(dimension * 4);
  for (let index = 0; index < dimension; index++) vector.writeFloatLE(values[index]! / norm, index * 4);
  return vector;
}

export function vectorSimilarity(query: Buffer, document: Buffer) {
  if (query.length !== document.length || !query.length || query.length % 4 !== 0) throw new Error("EMBEDDING_INVALID_VECTOR");
  let sum = 0;
  let norm = 0;
  for (let i = 0; i < query.length; i += 4) {
    const value = document.readFloatLE(i);
    sum += query.readFloatLE(i) * value;
    norm += value * value;
  }
  if (!Number.isFinite(sum) || Math.abs(norm - 1) > 1e-3) throw new Error("EMBEDDING_INVALID_VECTOR");
  return Math.min(1, Math.max(-1, sum));
}
