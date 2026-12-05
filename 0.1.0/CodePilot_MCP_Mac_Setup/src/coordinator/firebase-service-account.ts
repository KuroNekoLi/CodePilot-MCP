import { createSign } from "node:crypto";
import { readFile } from "node:fs/promises";

const TOKEN_URI = "https://oauth2.googleapis.com/token";
const SCOPE = "https://www.googleapis.com/auth/cloud-platform";

type ServiceAccount = { type: string; project_id: string; client_email: string; private_key: string; token_uri?: string };
type CachedToken = { value: string; expiresAt: number };

export function createFirebaseServiceAccountTokenProvider(options: {
  credentialFile: string;
  expectedProject: string;
  fetcher?: typeof fetch;
  now?: () => number;
}): () => Promise<string> {
  const fetcher = options.fetcher ?? fetch;
  const now = options.now ?? Date.now;
  let cached: CachedToken | undefined;
  let refresh: Promise<string> | undefined;

  return async () => {
    if (cached && cached.expiresAt - now() > 60_000) return cached.value;
    if (refresh) return refresh;
    refresh = (async () => {
      let account: ServiceAccount;
      try {
        account = JSON.parse(await readFile(options.credentialFile, "utf8")) as ServiceAccount;
      } catch {
        throw new Error("COORDINATOR_FIREBASE_SERVICE_ACCOUNT_INVALID");
      }
      if (account.type !== "service_account" || account.project_id !== options.expectedProject ||
          !account.client_email || !account.private_key || (account.token_uri && account.token_uri !== TOKEN_URI)) {
        throw new Error("COORDINATOR_FIREBASE_SERVICE_ACCOUNT_INVALID");
      }

      const issuedAt = Math.floor(now() / 1000);
      const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
      const signingInput = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({
        iss: account.client_email, scope: SCOPE, aud: TOKEN_URI, iat: issuedAt, exp: issuedAt + 3600,
      })}`;
      const signer = createSign("RSA-SHA256");
      signer.update(signingInput);
      const assertion = `${signingInput}.${signer.sign(account.private_key, "base64url")}`;
      const response = await fetcher(TOKEN_URI, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }),
      });
      if (!response.ok) throw new Error("COORDINATOR_FIREBASE_OAUTH_EXCHANGE_FAILED");
      const body = await response.json() as { access_token?: string; expires_in?: number };
      if (!body.access_token || !Number.isFinite(body.expires_in) || Number(body.expires_in) < 120) {
        throw new Error("COORDINATOR_FIREBASE_OAUTH_RESPONSE_INVALID");
      }
      cached = { value: body.access_token, expiresAt: now() + Number(body.expires_in) * 1000 };
      return cached.value;
    })();
    try {
      return await refresh;
    } finally {
      refresh = undefined;
    }
  };
}
