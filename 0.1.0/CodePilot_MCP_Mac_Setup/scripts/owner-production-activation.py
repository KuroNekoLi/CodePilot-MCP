#!/usr/bin/env python3
"""Owner-local, bounded production activation. No SSH, sudo or credential provisioning."""
import argparse
import copy
import hashlib
import importlib.util
import json
import os
import pathlib
import re
import stat
import subprocess
import sys
import time
import uuid

HERE = pathlib.Path(__file__).resolve().parent
SHA = re.compile(r"[a-f0-9]{40}\Z")
HASH = re.compile(r"[a-f0-9]{64}\Z")
ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:-]{0,127}\Z")
TTL = 15 * 60 * 1000
NATIVE_ENV = ("MUSE_NATIVE_PYTHON", "MUSE_NATIVE_WRAPPER", "MUSE_NATIVE_BUNDLE",
              "MUSE_NATIVE_MANIFEST_SHA256", "MUSE_NATIVE_DART")
ORIGINAL_ENV = ("COORDINATOR_ORIGINAL_GENERATION_ENABLED", "COORDINATOR_UNIFIED_CONTENT_CANARY_MATERIAL_ID")
AUTONOMOUS_ENV = "COORDINATOR_AUTONOMOUS_PUBLISH_ENABLED"
NATIVE_DEST = "/opt/codepilot-native"


def require(ok, code):
    if not ok:
        raise RuntimeError(code)


def digest(raw):
    return hashlib.sha256(raw).hexdigest()


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False).encode()


def load_module(name, file):
    spec = importlib.util.spec_from_file_location(name, HERE / file)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def protected(path, directory=False):
    path = pathlib.Path(path)
    require(path.is_absolute() and path.resolve() == path, "OWNER_PATH_NOT_CANONICAL")
    for part in (path, *path.parents):
        st = part.lstat()
        require(st.st_uid == 0 and not st.st_mode & 0o022 and not stat.S_ISLNK(st.st_mode), "OWNER_PATH_NOT_PROTECTED")
    require(path.is_dir() if directory else path.is_file(), "OWNER_PATH_INVALID")
    return path


def verify_bundle(bundle, expected_hash, revision):
    root = protected(bundle, True)
    require(root != pathlib.Path("/") and len(root.parts) >= 3, "BUNDLE_LOCATION_UNSUPPORTED")
    require(HASH.fullmatch(expected_hash or "") and SHA.fullmatch(revision or ""), "BUNDLE_PIN_INVALID")
    raw = protected(root / "native-manifest.json").read_bytes()
    require(digest(raw) == expected_hash, "BUNDLE_MANIFEST_MISMATCH")
    manifest = json.loads(raw)
    require(manifest.get("elpRevision") == revision and isinstance(manifest.get("sha256"), dict)
            and manifest["sha256"], "BUNDLE_REVISION_MISMATCH")
    for name, sha in manifest["sha256"].items():
        rel = pathlib.PurePosixPath(name)
        require(not rel.is_absolute() and ".." not in rel.parts and HASH.fullmatch(sha), "BUNDLE_ENTRY_INVALID")
        require(digest(protected(root / name).read_bytes()) == sha, "BUNDLE_SOURCE_MISMATCH")
    for name in ("fixtures/synthetic.srt", "fixtures/chatgpt_kit.synthetic.learning.json",
                 "tool/chatgpt_learning_kit/engine_vm.dart"):
        require(name in manifest["sha256"], "BUNDLE_FIXTURE_MISSING")
    protected(root / ".dart_tool" / "package_config.json")
    allowed = set(manifest["sha256"]) | {"native-manifest.json", "pubspec.lock",
        ".dart_tool/package_config.json", ".dart_tool/package_graph.json"}
    for path in root.rglob("*"):
        require(not path.is_symlink() and (path.is_dir() or path.relative_to(root).as_posix() in allowed),
                "BUNDLE_UNEXPECTED_FILE")
        st = path.lstat()
        require(st.st_uid == 0 and not st.st_mode & 0o022, "BUNDLE_PATH_NOT_PROTECTED")
    return {"manifest_sha256": expected_hash, "elp_revision": revision}


def verify_dart(path):
    root = protected(path, True)
    require(root.name == "dart-sdk" and (root / "version").is_file() and (root / "lib").is_dir(),
            "DART_LOCATION_UNSUPPORTED")
    protected(root / "bin" / "dart")
    for item in root.rglob("*"):
        st = item.lstat()
        require(not stat.S_ISLNK(st.st_mode) and st.st_uid == 0 and not st.st_mode & 0o022,
                "DART_PATH_NOT_PROTECTED")


def render_service(raw, env_additions, mounts, service):
    """Insert only into canonical Compose mappings. Resolved delta is checked separately."""
    text = raw.decode("utf-8")
    require("\r" not in text and "\0" not in text, "COMPOSE_FORMAT_UNSUPPORTED")
    matches = list(re.finditer(r"(?m)^  " + re.escape(service) + r":(?:[ \t]*#.*)?[ \t]*$", text))
    require(len(matches) == 1, "COMPOSE_SERVICE_FORMAT_UNSUPPORTED")
    start = matches[0].end()
    tail = re.search(r"(?m)^(?:  [A-Za-z0-9_.-]+:|[^ #\t\n])", text[start:])
    end = start + tail.start() if tail else len(text)
    block = text[start:end]
    for key, value in list(env_additions.items()):
        pattern = re.compile(r"(?m)^      " + re.escape(key) + r":[^\n]*$")
        matches = list(pattern.finditer(block))
        require(len(matches) <= 1 and not re.search(r"(?m)^\s*-\s*" + re.escape(key) + r"(?:=|$)", block),
                "COMPOSE_ENV_AMBIGUOUS")
        if matches:
            m = matches[0]
            block = block[:m.start()] + "      " + key + ": " + json.dumps(value) + block[m.end():]
    def add_section(block, name, lines):
        if not lines:
            return block
        inline = list(re.finditer(r"(?m)^    " + re.escape(name) +
            r":[ \t]+!override[ \t]+(\[[^\n]*\])([ \t]+#.*)?[ \t]*$", block))
        require(len(inline) <= 1, "COMPOSE_SECTION_AMBIGUOUS")
        if inline:
            require(name == "volumes", "COMPOSE_INLINE_OVERRIDE_UNSUPPORTED")
            try:
                existing = json.loads(inline[0].group(1))
                additions = [json.loads(line.strip()[2:]) for line in lines]
            except (TypeError, ValueError, json.JSONDecodeError):
                require(False, "COMPOSE_INLINE_OVERRIDE_UNSUPPORTED")
            require(isinstance(existing, list) and all(isinstance(v, dict) for v in existing + additions),
                    "COMPOSE_INLINE_OVERRIDE_UNSUPPORTED")
            targets = [v.get("target") for v in existing]
            require(len(targets) == len(set(targets)) and
                    not any(v.get("target") in targets for v in additions), "COMPOSE_MOUNT_COLLISION")
            comment = inline[0].group(2) or ""
            replacement = "    volumes: !override " + json.dumps(existing + additions, separators=(",", ":")) + comment
            return block[:inline[0].start()] + replacement + block[inline[0].end():]
        found = list(re.finditer(r"(?m)^    " + name + r":(?:[ \t]+!override)?[ \t]*$", block))
        require(len(found) <= 1, "COMPOSE_SECTION_AMBIGUOUS")
        if found:
            pos = found[0].end()
            return block[:pos] + "\n" + "\n".join(lines) + block[pos:]
        require(not re.search(r"(?m)^    " + name + r":", block), "COMPOSE_SECTION_UNSUPPORTED")
        return "\n    " + name + ":\n" + "\n".join(lines) + block
    block = add_section(block, "environment", ["      " + k + ": " + json.dumps(v) for k, v in env_additions.items()
        if not re.search(r"(?m)^      " + re.escape(k) + r":", block)])
    block = add_section(block, "volumes", ["      - " + json.dumps({"type": "bind", "source": src,
            "target": dst, "read_only": True, "bind": {"create_host_path": False}}, separators=(", ", ": ")) for src, dst in mounts])
    return (text[:start] + block + text[end:]).encode()


