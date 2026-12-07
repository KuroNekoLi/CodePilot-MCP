const MAX_CONCURRENT_JOBS = 5;

export const BBC_WORKER_POOL = {
  version: 1,
  max_concurrent_jobs: MAX_CONCURRENT_JOBS,
  stage_limits: { DOWNLOAD: MAX_CONCURRENT_JOBS, TRANSCRIPTION: MAX_CONCURRENT_JOBS, FIREBASE_SYNCHRONIZATION: MAX_CONCURRENT_JOBS },
} as const;

export type LiveAgentLease = { job_id: string; stage: string; agent_slot: number };
export type WorkerPoolSnapshot = typeof BBC_WORKER_POOL & { active: LiveAgentLease[]; active_count: number };

export function validateAgentSlot(slot: number): number {
  if (!Number.isSafeInteger(slot) || slot < 1 || slot > BBC_WORKER_POOL.max_concurrent_jobs)
    throw new Error("COORDINATOR_AGENT_SLOT_INVALID");
  return slot;
}

export function poolSlotAvailable(active: readonly LiveAgentLease[], slot: number): boolean {
  validateAgentSlot(slot);
  return active.length < BBC_WORKER_POOL.max_concurrent_jobs && !active.some(lease => lease.agent_slot === slot);
}

export function saturatedPoolStages(active: readonly LiveAgentLease[]): string[] {
  return Object.entries(BBC_WORKER_POOL.stage_limits)
    .filter(([stage, limit]) => active.filter(lease => lease.stage === stage).length >= limit)
    .map(([stage]) => stage);
}
