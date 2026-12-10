#!/usr/bin/env python3
"""Export the exact ELP Dart engine sources from a pinned Git revision, not the dirty worktree."""
import argparse
import hashlib
import json
import pathlib
import subprocess

ROOT = pathlib.Path(__file__).resolve().parents[1]
KIT = ROOT / "skills/learning-content/chatgpt-learning-kit"
FILES = {
    "tool/chatgpt_learning_kit/engine_vm.dart",
    "tool/chatgpt_learning_kit/engine.dart",
    "tool/learning_batch/batch_contract.dart",
    "lib/features/learning_content/domain/learning_source.dart",
    "lib/features/learning_content/domain/learning_document.dart",
    "lib/features/learning_content/domain/learning_schema.dart",
    "lib/features/subtitles/domain/srt_parser.dart",
    "lib/features/subtitles/domain/bilingual_subtitle_splitter.dart",
    "lib/features/subtitles/domain/subtitle_models.dart",
    "lib/features/subtitles/domain/subtitle_time.dart",
}
def sha(data):
    return hashlib.sha256(data).hexdigest()

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--elp-repo", required=True)
    parser.add_argument("--revision", required=True)
    parser.add_argument("--out", required=True)
    args = parser.parse_args()
    if len(args.revision) != 40 or any(c not in "0123456789abcdef" for c in args.revision):
        raise SystemExit("Full Git revision required")
    def git(*cmd):
        return subprocess.check_output(["git", "-C", args.elp_repo, *cmd])
    if git("rev-parse", args.revision).decode().strip() != args.revision:
        raise SystemExit("Revision mismatch")
    kit = json.loads((KIT / "BUILD-MANIFEST.json").read_bytes())
    sources = {}
    for name in sorted(FILES):
        data = git("show", args.revision + ":" + name)
        if sha(data) != kit["sourceSha256"].get(name):
            raise SystemExit("ELP source differs from pinned kit: " + name)
        sources[name] = data
    for name in ("synthetic.srt", "chatgpt_kit.synthetic.learning.json"):
        path = "test/fixtures/learning_content/" + name
        sources["fixtures/" + name] = git("show", args.revision + ":" + path)
    sources["pubspec.yaml"] = b"""name: english_learning_player
publish_to: none
environment:
  sdk: '>=3.14.0 <4.0.0'
dependencies:
  crypto: 3.0.8
dependency_overrides:
  collection: 1.19.1
  typed_data: 1.4.0
"""
    out = pathlib.Path(args.out)
    out.mkdir(parents=True, exist_ok=False)
    for name, data in sources.items():
        path = out / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
    (out / "native-manifest.json").write_text(json.dumps({
        "elpRevision": args.revision, "kitVersion": kit["kitVersion"],
        "distributionVersion": kit["distributionVersion"],
        "sha256": {name: sha(data) for name, data in sources.items()},
    }, indent=2) + "\n")
    print("NATIVE_SOURCE_EXPORT_OK")

if __name__ == "__main__":
    main()
