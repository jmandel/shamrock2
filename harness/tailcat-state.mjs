// Fast unit tests for web/tailcat-fallback.js state transitions:
// - abrupt drop (read-error / silence-timeout) of a previously-linked peer settles to 'idle' (NOT 'failed')
// - never-linked peer hitting the fallback deadline settles to 'failed'
// - RTC recovery while WASM is booting reconciles cleanly to 'idle'
import assert from 'node:assert/strict';

// Minimal DOM globals for Node execution.
globalThis.document = {
  visibilityState: 'visible',
  addEventListener() {},
  removeEventListener() {},
};
globalThis.WebSocket = { OPEN: 1 };

const { createTailcatFallback } = await import('../web/tailcat-fallback.js');

function fakeSocket() {
  const listeners = new Map();
  return {
    readyState: 1,
    sent: [],
    send(msg) { this.sent.push(msg); },
    addEventListener(type, fn, opts) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
      opts?.signal?.addEventListener('abort', () => listeners.get(type)?.delete(fn));
    },
    emit(type, ev) { for (const fn of [...(listeners.get(type) ?? [])]) fn(ev); },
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

// 1. Abrupt drop of a previously linked peer settles to 'idle' after deadline, NOT 'failed'.
{
  const sock = fakeSocket();
  let acceptCb = null;
  globalThis.tailcatListen = async ({ onConnection }) => {
    acceptCb = onConnection;
    return { addr: 'tcLocalAddr1234567890', close() {} };
  };
  let dialCalls = 0;
  globalThis.tailcatDial = () => {
    dialCalls++;
    return { promise: new Promise((_, rej) => setTimeout(() => rej(new Error('peer gone')), 20)), cancel() {} };
  };

  const states = [];
  let opened = 0, closed = 0;
  const tc = createTailcatFallback({
    roomId: 'unit-abrupt',
    selfId: 'peer-z-higher',
    mode: 'websocket-signaling',
    lib: { getRelaySockets: () => ({ ws: sock }) },
    derpMapUrl: 'https://127.0.0.1/derpmap.json',
    discoveryTime: () => Date.now(),
    hasRtcPeer: () => false,
    onPeerOpen: () => opened++,
    onPeerClose: () => closed++,
    onPeerMessage: () => {},
    onStateChange: (info) => states.push(info.state),
    timings: { fallbackDeadlineMs: 120, silenceTimeoutMs: 60, pingIntervalMs: 25, dialTimeoutMs: 50, ensureWasmLoaded: async () => {} },
  });

  await new Promise((r) => setTimeout(r, 20));
  tc.trigger('peer-a-lower');
  await new Promise((r) => setTimeout(r, 30));
  assert(acceptCb, 'listener must start');

  // Deliver Hello from peer-a-lower, then stall silently (simulating abrupt phone death).
  let readCount = 0;
  let releaseRead;
  acceptCb({
    read: () => {
      readCount++;
      if (readCount === 1) return Promise.resolve(encodeFrame(0x00, new TextEncoder().encode(JSON.stringify({ peerId: 'peer-a-lower' }))));
      return new Promise((res) => { releaseRead = res; });
    },
    write: async () => {},
    close: () => { releaseRead?.(null); },
  });

  await new Promise((r) => setTimeout(r, 20));
  assert.equal(opened, 1, 'peer linked via tailcat');
  // Wait past silence-timeout (60ms) + fallbackDeadlineMs (120ms).
  await new Promise((r) => setTimeout(r, 260));
  assert.equal(closed, 1, 'abrupt drop fired onPeerClose');
  assert.equal(states.at(-1), 'idle', `abrupt drop of previously linked peer must settle to idle, got states: ${states.join(' -> ')}`);
  assert(!states.includes('failed'), `must never emit failed for abruptly departed peer: ${states.join(' -> ')}`);
  tc.close();
  console.log('PASS abrupt drop of previously linked peer settles to idle (never false failed)');
}

// 2. Never-linked peer hitting the deadline emits 'failed'.
{
  const sock = fakeSocket();
  globalThis.tailcatListen = async () => ({ addr: 'tcLocalAddr1234567890', close() {} });
  const states = [];
  const tc = createTailcatFallback({
    roomId: 'unit-never-linked',
    selfId: 'peer-z',
    mode: 'websocket-signaling',
    lib: { getRelaySockets: () => ({ ws: sock }) },
    derpMapUrl: 'https://127.0.0.1/derpmap.json',
    discoveryTime: () => Date.now(),
    hasRtcPeer: () => false,
    onPeerOpen: () => {},
    onPeerClose: () => {},
    onPeerMessage: () => {},
    onStateChange: (info) => states.push(info.state),
    timings: { fallbackDeadlineMs: 80, ensureWasmLoaded: async () => {} },
  });
  await new Promise((r) => setTimeout(r, 20));
  tc.trigger('peer-never-came');
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(states.at(-1), 'failed', `never-linked peer must settle to failed, got: ${states.join(' -> ')}`);
  tc.close();
  console.log('PASS never-linked peer deadline emits failed');
}

// 3. RTC recovery while WASM is loading reconciles listener straight to 'idle'.
{
  const sock = fakeSocket();
  let finishBoot;
  let rtcUp = false;
  globalThis.tailcatListen = async () => ({ addr: 'tcLocalAddr1234567890', close() {} });
  const states = [];
  const tc = createTailcatFallback({
    roomId: 'unit-rtc-recovery',
    selfId: 'peer-a',
    mode: 'websocket-signaling',
    lib: { getRelaySockets: () => ({ ws: sock }) },
    derpMapUrl: 'https://127.0.0.1/derpmap.json',
    discoveryTime: () => Date.now(),
    hasRtcPeer: (id) => (id ? id === 'peer-b' && rtcUp : rtcUp),
    onPeerOpen: () => {},
    onPeerClose: () => {},
    onPeerMessage: () => {},
    onStateChange: (info) => states.push(info.state),
    timings: { fallbackDeadlineMs: 200, ensureWasmLoaded: () => new Promise((r) => { finishBoot = r; }) },
  });
  await new Promise((r) => setTimeout(r, 20));
  tc.trigger('peer-b');
  await new Promise((r) => setTimeout(r, 10));
  rtcUp = true;
  tc.onRtcPeerJoined('peer-b');
  finishBoot();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(states.at(-1), 'idle', `RTC recovery during WASM boot must reconcile to idle, got: ${states.join(' -> ')}`);
  tc.close();
  console.log('PASS RTC recovery during WASM boot reconciles cleanly to idle');
}

// 4. Multi-map listener failover: timed-out primary fails over to secondary, and late primary closes cleanly.
{
  const sock = fakeSocket();
  const listenUrls = [];
  let resolvePrimary;
  let primaryClosed = false;
  globalThis.tailcatListen = ({ derpMapURL }) => {
    listenUrls.push(derpMapURL);
    if (derpMapURL.includes('primary')) {
      return new Promise((res) => {
        resolvePrimary = () => res({ addr: 'tcPrimaryLate123456', close() { primaryClosed = true; } });
      });
    }
    return Promise.resolve({ addr: 'tcSecondaryAddr123456', close() {} });
  };
  const events = [];
  const tc = createTailcatFallback({
    roomId: 'unit-map-failover',
    selfId: 'peer-z',
    mode: 'websocket-signaling',
    lib: { getRelaySockets: () => ({ ws: sock }) },
    derpMapUrls: ['https://127.0.0.1/primary.json', 'https://127.0.0.1/secondary.json'],
    discoveryTime: () => Date.now(),
    hasRtcPeer: () => false,
    onPeerOpen: () => {},
    onPeerClose: () => {},
    onPeerMessage: () => {},
    onStateChange: () => {},
    onEvent: (kind, data) => events.push({ kind, data }),
    timings: { fallbackDeadlineMs: 400, mapFailoverTimeoutMs: 40, ensureWasmLoaded: async () => {} },
  });
  await new Promise((r) => setTimeout(r, 20));
  tc.trigger('peer-a');
  await new Promise((r) => setTimeout(r, 90));
  assert.deepEqual(listenUrls, ['https://127.0.0.1/primary.json', 'https://127.0.0.1/secondary.json']);
  assert(events.some((e) => e.kind === 'tailcat-map-failover' && e.data?.from === 0 && e.data?.to === 1));
  assert(events.some((e) => e.kind === 'tailcat-listening' && e.data?.mapIndex === 1));
  // Late resolution of the timed-out primary listener must close itself immediately.
  resolvePrimary();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(primaryClosed, true, 'late-resolving primary listener must be closed');
  tc.close();
  console.log('PASS multi-map listener failover times out dead primary and closes late listener');
}

// 5. Multi-map dialer prefers peer's announced mapIdx and fails over if first map rejects.
{
  const sockA = fakeSocket();
  const sockB = fakeSocket();
  // Wire B's published side-channel messages straight into A's socket.
  const origSendB = sockB.send.bind(sockB);
  sockB.send = (msg) => {
    origSendB(msg);
    const parsed = JSON.parse(msg);
    if (parsed.type === 'publish') sockA.emit('message', { data: msg });
  };
  const dialUrls = [];
  let acceptA = null;
  globalThis.tailcatListen = async ({ derpMapURL, onConnection }) => {
    if (derpMapURL.includes('primary')) throw new Error('primary down');
    acceptA = onConnection;
    return { addr: 'tcSecondaryPeer123456', close() {} };
  };
  globalThis.tailcatDial = ({ derpMapURL }) => {
    dialUrls.push(derpMapURL);
    let readIdx = 0;
    let release;
    return {
      promise: Promise.resolve({
        read: () => {
          readIdx++;
          if (readIdx === 1) return Promise.resolve(encodeFrame(0x00, new TextEncoder().encode(JSON.stringify({ peerId: 'peer-b' }))));
          return new Promise((r) => { release = r; });
        },
        write: async () => {},
        close: () => { release?.(null); },
      }),
      cancel() {},
    };
  };
  let openedPeer = null;
  const urls = ['https://127.0.0.1/primary.json', 'https://127.0.0.1/secondary.json'];
  const tcA = createTailcatFallback({
    roomId: 'unit-dial-hint',
    selfId: 'peer-a',
    mode: 'websocket-signaling',
    lib: { getRelaySockets: () => ({ ws: sockA }) },
    derpMapUrls: urls,
    discoveryTime: () => Date.now(),
    hasRtcPeer: () => false,
    onPeerOpen: (id) => { openedPeer = id; },
    onPeerClose: () => {},
    onPeerMessage: () => {},
    onStateChange: () => {},
    timings: { fallbackDeadlineMs: 500, mapFailoverTimeoutMs: 50, ensureWasmLoaded: async () => {} },
  });
  const tcB = createTailcatFallback({
    roomId: 'unit-dial-hint',
    selfId: 'peer-b',
    mode: 'websocket-signaling',
    lib: { getRelaySockets: () => ({ ws: sockB }) },
    derpMapUrls: urls,
    discoveryTime: () => Date.now(),
    hasRtcPeer: () => false,
    onPeerOpen: () => {},
    onPeerClose: () => {},
    onPeerMessage: () => {},
    onStateChange: () => {},
    timings: { fallbackDeadlineMs: 500, mapFailoverTimeoutMs: 50, ensureWasmLoaded: async () => {} },
  });
  await new Promise((r) => setTimeout(r, 30));
  tcB.trigger('peer-a');
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(openedPeer, 'peer-b', 'peer-a must dial and link peer-b');
  assert.equal(dialUrls[0], 'https://127.0.0.1/secondary.json', `dialer must try peer mapIdx (secondary) first, got: ${dialUrls.join(', ')}`);
  tcA.close();
  tcB.close();
  console.log('PASS multi-map dialer honors peer mapIdx hint and connects via secondary');
}
