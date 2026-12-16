// Shared policy for every project and every CodePilot agent session.
export const COMMIT_MESSAGE_INSTRUCTIONS =
  "Use a Conventional Commit with a Traditional Chinese summary, such as fix: 修正播放器問題. Choose the type from the actual change. Review staged files before committing and push only when authorized. Prefer git_manage; do not switch transports to bypass a rejected review.";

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
