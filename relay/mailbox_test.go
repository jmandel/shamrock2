package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
)

const testTopic = "0123456789abcdef0123456789abcdef"

func testMailboxHub(t *testing.T, dataDir string) *hub {
	t.Helper()
	cfg := config{
		AllowedOrigins:   []string{"https://joshuamandel.com"},
		MaxClients:       16,
		MaxPerIP:         16,
		MaxSubsPerClient: 16,
		MaxTopicsTotal:   64,
		MaxTopicLen:      128,
		MaxMsgBytes:      64 * 1024,
		WriteTimeout:     5 * time.Second,
		DataDir:          dataDir,
		MailboxMaxRooms:  16,
		MailboxTTL:       24 * time.Hour,
	}
	h, err := newHub(cfg)
	if err != nil {
		t.Fatalf("newHub: %v", err)
	}
	return h
}

func TestMailboxAppendConflictCompactAndPersistence(t *testing.T) {
	dir := t.TempDir()
	h := testMailboxHub(t, dir)
	srv := httptest.NewServer(h.handler())
	defer srv.Close()

	// 1. Empty GET returns seq=0 and empty entries.
	req, _ := http.NewRequest(http.MethodGet, srv.URL+"/mailbox/"+testTopic+"?since=0", nil)
	req.Header.Set("Origin", "https://joshuamandel.com")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	if res.StatusCode != http.StatusOK {
		t.Fatalf("expected 200, got %d", res.StatusCode)
	}
	var getBody struct {
		Seq     uint64         `json:"seq"`
		Entries []mailboxEntry `json:"entries"`
	}
	if err := json.NewDecoder(res.Body).Decode(&getBody); err != nil {
		t.Fatal(err)
	}
	_ = res.Body.Close()
	if getBody.Seq != 0 || len(getBody.Entries) != 0 {
		t.Fatalf("expected empty room, got seq=%d entries=%d", getBody.Seq, len(getBody.Entries))
	}

	// 2. Append seq 0 -> 1.
	post := func(expected uint64, payload string, compact bool) *http.Response {
		b, _ := json.Marshal(map[string]any{
			"expectedSeq": expected,
			"payload":     payload,
			"compact":     compact,
		})
		r, _ := http.NewRequest(http.MethodPost, srv.URL+"/mailbox/"+testTopic, bytes.NewReader(b))
		r.Header.Set("Origin", "https://joshuamandel.com")
		r.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(r)
		if err != nil {
			t.Fatal(err)
		}
		return resp
	}

	r1 := post(0, "ciphertext-1", false)
	if r1.StatusCode != http.StatusOK {
		t.Fatalf("post 1 expected 200, got %d", r1.StatusCode)
	}
	_ = r1.Body.Close()

	// 3. Stale expectedSeq=0 returns 409 Conflict with missed entry seq=1.
	rConflict := post(0, "ciphertext-stale", false)
	if rConflict.StatusCode != http.StatusConflict {
		t.Fatalf("expected 409 conflict, got %d", rConflict.StatusCode)
	}
	var conflictBody struct {
		Seq     uint64         `json:"seq"`
		Entries []mailboxEntry `json:"entries"`
	}
	if err := json.NewDecoder(rConflict.Body).Decode(&conflictBody); err != nil {
		t.Fatal(err)
	}
	_ = rConflict.Body.Close()
	if conflictBody.Seq != 1 || len(conflictBody.Entries) != 1 || conflictBody.Entries[0].Payload != "ciphertext-1" {
		t.Fatalf("unexpected conflict body: %+v", conflictBody)
	}

	// 4. Compacted write expectedSeq=1 -> seq=2 drops seq=1 on disk.
	r2 := post(1, "ciphertext-2-compacted", true)
	if r2.StatusCode != http.StatusOK {
		t.Fatalf("post 2 expected 200, got %d", r2.StatusCode)
	}
	_ = r2.Body.Close()

	// 5. Simulate Fly Machine cold restart reading from the same DATA_DIR.
	h2 := testMailboxHub(t, dir)
	head, entries := h2.mailbox.getSince(testTopic, 0)
	if head != 2 || len(entries) != 1 || entries[0].Seq != 2 || entries[0].Payload != "ciphertext-2-compacted" {
		t.Fatalf("persistence mismatch after restart: head=%d entries=%+v", head, entries)
	}
}

func TestMailboxOriginValidationAndTopicSafety(t *testing.T) {
	h := testMailboxHub(t, t.TempDir())
	srv := httptest.NewServer(h.handler())
	defer srv.Close()

	// Bad origin rejected.
	req, _ := http.NewRequest(http.MethodGet, srv.URL+"/mailbox/"+testTopic, nil)
	req.Header.Set("Origin", "https://evil.example")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_ = res.Body.Close()
	if res.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for evil origin, got %d", res.StatusCode)
	}

	// Non-hex / path traversal rejected.
	req2, _ := http.NewRequest(http.MethodGet, srv.URL+"/mailbox/..%2Fetc%2Fpasswd", nil)
	req2.Header.Set("Origin", "https://joshuamandel.com")
	res2, err := http.DefaultClient.Do(req2)
	if err != nil {
		t.Fatal(err)
	}
	_ = res2.Body.Close()
	if res2.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid topic, got %d", res2.StatusCode)
	}
}

func TestMailboxLiveBroadcastToWebSocketSubscriber(t *testing.T) {
	h := testMailboxHub(t, t.TempDir())
	srv := httptest.NewServer(h.handler())
	defer srv.Close()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/signal"
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	ws, _, err := websocket.Dial(ctx, wsURL, &websocket.DialOptions{
		HTTPHeader: http.Header{"Origin": []string{"https://joshuamandel.com"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer ws.Close(websocket.StatusNormalClosure, "")

	sub, _ := json.Marshal(map[string]any{"type": "subscribe", "topic": "mb:" + testTopic})
	if err := ws.Write(ctx, websocket.MessageText, sub); err != nil {
		t.Fatal(err)
	}
	time.Sleep(50 * time.Millisecond)

	body := bytes.NewBufferString(`{"expectedSeq":0,"payload":"hello-enc","compact":true}`)
	req, _ := http.NewRequest(http.MethodPost, srv.URL+"/mailbox/"+testTopic, body)
	req.Header.Set("Origin", "https://joshuamandel.com")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_ = res.Body.Close()
	if res.StatusCode != http.StatusOK {
		t.Fatalf("expected 200, got %d", res.StatusCode)
	}

	_, raw, err := ws.Read(ctx)
	if err != nil {
		t.Fatalf("ws read: %v", err)
	}
	var notif struct {
		Topic   string       `json:"topic"`
		Payload mailboxEntry `json:"payload"`
	}
	if err := json.Unmarshal(raw, &notif); err != nil {
		t.Fatal(err)
	}
	if notif.Topic != "mb:"+testTopic || notif.Payload.Seq != 1 || notif.Payload.Payload != "hello-enc" {
		t.Fatalf("unexpected ws notification: %+v", notif)
	}
}
