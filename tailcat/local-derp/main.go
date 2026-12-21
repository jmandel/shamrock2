// Standalone loopback TLS WebSocket-capable DERP server + /derpmap.json for
// offline Playwright tests of Shamrock 2's tailcat fallback.
package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/signal"
	"strconv"
	"syscall"

	"tailscale.com/derp/derpserver"
	"tailscale.com/tailcfg"
	"tailscale.com/types/key"
	"tailscale.com/types/logger"
)

func main() {
	ds := derpserver.New(key.NewNode(), logger.Discard)
	defer ds.Close()

	derpHandler := derpserver.AddWebSocketSupport(ds, derpserver.Handler(ds))

	var dm *tailcfg.DERPMap
	mux := http.NewServeMux()
	mux.Handle("/derp", derpHandler)
	mux.HandleFunc("/derp/probe", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Access-Control-Allow-Origin", "*")
		w.WriteHeader(http.StatusOK)
	})
	mux.HandleFunc("/derpmap.json", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Access-Control-Allow-Origin", "*")
		w.Header().Set("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS")
		w.Header().Set("Access-Control-Allow-Headers", "Tailcat-Mode, If-None-Match")
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(dm)
	})

	srv := httptest.NewTLSServer(mux)
	defer srv.Close()

	u, err := url.Parse(srv.URL)
	if err != nil {
		fmt.Fprintf(os.Stderr, "parse url: %v\n", err)
		os.Exit(1)
	}
	port, err := strconv.Atoi(u.Port())
	if err != nil {
		fmt.Fprintf(os.Stderr, "parse port: %v\n", err)
		os.Exit(1)
	}
	dm = &tailcfg.DERPMap{
		Regions: map[tailcfg.DERPRegionID]*tailcfg.DERPRegion{
			909: {
				RegionID:   909,
				RegionCode: "local",
				RegionName: "Local Harness DERP",
				Nodes: []*tailcfg.DERPNode{
					{
						Name:             "909a",
						RegionID:         909,
						HostName:         "127.0.0.1",
						IPv4:             "127.0.0.1",
						DERPPort:         port,
						STUNOnly:         false,
						STUNPort:         -1,
						InsecureForTests: true,
					},
				},
			},
		},
	}

	fmt.Printf("READY %s/derpmap.json\n", srv.URL)
	_ = os.Stdout.Sync()

	sig := make(chan os.Signal, 1)
	signal.Notify(sig, syscall.SIGINT, syscall.SIGTERM)
	<-sig
}
