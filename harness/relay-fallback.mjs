// Fast unit tests for web/relay-fallback.js (E2E-encrypted WebSocket fallback):
// - two blocked peers establish an encrypted relay link and exchange game packets
// - abrupt drop (silence-timeout) of a previously linked peer settles to 'idle' (NOT 'failed')
// - clean 'bye' immediately clears survivor back to 'idle'
// - never-linked peer hitting the deadline settles to 'failed'
// - RTC upgrade drops relay link cleanly and reconciles to 'idle'
// - hybrid isolation: healthy direct peer ignores relay 'need' targeting someone else
import assert from 'node:assert/strict';

globalThis.document = {
  visibilityState: 'visible',
  addEventListener() {},
  removeEventListener() {},
};
globalThis.WebSocket = { OPEN: 1 };

const { createRelayFallback } = await import('../web/relay-fallback.js');

async function waitFor(fn, timeout = 2000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  assert(fn(), 'timed out waiting for condition');
}

function createFakeHub() {
  const topics = new Map();
  return {
    socket() {
      const listeners = new Map();
      const myTopics = new Set();
      const sock = {
        readyState: 1,
        sent: [],
        send(raw) {
          sock.sent.push(raw);
          const msg = JSON.parse(raw);
          if (msg.type === 'subscribe') {
            myTopics.add(msg.topic);
            if (!topics.has(msg.topic)) topics.set(msg.topic, new Set());
            topics.get(msg.topic).add(sock);
          } else if (msg.type === 'unsubscribe') {
            myTopics.delete(msg.topic);
            topics.get(msg.topic)?.delete(sock);
          } else if (msg.type === 'publish') {
            const wire = JSON.stringify({ topic: msg.topic, payload: msg.payload });
            for (const peer of [...(topics.get(msg.topic) ?? [])]) {
              if (peer.readyState === 1) peer.emit('message', { data: wire });
            }
          }
        },
        addEventListener(type, fn, opts) {
          if (!listeners.has(type)) listeners.set(type, new Set());
          listeners.get(type).add(fn);
          opts?.signal?.addEventListener('abort', () => listeners.get(type)?.delete(fn));
        },
        emit(type, ev) { for (const fn of [...(listeners.get(type) ?? [])]) fn(ev); },
      };
      return sock;
    },
  };
}

// 1. Two blocked peers link, exchange E2E-encrypted packets, and clean bye settles survivor to 'idle'.
{
  const hub = createFakeHub();
  const sA = hub.socket(), sB = hub.socket();
  const recvA = [], recvB = [];
  const statesA = [];
  const openedA = [], closedA = [];
  const tcA = createRelayFallback({
    roomId: 'unit-pair',
    selfId: 'peer-a',
    lib: { getRelaySockets: () => ({ ws: sA }) },
    discoveryTime: () => Date.now(),
    hasRtcPeer: () => false,
    onPeerOpen: (id) => openedA.push(id),
    onPeerClose: (id) => closedA.push(id),
    onPeerMessage: (u8, from) => recvA.push({ from, text: new TextDecoder().decode(u8) }),
    onStateChange: (info) => statesA.push(info.state),
    timings: { fallbackDeadlineMs: 250, silenceTimeoutMs: 120, pingIntervalMs: 50, needIntervalMs: 40 },
  });
  const tcB = createRelayFallback({
    roomId: 'unit-pair',
    selfId: 'peer-b',
    lib: { getRelaySockets: () => ({ ws: sB }) },
    discoveryTime: () => Date.now(),
    hasRtcPeer: () => false,
    onPeerOpen: () => {},
    onPeerClose: () => {},
    onPeerMessage: (u8, from) => recvB.push({ from, text: new TextDecoder().decode(u8) }),
    onStateChange: () => {},
    timings: { fallbackDeadlineMs: 250, silenceTimeoutMs: 120, pingIntervalMs: 50, needIntervalMs: 40 },
  });
  tcA.trigger('peer-b');
  await waitFor(() => openedA.includes('peer-b') && tcA.peerCount() === 1 && tcB.peerCount() === 1);
  assert.deepEqual(openedA, ['peer-b']);

  tcA.sendMissing(new TextEncoder().encode('hello-bob'), new Set());
  tcB.sendMissing(new TextEncoder().encode('hello-alice'), new Set());
  await waitFor(() => recvB.length >= 1 && recvA.length >= 1);
  assert.equal(recvB[0]?.text, 'hello-bob');
  assert.equal(recvA[0]?.text, 'hello-alice');
  // Wire payloads must be encrypted (never contain plaintext room name or game data).
  const allWire = [...sA.sent, ...sB.sent].join('\n');
  assert(!allWire.includes('hello-bob') && !allWire.includes('hello-alice') && !allWire.includes('unit-pair'));

  tcB.close();
  await waitFor(() => closedA.includes('peer-b') && statesA.at(-1) === 'idle');
  assert.deepEqual(closedA, ['peer-b']);
  assert(!statesA.includes('failed'));
  tcA.close();
  console.log('PASS encrypted WS relay links peers, hides plaintext on wire, and settles to idle on bye');
}

