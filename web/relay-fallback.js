// E2E-encrypted WebSocket fallback transport that rides Trystero's existing
// open signaling WebSocket when direct WebRTC ICE fails for a peer.
// Zero extra sockets and zero WASM downloads: direct WebRTC peers never trigger
// relay traffic, while blocked peers fall back in milliseconds over AES-256-GCM.

const FALLBACK_DEADLINE_MS = 20_000;
const PING_INTERVAL_MS = 15_000;
const SILENCE_TIMEOUT_MS = 35_000;
const NEED_INTERVAL_MS = 5_000;
const REPLY_MIN_INTERVAL_MS = 1_500;
const MSG_MAX_AGE_MS = 120_000;
const MAX_PACKET_BYTES = 128 * 1024;

const enc = new TextEncoder();
const dec = new TextDecoder();
let nextGen = 0;

function toB64(u8) {
  let s = '';
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000));
  return btoa(s);
}

function fromB64(s) {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function deriveChannelCrypto(roomId) {
  const topicBytes = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(`shamrock:relay:v1:${roomId}`)));
  const topic = Array.from(topicBytes.slice(0, 16), (b) => b.toString(16).padStart(2, '0')).join('');
  const aad = enc.encode(topic);
  const raw = await crypto.subtle.importKey('raw', enc.encode(roomId), 'PBKDF2', false, ['deriveKey']);
  const key = await crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: enc.encode('shamrock-relay-v1'), iterations: 100_000, hash: 'SHA-256' },
    raw,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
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
      const buf = fromB64(b64);
      if (buf.length < 28) throw new Error('short ciphertext');
      const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: buf.subarray(0, 12), additionalData: aad }, key, buf.subarray(12));
      return JSON.parse(dec.decode(pt));
    },
  };
}

/**
 * Create a per-room E2E-encrypted WebSocket fallback controller sharing
 * Trystero's open WebSocket signaling socket.
 */