def verify_delta(before, after, service, env_additions, mounts):
    expected = copy.deepcopy(before)
    s = expected["services"][service]
    env = s.setdefault("environment", {})
    require(isinstance(env, dict), "COMPOSE_ENV_UNRESOLVED")
    env.update(env_additions)
    volumes = s.setdefault("volumes", [])
    for src, dst in mounts:
        require(not any(v.get("target") == dst for v in volumes), "COMPOSE_MOUNT_COLLISION")
        volumes.append({"type": "bind", "source": src, "target": dst, "read_only": True,
                        "bind": {"create_host_path": False}})
    # Compose versions differ on the default bind option. Compare the exact
    # intended entries after normalizing that default only.
    def normalize(config):
        config = copy.deepcopy(config)
        for v in config["services"][service].get("volumes", []):
            if v.get("type") == "bind" and v.get("bind") in ({}, {"create_host_path": False}):
                v.pop("bind")
        config["services"][service]["volumes"] = sorted(config["services"][service].get("volumes", []),
            key=lambda v: v.get("target", ""))
        return config
    require(normalize(expected) == normalize(after), "COMPOSE_UNEXPECTED_DELTA")


def run(args, data=None, timeout=60):
    r = subprocess.run(args, input=data, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                       timeout=timeout, check=False)
    require(r.returncode == 0, "OWNER_NATIVE_COMMAND_FAILED")
    return r.stdout


# Only these exact local HTTP routes are reachable. The token stays inside the
# existing Coordinator process environment and is never returned or passed in argv.
ADMIN = r"""
const fs=require('node:fs');
let x;try{x=JSON.parse(fs.readFileSync(0,'utf8'));}catch{process.exit(2)}
if(!['plan','activate','prepare','jobs','publication','events'].includes(x.op))process.exit(2);
if(['publication','events'].includes(x.op)&&!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/.test(x.id||''))process.exit(2);
const token=process.env.WORKFLOW_COORDINATOR_ADMIN_TOKEN;
if(!token||token.length<32)process.exit(2);
let path=x.op==='jobs'?'/api/v1/admin/jobs?workflow_id=original-content-v1&limit=100':
 x.op==='events'?'/api/v1/admin/jobs/'+encodeURIComponent(x.id)+'/events?limit=500':
 x.op==='publication'?'/api/v1/admin/publications/'+encodeURIComponent(x.id):
 x.op==='prepare'?'/api/v1/admin/unified-content-canary/prepare':'/api/v1/admin/original-canary/'+x.op;
fetch('http://127.0.0.1:8090'+path,{method:['plan','activate','prepare'].includes(x.op)?'POST':'GET',
 headers:{'x-coordinator-admin-token':token,'content-type':'application/json'},
 ...(['plan','activate','prepare'].includes(x.op)?{body:JSON.stringify(x.body)}:{}),
 redirect:'error',signal:AbortSignal.timeout(15000)})
 .then(async r=>{if(!r.ok)process.exit(3);console.log(JSON.stringify(await r.json()))}).catch(()=>process.exit(4));
"""

PROBE = r"""
const {execFileSync}=require('node:child_process');
const e=process.env, keys=['MUSE_NATIVE_PYTHON','MUSE_NATIVE_WRAPPER','MUSE_NATIVE_BUNDLE','MUSE_NATIVE_MANIFEST_SHA256','MUSE_NATIVE_DART'];
const c=keys.map(k=>e[k]); if(!c.every(Boolean)){console.log(JSON.stringify({configured:false}));process.exit(0)}
try{
const [python,wrapper,bundle,hash,dart]=c;
if(python!=='/usr/bin/python3'||wrapper!=='/opt/codepilot-native/muse-native-validate.py'||
 bundle!=='/opt/codepilot-native/bundle'||dart!=='/opt/codepilot-native/dart/bin/dart'||!/^[a-f0-9]{64}$/.test(hash))throw Error();
const r=JSON.parse(execFileSync(python,[wrapper,'--bundle',bundle,'--expected-manifest-sha256',hash,
 '--srt',bundle+'/fixtures/synthetic.srt','--learning',bundle+'/fixtures/chatgpt_kit.synthetic.learning.json','--dart',dart],
 {timeout:130000,maxBuffer:1024*1024,env:{PATH:'/usr/bin:/bin',HOME:bundle,LANG:'C.UTF-8',PYTHONUTF8:'1'}}));
if(r.status!=='PASSED'||r.engine!=='ELP Dart VM'||r.native_manifest_sha256!==hash||!/^[a-f0-9]{40}$/.test(r.elp_revision))throw Error();
const v=require('node:child_process').spawnSync(dart,['--version'],{encoding:'utf8',timeout:10000});
const version=(v.stdout+' '+v.stderr).match(/Dart SDK version: ([0-9]+\.[0-9]+\.[0-9]+(?:[-+][A-Za-z0-9.]+)?)/);
if(v.status!==0||!version)throw Error();
console.log(JSON.stringify({configured:true,self_test:'PASS',runtime_version:version[1],manifest_sha256:hash,elp_revision:r.elp_revision,paths:[python,wrapper,bundle,dart]}));
}catch{console.log(JSON.stringify({configured:true,self_test:'FAIL'}))}
"""


