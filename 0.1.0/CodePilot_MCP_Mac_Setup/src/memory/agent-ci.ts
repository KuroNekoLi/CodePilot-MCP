import { execFileSync } from "node:child_process";
import { parseGitHubOrigin } from "./shared/repository-identity.js";
import { scrub } from "./tasks.js";
import { z } from "zod";

export const workflows = z.array(z.string().regex(/^[A-Za-z0-9_.-]{1,128}\.ya?ml$/)).min(1).max(8);
const id = z.number().int().positive().safe();
const run = z.object({
  id, path: z.string(), head_sha: z.string(), head_branch: z.string().nullable(),
  event: z.string(), status: z.string(), conclusion: z.string().nullable(),
  run_attempt: id, pull_requests: z.array(z.object({number:id})).optional()
});
type Observation = {
  workflow: string; status: string; run_id?: number; attempt?: number; pr?: number;
  job?: string; job_id?:number; step?: string; log_url?: string; annotations?: string[];
  log_errors?: string[]; log_status?: "available" | "access_denied" | "unavailable";
};
export type Watch = {
  repository: string; branch: string; sha: string; required: string[];
  event: "push" | "pull_request" | "workflow_dispatch"; pr?: number;
  state: "pending" | "success" | "attention"; deadline: number;
  runs: Observation[]; error?: string; failures: number; repairs: number;
  operation_id?:string;
  previous?: Omit<Watch,"previous">[];
};

// The last receipt for each declared event must succeed on the same revision.
export function outstanding(w:Watch) {
  const latest = new Map([...(w.previous??[]),w].map(receipt=>[receipt.event,receipt]));
  return [...latest.values()].filter(r=>r.sha!==w.sha || r.state!=="success")
    .map(({event,pr,required})=>({event,pr,workflows:required}));
}

export function checkout(root: string) {
  const git = (...args:string[]) => execFileSync("git", args, {
    cwd:root, encoding:"utf8", timeout:5000, windowsHide:true, stdio:["ignore","pipe","ignore"]
  }).trim();
  const repository = parseGitHubOrigin(git("remote","get-url","--push","--all","origin")).full_name;
  const branch = git("symbolic-ref","--short","HEAD");
  const sha = git("rev-parse","--verify","HEAD");
  if (!/^[a-f0-9]{40}$/.test(sha) || !branch) throw Error("AGENT_CHECKOUT_INVALID");
  return { repository, branch, sha };
}

