#!/usr/bin/env python3
"""Local single-SRT workflow. Run only through existing authorized Terminal."""
import argparse
import json
import os
from pathlib import Path
import sys
import tempfile
import importlib.util

BASE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("learning_kit", BASE / "chatgpt-learning-kit/learning_kit.py")
kit = importlib.util.module_from_spec(spec)
spec.loader.exec_module(kit)

def load(path):
    return kit.decode(kit.read(path, kit.MAX_REPORT))

def emit(data):
    print(json.dumps(data, ensure_ascii=False, indent=2))

def job_for(work):
    manifest = kit.read_manifest(work)
    if len(manifest["jobs"]) != 1:
        kit.fail("expectedSingleJob")
    job = manifest["jobs"][0]
    kit.reprepare(job)
    return job, kit.jobdir(work, job)

def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="action", required=True)
    p = sub.add_parser("prepare")
    p.add_argument("--srt", required=True)
    for name in ("chunk", "assemble", "finish"):
        p = sub.add_parser(name)
        p.add_argument("--work", required=True)
        if name == "chunk":
            p.add_argument("--index", required=True, type=int)
        elif name == "finish":
            p.add_argument("--sha256", required=True)
            p.add_argument("--separate", action="store_true")
    args = parser.parse_args()
    kit.verify_distribution()
    if args.action == "prepare":
        src = kit.source_path(args.srt)
        target = src.with_suffix(".learning.json")
        if target.exists() or target.is_symlink():
            kit.fail("existingSidecar")
        pre = kit.preflight(argparse.Namespace(srt=[str(src)], root=None, chinese=None))[0]
        if pre["status"] not in ("ready", "reviewRequired"):
            emit(pre)
            return 1
        work = Path(tempfile.mkdtemp(prefix="codepilot-learning-"))
        rows = kit.prepare(argparse.Namespace(work=str(work), srt=[str(src)], chinese=None, profile="chatgpt-general-v1", model_id=None))
        if rows[0]["status"] != "prepared":
            emit(rows[0])
            return 1
        j, folder = job_for(work)
        emit(dict(status="prepared", work=str(work), jobDirectory=str(folder), source=str(src), chunkIds=j["chunks"], **{k:v for k,v in rows[0].items() if k != "status"}))
        return 0
    work = kit.directory(args.work)
    j, folder = job_for(work)
    if args.action == "chunk":
        if not 0 <= args.index < len(j["chunks"]):
            kit.fail("invalidChunkIndex")
        emit(load(folder / (j["chunks"][args.index] + ".request.json")))
        return 0
    rows = kit.assemble(argparse.Namespace(work=str(work)))
    row = rows[0]
    if args.action == "assemble" or row["status"] != "readyForReview":
        emit(row)
        return 0 if row["status"] == "readyForReview" else 1
    sha = kit.hex_id(args.sha256)
    if sha != row["sha256"]:
        kit.fail("reviewDigestMismatch")
    review = load(work / "review.json")
    if (not isinstance(review.get("reviewedChunks"), list)
        or sorted(review["reviewedChunks"]) != sorted(j["chunks"])
        or not isinstance(review.get("notes"), list)
        or not review["notes"] or not all(isinstance(n,str) and n.strip() for n in review["notes"])
        or not isinstance(review.get("excludedSentenceIds"), list)
        or not all(isinstance(n,str) for n in review["excludedSentenceIds"])):
        kit.fail("reviewRecordIncomplete")
    for c in j["chunks"]:
        kit.read(work / "first-pass" / (c + ".response.json"), kit.MAX_DOC)
    body = kit.read(folder / row["draft"], kit.MAX_DOC)
    doc = kit.decode(body)
    if not doc["items"]:
        kit.fail("emptyLearningDocument")
    sentences = {s["sentenceId"]: s["text"] for s in doc["sentences"]}
    for item in doc["items"]:
        if not item["meaningZhTw"].strip() or not item["explanationZhTw"].strip():
            kit.fail("emptyLearningExplanation")
        if item["kind"] != "sentenceAnalysis" and not item["generatedExamples"]:
            kit.fail("missingLearningExample")
        for example in item["generatedExamples"]:
            if not example["english"].strip() or not example["zhTw"].strip():
                kit.fail("emptyLearningExample")
        if item["kind"] == "sentenceAnalysis":
            for occurrence in item["occurrences"]:
                text = sentences[occurrence["sentenceId"]]
                for step in item["details"]["steps"]:
                    if not step["text"].strip() or step["text"] not in text:
                        kit.fail("analysisStepNotInSource")
    excluded = set(review["excludedSentenceIds"])
    if not excluded <= {s["sentenceId"] for s in doc["sentences"]}:
        kit.fail("unknownExcludedSentence")
    if any(o["sentenceId"] in excluded for i in doc["items"] for o in i["occurrences"]):
        kit.fail("excludedSentenceOccurrence")
    # Idempotent no-clobber; reviewed SHA must equal current assembly.
    out = work.parent / (work.name + "-deliverables")
    params = dict(work=str(work), out=str(out), approve=[j["jobId"]+"="+sha])
    dry = kit.publish(argparse.Namespace(**params, dry_run=True))[0]
    if dry["status"] != "wouldPublish":
        kit.fail(dry.get("code","dryRunFailed"))
    published = kit.publish(argparse.Namespace(**params, dry_run=False))[0]
    if published["status"] not in ("written", "unchanged"):
        kit.fail(published.get("code","publishFailed"))
    src = Path(j["sourcePath"])
    staged = out / j["outputName"]
    body = kit.read(staged, kit.MAX_DOC)
    if kit.digest(body) != sha:
        kit.fail("reviewDigestMismatch")
    kit.reprepare(j)
    target = staged if args.separate else src.with_suffix(".learning.json")
    if not args.separate:
        kit.atomic_new(target, body)
    final = kit.validate(argparse.Namespace(srt=str(src), chinese=None, document=str(target)))[0]
    if final["status"] != "valid" or final["sha256"] != sha:
        kit.fail("finalVerificationFailed")
    kit.reprepare(j)
    report = dict(status="completed", source=str(src), output=str(target), sourceSha256=j["fingerprint"]["originalBytesHash"], sha256=sha, items=final["items"], occurrences=final["occurrences"], byKind=row["byKind"], chunks=len(j["chunks"]), review=review, reviewType="AI self-review attestation; not independently verified", firebaseSync=False)
    kit.atomic_new(work / "completion.json", kit.encode(report))
    emit(report)
    return 0

if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:
        emit(dict(status="failed", code=kit.code(exc)))
        sys.exit(1)
