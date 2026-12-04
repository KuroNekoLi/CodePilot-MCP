import { execFile } from "node:child_process";
import { chmod, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import sharp from "sharp";
import type { CallToolResult } from "@modelcontextprotocol/client";

const execFileAsync = promisify(execFile);

export async function captureScopedWindow(
  windowId: number,
  bounds: { x: number; y: number; width: number; height: number },
  maxDimension: number,
  signal: AbortSignal,
): Promise<CallToolResult> {
  if (
    process.platform !== "darwin" ||
    !Number.isSafeInteger(windowId) ||
    windowId <= 0 ||
    !Number.isFinite(maxDimension) ||
    maxDimension < 1 ||
    maxDimension > 4096
  )
    throw new Error("MCP_SCREENSHOT_TARGET_INVALID");

  const directory = await mkdtemp(join(tmpdir(), "codepilot-window-shot-")),
    path = join(directory, "window.jpg");
  try {
    try {
      await execFileAsync(
        "/usr/sbin/screencapture",
        ["-x", "-o", "-l", String(windowId), "-t", "jpg", path],
        { encoding: "utf8", timeout: 15000, signal },
      );
    } catch (error) {
      if (signal.aborted) throw error;
      const detail = error as NodeJS.ErrnoException & {
        stderr?: string;
        signal?: string;
      };
      const stderr = (detail.stderr ?? "")
        .replaceAll(path, "[temporary image]")
        .trim()
        .slice(0, 300);
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: JSON.stringify({
              code: "MACOS_WINDOW_CAPTURE_FAILED",
              backend: "screencapture -l",
              window_id: windowId,
              cause:
                detail.code === "ENOENT"
                  ? "SCREEN_CAPTURE_TOOL_UNAVAILABLE"
                  : stderr && /permission|not permitted|screen recording/i.test(stderr)
                    ? "SCREEN_RECORDING_PERMISSION_DENIED"
                    : "WINDOW_CAPTURE_FAILED",
              exit_code:
                typeof detail.code === "number" ? detail.code : undefined,
              signal: detail.signal,
              detail: stderr || undefined,
              hint:
                "Compare with mac.check_permissions. A failed window capture can also mean the window disappeared or its ID is stale.",
            }),
          },
        ],
      };
    }

    let source: Buffer;
    try {
      await chmod(path, 0o600);
      source = await readFile(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      source = Buffer.alloc(0);
    }
    if (!source.length) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: JSON.stringify({
              code: "MACOS_WINDOW_CAPTURE_EMPTY",
              backend: "screencapture -l",
              window_id: windowId,
              cause: "SCREEN_RECORDING_PERMISSION_OR_WINDOW_CAPTURE_FAILED",
              hint:
                "mac.check_permissions uses the same macOS capture utility; a passing check with this failure points to the target window or window ID.",
            }),
          },
        ],
      };
    }
    const output = await sharp(source, { limitInputPixels: 32000000 })
        .resize({
          width: Math.round(maxDimension),
          height: Math.round(maxDimension),
          fit: "inside",
          withoutEnlargement: true,
        })
        .jpeg({ quality: 75 })
        .toBuffer({ resolveWithObject: true }),
      sx = bounds.width / output.info.width,
      sy = bounds.height / output.info.height;
    return {
      content: [
        {
          type: "image",
          data: output.data.toString("base64"),
          mimeType: "image/jpeg",
        },
        {
          type: "text",
          text: `Image: ${output.info.width}x${output.info.height}\nCoordinate mapping: screen_x = ${bounds.x} + image_x * ${sx}; screen_y = ${bounds.y} + image_y * ${sy}`,
        },
      ],
    };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
