export const LEXICAL_INDEX_VERSION = 1;
export const MAX_QUERY_TERMS = 48;
export const MAX_ALIAS_EXPANSIONS = 6;
const stopWords = new Set(["a", "an", "the", "how", "does", "do", "did", "what", "which", "where", "when", "why", "can", "could", "would", "please", "tell", "me", "about", "is", "are", "was", "were", "of", "in", "to", "for", "and", "or"]);
const Han = /^\p{Script=Han}$/u;
const cjkSpan = /\p{Script=Han}+/gu;
const generalToken = /[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/gu;
const technicalToken = /(?:\/[\p{L}\p{N}_-]+(?:\/[\p{L}\p{N}_{}-]+)*|[A-Za-z0-9][A-Za-z0-9_]*(?:[./-][A-Za-z0-9_]+)*)/gu;
const segmenter = new Intl.Segmenter("und", { granularity: "grapheme" });

export function normalizeText(text: string) {
  return text.normalize("NFKC").replace(/[‘’]/g, "'").replace(/[“”]/g, '"')
    .replace(/\s+/gu, " ").trim();
}

export function foldText(text: string) {
  return normalizeText(text).toLowerCase().normalize("NFD").replace(/(\p{Script=Latin})\p{M}+/gu, "$1").normalize("NFC");
}

export function identifiers(text: string): string[] {
  return [...new Set((normalizeText(text).match(technicalToken) ?? []).filter((token) =>
    token.length <= 200 && (/[_./-]/.test(token) || /[a-z][A-Z]|[A-Z]{2}[a-z]|[A-Za-z]\d|\d[A-Za-z]/.test(token)
      || /^[A-Z]{2,}$/.test(token))))];
}

function identifierParts(text: string) {
  return identifiers(text).flatMap((identifier) =>
    foldText(identifier.replace(/([A-Z])([A-Z][a-z])/g, "$1 $2")
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .replace(/([A-Za-z])(\d)|(?<=\d)(?=[A-Za-z])/g, (_match, letter, digit) => letter ? letter + " " + digit : " "))
      .match(generalToken) ?? []);
}

function cjkTokens(text: string, document: boolean) {
  const output: string[] = [];
  for (const match of text.matchAll(cjkSpan)) {
    const chars = [...match[0]];
    for (let i = 0; i < chars.length; i++) {
      const a = chars[i]!;
      if (i + 1 < chars.length) output.push(a + chars[i + 1]);
      if (document || chars.length === 1 || a === "不" || a === "未") output.push(a);
    }
  }
  return output;
}

function splitWords(text: string) {
  return foldText(text).replace(cjkSpan, " ").match(generalToken) ?? [];
}

export function normalizeDocument(title: string, body: string, sourceRef: string) {
  const fieldText = { title, body, source_ref: sourceRef };
  const entries = Object.entries(fieldText).flatMap(([field, text]) =>
    identifiers(text).map((original) => ({ field, original, normalized: foldText(original) })));
  const allText = [title, body, sourceRef].join(" ");
  return {
    title: foldText(title), body: foldText(body),
    identifierTokens: [...new Set(identifierParts(allText))].join(" "),
    cjk: cjkTokens(allText, true).join(" "), entries,
  };
}

export function queryTerms(text: string) {
  const ids = new Set(identifiers(text).map(foldText));
  const literal = splitWords(text).filter((term) => !ids.has(term) && (!stopWords.has(term) || term === "no"));
  const technical = identifierParts(text);
  // A single Han character is allowed, but only this explicit query receives
  // unigram matching. Negative particles retain coverage in longer phrases.
  const cjk = cjkTokens(text, false).filter((term) => [...term].length > 1 || Han.test(text) || term === "不" || term === "未");
  return [...new Set([...literal, ...technical, ...cjk])];
}

export function normalizeQuery(input: string) {
  if (!input.trim() || input.length > 500 || Buffer.byteLength(input, "utf8") > 1600 || input.includes("\0")) {
    throw new Error("INVALID_MEMORY_QUERY");
  }
  const text = normalizeText(input);
  const terms = queryTerms(text);
  if (terms.length > MAX_QUERY_TERMS || terms.some((term) => term.length > 200)) throw new Error("INVALID_MEMORY_QUERY");
  const exactIdentifiers = identifiers(text).filter((id) => !/^[A-Z]{2,}$/u.test(id)
    || foldText(text).replace(/[^\p{L}\p{N}]/gu, "") === foldText(id));
  return { text, terms, identifiers: exactIdentifiers.slice(0, 12), phrase: foldText(text) };
}

export function quoteMatch(term: string) {
  return '"' + term.replaceAll('"', '""') + '"';
}

export function boundedExcerpt(content: string, length = 320) {
  const limit = [...segmenter.segment(content)].slice(0, length + 1);
  if (limit.length <= length) return content;
  return content.slice(0, limit[length]!.index).trimEnd() + "…";
}
