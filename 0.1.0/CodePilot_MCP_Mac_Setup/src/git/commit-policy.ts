// Shared policy for every project and every CodePilot agent session.
export const COMMIT_MESSAGE_INSTRUCTIONS =
  "For every user-authorized Git commit, including computer_shell/native Terminal fallbacks, use Conventional Commits with a Traditional Chinese (zh-TW) summary: type: 繁體中文摘要, e.g. fix: 修正字幕跳轉與高亮不同步的問題. Optional scope and breaking-change ! are allowed. Choose type by the actual change (feat, fix, refactor, perf, test, docs, style, build, ci, chore, revert). English identifiers and technical terms may appear within the Chinese summary. Prefer git_manage where supported; never bypass commit validation by switching to Terminal. Review the intended staged files and test results before committing; do not push without explicit authorization. This policy does not rewrite existing Git history.";

const subjectPattern = /^(feat|fix|refactor|perf|test|docs|style|build|ci|chore|revert)(?:\([a-zA-Z0-9][a-zA-Z0-9._/-]*\))?!?: (\S.*)$/u;

// Unicode Han presence is an objective minimum, not a Traditional/Simplified
// classifier. Many characters are shared; the agent must author zh-TW.
export function validateCommitSubject(message: string): void {
  const subject = message.split(/\r?\n/u, 1)[0] ?? "";
  const match = subjectPattern.exec(subject);
  if (!match || subject.trimEnd() !== subject || !/\p{Script=Han}/u.test(match[2] ?? "")) {
    throw new Error("GIT_COMMIT_MESSAGE_POLICY_INVALID");
  }
}
