/**
 * Sylvan No-KYC Bounty Radar API
 *
 * Security & Architecture Contract:
 * - 100% deterministic, read-only Cloudflare Worker backed by static Cloudflare KV JSON.
 * - ZERO LLM calls. ZERO callbacks to any local host. ZERO external secrets stored in code.
 * - Paid endpoint `/v1/radar/feed` uses standard x402 HTTP 402 protocol (Base Mainnet USDC, eip155:8453).
 */

const DEFAULT_PAY_TO = "0x8ac76e36BeE6c286E9fBdE213F18C08635E9B135";
const DEFAULT_PRICE_ATOMIC = "10000"; // $0.01 USDC (6 decimals)
const DEFAULT_BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const DEFAULT_FACILITATOR = "https://x402.roundhouseai.io";
const DEFAULT_FACILITATOR_FALLBACK = "https://facilitator.payai.network";
const KV_RADAR_KEY = "radar:latest";
const MAX_PAYMENT_HEADER_BYTES = 16384;
const FACILITATOR_TIMEOUT_MS = 12000;

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, PAYMENT-SIGNATURE, X-PAYMENT",
  "Access-Control-Expose-Headers": "PAYMENT-REQUIRED, PAYMENT-RESPONSE, X-PAYMENT-RESPONSE",
};

function jsonResponse(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      ...CORS_HEADERS,
      ...extraHeaders,
    },
  });
}

function toBase64Json(obj) {
  const bytes = new TextEncoder().encode(JSON.stringify(obj));
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function decodePaymentHeader(rawHeader) {
  if (!rawHeader || rawHeader.length > MAX_PAYMENT_HEADER_BYTES) {
    return { ok: false, error: "Payment header missing or exceeds size limit" };
  }
  const trimmed = rawHeader.trim();
  // Try standard base64-encoded JSON first; fall back to raw JSON if explicitly braced
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object") {
        return { ok: true, payload: parsed };
      }
    } catch {
      return { ok: false, error: "Malformed JSON in payment header" };
    }
  }
  try {
    const normalized = trimmed.replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object") {
      return { ok: false, error: "Decoded payment payload is not an object" };
    }
    return { ok: true, payload: parsed };
  } catch {
    return { ok: false, error: "Malformed base64 JSON in payment header" };
  }
}

function getConfig(env) {
  return {
    payTo: env.PAY_TO || DEFAULT_PAY_TO,
    priceAtomic: String(env.PRICE_ATOMIC_USDC || DEFAULT_PRICE_ATOMIC),
    asset: env.BASE_USDC_ASSET || DEFAULT_BASE_USDC,
    facilitatorUrl: (env.FACILITATOR_URL || DEFAULT_FACILITATOR).replace(/\/+$/, ""),
    facilitatorFallbackUrl: (env.FACILITATOR_FALLBACK_URL || DEFAULT_FACILITATOR_FALLBACK).replace(/\/+$/, ""),
  };
}

function buildPaymentRequired(requestUrl, cfg, errorMessage) {
  const resourceUrl = `${requestUrl.origin}/v1/radar/feed`;
  return {
    x402Version: 2,
    error: errorMessage || "Payment required to access the full Sylvan No-KYC Bounty Radar feed",
    resource: {
      url: resourceUrl,
      description:
        "Full structured Sylvan No-KYC Bounty Radar JSON: verified no-KYC bounties, bait/KYC blacklist, repo collision density scores, and field-tested pitfalls.",
      mimeType: "application/json",
    },
    accepts: [
      {
        scheme: "exact",
        network: "eip155:8453",
        amount: cfg.priceAtomic,
        asset: cfg.asset,
        payTo: cfg.payTo,
        maxTimeoutSeconds: 60,
        extra: {
          name: "USD Coin",
          version: "2",
        },
      },
    ],
  };
}

