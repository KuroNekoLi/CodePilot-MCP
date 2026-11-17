import { getDefaultEnvironment } from "@modelcontextprotocol/client/stdio";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { isAbsolute } from "node:path";
import sharp from "sharp";
import { selectKeyframes } from "./vendor/watch-select.js";
import { recordingFile, type Recording } from "./store.js";
const exec = promisify(execFile);
export function mediaBinary(name: "ffmpeg" | "ffprobe") {
  const value =
    process.env[name === "ffmpeg" ? "CODEPILOT_FFMPEG" : "CODEPILOT_FFPROBE"];
  if (value && !isAbsolute(value)) throw Error("RECORDING_BINARY_INVALID");
  return (
    value ??
    (process.platform === "darwin" ? "/opt/homebrew/bin/" + name : name)
  );
}
async function run(
  name: "ffmpeg" | "ffprobe",
  args: string[],
  signal?: AbortSignal,
  maxBuffer = 16 * 1024 * 1024,
) {
  try {
    return await exec(mediaBinary(name), args, {
      encoding: "buffer",
      env: getDefaultEnvironment(),
      timeout: 60000,
      maxBuffer,
      ...(signal ? { signal } : {}),
    });
  } catch {
    throw Error(
      signal?.aborted ? "RECORDING_CANCELLED" : "RECORDING_MEDIA_FAILED",
    );
  }
}
export async function probeVideo(path: string, signal?: AbortSignal) {
  const out = await run(
    "ffprobe",
    [
      "-v",
      "error",
      "-protocol_whitelist",
      "file,pipe",
      "-format_whitelist",
      "mov,matroska,webm",
      "-show_entries",
      "format=duration:stream=codec_type,width,height,avg_frame_rate",
      "-of",
      "json",
      "file:" + path,
    ],
    signal,
    50000,
  );
  const data = JSON.parse(out.stdout.toString()),
    video = data.streams.find((s: any) => s.codec_type === "video"),
    duration = Number(data.format.duration),
    width = Number(video?.width),
    height = Number(video?.height);
  if (
    !video ||
    !Number.isFinite(duration) ||
    duration <= 0 ||
    duration > 900 ||
    width < 2 ||
    height < 2 ||
    width * height > 16000000
  )
    throw Error("RECORDING_MEDIA_INVALID");
  const parts = String(video.avg_frame_rate).split("/").map(Number);
  const fps = (parts[0] ?? 0) / (parts[1] || 1);
  return { duration, width, height, fps };
}
export async function videoFrame(
  r: Recording,
  t: number,
  signal?: AbortSignal,
) {
  if (!r.media || !Number.isFinite(t) || t < 0 || t >= r.media.duration)
    throw Error("RECORDING_TIME_INVALID");
  const file = await recordingFile(r),
    time = Math.min(t, Math.max(0, r.media.duration - 0.1));
  const out = await run(
    "ffmpeg",
    [
      "-v",
      "error",
      "-nostdin",
      "-protocol_whitelist",
      "file,pipe",
      "-format_whitelist",
      "mov,matroska,webm",
      "-ss",
      String(time),
      "-i",
      "file:" + file,
      "-map",
      "0:v:0",
      "-frames:v",
      "1",
      "-an",
      "-sn",
      "-dn",
      "-vf",
      "scale=w='min(1280,iw)':h='min(1280,ih)':force_original_aspect_ratio=decrease",
      "-f",
      "image2pipe",
      "-vcodec",
      "mjpeg",
      "pipe:1",
    ],
    signal,
    6 * 1024 * 1024,
  );
  if (!out.stdout.length) throw Error("RECORDING_FRAME_MISSING");
  return maskFrame(r, t, out.stdout);
}
async function maskFrame(r: Recording, t: number, bytes: Buffer) {
  if (!r.target) return bytes;
  const sample = r.masks.filter((m) => m.t <= t + 0.3).at(-1);
  if (!sample || t - sample.t > 2)
    throw Error("RECORDING_FRAME_PRIVACY_UNVERIFIED");
  const image = sharp(bytes),
    meta = await image.metadata(),
    sx = meta.width! / r.target.width,
    sy = meta.height! / r.target.height;
  const rects = sample.rects
    .map((v) => {
      const left = Math.floor((v.x - r.target!.x) * sx),
        top = Math.floor((v.y - r.target!.y) * sy),
        right = Math.ceil((v.x + v.width - r.target!.x) * sx),
        bottom = Math.ceil((v.y + v.height - r.target!.y) * sy);
      const x = Math.max(0, left),
        y = Math.max(0, top);
      return {
        x,
        y,
        width: Math.min(meta.width!, right) - x,
        height: Math.min(meta.height!, bottom) - y,
      };
    })
    .filter((v) => v.width > 0 && v.height > 0);
  return image
    .composite(
      rects.map((v) => ({
        input: {
          create: {
            width: v.width,
            height: v.height,
            channels: 3 as const,
            background: "#000000",
          },
        },
        left: v.x,
        top: v.y,
      })),
    )
    .jpeg({ quality: 78 })
    .toBuffer();
}
export async function analyzeVideo(
  r: Recording,
  start = 0,
  end = r.media?.duration ?? 0,
  budget = 8,
  signal?: AbortSignal,
) {
  if (
    !r.media ||
    start < 0 ||
    end <= start ||
    end > r.media.duration ||
    end - start > 300 ||
    !Number.isInteger(budget) ||
    budget < 1 ||
    budget > 16
  )
    throw Error("RECORDING_RANGE_INVALID");
  const path = await recordingFile(r),
    fps = Math.min(4, 600 / (end - start));
  const out = await run(
    "ffmpeg",
    [
      "-v",
      "error",
      "-nostdin",
      "-protocol_whitelist",
      "file,pipe",
      "-format_whitelist",
      "mov,matroska,webm",
      "-ss",
      String(start),
      "-i",
      "file:" + path,
      "-t",
      String(end - start),
      "-map",
      "0:v:0",
      "-an",
      "-sn",
      "-dn",
      "-vf",
      `fps=${fps},scale=128:72:flags=area,format=gray`,
      "-f",
      "rawvideo",
      "pipe:1",
    ],
    signal,
    6 * 1024 * 1024,
  );
  const signatures = [];
  for (let i = 0; i + 9216 <= out.stdout.length; i += 9216)
    signatures.push(out.stdout.subarray(i, i + 9216));
  const selected = selectKeyframes(signatures, { budget }),
    frames = [];
  for (const frame of selected) {
    const t = Math.min(end - 0.01, start + frame.index / fps);
    frames.push({
      t,
      change: frame.change,
      cut: frame.cut,
      unchanged_until: Math.min(end, start + frame.sameUntil / fps),
      image: await videoFrame(r, t, signal),
    });
  }
  return {
    frames,
    events: r.events.filter((e) => e.t >= start && e.t <= end),
    range: { start, end },
    inference: {
      intent: "NOT_INFERRED",
      error_cause: "UNVERIFIED",
      instruction:
        "Use the returned frames and observed events to propose purposes and cause candidates. Cite timestamps; distinguish hypotheses from observations. Do not invent hidden actions or credentials.",
    },
  };
}
