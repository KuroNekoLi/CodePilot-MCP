import { commandDigest, type Budget } from "./schedule-policy.js";

export type ExecutionCapability = "MCP_TOOLS" | "INTERACTIVE_AGENT" | "AUTONOMOUS_SYNTHETIC" | "AUTONOMOUS_PROVIDER";
export interface ModelExecutionProvider {
  readonly id: string;
  readonly capability: ExecutionCapability;
  readonly maximum: Budget;
  execute(input: { readonly jobId: string; readonly runId: string; readonly attempt: number }): {
    readonly digest: string;
    readonly provider: string;
  };
}

const synthetic: ModelExecutionProvider = Object.freeze({
  id:"synthetic",
  capability:"AUTONOMOUS_SYNTHETIC",
  maximum:Object.freeze({calls:1,tokens:16,currencyMinor:0}),
  execute: (input: {jobId:string;runId:string;attempt:number}) => ({
    digest:commandDigest(["synthetic-model-v1",input.jobId,input.runId,input.attempt]),
    provider:"synthetic",
  }),
});

export function admittedModelProvider(id: string, capability: ExecutionCapability): ModelExecutionProvider | undefined {
  return id === synthetic.id && capability === synthetic.capability ? synthetic : undefined;
}