class Host:
    def __init__(self):
        require(sys.platform.startswith("linux") and os.geteuid() == 0, "OWNER_NATIVE_REQUIRED")
        protected(HERE, True)
        release = load_module("owner_release", "projection-owner-activation.py")
        release.trusted_release()
        self.d = release.d
        self.release = release
        self.base = self.d.BASE
        self.wrapper = str(protected(HERE / "muse-native-validate.py"))

    def admin(self, op, body=None, id=None):
        return json.loads(run(["docker", "exec", "-i", self.d.CONTAINER, "node", "-e", ADMIN],
                              canonical({"op": op, "body": body, "id": id})))

    def probe(self):
        value = json.loads(run(["docker", "exec", self.d.CONTAINER, "node", "-e", PROBE], timeout=145))
        paths = value.pop("paths", [])
        mounts = json.loads(self.d.inspect("{{json .Mounts}}"))
        value["mount_readonly"] = bool(paths) and all(
            any((p == m.get("Destination") or p.startswith((m.get("Destination") or "") + "/"))
                and m.get("RW") is False for m in mounts) for p in paths[1:])
        return value

    def live_flag(self, container, key, default):
        require(key in (*NATIVE_ENV, *ORIGINAL_ENV, AUTONOMOUS_ENV, "ELP_PUBLISHER_PROJECTION_REQUIRED",
                        "ELP_PUBLISHER_PROJECTION_CANARY_MATERIAL_ID", "ELP_PRIVATE_PROJECTION_MODE",
                        "ELP_PUBLISHER_PROJECTION_MODE"), "FLAG_INVALID")
        fmt = '{{range .Config.Env}}{{if eq (index (split . "=") 0) "' + key + '"}}{{println .}}{{end}}{{end}}'
        rows = self.d.inspect(fmt, container).splitlines()
        require(len(rows) <= 1 and (not rows or rows[0].startswith(key + "=")), "LIVE_FLAG_AMBIGUOUS")
        return rows[0].split("=", 1)[1] if rows else default

    def configuration_path(self):
        from projection_native_config import read_regular
        base = self.base / "compose.yml"
        overlay = self.base / "compose.publisher.yml"
        if not overlay.is_file():
            return base
        text = read_regular(overlay).decode("utf-8")
        service = re.escape(self.d.SERVICE)
        matches = list(re.finditer(r"(?m)^  " + service + r":(?:[ \t]*#.*)?[ \t]*$", text))
        if not matches:
            return base
        start = matches[0].end()
        tail = re.search(r"(?m)^(?:  [A-Za-z0-9_.-]+:|[^ #\t\n])", text[start:])
        end = start + tail.start() if tail else len(text)
        block = text[start:end]
        if re.search(r"(?m)^    volumes:[ \t]+!override(?:[ \t]+[^\n]*)?$", block):
            require(not re.search(r"(?m)^    environment:[ \t]+!override(?:[ \t]+[^\n]*)?$", block),
                    "COMPOSE_ENV_OVERRIDE_UNSUPPORTED")
            return overlay
        return base

    def config(self, raw=None, raw_path=None):
        files = [self.base / "compose.yml"]
        overlay = self.base / "compose.publisher.yml"
        if overlay.exists():
            files.append(overlay)
        args = ["docker", "compose", "--project-name", self.d.PROJECT, "--project-directory", str(self.base),
                "--env-file", str(self.base / ".env")]
        stdin = None
        for path in files:
            if raw is not None and path == pathlib.Path(raw_path or files[0]):
                args += ["-f", "-"]
                stdin = raw
            else:
                args += ["-f", str(path)]
        require(raw is None or stdin is not None, "COMPOSE_OVERRIDE_PATH_UNSUPPORTED")
        return json.loads(run([*args, "config", "--format", "json"], stdin))

    def lock_status(self):
        import fcntl
        path = pathlib.Path("/run/lock/codepilot-coordinator-production-deploy.lock")
        if not path.exists():
            return "UNAVAILABLE"
        with path.open("rb") as f:
            try:
                fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                return "HELD"
            finally:
                fcntl.flock(f, fcntl.LOCK_UN)
        return "FREE"

    def autonomous_publication(self):
        env = self.config()["services"][self.d.SERVICE].get("environment", {})
        flag = env.get(AUTONOMOUS_ENV) or "false"
        require(flag in ("true", "false") and
                self.live_flag(self.d.CONTAINER, AUTONOMOUS_ENV, "false") == flag, "CONFIG_LIVE_MISMATCH")
        configured = all(env.get("COORDINATOR_PUBLISHER_" + key) or env.get("COORDINATOR_FIREBASE_" + key)
                         for key in ("PROJECT", "BUCKET", "OWNER_UID"))
        configured = configured and bool(env.get("WORKFLOW_FIREBASE_PUBLISHER_URL")) and (
            bool(env.get("WORKFLOW_COORDINATOR_PUBLISHER_TOKEN_FILE")) != bool(env.get("WORKFLOW_COORDINATOR_PUBLISHER_TOKEN")))
        result = json.loads(run(["docker", "exec", "-i", self.d.CONTAINER, "node",
                                "/app/dist/coordinator/schedule-native-admin.js"],
                               canonical({"method": "GET", "path": "/api/v1/admin/schedules"})))
        require(isinstance(result.get("schedules"), list) and
                isinstance(result.get("autonomous_publish_enabled"), bool), "AUTONOMOUS_PUBLICATION_STATUS_INVALID")
        enabled = result["autonomous_publish_enabled"]
        require(not enabled or (flag == "true" and configured), "AUTONOMOUS_PUBLICATION_STATUS_MISMATCH")
        return {"flag": flag, "enabled": enabled, "publisher_configured": configured,
                "schedule_count": len(result["schedules"])}

    def status(self):
        d = self.d
        config = self.config()
        self.release.host.config_ready(config)
        c = config["services"][d.SERVICE].get("environment", {})
        p = config["services"]["firebase-publisher"].get("environment", {})
        for key, default in (*[(k, "") for k in NATIVE_ENV], (ORIGINAL_ENV[0], "false"), (ORIGINAL_ENV[1], ""),
                             ("ELP_PUBLISHER_PROJECTION_REQUIRED", "false"),
                             ("ELP_PUBLISHER_PROJECTION_CANARY_MATERIAL_ID", ""),
                             ("ELP_PRIVATE_PROJECTION_MODE", "off")):
            require(self.live_flag(d.CONTAINER, key, default) == (c.get(key) or default), "CONFIG_LIVE_MISMATCH")
        require(self.live_flag("migration-firebase-publisher", "ELP_PUBLISHER_PROJECTION_MODE", "off") ==
                (p.get("ELP_PUBLISHER_PROJECTION_MODE") or "off"), "CONFIG_LIVE_MISMATCH")
        maintenance = d.api("GET", "/status")
        coord = json.loads(run(["docker", "exec", d.CONTAINER, "node", "-e",
            "fetch('http://127.0.0.1:8090/readyz').then(r=>r.json()).then(x=>console.log(JSON.stringify({status:x.status,publisher_projection_required:x.publisher_projection_required,publisher_projection_canary:x.publisher_projection_canary,unified_content_canary_protocol:x.unified_content_canary_protocol,projection_config_recovery_contract:x.projection_config_recovery_contract}))).catch(()=>process.exit(1))"]))
        pub = json.loads(run(["docker", "exec", "migration-firebase-publisher", "node", "-e",
            "fetch('http://127.0.0.1:8091/readyz').then(r=>r.json()).then(x=>console.log(JSON.stringify({status:x.status,coordinator_ready:x.coordinator_ready,content_projection_mode:x.content_projection_mode,unified_content_canary_protocol:x.unified_content_canary_protocol}))).catch(()=>process.exit(1))"]))
        journals = any((self.base / n).exists() for n in (".deployment-state", ".publisher-deployment-state", ".publisher-activation-state"))
        try:
            health_ready = d.ready()
        except Exception:
            health_ready = False
        return {"coordinator_health_ready": health_ready,
                "coordinator_revision": d.image_revision(d.inspect("{{.Config.Image}}")),
                "publisher_revision": d.inspect('{{ index .Config.Labels "org.opencontainers.image.revision" }}', "migration-firebase-publisher"),
                "native": self.probe(), "coordinator": coord, "publisher": pub,
                "projection": {"required": c.get("ELP_PUBLISHER_PROJECTION_REQUIRED", "false"),
                    "legacy_canary": c.get("ELP_PUBLISHER_PROJECTION_CANARY_MATERIAL_ID", ""),
                    "unified_canary_material_id": c.get(ORIGINAL_ENV[1], ""),
                    "publisher_mode": p.get("ELP_PUBLISHER_PROJECTION_MODE", "off"),
                    "private_mode": c.get("ELP_PRIVATE_PROJECTION_MODE", "off")},
                "original": {"enabled": c.get(ORIGINAL_ENV[0], "false") == "true",
                             "material_id": c.get(ORIGINAL_ENV[1], "")},
                "maintenance": maintenance["global"]["admission"], "active_leases": maintenance["central_leases"]["live_count"],
                "unresolved_publisher": maintenance["central_leases"]["unresolved_publisher"],
                "deployment_lock": self.lock_status(), "recovery": "REQUIRED" if journals else "NONE",
                "config_sha256": digest(canonical(config))}


def compatible(status, material_id=None):
    p = status["projection"]
    c, pub = status["coordinator"], status["publisher"]
    services_ready = (c.get("status") == "ready" and pub.get("status") == "ready" and
                      pub.get("coordinator_ready") is True and
                      c.get("publisher_projection_canary") is False and p.get("legacy_canary") == "" and
                      p.get("private_mode") == "off")
    if not services_ready:
        return False
    projection_off = (p.get("required") == "false" and p.get("publisher_mode") == "off" and
                      c.get("publisher_projection_required") is False and pub.get("content_projection_mode") == "off")
    projection_on = (p.get("required") == "true" and p.get("publisher_mode") == "enabled" and
                     c.get("publisher_projection_required") is True and pub.get("content_projection_mode") == "enabled")
    if material_id is None:
        return projection_off
    return ((projection_off or projection_on) and
            p.get("unified_canary_material_id") == material_id and
            c.get("unified_content_canary_protocol") == 1 and
            pub.get("unified_content_canary_protocol") == 1)


def native_values(request, wrapper):
    return dict(zip(NATIVE_ENV, ("/usr/bin/python3", NATIVE_DEST + "/muse-native-validate.py",
        NATIVE_DEST + "/bundle", request["manifest_sha256"], NATIVE_DEST + "/dart/bin/dart"))), [
        (request["bundle"], NATIVE_DEST + "/bundle"), (request["dart_root"], NATIVE_DEST + "/dart"),
        (wrapper, NATIVE_DEST + "/muse-native-validate.py")]


def canary_input(request):
    return {k: request[k] for k in ("workerId", "topicId", "title", "revision")}


def snapshot(status):
    return {k: status[k] for k in ("coordinator_health_ready", "coordinator_revision", "publisher_revision", "config_sha256",
        "native", "projection", "original", "maintenance", "deployment_lock", "recovery")}


