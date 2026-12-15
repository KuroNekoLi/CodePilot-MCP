#!/usr/bin/env bash
set -Eeuo pipefail

if [[ "$EUID" -ne 0 ]]; then echo "Run this owner-local installer as root." >&2; exit 2; fi
[[ "$#" -eq 3 ]] || { echo "Usage: install-projection-owner-activation.sh SOURCE_SCRIPTS_DIR RELEASE_DIR SOURCE_COMMIT" >&2; exit 2; }
source_dir="$(cd -- "$1" && pwd -P)"
release_dir="$2"
source_commit="$3"
[[ "$source_commit" =~ ^[a-f0-9]{40}$ ]] || { echo "SOURCE_COMMIT must be a full Git commit SHA." >&2; exit 2; }
[[ "$release_dir" =~ ^/usr/local/libexec/codepilot-r2-[A-Za-z0-9._-]+$ ]] || { echo "RELEASE_DIR must be a versioned CodePilot release directory under /usr/local/libexec." >&2; exit 2; }

files_manifest="$source_dir/projection-owner-activation.files"
[[ -f "$files_manifest" && ! -L "$files_manifest" ]] || { echo "Activation file manifest is missing or unsafe." >&2; exit 1; }
mapfile -t files < "$files_manifest"
[[ "${#files[@]}" -eq 10 ]] || { echo "Activation file manifest is incomplete." >&2; exit 1; }
for file in "${files[@]}"; do
  [[ "$file" =~ ^[a-z][a-z0-9_-]*\.py$ && -f "$source_dir/$file" && ! -L "$source_dir/$file" ]] || {
    echo "Activation source dependency is missing or unsafe." >&2; exit 1;
  }
done

if [[ -e "$release_dir" ]]; then
  [[ -d "$release_dir" && ! -L "$release_dir" ]] || { echo "Release directory is not a regular directory." >&2; exit 1; }
  read -r owner mode < <(stat -c '%u %a' "$release_dir")
  (( owner == 0 && (8#$mode & 0022) == 0 )) || { echo "Release directory is not root-protected." >&2; exit 1; }
else
  [[ -d /usr/local/libexec && ! -L /usr/local/libexec ]] || { echo "Protected libexec parent is missing or unsafe." >&2; exit 1; }
  install -d -o root -g root -m 0755 "$release_dir"
fi

stage="$(mktemp -d /usr/local/libexec/.projection-owner-activation.XXXXXX)"
trap 'rm -rf -- "$stage"' EXIT
install -o root -g root -m 0644 "$files_manifest" "$stage/projection-owner-activation.files"
for file in "${files[@]}"; do
  mode=0644
  [[ "$file" == "projection-owner-activation.py" || "$file" == "owner-production-activation.py" ]] && mode=0755
  install -o root -g root -m "$mode" "$source_dir/$file" "$stage/$file"
done

python3 -B - "$stage" "$source_commit" <<'PY'
import hashlib, importlib.util, json, pathlib, sys

root = pathlib.Path(sys.argv[1])
commit = sys.argv[2]
files = root.joinpath("projection-owner-activation.files").read_text(encoding="utf-8").splitlines()
expected = ["projection-owner-activation.py", "projection-native-host.py", "projection_native_config.py",
            "projection_config_delta.py", "projection_cutover_evidence.py", "publisher-first-activation.py",
            "publisher-activation-preflight.py", "coordinator-deployment-v2.py",
            "owner-production-activation.py", "muse-native-validate.py"]
if files != expected:
    raise SystemExit("PROJECTION_RELEASE_FILE_LIST_INVALID")
release = {"schemaVersion": 1, "sourceCommit": commit,
           "files": [{"file": name, "sha256": hashlib.sha256((root / name).read_bytes()).hexdigest()} for name in files]}
(root / "projection-owner-activation.release.json").write_text(json.dumps(release, separators=(",", ":")) + "\n", encoding="utf-8")
sys.path.insert(0, str(root))
spec = importlib.util.spec_from_file_location("projection_owner_activation_staged", root / "projection-owner-activation.py")
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
module.verify_release_bundle(root, release)
PY

for file in "${files[@]}"; do
  mode=0644
  [[ "$file" == "projection-owner-activation.py" || "$file" == "owner-production-activation.py" ]] && mode=0755
  install -o root -g root -m "$mode" "$stage/$file" "$release_dir/$file"
done
install -o root -g root -m 0644 "$stage/projection-owner-activation.files" "$release_dir/projection-owner-activation.files"
install -o root -g root -m 0644 "$stage/projection-owner-activation.release.json" "$release_dir/projection-owner-activation.release.json.tmp"
mv -f -- "$release_dir/projection-owner-activation.release.json.tmp" "$release_dir/projection-owner-activation.release.json"
echo "Installed owner-local Projection Activation bundle from $source_commit."