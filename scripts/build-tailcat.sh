#!/usr/bin/env bash
# Reproducibly build web/vendor/tailcat/{tailcat.wasm.gz,wasm_exec.js} from
# pinned github.com/tailscale/tailcat using Tailscale's wasm ts_omit_ tags.
set -euo pipefail
cd "$(dirname "$0")/.."

OUT="web/vendor/tailcat"
mkdir -p "$OUT"

TAGS="$(cd tailcat && go run ./buildtags)"
TMP="$(mktemp)"
trap 'rm -f "$TMP"' EXIT

(cd tailcat && GOOS=js GOARCH=wasm go build -trimpath -tags "$TAGS" -ldflags="-s -w" -o "$TMP" ./wasm)
gzip -9 -n -c "$TMP" > "$OUT/tailcat.wasm.gz"

GOROOT="$(go env GOROOT)"
cp "$GOROOT/lib/wasm/wasm_exec.js" "$OUT/wasm_exec.js"

ls -lh "$OUT/tailcat.wasm.gz" "$OUT/wasm_exec.js"
