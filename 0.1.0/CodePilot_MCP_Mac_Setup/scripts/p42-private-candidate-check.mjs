/** Exercise the private adapter with the five artifacts from the native P4.1 fixture. */
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { openOfflineCandidatePublisher, privateCandidateTarget as target } from "../dist/publisher/firebase-private-candidate.js";
import { CATALOG_PROTOCOL_3_DIGEST } from "../dist/publisher/catalog-contract.js";

async function serve(handle) {
  const server = createServer((req, res) => handle(req, res).catch(() => {
    res.writeHead(500).end();
  }));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {port:server.address().port, close:() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  })};
}
async function body(req) {
  const chunks = [];
  let n = 0;
  for await (const buf of req) {
    n += buf.length;
    assert.ok(n < 9 * 1024 * 1024);
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}
const hash = bytes => createHash("sha256").update(bytes).digest("hex");

export function privateCandidateCheck(port) {
  assert.ok(Number.isInteger(port) && port >= 1024 && port <= 65535);
  return async ({privateResult, vault, sourceEpoch, jobId, videoId, quality, publisherContract}) => {
    const pins = {jobId, sourceEpoch, receiptKey:privateResult.key, binding:{
      publicationId:randomUUID(), generation:1, manifestHash:privateResult.receipt.manifestSha,
      target, videoId, mediaHash:quality.evidence.hashes.media, subtitleHash:quality.evidence.hashes.subtitle,
      learningHash:quality.evidence.hashes.learning_content, qualityReceiptId:quality.evidence.native,
      qualityDigest:quality.qualityDigest, publisherContract, catalogProtocol:3, catalogHash:CATALOG_PROTOCOL_3_DIGEST,
    }};
    const meter = {docGet:0, commit:0, put:0, metadataGet:0, pinnedGet:0};
    const objects = new Map();
    let fault = null;
    const storage = await serve(async (req,res) => {
      if (req.headers.authorization !== "Bearer owner") return res.writeHead(403).end();
      const url = new URL(req.url, "http://127.0.0.1");
      if (req.method === "POST") {
        meter.put++;
        assert.equal(url.pathname, "/upload/storage/v1/b/" + target.bucket + "/o");
        assert.equal(url.searchParams.get("ifGenerationMatch"), "0");
        const key = url.searchParams.get("name");
        const bytes = await body(req);
        if (objects.has(key)) return res.writeHead(412).end();
        const boundary = req.headers["content-type"].split("boundary=")[1];
        const headerEnd = bytes.indexOf("\r\n\r\n");
        const middle = bytes.indexOf("\r\n--" + boundary,headerEnd + 4);
        const dataStart = bytes.indexOf("\r\n\r\n",middle + 4);
        const tail = Buffer.from("\r\n--" + boundary + "--");
        assert.ok(headerEnd > 0 && middle > headerEnd && dataStart > middle);
        assert.ok(bytes.subarray(-tail.length).equals(tail));
        const fields = JSON.parse(bytes.subarray(headerEnd + 4,middle).toString());
        const data = bytes.subarray(dataStart + 4, -tail.length);
        assert.equal(fields.name, key);
        assert.equal(key, "private-candidates/sha256/" + hash(data));
        assert.equal(fields.metadata.sha256, hash(data));
        const meta = {...fields, bucket:target.bucket, size:String(data.length),
          generation:String(9007199254740993n + BigInt(objects.size))};
        objects.set(key,{meta,data});
        return res.end(JSON.stringify(meta));
      }
      assert.equal(req.method, "GET");
      const prefix = "/storage/v1/b/" + target.bucket + "/o/";
      assert.ok(url.pathname.startsWith(prefix));
      const item = objects.get(decodeURIComponent(url.pathname.slice(prefix.length)));
      if (!item) return res.writeHead(404).end();
      if (url.searchParams.has("alt")) {
        meter.pinnedGet++;
        assert.equal(url.searchParams.get("generation"), item.meta.generation);
        assert.equal(url.searchParams.get("ifGenerationMatch"), item.meta.generation);
        return res.end(item.data);
      }
      meter.metadataGet++;
      res.end(JSON.stringify(item.meta));
    });
    let proxy;
    try {
      proxy = await serve(async (req,res) => {
        const prefix = "/v1/projects/" + target.project + "/databases/(default)/documents";
        assert.ok(req.url.startsWith(prefix));
        const commit = req.method === "POST" && req.url === prefix + ":commit";
        if (commit) meter.commit++;
        else {
          assert.equal(req.method,"GET");
          assert.ok(req.url.startsWith(prefix + "/p42PrivateCandidates/"));
          meter.docGet++;
          if (fault === "unavailable") return res.writeHead(503).end();
        }
        const data = commit ? await body(req) : undefined;
        if (commit && fault === "before") return res.writeHead(503).end();
        const upstream = await fetch("http://127.0.0.1:" + port + req.url,{
          method:req.method, headers:{authorization:"Bearer owner", "content-type":"application/json"},
          body:data, redirect:"error", signal:AbortSignal.timeout(8000),
        });
        const result = await upstream.text();
        if (commit && fault === "after") {
          assert.equal(upstream.status,200,result);
          return res.writeHead(503).end();
        }
        res.writeHead(upstream.status).end(result);
      });
      const adapter = openOfflineCandidatePublisher(proxy.port,storage.port);
      const read = key => vault.read(key);
      const other = () => ({...pins,binding:{...pins.binding,publicationId:randomUUID()}});
      const normal = await adapter.prepare(pins,read);
      assert.equal(normal.status,"PRIVATE");
      assert.deepEqual(meter,{docGet:1, commit:1, put:5, metadataGet:5, pinnedGet:5});
      const normalCost = {...meter};
      const replay = await adapter.prepare(pins,() => assert.fail("unexpected vault read"));
      assert.deepEqual(replay,normal);
      assert.deepEqual(meter,{...normalCost,docGet:2});
      const firstConflict = {...pins,binding:{...pins.binding,generation:2}};
      await assert.rejects(adapter.prepare(firstConflict,read), /CANDIDATE_CONFLICT/);
      const bad = other();
      bad.binding.qualityDigest = "0".repeat(64);
      await assert.rejects(adapter.prepare(bad,read),/QUALITY_BINDING/);
      await assert.rejects(adapter.prepare(other(),key => key === pins.binding.mediaHash ? Buffer.from("changed") : read(key)),/ARTIFACT_HASH/);
      assert.equal(meter.put,5);
      assert.equal(meter.commit,1);
      fault = "before";
      const absent = other();
      assert.equal((await adapter.prepare(absent,read)).status,"UNKNOWN");
      const previous = {...meter};
      assert.equal((await adapter.reconcile(absent)).status,"UNKNOWN");
      assert.deepEqual(meter,{...previous,docGet:previous.docGet + 1});
      fault = "after";
      const lost = other();
      assert.equal((await adapter.prepare(lost,read)).status,"PRIVATE");
      const beforeRecovery = {...meter};
      assert.equal((await adapter.reconcile(lost)).status,"PRIVATE");
      assert.deepEqual(meter,{...beforeRecovery,docGet:beforeRecovery.docGet + 1});
      fault = "unavailable";
      const offline = {...meter};
      assert.equal((await adapter.reconcile(lost)).status,"UNKNOWN");
      assert.deepEqual(meter,{...offline,docGet:offline.docGet + 1});
      assert.equal(objects.size,5);
      const object = "private-candidates/sha256/" + pins.binding.mediaHash;
      const direct = await fetch("http://127.0.0.1:" + storage.port + "/storage/v1/b/" + target.bucket + "/o/" +
        encodeURIComponent(object) + "?alt=media");
      assert.equal(direct.status,403);
      return {scope:"private preparation only", normalCost, replayCost:{docGet:1}, total:{...meter},
        cases:["native receipt","normal","stable replay","binding conflict","invalid quality","hash mismatch",
          "before commit UNKNOWN","ACK lost after commit","read-only reconciliation","read outage UNKNOWN",
          "anonymous known-object denied"], privateObjectCount:objects.size};
    } finally {
      if (proxy) await proxy.close();
      await storage.close();
    }
  };
}
