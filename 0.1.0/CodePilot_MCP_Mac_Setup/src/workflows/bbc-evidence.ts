export function assertFirebaseReadback(job: {video_id:string;category:string|null;media_hash:string|null;subtitle_hash:string|null;learning_content_hash:string|null}, raw: unknown): void {
  const receipt = raw as { video_id?: string; firebase_sync_status?: string; material_id?: string; readback?: Record<string,string> } | undefined;
  const rb = receipt?.readback;
  const keys = ["asset_index","material_index","subtitle_en","subtitle_zh","learning_index","materialTitle", ...(job.category ? ["materialFolders","category"] : [])];
  if (receipt?.video_id !== job.video_id || receipt.firebase_sync_status !== "VERIFIED" || receipt.material_id !== "bbc_" + job.video_id || !rb ||
      !job.media_hash || !job.subtitle_hash || !job.learning_content_hash ||
      rb.media !== job.media_hash || rb.subtitle !== job.subtitle_hash || rb.learning_content !== job.learning_content_hash ||
      keys.some(key => !/^[a-f0-9]{64}$/.test(rb[key] ?? ""))) throw new Error("BBC_FIREBASE_READBACK_REQUIRED");
}
