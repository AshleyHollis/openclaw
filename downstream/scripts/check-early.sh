#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/../.."
if (( $# < 1 )); then
  echo "Usage: bash downstream/scripts/check-early.sh <base-commit> [--candidate SHA --require SHA[:path] ...] [--baseline worktree] [--test file ...] [--timeout-seconds N] [--min-free-mib N]" >&2
  exit 2
fi
export GIT_NO_LAZY_FETCH=1 GIT_NO_REPLACE_OBJECTS=1 COREPACK_ENABLE_NETWORK=0 npm_config_offline=true PNPM_CONFIG_OFFLINE=true
base=$(git rev-parse --verify --end-of-options "$1^{commit}")
shift
source scripts/ci-collect-checks.sh
prepare_ratchet_base_args "$base"
exec node downstream/scripts/check-early.mjs "${ratchet_base_args[@]}" -- "$@"
