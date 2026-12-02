#!/usr/bin/env python3
"""Offline ChatGPT learning-kit CLI. Python 3.9+, Node.js 18+; no pip/npm."""
import argparse
import base64
import datetime
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

KIT = Path(__file__).resolve().parent
MAX_SOURCE = 8 * 1024 * 1024
MAX_DOC = 2 * 1024 * 1024
MAX_RESPONSE = 8 * 1024 * 1024
MAX_REPORT = 64 * 1024 * 1024
VERSION = "chatgpt-learning-kit-v1"
DISTRIBUTION_VERSION = "1.2"


class KitError(Exception):
    pass


def fail(code):
    raise KitError(code)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def encode(value):
    return (json.dumps(value, ensure_ascii=False, sort_keys=True, indent=2,
                       allow_nan=False) + "\n").encode("utf-8")


def read(path, limit):
    if path.is_symlink() or not path.is_file():
        fail("notRegularFile")
    if path.stat().st_size > limit:
        fail("inputLimit")
    with path.open("rb") as f:
        data = f.read(limit + 1)
    if len(data) > limit:
        fail("inputLimit")
    return data


def unique_pairs(pairs):
    result = {}
    for k, v in pairs:
        if k in result:
            fail("duplicateJsonKey")
        result[k] = v
    return result


def decode(data):
    def bad_constant(_):
        fail("invalidJsonNumber")
    return json.loads(data.decode("utf-8"), object_pairs_hook=unique_pairs,
                      parse_constant=bad_constant, parse_float=bad_constant)


def b64(data):
    return base64.b64encode(data).decode("ascii")


def code(error):
    if isinstance(error, KitError):
        return str(error)
    if isinstance(error, (ValueError, UnicodeError, KeyError, TypeError)):
        return "invalidInputOrJson"
    if isinstance(error, subprocess.TimeoutExpired):
        return "engineTimeout"
    return "filesystemOrEngineError"


def verify_distribution():
    manifest = decode(read(KIT / "BUILD-MANIFEST.json", MAX_DOC))
    if manifest["kitVersion"] != VERSION or manifest.get("distributionVersion") != DISTRIBUTION_VERSION:
        fail("kitVersionMismatch")
    files = manifest["distributionSha256"]
    required = {"engine.compiled.js", "engine.cjs", "learning_kit.py",
                "README.md", "SKILL.md", "PROMPT.md", "learning-v1.schema.json",
                "candidate-contract.json", "examples/batch_samples.json"}
    if set(files) != required:
        fail("distributionManifestMismatch")
    for name in required:
        if digest(read(KIT / name, MAX_DOC)) != files[name]:
            fail("distributionDigestMismatch")


def engine(request):
    node = shutil.which("node")
    if not node:
        fail("nodeRequired")
    process = subprocess.run([node, str(KIT / "engine.cjs")], input=encode(request),
                             capture_output=True, timeout=90, check=False)
    if process.returncode:
        fail("engineFailed")
    data = decode(process.stdout)
    if not data["ok"]:
        fail(data.get("code", "engineRejected") + (
            " at " + data["path"] if "path" in data else ""))
    result = data["result"]
    if result["kitVersion"] != VERSION:
        fail("kitVersionMismatch")
    return result


def atomic_new(path, data):
    """Same-directory staged file; hard-link publish fails on existing targets."""
    if path.is_symlink():
        fail("unsafeTarget")
    if path.exists():
        if read(path, max(len(data), MAX_DOC)) == data:
            return "unchanged"
        fail("existingFileConflict")
    fd, tmp = tempfile.mkstemp(prefix=".kit-", dir=str(path.parent))
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        try:
            os.link(tmp, path)
        except FileExistsError:
            if read(path, max(len(data), MAX_DOC)) != data:
                fail("existingFileConflict")
            return "unchanged"
        return "written"
    finally:
        os.unlink(tmp)


def directory(path, create=False):
    path = Path(path).absolute()
    if path.is_symlink():
        fail("unsafeDirectory")
    if create:
        path.mkdir(parents=True, exist_ok=True, mode=0o700)
    if not path.is_dir():
        fail("notDirectory")
    return path.resolve()


