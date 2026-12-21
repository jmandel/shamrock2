// WebSocket-only, Origin-gated, rate-limited DERP relay for Shamrock 2 on a
// scale-to-zero Fly Sprite (or any HTTPS-terminating single-instance host).
package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"tailscale.com/derp/derpserver"
	"tailscale.com/tailcfg"
	"tailscale.com/types/key"
	"tailscale.com/types/logger"
)

type config struct {
	ListenAddr       string
	DERPHostname     string
	DERPPort         int
	RegionID         tailcfg.DERPRegionID
	RegionCode       string
	RegionName       string
	AllowedOrigins   []string
	MaxClients       int
	MaxPerIP         int
	RateBytesPerSec  uint64
	RateBurstBytes   uint64
	MaxConnDuration  time.Duration
	TCPWriteTimeout  time.Duration
	TrustProxy       bool
	KeyFile          string
	InsecureForTests bool
}

func configFromEnv() (config, error) {
	cfg := config{
		ListenAddr:      envStr("LISTEN_ADDR", ":8080"),
		DERPHostname:    strings.TrimSpace(os.Getenv("DERP_HOSTNAME")),
		DERPPort:        envInt("DERP_PORT", 443),
		RegionID:        tailcfg.DERPRegionID(envInt("REGION_ID", 900)),
		RegionCode:      envStr("REGION_CODE", "shamrock"),
		RegionName:      envStr("REGION_NAME", "Shamrock Relay"),
		AllowedOrigins:  splitCSV(envStr("ALLOWED_ORIGINS", "https://joshuamandel.com")),
		MaxClients:      envInt("MAX_CLIENTS", 256),
		MaxPerIP:        envInt("MAX_PER_IP", 48),
		RateBytesPerSec: envUint64("RATE_BYTES_PER_SEC", 64*1024),
		RateBurstBytes:  envUint64("RATE_BURST_BYTES", 128*1024),
		MaxConnDuration: envDuration("MAX_CONN_DURATION", 6*time.Hour),
		TCPWriteTimeout: envDuration("TCP_WRITE_TIMEOUT", 15*time.Second),
		TrustProxy:      envBool("TRUST_PROXY", true),
		KeyFile:         strings.TrimSpace(os.Getenv("KEY_FILE")),
	}
	if len(cfg.AllowedOrigins) == 0 {
		return cfg, errors.New("ALLOWED_ORIGINS must contain at least one origin")
	}
	if cfg.DERPPort < 1 || cfg.DERPPort > 65535 {
		return cfg, fmt.Errorf("invalid DERP_PORT %d", cfg.DERPPort)
	}
	if cfg.MaxClients < 1 || cfg.MaxPerIP < 1 {
		return cfg, errors.New("MAX_CLIENTS and MAX_PER_IP must be >= 1")
	}
	return cfg, nil
}

type originMatcher struct {
	exact    map[string]struct{}
	wildcard []string // "<scheme>://<host>:" prefixes for explicit ":*" entries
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
		portStr := origin[len(prefix):]
		if port, err := strconv.Atoi(portStr); err == nil && port >= 1 && port <= 65535 {
			return true
		}
	}
	return false
}

type connLimiter struct {
	mu         sync.Mutex
	maxTotal   int
	maxPerIP   int
	total      int
	perIP      map[string]int
}

func newConnLimiter(maxTotal, maxPerIP int) *connLimiter {
	return &connLimiter{
		maxTotal: maxTotal,
		maxPerIP: maxPerIP,
		perIP:    make(map[string]int),
	}
}

func (l *connLimiter) acquire(ip string) (release func(), status int, reason string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.total >= l.maxTotal {
		return nil, http.StatusServiceUnavailable, "relay at capacity"
	}
	if l.perIP[ip] >= l.maxPerIP {
		return nil, http.StatusTooManyRequests, "too many connections from IP"
	}
	l.total++
	l.perIP[ip]++
	var once sync.Once
	return func() {
		once.Do(func() {
			l.mu.Lock()
			defer l.mu.Unlock()
			l.total--
			if l.perIP[ip] <= 1 {
				delete(l.perIP, ip)
			} else {
				l.perIP[ip]--
			}
		})
	}, 0, ""
}

