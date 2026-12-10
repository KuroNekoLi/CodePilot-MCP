#!/usr/bin/env python3
"""Standalone native Dart validation. Emits evidence, never writes Coordinator receipts."""
import argparse
import base64
import hashlib
import json
import pathlib
import subprocess

def sha(data):
    return hashlib.sha256(data).hexdigest()

def main():
    p = argparse.ArgumentParser()
    p.add_argument("--bundle", required=True)
    p.add_argument("--expected-manifest-sha256", required=True)
    p.add_argument("--srt", required=True)
    p.add_argument("--learning", required=True)
    p.add_argument("--dart", default="dart")
    a = p.parse_args()
    root = pathlib.Path(a.bundle).resolve()
    manifest_bytes = (root / "native-manifest.json").read_bytes()
    if sha(manifest_bytes) != a.expected_manifest_sha256:
        raise SystemExit("NATIVE_MANIFEST_MISMATCH")
    manifest = json.loads(manifest_bytes)
    for name, expected in manifest["sha256"].items():
        path = (root / name).resolve()
        if not path.is_relative_to(root) or sha(path.read_bytes()) != expected:
            raise SystemExit("NATIVE_SOURCE_INTEGRITY_FAILED")
    def bounded_read(name, limit):
        with open(name, "rb") as file:
            data = file.read(limit + 1)
        if len(data) > limit:
            raise SystemExit("NATIVE_INPUT_LIMIT")
        return data
    srt = bounded_read(a.srt, 8 * 1024 * 1024)
    doc = bounded_read(a.learning, 2 * 1024 * 1024)
    payload = json.dumps({"action": "validate",
                          "srtBase64": base64.b64encode(srt).decode(),
                          "documentBase64": base64.b64encode(doc).decode()})
    packages = root / ".dart_tool/package_config.json"
    if not packages.is_file():
        raise SystemExit("NATIVE_DART_DEPENDENCIES_MISSING")
    r = subprocess.run([a.dart, "--packages=" + str(packages),
                        str(root / "tool/chatgpt_learning_kit/engine_vm.dart")],
                       input=payload, capture_output=True, text=True,
                       cwd=root, timeout=120, check=False)
    try:
        value = json.loads(r.stdout)
        result = value["result"]
        if (r.returncode != 0 or value.get("ok") is not True
            or result["kitVersion"] != manifest["kitVersion"]
            or result["sha256"] != sha(doc)
            or result["source"]["originalBytesHash"] != sha(srt)):
            raise ValueError()
    except (ValueError, KeyError, TypeError):
        raise SystemExit("NATIVE_ELP_VALIDATION_FAILED")
    print(json.dumps({"status":"PASSED","engine":"ELP Dart VM",
                      "elp_revision":manifest["elpRevision"],
                      "native_manifest_sha256":a.expected_manifest_sha256,
                      "subtitle_sha256":sha(srt),"learning_content_sha256":sha(doc),
                      "report":result}, ensure_ascii=False))

if __name__ == "__main__":
    main()
