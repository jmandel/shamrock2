// Lazy-loaded Tailscale tailcat (WASM over DERP WebSockets) fallback transport.
// Zero bytes of tailcat WASM are fetched unless WebRTC ICE fails for a peer or
// another peer in the room announces a fallback address on the existing
// signaling sockets. Uses the same room-name trust model as Trystero SDP.
//
// Wire framing over each tailcat TCP stream:
//   [u32be len][u8 type][payload]   (len = 1 + payload.length, max 1 MiB)
//   type 0x00: Hello    (UTF-8 JSON {"peerId":"..."}; dialer checks expectedPeerId)
//   type 0x01: Game     (opaque Shamrock core packet bytes)
//   type 0x02: Ping     (empty)
//   type 0x03: Pong     (empty)
// Clean stream EOF indicates normal peer departure (no automatic redial until
// the peer announces again). Abrupt drops (silence/IO errors) retry briefly
// within FALLBACK_DEADLINE_MS and then settle back to idle rather than showing
// a false "Couldn't connect" error for a player who simply left.

const MAX_FRAME = 1_048_576;
const MAX_QUEUE_PACKETS = 64;
const MAX_QUEUE_BYTES = 512 * 1024;
const HELLO_TIMEOUT_MS = 10_000;
const DIAL_TIMEOUT_MS = 25_000;
const MAP_FAILOVER_TIMEOUT_MS = 8_000;
const WASM_BOOT_TIMEOUT_MS = 30_000;
const FALLBACK_DEADLINE_MS = 35_000;
const PING_INTERVAL_MS = 15_000;
const SILENCE_TIMEOUT_MS = 35_000;
const ANNOUNCE_MIN_INTERVAL_MS = 35_000;
const REPLY_MIN_INTERVAL_MS = 5_000;
const MSG_MAX_AGE_MS = 120_000;
const MAX_DIAL_RETRIES = 4;

const enc = new TextEncoder();
const dec = new TextDecoder();

// Go WASM singleton: instantiated at most once per page lifetime.
let wasmBootPromise = null;
let wasmLoadMs = null;
let nextAnnounceGen = 0;

function loadScriptOnce(src) {
  return new Promise((resolve, reject) => {
    if (typeof globalThis.Go === 'function') return resolve();
    const existing = document.querySelector('script[data-tailcat-exec="1"]');
    if (existing) {
      if (existing.dataset.tailcatState === 'loaded') return resolve();
      if (existing.dataset.tailcatState === 'error') existing.remove();
      else {
        existing.addEventListener('load', () => resolve(), { once: true });
        existing.addEventListener('error', () => reject(new Error('Failed to load wasm_exec.js')), { once: true });
        return;
      }
    }
    const s = document.createElement('script');
    s.src = src;
    s.dataset.tailcatExec = '1';
    s.dataset.tailcatState = 'loading';
    s.onload = () => { s.dataset.tailcatState = 'loaded'; resolve(); };
    s.onerror = () => { s.dataset.tailcatState = 'error'; s.remove(); reject(new Error('Failed to load wasm_exec.js')); };
    document.head.append(s);
  });
}

async function fetchWasmBytes(baseUrl) {
  const gzUrl = new URL('./vendor/tailcat/tailcat.wasm.gz', baseUrl);
  const gz = await fetch(gzUrl, { cache: 'default' });
  if (gz.ok && gz.body && typeof DecompressionStream === 'function') {
    const stream = gz.body.pipeThrough(new DecompressionStream('gzip'));
    return new Response(stream).arrayBuffer();
  }
  const rawUrl = new URL('./vendor/tailcat/tailcat.wasm', baseUrl);
  const raw = await fetch(rawUrl, { cache: 'default' });
  if (!raw.ok) throw new Error(`tailcat wasm HTTP ${raw.status}`);
  return raw.arrayBuffer();
}

