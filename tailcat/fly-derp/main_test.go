package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"tailscale.com/tailcfg"
	"tailscale.com/types/logger"
)

func testConfig(t *testing.T) config {
	t.Helper()
	return config{
		ListenAddr:       "127.0.0.1:0",
		DERPPort:         443,
		RegionID:         900,
		RegionCode:       "shamrock",
		RegionName:       "Shamrock Relay",
		AllowedOrigins:   []string{"https://joshuamandel.com", "http://localhost:*"},
		MaxClients:       3,
		MaxPerIP:         2,
		RateBytesPerSec:  64 * 1024,
		RateBurstBytes:   128 * 1024,
		MaxConnDuration:  time.Minute,
		TCPWriteTimeout:  5 * time.Second,
		TrustProxy:       true,
		InsecureForTests: true,
	}
}

func TestOriginAndCORS(t *testing.T) {
	rl, err := newRelay(testConfig(t), logger.Discard)
	if err != nil {
		t.Fatalf("newRelay: %v", err)
	}
	defer rl.Close()
	ts := httptest.NewServer(rl.handler)
	defer ts.Close()

	// 1. /derpmap.json preflight from allowed origin succeeds with exact ACAO + Vary.
	req, _ := http.NewRequest(http.MethodOptions, ts.URL+"/derpmap.json", nil)
	req.Header.Set("Origin", "https://joshuamandel.com")
	req.Header.Set("Access-Control-Request-Headers", "Tailcat-Mode")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("options derpmap: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("options status = %d; want 204", resp.StatusCode)
	}
	if got := resp.Header.Get("Access-Control-Allow-Origin"); got != "https://joshuamandel.com" {
		t.Fatalf("ACAO = %q; want exact allowed origin", got)
	}
	if !strings.Contains(resp.Header.Get("Access-Control-Allow-Headers"), "Tailcat-Mode") {
		t.Fatalf("missing Tailcat-Mode in ACAH: %q", resp.Header.Get("Access-Control-Allow-Headers"))
	}

	// 2. /derpmap.json GET from allowed origin returns valid DERPMap inferring Host.
	req, _ = http.NewRequest(http.MethodGet, ts.URL+"/derpmap.json", nil)
	req.Host = "shamrock-relay.sprites.app"
	req.Header.Set("Origin", "http://localhost:8000")
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("get derpmap: %v", err)
	}
	var dm tailcfg.DERPMap
	if err := json.NewDecoder(resp.Body).Decode(&dm); err != nil {
		t.Fatalf("decode derpmap: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("derpmap status = %d; want 200", resp.StatusCode)
	}
	if got := resp.Header.Get("Access-Control-Allow-Origin"); got != "http://localhost:8000" {
		t.Fatalf("ACAO = %q; want http://localhost:8000", got)
	}
	reg := dm.Regions[900]
	if reg == nil || len(reg.Nodes) != 1 || reg.Nodes[0].HostName != "shamrock-relay.sprites.app" || reg.Nodes[0].STUNPort != -1 {
		t.Fatalf("unexpected derpmap region: %+v", reg)
	}

	// 3. Disallowed origin rejected on /derpmap.json, /derp/probe, and /derp.
	for _, path := range []string{"/derpmap.json", "/derp/probe", "/derp"} {
		req, _ := http.NewRequest(http.MethodGet, ts.URL+path, nil)
		req.Header.Set("Origin", "https://evil.example")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("get %s: %v", path, err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("%s with evil origin status = %d; want 403", path, resp.StatusCode)
		}
	}

	// 4. Missing origin rejected on /derp and /derp/probe, allowed (without ACAO) on /derpmap.json.
	for _, path := range []string{"/derp", "/derp/probe"} {
		resp, err := http.Get(ts.URL + path)
		if err != nil {
			t.Fatalf("get %s: %v", path, err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("%s without origin status = %d; want 403", path, resp.StatusCode)
		}
	}
	resp, err = http.Get(ts.URL + "/derpmap.json")
	if err != nil {
		t.Fatalf("get derpmap without origin: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || resp.Header.Get("Access-Control-Allow-Origin") != "" {
		t.Fatalf("derpmap without origin: status=%d ACAO=%q", resp.StatusCode, resp.Header.Get("Access-Control-Allow-Origin"))
	}

	// 5. Non-WebSocket GET /derp with valid origin gets 426 Upgrade Required.
	req, _ = http.NewRequest(http.MethodGet, ts.URL+"/derp", nil)
	req.Header.Set("Origin", "https://joshuamandel.com")
	req.Header.Set("Upgrade", "DERP")
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("non-ws derp: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusUpgradeRequired {
		t.Fatalf("non-ws /derp status = %d; want 426", resp.StatusCode)
	}
}

func TestWebSocketDERPAndConnectionCaps(t *testing.T) {
	rl, err := newRelay(testConfig(t), logger.Discard)
	if err != nil {
		t.Fatalf("newRelay: %v", err)
	}
	defer rl.Close()
	ts := httptest.NewServer(rl.handler)
	defer ts.Close()

	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http") + "/derp"
	dial := func(origin, ip string) (*websocket.Conn, *http.Response, error) {
		h := http.Header{}
		if origin != "" {
			h.Set("Origin", origin)
		}
		if ip != "" {
			h.Set("Fly-Client-IP", ip)
		}
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		return websocket.Dial(ctx, wsURL, &websocket.DialOptions{
			Subprotocols: []string{"derp"},
			HTTPHeader:   h,
		})
	}

	// Disallowed origin fails WS handshake with 403.
	if c, resp, err := dial("https://other.example", "203.0.113.1"); err == nil {
		c.CloseNow()
		t.Fatalf("expected 403 for disallowed origin")
	} else if resp == nil || resp.StatusCode != http.StatusForbidden {
		t.Fatalf("disallowed WS status = %v (err=%v); want 403", resp, err)
	}

	// Open 2 connections from IP 1 (hits MaxPerIP=2).
	c1, _, err := dial("https://joshuamandel.com", "203.0.113.1")
	if err != nil {
		t.Fatalf("dial c1: %v", err)
	}
	defer c1.CloseNow()
	// Confirm server sends DERP server-key frame (first binary message).
	readCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	mt, frame, err := c1.Read(readCtx)
	cancel()
	if err != nil || mt != websocket.MessageBinary || len(frame) < 32 {
		t.Fatalf("expected initial DERP binary frame, got mt=%v len=%d err=%v", mt, len(frame), err)
	}

	c2, _, err := dial("https://joshuamandel.com", "203.0.113.1")
	if err != nil {
		t.Fatalf("dial c2: %v", err)
	}
	defer c2.CloseNow()

	// 3rd connection from same IP gets 429.
	if c, resp, err := dial("https://joshuamandel.com", "203.0.113.1"); err == nil {
		c.CloseNow()
		t.Fatalf("expected 429 for 3rd conn from same IP")
	} else if resp == nil || resp.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("3rd same-IP status = %v (err=%v); want 429", resp, err)
	}

	// Different IP succeeds (hits MaxClients=3).
	c3, _, err := dial("https://joshuamandel.com", "203.0.113.2")
	if err != nil {
		t.Fatalf("dial c3: %v", err)
	}
	defer c3.CloseNow()

	// 4th total connection from a 3rd IP gets 503.
	if c, resp, err := dial("https://joshuamandel.com", "203.0.113.3"); err == nil {
		c.CloseNow()
		t.Fatalf("expected 503 at MaxClients")
	} else if resp == nil || resp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("4th total conn status = %v (err=%v); want 503", resp, err)
	}

	// Closing c3 frees a global slot.
	c3.Close(websocket.StatusNormalClosure, "bye")
	deadline := time.Now().Add(2 * time.Second)
	for rl.limiter.active() > 2 && time.Now().Before(deadline) {
		time.Sleep(20 * time.Millisecond)
	}
	if got := rl.limiter.active(); got != 2 {
		t.Fatalf("active = %d after close; want 2", got)
	}
	c4, _, err := dial("https://joshuamandel.com", "203.0.113.3")
	if err != nil {
		t.Fatalf("dial c4 after release: %v", err)
	}
	c4.CloseNow()
}

func TestLoadOrCreateKeyPersists(t *testing.T) {
	path := filepath.Join(t.TempDir(), "nested", "node.key")
	k1, err := loadOrCreateKey(path)
	if err != nil {
		t.Fatalf("create key: %v", err)
	}
	k2, err := loadOrCreateKey(path)
	if err != nil {
		t.Fatalf("reload key: %v", err)
	}
	if !k1.Equal(k2) {
		t.Fatalf("reloaded key mismatch")
	}
}
