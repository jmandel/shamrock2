// Offline play: one phone (the Android app, or `node harness/serve.mjs`) runs
// a hub, and every device at a table sends its messages there over a
// WebSocket. The hub passes each message to the other devices in the same
// room, in order, and says who comes and goes. No internet, no WebRTC.
//
// Wire format. Client → hub: binary frames, each one game message. Hub →
// client: binary frames of [sender device, u32 big-endian][message], and text
// frames {"join":id}, {"leave":id} or {"ping":1} (every 10 s, so a dead hub
// shows up as silence).

// Pages served over plain http on the local network are not a secure
// context, and crypto.randomUUID is missing there.
if (!globalThis.crypto.randomUUID) {
  crypto.randomUUID = () => {
    const b = crypto.getRandomValues(new Uint8Array(16));
    b[6] = (b[6] & 15) | 64; b[8] = (b[8] & 63) | 128;
    const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  };
}

const LOOPBACK = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/;

/** The hub's host:port. `?hub=here` (or an empty value) means the server
 *  this page came from. */
export const hubAddress = (params) => {
  const h = params.get('hub');
  return !h || h === 'here' ? location.host : h;
};

/** What the hub says about itself: the addresses other devices can reach it
 *  on, the Wi-Fi it is sharing (if it started a hotspot), whether it can hand
 *  out the Android app, and the table its own phone is at. */
export async function hubInfo(address) {
  const r = await fetch(`http://${address}/hub-info`, { cache: 'no-store' });
  if (!r.ok) throw new Error(`hub-info: ${r.status}`);
  return r.json();
}

/** The address other devices should use. A page at localhost (the host's own
 *  app) asks the hub for its address on the local network. */
export async function shareAddress(address) {
  if (!LOOPBACK.test(address.replace(/:\d+$/, ''))) return address;
  try { return (await hubInfo(address)).addresses?.[0] ?? address; } catch { return address; }
}

export function connectHub({ address, room, device, invite, joined, left, receive, event, stats }) {
  const peers = new Set();
  let ws = null, retry = 0, timer = 0, heard = 0;
  const dropAll = () => { for (const id of [...peers]) { peers.delete(id); left(id); } };
  const open = () => {
    clearTimeout(timer);
    const q = new URLSearchParams({ room, device: String(device) });
    if (invite) q.set('i', invite);
    const sock = new WebSocket(`ws://${address}/hub?${q}`);
    sock.binaryType = 'arraybuffer';
    ws = sock;
    heard = performance.now();
    event('hub-connecting', { attempt: retry });
    sock.onopen = () => { retry = 0; event('hub-open'); };
    sock.onmessage = ({ data }) => {
      if (sock !== ws) return;
      heard = performance.now();
      if (typeof data === 'string') {
        const m = JSON.parse(data);
        if (m.join != null && !peers.has(String(m.join))) { peers.add(String(m.join)); joined(String(m.join)); }
        else if (m.leave != null && peers.delete(String(m.leave))) left(String(m.leave));
        return;
      }
      const u8 = new Uint8Array(data);
      const from = String(new DataView(data).getUint32(0));
      receive(u8.subarray(4), from);
    };
    sock.onclose = () => {
      if (sock !== ws) return;
      ws = null;
      event('hub-closed');
      dropAll();
      timer = setTimeout(open, Math.min(5000, 500 * 2 ** retry++));
    };
  };
  // A hub that went away without closing the socket (its phone left the
  // Wi-Fi, or slept) sends no pings: start over.
  setInterval(() => {
    if (ws && ws.readyState === WebSocket.OPEN && performance.now() - heard > 25000) { event('hub-silent'); ws.close(); ws.onclose?.(); }
  }, 5000);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && !ws) { retry = 0; open(); }
  });
  addEventListener('pagehide', () => { const s = ws; ws = null; s?.close(); dropAll(); });
  addEventListener('pageshow', (e) => { if (e.persisted && !ws) open(); });
  open();
  return {
    isOpen: () => ws?.readyState === WebSocket.OPEN,
    send: (u8) => {
      if (!ws || ws.readyState !== WebSocket.OPEN || !peers.size) return;
      ws.send(u8);
      stats.transportPackets++; stats.transportBytes += u8.length;
    },
  };
}
