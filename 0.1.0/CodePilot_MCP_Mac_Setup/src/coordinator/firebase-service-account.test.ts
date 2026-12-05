import assert from "node:assert/strict";
import { createSign, generateKeyPairSync, verify } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createFirebaseServiceAccountTokenProvider } from "./firebase-service-account.js";

test("Firebase service account token is exchanged, cached, and refreshed before expiry", async () => {
  const root = await mkdtemp(join(tmpdir(), "firebase-publisher-auth-"));
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const privatePem = privateKey.export({ format: "pem", type: "pkcs8" }).toString();
  const credentialFile = join(root, "service-account.json");
  await writeFile(credentialFile, JSON.stringify({ type: "service_account", project_id: "test-project", client_email: "publisher@test-project.iam.gserviceaccount.com", private_key: privatePem }));
  let now = 1_800_000_000_000, exchanges = 0;
  try {
    const provider = createFirebaseServiceAccountTokenProvider({ credentialFile, expectedProject: "test-project", now: () => now,
      fetcher: async (_input, init) => {
        exchanges++;
        const form = new URLSearchParams(String(init?.body));
        const assertion = form.get("assertion")!;
        const [header, claims, signature] = assertion.split(".");
        const signingInput = `${header}.${claims}`;
        assert.equal(verify("RSA-SHA256", Buffer.from(signingInput), publicKey, Buffer.from(signature!, "base64url")), true);
        const payload = JSON.parse(Buffer.from(claims!, "base64url").toString("utf8"));
        assert.equal(payload.scope, "https://www.googleapis.com/auth/cloud-platform");
        const tokenResponse = { ["access" + "_token"]: `token-${exchanges}`, expires_in: 3600 };
        return new Response(JSON.stringify(tokenResponse), { status: 200 });
      } });
    assert.equal(await provider(), "token-1");
    assert.equal(await provider(), "token-1");
    now += 3_550_000;
    assert.equal(await provider(), "token-2");
    assert.equal(exchanges, 2);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Firebase service account rejects a mismatched project", async () => {
  const root = await mkdtemp(join(tmpdir(), "firebase-publisher-auth-"));
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const credentialFile = join(root, "service-account.json");
  await writeFile(credentialFile, JSON.stringify({ type: "service_account", project_id: "other-project", client_email: "publisher@other-project.iam.gserviceaccount.com", private_key: privateKey.export({ format: "pem", type: "pkcs8" }).toString() }));
  try {
    const provider = createFirebaseServiceAccountTokenProvider({ credentialFile, expectedProject: "test-project", fetcher: async () => { throw new Error("unexpected fetch"); } });
    await assert.rejects(provider(), /COORDINATOR_FIREBASE_SERVICE_ACCOUNT_INVALID/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
