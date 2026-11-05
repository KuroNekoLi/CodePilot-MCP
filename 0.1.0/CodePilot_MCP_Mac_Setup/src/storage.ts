import { homedir } from "node:os";
import { resolve } from "node:path";

export function getDataDirectory(): string {
  return resolve(process.env.CODEPILOT_DATA_DIR ?? resolve(homedir(), ".codepilot-mcp"));
}
