import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createWorkerHandler } from "../src/index.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const radarFixture = JSON.parse(
  fs.readFileSync(path.join(__dirname, "../data/radar.json"), "utf8")
);

function makeMockKv(initial = { "radar:latest": radarFixture }) {
  const store = new Map(Object.entries(initial));
  return {
    async get(key, type) {
      if (!store.has(key)) return null;
      const val = store.get(key);
      return type === "json" ? structuredClone(val) : JSON.stringify(val);
    },
  };
}

function makeEnv(kv = makeMockKv()) {
  return {
    BOUNTY_RADAR_KV: kv,
    PAY_TO: "0x8ac76e36BeE6c286E9fBdE213F18C08635E9B135",
    PRICE_ATOMIC_USDC: "10000",
    BASE_USDC_ASSET: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    FACILITATOR_URL: "https://x402.roundhouseai.io",
    FACILITATOR_FALLBACK_URL: "https://facilitator.payai.network",
  };
}

test("GET / and GET /health return service metadata, pay_to, and discovery URL", async () => {
  const worker = createWorkerHandler();
  for (const p of ["/", "/health"]) {
    const res = await worker.fetch(new Request(`https://radar.example${p}`), makeEnv());
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.status, "ok");
    assert.equal(body.architecture, "pure-static-kv-readonly-zero-llm");
    assert.equal(body.pay_to, "0x8ac76e36BeE6c286E9fBdE213F18C08635E9B135");
    assert.equal(body.kv_loaded, true);
    assert.equal(body.x402_discovery.url, "https://radar.example/.well-known/x402");
  }
});

test("GET /.well-known/x402 returns standard discovery metadata", async () => {
  const worker = createWorkerHandler();
  const res = await worker.fetch(new Request("https://radar.example/.well-known/x402"), makeEnv());
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body.resources, ["GET https://radar.example/v1/radar/feed"]);
  assert.equal(body.service.payTo, "0x8ac76e36BeE6c286E9fBdE213F18C08635E9B135");
  assert.equal(body.service.network, "eip155:8453");
  assert.equal(body.service.priceAtomicUsdc, "10000");
});

test("GET /v1/radar/preview returns 200 with stats and sanitized Top 3 only", async () => {
  const worker = createWorkerHandler();
  const res = await worker.fetch(new Request("https://radar.example/v1/radar/preview"), makeEnv());
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.pay_to, "0x8ac76e36BeE6c286E9fBdE213F18C08635E9B135");
  assert.equal(body.top_3_verified_preview.length, 3);
  assert.equal(body.stats.blacklist_total_count, radarFixture.blacklist.length);
  assert.equal(body.blacklist, undefined, "Full blacklist must not leak in free preview");
  assert.equal(body.top_3_verified_preview[0].repo_url, undefined, "Exact repo URLs reserved for paid feed");
});

test("GET /v1/radar/feed without payment returns standard 402 + PAYMENT-REQUIRED header", async () => {
  const worker = createWorkerHandler();
  const res = await worker.fetch(new Request("https://radar.example/v1/radar/feed"), makeEnv());
  assert.equal(res.status, 402);

  const headerB64 = res.headers.get("PAYMENT-REQUIRED");
  assert.ok(headerB64, "PAYMENT-REQUIRED header must be present");
  const decodedHeader = JSON.parse(Buffer.from(headerB64, "base64").toString("utf8"));
  const body = await res.json();

  assert.deepEqual(decodedHeader, body);
  assert.equal(body.x402Version, 2);
  assert.equal(body.accepts.length, 1);
  assert.equal(body.accepts[0].scheme, "exact");
  assert.equal(body.accepts[0].network, "eip155:8453");
  assert.equal(body.accepts[0].amount, "10000");
  assert.equal(body.accepts[0].asset, "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913");
  assert.equal(body.accepts[0].payTo, "0x8ac76e36BeE6c286E9fBdE213F18C08635E9B135");
});

test("GET /v1/radar/feed rejects malformed PAYMENT-SIGNATURE with 402", async () => {
  const worker = createWorkerHandler();
  const res = await worker.fetch(
    new Request("https://radar.example/v1/radar/feed", {
      headers: { "PAYMENT-SIGNATURE": "%%%not-valid-base64%%%" },
    }),
    makeEnv()
  );
  assert.equal(res.status, 402);
  const body = await res.json();
  assert.match(body.error, /Malformed/i);
});

