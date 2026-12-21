package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
)

func testConfig() config {
	return config{
		ListenAddr:       "127.0.0.1:0",
		AllowedOrigins:   []string{"https://joshuamandel.com", "http://localhost:*"},
		MaxClients:       3,
		MaxPerIP:         2,
		MaxSubsPerClient: 4,
		MaxTopicsTotal:   16,
		MaxTopicLen:      64,
		MaxMsgBytes:      64 * 1024,
		RateBytesPerSec:  64 * 1024,
		RateBurstBytes:   128 * 1024,
		MaxConnDuration:  time.Minute,
		WriteTimeout:     5 * time.Second,
		PingInterval:     0,
		TrustProxy:       true,
	}
}

func TestSignalGuardsAndPubSub(t *testing.T) {
	h, err := newHub(testConfig())
	if err != nil {
		t.Fatalf("newHub: %v", err)
	}
	ts := httptest.NewServer(h.handler())
	defer ts.Close()
	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http") + "/signal"

	// Missing origin -> 403.
	resp, err := http.Get(ts.URL + "/signal")
	if err != nil {
		t.Fatalf("get /signal: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("missing origin status = %d; want 403", resp.StatusCode)
	}

	// Allowed origin, non-WebSocket -> 426.
	req, _ := http.NewRequest(http.MethodGet, ts.URL+"/signal", nil)
	req.Header.Set("Origin", "https://joshuamandel.com")
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("non-ws /signal: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusUpgradeRequired {
		t.Fatalf("non-ws status = %d; want 426", resp.StatusCode)
	}

	dial := func(origin, ip string) (*websocket.Conn, *http.Response, error) {
		hdr := http.Header{}
		if origin != "" {
			hdr.Set("Origin", origin)
		}
		if ip != "" {
			hdr.Set("Fly-Client-IP", ip)
		}
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		return websocket.Dial(ctx, wsURL, &websocket.DialOptions{HTTPHeader: hdr})
	}

	// Disallowed origin fails WS handshake with 403.
	if c, r, err := dial("https://evil.example", "203.0.113.1"); err == nil {
		c.CloseNow()
		t.Fatalf("expected 403 for disallowed origin")
	} else if r == nil || r.StatusCode != http.StatusForbidden {
		t.Fatalf("disallowed WS status = %v (err=%v); want 403", r, err)
	}

	// Two peers subscribe to the same topic and exchange a published payload.
	c1, _, err := dial("https://joshuamandel.com", "203.0.113.1")
	if err != nil {
		t.Fatalf("dial c1: %v", err)
	}
	defer c1.CloseNow()
	c2, _, err := dial("http://localhost:8787", "203.0.113.1")
	if err != nil {
		t.Fatalf("dial c2: %v", err)
	}
	defer c2.CloseNow()

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	sub := `{"type":"subscribe","topic":"room-abc"}`
	if err := c1.Write(ctx, websocket.MessageText, []byte(sub)); err != nil {
		t.Fatalf("c1 sub: %v", err)
	}
	if err := c2.Write(ctx, websocket.MessageText, []byte(sub)); err != nil {
		t.Fatalf("c2 sub: %v", err)
	}
	time.Sleep(30 * time.Millisecond)

	pub := `{"type":"publish","topic":"room-abc","payload":{"hello":"world"}}`
	if err := c1.Write(ctx, websocket.MessageText, []byte(pub)); err != nil {
		t.Fatalf("c1 pub: %v", err)
	}

	_, gotBytes, err := c2.Read(ctx)
	if err != nil {
		t.Fatalf("c2 read: %v", err)
	}
	var env struct {
		Topic   string            `json:"topic"`
		Payload map[string]string `json:"payload"`
	}
	if err := json.Unmarshal(gotBytes, &env); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if env.Topic != "room-abc" || env.Payload["hello"] != "world" {
		t.Fatalf("unexpected msg: %+v", env)
	}

	// 3rd conn from same IP hits MaxPerIP=2 -> 429.
	if c, r, err := dial("https://joshuamandel.com", "203.0.113.1"); err == nil {
		c.CloseNow()
		t.Fatalf("expected 429 for 3rd same-IP conn")
	} else if r == nil || r.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("3rd same-IP status = %v; want 429", r)
	}

	// 3rd total conn from another IP succeeds, 4th hits MaxClients=3 -> 503.
	c3, _, err := dial("https://joshuamandel.com", "203.0.113.2")
	if err != nil {
		t.Fatalf("dial c3: %v", err)
	}
	defer c3.CloseNow()
	if c, r, err := dial("https://joshuamandel.com", "203.0.113.3"); err == nil {
		c.CloseNow()
		t.Fatalf("expected 503 at MaxClients")
	} else if r == nil || r.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("4th total status = %v; want 503", r)
	}

	// Closing connections cleans up activeClients and topics back to 0.
	c1.Close(websocket.StatusNormalClosure, "bye")
	c2.Close(websocket.StatusNormalClosure, "bye")
	c3.Close(websocket.StatusNormalClosure, "bye")
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		cl, tp := h.stats()
		if cl == 0 && tp == 0 {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if cl, tp := h.stats(); cl != 0 || tp != 0 {
		t.Fatalf("after close: clients=%d topics=%d; want 0, 0", cl, tp)
	}
}
