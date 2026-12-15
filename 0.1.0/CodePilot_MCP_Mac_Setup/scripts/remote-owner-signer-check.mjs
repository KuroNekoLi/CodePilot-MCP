// Keyless native / TypeScript interoperability test. Never enrolls or signs.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { ownerApprovalBytes } from "../dist/memory/shared/delegated-owner.js";
if(process.platform!=="darwin")throw Error("NATIVE_OWNER_CHECK_REQUIRES_MACOS");
const out=mkdtempSync(join(tmpdir(),"remote-owner-check-"));
try{
 const binary=join(out,"signer");
 execFileSync("/usr/bin/xcrun",["swiftc","-parse-as-library",fileURLToPath(new URL("../native/remote-owner-signer.swift",import.meta.url)),"-o",binary],{stdio:"inherit",timeout:120000});
 const challenge={schema:1,operation:"shared-memory.initialize.v1",audience:"fixture-vps",image_digest:"sha256:"+"a".repeat(64),
 account_id:"42",tenant_id:"tenant",nonce:"c".repeat(64),issued_at:100000,expires_at:400000,plan_sha256:"d".repeat(64),port:18443,
 grants:[{repository:"owner/repo",repository_id:"123",device_id:"mac",access:"write",reviewer:true,enrollment_id:"mac-g1",generation:1,
 expires_at:900000,certificate_sha256:"b".repeat(64)}]};
 const expected=createHash("sha256").update(ownerApprovalBytes(challenge)).digest("hex");
 const actual=execFileSync(binary,["--check-fixture"],{encoding:"utf8",timeout:10000}).trim();
 assert.equal(actual,expected);
 console.log("Native Owner canonical challenge parity: PASS (no key operation)");
}finally{rmSync(out,{recursive:true,force:true});}
