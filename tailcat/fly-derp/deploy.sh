#!/usr/bin/env bash
# Build static linux/amd64 shamrock2-derp binary and deploy to Fly.io (1 scale-to-zero Machine).
set -euo pipefail

DIR="$(cd "$(dirname "$0")" && pwd)"
TAILCAT_DIR="$(cd "$DIR/.." && pwd)"
BIN="$DIR/shamrock2-derp"
trap 'rm -f "$BIN"' EXIT

echo "==> Running unit tests..."
(cd "$TAILCAT_DIR" && go test ./fly-derp/...)

echo "==> Building static linux/amd64 binary..."
(cd "$TAILCAT_DIR" && CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags="-s -w" -o "$BIN" ./fly-derp)

echo "==> Deploying to Fly.io (single scale-to-zero Machine)..."
(cd "$DIR" && fly deploy --ha=false --remote-only "$@")