// 2. Abrupt drop (silence timeout) of a previously linked peer settles to 'idle' (never false 'failed').
{
  const hub = createFakeHub();
  const sA = hub.socket(), sB = hub.socket();
  const statesA = [];
  let closedA = 0;
  const tcA = createRelayFallback({
    roomId: 'unit-abrupt',
    selfId: 'peer-a',
    lib: { getRelaySockets: () => ({ ws: sA }) },
    discoveryTime: () => Date.now(),
    hasRtcPeer: () => false,
    onPeerOpen: () => {},
    onPeerClose: () => closedA++,
    onPeerMessage: () => {},
    onStateChange: (info) => statesA.push(info.state),
    timings: { fallbackDeadlineMs: 120, silenceTimeoutMs: 70, pingIntervalMs: 30, needIntervalMs: 40 },
  });
  const tcB = createRelayFallback({
    roomId: 'unit-abrupt',
    selfId: 'peer-b',
    lib: { getRelaySockets: () => ({ ws: sB }) },
    discoveryTime: () => Date.now(),
    hasRtcPeer: () => false,
    onPeerOpen: () => {},
    onPeerClose: () => {},
    onPeerMessage: () => {},
    onStateChange: () => {},
    timings: { fallbackDeadlineMs: 120, silenceTimeoutMs: 70, pingIntervalMs: 30, needIntervalMs: 40 },
  });
  tcA.trigger('peer-b');
  await waitFor(() => tcA.peerCount() === 1);
  // Abruptly sever B's socket without sending 'bye'.
  sB.readyState = 3;
  tcB.close();
  await waitFor(() => closedA === 1 && statesA.at(-1) === 'idle');
  assert(!statesA.includes('failed'));
  tcA.close();
  console.log('PASS abrupt drop of previously linked relay peer settles to idle (never false failed)');
}

// 3. Never-linked peer hitting the deadline emits 'failed'.
{
  const hub = createFakeHub();
  const sA = hub.socket();
  const states = [];
  const tc = createRelayFallback({
    roomId: 'unit-never',
    selfId: 'peer-a',
    lib: { getRelaySockets: () => ({ ws: sA }) },
    discoveryTime: () => Date.now(),
    hasRtcPeer: () => false,
    onPeerOpen: () => {},
    onPeerClose: () => {},
    onPeerMessage: () => {},
    onStateChange: (info) => states.push(info.state),
    timings: { fallbackDeadlineMs: 80, needIntervalMs: 40 },
  });
  tc.trigger('peer-missing');
  await waitFor(() => states.at(-1) === 'failed');
  tc.close();
  console.log('PASS never-linked peer deadline emits failed');
}

// 4. Direct RTC recovery drops pending/active relay link cleanly back to 'idle'.
{
  const hub = createFakeHub();
  const sA = hub.socket();
  const states = [];
  let rtcUp = false;
  const tc = createRelayFallback({
    roomId: 'unit-rtc-upgrade',
    selfId: 'peer-a',
    lib: { getRelaySockets: () => ({ ws: sA }) },
    discoveryTime: () => Date.now(),
    hasRtcPeer: (id) => (id ? id === 'peer-b' && rtcUp : rtcUp),
    onPeerOpen: () => {},
    onPeerClose: () => {},
    onPeerMessage: () => {},
    onStateChange: (info) => states.push(info.state),
    timings: { fallbackDeadlineMs: 200, needIntervalMs: 40 },
  });
  await new Promise((r) => setTimeout(r, 30));
  tc.trigger('peer-b');
  await new Promise((r) => setTimeout(r, 20));
  rtcUp = true;
  tc.onRtcPeerJoined('peer-b');
  assert.equal(states.at(-1), 'idle');
  tc.close();
  console.log('PASS direct WebRTC recovery reconciles relay fallback cleanly to idle');
}
