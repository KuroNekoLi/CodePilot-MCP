import type Database from "better-sqlite3";
import { expandProjectAliases } from "./aliases.js";
import { projectToken } from "./lexical-index.js";
import { foldText, LEXICAL_INDEX_VERSION, normalizeQuery, queryTerms, quoteMatch } from "./normalize.js";
import { visibleMemorySql, type MemoryRow, type VisibilityParams } from "./policy.js";

type MatchKind = "exact_identifier" | "phrase" | "all_terms" | "alias" | "coverage" | "semantic" | "expansion";
export type LexicalHit = { id: string; match_kind: MatchKind; matched_terms: string[] };
const MAX_CANDIDATES = 100;
const negations = new Set(["not", "no", "不", "未"]);

export function legacyMatch(query: string) {
  return query.trim().split(/\s+/).map(quoteMatch).join(" AND ");
}

export function searchLegacy(db: Database.Database, visibility: VisibilityParams, query: string, limit: number) {
  return db.prepare(`SELECT m.* FROM memories_fts
    JOIN memories m ON m.id = memories_fts.memory_id
    WHERE memories_fts MATCH @query AND memories_fts.project_id = @projectId AND ${visibleMemorySql}
    ORDER BY bm25(memories_fts), m.updated_at DESC, m.id LIMIT @limit`)
    .all({ ...visibility, query: legacyMatch(query), limit }) as MemoryRow[];
}

export function searchLexical(db: Database.Database, visibility: VisibilityParams, query: string, limit: number) {
  const plan = normalizeQuery(query);
  const candidates = new Map<string, LexicalHit>();
  let budget = MAX_CANDIDATES;
  if (plan.identifiers.length) {
    const exact = db.prepare(`WITH wanted(original, normalized) AS (
        SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(@identifiers)
      )
      SELECT m.id, json_group_array(DISTINCT wanted.original) AS terms
      FROM wanted JOIN memory_identifiers i ON i.normalized_identifier = wanted.normalized AND i.project_id = @projectId
      JOIN memories m ON m.id = i.memory_id
      WHERE ${visibleMemorySql}
      GROUP BY m.id
      ORDER BY count(DISTINCT wanted.normalized) DESC,
        count(DISTINCT CASE WHEN wanted.original = i.original_identifier THEN wanted.original END) DESC,
        max(i.field = 'title') DESC, m.id LIMIT @limit`).all({
        ...visibility, identifiers: JSON.stringify(plan.identifiers.map((id) => [id, foldText(id)])), limit: budget,
      }) as Array<{ id: string; terms: string }>;
    for (const { id, terms } of exact) {
      candidates.set(id, { id, match_kind: "exact_identifier", matched_terms: (JSON.parse(terms) as string[]).sort() });
    }
    budget -= exact.length;
  }

  const fts = db.prepare(`SELECT m.id, f.title, f.body, f.identifiers, f.cjk_tokens
    FROM memories_lexical_v2 f JOIN memory_lexical_state s ON s.rowid = f.rowid AND s.project_id = @projectId
    JOIN memories m ON m.id = s.memory_id
    WHERE memories_lexical_v2 MATCH @query AND f.project_id = @projectId AND f.memory_id = m.id
      AND s.index_version = @indexVersion AND ${visibleMemorySql}
      AND m.id NOT IN (SELECT value FROM json_each(@seen))
    ORDER BY bm25(memories_lexical_v2, 4, 1, 6, 2, 2, 0), m.id LIMIT @limit`);
  const token = quoteMatch(projectToken(visibility.projectId));
  function collect(terms: string[], kind: MatchKind, operator: " AND " | " OR ", cap: number) {
    if (!terms.length || !budget || candidates.size >= limit) return;
    const requiresNegation = terms.some((term) => negations.has(term));
    const rows = fts.all({
      ...visibility, indexVersion: LEXICAL_INDEX_VERSION, seen: JSON.stringify([...candidates.keys()]),
      query: `project_token : ${token} AND (${terms.map(quoteMatch).join(operator)})`, limit: Math.min(cap, budget),
    }) as Array<{ id: string; title: string; body: string; identifiers: string; cjk_tokens: string }>;
    budget -= rows.length;
    const ranked = rows.map((row) => {
      const words = new Set([...(row.title + " " + row.body).match(/[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/gu) ?? [],
        ...row.identifiers.split(" "), ...row.cjk_tokens.split(" ")]);
      const matched = terms.filter((term) => words.has(term));
      return { row, matched };
    });
    if (operator === " OR ") ranked.sort((a, b) => b.matched.length - a.matched.length);
    for (const { row, matched } of ranked) {
      if (operator === " OR " && (matched.length < (terms.length > 1 ? Math.max(2, Math.ceil(terms.length * .4)) : 1)
          || (requiresNegation && !matched.some((term) => negations.has(term))))) continue;
      const phrase = plan.phrase && (row.title.includes(plan.phrase) || row.body.includes(plan.phrase));
      candidates.set(row.id, { id: row.id, match_kind: phrase ? "phrase" : kind, matched_terms: matched.length ? matched : terms });
    }
  }

  if (plan.terms.length > 1 && !/\p{Script=Han}/u.test(plan.phrase) && queryTerms(plan.phrase).length) {
    collect([plan.phrase], "phrase", " AND ", 16);
  }
  collect(plan.terms, "all_terms", " AND ", 24);
  const aliases = candidates.size < limit ? expandProjectAliases(db, visibility.projectId, plan.phrase) : [];
  for (const terms of aliases) collect(terms, "alias", " AND ", 8);
  for (const terms of aliases) collect(terms, "alias", " OR ", 8);
  if (plan.terms.length > 1) collect(plan.terms, "coverage", " OR ", MAX_CANDIDATES);
  return [...candidates.values()].slice(0, limit);
}