def build_autonomous_publication_plan(host, request, created=None):
    require(request == {}, "AUTONOMOUS_PUBLICATION_INPUT_INVALID")
    s, a = host.status(), host.autonomous_publication()
    require(SHA.fullmatch(s["coordinator_revision"]) and SHA.fullmatch(s["publisher_revision"]), "REVISION_UNVERIFIED")
    blockers = []
    if not s.get("coordinator_health_ready") or s["publisher"].get("status") != "ready" or s["publisher"].get("coordinator_ready") is not True:
        blockers.append("PUBLISHER_HEALTH_REQUIRED")
    if s["maintenance"] != "OPEN" or s["deployment_lock"] != "FREE" or s["recovery"] != "NONE":
        blockers.append("PRODUCTION_BUSY_OR_RECOVERY_REQUIRED")
    if s["unresolved_publisher"] != 0:
        blockers.append("PUBLISHER_RECONCILIATION_REQUIRED")
    if not a["publisher_configured"] or (a["flag"] == "true" and not a["enabled"]):
        blockers.append("AUTONOMOUS_PUBLICATION_PREREQUISITES_REQUIRED")
    if not a["enabled"] and a["schedule_count"] != 0:
        blockers.append("EXISTING_SCHEDULE_REVIEW_REQUIRED")
    changes, operations = [], []
    if not blockers and not a["enabled"]:
        from projection_native_config import read_regular
        raw_path = host.configuration_path()
        _, proof = preview_configuration(host, read_regular(raw_path), {AUTONOMOUS_ENV: "true"}, [], raw_path)
        changes.append(proof)
        operations.append("ENABLE_AUTONOMOUS_PUBLICATION")
    created = int(time.time() * 1000) if created is None else created
    body = {"schema": 1, "scope": "autonomous-publication", "request": {}, "created_at_ms": created,
            "expires_at_ms": created + TTL, "expected": {**snapshot(s), "autonomous_publication": a},
            "canary": None, "operations": operations, "configuration_differences": changes,
            "blocking_reasons": sorted(set(blockers)), "owner_approval_required": "EXISTING_OWNER_NATIVE_ROOT_AND_ADMIN",
            "expected_downtime_scope": "COORDINATOR_GLOBAL_SAFE_DRAIN" if operations else "NONE",
            "rollback_capability": "JOURNALED_CONFIGURATION_ONLY; PUBLICATION_RECONCILIATION_REQUIRED"}
    return {**body, "plan_id": digest(canonical(body))}


def build_plan(host, scope, request, created=None):
    if scope == "autonomous-publication":
        return build_autonomous_publication_plan(host, request, created)
    require(scope in ("native-bundle", "projection-compatibility", "original-canary", "all"), "SCOPE_INVALID")
    s = host.status()
    blockers, operations = [], []
    require(SHA.fullmatch(s["coordinator_revision"]) and SHA.fullmatch(s["publisher_revision"]), "REVISION_UNVERIFIED")
    if not s.get("coordinator_health_ready"):
        blockers.append("COORDINATOR_HEALTH_REQUIRED")
    if s["maintenance"] != "OPEN" or s["deployment_lock"] != "FREE" or s["recovery"] != "NONE":
        blockers.append("PRODUCTION_BUSY_OR_RECOVERY_REQUIRED")
    if s["unresolved_publisher"] != 0:
        blockers.append("PUBLISHER_RECONCILIATION_REQUIRED")
    wants_native = scope in ("native-bundle", "all")
    wants_projection = scope in ("projection-compatibility", "all")
    wants_original = scope in ("original-canary", "all")
    if wants_native:
        verify_bundle(request["bundle"], request["manifest_sha256"], request["elp_revision"])
        verify_dart(request["dart_root"])
        n = s["native"]
        if not (n.get("self_test") == "PASS" and n.get("mount_readonly") is True and
                n.get("manifest_sha256") == request["manifest_sha256"] and n.get("elp_revision") == request["elp_revision"]):
            operations.append("MOUNT_NATIVE_BUNDLE")
    if wants_original or wants_projection:
        plan = host.admin("plan", canary_input(request))
        ref = plan.get("ref") or {}
        material = ref.get("materialId", "")
        require(re.fullmatch(r"content_[a-f0-9]{64}", material) and HASH.fullmatch(plan.get("requestHash", "")),
                "CANARY_IDENTITY_UNVERIFIED")
        if (wants_original or wants_projection) and not compatible(s, material):
            p = s["projection"]
            if p.get("unified_canary_material_id") not in ("", material):
                blockers.append("OTHER_UNIFIED_CANARY_CONFIGURED")
            elif p.get("required") == "true" and p.get("publisher_mode") == "enabled" and p.get("private_mode") == "off":
                if p.get("legacy_canary"):
                    if p.get("legacy_canary") == material:
                        operations.append("CANCEL_EXACT_LEGACY_CANARY")
                    else:
                        blockers.append("LEGACY_PROJECTION_CANARY_CONFLICT")
                else:
                    operations.append("CONFIGURE_UNIFIED_CONTENT_COMPATIBILITY")
            elif p.get("required") == "false" and p.get("publisher_mode") == "off" and p.get("private_mode") == "off":
                operations.append("CONFIGURE_UNIFIED_CONTENT_COMPATIBILITY")
            else:
                blockers.append("PROJECTION_STATE_UNSUPPORTED")
            if "CANCEL_EXACT_LEGACY_CANARY" in operations and "CONFIGURE_UNIFIED_CONTENT_COMPATIBILITY" not in operations:
                operations.append("CONFIGURE_UNIFIED_CONTENT_COMPATIBILITY")
        if "CANCEL_EXACT_LEGACY_CANARY" in operations:
            if s["projection"]["legacy_canary"] != material:
                blockers.append("LEGACY_CANARY_SCOPE_MISMATCH")
        if wants_original and s["original"].get("material_id") not in ("", material):
            blockers.append("OTHER_ORIGINAL_CANARY_CONFIGURED")
        expected = set()
        if "MOUNT_NATIVE_BUNDLE" in operations:
            expected.add("ORIGINAL_CANARY_NATIVE_NOT_READY")
        if "CANCEL_EXACT_LEGACY_CANARY" in operations:
            expected.add("ORIGINAL_CANARY_PUBLISHER_NOT_READY")
        if s["original"].get("enabled") is False:
            expected.add("ORIGINAL_GENERATION_DISABLED")
        if s["original"].get("material_id") != material:
            expected.add("ORIGINAL_CANARY_MATERIAL_NOT_ENABLED")
        if wants_original:
            blockers += [b for b in plan.get("blockers", []) if b not in expected]
        if wants_original and not wants_native and s["native"].get("self_test") != "PASS":
            blockers.append("NATIVE_VALIDATION_REQUIRED")
        if wants_original and not wants_projection and not compatible(s, material) and "CONFIGURE_UNIFIED_CONTENT_COMPATIBILITY" not in operations:
            blockers.append("PROJECTION_COMPATIBILITY_REQUIRED")
        if wants_original and not (s["original"].get("enabled") and s["original"].get("material_id") == material):
            operations.append("CONFIGURE_ORIGINAL_CANARY")
        if wants_original:
            operations.append("VERIFY_OR_ACTIVATE_ORIGINAL_CANARY")
        canary = {"ref": ref, "jobKey": plan["jobKey"], "requestHash": plan["requestHash"],
                  "jobId": plan.get("jobId"), "budget": plan.get("budget"), "blockers": plan.get("blockers", [])}
    else:
        canary = None
    created = int(time.time() * 1000) if created is None else created
    changes = []
    raw = None
    if any(op in operations for op in ("MOUNT_NATIVE_BUNDLE", "CONFIGURE_ORIGINAL_CANARY", "CONFIGURE_UNIFIED_CONTENT_COMPATIBILITY")):
        from projection_native_config import read_regular
        raw_path = host.configuration_path()
        raw = read_regular(raw_path)
        if "MOUNT_NATIVE_BUNDLE" in operations:
            env, mounts = native_values(request, host.wrapper)
            raw, proof = preview_configuration(host, raw, env, mounts, raw_path)
            changes.append(proof)
        if "CONFIGURE_ORIGINAL_CANARY" in operations:
            raw, proof = preview_configuration(host, raw, {ORIGINAL_ENV[0]: "true",
                ORIGINAL_ENV[1]: canary["ref"]["materialId"]}, [], raw_path)
            changes.append(proof)
        elif "CONFIGURE_UNIFIED_CONTENT_COMPATIBILITY" in operations:
            raw, proof = preview_configuration(host, raw, {ORIGINAL_ENV[1]: canary["ref"]["materialId"]}, [], raw_path)
            changes.append(proof)
    body = {"schema": 1, "scope": scope, "request": request, "created_at_ms": created,
            "expires_at_ms": created + TTL, "expected": snapshot(s), "canary": canary,
            "operations": operations, "configuration_differences": changes, "blocking_reasons": sorted(set(blockers)),
            "owner_approval_required": "EXISTING_OWNER_NATIVE_ROOT_AND_ADMIN",
            "expected_downtime_scope": "COORDINATOR_GLOBAL_SAFE_DRAIN" if any(
                x in operations for x in ("MOUNT_NATIVE_BUNDLE", "CONFIGURE_ORIGINAL_CANARY", "CONFIGURE_UNIFIED_CONTENT_COMPATIBILITY", "CANCEL_EXACT_LEGACY_CANARY")) else "NONE",
            "rollback_capability": "JOURNALED_CONFIGURATION_ONLY; PUBLICATION_RECONCILIATION_REQUIRED"}
    return {**body, "plan_id": digest(canonical(body))}