func (l *connLimiter) active() int {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.total
}

type relay struct {
	cfg     config
	origins originMatcher
	limiter *connLimiter
	ds      *derpserver.Server
	handler http.Handler
}

func newRelay(cfg config, logf logger.Logf) (*relay, error) {
	nk, err := loadOrCreateKey(cfg.KeyFile)
	if err != nil {
		return nil, fmt.Errorf("load node key: %w", err)
	}
	ds := derpserver.New(nk, logf)
	ds.SetTCPWriteTimeout(cfg.TCPWriteTimeout)
	if cfg.RateBytesPerSec > 0 {
		ds.UpdateRateLimits(derpserver.RateConfig{
			PerClientRateLimitBytesPerSec: cfg.RateBytesPerSec,
			PerClientRateBurstBytes:       cfg.RateBurstBytes,
		})
	}

	// Reject non-WebSocket DERP upgrades so stock CLI/tailscaled binary upgrades
	// are refused and only browser WebSocket DERP ("derp" subprotocol) works.
	wsOnly := derpserver.AddWebSocketSupport(ds, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Upgrade", "websocket")
		http.Error(w, "WebSocket DERP required", http.StatusUpgradeRequired)
	}))

	r := &relay{
		cfg:     cfg,
		origins: newOriginMatcher(cfg.AllowedOrigins),
		limiter: newConnLimiter(cfg.MaxClients, cfg.MaxPerIP),
		ds:      ds,
	}

	mux := http.NewServeMux()
	mux.HandleFunc("/derp", func(w http.ResponseWriter, req *http.Request) {
		r.serveDERP(w, req, wsOnly)
	})
	mux.HandleFunc("/derp/probe", r.serveProbe)
	mux.HandleFunc("/derpmap.json", r.serveDERPMap)
	mux.HandleFunc("/healthz", r.serveHealthz)
	r.handler = mux
	return r, nil
}

func (rl *relay) Close() error {
	return rl.ds.Close()
}

func (rl *relay) serveDERP(w http.ResponseWriter, r *http.Request, wsOnly http.Handler) {
	origin := r.Header.Get("Origin")
	if !rl.origins.allows(origin) {
		http.Error(w, "origin not allowed", http.StatusForbidden)
		return
	}
	if !strings.EqualFold(r.Header.Get("Upgrade"), "websocket") || !hasSubprotocol(r.Header.Get("Sec-Websocket-Protocol"), "derp") {
		w.Header().Set("Upgrade", "websocket")
		http.Error(w, "WebSocket DERP required", http.StatusUpgradeRequired)
		return
	}

	ip := clientIP(r, rl.cfg.TrustProxy)
	release, status, reason := rl.limiter.acquire(ip)
	if status != 0 {
		http.Error(w, reason, status)
		return
	}
	defer release()

	ctx := r.Context()
	if rl.cfg.MaxConnDuration > 0 {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, rl.cfg.MaxConnDuration)
		defer cancel()
	}
	wsOnly.ServeHTTP(w, r.WithContext(ctx))
}

func (rl *relay) serveProbe(w http.ResponseWriter, r *http.Request) {
	origin := r.Header.Get("Origin")
	if !rl.origins.allows(origin) {
		http.Error(w, "origin not allowed", http.StatusForbidden)
		return
	}
	setCORSHeaders(w, origin)
	w.Header().Set("Cache-Control", "no-store")
	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	w.WriteHeader(http.StatusOK)
}

