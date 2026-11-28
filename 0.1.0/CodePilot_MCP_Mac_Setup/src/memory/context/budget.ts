import { boundedExcerpt } from "../retrieval/normalize.js";
import { scrubMemoryText } from "../retrieval/redaction.js";

// One UTF-8 byte per estimated token is deliberately conservative when the
// host tokenizer is unknown. Include the JSON brackets, keys and metadata.
export function estimateContextTokens(response: unknown) {
  return Buffer.byteLength(JSON.stringify(response), "utf8");
}

export function contextExcerpt(value: string, limit: number) {
  const clean = scrubMemoryText(value).trim();
  const excerpt = boundedExcerpt(clean, limit);
  if (excerpt === clean) return clean;
  const sentence = excerpt.match(/^([\s\S]+[.!?。！？])\s*[^.!?。！？]*…$/u)?.[1];
  return sentence && [...sentence].length >= Math.floor(limit * .55) ? sentence + "…" : excerpt;
}