def validate_plan(host, plan):
    body = {k: v for k, v in plan.items() if k != "plan_id"}
    require(digest(canonical(body)) == plan.get("plan_id"), "PLAN_INTEGRITY_MISMATCH")
    now = int(time.time() * 1000)
    require(plan["created_at_ms"] <= now < plan["expires_at_ms"] and
            plan["expires_at_ms"] - plan["created_at_ms"] == TTL, "PLAN_EXPIRED")
    require(not plan["blocking_reasons"], "PLAN_BLOCKED")
    fresh = build_plan(host, plan["scope"], plan["request"], plan["created_at_ms"])
    require(fresh == plan, "PLAN_STATE_CHANGED")


class Configuration:
    """One Coordinator-only configuration change under the existing supervisor."""
    def __init__(self, host, env, mounts):
        self.h, self.d, self.env, self.mounts = host, host.d, env, mounts
        self.backup_id = uuid.uuid4().hex

    def preflight(self, previous, image):
        d = self.d
        require(previous == image and os.geteuid() == 0, "SAME_IMAGE_OWNER_REQUIRED")
        d.assert_host_lock()
        self.path = self.h.configuration_path()
        from projection_native_config import read_regular
        self.raw = read_regular(self.path)
        self.before = self.h.config()
        require(self.before["services"][d.SERVICE]["image"] == image, "CONFIG_IMAGE_MISMATCH")
        if AUTONOMOUS_ENV in self.env:
            a = self.h.autonomous_publication()
            require(self.env == {AUTONOMOUS_ENV: "true"} and not self.mounts and
                    a["flag"] == "false" and a["publisher_configured"] and a["schedule_count"] == 0,
                    "AUTONOMOUS_PUBLICATION_PREREQUISITES_REQUIRED")
        self.target = render_service(self.raw, self.env, self.mounts, d.SERVICE)
        after = self.h.config(self.target, self.path)
        verify_delta(self.before, after, d.SERVICE, self.env, self.mounts)
        self.intent = {"kind": "OWNER_COORDINATOR_CONFIGURATION", "backup_id": self.backup_id,
            "config_file": self.path.name,
            "previous_file_sha256": digest(self.raw), "target_file_sha256": digest(self.target),
                  "previous_config_sha256": digest(canonical(self.before)), "target_config_sha256": digest(canonical(after)),
            "mounts_sha256": digest(canonical(d.mounts())), "others_sha256": digest(canonical(d.others())),
            "image_id": d.inspect("{{.Image}}")}
        self.old_container = d.inspect("{{.Id}}")

    def evidence(self):
        return self.intent

    def assert_prepared(self):
        from projection_native_config import read_regular
        self.d.assert_host_lock()
        require(read_regular(self.path) == self.raw and self.h.config() == self.before, "CONFIG_DRIFT")
        if AUTONOMOUS_ENV in self.env:
            a = self.h.autonomous_publication()
            require(a["flag"] == "false" and a["publisher_configured"] and a["schedule_count"] == 0,
                    "AUTONOMOUS_PUBLICATION_PREREQUISITES_REQUIRED")

    def install(self):
        from projection_native_config import write_private_backup
        self.assert_prepared()
        directory = self.h.base / ".owner-activation-backups"
        directory.mkdir(mode=0o700, exist_ok=True)
        write_private_backup(directory / (self.backup_id + "." + self.path.name), self.raw)
        self.d.atomic(self.path, self.target)
        require(digest(canonical(self.h.config())) == self.intent["target_config_sha256"], "CONFIG_READBACK_MISMATCH")
        self.d.compose("up", "-d", "--no-deps", "--no-build", "--pull", "never", "--force-recreate",
                       self.d.SERVICE, inherit_lock=True)

    def ready(self):
        return self.d.ready()

    def verify_category(self):
        pass  # Publisher is unchanged; no category mutation or Publisher recreation.

    def verify(self, before_mounts, before_others):
        d = self.d
        require(d.inspect("{{.Id}}") != self.old_container and d.others() == before_others, "UNRELATED_CONTAINER_CHANGED")
        current = d.mounts()
        require(all(row in current for row in before_mounts), "PERSISTENT_MOUNT_CHANGED")
        require(len(current) == len(before_mounts) + len(self.mounts), "MOUNT_COUNT_CHANGED")
        live = json.loads(d.inspect("{{json .Mounts}}"))
        for src, dst in self.mounts:
            require(any(m.get("Source") == src and m.get("Destination") == dst and m.get("RW") is False
                        for m in live), "NATIVE_MOUNT_UNVERIFIED")
        require(digest(canonical(self.h.config())) == self.intent["target_config_sha256"], "CONFIG_READBACK_MISMATCH")
        if self.mounts or any(k in self.env for k in NATIVE_ENV):
            require(self.h.probe().get("self_test") == "PASS", "NATIVE_SELF_TEST_FAILED")
        if AUTONOMOUS_ENV in self.env:
            require(self.h.autonomous_publication()["enabled"] is True, "AUTONOMOUS_PUBLICATION_READBACK_FAILED")

    def complete(self, session):
        require(session.get("state") == "COMPLETED", "CONFIG_COMPLETION_UNVERIFIED")


def preview_configuration(host, raw, env, mounts, raw_path):
    d = host.d
    before = host.config(raw, raw_path)
    live = before["services"][d.SERVICE].get("volumes", [])
    additions = []
    for src, dst in mounts:
        matches = [v for v in live if v.get("target") == dst]
        if matches:
            require(len(matches) == 1 and matches[0].get("type") == "bind" and
                    matches[0].get("source") == src and matches[0].get("read_only") is True, "MOUNT_COLLISION")
        else:
            additions.append((src, dst))
    target = render_service(raw, env, additions, d.SERVICE)
    after = host.config(target, raw_path)
    verify_delta(before, after, d.SERVICE, env, additions)
    return target, {"config_file": pathlib.Path(raw_path).name,
        "previous_config_sha256": digest(canonical(before)), "target_config_sha256": digest(canonical(after)),
        "environment_keys": sorted(env), "read_only_mount_targets": [dst for _, dst in additions]}


def configure(host, env, mounts, expected_config):
    d = host.d
    import fcntl
    fd = os.open("/run/lock/codepilot-coordinator-production-deploy.lock", os.O_RDWR | os.O_NOFOLLOW)
    if fd != 9:
        os.dup2(fd, 9)
        os.close(fd)
    config = None
    failure = None
    try:
        fcntl.flock(9, fcntl.LOCK_EX | fcntl.LOCK_NB)
        require(digest(canonical(host.config())) == expected_config, "CONFIG_DRIFT")
        image = d.inspect("{{.Config.Image}}")
        revision = d.inspect('{{ index .Config.Labels "org.opencontainers.image.revision" }}')
        require(d.SHA.fullmatch(revision) and d.IMAGE.fullmatch(image), "RELEASE_UNVERIFIED")
        live = host.config()["services"][d.SERVICE].get("volumes", [])
        additions = []
        for src, dst in mounts:
            matches = [v for v in live if v.get("target") == dst]
            if matches:
                require(len(matches) == 1 and matches[0].get("type") == "bind" and
                        matches[0].get("source") == src and matches[0].get("read_only") is True, "MOUNT_COLLISION")
            else:
                additions.append((src, dst))
        config = Configuration(host, env, additions)
        import contextlib
        import io
        with contextlib.redirect_stdout(io.StringIO()):
            d.main(argv=[revision, image, image, image], configuration=config)
    except Exception as error:
        failure = error
    finally:
        os.close(9)
    if failure is not None:
        if config is not None and d.STATE.exists():
            journal = json.loads(d.STATE.read_bytes())
            if (journal.get("activation") or {}).get("backup_id") == config.backup_id:
                recover(host, expected_backup_id=config.backup_id)
        raise failure
    return config.intent["target_config_sha256"]


