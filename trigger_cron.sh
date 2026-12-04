#!/usr/bin/env bash
set -euo pipefail

ENV_FILE="/root/project/weather-notifier/.env"
TARGET_URL="https://weather.131133.xyz/api/cron/tick"

if [[ ! -f "${ENV_FILE}" ]]; then
  echo "Missing ${ENV_FILE}" >&2
  exit 1
fi

SECRET="$(python3 - <<'PY'
from pathlib import Path
for line in Path("/root/project/weather-notifier/.env").read_text(encoding="utf-8").splitlines():
    s = line.strip()
    if s.startswith("WEB_ACCESS_CODE="):
        v = s.split("=", 1)[1].strip()
        if len(v) >= 2 and v[0] == v[-1] and v[0] in {"'", '"'}:
            v = v[1:-1]
        print(v)
        break
PY
)"

if [[ -z "${SECRET}" ]]; then
  echo "WEB_ACCESS_CODE is empty in ${ENV_FILE}" >&2
  exit 1
fi

printf 'header = "X-Cron-Secret: %s"\n' "${SECRET}" | \
  curl -fsS -m 30 -X POST -K - "${TARGET_URL}"
echo ""
