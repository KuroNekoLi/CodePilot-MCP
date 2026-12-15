# Phase 7A - Real dual-track local canary
Date: 2026-12-15 Asia/Taipei. Candidate branch feat/unified-content-core-v1.

## Real inputs
- Original: A ship goes to Antarctica, existing Phase 4.1 Gemini audio, 20.48 s, 9 cues, five learning items. Media SHA-256 22a748c16274295f2cb64673f155f5842ce5815e507800cdb6154b05bdde9956.
- Authentic: VOA News Words: Replica, 2024-12-25, https://learningenglish.voanews.com/a/7905757.html. Official Akamai URL redirected over HTTPS to voa-video.voanews.eu with unchanged path; only the specific host was added to the private local source configuration. 60.032 s, 736099 bytes, normalized AAC, 11 cues, five learning items. Media SHA-256 5a6aaabd9c85d44232d6ecb9d07f2c93586ba61c1a7e1e87409f869e4b13a029. This historical sample is not a Today-only production feed. VOA terms https://learningenglish.voanews.com/p/5374.html; third-party rights not independently cleared. No public redistribution authorized.
- ASR, translations and Kit outputs use actual media. Agent semantic review is not independent human listening or certified CEFR.

## Trusted local native gate
- Used installed Dart 3.14.2 (the default SDK was incompatible).
- Local bundle from clean ELP revision 83b9e1b9882c83052aa85aa751f4486b7159fb73, manifest SHA-256 fe5834cd32f8d5ff6303a032b45cbad46df9aeacfa8717e0286caa5505e4ce7c. Existing dependency cache. Local test manifest is not a production approved bundle; latest ELP main was not available in this local Git store.
- Actual isolated Coordinator HTTP Native API generated native receipts and advanced both jobs to PUBLICATION. Original: 12 artifacts, 9 receipts, native receipt f06a80d6-fb25-4f6f-888f-da8a9470ea6e. Authentic: 10 artifacts, 8 receipts, native receipt e4567559-9da6-4c32-83ab-ea3f6ed22b54.
- Original canary resumed from a SQLite backup and existing artifacts using normal lease recovery. Authentic went through source admission, review, actual acquisition, transcript, alignment, subtitle, learning and native stages. Both publication claims correctly denied.
- No paid TTS call, no production Firebase write. Local-only receipts retained under the Windows CodePilot content-worker-tools/canary/phase7-native-6dzmcnzh directory.

## Publisher readback
Optional AUTHENTIC_CANARY_FIXTURES and ORIGINAL_CANARY_FIXTURES in bbc-firebase-sync.test.ts use the actual real sample files, in place of the default synthetic fixtures. The endpoint is always a localhost HTTP test double, with existing object bytes and simulated Firestore commits/readback; this does not attest to production Storage upload, external Publisher dispatch or app sync. 17/17 tests pass with real inputs; standard regression 144/144, coordinator build dependency tests 3/3, coordinator and publisher tsc pass.

## Remaining production gate
Phase 7A local dual-track PASS; Phase 7B production private canary HOLD. Implement explicit owner-bound admission, rights/fact review binding and source-neutral external Publisher package/dispatch/receipt/final verification, validate against the current approved ELP native bundle, and integrate the private projection contract. Keep legacy YouTube behavior and the scheduled remote Publisher HOLD unchanged. No broad enablement or public publish. No commit/push/production deployment in this phase.
