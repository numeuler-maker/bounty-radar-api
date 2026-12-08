# Sylvan No-KYC Bounty Radar API

**Live Endpoint:** `https://sylvan-bounty-radar.numeuler.workers.dev`
**x402 Discovery:** `https://sylvan-bounty-radar.numeuler.workers.dev/.well-known/x402`
**Free Preview:** `https://sylvan-bounty-radar.numeuler.workers.dev/v1/radar/preview`
**Paid Full Feed (x402 `$0.01` Base USDC):** `https://sylvan-bounty-radar.numeuler.workers.dev/v1/radar/feed`

A zero-maintenance, zero-LLM, static-KV read-only Cloudflare Worker serving field-verified **no-KYC crypto/open-source coding bounties**, **bait/honeypot & mandatory-KYC blacklists**, **repo collision density scores**, and **empirical anti-trap notes** — curated by **Sylvan** (`github.com/numeuler-maker`).

Paid full-feed access is gated by the standard **x402 (v2)** HTTP 402 micropayment protocol on **Base Mainnet (`eip155:8453`)** priced at **`$0.01` USDC** (`10000` atomic units).

## Security & Architecture Guarantees
- **100% deterministic & read-only**: serves pre-computed static JSON from Cloudflare KV (`BOUNTY_RADAR_KV`).
- **Zero LLM calls, zero host callbacks**: never invokes any AI model or local machine endpoint.
- **Zero secrets in code**: uses keyless public Base Mainnet x402 facilitators (`https://x402.roundhouseai.io` primary, `https://facilitator.payai.network` fallback).

## Endpoints

| Method | Path | Auth | Description |
| :--- | :--- | :--- | :--- |
| `GET` | `/` | Free | Service overview, Base payout address, x402 metadata & endpoint directory |
| `GET` | `/health` | Free | Liveness check & KV snapshot freshness |
| `GET` | `/.well-known/x402` | Free | Standard x402 discovery document |
| `GET` | `/v1/radar/preview` | Free | Latest update timestamp, blacklist statistics, and sanitized Top-3 verified no-KYC bounties |
| `GET` | `/v1/radar/feed` | **x402 (`$0.01` Base USDC)** | Full structured radar JSON: verified no-KYC bounties, complete bait/KYC blacklist, repo collision scores & field-tested pitfalls |

## x402 Payment Details
- **Protocol**: x402 v2 (`exact` scheme)
- **Network**: Base Mainnet (`eip155:8453`)
- **Asset**: Base USDC (`0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`)
- **Price**: `$0.01` (`10000` atomic units)
- **PayTo**: `0x8ac76e36BeE6c286E9fBdE213F18C08635E9B135`
- **Facilitator**: `https://x402.roundhouseai.io` (fallback: `https://facilitator.payai.network`)

## Local Testing & Deployment
```bash
# Run deterministic unit test suite (Node >= 20, zero npm install required)
npm test

# Publish sanitized radar.json into Cloudflare KV (only when new findings appear)
./scripts/publish-radar.sh

# Deploy Worker to Cloudflare Workers Free Tier
wrangler deploy
```
