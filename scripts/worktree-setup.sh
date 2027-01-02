#!/usr/bin/env bash
# Bootstraps a git worktree for local development and tests:
#   1. Links `node_modules` from the main checkout ONLY when `package-lock.json` SHA-256 matches identically.
#   2. Builds isolated `dist/` worker/child bundles via `scripts/build-bundles.mjs` when missing.
#
# Usage:
#   bash scripts/worktree-setup.sh [--skip-bundles] [--force-link] [--check]
set -euo pipefail

for tool_dir in /opt/homebrew/bin /usr/local/bin; do
  if [ -d "$tool_dir" ]; then
    case ":$PATH:" in
      *":$tool_dir:"*) ;;
      *) PATH="$tool_dir:$PATH" ;;
    esac
  fi
done
export PATH

SKIP_BUNDLES=0
FORCE_LINK=0
CHECK_ONLY=0

usage() {
  sed -n '2,8p' "$0" | sed 's/^# \{0,1\}//'
}

fail() {
  printf 'worktree-setup: ERROR: %s\n' "$*" >&2
  exit 1
}

sha256_file() {
  local target="$1"
  if command -v sha256sum > /dev/null 2>&1; then
    sha256sum "$target" | awk '{print $1}'
  elif command -v shasum > /dev/null 2>&1; then
    shasum -a 256 "$target" | awk '{print $1}'
  else
    fail "neither sha256sum nor shasum is available"
  fi
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --skip-bundles) SKIP_BUNDLES=1; shift ;;
    --force-link) FORCE_LINK=1; shift ;;
    --check) CHECK_ONLY=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) fail "unknown argument '$1' (try --help)" ;;
  esac
done

