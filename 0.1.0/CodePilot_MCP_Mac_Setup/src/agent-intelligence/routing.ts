import type { IntelligenceIntent } from "../memory/code-intelligence.js";

export type ReasoningProfile = "none" | "workflow" | "fast" | "standard" | "deep" | "research";

export type SkillRecommendation = {
  id: string;
  load: "required" | "optional";
  reason: string;
};

export type SpecializedWorkflowHint = {
  tool: string;
  args?: Record<string, string>;
  reason: string;
};

export type TaskClassification = {
  type: string;
  profile: ReasoningProfile;
  specialized_workflow: SpecializedWorkflowHint | null;
  skills: SkillRecommendation[];
  code_intelligence_intent: IntelligenceIntent | null;
  context_strategy: string;
  matched_signals: string[];
};

export type ProfileGuidance = {
  steps: string[];
  evidence: string[];
  verification: string[];
  budget_hint: string;
};

const WORKFLOW_RULES: Array<{
  tool: string;
  args?: Record<string, string>;
  reason: string;
  signal: string;
  test: (goal: string) => boolean;
}> = [
  {
    tool: "learning_content_workflow",
    reason: "SRT or English learning material workflow takes precedence over general engineering routing.",
    signal: "workflow:learning_content",
    test: (g) =>
      /(\.srt\b|srt\s*(subtitle|字幕|教材)|英文學習教材|英文教材|製作教學|\.learning\.json|單字片語文法教材)/iu.test(g),
  },
  {
    tool: "interactive_textbook_workflow",
    reason: "Interactive technical textbook publishing workflow takes precedence.",
    signal: "workflow:interactive_textbook",
    test: (g) => /(互動電子書|interactive\s+textbook|技術教材出版|互動教材)/iu.test(g),
  },
  {
    tool: "bbc_news_pipeline",
    reason: "BBC news learning pipeline workflow takes precedence.",
    signal: "workflow:bbc_pipeline",
    test: (g) => /(bbc\s*(pipeline|news|同步|教材|sync)|bbc\s*每日)/iu.test(g),
  },
  {
    tool: "youtube_download_workflow",
    reason: "YouTube download or channel/playlist listing workflow takes precedence.",
    signal: "workflow:youtube_download",
    test: (g) =>
      /\b(youtube|youtu\.be)\b/iu.test(g) &&
      /(download|下載|音檔|playlist|channel|播放清單|頻道|mp3|m4a)/iu.test(g),
  },
  {
    tool: "get_project_workflow",
    args: { task: "api_to_postman" },
    reason: "GBP Angular-to-Postman workflow takes precedence over general engineering routing.",
    signal: "workflow:gbp",
    test: (g) => /\bgbp\b/iu.test(g) && /(postman|api|component|元件|header|bff|ctbc|service\s*xml)/iu.test(g),
  },
];

const ENGINEERING_SIGNAL_RE =
  /(\b(code|bug|fix|error|test|tests|build|deploy|ci|cd|api|function|method|class|module|refactor|review|pr|pull\s+request|repo|repository|commit|branch|git|sdk|docs|documentation|reference|deprecated|upgrade|migrate|migration|architecture|design|implement|feature|button|label|ui|page|screen|crash|exception|stack|sync|race|regression|intermittent|typo|rename|css|style|color|font|spacing|padding|margin|flutter|react|angular|vue|kotlin|java|python|typescript|javascript|sql|oracle|database|db|schema|config|yaml|json|xml|docker|pipeline|workflow|github\s+actions|component|endpoint|service|auth|login|token|server|client|mcp|codebase|serena|gitnexus|copy|icon|patch)\b|專案|程式|程式碼|修復|修正|錯誤|測試|部署|架構|功能|同步|閃退|按鈕|頁面|畫面|介面|文案|文字|顏色|字體|間距|拼字|重構|審查|開發|新增|實作|建置|失敗|異常|無法|壞掉|選型|決策|文件|版本|元件|服務|資料庫|權限|單檔|搬移|跨模組|意見|差異|確認鍵)/iu;

const DOMAIN_ISSUE_SIGNAL_RE =
  /(同步問題|效能問題|記憶體問題|閃退問題|登入問題|權限問題|建置問題|程式問題|相容問題)/iu;

const CI_FAILURE_RE =
  /(ci\s*(失敗|failed|failure|error|broken|red)|github\s+actions|pipeline\s*(failed|failure|失敗)|build\s*(failed|failure)|建置失敗|workflow\s*(failed|失敗)|流水線失敗)/iu;