def apply_plan(host, plan):
    body = {k: v for k, v in plan.items() if k != "plan_id"}
    require(digest(canonical(body)) == plan.get("plan_id") and not plan["blocking_reasons"], "PLAN_INTEGRITY_MISMATCH")
    if plan["scope"] == "autonomous-publication":
        validate_plan(host, plan)
        if not plan["operations"]:
            require(host.autonomous_publication()["enabled"] is True, "AUTONOMOUS_PUBLICATION_READBACK_FAILED")
            return {"state": "ALREADY_APPLIED", "autonomous_publish_enabled": True}
        require(plan["operations"] == ["ENABLE_AUTONOMOUS_PUBLICATION"], "PLAN_INTEGRITY_MISMATCH")
        expected = configure(host, {AUTONOMOUS_ENV: "true"}, [], plan["expected"]["config_sha256"])
        s, a = host.status(), host.autonomous_publication()
        require(s["config_sha256"] == expected and a["enabled"] is True, "AUTONOMOUS_PUBLICATION_READBACK_FAILED")
        return {"state": "APPLIED", "autonomous_publish_enabled": True}
    s = host.status()
    require(s["coordinator_revision"] == plan["expected"]["coordinator_revision"] and
            s["publisher_revision"] == plan["expected"]["publisher_revision"], "RELEASE_CHANGED")
    if s["recovery"] == "NONE" and s["maintenance"] == "OPEN" and s["deployment_lock"] == "FREE":
        request = plan["request"]
        native_done = plan["scope"] not in ("native-bundle", "all") or (
            s["native"].get("self_test") == "PASS" and s["native"].get("mount_readonly") is True and
            s["native"].get("manifest_sha256") == request["manifest_sha256"] and
            s["native"].get("elp_revision") == request["elp_revision"])
        material = (plan.get("canary") or {}).get("ref", {}).get("materialId")
        projection_done = plan["scope"] not in ("projection-compatibility", "all") or compatible(s, material)
        original_done = True
        if plan["scope"] in ("original-canary", "all"):
            current = host.admin("plan", canary_input(request))
            original_done = (current.get("ref") == plan["canary"]["ref"] and
                current.get("requestHash") == plan["canary"]["requestHash"] and bool(current.get("jobId")))
        if native_done and projection_done and original_done:
            return {"state": "ALREADY_APPLIED", "verification": "RUN_VERIFY_FOR_PUBLICATION_READBACK"}
    validate_plan(host, plan)
    request = plan["request"]
    expected_config = plan["expected"]["config_sha256"]
    for op in plan["operations"]:
        require(int(time.time() * 1000) < plan["expires_at_ms"], "PLAN_EXPIRED")
        s = host.status()
        require(s["recovery"] == "NONE" and s["maintenance"] == "OPEN" and s["deployment_lock"] == "FREE",
                "PRODUCTION_BUSY_OR_RECOVERY_REQUIRED")
        require(s["coordinator_revision"] == plan["expected"]["coordinator_revision"] and
                s["publisher_revision"] == plan["expected"]["publisher_revision"], "RELEASE_CHANGED")
        require(s["config_sha256"] == expected_config, "CONFIG_DRIFT")
        if op == "MOUNT_NATIVE_BUNDLE":
            verify_bundle(request["bundle"], request["manifest_sha256"], request["elp_revision"])
            env, mounts = native_values(request, host.wrapper)
            expected_config = configure(host, env, mounts, s["config_sha256"])
            current_status = host.status()
            require(current_status["config_sha256"] == expected_config, "CONFIG_DRIFT")
            n = current_status["native"]
            require(n.get("self_test") == "PASS" and n.get("mount_readonly") is True and
                    n.get("manifest_sha256") == request["manifest_sha256"] and
                    n.get("elp_revision") == request["elp_revision"], "NATIVE_READBACK_FAILED")
        elif op == "CANCEL_EXACT_LEGACY_CANARY":
            material = (plan.get("canary") or {}).get("ref", {}).get("materialId")
            require(material and s["projection"]["legacy_canary"] == material, "LEGACY_CANARY_SCOPE_MISMATCH")
            run(["python3", str(host.release.HERE / "projection-owner-activation.py"), "cancel", "--material-id",
                 material, "--coordinator-revision", s["coordinator_revision"], "--publisher-revision",
                 s["publisher_revision"], "--apply"], timeout=1900)
            current_status = host.status()
            require(compatible(current_status), "PROJECTION_READBACK_FAILED")
            expected_config = current_status["config_sha256"]
        elif op == "CONFIGURE_UNIFIED_CONTENT_COMPATIBILITY":
            material = (plan.get("canary") or {}).get("ref", {}).get("materialId")
            require(material and s["projection"].get("unified_canary_material_id") in ("", material),
                    "UNIFIED_CANARY_SCOPE_MISMATCH")
            expected_config = configure(host, {ORIGINAL_ENV[1]: material}, [], s["config_sha256"])
            current_status = host.status()
            require(current_status["config_sha256"] == expected_config and compatible(current_status, material),
                    "PROJECTION_READBACK_FAILED")
        elif op == "CONFIGURE_ORIGINAL_CANARY":
            require(compatible(s, plan["canary"]["ref"]["materialId"]) and s["native"].get("self_test") == "PASS", "ACTIVATION_PREREQUISITES_REQUIRED")
            material = plan["canary"]["ref"]["materialId"]
            current = host.admin("plan", canary_input(request))
            require(current.get("ref") == plan["canary"]["ref"] and current.get("requestHash") == plan["canary"]["requestHash"],
                    "CANARY_IDENTITY_CHANGED")
            expected_config = configure(host, {ORIGINAL_ENV[0]: "true", ORIGINAL_ENV[1]: material}, [], s["config_sha256"])
            current_status = host.status()
            require(current_status["config_sha256"] == expected_config and
                    current_status["original"] == {"enabled": True, "material_id": material}, "CANARY_CONFIG_READBACK_FAILED")
        elif op == "VERIFY_OR_ACTIVATE_ORIGINAL_CANARY":
            require(compatible(s, plan["canary"]["ref"]["materialId"]) and s["native"].get("self_test") == "PASS", "ACTIVATION_PREREQUISITES_REQUIRED")
            current = host.admin("plan", canary_input(request))
            require(current.get("ref") == plan["canary"]["ref"] and current.get("requestHash") == plan["canary"]["requestHash"]
                    and current.get("activationReady") is True and not current.get("blockers"), "CANARY_NOT_READY")
            if current.get("jobId"):
                return {"state": "ALREADY_APPLIED", "job_id": current["jobId"], "publication": "VERIFY_REQUIRED"}
            # A failed response may have committed. Reconcile through the read-only
            # plan endpoint; never repeat the activation request automatically.
            try:
                result = host.admin("activate", {**canary_input(request), "expectedRequestHash": current["requestHash"]})
                job = result["job"]["job_id"]
            except Exception:
                observed = host.admin("plan", canary_input(request))
                require(observed.get("requestHash") == current["requestHash"] and observed.get("jobId"),
                        "CANARY_RECONCILIATION_REQUIRED")
                job = observed["jobId"]
            return {"state": "ACTIVATED", "job_id": job, "publication": "VERIFY_REQUIRED"}
    return {"state": "CONFIGURATION_APPLIED", "publication": "NOT_REQUESTED"}


