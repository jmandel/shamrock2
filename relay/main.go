// Minimal, Origin-gated, rate-limited WebSocket signaling & E2E-encrypted
// fallback relay for Shamrock 2 on a single scale-to-zero Fly Machine.
//
// Speaks the Trystero ws-relay JSON protocol on /signal:
//   client -> server: {"type":"subscribe"|"unsubscribe","topic":"..."}
//                     {"type":"publish","topic":"...","payload":<json>}
//   server -> client: {"topic":"...","payload":<json>}
package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/coder/websocket"
	"golang.org/x/time/rate"
)

type config struct {
	ListenAddr       string
	AllowedOrigins   []string
	MaxClients       int
	MaxPerIP         int
	MaxSubsPerClient int
	MaxTopicsTotal   int
	MaxTopicLen      int
	MaxMsgBytes      int64
	RateBytesPerSec  float64
	RateBurstBytes   int
	MaxConnDuration  time.Duration
	WriteTimeout     time.Duration
	PingInterval     time.Duration
	TrustProxy       bool
	DataDir          string
	MailboxMaxRooms  int
	MailboxTTL       time.Duration
}

func configFromEnv() (config, error) {
	cfg := config{
		ListenAddr:       envStr("LISTEN_ADDR", ":8080"),
		AllowedOrigins:   splitCSV(envStr("ALLOWED_ORIGINS", "https://joshuamandel.com")),
		MaxClients:       envInt("MAX_CLIENTS", 256),
		MaxPerIP:         envInt("MAX_PER_IP", 48),
		MaxSubsPerClient: envInt("MAX_SUBS_PER_CLIENT", 16),
		MaxTopicsTotal:   envInt("MAX_TOPICS_TOTAL", 4096),
		MaxTopicLen:      envInt("MAX_TOPIC_LEN", 256),
		MaxMsgBytes:      int64(envInt("MAX_MSG_BYTES", 128*1024)),
		RateBytesPerSec:  float64(envInt("RATE_BYTES_PER_SEC", 64*1024)),
		RateBurstBytes:   envInt("RATE_BURST_BYTES", 128*1024),
		MaxConnDuration:  envDuration("MAX_CONN_DURATION", 6*time.Hour),
		WriteTimeout:     envDuration("WRITE_TIMEOUT", 15*time.Second),
		PingInterval:     envDuration("PING_INTERVAL", 30*time.Second),
		TrustProxy:       envBool("TRUST_PROXY", true),
		DataDir:          envStr("DATA_DIR", ""),
		MailboxMaxRooms:  envInt("MAILBOX_MAX_ROOMS", 2048),
		MailboxTTL:       envDuration("MAILBOX_TTL", 30*24*time.Hour),
	}
	if len(cfg.AllowedOrigins) == 0 {
		return cfg, errors.New("ALLOWED_ORIGINS must contain at least one origin")
	}
	if cfg.MaxClients < 1 || cfg.MaxPerIP < 1 {
		return cfg, errors.New("MAX_CLIENTS and MAX_PER_IP must be >= 1")
	}
	return cfg, nil
}

type originMatcher struct {
	exact    map[string]struct{}
	wildcard []string
}

func newOriginMatcher(patterns []string) originMatcher {
	m := originMatcher{exact: make(map[string]struct{}, len(patterns))}
	for _, raw := range patterns {
		p := strings.TrimRight(strings.TrimSpace(raw), "/")
		if p == "" {
			continue
		}
		if strings.HasSuffix(p, ":*") {
			m.wildcard = append(m.wildcard, strings.TrimSuffix(p, "*"))
			continue
		}
		m.exact[p] = struct{}{}
	}
	return m
}

func (m originMatcher) allows(origin string) bool {
	if origin == "" {
		return false
	}
	if _, ok := m.exact[origin]; ok {
		return true
	}
	for _, prefix := range m.wildcard {
		if !strings.HasPrefix(origin, prefix) {
			continue
		}
		port, err := strconv.Atoi(origin[len(prefix):])
		if err == nil && port >= 1 && port <= 65535 {
			return true
		}
	}
	return false
}

type clientMsg struct {
	Type    string          `json:"type"`
	Topic   string          `json:"topic"`
	Payload json.RawMessage `json:"payload"`
}