def hex_id(value):
    if not isinstance(value, str) or len(value) != 64 or any(
            c not in "0123456789abcdef" for c in value):
        fail("invalidId")
    return value


def source_path(path):
    file = Path(path).absolute()
    if file.suffix.lower() != ".srt" or file.is_symlink():
        fail("expectedSrt")
    return file.resolve()


def source_request(source, chinese=None):
    req = {"srtBase64": b64(read(source, MAX_SOURCE))}
    if chinese is not None:
        if source == chinese:
            fail("ambiguousChineseSource")
        req["chineseBase64"] = b64(read(chinese, MAX_SOURCE))
    return req


def profile_request(job):
    value = {"profile": job["profile"]}
    if job.get("modelId") is not None:
        value["modelId"] = job["modelId"]
    return value


def reprepare(job):
    source = source_path(job["sourcePath"])
    zh = source_path(job["chinesePath"]) if job.get("chinesePath") else None
    req = source_request(source, zh)
    plan = engine({"action": "prepare", **req, **profile_request(job)})
    if (plan["jobId"] != job["jobId"] or plan["source"] != job["fingerprint"]
            or [c["chunkId"] for c in plan["chunks"]] != job["chunks"]
            or source.with_suffix(".learning.json").name != job["outputName"]):
        fail("sourceOrPlanChanged")
    return req, plan


def read_manifest(work):
    data = decode(read(work / "manifest.json", MAX_REPORT))
    if data["kitVersion"] != VERSION or data.get("distributionVersion") != DISTRIBUTION_VERSION or not isinstance(data["jobs"], list):
        fail("manifestVersion")
    if len(data["jobs"]) > 100:
        fail("batchLimit")
    ids = [hex_id(j["jobId"]) for j in data["jobs"]]
    if len(set(ids)) != len(ids):
        fail("duplicateJobId")
    return data


def jobdir(work, job):
    path = work / hex_id(job["jobId"])
    if path.is_symlink() or not path.is_dir():
        fail("unsafeJobDirectory")
    return path


def preflight(args):
    inputs = args.srt or []
    if args.root:
        if inputs or args.chinese:
            fail("ambiguousPreflightInputs")
        base = directory(args.root)
        inputs = []
        for folder, dirs, names in os.walk(base, followlinks=False):
            dirs[:] = sorted(d for d in dirs if not (Path(folder)/d).is_symlink())
            for name in sorted(names):
                path = Path(folder)/name
                if path.suffix.lower() == ".srt" and not path.is_symlink():
                    inputs.append(path)
                    if len(inputs) > 5000:
                        fail("preflightFileLimit")
        inputs.sort()
    if not 1 <= len(inputs) <= (5000 if args.root else 100) or (args.chinese and len(inputs) != 1):
        fail("batchLimitOrAmbiguousChinese")
    zh = source_path(args.chinese) if args.chinese else None
    rows = []
    for name in inputs:
        try:
            file = source_path(name)
            row = engine({"action": "preflight", **source_request(file, zh)})
            rows.append({"input": str(file.relative_to(base)) if args.root else file.name, **row})
        except Exception as e:
            rows.append({"input": Path(name).name, "status": "failed", "code": code(e)})
    return rows


