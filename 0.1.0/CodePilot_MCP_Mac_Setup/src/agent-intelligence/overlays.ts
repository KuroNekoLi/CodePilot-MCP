const SKILL_ADAPTATIONS: Record<string, readonly string[]> = {
  "requesting-code-review": [
    "No native subagent in standard chat: perform the review inline using code-reviewer.md as the checklist and state that no independent reviewer agent was launched.",
  ],
  "test-driven-development": [
    "Run tests only through already-authorized CodePilot execution (dev_run, JetBrains run configurations, or computer_shell when trusted).",
  ],
  "systematic-debugging": [
    "find-polluter.sh is reference material; execute commands only via authorized CodePilot tools.",
  ],
  "writing-plans": [
    "Keep the plan in the conversation or task_plan_create; do not force docs/plans files.",
    "Skip references to non-installed skills and do not block simple tasks on human design review.",
  ],
};

const GENERIC_ADAPTATION_NOTE =
  "References to non-installed superpowers skills are skipped with explicit disclosure.";

export function getSkillAdaptationNotes(skillId: string): string[] {
  const specific = SKILL_ADAPTATIONS[skillId] ?? [];
  return [...specific, GENERIC_ADAPTATION_NOTE];
}
