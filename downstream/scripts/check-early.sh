#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/../.."
if (( $# != 1 )); then
  echo "Usage: bash downstream/scripts/check-early.sh <base-commit>" >&2
  exit 2
fi
export GIT_NO_LAZY_FETCH=1 COREPACK_ENABLE_NETWORK=0 npm_config_offline=true
base=$(git rev-parse --verify --end-of-options "$1^{commit}")
source scripts/ci-collect-checks.sh
prepare_ratchet_base_args "$base"

run_check provider-branching pnpm check:provider-branching-ratchet "${ratchet_base_args[@]}"
run_check session-identity pnpm check:session-identity-ratchet "${ratchet_base_args[@]}"
run_check schema-reader-floor pnpm check:schema-reader-floor "$base"
run_check assertion-safety pnpm check:assertion-safety "${ratchet_base_args[@]}"
finish_checks