def prepare(args):
    work = directory(args.work, create=True)
    if not 1 <= len(args.srt) <= 100 or (args.chinese and len(args.srt) != 1):
        fail("batchLimitOrAmbiguousChinese")
    zh = source_path(args.chinese) if args.chinese else None
    old = read_manifest(work) if (work / "manifest.json").exists() else None
    old_by_id = {j["jobId"]: j for j in old["jobs"]} if old else {}
    stamp = old["generatedAt"] if old else datetime.datetime.now(
        datetime.timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")
    jobs, errors, plans = [], [], []
    outputs, seen_paths, seen_ids = set(), set(), set()
    for name in args.srt:
        try:
            file = source_path(name)
            if file in seen_paths:
                continue
            seen_paths.add(file)
            out = file.with_suffix(".learning.json").name
            if out.casefold() in outputs:
                fail("duplicateOutputName")
            outputs.add(out.casefold())
            job = {"sourcePath": str(file), "chinesePath": str(zh) if zh else None,
                   "outputName": out, "profile": args.profile, "modelId": args.model_id}
            plan = engine({"action": "prepare", **source_request(file, zh),
                           **profile_request(job)})
            ident = hex_id(plan["jobId"])
            if ident in seen_ids:
                fail("duplicateSourceContent")
            seen_ids.add(ident)
            job.update(jobId=ident, fingerprint=plan["source"],
                       chunks=[hex_id(c["chunkId"]) for c in plan["chunks"]])
            if ident in old_by_id and old_by_id[ident] != job:
                fail("workManifestConflict")
            jobs.append(job)
            plans.append((job, plan))
        except Exception as e:
            errors.append({"input": Path(name).name, "status": "failed", "code": code(e)})
    manifest = {"kitVersion": VERSION, "distributionVersion": DISTRIBUTION_VERSION, "generatedAt": stamp, "jobs": jobs}
    if old and manifest != old:
        fail("workManifestConflictUseNewDirectory")
    for job, plan in plans:
        d = work / job["jobId"]
        if d.is_symlink():
            fail("unsafeJobDirectory")
        d.mkdir(mode=0o700, exist_ok=True)
        for chunk in plan["chunks"]:
            atomic_new(d / (chunk["chunkId"] + ".request.json"), encode(chunk))
    atomic_new(work / "manifest.json", encode(manifest))
    result = [{"jobId": j["jobId"], "output": j["outputName"], "status": "prepared",
               "sentences": p["sentenceCount"], "uncertain": p["uncertainCount"],
               "chunks": len(j["chunks"]), "quality": p["quality"]} for j, p in plans] + errors
    return result


def assemble(args):
    work = directory(args.work)
    manifest = read_manifest(work)
    results = []
    for job in manifest["jobs"]:
        row = {"jobId": job["jobId"], "output": job["outputName"]}
        try:
            req, plan = reprepare(job)
            d = jobdir(work, job)
            missing = [c for c in job["chunks"] if not (d / (c + ".response.json")).exists()]
            if missing:
                results.append(dict(row, status="waitingCandidates", missing=missing))
                continue
            responses, total = {}, 0
            for chunk in job["chunks"]:
                data = read(d / (chunk + ".response.json"), MAX_DOC)
                total += len(data)
                if total > MAX_RESPONSE:
                    fail("aggregateCandidateLimit")
                responses[chunk] = decode(data)
            result = engine({"action": "assemble", **req, **profile_request(job),
                             "jobId": job["jobId"], "responses": responses,
                             "generatedAt": manifest["generatedAt"]})
            body = base64.b64decode(result.pop("documentBase64"), validate=True)
            if digest(body) != result["sha256"]:
                fail("engineDigestMismatch")
            # Drafts are immutable, digest-addressed. Corrections create new drafts.
            name = "review-" + hex_id(result["sha256"]) + ".learning.json"
            atomic_new(d / name, body)
            results.append(dict(row, status="readyForReview", draft=name, **{
                k:v for k,v in result.items() if k not in ("kitVersion","jobId")}))
        except Exception as e:
            results.append(dict(row, status="failed", code=code(e)))
    return results


def publish(args):
    work = directory(args.work)
    out = directory(args.out, create=not args.dry_run) if not args.dry_run else Path(args.out).absolute()
    if out.exists() and (out.is_symlink() or not out.is_dir()):
        fail("unsafeDirectory")
    out = out.resolve()
    # Keep draft data separate from deliverables. Never publish beside inputs.
    if out == work or work in out.parents or out in work.parents:
        fail("outputMustBeSeparate")
    manifest = read_manifest(work)
    approvals = {}
    for token in args.approve:
        pair = token.split("=")
        if len(pair) != 2:
            fail("invalidApproval")
        ident, sha = map(hex_id, pair)
        if ident in approvals:
            fail("duplicateApproval")
        approvals[ident] = sha
    known = {j["jobId"] for j in manifest["jobs"]}
    if not approvals or not set(approvals) <= known:
        fail("invalidApproval")
    results = []
    for job in manifest["jobs"]:
        row = {"jobId": job["jobId"], "output": job["outputName"]}
        if job["jobId"] not in approvals:
            results.append(dict(row, status="notApproved"))
            continue
        try:
            req, _ = reprepare(job)
            if out == Path(job["sourcePath"]).parent.resolve() or (
                job.get("chinesePath") and out == Path(job["chinesePath"]).parent.resolve()
            ):
                fail("outputMustBeSeparateFromSource")
            sha = approvals[job["jobId"]]
            body = read(jobdir(work, job) / ("review-" + sha + ".learning.json"), MAX_DOC)
            if digest(body) != sha:
                fail("reviewDigestMismatch")
            report = engine({"action": "validate", **req, "documentBase64": b64(body)})
            if report["sha256"] != sha:
                fail("reviewDigestMismatch")
            # Only this plan's generation profile may be exported.
            gen = decode(body)["generation"]
            expected = engine({"action": "prepare", **req, **profile_request(job)})["profile"]
            if any(gen.get(k) != v for k, v in expected.items()) or gen.get("modelId") != job.get("modelId"):
                fail("generationMismatch")
            if Path(job["outputName"]).name != job["outputName"]:
                fail("unsafeOutputName")
            target = out / job["outputName"]
            if target.is_symlink():
                fail("unsafeTarget")
            if target.exists() and read(target, MAX_DOC) != body:
                fail("existingFileConflict")
            # Re-read exact sources just before export.
            reprepare(job)
            status = "wouldPublish" if args.dry_run else atomic_new(target, body)
            results.append(dict(row, status=status, sha256=sha, items=report["items"]))
        except Exception as e:
            results.append(dict(row, status="failed", code=code(e)))
    return results


def validate(args):
    body = read(Path(args.document), MAX_DOC)
    decode(body)  # v1 has no floating-point fields; preserve native lexical strictness.
    report = engine({"action":"validate", **source_request(source_path(args.srt),
                    source_path(args.chinese) if args.chinese else None),
                    "documentBase64":b64(body)})
    return [dict(status="valid", **report)]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    cmds = parser.add_subparsers(dest="action", required=True)
    q = cmds.add_parser("preflight")
    q.add_argument("--srt", action="append")
    q.add_argument("--root")
    q.add_argument("--chinese")
    p = cmds.add_parser("prepare")
    p.add_argument("--work", required=True)
    p.add_argument("--srt", action="append", required=True)
    p.add_argument("--chinese")
    p.add_argument("--profile", default="chatgpt-general-v1")
    p.add_argument("--model-id")
    a = cmds.add_parser("assemble")
    a.add_argument("--work", required=True)
    e = cmds.add_parser("publish")
    e.add_argument("--work", required=True)
    e.add_argument("--out", required=True)
    e.add_argument("--approve", action="append", required=True)
    e.add_argument("--dry-run", action="store_true")
    v = cmds.add_parser("validate")
    v.add_argument("--srt", required=True)
    v.add_argument("--chinese")
    v.add_argument("--document", required=True)
    cmds.add_parser("check")
    args = parser.parse_args()
    try:
        verify_distribution()
        if args.action == "check":
            contract = engine({"action":"contract"})
            for field, name in [("schema","learning-v1.schema.json"),("candidateContract","candidate-contract.json")]:
                if decode(read(KIT / name, MAX_DOC)) != contract[field]:
                    fail("schemaMismatch")
            results = [{"status":"ready","kitVersion":VERSION,"distributionVersion":DISTRIBUTION_VERSION,"runtime":"Node.js"}]
        else:
            results = {"preflight":preflight,"prepare":prepare,"assemble":assemble,"publish":publish,"validate":validate}[args.action](args)
        print(json.dumps({"results":results}, ensure_ascii=False, indent=2))
        return 1 if any(row["status"] in ("failed","waitingCandidates","blocked") for row in results) else 0
    except Exception as e:
        print(json.dumps({"error":code(e)}, ensure_ascii=False), file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
