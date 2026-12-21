// Game-blind E2E-encrypted mailbox sync for Shamrock 2.
// Persists encrypted CRDT snapshots on the relay (/mailbox/<topic>) with
// compare-and-swap (expectedSeq) so players can make moves asynchronously
// without being online at the same time. The server never sees game state.

const PUSH_DEBOUNCE_MS = 1200;
const PULL_MIN_INTERVAL_MS = 1500;
const MAX_CONFLICT_RETRIES = 4;

const enc = new TextEncoder();
const dec = new TextDecoder();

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

/** Convert a wss://.../signal URL into the sibling https://.../mailbox base URL. */
export function mailboxBaseUrl(signalUrl) {
  const u = new URL(signalUrl);
  u.protocol = u.protocol === 'wss:' ? 'https:' : 'http:';
  u.pathname = u.pathname.replace(/\/signal\/?$/, '') + '/mailbox';
  u.search = '';
  u.hash = '';
  return u.toString();
}

async function deriveMailboxCrypto(roomId) {
  const topicBytes = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(`shamrock:mailbox:v1:${roomId}`)));
  const topic = Array.from(topicBytes.slice(0, 16), (b) => b.toString(16).padStart(2, '0')).join('');
  const aad = enc.encode(`mb:${topic}`);
  const raw = await crypto.subtle.importKey('raw', enc.encode(roomId), 'PBKDF2', false, ['deriveKey']);
  const key = await crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: enc.encode('shamrock-mailbox-v1'), iterations: 100_000, hash: 'SHA-256' },
    raw,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
  return {
    topic,
    wsTopic: `mb:${topic}`,
    async seal(obj) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ct = new Uint8Array(
        await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad }, key, enc.encode(JSON.stringify(obj))),
      );
      const out = new Uint8Array(12 + ct.length);
      out.set(iv, 0);
      out.set(ct, 12);
      return toB64(out);
    },
    async open(b64) {
      const buf = fromB64(b64);
      if (buf.length < 28) throw new Error('short ciphertext');
      const pt = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: buf.subarray(0, 12), additionalData: aad },
        key,
        buf.subarray(12),
      );
      return JSON.parse(dec.decode(pt));
    },
  };
}

/**
 * Create an async, E2E-encrypted mailbox sync controller for a Shamrock 2 room.
 * Uses expectedSeq CAS so offline/concurrent edits deterministically converge via
 * core.wasm's CRDT merge without the server ever knowing game rules.
 */
