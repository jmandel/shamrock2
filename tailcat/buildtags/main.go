// Prints the comma-joined ts_omit_ build tags for the browser wasm build,
// matching tailscale/tailcat's internal/buildtags wasmKeep = ["netstack"].
package main

import (
	"fmt"
	"slices"
	"strings"

	"tailscale.com/feature/featuretags"
)

func main() {
	keepSet := map[featuretags.FeatureTag]bool{}
	for dep := range featuretags.Requires("netstack") {
		keepSet[dep] = true
	}
	var tags []string
	for ft := range featuretags.Features {
		if ft == "" || !ft.IsOmittable() {
			continue
		}
		if !keepSet[ft] {
			tags = append(tags, ft.OmitTag())
		}
	}
	slices.Sort(tags)
	fmt.Print(strings.Join(tags, ","))
}