type client struct {
	send   chan []byte
	topics map[string]struct{}
	close  func()
}

type hub struct {
	cfg     config
	origins originMatcher
	mailbox *mailboxStore

	mu          sync.Mutex
	total       int
	perIP       map[string]int
	topics      map[string]map[*client]struct{}
	totalSubs   int
	activeConns map[*client]struct{}
}

func newHub(cfg config) (*hub, error) {
	mb, err := newMailboxStore(mailboxConfig{
		DataDir:       cfg.DataDir,
		MaxRooms:      cfg.MailboxMaxRooms,
		MaxEntryBytes: int(cfg.MaxMsgBytes),
		TTL:           cfg.MailboxTTL,
	})
	if err != nil {
		return nil, err
	}
	return &hub{
		cfg:         cfg,
		origins:     newOriginMatcher(cfg.AllowedOrigins),
		mailbox:     mb,
		perIP:       make(map[string]int),
		topics:      make(map[string]map[*client]struct{}),
		activeConns: make(map[*client]struct{}),
	}, nil
}

func (h *hub) acquire(ip string) (release func(), status int, reason string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.total >= h.cfg.MaxClients {
		return nil, http.StatusServiceUnavailable, "relay at capacity"
	}
	if h.perIP[ip] >= h.cfg.MaxPerIP {
		return nil, http.StatusTooManyRequests, "too many connections from IP"
	}
	h.total++
	h.perIP[ip]++
	var once sync.Once
	return func() {
		once.Do(func() {
			h.mu.Lock()
			defer h.mu.Unlock()
			h.total--
			if h.perIP[ip] <= 1 {
				delete(h.perIP, ip)
			} else {
				h.perIP[ip]--
			}
		})
	}, 0, ""
}

func (h *hub) register(c *client) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.activeConns[c] = struct{}{}
}

func (h *hub) unregister(c *client) {
	h.mu.Lock()
	defer h.mu.Unlock()
	delete(h.activeConns, c)
	for topic := range c.topics {
		if subs := h.topics[topic]; subs != nil {
			delete(subs, c)
			if len(subs) == 0 {
				delete(h.topics, topic)
			}
		}
		h.totalSubs--
	}
	clear(c.topics)
}

func (h *hub) subscribe(c *client, topic string) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	if _, exists := c.topics[topic]; exists {
		return true
	}
	if len(c.topics) >= h.cfg.MaxSubsPerClient {
		return false
	}
	subs := h.topics[topic]
	if subs == nil {
		if len(h.topics) >= h.cfg.MaxTopicsTotal {
			return false
		}
		subs = make(map[*client]struct{})
		h.topics[topic] = subs
	}
	subs[c] = struct{}{}
	c.topics[topic] = struct{}{}
	h.totalSubs++
	return true
}

func (h *hub) unsubscribe(c *client, topic string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if _, exists := c.topics[topic]; !exists {
		return
	}
	delete(c.topics, topic)
	h.totalSubs--
	if subs := h.topics[topic]; subs != nil {
		delete(subs, c)
		if len(subs) == 0 {
			delete(h.topics, topic)
		}
	}
}

func (h *hub) publish(topic string, payload json.RawMessage) {
	out, err := json.Marshal(struct {
		Topic   string          `json:"topic"`
		Payload json.RawMessage `json:"payload"`
	}{Topic: topic, Payload: payload})
	if err != nil {
		return
	}
	h.mu.Lock()
	subs := h.topics[topic]
	if len(subs) == 0 {
		h.mu.Unlock()
		return
	}
	targets := make([]*client, 0, len(subs))
	for c := range subs {
		targets = append(targets, c)
	}
	h.mu.Unlock()

	for _, c := range targets {
		select {
		case c.send <- out:
		default:
			// Slow consumer: drop oldest or close to avoid stalling room.
			c.close()
		}
	}
}

func (h *hub) stats() (clients, topics int) {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.total, len(h.topics)
}

func (h *hub) closeAll() {
	h.mu.Lock()
	conns := make([]*client, 0, len(h.activeConns))
	for c := range h.activeConns {
		conns = append(conns, c)
	}
	h.mu.Unlock()
	for _, c := range conns {
		c.close()
	}
}