func (rl *relay) serveDERPMap(w http.ResponseWriter, r *http.Request) {
	origin := r.Header.Get("Origin")
	if origin != "" {
		if !rl.origins.allows(origin) {
			http.Error(w, "origin not allowed", http.StatusForbidden)
			return
		}
		setCORSHeaders(w, origin)
	} else if r.Method == http.MethodOptions {
		http.Error(w, "origin not allowed", http.StatusForbidden)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}

	host := rl.cfg.DERPHostname
	if host == "" {
		host = requestHostname(r)
	}
	if !isSafeHostname(host) {
		http.Error(w, "missing DERP hostname", http.StatusBadRequest)
		return
	}

	dm := &tailcfg.DERPMap{
		Regions: map[tailcfg.DERPRegionID]*tailcfg.DERPRegion{
			rl.cfg.RegionID: {
				RegionID:   rl.cfg.RegionID,
				RegionCode: rl.cfg.RegionCode,
				RegionName: rl.cfg.RegionName,
				Nodes: []*tailcfg.DERPNode{
					{
						Name:             fmt.Sprintf("%da", rl.cfg.RegionID),
						RegionID:         rl.cfg.RegionID,
						HostName:         host,
						DERPPort:         rl.cfg.DERPPort,
						STUNOnly:         false,
						STUNPort:         -1,
						InsecureForTests: rl.cfg.InsecureForTests,
					},
				},
			},
		},
	}

	w.Header().Set("Content-Type", "application/json")
	if r.Method == http.MethodHead {
		w.WriteHeader(http.StatusOK)
		return
	}
	_ = json.NewEncoder(w).Encode(dm)
}

func (rl *relay) serveHealthz(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(struct {
		OK            bool `json:"ok"`
		ActiveClients int  `json:"activeClients"`
		MaxClients    int  `json:"maxClients"`
	}{
		OK:            true,
		ActiveClients: rl.limiter.active(),
		MaxClients:    rl.cfg.MaxClients,
	})
}

func setCORSHeaders(w http.ResponseWriter, origin string) {
	w.Header().Set("Access-Control-Allow-Origin", origin)
	w.Header().Add("Vary", "Origin")
	w.Header().Set("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS")
	w.Header().Set("Access-Control-Allow-Headers", "Tailcat-Mode, If-None-Match")
	w.Header().Set("Access-Control-Max-Age", "600")
}

func hasSubprotocol(header, target string) bool {
	for _, part := range strings.Split(header, ",") {
		if strings.EqualFold(strings.TrimSpace(part), target) {
			return true
		}
	}
	return false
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

func requestHostname(r *http.Request) string {
	raw := strings.TrimSpace(r.Host)
	if raw == "" {
		return ""
	}
	if u, err := url.Parse("https://" + raw); err == nil {
		return u.Hostname()
	}
	return ""
}

func isSafeHostname(h string) bool {
	if h == "" || len(h) > 253 {
		return false
	}
	for _, ch := range h {
		if (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') || ch == '.' || ch == '-' {
			continue
		}
		return false
	}
	return true
}

func loadOrCreateKey(path string) (key.NodePrivate, error) {
	if path == "" {
		return key.NewNode(), nil
	}
	data, err := os.ReadFile(path)
	if err == nil {
		var k key.NodePrivate
		if err := k.UnmarshalText([]byte(strings.TrimSpace(string(data)))); err != nil {
			return key.NodePrivate{}, fmt.Errorf("parse %s: %w", path, err)
		}
		return k, nil
	}
	if !os.IsNotExist(err) {
		return key.NodePrivate{}, err
	}
	k := key.NewNode()
	text, err := k.MarshalText()
	if err != nil {
		return key.NodePrivate{}, err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return key.NodePrivate{}, err
	}
	if err := os.WriteFile(path, append(text, '\n'), 0o600); err != nil {
		return key.NodePrivate{}, err
	}
	return k, nil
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

func envUint64(name string, def uint64) uint64 {
	v := strings.TrimSpace(os.Getenv(name))
	if v == "" {
		return def
	}
	n, err := strconv.ParseUint(v, 10, 64)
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
	rl, err := newRelay(cfg, log.Printf)
	if err != nil {
		log.Fatalf("init relay: %v", err)
	}
	defer rl.Close()

	srv := &http.Server{
		Addr:              cfg.ListenAddr,
		Handler:           rl.handler,
		ReadHeaderTimeout: 10 * time.Second,
	}

	errCh := make(chan error, 1)
	go func() {
		log.Printf("shamrock sprite-derp listening on %s (region=%d/%s origins=%v maxClients=%d maxPerIP=%d rate=%dB/s)",
			cfg.ListenAddr, cfg.RegionID, cfg.RegionCode, cfg.AllowedOrigins, cfg.MaxClients, cfg.MaxPerIP, cfg.RateBytesPerSec)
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

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = srv.Shutdown(ctx)
}
