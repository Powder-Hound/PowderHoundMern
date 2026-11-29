#!/bin/bash
# Collect-only entrypoint for launchd. Secrets stay in the env file on the Mini.
set -euo pipefail

ENV_FILE="${POWALERT_WX_ENV:-${HOME}/.config/powalert-wx/env}"
if [[ ! -f "${ENV_FILE}" ]]; then
  echo "powalert-wx: missing ${ENV_FILE} (see SETUP-MAC-MINI.md)" >&2
  exit 1
fi
# Refuse a world-readable secret file. 600 is required; 400 is also private.
mode="$(stat -f %Lp "${ENV_FILE}" 2>/dev/null || stat -c %a "${ENV_FILE}")"
if [[ "${mode}" != "600" && "${mode}" != "400" ]]; then
  echo "powalert-wx: ${ENV_FILE} is mode ${mode}; chmod 600 before running" >&2
  exit 1
fi

set -a
# shellcheck disable=SC1090
source "${ENV_FILE}"
set +a

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "${ROOT}"
PY="${ROOT}/.venv/bin/python"
if [[ ! -x "${PY}" ]]; then
  echo "powalert-wx: missing ${PY}; create the venv in SETUP-MAC-MINI.md" >&2
  exit 1
fi
exec "${PY}" -m powalert_wx run-due
