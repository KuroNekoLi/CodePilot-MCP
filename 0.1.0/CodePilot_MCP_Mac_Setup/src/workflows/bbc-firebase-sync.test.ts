import assert from "node:assert/strict";
import { mkdtemp, readFile, stat, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { after, before, test } from "node:test";
import { configureBbcFirebaseOwner, syncBbcJobToFirebase } from "./bbc-firebase-sync.js";

const scratch = await mkdtemp(join(tmpdir(), "bbc-firebase-sync-"));
const previousData = process.env.CODEPILOT_DATA_DIR;
before(() => { process.env.CODEPILOT_DATA_DIR = scratch; });
after(async () => {
  if (previousData === undefined) delete process.env.CODEPILOT_DATA_DIR;
  else process.env.CODEPILOT_DATA_DIR = previousData;
  await rm(scratch, { recursive: true, force: true });
});

test("Owner configuration stores one explicit UID privately and no credentials", async () => {
  const result = configureBbcFirebaseOwner({ owner_uid: "configured-owner-uid" });
  assert.deepEqual(result, {
    configured: true,
    project: "english-learning-player-auth",
    bucket: "english-learning-player-auth.firebasestorage.app",
    owner_uid: "configured-owner-uid",
  });
  const path = join(scratch, "firebase-owner.json");
  const contents = await readFile(path, "utf8");
  assert.deepEqual(JSON.parse(contents), { owner_uid: "configured-owner-uid" });
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.throws(() => configureBbcFirebaseOwner({ owner_uid: "../another-owner" }), /CONFIG_INVALID/);
});

test("Firebase sync rejects a job without substantive review before requesting Admin credentials", async () => {
  await assert.rejects(syncBbcJobToFirebase({
    video_id: "ReviewRequired123",
    title: "BBC review required",
    category: null,
    media_path: null,
    subtitle_path: null,
    learning_content_path: null,
    media_hash: null,
    subtitle_hash: null,
    learning_content_hash: null,
    quality_review_status: "REVIEW_REQUIRED",
    checkpoint_json: "{}",
  }), /BBC_FIREBASE_QUALITY_REVIEW_REQUIRED/);
});
