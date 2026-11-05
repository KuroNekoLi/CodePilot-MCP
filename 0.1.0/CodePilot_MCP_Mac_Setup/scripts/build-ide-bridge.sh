#!/usr/bin/env bash
set -euo pipefail
repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
idea_app="${CODEPILOT_IDEA_APP:-$HOME/Applications/IntelliJ IDEA.app}"
if [[ ! -d "$idea_app/Contents/lib" ]]; then echo "IntelliJ IDEA not found: $idea_app" >&2; exit 1; fi
build_dir="$repo_root/ide-bridge/build"
mkdir -p "$build_dir/classes" "$build_dir/distribution/CodePilot Console Bridge/lib"
javac --release 21 -cp "$idea_app/Contents/lib/*" -d "$build_dir/classes" "$repo_root/ide-bridge/src/main/java/com/codepilot/ide/ConsoleBridge.java"
cp -R "$repo_root/ide-bridge/src/main/resources/." "$build_dir/classes/"
jar --create --file "$build_dir/distribution/CodePilot Console Bridge/lib/codepilot-console-bridge.jar" -C "$build_dir/classes" .
(cd "$build_dir/distribution" && zip -qr "$build_dir/codepilot-console-bridge.zip" 'CodePilot Console Bridge')
echo "$build_dir/codepilot-console-bridge.zip"
