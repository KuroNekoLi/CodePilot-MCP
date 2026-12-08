# BBC Quality Policy V2

Policy ID: `bbc-quality-policy-v2`. Scope: Coordinator-mode BBC learning material,
including historical Recovery Lease jobs. Legacy workflow is unchanged.

## Acceptance objective

Preserve meaningful speech, attribution, factual meaning, learning targets,
intelligible English and natural faithful Traditional Chinese. This is a learning
subtitle, not forensic verbatim transcription. Never invent speech, replace
an actual quote with materially different English, or treat an ASR consensus
as proof. Explicitly distinguish foreign-language translation from English
original speech. Do not create learning examples from uncertain words.

| Severity | Decision |
| --- | --- |
| P0 | Material omission, reversal/negation, attribution, serious factual/translation error, meaningful speech coverage or audio mismatch. Must resolve. |
| P1 | Material name, amount, date, term, wording/grammar, translation or learning-target error/uncertainty. Must resolve. |
| P2 | Non-material hesitation, filler, harmless repetition/wording variation, non-essential background event. May accept with evidence and rationale. |
| P3 | Cosmetic punctuation, spacing, capitalization. Normalize or accept with evidence and rationale. |
| Unknown | Hold until the material impact can be assessed. Never assume P2. |

The material-impact question: would the competing readings change meaning,
facts, attribution, comprehension, a learning target or timing? If yes, classify
P0/P1. If no, record the evidence and why. A filler in a grammar lesson can be
material; a background chant carrying a key slogan can be material. An unclear
word in a material claim remains blocking. Format defects that violate SRT,
anchor, schema or hash checks are hard gates, not cosmetic P3.

## Evidence and convergence

1. Review complete audio-derived text against subtitle timing, including
   start/end and suspicious gaps. A full ASR pass or full verified source
   captions corroborated with actual audio can provide coverage; targeted-only
   ASR and structural/native checks cannot. Check meaningful omissions, not
   just timestamp gaps. A quiet segment is not automatically silence.
2. Review all English and Traditional Chinese in context. Two contextual
   rounds by default; reuse verified previous rounds when their coverage
   and exact hashes still apply. No blanket requirement for a second human
   listening pass on every cue. Review material discrepancies in actual
   audio, and check names/facts with authoritative references as appropriate.
3. One full ASR by default. At most three materially distinct targeted attempts
   per span, including previous attempts. A second full pass or third semantic
   review needs a concrete improvement path. Stop after two consecutive
   no-improvement rounds. P2/P3 alone must not trigger retries.
4. Preserve original severity and disposition, evidence hashes, method,
   model/version, covered cue/time, attempts, decision, reason and next condition.
   A change of severity must be justified by evidence; the new policy is not
   itself audio evidence.
5. One V2 reassessment of an old hold is allowed under a fresh Recovery Lease
   using existing verified evidence. If it genuinely resolves the old blocker,
   submit the current-fence recovery_review receipt with the actual evidence and
   resolution. If any material uncertainty or coverage gap remains, checkpoint
   REVIEW_REQUIRED, release and move on. Do not repeatedly reclaim unchanged jobs.
   FAILED/BLOCKED infrastructure failures still need actual prerequisite repair.
   Do not require later-stage subtitle coverage for an infrastructure-only
   recovery at an earlier stage; the checker is for semantic acceptance.

## Decision record checker

Worker-side command, from a built runtime:

```sh
node scripts/bbc-quality-policy.mjs path/to/decision.json
```

Exit 0 = SEMANTIC_ACCEPTED, exit 2 = REVIEW_REQUIRED or invalid input.
The checker verifies decision-record consistency only. It cannot assess audio
truth, confirm provenance, compare actual file hashes, verify full coverage,
authorize publication, or replace required receipts. The agent must first verify
the cited evidence and current artifact bytes. Keep the record with the central
checkpoint or upload it as an artifact under the active lease. Do not treat the
example below as production evidence or submit it as a receipt.

Illustrative record (all placeholder evidence):

```json
{
  "policy_version": "bbc-quality-policy-v2",
  "hashes": {
    "media": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "subtitle": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
  },
  "coverage": {
    "full_audio_comparison": true,
    "boundaries_and_gaps_reviewed": true,
    "english_context_reviewed": true,
    "traditional_chinese_context_reviewed": true,
    "evidence": ["fixture: verified full ASR and contextual review record"]
  },
  "issues": [
    {
      "id": "cue-1",
      "location": "cue 1, 00:00:00–00:00:03",
      "previous_severity": "P1",
      "severity": "P2",
      "disposition": "accepted_non_material",
      "material_impact": "none",
      "reclassification_reason": "Fixture only: verified non-essential background sound",
      "non_material_reason": "Fixture only: no meaningful speech or learning target omitted",
      "rationale": "Fixture only: retain truthful background-event label",
      "evidence": ["fixture: original audio review"]
    }
  ]
}
```

Use all known issues, including historical unresolved issues; do not omit them to
get a pass. For resolved issues use disposition "resolved" and record the actual
correction/verification rationale and evidence. For remaining issues use
"unresolved"; accepted_non_material is reserved for P2/P3 with no material impact.
Use real cue/time, evidence hashes or stable evidence references; record detailed
coverage and review rounds in quality_convergence. Retain old decisions alongside
new ones rather than deleting historical evidence.

## Regression examples (not adjudications of live jobs)

- Non-essential opening chant: P2 if actual context supports a non-material
  audio-event label; otherwise hold.
- Foreign-language interview with meaningful speech omitted: P0, fix.
- Uncertain short response: P2 only if the surrounding evidence demonstrates
  that no meaning/learning target changes.
- A different subject or meaning in a short phrase: P1 or P0, correct.
- Name spelling and technical terms: verify using actual audio and reliable
  contextual sources. Retain uncertainty when material.
- A long tail: check actual audio/coverage, do not guess silence.

## Unchanged publication gates

After semantic acceptance, finalize reviewed SRT and regenerate/revalidate
dependent Learning JSON when the subtitle changes. Maintain full media decoding,
SRT structural validation, ELP Kit exact anchors and UTF-16 offsets, real Dart
native validation, hash-bound quality receipts, Recovery Lease fencing,
server-owned Publisher, Firebase readback, Coordinator COMPLETED and CSV
verification. Never use the V2 record checker as a publication or L5 receipt.

## Scope and rollout

This phase updates the Skill and adds an advisory decision-record consistency
checker plus regression tests. No Coordinator schema, API, Publisher or existing
hard-gate relaxation. Refresh the Worker release before treating action=skill
as V2 (Coordinator mode Skill version 0.3.0). Reassess the four already-reviewed
jobs with their 22 ASR artifacts in Phase 2, then process the original 73-job
cohort, not deferred discovery. No live job is automatically reclassified.