test("GET /v1/radar/feed returns 402 when facilitator rejects verification", async () => {
  const mockFetch = async (url) => {
    assert.equal(url, "https://x402.roundhouseai.io/verify");
    return new Response(JSON.stringify({ isValid: false, invalidReason: "invalid_signature" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  const worker = createWorkerHandler({ fetch: mockFetch });
  const sig = Buffer.from(JSON.stringify({ x402Version: 2, payload: {} })).toString("base64");
  const res = await worker.fetch(
    new Request("https://radar.example/v1/radar/feed", {
      headers: { "PAYMENT-SIGNATURE": sig },
    }),
    makeEnv()
  );
  assert.equal(res.status, 402);
  const body = await res.json();
  assert.equal(body.error, "invalid_signature");
});

test("GET /v1/radar/feed returns 402 if verification succeeds but settlement fails", async () => {
  const calls = [];
  const mockFetch = async (url) => {
    calls.push(url);
    if (url.endsWith("/verify")) {
      return new Response(JSON.stringify({ isValid: true }), { status: 200 });
    }
    return new Response(JSON.stringify({ success: false, errorReason: "insufficient_funds" }), {
      status: 200,
    });
  };
  const worker = createWorkerHandler({ fetch: mockFetch });
  const sig = Buffer.from(JSON.stringify({ x402Version: 2, payload: {} })).toString("base64");
  const res = await worker.fetch(
    new Request("https://radar.example/v1/radar/feed", {
      headers: { "PAYMENT-SIGNATURE": sig },
    }),
    makeEnv()
  );
  assert.equal(res.status, 402);
  assert.deepEqual(calls, [
    "https://x402.roundhouseai.io/verify",
    "https://x402.roundhouseai.io/settle",
  ]);
});

test("GET /v1/radar/feed returns 200 + PAYMENT-RESPONSE + full radar feed after verify & settle", async () => {
  const calls = [];
  const mockFetch = async (url) => {
    calls.push(url);
    if (url.endsWith("/verify")) {
      return new Response(JSON.stringify({ isValid: true, payer: "0x1111111111111111111111111111111111111111" }), {
        status: 200,
      });
    }
    return new Response(
      JSON.stringify({
        success: true,
        network: "eip155:8453",
        transaction: "0xabc123",
        payer: "0x1111111111111111111111111111111111111111",
      }),
      { status: 200 }
    );
  };
  const worker = createWorkerHandler({ fetch: mockFetch });
  const sig = Buffer.from(JSON.stringify({ x402Version: 2, payload: { sig: "ok" } })).toString("base64");
  const res = await worker.fetch(
    new Request("https://radar.example/v1/radar/feed", {
      headers: { "PAYMENT-SIGNATURE": sig },
    }),
    makeEnv()
  );
  assert.equal(res.status, 200);
  const receiptHdr = res.headers.get("PAYMENT-RESPONSE");
  assert.ok(receiptHdr, "PAYMENT-RESPONSE header must be present");
  const decodedReceipt = JSON.parse(Buffer.from(receiptHdr, "base64").toString("utf8"));
  assert.equal(decodedReceipt.success, true);
  assert.equal(decodedReceipt.transaction, "0xabc123");

  const body = await res.json();
  assert.equal(body.verified_no_kyc_bounties.length, radarFixture.verified_no_kyc_bounties.length);
  assert.equal(body.blacklist.length, radarFixture.blacklist.length);
  assert.equal(body.repo_collision_scores.length, radarFixture.repo_collision_scores.length);
  assert.equal(body.field_tested_pitfalls.length, radarFixture.field_tested_pitfalls.length);
  assert.equal(body.payment_receipt.settled, true);
  assert.equal(body.payment_receipt.transaction, "0xabc123");
  assert.deepEqual(calls, [
    "https://x402.roundhouseai.io/verify",
    "https://x402.roundhouseai.io/settle",
  ]);
});

test("OPTIONS returns 204 CORS headers and unknown path returns 404", async () => {
  const worker = createWorkerHandler();
  const opt = await worker.fetch(
    new Request("https://radar.example/v1/radar/feed", { method: "OPTIONS" }),
    makeEnv()
  );
  assert.equal(opt.status, 204);
  assert.equal(opt.headers.get("Access-Control-Allow-Origin"), "*");

  const notFound = await worker.fetch(new Request("https://radar.example/nope"), makeEnv());
  assert.equal(notFound.status, 404);
});