export function createRelayFallback({
  roomId,
  selfId,
  lib,
  discoveryTime,
  hasRtcPeer,
  onPeerOpen,
  onPeerClose,
  onPeerMessage,
  onStateChange,
  onEvent = () => {},
  timings = {},
}) {
  const fallbackDeadlineMs = timings.fallbackDeadlineMs ?? FALLBACK_DEADLINE_MS;
  const silenceTimeoutMs = timings.silenceTimeoutMs ?? SILENCE_TIMEOUT_MS;
  const pingIntervalMs = timings.pingIntervalMs ?? PING_INTERVAL_MS;
  const needIntervalMs = timings.needIntervalMs ?? NEED_INTERVAL_MS;

  let stopped = false;
  let state = 'idle'; // 'idle' | 'connecting' | 'active' | 'failed'
  let cryptoCtx = null;
  let genericPending = false;
  let deadlineTimer = null;
  let needTimer = null;
  let pingTimer = null;
  let socketPollTimer = null;
  let lastNeedAt = -Infinity;
  let lastReplyByPeer = new Map();
  let loggedGen = 0;
  const sessionGen = ++nextGen;

  const listenerAbort = new AbortController();
  const links = new Map();        // peerId -> { lastHeard, gen }
  const pendingPeers = new Set(); // peerIds needing fallback
  const everLinked = new Set();   // peerIds that completed a relay handshake
  const watchedSockets = new WeakMap(); // WebSocket -> { subscribed }
  let packetsSent = 0, packetsReceived = 0;

  const emitState = (next) => {
    state = next;
    onStateChange?.({
      state,
      activePeers: links.size,
      packetsSent,
      packetsReceived,
    });
  };

  const clearDeadline = () => {
    if (deadlineTimer) { clearTimeout(deadlineTimer); deadlineTimer = null; }
  };

  const unresolvedPending = () => [...pendingPeers].filter((p) => !links.has(p) && !hasRtcPeer?.(p));

  const needsBroadcast = () => {
    if (stopped) return false;
    if (unresolvedPending().length > 0) return true;
    return genericPending && links.size === 0 && !hasRtcPeer?.();
  };

  const armDeadline = () => {
    if (stopped || deadlineTimer || links.size > 0 || hasRtcPeer?.()) return;
    deadlineTimer = setTimeout(() => {
      deadlineTimer = null;
      if (stopped || links.size > 0 || hasRtcPeer?.()) return;
      const hadAnyLink = everLinked.size > 0;
      const hasNeverLinkedPending = unresolvedPending().some((id) => !everLinked.has(id))
        || (genericPending && !hadAnyLink);
      pendingPeers.clear();
      genericPending = false;
      if (hasNeverLinkedPending) {
        onEvent('relay-fallback-timeout');
        emitState('failed');
      } else {
        emitState('idle');
      }
    }, fallbackDeadlineMs);
  };

  const reconcileState = () => {
    if (stopped) return;
    if (links.size > 0) {
      clearDeadline();
      if (state !== 'active') emitState('active');
      return;
    }
    if (!needsBroadcast()) {
      clearDeadline();
      if (state !== 'idle') emitState('idle');
    }
  };

  const publishEncrypted = async (obj) => {
    if (stopped || !cryptoCtx) return 0;
    const sealed = await cryptoCtx.seal(obj);
    if (stopped) return 0;
    const wire = JSON.stringify({ type: 'publish', topic: cryptoCtx.topic, payload: sealed });
    let sent = 0;
    for (const sock of Object.values(lib.getRelaySockets?.() ?? {})) {
      if (sock?.readyState === WebSocket.OPEN) {
        try { sock.send(wire); sent++; } catch {}
      }
    }
    return sent;
  };

  const sendNeed = async (force = false) => {
    if (stopped || !cryptoCtx || !needsBroadcast()) return;
    if (document.visibilityState === 'hidden') return;
    const now = performance.now();
    if (!force && now - lastNeedAt < needIntervalMs) return;
    lastNeedAt = now;
    const need = unresolvedPending().slice(0, 16);
    const sent = await publishEncrypted({
      v: 1,
      t: 'need',
      from: selfId,
      gen: sessionGen,
      ts: Math.round(discoveryTime()),
      ...(need.length ? { need } : {}),
    });
    if (sent && loggedGen !== sessionGen) {
      loggedGen = sessionGen;
      onEvent('relay-fallback-announce', { relays: sent });
    }
  };

  const sendReady = async (peerId) => {
    if (stopped || !cryptoCtx) return;
    const now = performance.now();
    if (now - (lastReplyByPeer.get(peerId) ?? -Infinity) < REPLY_MIN_INTERVAL_MS) return;
    lastReplyByPeer.set(peerId, now);
    await publishEncrypted({
      v: 1,
      t: 'ready',
      from: selfId,
      to: peerId,
      gen: sessionGen,
      ts: Math.round(discoveryTime()),
    });
  };

  const ensurePeer = (peerId, gen = 1) => {
    if (stopped || !peerId || peerId === selfId) return false;
    const existing = links.get(peerId);
    if (existing) {
      existing.lastHeard = performance.now();
      if (gen > existing.gen) existing.gen = gen;
      return false;
    }
    links.set(peerId, { lastHeard: performance.now(), gen });
    everLinked.add(peerId);
    pendingPeers.delete(peerId);
    genericPending = false;
    clearDeadline();
    onEvent('relay-link-open');
    emitState('active');
    onPeerOpen?.(peerId);
    return true;
  };

  const dropPeer = (peerId, reason) => {
    const had = links.delete(peerId);
    pendingPeers.delete(peerId);
    lastReplyByPeer.delete(peerId);
    if (had) {
      onEvent('relay-link-close', { reason });
      onPeerClose?.(peerId);
    }
    reconcileState();
  };

  const handlePayload = async (encoded) => {
    if (stopped || !cryptoCtx || typeof encoded !== 'string') return;
    let msg;
    try { msg = await cryptoCtx.open(encoded); } catch { return; }
    if (!msg || msg.v !== 1) return;
    const { t, from, to, gen, ts, need, d } = msg;
    if (typeof from !== 'string' || !from || from.length > 64 || from === selfId) return;

    if (t === 'need' || t === 'ready' || t === 'bye') {
      if (!Number.isInteger(gen) || gen < 1 || !Number.isFinite(ts)) return;
      if (Math.abs(discoveryTime() - ts) > MSG_MAX_AGE_MS) return;
    }

    if (t === 'bye') {
      if (links.has(from) || pendingPeers.has(from)) dropPeer(from, 'bye');
      return;
    }

    if (t === 'need') {
      const hasNeedList = Array.isArray(need) && need.every((x) => typeof x === 'string');
      const targetsUs = hasNeedList && need.includes(selfId);
      if (hasRtcPeer?.(from) && !links.has(from) && !targetsUs) return;
      if (hasNeedList && need.length > 0 && !targetsUs && !links.has(from) && !pendingPeers.has(from)) return;
      ensurePeer(from, gen);
      void sendReady(from);
      return;
    }

    if (t === 'ready') {
      if (to !== selfId) return;
      if (hasRtcPeer?.(from) && !links.has(from)) return;
      ensurePeer(from, gen);
      return;
    }

    if (t === 'data') {
      if (!Array.isArray(to) || !to.includes(selfId) || typeof d !== 'string') return;
      if (!links.has(from)) {
        if (hasRtcPeer?.(from)) return;
        if (!pendingPeers.has(from) && !genericPending) return;
        ensurePeer(from, 1);
      }
      const u8 = fromB64(d);
      if (u8.byteLength > MAX_PACKET_BYTES) return;
      const link = links.get(from);
      if (link) link.lastHeard = performance.now();
      packetsReceived++;
      onPeerMessage?.(u8, from);
      return;
    }

    if (t === 'ping') {
      if (!Array.isArray(to) || !to.includes(selfId)) return;
      const link = links.get(from);
      if (!link) return;
      link.lastHeard = performance.now();
      void publishEncrypted({ v: 1, t: 'pong', from: selfId, to: [from] });
      return;
    }

    if (t === 'pong') {
      if (!Array.isArray(to) || !to.includes(selfId)) return;
      const link = links.get(from);
      if (link) link.lastHeard = performance.now();
    }
  };

  const attachSocket = (socket) => {
    if (stopped || !cryptoCtx || !socket) return;
    let info = watchedSockets.get(socket);
    const sendSub = () => {
      if (stopped || socket.readyState !== WebSocket.OPEN || info.subscribed) return;
      info.subscribed = true;
      try {
        socket.send(JSON.stringify({ type: 'subscribe', topic: cryptoCtx.topic }));
      } catch {
        info.subscribed = false;
      }
    };
    if (!info) {
      info = { subscribed: false };
      watchedSockets.set(socket, info);
      const sig = { signal: listenerAbort.signal };
      socket.addEventListener('open', () => {
        sendSub();
        if (needsBroadcast()) void sendNeed(true);
      }, sig);
      socket.addEventListener('close', () => { info.subscribed = false; }, sig);
      socket.addEventListener('message', ({ data }) => {
        if (stopped || typeof data !== 'string' || data.length > 262_144) return;
        let parsed;
        try { parsed = JSON.parse(data); } catch { return; }
        if (parsed && parsed.topic === cryptoCtx.topic && typeof parsed.payload === 'string') {
          void handlePayload(parsed.payload);
        }
      }, sig);
      if (socket.readyState === WebSocket.OPEN) sendSub();
    } else if (socket.readyState === WebSocket.OPEN && !info.subscribed) {
      sendSub();
    }
  };

  const pollSockets = () => {
    if (stopped || !cryptoCtx) return;
    try {
      for (const sock of Object.values(lib.getRelaySockets?.() ?? {})) attachSocket(sock);
    } catch {}
  };

  const cryptoReady = deriveChannelCrypto(roomId).then((ctx) => {
    if (stopped) return null;
    cryptoCtx = ctx;
    pollSockets();
    socketPollTimer = setInterval(pollSockets, 1000);
    if (needsBroadcast()) void sendNeed(true);
    return ctx;
  });

  needTimer = setInterval(() => {
    if (!stopped && needsBroadcast()) void sendNeed(false);
  }, needIntervalMs);

  pingTimer = setInterval(() => {
    if (stopped || links.size === 0 || document.visibilityState === 'hidden') return;
    const now = performance.now();
    const alive = [];
    for (const [peerId, link] of [...links]) {
      if (now - link.lastHeard > silenceTimeoutMs) {
        dropPeer(peerId, 'silence-timeout');
      } else {
        alive.push(peerId);
      }
    }
    if (alive.length && cryptoCtx) {
      void publishEncrypted({ v: 1, t: 'ping', from: selfId, to: alive });
    }
  }, pingIntervalMs);

  const onVisibility = () => {
    if (stopped || document.visibilityState !== 'visible') return;
    const now = performance.now();
    const peers = [];
    for (const [peerId, link] of links) {
      link.lastHeard = now;
      peers.push(peerId);
    }
    if (peers.length && cryptoCtx) void publishEncrypted({ v: 1, t: 'ping', from: selfId, to: peers });
    if (needsBroadcast()) void sendNeed(true);
  };
  document.addEventListener('visibilitychange', onVisibility);

  return {
    /** Called when Trystero reports a per-peer WebRTC ICE failure (`onJoinError`). */
    trigger(peerId) {
      if (stopped) return;
      if (peerId && (links.has(peerId) || hasRtcPeer?.(peerId))) return;
      if (peerId) pendingPeers.add(peerId);
      else genericPending = true;
      onEvent('relay-fallback-trigger', { hasPeerId: !!peerId });
      if (links.size === 0 && !hasRtcPeer?.()) {
        if (state !== 'connecting') emitState('connecting');
        armDeadline();
      }
      void cryptoReady.then(() => {
        if (!stopped) {
          pollSockets();
          void sendNeed(true);
        }
      });
    },
    /** Drop pending or active relay fallback when direct WebRTC comes up for a peer. */
    onRtcPeerJoined(peerId) {
      if (stopped || !peerId) return;
      pendingPeers.delete(peerId);
      genericPending = false;
      if (links.has(peerId)) {
        links.delete(peerId);
        onEvent('relay-upgraded-to-direct');
      }
      reconcileState();
    },
    hasPeer: (peerId) => links.has(peerId),
    peerCount: () => links.size,
    sendTo(peerId, u8) {
      if (stopped || !cryptoCtx || !links.has(peerId) || u8.byteLength > MAX_PACKET_BYTES) return false;
      packetsSent++;
      void publishEncrypted({ v: 1, t: 'data', from: selfId, to: [peerId], d: toB64(u8) });
      return true;
    },
    sendMissing(u8, skipSet) {
      if (stopped || !cryptoCtx || u8.byteLength > MAX_PACKET_BYTES) return 0;
      const targets = [];
      for (const peerId of links.keys()) {
        if (!skipSet?.has(peerId)) targets.push(peerId);
      }
      if (!targets.length) return 0;
      packetsSent++;
      void publishEncrypted({ v: 1, t: 'data', from: selfId, to: targets, d: toB64(u8) });
      return targets.length;
    },
    close() {
      if (stopped) return;
      const hadLinks = links.size > 0;
      const ctx = cryptoCtx;
      stopped = true;
      listenerAbort.abort();
      document.removeEventListener('visibilitychange', onVisibility);
      clearInterval(socketPollTimer);
      clearInterval(needTimer);
      clearInterval(pingTimer);
      clearDeadline();
      links.clear();
      pendingPeers.clear();
      if (ctx) {
        const sockets = Object.values(lib.getRelaySockets?.() ?? {});
        const unsub = JSON.stringify({ type: 'unsubscribe', topic: ctx.topic });
        if (hadLinks) {
          void ctx.seal({
            v: 1,
            t: 'bye',
            from: selfId,
            gen: sessionGen,
            ts: Math.round(discoveryTime()),
          }).then((sealed) => {
            const byeWire = JSON.stringify({ type: 'publish', topic: ctx.topic, payload: sealed });
            for (const sock of sockets) {
              if (sock?.readyState === WebSocket.OPEN) {
                try { sock.send(byeWire); sock.send(unsub); } catch {}
              }
            }
          }).catch(() => {});
        } else {
          for (const sock of sockets) {
            if (sock?.readyState === WebSocket.OPEN) {
              try { sock.send(unsub); } catch {}
            }
          }
        }
      }
    },
  };
}
