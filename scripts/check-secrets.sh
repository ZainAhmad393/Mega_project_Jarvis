#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

MODE="${1:-all}"
FOUND=0

if command -v gitleaks >/dev/null 2>&1; then
  if [ "$MODE" = "--staged" ]; then
    gitleaks protect --staged --config .gitleaks.toml --verbose || FOUND=1
  else
    gitleaks detect --no-git --source . --config .gitleaks.toml --verbose || FOUND=1
  fi
fi

# Fallback lightweight regex scanner (always runs even when gitleaks binary is absent)
REGEX='(AIza[0-9A-Za-z\-_]{35}|gsk_[A-Za-z0-9]{40,}|sk-(proj-)?[A-Za-z0-9\-_]{24,}|EAAG[0-9A-Za-z]{40,}|-----BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY-----)'

if [ "$MODE" = "--staged" ] && git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  FILES=$(git diff --cached --name-only --diff-filter=ACMR | grep -Ev '^(node_modules/|dist/|face/vendor/|\.env\.example$|firebase-applet-config\.json$|walkthrough\.md$|bun\.lock$|package-lock\.json$)' || true)
  for f in $FILES; do
    if [ "$f" = ".env" ] || [[ "$f" == .env.* ]]; then
      echo "[SECRET GUARD] Blocked staged env file: $f"
      FOUND=1
    fi
    if [ -f "$f" ] && grep -nIE "$REGEX" "$f"; then
      echo "[SECRET GUARD] Potential secret pattern found in staged file: $f"
      FOUND=1
    fi
  done
else
  if grep -rnIE "$REGEX" . \
    --exclude-dir=node_modules --exclude-dir=dist --exclude-dir=.git --exclude-dir=data --exclude-dir=jarvis-data-dir --exclude-dir=workspace_files \
    --exclude=".env" --exclude=".env.example" --exclude="firebase-applet-config.json" --exclude="walkthrough.md" --exclude="bun.lock" --exclude="package-lock.json" --exclude="three*.js" ; then
    echo "[SECRET GUARD] Potential hardcoded secret detected above."
    FOUND=1
  fi
fi

if [ "$FOUND" -ne 0 ]; then
  echo "Secret check FAILED. Remove secrets and store them only in server environment variables."
  exit 1
fi

echo "Secret check passed cleanly."