def verify_canary(host, plan):
    observed = host.admin("plan", canary_input(plan["request"]))
    require(observed.get("ref") == plan["canary"]["ref"] and
            observed.get("requestHash") == plan["canary"]["requestHash"], "CANARY_IDENTITY_CHANGED")
    out = {"ref": observed["ref"], "job_id": observed.get("jobId"), "activation_ready": observed.get("activationReady"),
           "blockers": observed.get("blockers"), "publication": "PENDING", "ui_playback": "NOT_VERIFIED"}
    if not observed.get("jobId"):
        return out
    jobs = host.admin("jobs")["jobs"]
    job = next((j for j in jobs if j.get("job_id") == observed["jobId"] and
                j.get("job_key") == observed["jobKey"] and j.get("workflow_id") == "original-content-v1"), None)
    require(job is not None, "CANARY_JOB_NOT_IN_PAGE")
    out["job_status"] = job.get("status")
    events = host.admin("events", id=observed["jobId"])["events"]
    require(len(events) < 500, "CANARY_EVENT_HISTORY_INCOMPLETE")
    releases = [e.get("payload", {}).get("publication_id") for e in events
                if e.get("event_type") == "PUBLICATION_COMPLETED"]
    out["logical_release_count"] = len(set(releases))
    require(len(releases) <= 1, "DUPLICATE_PUBLICATION")
    if not releases:
        return out
    pub = host.admin("publication", id=releases[0])["publication"]
    receipt = pub.get("receipt") or {}
    result = receipt.get("result") or {}
    readback = result.get("readback") or {}
    require(pub.get("job_id") == observed["jobId"] and pub.get("state") == "COMPLETED" and
            receipt.get("source") == "coordinator-external-publisher" and receipt.get("schema_version") == 1 and
            receipt.get("publication_id") == releases[0] and
            receipt.get("publication_generation") == pub.get("publication_generation") and
            receipt.get("manifest_hash") == pub.get("manifest_hash") and result.get("firebase_sync_status") == "VERIFIED" and
            result.get("owner_uid") == observed["ref"].get("ownerId") and
            result.get("material_id") == observed["ref"].get("materialId") and
            job.get("status") == "COMPLETED" and (job.get("checkpoint") or {}).get("quality_gate", {}).get("native_validation") is True and
            all(HASH.fullmatch(readback.get(k, "")) for k in
                ("media", "subtitle", "reviewed_learning_content", "learning_content", "asset_index",
                 "material_index", "material_identity", "subtitle_en", "subtitle_zh", "learning_index", "catalog_projection")),
            "PUBLICATION_RECEIPT_UNVERIFIED")
    out.update(publication="VERIFIED_RECEIPT", publication_id=releases[0],
               native_validation="PASS_FROM_COORDINATOR_GATE", storage_readback="PASS_FROM_PUBLISHER_RECEIPT",
               firestore_readback="PASS_FROM_PUBLISHER_RECEIPT", sync_v3="PASS_FROM_PUBLISHER_RECEIPT")
    return out


def recover(host, expected_backup_id=None, expected_deployment_id=None):
    """Restore only this adapter's journal-bound Compose bytes under the existing lock."""
    import fcntl
    import threading
    from projection_native_config import read_regular, restore_bytes
    d = host.d
    fd = os.open("/run/lock/codepilot-coordinator-production-deploy.lock", os.O_RDWR | os.O_NOFOLLOW)
    if fd != 9:
        os.dup2(fd, 9)
        os.close(fd)
    try:
        fcntl.flock(9, fcntl.LOCK_EX | fcntl.LOCK_NB)
        d.assert_host_lock()
        journal = json.loads(read_regular(d.STATE))
        intent = journal.get("activation") or {}
        if expected_backup_id is not None:
            require(intent.get("backup_id") == expected_backup_id, "RECOVERY_SESSION_MISMATCH")
        if expected_deployment_id is not None:
            require(journal.get("input", {}).get("deployment_id") == expected_deployment_id, "RECOVERY_SESSION_MISMATCH")
        require(intent.get("kind") == "OWNER_COORDINATOR_CONFIGURATION" and
                re.fullmatch(r"[a-f0-9]{32}", intent.get("backup_id", "")), "RECOVERY_JOURNAL_UNSUPPORTED")
        require(journal.get("pending_request") is None, "RECOVERY_AMBIGUOUS_REQUEST")
        original = journal.get("session") or {}
        status = d.api("GET", "/status")
        s = status["global"]["active_session"]
        require(s and all(s.get(k) and s.get(k) == original.get(k) for k in
                ("session_id", "generation", "deployment_id", "state_version", "state")) and
                s.get("reason_code") == "COORDINATOR_CONFIG_ACTIVATION" and s.get("owner_type") == "ADMIN" and
                s.get("scope_type") == "GLOBAL" and s.get("scope_id") == "GLOBAL" and
                s.get("previous_revision") == s.get("target_revision") == intent["image_id"] and
                status["global"]["admission"] == "BLOCKED" and status["central_leases"]["drained"] is True and
                status["central_leases"]["live_count"] == status["central_leases"]["unresolved_publisher"] == 0,
                "RECOVERY_SESSION_MISMATCH")
        require(s["state"] in ("DEPLOYING", "VERIFYING", "RECOVERY_REQUIRED"), "RECOVERY_STATE_UNSUPPORTED")
        config_name = intent.get("config_file", "compose.yml")
        require(config_name in ("compose.yml", "compose.publisher.yml"), "RECOVERY_CONFIG_FILE_UNSUPPORTED")
        path = host.base / config_name
        backup_name = (intent["backup_id"] + "." + config_name if intent.get("config_file")
                       else intent["backup_id"] + ".compose")
        raw = restore_bytes(host.base / ".owner-activation-backups" / backup_name,
                            intent["previous_file_sha256"])
        require(digest(read_regular(path)) in (intent["previous_file_sha256"], intent["target_file_sha256"]) and
                digest(canonical(host.config(raw, path))) == intent["previous_config_sha256"] and
                digest(canonical(host.config())) in (intent["previous_config_sha256"], intent["target_config_sha256"]) and
                d.inspect("{{.Image}}") == intent["image_id"] and digest(canonical(d.others())) == intent["others_sha256"],
                "RECOVERY_BASELINE_MISMATCH")

        def record(**extra):
            journal.update(session=s, updated_at_ms=d.now(), **extra)
            d.write_json(d.STATE, journal)

        def post(suffix, body):
            nonlocal s
            key = str(uuid.uuid4())
            record(state="TRANSITION_REQUESTED", pending_request={"key": key, "body": body})
            before = s
            s = d.api("POST", "/sessions/" + s["session_id"] + suffix, body, key)
            require(s["session_id"] == before["session_id"] and s["deployment_id"] == before["deployment_id"] and
                    s["state_version"] == before["state_version"] + 1, "RECOVERY_SESSION_LOST")
            record(state=s["state"], pending_request=None)

        def version():
            return {"generation": s["generation"], "expected_state_version": s["state_version"]}

        def proof():
            return {"kind": "RECOVERY_PROOF", "session_id": s["session_id"], "generation": s["generation"],
                    "receipt_id": str(uuid.uuid4()), "observed_at_ms": d.now(), "lock_held": True,
                    "prior_process_stopped": True, "disposition": "ROLLBACK", "observed_revision": intent["image_id"],
                    "compatible_previous": True, "backup_verified": True}

        if s["state"] != "RECOVERY_REQUIRED":
            post("/transition", {**version(), "action": "request-recovery"})
        require(s["state"] == "RECOVERY_REQUIRED", "RECOVERY_STATE_UNSUPPORTED")
        post("/takeover", {**version(), "reason": "Owner-approved Coordinator configuration rollback", "evidence": proof()})
        post("/transition", {**version(), "action": "begin-rollback", "evidence": proof()})
        require(s["state"] == "ROLLING_BACK", "RECOVERY_STATE_UNSUPPORTED")
        stop, errors = threading.Event(), []
        def heartbeat():
            value = d.api("POST", "/sessions/" + s["session_id"] + "/heartbeat", version())
            require(all(value.get(k) == s.get(k) for k in ("session_id", "generation", "state_version")),
                    "RECOVERY_SESSION_LOST")
        def pulse():
            while not stop.wait(15):
                try:
                    heartbeat()
                except Exception:
                    errors.append(True)
                    return
        heartbeat()
        thread = threading.Thread(target=pulse, daemon=True)
        thread.start()
        try:
            d.atomic(path, raw)
            require(digest(canonical(host.config())) == intent["previous_config_sha256"], "RECOVERY_CONFIG_MISMATCH")
            d.compose("up", "-d", "--no-deps", "--no-build", "--pull", "never", "--force-recreate",
                      d.SERVICE, inherit_lock=True)
            while not d.ready() and d.now() < s["deadline_at_ms"] and not errors:
                time.sleep(2)
            require(not errors and d.ready() and d.inspect("{{.Image}}") == intent["image_id"] and
                    digest(canonical(d.mounts())) == intent["mounts_sha256"] and
                    digest(canonical(d.others())) == intent["others_sha256"], "RECOVERY_READBACK_FAILED")
        finally:
            stop.set()
            thread.join()
        heartbeat()
        receipt = {"kind": "NATIVE_RECEIPT", "phase": "ROLLBACK_VERIFIED", "receipt_id": str(uuid.uuid4()),
            "session_id": s["session_id"], "generation": s["generation"], "deployment_id": s["deployment_id"],
            "scope_type": "GLOBAL", "scope_id": "GLOBAL", "target_revision": s["target_revision"],
            "observed_revision": intent["image_id"], "observed_at_ms": d.now(), "lock_held": True,
            "health_ready": True, "protocol": 2, "round_trip": True, "mounts_verified": True,
            "unrelated_services_verified": True}
        post("/transition", {**version(), "action": "verify-deploy", "evidence": receipt})
        post("/transition", {**version(), "action": "complete"})
        require(s["state"] == "ROLLED_BACK", "RECOVERY_COMPLETION_UNVERIFIED")
        os.replace(d.STATE, d.LAST)
        return {"state": "ROLLED_BACK", "deployment_id": s["deployment_id"]}
    finally:
        os.close(9)