func (h *hub) handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/signal", h.serveSignal)
	mux.HandleFunc("/mailbox/", h.serveMailbox)
	mux.HandleFunc("/healthz", h.serveHealthz)
	return mux
}

func (h *hub) serveHealthz(w http.ResponseWriter, r *http.Request) {
	clients, topics := h.stats()
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(struct {
		OK            bool `json:"ok"`
		ActiveClients int  `json:"activeClients"`
		MaxClients    int  `json:"maxClients"`
		ActiveTopics  int  `json:"activeTopics"`
		MailboxRooms  int  `json:"mailboxRooms"`
	}{
		OK:            true,
		ActiveClients: clients,
		MaxClients:    h.cfg.MaxClients,
		ActiveTopics:  topics,
		MailboxRooms:  h.mailbox.roomCount(),
	})
}

func (h *hub) serveSignal(w http.ResponseWriter, r *http.Request) {
	origin := r.Header.Get("Origin")
	if !h.origins.allows(origin) {
		http.Error(w, "origin not allowed", http.StatusForbidden)
		return
	}
	if !strings.EqualFold(r.Header.Get("Upgrade"), "websocket") {
		w.Header().Set("Upgrade", "websocket")
		http.Error(w, "WebSocket required", http.StatusUpgradeRequired)
		return
	}

	ip := clientIP(r, h.cfg.TrustProxy)
	release, status, reason := h.acquire(ip)
	if status != 0 {
		http.Error(w, reason, status)
		return
	}
	defer release()

	// Origin already checked strictly above; coder/websocket's own pattern check
	// only matches hostnames, so allow "*" after our explicit validation.
	ws, err := websocket.Accept(w, r, &websocket.AcceptOptions{
		InsecureSkipVerify: true,
		CompressionMode:    websocket.CompressionDisabled,
	})
	if err != nil {
		return
	}
	ws.SetReadLimit(h.cfg.MaxMsgBytes)

	ctx, cancel := context.WithCancel(r.Context())
	if h.cfg.MaxConnDuration > 0 {
		ctx, cancel = context.WithTimeout(r.Context(), h.cfg.MaxConnDuration)
	}
	defer cancel()

	c := &client{
		send:   make(chan []byte, 64),
		topics: make(map[string]struct{}),
		close:  cancel,
	}
	h.register(c)
	defer func() {
		h.unregister(c)
		_ = ws.Close(websocket.StatusNormalClosure, "")
	}()

	// Writer + keepalive ping goroutine.
	writeDone := make(chan struct{})
	go func() {
		defer close(writeDone)
		var pingTicker *time.Ticker
		var pingC <-chan time.Time
		if h.cfg.PingInterval > 0 {
			pingTicker = time.NewTicker(h.cfg.PingInterval)
			defer pingTicker.Stop()
			pingC = pingTicker.C
		}
		for {
			select {
			case <-ctx.Done():
				return
			case msg := <-c.send:
				wctx, wcancel := context.WithTimeout(ctx, h.cfg.WriteTimeout)
				err := ws.Write(wctx, websocket.MessageText, msg)
				wcancel()
				if err != nil {
					cancel()
					return
				}
			case <-pingC:
				pctx, pcancel := context.WithTimeout(ctx, h.cfg.WriteTimeout)
				err := ws.Ping(pctx)
				pcancel()
				if err != nil {
					cancel()
					return
				}
			}
		}
	}()

	var limiter *rate.Limiter
	if h.cfg.RateBytesPerSec > 0 {
		burst := h.cfg.RateBurstBytes
		if burst < int(h.cfg.MaxMsgBytes) {
			burst = int(h.cfg.MaxMsgBytes)
		}
		limiter = rate.NewLimiter(rate.Limit(h.cfg.RateBytesPerSec), burst)
	}

	for {
		_, data, err := ws.Read(ctx)
		if err != nil {
			break
		}
		if limiter != nil && len(data) > 0 {
			if err := limiter.WaitN(ctx, len(data)); err != nil {
				break
			}
		}
		var msg clientMsg
		if err := json.Unmarshal(data, &msg); err != nil {
			continue
		}
		if msg.Topic == "" || len(msg.Topic) > h.cfg.MaxTopicLen {
			_ = ws.Close(websocket.StatusPolicyViolation, "invalid topic")
			break
		}
		switch msg.Type {
		case "subscribe":
			if !h.subscribe(c, msg.Topic) {
				_ = ws.Close(websocket.StatusPolicyViolation, "subscription limit exceeded")
				cancel()
				goto done
			}
		case "unsubscribe":
			h.unsubscribe(c, msg.Topic)
		case "publish":
			if len(msg.Payload) == 0 {
				continue
			}
			h.publish(msg.Topic, msg.Payload)
		}
	}

done:
	cancel()
	<-writeDone
}

