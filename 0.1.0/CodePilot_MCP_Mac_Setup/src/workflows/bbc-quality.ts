import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";

export type BbcSrtCue = { index: number; start_ms: number; end_ms: number; text: string };
export type BbcSrtValidation = { ok: boolean; cue_count: number; duration_ms: number | null; errors: string[]; warnings: string[]; cues: BbcSrtCue[] };
export type BbcArtifactValidation = { ok: boolean; video_id: string; media: Record<string, unknown>; subtitles: Omit<BbcSrtValidation, "cues">; learning_content: Record<string, unknown>; hashes: Record<string, string | null>; stale: boolean };

function subtitleSummary(value: BbcSrtValidation): Omit<BbcSrtValidation, "cues"> {
  const { cues: _cues, ...summary } = value;
  return summary;
}

function timeToMs(value: string): number | null {
  const match = value.match(/^(\d{2,}):(\d{2}):(\d{2}),(\d{3})$/);
  if (!match) return null;
  const [, hours, minutes, seconds, millis] = match;
  if (Number(minutes) > 59 || Number(seconds) > 59) return null;
  return (((Number(hours) * 60 + Number(minutes)) * 60 + Number(seconds)) * 1000) + Number(millis);
}

/** Structural SRT gate only; this does not claim English/Chinese correctness or semantic review. */
export function validateBbcSrt(text: string, durationMs?: number, nonEnglishCues: number[] = []): BbcSrtValidation {
  const errors: string[] = [], warnings: string[] = [], cues: BbcSrtCue[] = [];
  if (text.length === 0) return { ok: false, cue_count: 0, duration_ms: durationMs ?? null, errors: ["SRT_EMPTY"], warnings, cues };
  if (text.length > 20_000_000) return { ok: false, cue_count: 0, duration_ms: durationMs ?? null, errors: ["SRT_SIZE_LIMIT"], warnings, cues };
  const normalized = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").trim();
  const blocks = normalized.split(/\n[ \t]*\n+/).filter(block => block.trim());
  if (blocks.length > 100_000) return { ok: false, cue_count: 0, duration_ms: durationMs ?? null, errors: ["SRT_CUE_LIMIT"], warnings, cues };
  let previousStart = -1, previousEnd = -1;
  for (let at = 0; at < blocks.length; at++) {
    const lines = blocks[at]!.split("\n");
    const indexLine = lines[0]?.trim() ?? "";
    const timeLine = lines[1]?.trim() ?? "";
    const match = timeLine.match(/^(\d{2,}:\d{2}:\d{2},\d{3})\s+-->\s+(\d{2,}:\d{2}:\d{2},\d{3})(?:\s+.*)?$/);
    const index = /^\d+$/.test(indexLine) ? Number(indexLine) : NaN;
    if (!Number.isSafeInteger(index) || index !== at + 1) errors.push(`SRT_INDEX_NOT_CONTIGUOUS:${at + 1}`);
    if (!match) { errors.push(`SRT_TIME_FORMAT_INVALID:${at + 1}`); continue; }
    const start = timeToMs(match[1]!), end = timeToMs(match[2]!);
    if (start === null || end === null || end <= start) { errors.push(`SRT_TIME_RANGE_INVALID:${at + 1}`); continue; }
    if (start < previousStart) errors.push(`SRT_TIME_ORDER_INVALID:${at + 1}`);
    if (start < previousEnd - 300) errors.push(`SRT_OVERLAP_EXCESSIVE:${at + 1}`);
    if (durationMs !== undefined && end > durationMs + 1_000) errors.push(`SRT_EXCEEDS_MEDIA_DURATION:${at + 1}`);
    const cueText = lines.slice(2).join("\n").trim();
    if (!cueText) errors.push(`SRT_TEXT_EMPTY:${at + 1}`);
    if (/\uFFFD|[\u0000-\u0008\u000B\u000C\u000E-\u001F]/u.test(cueText)) errors.push(`SRT_INVALID_CHARACTER:${at + 1}`);
    if (!/[\u3400-\u9fff\uf900-\ufaff]/u.test(cueText)) errors.push(`SRT_CHINESE_TRANSLATION_MISSING:${at + 1}`);
    if (!/[A-Za-z]/u.test(cueText) && !nonEnglishCues.includes(index)) errors.push(`SRT_ENGLISH_SOURCE_MISSING:${at + 1}`);
    if (start > previousEnd + 10_000 && previousEnd >= 0) warnings.push(`SRT_LONG_GAP:${at + 1}`);
    cues.push({ index, start_ms: start, end_ms: end, text: cueText });
    previousStart = start; previousEnd = end;
  }
  if (blocks.length === 0) errors.push("SRT_NO_CUES");
  return { ok: errors.length === 0, cue_count: cues.length, duration_ms: durationMs ?? null, errors, warnings, cues };
}

export function assertBbcLibraryPath(path: string, explicitLibraryRoot?: string): string {
  const configured=explicitLibraryRoot?.trim()||process.env.BBC_LIBRARY_DIRECTORY?.trim();
  const defaultLibrary=process.platform==="darwin"?join(homedir(),"Library","Mobile Documents","com~apple~CloudDocs","英文學習"):null;
  const libraryPath=configured||defaultLibrary;
  if(!libraryPath)throw new Error("BBC_LIBRARY_DIRECTORY_REQUIRED");
  const library = realpathSync(libraryPath);
  const requested = resolve(path);
  const requestedStat = lstatSync(requested);
  if (!requestedStat.isFile() || requestedStat.isSymbolicLink() || requestedStat.size === 0) throw new Error("BBC_ARTIFACT_NOT_REGULAR_NONEMPTY_FILE");
  const target = realpathSync(requested);
  const rel = relative(library, target);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || resolve(library, rel) !== target) throw new Error("BBC_LIBRARY_PATH_REQUIRED");
  let walk = library;
  for (const part of rel.split(sep)) {
    walk = join(walk, part);
    if (lstatSync(walk).isSymbolicLink()) throw new Error("BBC_ARTIFACT_SYMLINK_FORBIDDEN");
  }
  return target;
}