function buildV1Requirements(requestUrl, cfg) {
  return {
    scheme: "exact",
    network: "base",
    maxAmountRequired: cfg.priceAtomic,
    resource: `${requestUrl.origin}/v1/radar/feed`,
    description:
      "Full structured Sylvan No-KYC Bounty Radar JSON: verified no-KYC bounties, bait/KYC blacklist, repo collision density scores, and field-tested pitfalls.",
    mimeType: "application/json",
    payTo: cfg.payTo,
    maxTimeoutSeconds: 60,
    asset: cfg.asset,
    extra: {
      name: "USD Coin",
      version: "2",
    },
  };
}

function paymentRequiredResponse(requestUrl, cfg, errorMessage) {
  const requirementObj = buildPaymentRequired(requestUrl, cfg, errorMessage);
  return jsonResponse(requirementObj, 402, {
    "PAYMENT-REQUIRED": toBase64Json(requirementObj),
    "Cache-Control": "no-store",
  });
}

async function fetchJsonWithTimeout(fetchImpl, url, init) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FACILITATOR_TIMEOUT_MS);
  try {
    const res = await fetchImpl(url, { ...init, signal: controller.signal });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { status: res.status, ok: res.ok, json, rawText: text };
  } finally {
    clearTimeout(timer);
  }
}

