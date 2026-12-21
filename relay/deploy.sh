#!/usr/bin/env bash
# Build static linux/amd64 shamrock2-relay binary and deploy to Fly.io (1 scale-to-zero Machine).
set -euo pipefail

DIR="$(cd "$(dirname "$0")" && pwd)"
BIN="$DIR/shamrock2-relay"
trap 'rm -f "$BIN"' EXIT

echo "==> Running unit tests..."
(cd "$DIR" && go test -v ./...)

echo "==> Building static linux/amd64 binary..."
(cd "$DIR" && CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags="-s -w" -o "$BIN" .)

echo "==> Deploying to Fly.io (single scale-to-zero Machine)..."
(cd "$DIR" && fly deploy --ha=false --remote-only "$@")
