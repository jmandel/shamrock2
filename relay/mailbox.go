package main

import (
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"golang.org/x/time/rate"
)

type mailboxEntry struct {
	Seq     uint64 `json:"seq"`
	Ts      int64  `json:"ts"`
	Payload string `json:"payload"`
}

type mailboxRoom struct {
	Seq       uint64         `json:"seq"`
	UpdatedAt int64          `json:"updatedAt"`
	Entries   []mailboxEntry `json:"entries"`
}

type mailboxConfig struct {
	DataDir          string
	MaxRooms         int
	MaxEntriesPerRm  int
	MaxEntryBytes    int
	TTL              time.Duration
	WriteRatePerMin  float64
	WriteBurst       int
}

type mailboxStore struct {
	cfg       mailboxConfig
	mu        sync.Mutex
	rooms     map[string]*mailboxRoom
	ipLimiter map[string]*ipBucket
}

type ipBucket struct {
	lim      *rate.Limiter
	lastSeen time.Time
}

func newMailboxStore(cfg mailboxConfig) (*mailboxStore, error) {
	if cfg.MaxRooms < 1 {
		cfg.MaxRooms = 2048
	}
	if cfg.MaxEntriesPerRm < 1 {
		cfg.MaxEntriesPerRm = 64
	}
	if cfg.MaxEntryBytes < 1024 {
		cfg.MaxEntryBytes = 128 * 1024
	}
	if cfg.TTL <= 0 {
		cfg.TTL = 30 * 24 * time.Hour
	}
	if cfg.WriteRatePerMin <= 0 {
		cfg.WriteRatePerMin = 60
	}
	if cfg.WriteBurst < 1 {
		cfg.WriteBurst = 20
	}

	s := &mailboxStore{
		cfg:       cfg,
		rooms:     make(map[string]*mailboxRoom),
		ipLimiter: make(map[string]*ipBucket),
	}
	if cfg.DataDir != "" {
		if err := os.MkdirAll(cfg.DataDir, 0o700); err != nil {
			return nil, err
		}
		if err := s.loadFromDisk(); err != nil {
			return nil, err
		}
	}
	s.pruneExpired(time.Now())
	return s, nil
}

func isValidMailboxTopic(topic string) bool {
	if len(topic) != 32 {
		return false
	}
	for i := 0; i < len(topic); i++ {
		c := topic[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return false
		}
	}
	return true
}

func (s *mailboxStore) roomPath(topic string) string {
	return filepath.Join(s.cfg.DataDir, topic+".json")
}

func (s *mailboxStore) loadFromDisk() error {
	entries, err := os.ReadDir(s.cfg.DataDir)
	if err != nil {
		return err
	}
	for _, de := range entries {
		if de.IsDir() || !strings.HasSuffix(de.Name(), ".json") {
			continue
		}
		topic := strings.TrimSuffix(de.Name(), ".json")
		if !isValidMailboxTopic(topic) {
			continue
		}
		data, err := os.ReadFile(s.roomPath(topic))
		if err != nil {
			continue
		}
		var rm mailboxRoom
		if err := json.Unmarshal(data, &rm); err != nil {
			continue
		}
		s.rooms[topic] = &rm
	}
	return nil
}