function ensureWasmLoaded() {
  if (wasmBootPromise) return wasmBootPromise;
  const started = performance.now();
  wasmBootPromise = (async () => {
    await loadScriptOnce(new URL('./vendor/tailcat/wasm_exec.js', import.meta.url).toString());
    if (typeof globalThis.Go !== 'function') throw new Error('Go WASM runtime unavailable');
    const bytes = await fetchWasmBytes(import.meta.url);
    const go = new globalThis.Go();
    const { instance } = await WebAssembly.instantiate(bytes, go.importObject);
    let timer;
    const ready = new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('tailcat WASM boot timeout')), WASM_BOOT_TIMEOUT_MS);
      globalThis.onTailcatReady = () => { clearTimeout(timer); resolve(); };
      Promise.resolve(go.run(instance)).then(
        () => { clearTimeout(timer); reject(new Error('tailcat WASM exited prematurely')); },
        (err) => { clearTimeout(timer); reject(err instanceof Error ? err : new Error(String(err))); },
      );
    });
    await ready;
    wasmLoadMs = Math.round(performance.now() - started);
  })().catch((err) => {
    wasmBootPromise = null;
    throw err;
  });
  return wasmBootPromise;
}

async function sha256(text) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(text)));
}
const toHex = (u8) => Array.from(u8, (b) => b.toString(16).padStart(2, '0')).join('');
const toB64 = (u8) => {
  let s = '';
  for (let i = 0; i < u8.length; i++) s += String.fromCharCode(u8[i]);
  return btoa(s);
};
const fromB64 = (s) => {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
};

async function deriveChannelCrypto(roomId) {
  const topicHash = toHex(await sha256(`shamrock-p2p:tc:${roomId}`)).slice(0, 24);
  const topic = `tc:${topicHash}`;
  const keyBytes = await sha256(`shamrock-p2p:tc-key:${roomId}`);
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
  const aad = enc.encode(`${topic}|1`);
  return {
    topic,
    async seal(obj) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad }, key, enc.encode(JSON.stringify(obj))));
      const out = new Uint8Array(12 + ct.length);
      out.set(iv, 0);
      out.set(ct, 12);
      return toB64(out);
    },
    async open(b64) {
      if (typeof b64 !== 'string' || b64.length < 36 || b64.length > 4096) return null;
      const raw = fromB64(b64);
      if (raw.length <= 28) return null;
      const iv = raw.subarray(0, 12);
      const ct = raw.subarray(12);
      const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: aad }, key, ct);
      return JSON.parse(dec.decode(pt));
    },
  };
}

function encodeFrame(type, payload) {
  const n = payload ? payload.length : 0;
  const buf = new Uint8Array(5 + n);
  new DataView(buf.buffer).setUint32(0, 1 + n, false);
  buf[4] = type;
  if (n) buf.set(payload, 5);
  return buf;
}

/**
 * Create a per-room tailcat fallback controller that shares Trystero's open
 * signaling sockets without patching Trystero's bundles.
 */
