"""One-shot Gemini TTS transport using official Google authentication libraries."""
import argparse
import base64
import json
from pathlib import Path
import re
import sys
import wave
MODEL = "gemini-3.8-flash-tts"
MAX_RESPONSE = 48 * 1024 * 1024
def decode_response(body):
    candidates = body["candidates"]
    if len(candidates) != 1:
        raise ValueError("ORIGINAL_CANDIDATES_INVALID")
    audio = [p["inlineData"] for p in candidates[0]["content"]["parts"] if "inlineData" in p]
    if len(audio) != 1 or audio[0]["mimeType"] != "audio/wav":
        raise ValueError("ORIGINAL_AUDIO_FORMAT_INVALID")
    data = base64.b64decode(audio[0]["data"], validate=True)
    if not 44 <= len(data) <= 32 * 1024 * 1024:
        raise ValueError("ORIGINAL_AUDIO_SIZE_INVALID")
    u = body["usageMetadata"]
    details = u["candidatesTokensDetails"]
    usage = {"promptTokens":u["promptTokenCount"],"audioTokens":sum(d["tokenCount"] for d in details if d["modality"] == "AUDIO"),"textTokens":sum(d["tokenCount"] for d in details if d["modality"] == "TEXT"),"totalTokens":u["totalTokenCount"]}
    if any(type(v) is not int or v < 0 for v in usage.values()) or not usage["audioTokens"]:
        raise ValueError("ORIGINAL_USAGE_INVALID")
    return data, usage
def main():
    from google.auth import default
    from google.auth.transport.requests import AuthorizedSession
    p = argparse.ArgumentParser()
    p.add_argument("--project", required=True)
    p.add_argument("--request", required=True, type=Path)
    p.add_argument("--audio", required=True, type=Path)
    p.add_argument("--usage", required=True, type=Path)
    args = p.parse_args()
    if not re.fullmatch(r"[a-z][a-z0-9-]{4,62}", args.project):
        raise ValueError("ORIGINAL_PROJECT_INVALID")
    if args.request.stat().st_size > 65536 or args.audio.exists() or args.usage.exists():
        raise ValueError("ORIGINAL_PATH_INVALID")
    payload = json.loads(args.request.read_text(encoding="utf-8"))
    credentials, _ = default(scopes=["https://www.googleapis.com/auth/cloud-platform"], quota_project_id=args.project)
    url = f"https://aiplatform.googleapis.com/v1/projects/{args.project}/locations/global/publishers/google/models/{MODEL}:generateContent"
    with AuthorizedSession(credentials, max_refresh_attempts=0) as session:
        with session.post(url, json=payload, timeout=(15,165), allow_redirects=False, stream=True) as response:
            if response.status_code != 200:
                raise ValueError("ORIGINAL_PROVIDER_HTTP_" + str(response.status_code))
            buf = bytearray()
            for chunk in response.iter_content(chunk_size=65536):
                buf.extend(chunk)
                if len(buf) > MAX_RESPONSE:
                    raise ValueError("ORIGINAL_RESPONSE_TOO_LARGE")
    data, usage = decode_response(json.loads(buf))
    with args.audio.open("xb") as f:
        f.write(data)
    with wave.open(str(args.audio), "rb") as w:
        if w.getnchannels()!=1 or w.getsampwidth()!=2 or w.getframerate()!=24000 or not 0<w.getnframes()<=14400000:
            raise ValueError("ORIGINAL_WAV_INVALID")
    with args.usage.open("x", encoding="utf-8") as f:
        json.dump(usage, f)
    print("ORIGINAL_PROVIDER_OK")
if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print("ORIGINAL_PROVIDER_FAILED:" + type(exc).__name__, file=sys.stderr)
        sys.exit(1)