func (s *mailboxStore) saveRoomLocked(topic string, rm *mailboxRoom) error {
	if s.cfg.DataDir == "" {
		return nil
	}
	data, err := json.Marshal(rm)
	if err != nil {
		return err
	}
	path := s.roomPath(topic)
	tmp := path + ".tmp"
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	if _, err := f.Write(data); err != nil {
		_ = f.Close()
		_ = os.Remove(tmp)
		return err
	}
	if err := f.Sync(); err != nil {
		_ = f.Close()
		_ = os.Remove(tmp)
		return err
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return os.Rename(tmp, path)
}

func (s *mailboxStore) removeRoomFileLocked(topic string) {
	if s.cfg.DataDir == "" {
		return
	}
	_ = os.Remove(s.roomPath(topic))
}

func (s *mailboxStore) pruneExpired(now time.Time) int {
	cutoff := now.Add(-s.cfg.TTL).UnixMilli()
	s.mu.Lock()
	defer s.mu.Unlock()
	removed := 0
	for topic, rm := range s.rooms {
		if rm.UpdatedAt < cutoff {
			delete(s.rooms, topic)
			s.removeRoomFileLocked(topic)
			removed++
		}
	}
	// Prune idle IP rate-limit buckets older than 15 minutes.
	ipCutoff := now.Add(-15 * time.Minute)
	for ip, b := range s.ipLimiter {
		if b.lastSeen.Before(ipCutoff) {
			delete(s.ipLimiter, ip)
		}
	}
	return removed
}

func (s *mailboxStore) allowWrite(ip string, now time.Time) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	b := s.ipLimiter[ip]
	if b == nil {
		b = &ipBucket{
			lim: rate.NewLimiter(rate.Limit(s.cfg.WriteRatePerMin/60.0), s.cfg.WriteBurst),
		}
		s.ipLimiter[ip] = b
	}
	b.lastSeen = now
	return b.lim.AllowN(now, 1)
}

func (s *mailboxStore) roomCount() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.rooms)
}

func (s *mailboxStore) getSince(topic string, since uint64) (head uint64, entries []mailboxEntry) {
	s.mu.Lock()
	defer s.mu.Unlock()
	rm := s.rooms[topic]
	if rm == nil {
		return 0, []mailboxEntry{}
	}
	out := make([]mailboxEntry, 0, len(rm.Entries))
	for _, e := range rm.Entries {
		if e.Seq > since {
			out = append(out, e)
		}
	}
	return rm.Seq, out
}

var errMailboxConflict = errors.New("expectedSeq mismatch")

func (s *mailboxStore) appendCAS(
	topic string,
	expectedSeq uint64,
	payload string,
	compact bool,
	now time.Time,
) (newEntry mailboxEntry, conflictHead uint64, missed []mailboxEntry, err error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	rm := s.rooms[topic]
	if rm == nil {
		if expectedSeq != 0 {
			return mailboxEntry{}, 0, []mailboxEntry{}, errMailboxConflict
		}
		if len(s.rooms) >= s.cfg.MaxRooms {
			s.evictOldestLocked()
		}
		rm = &mailboxRoom{}
		s.rooms[topic] = rm
	}

	if rm.Seq != expectedSeq {
		out := make([]mailboxEntry, 0, len(rm.Entries))
		for _, e := range rm.Entries {
			if e.Seq > expectedSeq {
				out = append(out, e)
			}
		}
		// If the room compacted past expectedSeq (or expectedSeq > rm.Seq), return all retained entries.
		if len(out) == 0 && len(rm.Entries) > 0 && expectedSeq < rm.Seq {
			out = append(out, rm.Entries...)
		}
		return mailboxEntry{}, rm.Seq, out, errMailboxConflict
	}

	nextSeq := rm.Seq + 1
	ts := now.UnixMilli()
	entry := mailboxEntry{
		Seq:     nextSeq,
		Ts:      ts,
		Payload: payload,
	}

	prevEntries := rm.Entries
	prevSeq := rm.Seq
	prevUpdated := rm.UpdatedAt

	rm.Seq = nextSeq
	rm.UpdatedAt = ts
	if compact {
		rm.Entries = []mailboxEntry{entry}
	} else {
		rm.Entries = append(rm.Entries, entry)
		if len(rm.Entries) > s.cfg.MaxEntriesPerRm {
			rm.Entries = rm.Entries[len(rm.Entries)-s.cfg.MaxEntriesPerRm:]
		}
	}

	if err := s.saveRoomLocked(topic, rm); err != nil {
		rm.Seq = prevSeq
		rm.UpdatedAt = prevUpdated
		rm.Entries = prevEntries
		return mailboxEntry{}, 0, nil, err
	}
	return entry, nextSeq, nil, nil
}