export function createMailboxSync({
  signalUrl,
  roomId,
  selfId,
  protocol,
  getSnapshot,
  applySnapshot,
  getRelaySockets,
  onEvent = () => {},
}) {
  const baseUrl = mailboxBaseUrl(signalUrl);
  let stopped = false;
  let cryptoCtx = null;
  let headSeq = 0;
  let lastSyncedSnap = '';
  let pushing = false;
  let dirtyPending = false;
  let pushTimer = 0;
  let lastPullAt = 0;
  let socketPollTimer = 0;
  const listenerAbort = new AbortController();
  const watchedSockets = new WeakMap();

  const endpoint = () => `${baseUrl}/${cryptoCtx.topic}`;

  const applyEntries = async (entries) => {
    if (!Array.isArray(entries) || !entries.length || !cryptoCtx || stopped) return false;
    let appliedAny = false;
    for (const entry of entries) {
      if (!entry || typeof entry.payload !== 'string') continue;
      if (Number.isFinite(entry.seq) && entry.seq > headSeq) headSeq = entry.seq;
      let msg;
      try { msg = await cryptoCtx.open(entry.payload); } catch { continue; }
      if (!msg || msg.v !== 1 || msg.t !== 'snap' || typeof msg.d !== 'string') continue;
      if (msg.from === selfId) continue;
      try {
        const u8 = fromB64(msg.d);
        if (applySnapshot(u8, msg.ver ?? protocol)) appliedAny = true;
      } catch {}
    }
    if (appliedAny) {
      const merged = getSnapshot();
      lastSyncedSnap = merged ? toB64(merged) : lastSyncedSnap;
      onEvent('mailbox-merged', { seq: headSeq });
    }
    return appliedAny;
  };

  const pull = async (force = false) => {
    if (stopped || !cryptoCtx || !navigator.onLine) return;
    const now = performance.now();
    if (!force && now - lastPullAt < PULL_MIN_INTERVAL_MS) return;
    lastPullAt = now;
    try {
      const res = await fetch(`${endpoint()}?since=${headSeq}`, { cache: 'no-store' });
      if (!res.ok) return;
      const body = await res.json();
      if (Number.isFinite(body.seq) && body.seq > headSeq && (!body.entries || !body.entries.length)) {
        headSeq = body.seq;
      }
      await applyEntries(body.entries ?? []);
      // If we have local state that differs from what the mailbox holds, push it after catching up.
      const snap = getSnapshot();
      if (snap && snap.length > 0 && toB64(snap) !== lastSyncedSnap) {
        schedulePush();
      }
    } catch {}
  };

  const pushNow = async ({ keepalive = false } = {}) => {
    if (stopped || !cryptoCtx || !navigator.onLine) return;
    if (pushing) {
      dirtyPending = true;
      return;
    }
    pushing = true;
    try {
      for (let attempt = 0; attempt <= MAX_CONFLICT_RETRIES && !stopped; attempt++) {
        dirtyPending = false;
        const snap = getSnapshot();
        if (!snap || snap.length === 0) break;
        const snapB64 = toB64(snap);
        if (snapB64 === lastSyncedSnap && headSeq > 0) break;

        const payload = await cryptoCtx.seal({
          v: 1,
          t: 'snap',
          from: selfId,
          ver: protocol,
          d: snapB64,
        });
        if (stopped && !keepalive) break;

        const res = await fetch(endpoint(), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ expectedSeq: headSeq, payload, compact: true }),
          keepalive,
        });
        if (res.ok) {
          const ok = await res.json().catch(() => null);
          if (ok && Number.isFinite(ok.seq)) headSeq = ok.seq;
          lastSyncedSnap = snapB64;
          onEvent('mailbox-pushed', { seq: headSeq });
          if (!dirtyPending) break;
          continue;
        }
        if (res.status === 409) {
          const conflict = await res.json().catch(() => null);
          if (conflict) {
            if (Number.isFinite(conflict.seq) && conflict.seq > headSeq) headSeq = conflict.seq;
            await applyEntries(conflict.entries ?? []);
            // Re-loop to merge our local state with the newly received entries and retry CAS.
            continue;
          }
        }
        break;
      }
    } catch {
      // Transient offline / network failure; next visibility/online/save retries.
    } finally {
      pushing = false;
      if (dirtyPending && !stopped) schedulePush();
    }
  };

  const schedulePush = () => {
    if (stopped || !cryptoCtx) return;
    clearTimeout(pushTimer);
    pushTimer = setTimeout(() => { void pushNow(); }, PUSH_DEBOUNCE_MS);
  };

  const attachSocket = (socket) => {
    if (stopped || !cryptoCtx || !socket) return;
    let info = watchedSockets.get(socket);
    const sendSub = () => {
      if (stopped || socket.readyState !== WebSocket.OPEN || info.subscribed) return;
      info.subscribed = true;
      try {
        socket.send(JSON.stringify({ type: 'subscribe', topic: cryptoCtx.wsTopic }));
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
        void pull(true);
      }, sig);
      socket.addEventListener('close', () => { info.subscribed = false; }, sig);
      socket.addEventListener('message', ({ data }) => {
        if (stopped || typeof data !== 'string' || data.length > 262_144) return;
        let parsed;
        try { parsed = JSON.parse(data); } catch { return; }
        if (parsed && parsed.topic === cryptoCtx.wsTopic && parsed.payload && typeof parsed.payload.payload === 'string') {
          void applyEntries([parsed.payload]);
        }
      }, sig);
      if (socket.readyState === WebSocket.OPEN) sendSub();
    } else if (socket.readyState === WebSocket.OPEN && !info.subscribed) {
      sendSub();
    }
  };

  const pollSockets = () => {
    if (stopped || !cryptoCtx || !getRelaySockets) return;
    try {
      for (const sock of Object.values(getRelaySockets() ?? {})) attachSocket(sock);
    } catch {}
  };

  const ready = deriveMailboxCrypto(roomId).then(async (ctx) => {
    if (stopped) return null;
    cryptoCtx = ctx;
    pollSockets();
    socketPollTimer = setInterval(pollSockets, 1500);
    await pull(true);
    return ctx;
  });

  const onVis = () => {
    if (stopped) return;
    if (document.visibilityState === 'visible') {
      void pull(true);
    } else if (document.visibilityState === 'hidden') {
      clearTimeout(pushTimer);
      void pushNow({ keepalive: true });
    }
  };
  const onOnline = () => { if (!stopped) void pull(true); };
  const onHide = () => {
    if (stopped) return;
    clearTimeout(pushTimer);
    void pushNow({ keepalive: true });
  };
  document.addEventListener('visibilitychange', onVis);
  addEventListener('online', onOnline);
  addEventListener('pagehide', onHide);

  return {
    ready,
    notifyLocalChange() {
      if (stopped) return;
      if (cryptoCtx) schedulePush();
      else void ready.then(() => { if (!stopped) schedulePush(); });
    },
    pull: () => pull(true),
    flush: () => pushNow({ keepalive: true }),
    headSeq: () => headSeq,
    close() {
      if (stopped) return;
      stopped = true;
      clearTimeout(pushTimer);
      clearInterval(socketPollTimer);
      listenerAbort.abort();
      document.removeEventListener('visibilitychange', onVis);
      removeEventListener('online', onOnline);
      removeEventListener('pagehide', onHide);
    },
  };
}