func clientIP(r *http.Request, trustProxy bool) string {
	if trustProxy {
		if ip := strings.TrimSpace(r.Header.Get("Fly-Client-IP")); ip != "" {
			if parsed := net.ParseIP(ip); parsed != nil {
				return parsed.String()
			}
		}
		if xff := r.Header.Get("X-Forwarded-For"); xff != "" {
			first := strings.TrimSpace(strings.Split(xff, ",")[0])
			if parsed := net.ParseIP(first); parsed != nil {
				return parsed.String()
			}
		}
	}
	if host, _, err := net.SplitHostPort(r.RemoteAddr); err == nil && host != "" {
		return host
	}
	return r.RemoteAddr
}

func envStr(name, def string) string {
	if v := strings.TrimSpace(os.Getenv(name)); v != "" {
		return v
	}
	return def
}

func envInt(name string, def int) int {
	v := strings.TrimSpace(os.Getenv(name))
	if v == "" {
		return def
	}
	n, err := strconv.Atoi(v)
	if err != nil {
		log.Fatalf("invalid %s=%q: %v", name, v, err)
	}
	return n
}

func envDuration(name string, def time.Duration) time.Duration {
	v := strings.TrimSpace(os.Getenv(name))
	if v == "" {
		return def
	}
	d, err := time.ParseDuration(v)
	if err != nil {
		log.Fatalf("invalid %s=%q: %v", name, v, err)
	}
	return d
}

func envBool(name string, def bool) bool {
	v := strings.TrimSpace(os.Getenv(name))
	if v == "" {
		return def
	}
	b, err := strconv.ParseBool(v)
	if err != nil {
		log.Fatalf("invalid %s=%q: %v", name, v, err)
	}
	return b
}

func splitCSV(raw string) []string {
	var out []string
	for _, part := range strings.Split(raw, ",") {
		if s := strings.TrimSpace(part); s != "" {
			out = append(out, s)
		}
	}
	return out
}

func main() {
	cfg, err := configFromEnv()
	if err != nil {
		log.Fatalf("config: %v", err)
	}
	h, err := newHub(cfg)
	if err != nil {
		log.Fatalf("hub: %v", err)
	}
	// Periodically prune expired mailbox rooms.
	pruneStop := make(chan struct{})
	go func() {
		t := time.NewTicker(1 * time.Hour)
		defer t.Stop()
		for {
			select {
			case <-pruneStop:
				return
			case now := <-t.C:
				h.mailbox.pruneExpired(now)
			}
		}
	}()
	defer close(pruneStop)
	srv := &http.Server{
		Addr:              cfg.ListenAddr,
		Handler:           h.handler(),
		ReadHeaderTimeout: 10 * time.Second,
	}

	errCh := make(chan error, 1)
	go func() {
		log.Printf("shamrock relay listening on %s (origins=%v maxClients=%d maxPerIP=%d rate=%.0fB/s)",
			cfg.ListenAddr, cfg.AllowedOrigins, cfg.MaxClients, cfg.MaxPerIP, cfg.RateBytesPerSec)
		if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			errCh <- err
		}
	}()

	sig := make(chan os.Signal, 1)
	signal.Notify(sig, syscall.SIGINT, syscall.SIGTERM)
	select {
	case s := <-sig:
		log.Printf("received %s, shutting down", s)
	case err := <-errCh:
		log.Fatalf("listen: %v", err)
	}

	h.closeAll()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = srv.Shutdown(ctx)
	fmt.Println("shutdown complete")
}
