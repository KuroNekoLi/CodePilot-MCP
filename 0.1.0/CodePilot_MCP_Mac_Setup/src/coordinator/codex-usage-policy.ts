export type ProviderWindow =
  | {readonly status:"APPLICABLE";readonly remaining:number;readonly resetsAtMs:number}
  | {readonly status:"NOT_APPLICABLE";readonly evidence:string;readonly remaining?:never;readonly resetsAtMs?:never}
  | {readonly status:"UNKNOWN";readonly remaining?:never;readonly resetsAtMs?:never};

export type ProviderUsageWindows = {readonly fiveHour:ProviderWindow;readonly weekly:ProviderWindow};
export const PRO_CODEX_WINDOW_POLICY="openai-help:20001516:2026-12-12";
export const STOP_REMAINING=10;
export const FIRST_QUALIFICATION_REMAINING=20;

export function minimumApplicable(windows:ProviderUsageWindows):number|undefined {
  const candidates=[windows.fiveHour,windows.weekly];
  if(candidates.some(window=>window.status==="UNKNOWN"||
    window.status==="NOT_APPLICABLE"&&window.evidence!==PRO_CODEX_WINDOW_POLICY)) return undefined;
  const values=candidates.filter(window=>window.status==="APPLICABLE").map(window=>window.remaining);
  if(!values.length||!values.every(value=>Number.isFinite(value)&&value>=0&&value<=100)) return undefined;
  return Math.min(...values);
}