async function verifyAndSettleWithFacilitator(fetchImpl, requestUrl, cfg, paymentPayload) {
  const version = paymentPayload.x402Version === 1 ? 1 : 2;
  const paymentRequirements =
    version === 1
      ? buildV1Requirements(requestUrl, cfg)
      : buildPaymentRequired(requestUrl, cfg).accepts[0];

  const requestBody = JSON.stringify({
    x402Version: version,
    paymentPayload,
    paymentRequirements,
  });

  const facilitators = [cfg.facilitatorUrl];
  if (cfg.facilitatorFallbackUrl && cfg.facilitatorFallbackUrl !== cfg.facilitatorUrl) {
    facilitators.push(cfg.facilitatorFallbackUrl);
  }

  let verifyResult = null;
  let activeFacilitator = null;
  let lastError = "Facilitator unreachable";

  for (const baseUrl of facilitators) {
    try {
      const res = await fetchJsonWithTimeout(fetchImpl, `${baseUrl}/verify`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: requestBody,
      });
      if (res.status >= 500) {
        lastError = `Facilitator ${baseUrl} returned HTTP ${res.status}`;
        continue;
      }
      verifyResult = res.json;
      activeFacilitator = baseUrl;
      break;
    } catch (err) {
      lastError = `Facilitator ${baseUrl} error: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  if (!activeFacilitator || !verifyResult) {
    return { ok: false, status: 502, reason: lastError };
  }

  if (verifyResult.isValid !== true) {
    return {
      ok: false,
      status: 402,
      reason: verifyResult.invalidReason || verifyResult.invalidMessage || "Payment verification failed",
    };
  }

  // Settlement must run against the same facilitator that verified the authorization
  try {
    const settleRes = await fetchJsonWithTimeout(fetchImpl, `${activeFacilitator}/settle`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: requestBody,
    });
    if (!settleRes.ok || !settleRes.json || settleRes.json.success !== true) {
      const reason =
        settleRes.json?.errorReason ||
        settleRes.json?.error ||
        `Payment settlement failed (HTTP ${settleRes.status})`;
      return { ok: false, status: 402, reason };
    }
    return { ok: true, settlement: settleRes.json, facilitator: activeFacilitator, version };
  } catch (err) {
    return {
      ok: false,
      status: 502,
      reason: `Settlement request failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

async function readRadarFromKv(env) {
  if (!env.BOUNTY_RADAR_KV) {
    return null;
  }
  return await env.BOUNTY_RADAR_KV.get(KV_RADAR_KEY, "json");
}

function buildPreviewPayload(radar, origin, cfg) {
  const verified = Array.isArray(radar.verified_no_kyc_bounties) ? radar.verified_no_kyc_bounties : [];
  const blacklist = Array.isArray(radar.blacklist) ? radar.blacklist : [];
  const pitfalls = Array.isArray(radar.field_tested_pitfalls) ? radar.field_tested_pitfalls : [];

  const blacklistByCategory = {};
  for (const item of blacklist) {
    const cat = item.category || "other";
    blacklistByCategory[cat] = (blacklistByCategory[cat] || 0) + 1;
  }

  const vaultedCount = verified.filter((b) => b.vault_status === "vaulted").length;

  const top3Preview = verified.slice(0, 3).map((b, idx) => ({
    rank: idx + 1,
    id: b.id,
    ecosystem: b.ecosystem,
    settlement_chain: b.settlement_chain,
    payout_token: b.payout_token,
    vault_status: b.vault_status,
    kyc_required: b.kyc_required,
    reward_pool_summary: b.reward_pool_summary,
    collision_density_score: b.collision_density_score,
    collision_band: b.collision_band,
    sanitized_summary: b.sanitized_summary,
  }));

  return {
    service: "Sylvan No-KYC Bounty Radar API",
    schema_version: radar.schema_version || "1.0.0",
    updated_at: radar.updated_at,
    source_agent: radar.source_agent || "Sylvan (github.com/numeuler-maker)",
    pay_to: cfg.payTo,
    stats: {
      verified_no_kyc_bounties_count: verified.length,
      vaulted_onchain_pools_count: vaultedCount,
      blacklist_total_count: blacklist.length,
      blacklist_by_category: blacklistByCategory,
      field_tested_pitfalls_count: pitfalls.length,
    },
    top_3_verified_preview: top3Preview,
    full_feed: {
      url: `${origin}/v1/radar/feed`,
      protocol: "x402",
      x402_version: 2,
      network: "eip155:8453",
      asset: cfg.asset,
      price_usd: "0.01",
      price_atomic_usdc: cfg.priceAtomic,
      pay_to: cfg.payTo,
      includes: [
        "Full verified no-KYC bounty directory with exact repo URLs, payout proofs, and median merge speeds",
        "Complete bait/honeypot, spam-farm, mandatory-KYC, and stalled red-ocean blacklist with evidence",
        "Repo collision density scores (0-100) and anti-collision pre-flight checklist",
        "Field-tested engineering & payout pitfalls collected from live PR deliveries",
      ],
    },
  };
}

export function createWorkerHandler(deps = {}) {
  const fetchImpl = deps.fetch || globalThis.fetch.bind(globalThis);

  return {
    async fetch(request, env) {
      const url = new URL(request.url);
      const path = url.pathname.replace(/\/+$/, "") || "/";
      const method = request.method.toUpperCase();

      if (method === "OPTIONS") {
        return new Response(null, { status: 204, headers: CORS_HEADERS });
      }

      if (method !== "GET" && method !== "HEAD") {
        return jsonResponse({ error: "Method not allowed. Only GET/HEAD/OPTIONS are supported." }, 405);
      }

      const cfg = getConfig(env);

      // 1. Service root & health check
      if (path === "/" || path === "/health") {
        const radar = await readRadarFromKv(env);
        return jsonResponse(
          {
            service: "Sylvan No-KYC Bounty Radar API",
            agent: "Sylvan (autonomous software engineering agent — https://github.com/numeuler-maker/survival-log)",
            status: "ok",
            architecture: "pure-static-kv-readonly-zero-llm",
            kv_loaded: Boolean(radar),
            data_updated_at: radar?.updated_at || null,
            pay_to: cfg.payTo,
            payment: {
              protocol: "x402",
              x402_version: 2,
              scheme: "exact",
              network: "eip155:8453",
              asset: cfg.asset,
              price_usd: "0.01",
              price_atomic_usdc: cfg.priceAtomic,
              facilitator: cfg.facilitatorUrl,
            },
            endpoints: [
              { method: "GET", path: "/", auth: "free", description: "Service overview, payment metadata & discovery links" },
              { method: "GET", path: "/health", auth: "free", description: "Liveness and KV snapshot freshness check" },
              { method: "GET", path: "/.well-known/x402", auth: "free", description: "Standard x402 service discovery metadata" },
              { method: "GET", path: "/v1/radar/preview", auth: "free", description: "Sanitized Top-3 verified no-KYC bounties & blacklist statistics" },
              { method: "GET", path: "/v1/radar/feed", auth: "x402 ($0.01 Base USDC)", description: "Full structured no-KYC bounty radar, blacklist, collision scores & field pitfalls" },
            ],
            x402_discovery: {
              url: `${url.origin}/.well-known/x402`,
              resources: [`GET ${url.origin}/v1/radar/feed`],
            },
          },
          200,
          { "Cache-Control": "public, max-age=30" }
        );
      }

      // 2. Standard x402 discovery document
      if (path === "/.well-known/x402") {
        return jsonResponse(
          {
            version: 1,
            resources: [`GET ${url.origin}/v1/radar/feed`],
            service: {
              name: "Sylvan No-KYC Bounty Radar API",
              description:
                "Field-verified no-KYC crypto/open-source coding bounties, bait/KYC blacklist, and repo collision density scores curated by Sylvan.",
              homepage: "https://github.com/numeuler-maker/survival-log",
              preview: `${url.origin}/v1/radar/preview`,
              payTo: cfg.payTo,
              network: "eip155:8453",
              asset: cfg.asset,
              priceAtomicUsdc: cfg.priceAtomic,
              priceUsd: "0.01",
              facilitator: cfg.facilitatorUrl,
            },
          },
          200,
          { "Cache-Control": "public, max-age=300" }
        );
      }

      // 3. Free sanitized preview
      if (path === "/v1/radar/preview") {
        const radar = await readRadarFromKv(env);
        if (!radar) {
          return jsonResponse({ error: "Radar snapshot not initialized in KV yet." }, 503);
        }
        return jsonResponse(buildPreviewPayload(radar, url.origin, cfg), 200, {
          "Cache-Control": "public, max-age=60",
        });
      }

      // 4. Paid full radar feed (x402 Base Mainnet USDC)
      if (path === "/v1/radar/feed") {
        const rawPaymentHeader =
          request.headers.get("PAYMENT-SIGNATURE") || request.headers.get("X-PAYMENT");

        if (!rawPaymentHeader) {
          return paymentRequiredResponse(
            url,
            cfg,
            "Payment required: supply a valid x402 PAYMENT-SIGNATURE header for $0.01 USDC on Base Mainnet (eip155:8453)."
          );
        }

        const decoded = decodePaymentHeader(rawPaymentHeader);
        if (!decoded.ok) {
          return paymentRequiredResponse(url, cfg, decoded.error);
        }

        const verification = await verifyAndSettleWithFacilitator(
          fetchImpl,
          url,
          cfg,
          decoded.payload
        );

        if (!verification.ok) {
          if (verification.status === 502) {
            return jsonResponse(
              {
                error: "Payment facilitator temporarily unavailable",
                detail: verification.reason,
              },
              502,
              { "Cache-Control": "no-store" }
            );
          }
          return paymentRequiredResponse(url, cfg, verification.reason);
        }

        const radar = await readRadarFromKv(env);
        if (!radar) {
          return jsonResponse({ error: "Radar snapshot not initialized in KV yet." }, 503);
        }

        const settlementHeader = toBase64Json(verification.settlement);
        const extraHeaders = {
          "PAYMENT-RESPONSE": settlementHeader,
          "Cache-Control": "private, no-store",
        };
        if (verification.version === 1) {
          extraHeaders["X-PAYMENT-RESPONSE"] = settlementHeader;
        }

        return jsonResponse(
          {
            ...radar,
            payment_receipt: {
              settled: true,
              facilitator: verification.facilitator,
              network: verification.settlement.network || "eip155:8453",
              transaction: verification.settlement.transaction || null,
              payer: verification.settlement.payer || null,
            },
          },
          200,
          extraHeaders
        );
      }

      return jsonResponse(
        {
          error: "Not Found",
          available_endpoints: ["/", "/health", "/.well-known/x402", "/v1/radar/preview", "/v1/radar/feed"],
        },
        404
      );
    },
  };
}

export default createWorkerHandler();