func (s *mailboxStore) evictOldestLocked() {
	type pair struct {
		topic string
		ts    int64
	}
	list := make([]pair, 0, len(s.rooms))
	for k, v := range s.rooms {
		list = append(list, pair{topic: k, ts: v.UpdatedAt})
	}
	sort.Slice(list, func(i, j int) bool { return list[i].ts < list[j].ts })
	if len(list) > 0 {
		delete(s.rooms, list[0].topic)
		s.removeRoomFileLocked(list[0].topic)
	}
}

func (h *hub) setMailboxCORS(w http.ResponseWriter, origin string) {
	w.Header().Set("Access-Control-Allow-Origin", origin)
	w.Header().Set("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
	w.Header().Set("Access-Control-Allow-Headers", "Content-Type")
	w.Header().Set("Access-Control-Max-Age", "3600")
	w.Header().Set("Vary", "Origin")
}

func (h *hub) serveMailbox(w http.ResponseWriter, r *http.Request) {
	origin := r.Header.Get("Origin")
	if !h.origins.allows(origin) {
		http.Error(w, "origin not allowed", http.StatusForbidden)
		return
	}
	h.setMailboxCORS(w, origin)

	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusNoContent)
		return
	}

	topic := strings.TrimPrefix(r.URL.Path, "/mailbox/")
	if !isValidMailboxTopic(topic) {
		http.Error(w, "invalid mailbox topic", http.StatusBadRequest)
		return
	}

	switch r.Method {
	case http.MethodGet:
		var since uint64
		if raw := strings.TrimSpace(r.URL.Query().Get("since")); raw != "" {
			v, err := strconv.ParseUint(raw, 10, 64)
			if err != nil {
				http.Error(w, "invalid since parameter", http.StatusBadRequest)
				return
			}
			since = v
		}
		head, entries := h.mailbox.getSince(topic, since)
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		_ = json.NewEncoder(w).Encode(struct {
			Seq     uint64         `json:"seq"`
			Entries []mailboxEntry `json:"entries"`
		}{Seq: head, Entries: entries})

	case http.MethodPost:
		ip := clientIP(r, h.cfg.TrustProxy)
		if !h.mailbox.allowWrite(ip, time.Now()) {
			http.Error(w, "rate limit exceeded", http.StatusTooManyRequests)
			return
		}
		maxBody := int64(h.mailbox.cfg.MaxEntryBytes) + 1024
		body, err := io.ReadAll(io.LimitReader(r.Body, maxBody+1))
		if err != nil {
			http.Error(w, "read failed", http.StatusBadRequest)
			return
		}
		if int64(len(body)) > maxBody {
			http.Error(w, "payload too large", http.StatusRequestEntityTooLarge)
			return
		}
		var req struct {
			ExpectedSeq uint64 `json:"expectedSeq"`
			Payload     string `json:"payload"`
			Compact     bool   `json:"compact"`
		}
		if err := json.Unmarshal(body, &req); err != nil {
			http.Error(w, "invalid json", http.StatusBadRequest)
			return
		}
		if len(req.Payload) == 0 || len(req.Payload) > h.mailbox.cfg.MaxEntryBytes {
			http.Error(w, "invalid payload size", http.StatusBadRequest)
			return
		}

		entry, head, missed, err := h.mailbox.appendCAS(topic, req.ExpectedSeq, req.Payload, req.Compact, time.Now())
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		if errors.Is(err, errMailboxConflict) {
			w.WriteHeader(http.StatusConflict)
			_ = json.NewEncoder(w).Encode(struct {
				Seq     uint64         `json:"seq"`
				Entries []mailboxEntry `json:"entries"`
			}{Seq: head, Entries: missed})
			return
		}
		if err != nil {
			log.Printf("mailbox persist error topic=%s: %v", topic, err)
			http.Error(w, "storage error", http.StatusInternalServerError)
			return
		}

		// Notify any currently online WebSocket subscribers of the newly committed encrypted entry.
		if rawEntry, err := json.Marshal(entry); err == nil {
			h.publish("mb:"+topic, json.RawMessage(rawEntry))
		}

		_ = json.NewEncoder(w).Encode(struct {
			Seq uint64 `json:"seq"`
			Ts  int64  `json:"ts"`
		}{Seq: entry.Seq, Ts: entry.Ts})

	default:
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
	}
}