export function createTailcatFallback({
  roomId,
  selfId,
  mode, // 'nostr' | 'websocket-signaling'
  lib,
  derpMapUrl,
  derpMapUrls,
  discoveryTime,
  hasRtcPeer,
  onPeerOpen,
  onPeerClose,
  onPeerMessage,
  onStateChange,
  onEvent = () => {},
  timings = {},
}) {
  const mapUrls = Array.isArray(derpMapUrls) && derpMapUrls.length
    ? derpMapUrls.filter((u) => typeof u === 'string' && u)
    : (derpMapUrl ? [derpMapUrl] : []);
  const fallbackDeadlineMs = timings.fallbackDeadlineMs ?? FALLBACK_DEADLINE_MS;
  const silenceTimeoutMs = timings.silenceTimeoutMs ?? SILENCE_TIMEOUT_MS;
  const pingIntervalMs = timings.pingIntervalMs ?? PING_INTERVAL_MS;
  const dialTimeoutMs = timings.dialTimeoutMs ?? DIAL_TIMEOUT_MS;
  const mapFailoverTimeoutMs = timings.mapFailoverTimeoutMs ?? MAP_FAILOVER_TIMEOUT_MS;
  const loadWasm = timings.ensureWasmLoaded ?? ensureWasmLoaded;
  let stopped = false;
  let state = 'idle'; // 'idle' | 'loading' | 'listening' | 'failed'
  let listener = null;
  let activeMapIdx = 0;
  let startPromise = null;
  let announceGen = 0;
  let loggedAnnounceGen = 0;
  let lastAnnounceAt = 0;
  let announceTimer = null;
  let socketPollTimer = null;
  let deadlineTimer = null;
  let genericPending = false;
  let cryptoCtx = null;

  const listenerAbort = new AbortController();
  const links = new Map();       // peerId -> LinkController
  const remoteAddrs = new Map(); // peerId -> { addr, gen }
  const seenRemote = new Map();  // peerId -> { addr, gen, lastDialAt }
  const activeDials = new Map(); // peerId -> { cancel, addr }
  const pendingPeers = new Set();// peerIds needing fallback (ICE failed or targeted announce)
  const everLinked = new Set();  // peerIds that already completed a tailcat handshake
  const retryCounts = new Map(); // peerId -> count
  const retryTimers = new Map(); // key -> timerId

  const watchedSockets = new WeakMap(); // WebSocket -> { subId, subscribed }
  let dials = 0, accepted = 0, errors = 0;
  const lastError = { category: null };

  const emitState = (next) => {
    state = next;
    onStateChange?.({
      state,
      activePeers: links.size,
      dials,
      accepted,
      errors,
      loadMs: wasmLoadMs,
      lastError: lastError.category,
    });
  };

  const clearDeadline = () => {
    if (deadlineTimer) { clearTimeout(deadlineTimer); deadlineTimer = null; }
  };

  const armDeadline = () => {
    if (deadlineTimer || stopped) return;
    deadlineTimer = setTimeout(() => {
      deadlineTimer = null;
      if (stopped) return;
      if (links.size === 0 && !hasRtcPeer?.() && (pendingPeers.size > 0 || genericPending)) {
        const hadNeverLinked = genericPending || [...pendingPeers].some((p) => !everLinked.has(p));
        for (const d of activeDials.values()) { try { d.cancel?.(); } catch {} }
        activeDials.clear();
        for (const p of [...pendingPeers]) {
          clearRetryTimer(p);
          if (everLinked.has(p)) remoteAddrs.delete(p);
        }
        clearRetryTimer('__reannounce__');
        pendingPeers.clear();
        genericPending = false;
        if (hadNeverLinked) {
          noteError('fallback-timeout');
          emitState('failed');
        } else {
          // Previously linked peer(s) vanished abruptly: return cleanly to idle.
          reconcileIdleState();
        }
      }
    }, fallbackDeadlineMs);
  };

  const noteError = (category) => {
    errors++;
    lastError.category = category;
    onEvent('tailcat-error', { category });
    emitState(state);
  };

  const clearRetryTimer = (key) => {
    const t = retryTimers.get(key);
    if (t) { clearTimeout(t); retryTimers.delete(key); }
  };

  const setRetryTimer = (key, fn, ms) => {
    clearRetryTimer(key);
    retryTimers.set(key, setTimeout(() => {
      retryTimers.delete(key);
      fn();
    }, ms));
  };

  const attachSocket = (socket) => {
    if (stopped || !cryptoCtx || !socket) return;
    let info = watchedSockets.get(socket);
    if (!info) {
      info = { subId: `tc-${crypto.randomUUID().slice(0, 12)}`, subscribed: false };
      watchedSockets.set(socket, info);
      const sendSub = () => {
        if (stopped || socket.readyState !== WebSocket.OPEN || info.subscribed) return;
        info.subscribed = true;
        try {
          if (mode === 'nostr') socket.send(lib.subscribe(info.subId, cryptoCtx.topic));
          else socket.send(JSON.stringify({ type: 'subscribe', topic: cryptoCtx.topic }));
        } catch { info.subscribed = false; }
      };
      const sig = { signal: listenerAbort.signal };
      socket.addEventListener('open', () => {
        sendSub();
        if (listener && needsAnnounce()) void maybeAnnounce('periodic');
      }, sig);
      socket.addEventListener('close', () => { info.subscribed = false; }, sig);
      socket.addEventListener('message', ({ data }) => {
        if (stopped || typeof data !== 'string' || data.length > 16384) return;
        let encoded = null;
        try {
          const msg = JSON.parse(data);
          if (mode === 'nostr') {
            if (!Array.isArray(msg) || msg[0] !== 'EVENT' || msg[1] !== info.subId) return;
            const ev = msg[2];
            if (!ev || typeof ev.content !== 'string') return;
            encoded = ev.content;
          } else {
            if (!msg || msg.topic !== cryptoCtx.topic || typeof msg.payload !== 'string') return;
            encoded = msg.payload;
          }
        } catch { return; }
        if (encoded) void handleSideChannel(encoded);
      }, sig);
      if (socket.readyState === WebSocket.OPEN) sendSub();
    } else if (socket.readyState === WebSocket.OPEN && !info.subscribed) {
      info.subscribed = true;
      try {
        if (mode === 'nostr') socket.send(lib.subscribe(info.subId, cryptoCtx.topic));
        else socket.send(JSON.stringify({ type: 'subscribe', topic: cryptoCtx.topic }));
      } catch { info.subscribed = false; }
    }
  };

  const pollSockets = () => {
    if (stopped || !cryptoCtx) return;
    try {
      const sockets = lib.getRelaySockets?.() ?? {};
      for (const sock of Object.values(sockets)) attachSocket(sock);
    } catch {}
  };

  const publishEncrypted = async (obj) => {
    if (stopped || !cryptoCtx) return;
    const sealed = await cryptoCtx.seal(obj);
    if (stopped) return;
    const sockets = Object.values(lib.getRelaySockets?.() ?? {});
    let wire;
    if (mode === 'nostr') {
      wire = await lib.createEvent(cryptoCtx.topic, sealed);
    } else {
      wire = JSON.stringify({ type: 'publish', topic: cryptoCtx.topic, payload: sealed });
    }
    if (stopped) return;
    let sent = 0;
    for (const sock of sockets) {
      if (sock?.readyState === WebSocket.OPEN) {
        try { sock.send(wire); sent++; } catch {}
      }
    }
    if (sent && loggedAnnounceGen !== obj.gen) {
      loggedAnnounceGen = obj.gen;
      onEvent('tailcat-announce', { relays: sent, gen: obj.gen });
    }
  };

  const unresolvedPending = () => [...pendingPeers].filter((p) => !links.has(p) && !hasRtcPeer?.(p));

  const needsAnnounce = () => {
    if (stopped || !listener) return false;
    if (unresolvedPending().length > 0) return true;
    return genericPending && links.size === 0 && !hasRtcPeer?.();
  };

  const maybeAnnounce = async (kind = 'periodic') => {
    if (stopped || !listener) return;
    if (document.visibilityState === 'hidden') return;
    if (!needsAnnounce()) return;
    const now = performance.now();
    const minGap = kind === 'initial' ? 0 : kind === 'reply' ? REPLY_MIN_INTERVAL_MS : ANNOUNCE_MIN_INTERVAL_MS;
    if (now - lastAnnounceAt < minGap) return;
    lastAnnounceAt = now;
    const need = unresolvedPending().slice(0, 16);
    await publishEncrypted({
      v: 1,
      peerId: selfId,
      addr: listener.addr,
      gen: announceGen,
      ts: Math.round(discoveryTime()),
      mapIdx: activeMapIdx,
      ...(need.length ? { need } : {}),
    });
  };

  const scheduleAnnounceLoop = () => {
    if (announceTimer) return;
    announceTimer = setInterval(() => {
      if (stopped) return;
      if (listener && needsAnnounce()) void maybeAnnounce('periodic');
    }, ANNOUNCE_MIN_INTERVAL_MS);
  };

  const reconcileIdleState = () => {
    if (stopped) return;
    if (links.size === 0 && !needsAnnounce() && !activeDials.size) {
      clearDeadline();
      if (state === 'listening') emitState('idle');
    }
  };

  const listenOnUrl = (url, maxWaitMs) => {
    let timedOut = false;
    let timer = null;
    const p = globalThis.tailcatListen({
      derpMapURL: url,
      onConnection: (conn) => {
        if (stopped || timedOut) { try { conn.close(); } catch {} return; }
        accepted++;
        onEvent('tailcat-accept');
        void attachConn(conn, null);
      },
    });
    if (!maxWaitMs) return p;
    return new Promise((resolve, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        reject(new Error('derp-map-timeout'));
      }, maxWaitMs);
      p.then(
        (ln) => {
          clearTimeout(timer);
          if (timedOut) { try { ln.close(); } catch {} return; }
          resolve(ln);
        },
        (err) => {
          clearTimeout(timer);
          if (!timedOut) reject(err);
        },
      );
    });
  };

  async function ensureListening() {
    if (stopped) return null;
    if (listener) {
      if (state === 'idle' || state === 'failed') emitState('listening');
      if (links.size === 0 && !hasRtcPeer?.()) armDeadline();
      return listener;
    }
    if (startPromise) return startPromise;
    emitState('loading');
    if (links.size === 0 && !hasRtcPeer?.()) armDeadline();
    onEvent('tailcat-load-start');
    startPromise = (async () => {
      await loadWasm();
      if (stopped) return null;
      onEvent('tailcat-wasm-ready', { loadMs: wasmLoadMs });
      if (!mapUrls.length) throw new Error('No DERP map URLs configured');
      let ln = null;
      let chosenIdx = 0;
      let lastErr = null;
      for (let i = 0; i < mapUrls.length; i++) {
        if (stopped) return null;
        const maxWaitMs = i < mapUrls.length - 1 ? mapFailoverTimeoutMs : 0;
        try {
          ln = await listenOnUrl(mapUrls[i], maxWaitMs);
          chosenIdx = i;
          break;
        } catch (err) {
          lastErr = err;
          if (i < mapUrls.length - 1 && !stopped) {
            onEvent('tailcat-map-failover', { from: i, to: i + 1 });
          }
        }
      }
      if (!ln) throw lastErr ?? new Error('All DERP maps failed');
      if (stopped) {
        try { ln.close(); } catch {}
        return null;
      }
      listener = ln;
      activeMapIdx = chosenIdx;
      announceGen = ++nextAnnounceGen;
      emitState('listening');
      onEvent('tailcat-listening', { mapIndex: chosenIdx });
      scheduleAnnounceLoop();
      if (!needsAnnounce()) {
        reconcileIdleState();
        return ln;
      }
      await maybeAnnounce('initial');
      for (const peerId of pendingPeers) {
        const info = remoteAddrs.get(peerId);
        if (info && selfId < peerId) void maybeDial(peerId, info.addr, info.mapIdx);
      }
      return ln;
    })().catch((err) => {
      startPromise = null;
      clearDeadline();
      if (!stopped) {
        noteError('boot-failed');
        emitState('failed');
      }
      throw err;
    });
    return startPromise;
  }

  async function handleSideChannel(encoded) {
    if (stopped || !cryptoCtx) return;
    let msg;
    try { msg = await cryptoCtx.open(encoded); } catch { return; }
    if (!msg || msg.v !== 1) return;
    const { peerId, addr, gen, ts, need, mapIdx } = msg;
    if (typeof peerId !== 'string' || !peerId || peerId.length > 64 || peerId === selfId) return;
    if (typeof addr !== 'string' || !addr.startsWith('tc') || addr.length > 512) return;
    if (!Number.isInteger(gen) || gen < 1 || !Number.isFinite(ts)) return;
    if (Math.abs(discoveryTime() - ts) > MSG_MAX_AGE_MS) {
      onEvent('tailcat-stale-announce');
      return;
    }
    const peerMapIdx = Number.isInteger(mapIdx) && mapIdx >= 0 && mapIdx < mapUrls.length ? mapIdx : null;

    const prev = seenRemote.get(peerId);
    if (prev && gen < prev.gen) return;
    const isFresh = !prev || gen > prev.gen || addr !== prev.addr;
    seenRemote.set(peerId, { addr, gen, lastDialAt: prev?.lastDialAt ?? 0 });
    remoteAddrs.set(peerId, { addr, gen, mapIdx: peerMapIdx });

    // If we already have a working WebRTC link to this peer, only engage fallback
    // when the peer explicitly names us in `need` (handles asymmetric half-open
    // without spreading fallback across healthy peers!).
    const hasNeedList = Array.isArray(need) && need.every((x) => typeof x === 'string');
    const targetsUs = hasNeedList && need.includes(selfId);
    if (hasRtcPeer?.(peerId) && !links.has(peerId) && !targetsUs) {
      return;
    }
    if (hasNeedList && need.length > 0 && !targetsUs && !links.has(peerId) && !pendingPeers.has(peerId)) {
      return;
    }

    pendingPeers.add(peerId);
    if (isFresh) onEvent('tailcat-remote-announce');

    if (!listener && !startPromise) {
      void ensureListening().catch(() => {});
      return;
    }
    if (listener) {
      if (state === 'idle' || state === 'failed') emitState('listening');
      if (links.size === 0 && !hasRtcPeer?.()) armDeadline();
      if (selfId < peerId) {
        if (isFresh || (!links.has(peerId) && !activeDials.has(peerId) && performance.now() - (prev?.lastDialAt ?? 0) > 15_000)) {
          void maybeDial(peerId, addr, peerMapIdx);
        }
      } else if (isFresh && !links.has(peerId)) {
        void maybeAnnounce('reply');
      }
    }
  }

  async function maybeDial(peerId, addr, preferredMapIdx = null) {
    if (stopped || !listener || selfId >= peerId) return;
    if (links.has(peerId)) return;
    const existing = activeDials.get(peerId);
    if (existing) {
      if (existing.addr === addr) return;
      try { existing.cancel?.(); } catch {}
      activeDials.delete(peerId);
    }
    clearRetryTimer(peerId);
    const seen = seenRemote.get(peerId);
    if (seen) seen.lastDialAt = performance.now();

    // Order DERP maps: peer's announced map index first (if valid), then remaining configured maps.
    const candidates = [];
    if (Number.isInteger(preferredMapIdx) && preferredMapIdx >= 0 && preferredMapIdx < mapUrls.length) {
      candidates.push(mapUrls[preferredMapIdx]);
    }
    for (let i = 0; i < mapUrls.length; i++) {
      if (!candidates.includes(mapUrls[i])) candidates.push(mapUrls[i]);
    }

    dials++;
    onEvent('tailcat-dial-start');
    let cancelled = false;
    let currentCancel = null;
    const cancel = () => {
      cancelled = true;
      try { currentCancel?.(); } catch {}
    };
    activeDials.set(peerId, { cancel, addr });

    let conn = null;
    try {
      let lastErr = null;
      for (let i = 0; i < candidates.length; i++) {
        if (stopped || cancelled || links.has(peerId)) break;
        const timeoutMs = i < candidates.length - 1 ? Math.min(dialTimeoutMs, mapFailoverTimeoutMs) : dialTimeoutMs;
        const handle = globalThis.tailcatDial({
          addr,
          derpMapURL: candidates[i],
          timeoutMs,
        });
        currentCancel = handle.cancel;
        try {
          conn = await handle.promise;
          break;
        } catch (err) {
          lastErr = err;
        }
      }
      if (activeDials.get(peerId)?.cancel === cancel) activeDials.delete(peerId);
      if (stopped || cancelled) {
        if (conn) { try { conn.close(); } catch {} }
        return;
      }
      if (!conn) throw lastErr ?? new Error('dial-failed');
      retryCounts.delete(peerId);
      await attachConn(conn, peerId);
    } catch {
      if (activeDials.get(peerId)?.cancel === cancel) activeDials.delete(peerId);
      if (stopped || cancelled || links.has(peerId)) return;
      noteError('dial-failed');
      const count = (retryCounts.get(peerId) ?? 0) + 1;
      retryCounts.set(peerId, count);
      if (count <= MAX_DIAL_RETRIES) {
        const delay = Math.min(20_000, 2000 * 2 ** (count - 1));
        setRetryTimer(peerId, () => {
          const latest = remoteAddrs.get(peerId);
          if (!stopped && latest && pendingPeers.has(peerId) && !links.has(peerId)) {
            void maybeDial(peerId, latest.addr, latest.mapIdx);
          }
        }, delay);
      } else {
        const wasEverLinked = everLinked.has(peerId);
        pendingPeers.delete(peerId);
        if (wasEverLinked) remoteAddrs.delete(peerId);
        if (links.size === 0 && !hasRtcPeer?.()) {
          clearDeadline();
          if (!wasEverLinked) emitState('failed');
          else reconcileIdleState();
        } else {
          reconcileIdleState();
        }
      }
    }
  }

  async function attachConn(conn, expectedPeerId) {
    let closed = false;
    let boundPeerId = null;
    let lastHeard = performance.now();
    let pingTimer = null;
    let helloTimer = null;

    const queue = [];
    let queuedBytes = 0;
    let writing = false;

    const closeConn = (reason) => {
      if (closed) return;
      closed = true;
      clearTimeout(helloTimer);
      clearInterval(pingTimer);
      queue.length = 0;
      queuedBytes = 0;
      try { conn.close(); } catch {}
      if (boundPeerId && links.get(boundPeerId) === linkApi) {
        const departedPeer = boundPeerId;
        links.delete(departedPeer);
        onEvent('tailcat-link-closed', { reason });
        const cleanDeparture = reason === 'eof' || reason === 'local-close';
        if (cleanDeparture) {
          // Clean peer departure: stop redialing until the peer announces again.
          pendingPeers.delete(departedPeer);
          remoteAddrs.delete(departedPeer);
          retryCounts.delete(departedPeer);
          clearRetryTimer(departedPeer);
        }
        onPeerClose?.(departedPeer);
        if (!cleanDeparture && !stopped && listener) {
          pendingPeers.add(departedPeer);
          if (links.size === 0 && !hasRtcPeer?.()) armDeadline();
          const latest = remoteAddrs.get(departedPeer);
          if (latest && selfId < departedPeer) {
            setRetryTimer(departedPeer, () => {
              if (!stopped && !links.has(departedPeer)) void maybeDial(departedPeer, latest.addr);
            }, 3000);
          } else if (links.size === 0) {
            setRetryTimer('__reannounce__', () => {
              if (!stopped && listener && needsAnnounce()) void maybeAnnounce('reply');
            }, REPLY_MIN_INTERVAL_MS);
          }
        }
        if (links.size > 0 || needsAnnounce() || activeDials.size > 0) {
          emitState(listener ? 'listening' : state);
        } else {
          reconcileIdleState();
        }
      }
    };

    const flush = async () => {
      if (writing || closed) return;
      writing = true;
      try {
        while (!closed && queue.length) {
          const frame = queue.shift();
          queuedBytes -= frame.length;
          await conn.write(frame);
        }
      } catch {
        closeConn('write-error');
      } finally {
        writing = false;
      }
    };

    const enqueueFrame = (type, payload) => {
      if (closed) return false;
      const frame = encodeFrame(type, payload);
      if (queue.length >= MAX_QUEUE_PACKETS || queuedBytes + frame.length > MAX_QUEUE_BYTES) {
        noteError('queue-overflow');
        closeConn('queue-overflow');
        return false;
      }
      queue.push(frame);
      queuedBytes += frame.length;
      void flush();
      return true;
    };

    const linkApi = {
      send: (u8) => enqueueFrame(0x01, u8),
      ping: () => { if (!closed) enqueueFrame(0x02, null); },
      resetHeard: () => { lastHeard = performance.now(); },
      close: () => closeConn('local-close'),
    };

    enqueueFrame(0x00, enc.encode(JSON.stringify({ peerId: selfId })));
    helloTimer = setTimeout(() => { if (!boundPeerId) closeConn('hello-timeout'); }, HELLO_TIMEOUT_MS);

    pingTimer = setInterval(() => {
      if (closed || !boundPeerId) return;
      if (document.visibilityState === 'hidden') return;
      if (performance.now() - lastHeard > silenceTimeoutMs) {
        closeConn('silence-timeout');
        return;
      }
      enqueueFrame(0x02, null);
    }, pingIntervalMs);

    let buf = new Uint8Array(0);
    const appendBuf = (chunk) => {
      if (!buf.length) { buf = chunk; return; }
      const next = new Uint8Array(buf.length + chunk.length);
      next.set(buf, 0);
      next.set(chunk, buf.length);
      buf = next;
    };

    try {
      while (!closed && !stopped) {
        const chunk = await conn.read();
        if (chunk === null) break;
        if (stopped || closed) break;
        lastHeard = performance.now();
        appendBuf(chunk);
        while (buf.length >= 4) {
          const frameLen = new DataView(buf.buffer, buf.byteOffset, buf.byteLength).getUint32(0, false);
          if (frameLen < 1 || frameLen > MAX_FRAME) {
            noteError('bad-frame');
            closeConn('bad-frame');
            return;
          }
          if (buf.length < 4 + frameLen) break;
          const type = buf[4];
          const payload = buf.subarray(5, 4 + frameLen);
          const copy = payload.slice();
          buf = buf.subarray(4 + frameLen);

          if (!boundPeerId) {
            if (type !== 0x00 || copy.length > 512) { closeConn('bad-hello'); return; }
            let hello;
            try { hello = JSON.parse(dec.decode(copy)); } catch { closeConn('bad-hello'); return; }
            const peerId = hello?.peerId;
            if (typeof peerId !== 'string' || !peerId || peerId.length > 64 || peerId === selfId) {
              closeConn('bad-hello');
              return;
            }
            if (expectedPeerId && peerId !== expectedPeerId) {
              noteError('peer-mismatch');
              closeConn('peer-mismatch');
              return;
            }
            clearTimeout(helloTimer);
            boundPeerId = peerId;
            everLinked.add(peerId);
            const prior = links.get(peerId);
            links.set(peerId, linkApi);
            if (prior && prior !== linkApi) prior.close();
            pendingPeers.delete(peerId);
            genericPending = false;
            clearDeadline();
            retryCounts.delete(peerId);
            clearRetryTimer(peerId);
            onEvent('tailcat-link-open');
            emitState('listening');
            if (!prior) onPeerOpen?.(peerId);
          } else if (type === 0x01) {
            onPeerMessage?.(copy, boundPeerId);
          } else if (type === 0x02) {
            enqueueFrame(0x03, null);
          } else if (type === 0x03) {
            // Pong updates lastHeard above.
          }
        }
      }
    } catch {
      closeConn('read-error');
      return;
    }
    closeConn('eof');
  }

  void deriveChannelCrypto(roomId).then((ctx) => {
    if (stopped) return;
    cryptoCtx = ctx;
    pollSockets();
    socketPollTimer = setInterval(pollSockets, 1000);
  });

  const onVisibility = () => {
    if (stopped || document.visibilityState !== 'visible') return;
    for (const link of links.values()) {
      link.resetHeard();
      link.ping();
    }
    if (listener && needsAnnounce()) void maybeAnnounce('periodic');
  };
  document.addEventListener('visibilitychange', onVisibility);

  return {
    /** Called when Trystero reports a per-peer WebRTC ICE failure (`onJoinError`). */
    trigger(peerId) {
      if (stopped) return;
      if (peerId) pendingPeers.add(peerId);
      else genericPending = true;
      onEvent('tailcat-trigger', { hasPeerId: !!peerId });
      void ensureListening().then((ln) => {
        if (stopped || !ln) return;
        if (peerId && remoteAddrs.has(peerId) && selfId < peerId) {
          const info = remoteAddrs.get(peerId);
          void maybeDial(peerId, info.addr, info.mapIdx);
        } else if (needsAnnounce()) {
          void maybeAnnounce('reply');
        }
      }).catch(() => {});
    },
    /** Clear pending fallback for a peer whose direct WebRTC link came up. */
    onRtcPeerJoined(peerId) {
      if (stopped || !peerId) return;
      pendingPeers.delete(peerId);
      genericPending = false;
      clearRetryTimer(peerId);
      const d = activeDials.get(peerId);
      if (d) { try { d.cancel?.(); } catch {} activeDials.delete(peerId); }
      reconcileIdleState();
    },
    hasPeer: (peerId) => links.has(peerId),
    peerCount: () => links.size,
    sendTo(peerId, u8) {
      const link = links.get(peerId);
      return link ? link.send(u8) : false;
    },
    sendMissing(u8, skipSet) {
      let count = 0;
      for (const [peerId, link] of links) {
        if (skipSet?.has(peerId)) continue;
        if (link.send(u8)) count++;
      }
      return count;
    },
    close() {
      if (stopped) return;
      stopped = true;
      listenerAbort.abort();
      document.removeEventListener('visibilitychange', onVisibility);
      clearInterval(socketPollTimer);
      clearInterval(announceTimer);
      clearDeadline();
      if (cryptoCtx) {
        try {
          for (const sock of Object.values(lib.getRelaySockets?.() ?? {})) {
            const info = watchedSockets.get(sock);
            if (!info?.subscribed || sock.readyState !== WebSocket.OPEN) continue;
            info.subscribed = false;
            if (mode === 'nostr') sock.send(JSON.stringify(['CLOSE', info.subId]));
            else sock.send(JSON.stringify({ type: 'unsubscribe', topic: cryptoCtx.topic }));
          }
        } catch {}
      }
      for (const t of retryTimers.values()) clearTimeout(t);
      retryTimers.clear();
      for (const d of activeDials.values()) { try { d.cancel?.(); } catch {} }
      activeDials.clear();
      const hadLinks = links.size > 0;
      for (const link of [...links.values()]) link.close();
      links.clear();
      if (listener) {
        const ln = listener;
        listener = null;
        if (hadLinks) setTimeout(() => { try { ln.close(); } catch {} }, 50);
        else { try { ln.close(); } catch {} }
      }
      startPromise = null;
    },
  };
}