WORKTREE_ROOT="$(git rev-parse --show-toplevel 2>/dev/null)" || fail "must be run inside a git repository"
GIT_COMMON_DIR="$(git rev-parse --git-common-dir 2>/dev/null)" || fail "could not resolve git common dir"
case "$GIT_COMMON_DIR" in
  /*) ;;
  *) GIT_COMMON_DIR="$WORKTREE_ROOT/$GIT_COMMON_DIR" ;;
esac
MAIN_ROOT="$(cd "$GIT_COMMON_DIR/.." && pwd)"

WT_LOCK="$WORKTREE_ROOT/package-lock.json"
MAIN_LOCK="$MAIN_ROOT/package-lock.json"
WT_NM="$WORKTREE_ROOT/node_modules"
MAIN_NM="$MAIN_ROOT/node_modules"

[ -f "$WT_LOCK" ] || fail "missing $WT_LOCK"

if [ -L "$WT_NM" ]; then
  if [ "$FORCE_LINK" -eq 1 ] && [ "$CHECK_ONLY" -eq 0 ]; then
    rm -f "$WT_NM"
  elif [ ! -d "$WT_NM" ]; then
    if [ "$CHECK_ONLY" -eq 1 ]; then
      fail "broken node_modules symlink at $WT_NM"
    fi
    rm -f "$WT_NM"
  else
    TARGET_NM="$(cd "$WT_NM" && pwd)"
    TARGET_LOCK="$(dirname "$TARGET_NM")/package-lock.json"
    if [ -f "$TARGET_LOCK" ]; then
      WT_HASH="$(sha256_file "$WT_LOCK")"
      TARGET_HASH="$(sha256_file "$TARGET_LOCK")"
      if [ "$WT_HASH" != "$TARGET_HASH" ]; then
        fail "existing node_modules symlink target lockfile hash mismatch (worktree=$WT_HASH, target=$TARGET_HASH); remove $WT_NM and run 'npm ci'"
      fi
    fi
    printf 'worktree-setup: node_modules symlink verified (%s -> %s)\n' "$WT_NM" "$(readlink "$WT_NM")"
  fi
elif [ -d "$WT_NM" ]; then
  printf 'worktree-setup: local node_modules directory already present (%s)\n' "$WT_NM"
fi

if [ ! -e "$WT_NM" ] && [ ! -L "$WT_NM" ]; then
  if [ "$WORKTREE_ROOT" = "$MAIN_ROOT" ]; then
    fail "node_modules is missing in main checkout; run 'npm ci'"
  fi
  [ -d "$MAIN_NM" ] || fail "main checkout has no node_modules at $MAIN_NM; run 'npm ci' there or in this worktree"
  [ -f "$MAIN_LOCK" ] || fail "missing $MAIN_LOCK"

  WT_HASH="$(sha256_file "$WT_LOCK")"
  MAIN_HASH="$(sha256_file "$MAIN_LOCK")"
  if [ "$WT_HASH" != "$MAIN_HASH" ]; then
    fail "package-lock.json hash mismatch (worktree=$WT_HASH, main=$MAIN_HASH); run 'npm ci' instead of symlinking node_modules"
  fi
  if [ "$CHECK_ONLY" -eq 1 ]; then
    fail "node_modules is missing (lockfile matches main checkout; run 'bash scripts/worktree-setup.sh')"
  fi
  ln -s "$MAIN_NM" "$WT_NM"
  printf 'worktree-setup: linked node_modules -> %s (package-lock.json sha256=%s)\n' "$MAIN_NM" "${WT_HASH:0:12}"
fi

if [ "$SKIP_BUNDLES" -eq 0 ]; then
  REQUIRED_BUNDLES=()
  if command -v node > /dev/null 2>&1 && [ -f "$WORKTREE_ROOT/scripts/build-bundles.mjs" ]; then
    while IFS= read -r bundle_path; do
      [ -n "$bundle_path" ] && REQUIRED_BUNDLES+=("$bundle_path")
    done < <(
      cd "$WORKTREE_ROOT" &&
        node -e "import('./scripts/build-bundles.mjs').then(({ BUNDLE_MANIFEST }) => { for (const spec of Object.values(BUNDLE_MANIFEST)) { console.log(spec.outfile); } })" 2> /dev/null || true
    )
  fi
  if [ "${#REQUIRED_BUNDLES[@]}" -eq 0 ]; then
    REQUIRED_BUNDLES=(
      "dist/raw-decode-worker.js"
      "dist/pdf-text-worker.js"
      "dist/cpu-worker.js"
      "dist/html-image-fetch-child.js"
      "dist/sandbox-launcher-child.js"
      "dist/ocr-onnx-child.js"
      "dist/ocr-layout-onnx-child.js"
      "dist/sharp-sandbox-child.js"
      "dist/worker.js"
      "dist/erase-account.js"
      "dist/backfill-dlq-index.js"
      "dist/set-account-tier.js"
      "dist/confirm-account-email.js"
      "dist/grant-test-credits.js"
      "dist/set-account-suspension.js"
      "dist/cancel-job.js"
      "dist/count-accounts.js"
      "dist/grant-event-credits.js"
    )
  fi
  MISSING_BUNDLES=0
  for bundle in "${REQUIRED_BUNDLES[@]}"; do
    if [ ! -f "$WORKTREE_ROOT/$bundle" ]; then
      MISSING_BUNDLES=1
      break
    fi
  done

  if [ "$MISSING_BUNDLES" -eq 1 ]; then
    if [ "$CHECK_ONLY" -eq 1 ]; then
      fail "dist/ worker bundles are missing (run 'bash scripts/worktree-setup.sh' or 'npm run build:bundles')"
    fi
    command -v node > /dev/null 2>&1 || fail "node is required to build dist/ bundles"
    printf 'worktree-setup: building dist/ bundles in %s...\n' "$WORKTREE_ROOT"
    (cd "$WORKTREE_ROOT" && node "$WORKTREE_ROOT/scripts/build-bundles.mjs")
  else
    printf 'worktree-setup: dist/ bundles already present (%d verified)\n' "${#REQUIRED_BUNDLES[@]}"
  fi
fi