// Only the host may provision a read credential for a specific repository.
// Never follow a URL from a workflow, repository, client or redirect.
async function read(repo: string, suffix: string, signal: AbortSignal) {
  const token = process.env.CODEPILOT_ACTIONS_REPOSITORY?.toLowerCase() === repo
    ? process.env.CODEPILOT_ACTIONS_READ_TOKEN : undefined;
  const response = await fetch("https://api.github.com/repos/" + repo + suffix, {
    signal, redirect:"error", cache:"no-store",
    headers:{Accept:"application/vnd.github+json", ...(token ? {Authorization:"Bearer "+token} : {})}
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw Error([401,403,404].includes(response.status) ? "AGENT_CI_ACCESS" : "AGENT_CI_HTTP");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.length;
      if (size > 4_000_000) throw Error("AGENT_CI_SIZE");
      chunks.push(part.value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } finally { void reader.cancel().catch(()=>{}); }
}

// The signed download URL stays in memory. Never forward GitHub credentials to blob storage.
async function readLog(repo:string, job:number, signal:AbortSignal):Promise<Partial<Observation>> {
  const token=process.env.CODEPILOT_ACTIONS_REPOSITORY?.toLowerCase()===repo
    ? process.env.CODEPILOT_ACTIONS_READ_TOKEN : undefined;
  const response=await fetch("https://api.github.com/repos/"+repo+"/actions/jobs/"+job+"/logs",{
    redirect:"manual",signal,cache:"no-store",headers:token?{Authorization:"Bearer "+token}:{}
  });
  await response.body?.cancel();
  if ([401,403,404].includes(response.status)) return {log_status:"access_denied"};
  if (response.status!==302) return {log_status:"unavailable"};
  const url=new URL(response.headers.get("location")??"");
  if (url.protocol!=="https:" || url.port || url.username || url.password ||
      !/^[a-z0-9-]+\.(blob\.core\.windows\.net|actions\.githubusercontent\.com)$/.test(url.hostname))
    return {log_status:"unavailable"};
  const log=await fetch(url,{redirect:"error",signal,cache:"no-store",credentials:"omit"});
  if (!log.ok || !log.body) {await log.body?.cancel(); return {log_status:"unavailable"};}
  const reader=log.body.getReader();
  const chunks:Uint8Array[]=[];
  let size=0;
  try {
    while(size<2_000_000) {
      const part=await reader.read();
      if (part.done) break;
      chunks.push(part.value.subarray(0,2_000_000-size));
      size+=part.value.length;
    }
    const errors=Buffer.concat(chunks).toString("utf8").split(/\r?\n/)
      .filter(line=>/##\[error\]|not ok |AssertionError|error TS\d+/.test(line)).slice(-6)
      .map(line=>scrub(line).replace(/https?:\/\/\S+/g,"[URL]").slice(0,320));
    return {log_status:"available",log_errors:errors};
  } finally {void reader.cancel().catch(()=>{});}
}

export async function observe(w: Watch, signal: AbortSignal, get = read, logs = readLog): Promise<Watch> {
  const query = new URLSearchParams({head_sha:w.sha, event:w.event, per_page:"100"});
  const data = z.object({total_count:z.number().int(), workflow_runs:z.array(run)}).parse(
    await get(w.repository, "/actions/runs?"+query, signal));
  if (data.total_count !== data.workflow_runs.length) throw Error("AGENT_CI_INCOMPLETE");
  const runs: Observation[] = [];
  for (const workflow of w.required) {
    const matches = data.workflow_runs.filter(r =>
      r.path === ".github/workflows/"+workflow && r.head_sha === w.sha && r.head_branch === w.branch &&
      r.event === w.event && (!w.pr || r.pull_requests?.some(p=>p.number===w.pr)));
    const latest = matches.sort((a,b)=>b.id-a.id || b.run_attempt-a.run_attempt)[0];
    if (!latest) { runs.push({workflow,status:"awaiting_run"}); continue; }
    const status = latest.status === "completed" ? latest.conclusion ?? "unknown" :
      ["queued","in_progress","waiting","requested","pending"].includes(latest.status) ? latest.status : "unknown";
    const pr = w.pr ?? latest.pull_requests?.[0]?.number;
    const item: Observation = { workflow, status, run_id:latest.id, attempt:latest.run_attempt, ...(pr ? {pr} : {}) };
    runs.push(item);
    if (latest.status !== "completed" || status === "success") continue;
    item.log_url = "https://github.com/"+w.repository+"/actions/runs/"+latest.id+"/attempts/"+latest.run_attempt;
    try {
      const jobs = z.object({jobs:z.array(z.object({
        id, name:z.string(), conclusion:z.string().nullable(),
        steps:z.array(z.object({name:z.string(),conclusion:z.string().nullable()})).optional()
      }))}).parse(await get(w.repository, "/actions/runs/"+latest.id+"/attempts/"+latest.run_attempt+"/jobs?per_page=100",signal));
      const job = jobs.jobs.find(j=>j.conclusion===status) ?? jobs.jobs.find(j=>j.conclusion==="failure")
        ?? jobs.jobs.find(j=>j.conclusion==="cancelled" || j.conclusion==="timed_out");
      if (job) {
        item.job_id = job.id;
        item.job = scrub(job.name).slice(0,180);
        item.log_url = "https://github.com/"+w.repository+"/actions/runs/"+latest.id+"/job/"+job.id;
        const step = job.steps?.find(s=>s.conclusion==="failure" || s.conclusion===job.conclusion);
        if (step) item.step = scrub(step.name).slice(0,180);
        Object.assign(item,await logs(w.repository,job.id,signal).catch(()=>({log_status:"unavailable"})));
        const annotations = z.array(z.object({message:z.string()})).parse(
          await get(w.repository,"/check-runs/"+job.id+"/annotations?per_page=5",signal));
        item.annotations = annotations.slice(0,5).map(a=>scrub(a.message).slice(0,400));
      }
    } catch { item.annotations = ["DETAILS_UNAVAILABLE"]; }
  }
  const failed = runs.some(r=>!["success","awaiting_run","queued","in_progress","waiting","requested","pending"].includes(r.status));
  const {error: _error, ...base} = w;
  return {...base, runs, failures:0, state:failed ? "attention" : runs.every(r=>r.status==="success") ? "success" : "pending"};
}
