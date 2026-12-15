#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
HOOK_PATH="$ROOT_DIR/.git/hooks/pre-commit"

if [ ! -d "$ROOT_DIR/.git/hooks" ]; then
  echo "No .git/hooks directory found. Run this after git init."
  exit 0
fi

cat <<'EOF' > "$HOOK_PATH"
#!/usr/bin/env bash
set -euo pipefail
./scripts/check-secrets.sh --staged
EOF

chmod +x "$ROOT_DIR/scripts/check-secrets.sh" "$HOOK_PATH"
echo "Installed pre-commit secret guard at $HOOK_PATH"
