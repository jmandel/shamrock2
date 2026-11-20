// The offline hub (see web/hub.js), as the Android app runs it, for the dev
// server and the harness: a WebSocket relay per room, plus /hub-info,
// /join?room= and /app. android/src/.../Hub.java is the phone's copy.
import { WebSocketServer } from 'ws';
import { networkInterfaces } from 'node:os';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';

export function createHub({ apk = null, port } = {}) {
  const wss = new WebSocketServer({ noServer: true });
  const rooms = new Map(); // room -> Map(device -> socket)
  const invites = new Map(); // room -> invite payload last seen
  let lastRoom = null;
  const counters = { connections: 0, messages: 0 };

  wss.on('connection', (sock, req) => {
    const q = new URL(req.url, 'http://x').searchParams;
    const room = q.get('room') ?? '', device = q.get('device') ?? '';
    const id = Number(device) >>> 0;
    counters.connections++;
    lastRoom = room;
    if (q.get('i')) invites.set(room, q.get('i'));
    if (!rooms.has(room)) rooms.set(room, new Map());
    const members = rooms.get(room);
    members.get(device)?.terminate();
    for (const [other, s] of members) {
      if (other === device) continue;
      s.send(JSON.stringify({ join: id }));
      sock.send(JSON.stringify({ join: Number(other) }));
    }
    members.set(device, sock);
    sock.on('message', (data, binary) => {
      if (!binary) return;
      counters.messages++;
      const out = Buffer.allocUnsafe(4 + data.length);
      out.writeUInt32BE(id, 0);
      data.copy(out, 4);
      for (const [other, s] of members) if (other !== device && s.readyState === 1) s.send(out);
    });
    sock.on('close', () => {
      if (members.get(device) !== sock) return;
      members.delete(device);
      for (const s of members.values()) s.send(JSON.stringify({ leave: id }));
      if (!members.size) rooms.delete(room);
    });
  });
  const ping = setInterval(() => { for (const s of wss.clients) s.send('{"ping":1}'); }, 10000);
  ping.unref();

  const lanAddresses = () => Object.values(networkInterfaces()).flat()
    .filter((a) => a && a.family === 'IPv4' && !a.internal).map((a) => `${a.address}:${port}`);

  return {
    counters, rooms,
    upgrade(req, socket, head) {
      if (new URL(req.url, 'http://x').pathname !== '/hub') return false;
      wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
      return true;
    },
    /** Answers the hub's HTTP routes; false for anything else. */
    async http(req, res) {
      const url = new URL(req.url, 'http://x');
      if (url.pathname === '/hub-info') {
        res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*', 'cache-control': 'no-store' });
        res.end(JSON.stringify({ addresses: lanAddresses(), wifi: null, app: !!apk && existsSync(apk), room: lastRoom, invite: invites.get(lastRoom) ?? null }));
        return true;
      }
      if (url.pathname === '/join') {
        const room = url.searchParams.get('room') ?? lastRoom;
        if (!room) { res.writeHead(302, { location: '/offline.html?wait', 'cache-control': 'no-store' }); res.end(); return true; }
        const q = new URLSearchParams({ hub: 'here' });
        if (room && invites.get(room)) q.set('i', invites.get(room));
        res.writeHead(302, { location: `/?${q}${room ? `#${encodeURIComponent(room)}` : ''}`, 'cache-control': 'no-store' });
        res.end();
        return true;
      }
      if (url.pathname === '/app' && apk) {
        try {
          const body = await readFile(apk);
          res.writeHead(200, { 'content-type': 'application/vnd.android.package-archive', 'content-disposition': 'attachment; filename="shamrock.apk"' });
          res.end(body);
        } catch { res.writeHead(404).end('no app built'); }
        return true;
      }
      return false;
    },
    close() { clearInterval(ping); for (const s of wss.clients) s.terminate(); wss.close(); },
  };
}