const FAST_SIGNAL_RE =
  /(文字|文案|顏色|字體|間距|typo|拼字|label|按鈕文字|icon|rename\s+(a\s+)?(label|button|text|title)|單檔|small\s+(ui\s+)?(change|edit|fix)|simple\s+(ui\s+)?(edit|fix|change)|padding|margin|copy\s*change|改(成|一下).*(字|色|樣式|間距|標題))/iu;

const STRONG_FAILURE_RE =
  /(\b(crash|exception|broken|regression|race|refactor|intermittent)\b|\berror\b(?!\s*handling)|錯誤(?!處理)|失敗|閃退|無法|異常|同步問題|不同步|重構|跨模組|cross-?module)/iu;

const BUG_SIGNAL_RE =
  /(\b(bug|fix|crash|exception|broken|not\s+working|doesn'?t\s+work)\b|\berror\b(?!\s*handling)|修復|修正|錯誤(?!處理)|壞掉|閃退|失敗|無法|異常|卡住|掛掉|同步問題)/iu;

const COMPLEXITY_SIGNAL_RE =
  /(\b(sync|race|intermittent|cross-?module|regression|end-to-end|deadlock|memory\s+leak|concurrency)\b|同步|間歇|跨模組|整個流程|多個|偶發|併發|記憶體洩漏)/iu;

const REVIEW_RE =
  /(code\s*review|\breview\b|審查|pr\s*review|幫我看\s*pr|看這份\s*pr)/iu;

const REVIEW_FEEDBACK_RE =
  /(收到\s*review|reviewer\s*意見|review\s*feedback|review\s*comments|審查意見|被\s*comment)/iu;

const ARCHITECTURE_RE =
  /(架構|architecture|設計決策|選型|評估方案|trade-?off|migration\s+plan|技術選擇|技術選型|方案比較|system\s+design)/iu;

const DOCS_LOOKUP_RE =
  /((最新|latest).{0,24}(api|sdk|文件|docs|documentation|版本|用法|spec|library|套件|framework)|官方文件|official\s+doc(s|umentation)|api\s+reference|deprecated|upgrade\s+sdk|版本差異|breaking\s+change)/iu;

const REFACTOR_RE =
  /(重構|\brefactor\b|搬移|rename\s+across|拆分模組|extract\s+module)/iu;

const FEATURE_RE =
  /(新增|實作|\bimplement\b|\badd\b|新功能|開發|build\s+(a|an|the)|support\s+for|加上|建立.{0,12}功能)/iu;

const ESCALATION_RE =
  /(跨模組|多個專案|cross-?repo|整個系統)/iu;

const PROFILE_GUIDANCE: Record<Exclude<ReasoningProfile, "none" | "workflow">, ProfileGuidance> = {
  fast: {
    steps: [
      "Locate the target file with code_find, code_source_search, or file_read.",
      "Apply the minimal code_patch.",
      "Run the nearest relevant check and confirm before reporting.",
    ],
    evidence: [
      "Read the target lines before editing.",
      "Skip memory or graph research unless the edit fails or reveals wider impact.",
    ],
    verification: [
      "Observe build/test/lint command output or exact edited lines.",
      "Expand depth only for new evidence or unresolved hypotheses.",
    ],
    budget_hint: "about 3-6 tool calls",
  },
  standard: {
    steps: [
      "Query approved memory once with memory_query if project context is needed.",
      "Run code_intelligence_plan (when a project_id is known) to pick native tools, Serena, or scoped search.",
      "Design concisely, implement with tests, and verify before completion.",
    ],
    evidence: [
      "Separate discovery leads from verified source reads.",
      "Cite exact file paths and observed test/build outputs.",
    ],
    verification: [
      "Run targeted tests and verify passing output in the current run.",
      "Expand depth only for new evidence or unresolved hypotheses.",
    ],
    budget_hint: "about 6-14 tool calls",
  },
  deep: {
    steps: [
      "Search prior incidents via memory_query.",
      "Reproduce the issue and collect objective logs, traces, or source evidence.",
      "List candidate hypotheses with explicit confirm/refute evidence before editing.",
      "Write a failing test first, apply the root-cause fix, and run regression tests.",
      "Verify completion with fresh command output and capture reusable findings via engineering_memory_capture.",
    ],
    evidence: [
      "Confirm root cause across callers/callees before proposing a fix.",
      "Treat graph hits and historical memory as leads until verified in current source.",
    ],
    verification: [
      "Fresh failing-then-passing test evidence plus regression suite.",
      "Expand depth only for new evidence or unresolved hypotheses.",
    ],
    budget_hint: "deep investigation; expand only on new evidence",
  },
  research: {
    steps: [
      "Consult memory_query and knowledge_search for prior decisions and constraints.",
      "Compare at least two alternatives using official documentation and current source.",
      "Run code_intelligence_plan with intent=impact to assess blast radius.",
      "Record a structured decision summary with trade-offs and limitations.",
    ],
    evidence: [
      "At least 2 alternatives with cited official sources and observed repo impact.",
      "Distinguish verified static evidence from unverified assumptions.",
    ],
    verification: [
      "Verify versions, licenses, compatibility, and rollback impact.",
      "Expand depth only for new evidence or unresolved hypotheses.",
    ],
    budget_hint: "bounded research; stop once decision criteria are evidenced",
  },
};

export function getProfileGuidance(profile: ReasoningProfile): ProfileGuidance | null {
  if (profile === "none" || profile === "workflow") return null;
  return PROFILE_GUIDANCE[profile];
}

function escalateIfNeeded(
  classification: TaskClassification,
  goal: string,
): TaskClassification {
  if (classification.profile === "none" || classification.profile === "workflow") {
    return classification;
  }
  if (!ESCALATION_RE.test(goal)) {
    return classification;
  }
  const matched_signals = [...classification.matched_signals, "escalation:cross_scope"];
  if (classification.profile === "fast") {
    return {
      ...classification,
      profile: "standard",
      matched_signals,
    };
  }
  if (classification.profile === "standard") {
    return {
      ...classification,
      profile: "deep",
      code_intelligence_intent:
        classification.code_intelligence_intent === "symbol"
          ? "impact"
          : classification.code_intelligence_intent,
      matched_signals,
    };
  }
  return { ...classification, matched_signals };
}

export function classifyTask(goal: string): TaskClassification {
  const trimmed = goal.trim();

  // 1. Specialized workflows take precedence
  for (const wf of WORKFLOW_RULES) {
    if (wf.test(trimmed)) {
      return {
        type: "specialized_workflow",
        profile: "workflow",
        specialized_workflow: {
          tool: wf.tool,
          ...(wf.args ? { args: wf.args } : {}),
          reason: wf.reason,
        },
        skills: [],
        code_intelligence_intent: null,
        context_strategy: `Use specialized workflow tool '${wf.tool}' instead of generic engineering skills.`,
        matched_signals: [wf.signal],
      };
    }
  }

  // 2. Casual conversation without engineering signal
  if (!ENGINEERING_SIGNAL_RE.test(trimmed) && !DOMAIN_ISSUE_SIGNAL_RE.test(trimmed)) {
    return {
      type: "conversation",
      profile: "none",
      specialized_workflow: null,
      skills: [],
      code_intelligence_intent: null,
      context_strategy: "none: respond directly without invoking engineering tools or skills.",
      matched_signals: [],
    };
  }

  // 3. CI failure
  if (CI_FAILURE_RE.test(trimmed)) {
    return escalateIfNeeded(
      {
        type: "ci_failure",
        profile: "deep",
        specialized_workflow: null,
        skills: [
          { id: "systematic-debugging", load: "required", reason: "Investigate CI failure root cause before changing config or tests." },
          { id: "verification-before-completion", load: "required", reason: "Verify reproduced build/CI step passes after fix." },
        ],
        code_intelligence_intent: "memory",
        context_strategy: "Inspect CI logs, recent commits, and prior incident memory before editing.",
        matched_signals: ["ci_failure"],
      },
      trimmed,
    );
  }

  // 4. Fast simple edit (only when no strong failure signal)
  if (FAST_SIGNAL_RE.test(trimmed) && !STRONG_FAILURE_RE.test(trimmed)) {
    return escalateIfNeeded(
      {
        type: "simple_edit",
        profile: "fast",
        specialized_workflow: null,
        skills: [
          { id: "verification-before-completion", load: "optional", reason: "Optional checklist for quick verification after a minimal edit." },
        ],
        code_intelligence_intent: "simple_edit",
        context_strategy: "minimal: locate exact target file and apply smallest diff without broad exploration.",
        matched_signals: ["fast_simple_edit"],
      },
      trimmed,
    );
  }

  // 5. Cross-module or sync/race bug
  const hasBug = BUG_SIGNAL_RE.test(trimmed) || DOMAIN_ISSUE_SIGNAL_RE.test(trimmed);
  if (hasBug && COMPLEXITY_SIGNAL_RE.test(trimmed)) {
    return escalateIfNeeded(
      {
        type: "cross_module_bug",
        profile: "deep",
        specialized_workflow: null,
        skills: [
          { id: "systematic-debugging", load: "required", reason: "Root-cause investigation and hypothesis testing for complex/sync failure." },
          { id: "test-driven-development", load: "required", reason: "Capture failing reproduction test before applying fix." },
          { id: "verification-before-completion", load: "required", reason: "Verify reproduction and regression suite pass after fix." },
        ],
        code_intelligence_intent: "call_chain",
        context_strategy: "Trace end-to-end call chain, state transitions, and prior incidents before fixing.",
        matched_signals: ["bug_signal", "complexity_signal"],
      },
      trimmed,
    );
  }

  // 6. General bug
  if (hasBug) {
    return escalateIfNeeded(
      {
        type: "bug_fix",
        profile: "standard",
        specialized_workflow: null,
        skills: [
          { id: "systematic-debugging", load: "required", reason: "Trace root cause before fixing." },
          { id: "verification-before-completion", load: "required", reason: "Confirm fix with fresh test/command evidence." },
          { id: "test-driven-development", load: "optional", reason: "Add regression test if test suite is available." },
        ],
        code_intelligence_intent: "symbol",
        context_strategy: "Focused symbol/source lookup around failing component and verification.",
        matched_signals: ["bug_signal"],
      },
      trimmed,
    );
  }

  // 7. Code review
  if (REVIEW_RE.test(trimmed)) {
    const isFeedback = REVIEW_FEEDBACK_RE.test(trimmed);
    return escalateIfNeeded(
      {
        type: "code_review",
        profile: "standard",
        specialized_workflow: null,
        skills: [
          isFeedback
            ? { id: "receiving-code-review", load: "required", reason: "Evaluate review feedback rigorously against codebase evidence before applying changes." }
            : { id: "requesting-code-review", load: "required", reason: "Perform structured inline code review against requirements and diff." },
          { id: "verification-before-completion", load: "optional", reason: "Confirm any post-review checks before reporting." },
        ],
        code_intelligence_intent: "impact",
        context_strategy: "Inspect changed files, callers, and test coverage for review precision.",
        matched_signals: [isFeedback ? "review_feedback" : "code_review"],
      },
      trimmed,
    );
  }

  // 8. Architecture / technical decision
  if (ARCHITECTURE_RE.test(trimmed)) {
    return escalateIfNeeded(
      {
        type: "architecture_decision",
        profile: "research",
        specialized_workflow: null,
        skills: [
          { id: "writing-plans", load: "optional", reason: "Optional structured plan template once a direction is chosen." },
        ],
        code_intelligence_intent: "impact",
        context_strategy: "Evaluate >= 2 alternatives with official sources, repo impact analysis, and trade-offs.",
        matched_signals: ["architecture_decision"],
      },
      trimmed,
    );
  }

  // 9. Version-aware / latest official docs lookup
  if (DOCS_LOOKUP_RE.test(trimmed)) {
    return escalateIfNeeded(
      {
        type: "docs_lookup",
        profile: "standard",
        specialized_workflow: null,
        skills: [],
        code_intelligence_intent: null,
        context_strategy:
          "official_docs: Use Context7 only if the client already has it connected; otherwise search official documentation; cite version and date.",
        matched_signals: ["docs_lookup"],
      },
      trimmed,
    );
  }

  // 10. Refactor
  if (REFACTOR_RE.test(trimmed)) {
    return escalateIfNeeded(
      {
        type: "refactor",
        profile: "deep",
        specialized_workflow: null,
        skills: [
          { id: "test-driven-development", load: "required", reason: "Protect existing behavior with tests before/during refactoring." },
          { id: "verification-before-completion", load: "required", reason: "Verify full affected test suite passes after refactoring." },
        ],
        code_intelligence_intent: "impact",
        context_strategy: "Map all references and impact radius before moving or renaming code.",
        matched_signals: ["refactor"],
      },
      trimmed,
    );
  }

  // 11. Feature development
  if (FEATURE_RE.test(trimmed)) {
    return escalateIfNeeded(
      {
        type: "feature",
        profile: "standard",
        specialized_workflow: null,
        skills: [
          { id: "test-driven-development", load: "required", reason: "Drive new feature behavior with failing-then-passing tests." },
          { id: "verification-before-completion", load: "required", reason: "Verify build and tests pass before claiming completion." },
          { id: "writing-plans", load: "optional", reason: "Optional step breakdown for multi-file feature work." },
        ],
        code_intelligence_intent: "symbol",
        context_strategy: "Inspect related modules, patterns, and existing tests before implementing.",
        matched_signals: ["feature"],
      },
      trimmed,
    );
  }

  // 12. Engineering fallback
  return escalateIfNeeded(
    {
      type: "engineering_general",
      profile: "standard",
      specialized_workflow: null,
      skills: [
        { id: "verification-before-completion", load: "optional", reason: "Verify claims against observed tool output." },
      ],
      code_intelligence_intent: "memory",
      context_strategy: "Gather scoped project context and verify before acting.",
      matched_signals: ["engineering_fallback"],
    },
    trimmed,
  );
}
