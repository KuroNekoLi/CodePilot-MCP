import type Database from "better-sqlite3";
import { foldText, MAX_ALIAS_EXPANSIONS, MAX_QUERY_TERMS, normalizeText, queryTerms } from "./normalize.js";

export type AliasInput = { canonical: string; alias: string; locale: string; status: "approved" | "disabled" };
const ALIAS_MAX_LENGTH = 80;
const MAX_ALIAS_ROWS = 512;
const MAX_ALIAS_LOOKUPS = 256;

export function replaceProjectAliases(db: Database.Database, projectId: string, items: AliasInput[], source: string, mode: "replace" | "merge" = "replace") {
  if (items.length > MAX_ALIAS_ROWS) throw new Error("MEMORY_ALIAS_GLOSSARY_TOO_LARGE");
  const pairs = items.map((entry) => {
    const canonical = normalizeText(entry.canonical);
    const alias = normalizeText(entry.alias);
    const canonicalKey = foldText(canonical);
    const aliasKey = foldText(alias);
    if (!canonicalKey || !aliasKey || canonicalKey === aliasKey || canonical.length > ALIAS_MAX_LENGTH ||
        alias.length > ALIAS_MAX_LENGTH || !queryTerms(canonicalKey).length || !queryTerms(aliasKey).length) {
      throw new Error("INVALID_MEMORY_ALIAS");
    }
    return { ...entry, canonical, alias, canonicalKey, aliasKey };
  });
  const updatedAt = new Date().toISOString();
  return db.transaction(() => {
    if (mode === "replace") db.prepare("DELETE FROM memory_aliases WHERE project_id = ?").run(projectId);
    const insert = db.prepare(`INSERT INTO memory_aliases(project_id, canonical, canonical_key, alias, alias_key, locale, status, source, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)${mode === "merge" ? " ON CONFLICT(project_id,canonical_key,alias_key,locale) DO NOTHING" : ""}`);
    let inserted=0;
    for (const entry of pairs) {
      inserted+=insert.run(projectId, entry.canonical, entry.canonicalKey, entry.alias, entry.aliasKey, entry.locale, entry.status, source, updatedAt).changes;
    }
    const total=mode==="replace"?pairs.length:Number(db.prepare("SELECT count(*) FROM memory_aliases WHERE project_id=?").pluck().get(projectId));
    if(total>MAX_ALIAS_ROWS)throw Error("MEMORY_ALIAS_GLOSSARY_TOO_LARGE");
    return { alias_count: total, ...(mode==="merge"?{inserted,preserved:total-inserted,skipped:pairs.length-inserted}:{}) };
  }).immediate();
}

function aliasKeys(phrase: string) {
  const keys = new Set<string>();
  const words = [...phrase.matchAll(/[\p{Script=Han}]+|[^\p{Script=Han}\s\p{P}]+/gu)];
  for (let start = 0; start < words.length && keys.size < MAX_ALIAS_LOOKUPS; start++) {
    for (let end = start; end < Math.min(words.length, start + 6) && keys.size < MAX_ALIAS_LOOKUPS; end++) {
      const key = phrase.slice(words[start]!.index, words[end]!.index! + words[end]![0].length);
      if (key.length <= ALIAS_MAX_LENGTH) keys.add(key);
    }
    if (/^\p{Script=Han}/u.test(words[start]![0])) {
      const chars = [...words[start]![0]];
      for (let i = 0; i < chars.length && keys.size < MAX_ALIAS_LOOKUPS; i++) {
        for (let width = 2; width <= Math.min(12, chars.length - i) && keys.size < MAX_ALIAS_LOOKUPS; width++) {
          keys.add(chars.slice(i, i + width).join(""));
        }
      }
    }
  }
  return [...keys];
}

export function expandProjectAliases(db: Database.Database, projectId: string, phrase: string) {
  // Query-time lookup makes an approved glossary replacement visible atomically
  // without reindexing or copying alias text into each matching document.
  const keys = aliasKeys(phrase);
  if (!keys.length) return [];
  const binds = keys.map(() => "?").join(",");
  const pairs = db.prepare(`SELECT canonical_key, alias_key FROM memory_aliases
    WHERE project_id = ? AND status = 'approved' AND (canonical_key IN (${binds}) OR alias_key IN (${binds}))
    ORDER BY length(alias_key) DESC, canonical_key, alias_key, locale LIMIT ?`).all(projectId, ...keys, ...keys, 24) as
    Array<{ canonical_key: string; alias_key: string }>;
  const variants = new Map<string, string[]>();
  for (const { canonical_key: canonical, alias_key: alias } of pairs) {
    for (const [from, to] of [[canonical, alias], [alias, canonical]] as const) {
      if (!keys.includes(from)) continue;
      // Only replace complete terms. Han substrings are bounded by the
      // configured glossary key and do not recursively expand.
      const escaped = from.replace(/[.*+?^$\{\}()|[\]\\]/g, "\\$&");
      const startsHan = /^\p{Script=Han}/u.test(from);
      const endsHan = /\p{Script=Han}$/u.test(from);
      const pattern = new RegExp((startsHan ? "" : "(?<![\\p{L}\\p{N}])") + escaped +
        (endsHan ? "" : "(?![\\p{L}\\p{N}])"), "gu");
      const expanded = phrase.replace(pattern, () => " " + to + " ");
      if (expanded === phrase) continue;
      const terms = queryTerms(expanded);
      if (terms.length && terms.length <= MAX_QUERY_TERMS && terms.every((term) => term.length <= 200)) {
        variants.set(terms.join("\0"), terms);
      }
      // Natural-language Han questions often contain nontechnical words that
      // prevent an AND match. Also search the approved technical term itself.
      // Preserve negation in the original query; never turn a negative into
      // an affirmative claim. Alias matches remain retrieval leads.
      if (/\p{Script=Han}/u.test(from) && !/[不未無无否莫]/u.test(phrase) && variants.size < MAX_ALIAS_EXPANSIONS) {
        const concept = queryTerms(to);
        if (concept.length && concept.length <= MAX_QUERY_TERMS) variants.set(concept.join("\0"),concept);
      }
      if (variants.size === MAX_ALIAS_EXPANSIONS) return [...variants.values()];
    }
  }
  return [...variants.values()];
}
