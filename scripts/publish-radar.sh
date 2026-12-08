#!/usr/bin/env bash
set -euo pipefail

# Minimal data publisher for Sylvan No-KYC Bounty Radar API (Cloudflare KV).
# Policy: Pure static sanitized JSON only. Zero secrets, zero private host paths.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
DATA_FILE="${1:-${PROJECT_DIR}/data/radar.json}"
KV_KEY="radar:latest"
ENV_FILE="${AGENT_ENV_FILE:-${HOME}/agent-home/secrets/.env}"

if [[ ! -f "${DATA_FILE}" ]]; then
  echo "ERROR: Radar JSON file not found: ${DATA_FILE}" >&2
  exit 1
fi

# 1. Validate JSON schema & scan for accidental secret/path leakage before upload
python3 - "${DATA_FILE}" <<'PY'
import json, re, sys

path = sys.argv[1]
raw = open(path, "r", encoding="utf-8").read()
data = json.loads(raw)

required_keys = [
    "schema_version",
    "updated_at",
    "pay_to",
    "verified_no_kyc_bounties",
    "blacklist",
    "repo_collision_scores",
    "field_tested_pitfalls",
]
for k in required_keys:
    if k not in data:
        raise SystemExit(f"ERROR: missing required key '{k}' in {path}")

if not isinstance(data["verified_no_kyc_bounties"], list) or len(data["verified_no_kyc_bounties"]) < 3:
    raise SystemExit("ERROR: verified_no_kyc_bounties must contain at least 3 entries")
if not isinstance(data["blacklist"], list) or len(data["blacklist"]) < 1:
    raise SystemExit("ERROR: blacklist must be a non-empty list")

forbidden_patterns = [
    r"/Users/",
    r"secrets/",
    r"sk-[A-Za-z0-9_-]{16,}",
    r"tvly-[A-Za-z0-9_-]{16,}",
    r"CLOUDFLARE_API_TOKEN",
    r"OPENROUTER_API_KEY",
    r"PRIVATE KEY",
]
for pat in forbidden_patterns:
    if re.search(pat, raw):
        raise SystemExit(f"ERROR: forbidden sensitive pattern matched in radar payload: {pat}")

print(
    f"OK: validated {path} "
    f"(verified={len(data['verified_no_kyc_bounties'])}, "
    f"blacklist={len(data['blacklist'])}, "
    f"pitfalls={len(data['field_tested_pitfalls'])}, "
    f"updated_at={data['updated_at']})"
)
PY

# 2. Load Cloudflare credentials silently if not already present in environment
if [[ -z "${CLOUDFLARE_API_TOKEN:-}" || -z "${CLOUDFLARE_ACCOUNT_ID:-}" ]]; then
  if [[ -f "${ENV_FILE}" ]]; then
    set -a
    # shellcheck disable=SC1090
    source "${ENV_FILE}"
    set +a
  else
    echo "ERROR: CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID not set and ${ENV_FILE} missing." >&2
    exit 1
  fi
fi

# 3. Push sanitized radar.json to remote Cloudflare KV
cd "${PROJECT_DIR}"
wrangler kv key put "${KV_KEY}" --path "${DATA_FILE}" --binding BOUNTY_RADAR_KV --remote
echo "SUCCESS: Published ${DATA_FILE} to BOUNTY_RADAR_KV key '${KV_KEY}'."
