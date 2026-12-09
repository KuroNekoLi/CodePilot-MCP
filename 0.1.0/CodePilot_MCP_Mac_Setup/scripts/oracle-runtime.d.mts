export interface OracleRuntimeLayout {
  lock: string;
  fingerprint: string;
  root: string;
  directory: string;
  python: string;
  legacyPython: string;
  ready: string;
}
export function oracleRuntimeLayout(sourceDir: string, env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform, arch?: string): OracleRuntimeLayout;
export function managedOracleRuntimeReady(layout: OracleRuntimeLayout): boolean;
export function resolveOraclePython(sourceDir: string, env?: NodeJS.ProcessEnv): string;
