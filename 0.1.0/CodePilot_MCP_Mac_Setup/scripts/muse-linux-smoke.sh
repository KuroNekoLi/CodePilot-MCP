#!/usr/bin/env bash
set -euo pipefail
# Local/CI only; no secrets, remote push or deployment.
cd "$(dirname "$0")/.."
docker build -f Dockerfile.coordinator -t codepilot/coordinator:muse-staging .
docker build -f Dockerfile.muse-coordinator -t codepilot/muse-coordinator:staging .
docker build -f Dockerfile.muse-gateway -t codepilot/muse-worker-gateway:staging .
docker run --rm --entrypoint /usr/bin/python3 codepilot/muse-coordinator:staging \
  /opt/muse-native-validate.py --bundle /opt/muse-native \
  --expected-manifest-sha256 5e4557ca123ad71c3c90d052ce0d14ee73c44360352f261f62a8e88c404ee80b \
  --srt /opt/muse-native/fixtures/synthetic.srt \
  --learning /opt/muse-native/fixtures/chatgpt_kit.synthetic.learning.json \
  --dart /usr/lib/dart/bin/dart
if docker run --rm --entrypoint /usr/bin/python3 codepilot/muse-coordinator:staging \
  /opt/muse-native-validate.py --bundle /opt/muse-native \
  --expected-manifest-sha256 5e4557ca123ad71c3c90d052ce0d14ee73c44360352f261f62a8e88c404ee80b \
  --srt /opt/muse-native/fixtures/chatgpt_kit.synthetic.learning.json \
  --learning /opt/muse-native/fixtures/chatgpt_kit.synthetic.learning.json \
  --dart /usr/lib/dart/bin/dart; then
  echo "Invalid SRT accepted"; exit 1
fi
docker run --rm --entrypoint /usr/local/bin/node codepilot/muse-worker-gateway:staging --version
docker run --rm --entrypoint /opt/yt-dlp/bin/yt-dlp codepilot/muse-worker-gateway:staging --version
docker run --rm --entrypoint /usr/local/bin/whisper-cli codepilot/muse-worker-gateway:staging --version
echo MUSE_LINUX_SMOKE_PASS