def publish(host, plan, review):
    """Submit existing owner-reviewed evidence to the existing publication gate."""
    body = {k: v for k, v in plan.items() if k != "plan_id"}
    require(digest(canonical(body)) == plan.get("plan_id") and plan.get("canary"), "PLAN_INTEGRITY_MISMATCH")
    require(set(review) == {"job_id", "material_id", "release_id", "manifest_sha256", "category", "review_evidence"},
            "REVIEW_INPUT_INVALID")
    s = host.status()
    require(compatible(s, plan["canary"]["ref"]["materialId"]) and s["native"].get("self_test") == "PASS" and s["maintenance"] == "OPEN" and
            s["deployment_lock"] == "FREE" and s["recovery"] == "NONE", "PUBLICATION_PREREQUISITES_REQUIRED")
    ref = plan["canary"]["ref"]
    observed = host.admin("plan", canary_input(plan["request"]))
    require(observed.get("ref") == ref and observed.get("requestHash") == plan["canary"]["requestHash"] and
            observed.get("jobId") == review["job_id"] and review["material_id"] == ref["materialId"] and
            review["release_id"] == ref["releaseId"] and HASH.fullmatch(review["manifest_sha256"]) and
            isinstance(review["category"], str) and 0 < len(review["category"].strip()) <= 80 and
            isinstance(review["review_evidence"], str) and 12 <= len(review["review_evidence"].strip()) <= 2000,
            "REVIEW_IDENTITY_MISMATCH")
    events = host.admin("events", id=review["job_id"])["events"]
    require(len(events) < 500, "CANARY_EVENT_HISTORY_INCOMPLETE")
    prior = [e["payload"] for e in events if e.get("event_type") == "PRIVATE_CONTENT_CANARY_APPROVED"]
    if prior:
        require(len(prior) == 1 and prior[0].get("releaseId") == review["release_id"] and
                prior[0].get("manifestSha256") == review["manifest_sha256"] and
                prior[0].get("category") == review["category"] and
                prior[0].get("reviewEvidence") == review["review_evidence"], "PUBLICATION_RECONCILIATION_REQUIRED")
        return {"state": "ALREADY_PREPARED", "publication_id": prior[0]["publicationId"]}
    try:
        return host.admin("prepare", review)
    except Exception:
        raise RuntimeError("PUBLICATION_RECONCILIATION_REQUIRED")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("status")
    plan = sub.add_parser("plan")
    plan.add_argument("scope", choices=("native-bundle", "projection-compatibility", "original-canary", "all", "autonomous-publication"))
    for name in ("bundle", "dart-root", "manifest-sha256", "elp-revision", "worker-id", "topic-id", "title", "revision"):
        plan.add_argument("--" + name)
    for command in ("apply", "verify"):
        p = sub.add_parser(command)
        p.add_argument("--plan-file", required=True)
        if command == "apply":
            p.add_argument("--apply", action="store_true", help="Explicit owner authorization")
    p = sub.add_parser("publish")
    p.add_argument("--plan-file", required=True)
    p.add_argument("--review-file", required=True)
    p.add_argument("--apply", action="store_true")
    p = sub.add_parser("recover")
    p.add_argument("--deployment-id", required=True)
    p.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    host = Host()
    if args.command == "status":
        result = host.status()
    elif args.command == "plan":
        names = ("bundle", "dart_root", "manifest_sha256", "elp_revision", "workerId", "topicId", "title", "revision")
        vals = (args.bundle, args.dart_root, args.manifest_sha256, args.elp_revision,
                args.worker_id, args.topic_id, args.title, args.revision)
        request = {k: v for k, v in zip(names, vals) if v is not None}
        if args.scope in ("native-bundle", "all"):
            require(all(request.get(k) for k in names[:4]), "NATIVE_INPUT_REQUIRED")
        if args.scope in ("projection-compatibility", "original-canary", "all"):
            require(all(request.get(k) for k in names[4:]) and ID.fullmatch(request["workerId"]) and
                    ID.fullmatch(request["topicId"]) and ID.fullmatch(request["revision"]) and
                    0 < len(request["title"]) <= 80, "CANARY_INPUT_INVALID")
        result = build_plan(host, args.scope, request)
    elif args.command == "recover":
        require(args.apply, "OWNER_EXPLICIT_APPLY_REQUIRED")
        require(str(uuid.UUID(args.deployment_id)) == args.deployment_id, "DEPLOYMENT_ID_INVALID")
        result = recover(host, expected_deployment_id=args.deployment_id)
    else:
        from projection_native_config import read_regular
        plan = json.loads(read_regular(pathlib.Path(args.plan_file)))
        if args.command == "publish":
            require(args.apply, "OWNER_EXPLICIT_APPLY_REQUIRED")
            review = json.loads(read_regular(pathlib.Path(args.review_file)))
            result = publish(host, plan, review)
        elif args.command == "apply":
            require(args.apply, "OWNER_EXPLICIT_APPLY_REQUIRED")
            result = apply_plan(host, plan)
        else:
            body = {k: v for k, v in plan.items() if k != "plan_id"}
            require(digest(canonical(body)) == plan.get("plan_id"), "PLAN_INTEGRITY_MISMATCH")
            status = host.status()
            result = {"schema": 1, "plan_id": plan["plan_id"], "observed_at_ms": int(time.time() * 1000),
                      "status": status, "acceptance": {"ui_playback": "NOT_VERIFIED"}}
            checks = result["acceptance"]
            if plan["scope"] == "autonomous-publication":
                result["autonomous_publication"] = host.autonomous_publication()
                checks["autonomous_publication"] = "PASS" if result["autonomous_publication"]["enabled"] else "NOT_VERIFIED"
            if plan["scope"] in ("native-bundle", "all"):
                n, r = status["native"], plan["request"]
                checks["native_bundle"] = "PASS" if (n.get("self_test") == "PASS" and
                    n.get("mount_readonly") is True and n.get("manifest_sha256") == r["manifest_sha256"] and
                    n.get("elp_revision") == r["elp_revision"]) else "NOT_VERIFIED"
            if plan["scope"] in ("projection-compatibility", "all"):
                checks["projection_compatibility"] = "PASS" if compatible(status, (plan.get("canary") or {}).get("ref", {}).get("materialId")) else "NOT_VERIFIED"
            if plan.get("canary"):
                result["canary"] = verify_canary(host, plan)
            if plan["scope"] in ("original-canary", "all"):
                c = result["canary"]
                checks["original_publication"] = "PASS" if (c.get("job_status") == "COMPLETED" and
                    c.get("publication") == "VERIFIED_RECEIPT" and c.get("logical_release_count") == 1 and
                    c.get("native_validation") == "PASS_FROM_COORDINATOR_GATE" and
                    c.get("sync_v3") == "PASS_FROM_PUBLISHER_RECEIPT") else "NOT_VERIFIED"
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        code = str(error)
        print(code if re.fullmatch(r"[A-Z0-9_]{1,100}", code) else "OWNER_ACTIVATION_FAILED", file=sys.stderr)
        sys.exit(1)
