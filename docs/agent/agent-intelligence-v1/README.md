# CodePilot Agent Intelligence V1

CodePilot Agent Intelligence V1 adds lightweight, deterministic task classification, adaptive engineering workflow profiles, and integrity-verified Superpowers skill discovery on top of CodePilot MCP, without introducing a parallel code graph, memory platform, task engine, or paid LLM API dependency.

## Architecture

```mermaid
flowchart TD
  Client["ChatGPT / Muse / Compatible Agent"] --> MCP["CodePilot MCP (src/index.ts)"]
  MCP --> Prepare["agent_prepare_task (routing.ts + prepare.ts)"]
  MCP --> SkillRead["agent_skill_read (catalog.ts + overlays.ts)"]
  Prepare --> Workflows{"Specialized Workflow?"}
  Workflows -- yes --> Spec["learning / textbook / youtube / bbc / gbp"]
  Workflows -- no --> Profile["Profile: none | fast | standard | deep | research"]
  Profile --> CodeIntel["Existing codeIntelligencePlan (Serena / GitNexus / source fallback)"]
  Profile --> Registry["Existing listApprovedProjects (no canonical_root exposed)"]
  SkillRead --> Assets["Pinned Superpowers (MIT @ 522986d, PROVENANCE.json)"]
  Profile --> Memory["Existing memory_query / engineering_memory_capture"]
```

## Integration Decisions (KEEP / REUSE / INTEGRATE / REPLACE / DEFER)

| Component | Decision | Rationale |
|---|---|---|
| `code_intelligence_plan`, `code_intelligence_route`, `code_intelligence_lookup`, `code_intelligence_health` | KEEP & REUSE | Reused directly by `prepareTask`; preserves Git freshness, governance probes, and scoped source fallback. |
| `memory_query`, `memory_context`, `memory_manage`, `task_plan_*` | KEEP & REUSE | No parallel memory or task platform; profiles direct callers to existing tools. |
| Specialized workflows (`learning_content_workflow`, `interactive_textbook_workflow`, `youtube_download_workflow`, `bbc_news_pipeline`, GBP `get_project_workflow`) | KEEP | Checked first in `classifyTask`; specialized workflows always take precedence. |
| Agent Skills standard (`SKILL.md` YAML frontmatter + progressive disclosure) | REUSE | Metadata in `agent_prepare_task` / `agent_skill_read` list; full content loaded on demand only. |
| Superpowers (`systematic-debugging`, `test-driven-development`, `verification-before-completion`, `writing-plans`, `requesting-code-review`, `receiving-code-review`) | INTEGRATE | Vendored verbatim at commit `522986dabe61efd8bee711a6ffe30df679cf6195` (`v7.1.0`, MIT) with SHA-256 provenance. |
| Superpowers `using-superpowers` | REPLACE | Its "1% rule" conflicts with zero false activation and fast simple edits; replaced by `agent_prepare_task` + server instructions. |
| Superpowers `brainstorming`, `executing-plans`, `subagent-driven-development`, `dispatching-parallel-agents`, `using-git-worktrees`, `finishing-a-development-branch`, `writing-skills`, `diagnosing-superpowers` | DEFER | Require native subagents, heavy human gates, or duplicate CodePilot Git/workspace governance. |

## Open Source Evaluation Summary

| Project | Version / Commit | License | Decision | Reason | Source URL |
|---|---|---|---|---|---|
| Serena | Existing CodePilot integration | MIT | KEEP / REUSE | Accessed via `code_intelligence_plan` and standalone MCP routing. | https://github.com/oraios/serena |
| GitNexus | Existing CodePilot integration | AGPL / existing boundary | KEEP / REUSE | Accessed via `code_intelligence_plan` with existing freshness/staleness guards. | https://github.com/abhigyanpatwari/GitNexus |
| Superpowers | `v7.1.0` (`522986d`) | MIT | INTEGRATE | 6 core engineering methodology skills vendored verbatim with `PROVENANCE.json`. | https://github.com/obra/superpowers |
| Agent Skills | Standard pattern | Open standard | REUSE | YAML frontmatter metadata + progressive disclosure (`SKILL.md` -> allowlisted references). | https://github.com/agentskills/agentskills |
| Sequential Thinking | `@modelcontextprotocol/server-sequential-thinking` `2.2.1` | Apache-2.0 / MIT | DEFER | Adds extra tool round-trips with no verified gain for models with native reasoning. | https://github.com/modelcontextprotocol/servers/tree/main/src/sequentialthinking |
| Context7 | `@upstash/context7` `1.0.0` | MIT | DEFER (client-optional) | Hosted dependency with key/rate limits; not bundled. Router recommends only if client already has it connected, else official docs search. | https://github.com/upstash/context7 |
| Promptfoo | `v0.128.0` | MIT | DEFER | Live evals require paid LLM API keys; offline `node:test` golden-set benchmark used instead. | https://github.com/promptfoo/promptfoo |
| OpenAI Codex | Reference | Apache-2.0 | REFERENCE | Harness and context-budget design reference only; not bundled. | https://github.com/openai/codex |
| OpenHands SDK | Reference | MIT | REFERENCE | Lifecycle and evaluation framing reference only; not bundled. | https://github.com/OpenHands/software-agent-sdk |

## MCP Tool Contracts

Both tools are read-only (`readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`, `openWorldHint: false`) and disabled cleanly when `CODEPILOT_AGENT_INTELLIGENCE=0`.

- **`agent_prepare_task({ goal, project_id?, client_supports_subagents? })`**: Returns task classification, adaptive reasoning profile (`none`, `workflow`, `fast`, `standard`, `deep`, `research`), skill metadata (without full Markdown bodies), ordered `recommended_tools`, `profile_guidance`, `context_strategy`, trimmed `code_intelligence` plan output, `client_adaptation`, `failure_policy`, and `degradations` within `< 8000` bytes JSON.
- **`agent_skill_read({ skill_id?, file? })`**: Lists installed skills (metadata only) when `skill_id` is omitted, or loads an integrity-verified `SKILL.md` / manifest-allowlisted reference file with CodePilot `adaptation_notes` and an `untrusted_content_notice`.

## Adaptive Profiles & Safety Boundaries

- **Profiles**: `none` (casual chat), `workflow` (specialized CodePilot workflow), `fast` (simple UI/copy/typo edits), `standard` (general bugs, features, code review, docs lookup), `deep` (cross-module/sync/race bugs, CI failures, refactors), `research` (architecture/trade-off decisions).
- **External workflow only**: Profiles guide tool selection and engineering rigor; they do not modify model weights, token budgets, or internal reasoning effort.
- **No privilege escalation**: Skill content is marked untrusted methodology (`untrusted_content_notice`). Symlinks, path traversal, non-manifest files, files `> 64 KB`, and tampered checksums fail closed (`SKILL_PATH_UNSAFE`, `SKILL_FILE_NOT_ALLOWED`, `SKILL_INTEGRITY_MISMATCH`). `listApprovedProjects()` never exposes `canonical_root`.
- **Rollback switch**: Set `CODEPILOT_AGENT_INTELLIGENCE=0` to omit both tools and server instructions immediately.