async function sha256(path: string): Promise<string> {
  const { createReadStream } = await import("node:fs");
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

export async function validateBbcArtifacts(input: { video_id: string; media_path: string | null; subtitle_path: string | null; learning_content_path: string | null; media_hash: string | null; subtitle_hash: string | null; learning_content_hash: string | null; non_english_cues?: number[]; library_root?: string }): Promise<BbcArtifactValidation> {
  if (!input.media_path || !input.subtitle_path || !input.learning_content_path) throw new Error("BBC_ARTIFACT_PATHS_INCOMPLETE");
  const mediaPath = assertBbcLibraryPath(input.media_path,input.library_root), subtitlePath = assertBbcLibraryPath(input.subtitle_path,input.library_root), learningPath = assertBbcLibraryPath(input.learning_content_path,input.library_root);
  for (const path of [mediaPath, subtitlePath, learningPath]) if (!basename(path).includes(`[${input.video_id}]`)) throw new Error("BBC_VIDEO_ID_PATH_MISMATCH");
  const formatRaw = execFileSync(process.env.FFPROBE_PATH ?? "ffprobe", ["-v", "error", "-show_entries", "format=duration,format_name", "-show_entries", "stream=codec_type", "-of", "json", mediaPath], { encoding: "utf8", timeout: 60_000, maxBuffer: 1024 * 1024, windowsHide: true });
  const probe = JSON.parse(formatRaw) as { format?: { duration?: string; format_name?: string }; streams?: Array<{codec_type?: string}> };
  const durationMs = Math.round(Number(probe.format?.duration) * 1000);
  if (!Number.isSafeInteger(durationMs) || durationMs < 1000 || durationMs > 6 * 60 * 60 * 1000 || !probe.streams?.some(stream => stream.codec_type === "audio")) throw new Error("BBC_MEDIA_METADATA_INVALID");
  execFileSync(process.env.FFMPEG_PATH ?? "ffmpeg", ["-v", "error", "-xerror", "-i", mediaPath, "-map", "0:a:0", "-f", "null", "-"], { encoding: "utf8", timeout: 15 * 60_000, maxBuffer: 1024 * 1024, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  const mediaHash = await sha256(mediaPath), subtitleHash = await sha256(subtitlePath);
  const subtitleText = readFileSync(subtitlePath, "utf8");
  const subtitles = validateBbcSrt(subtitleText, durationMs, input.non_english_cues ?? []);
  if (!subtitles.ok) return { ok: false, video_id: input.video_id, media: { decoded: true, duration_ms: durationMs, format: probe.format?.format_name ?? null }, subtitles: subtitleSummary(subtitles), learning_content: { status: "not_run_due_to_subtitle_errors" }, hashes: { media: mediaHash, subtitle: subtitleHash, learning_content: null }, stale: (input.media_hash !== null && input.media_hash !== mediaHash) || (input.subtitle_hash !== null && input.subtitle_hash !== subtitleHash) };
  const content = await validateBbcLearningSidecar(subtitlePath, learningPath,input.library_root);
  const hashes = { media: mediaHash, subtitle: content.srt_sha256 as string, learning_content: content.learning_content_sha256 as string };
  const mismatches = [input.media_hash && input.media_hash !== hashes.media, input.subtitle_hash && input.subtitle_hash !== hashes.subtitle, input.learning_content_hash && input.learning_content_hash !== hashes.learning_content];
  const stale = mismatches.some(Boolean);
  return { ok: !stale, video_id: input.video_id, media: { decoded: true, duration_ms: durationMs, format: probe.format?.format_name ?? null }, subtitles: subtitleSummary(subtitles),
    learning_content: content, hashes, stale };
}

/** Reuses the bundled ELP Kit validator and verifies it receives an adjacent same-stem pair. */
export async function validateBbcLearningSidecar(srtPath: string, documentPath: string, libraryRoot?:string): Promise<Record<string, unknown>> {
  const srt = assertBbcLibraryPath(srtPath,libraryRoot), document = assertBbcLibraryPath(documentPath,libraryRoot);
  if (dirname(srt) !== dirname(document) || basename(srt).replace(/\.srt$/i, "") !== basename(document).replace(/\.learning\.json$/i, "")) throw new Error("BBC_SIDECAR_STEM_MISMATCH");
  const kit = fileURLToPath(new URL("../../skills/learning-content/chatgpt-learning-kit/learning_kit.py", import.meta.url));
  const python=process.env.PYTHON_PATH??(process.platform==="win32"?"python":"python3");
  const output = execFileSync(python, [kit, "validate", "--srt", srt, "--document", document], { encoding: "utf8", timeout: 120_000, maxBuffer: 2 * 1024 * 1024, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  const report = JSON.parse(output) as Array<Record<string, unknown>>;
  return { status: "valid", srt_path: srt, learning_content_path: document, srt_sha256: await sha256(srt), learning_content_sha256: await sha256(document), kit_report: report };
}
