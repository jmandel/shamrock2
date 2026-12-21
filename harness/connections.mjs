// Exercise connection negotiation itself, including the case the ordinary
// game harness misses: signaling succeeds but WebRTC cannot find a route.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, open, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { chromium } from 'playwright';
import { serve } from './serve.mjs';

const PORT = Number(process.env.PORT ?? 8837), SIGNAL = Number(process.env.SIGNAL ?? 8838), TURN = Number(process.env.TURN ?? 8839);
const base = `http://localhost:${PORT}/`;
const server = await serve({ port: PORT, relayPort: SIGNAL, quiet: true });
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM ?? undefined });
const errors = [];
const contexts = [];
let turn, turnLog, localDerp, mockNostr;

// Minimal in-process NIP-01 Nostr relay so harness tests exercise the real
// production trystero-nostr.js + lib.subscribe/createEvent code path offline.
async function startMockNostrRelay() {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise((r) => wss.once('listening', r));
  const port = wss.address().port;
  const subs = new Map(); // ws -> Map(subId -> filters[])
  wss.on('connection', (ws) => {
    const mySubs = new Map();
    subs.set(ws, mySubs);
    ws.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(String(raw)); } catch { return; }
      if (!Array.isArray(msg)) return;
      if (msg[0] === 'REQ' && typeof msg[1] === 'string') {
        mySubs.set(msg[1], msg.slice(2));
        ws.send(JSON.stringify(['EOSE', msg[1]]));
      } else if (msg[0] === 'CLOSE' && typeof msg[1] === 'string') {
        mySubs.delete(msg[1]);
      } else if (msg[0] === 'EVENT' && msg[1]?.id) {
        const ev = msg[1];
        ws.send(JSON.stringify(['OK', ev.id, true, '']));
        const xTags = (ev.tags ?? []).filter((t) => t[0] === 'x').map((t) => t[1]);
        for (const [peer, peerSubs] of subs) {
          if (peer.readyState !== 1) continue;
          for (const [subId, filters] of peerSubs) {
            const match = filters.some((f) => {
              if (f.kinds && !f.kinds.includes(ev.kind)) return false;
              if (f['#x'] && !f['#x'].some((x) => xTags.includes(x))) return false;
              return true;
            });
            if (match) peer.send(JSON.stringify(['EVENT', subId, ev]));
          }
        }
      }
    });
    ws.on('close', () => subs.delete(ws));
  });
  return { url: `ws://127.0.0.1:${port}`, close: () => new Promise((r) => wss.close(r)) };
}

async function startLocalDerp() {
  const dir = fileURLToPath(new URL('../tailcat', import.meta.url));
  const bin = `/tmp/shamrock-local-derp-${process.pid}`;
  execFileSync('go', ['build', '-o', bin, './local-derp'], { cwd: dir, stdio: 'pipe' });
  const proc = spawn(bin, [], { stdio: ['ignore', 'pipe', 'pipe'] });
  let errOut = '';
  proc.stderr.on('data', (d) => { errOut += String(d); });
  const derpMapUrl = await new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => reject(new Error(`local-derp timeout: ${errOut}`)), 15000);
    proc.once('error', (e) => { clearTimeout(timer); reject(e); });
    proc.once('exit', (code) => { clearTimeout(timer); reject(new Error(`local-derp exited ${code}: ${errOut}`)); });
    proc.stdout.on('data', (d) => {
      buf += String(d);
      const m = /^READY (https?:\/\/127\.0\.0\.1:\d+\/derpmap\.json)$/m.exec(buf);
      if (m) { clearTimeout(timer); resolve(m[1]); }
    });
  });
  return { proc, bin, derpMapUrl };
}

async function page(room, { delay = false, block = false, config, ice, derpMapUrl, nostrRelays, onTailcatReq } = {}) {
  const context = await browser.newContext(derpMapUrl ? { ignoreHTTPSErrors: true } : {});
  contexts.push(context);
  await context.addInitScript(({ delay, block, relay }) => {
    window.__blockIce = block;
    window.__rtc = [];
    const Native = RTCPeerConnection;
    window.RTCPeerConnection = class extends Native {
      constructor(config) {
        super(window.__blockIce ? { ...config, iceServers: [], iceTransportPolicy: 'relay' }
          : relay ? { ...config, iceTransportPolicy: 'relay' } : config);
        window.__rtc.push(this);
      }
      async setRemoteDescription(description) {
        if (delay && description.type === 'answer') await new Promise((r) => setTimeout(r, 14000));
        return super.setRemoteDescription(description);
      }
    };
  }, { delay, block, relay: !!ice });
  if (onTailcatReq) {
    await context.route('**/vendor/tailcat/**', (route) => {
      onTailcatReq(route.request().url());
      return route.continue();
    });
  }
  if (config) await context.route('**/network.json', (route) => route.fulfill({ json: config }));
  if (ice) await context.route('**/test-ice', (route) => route.fulfill({ json: ice }));
  const p = await context.newPage();
  p.on('pageerror', (e) => errors.push(e.message));
  const q = new URLSearchParams(nostrRelays ? { relays: nostrRelays } : { signal: `ws://localhost:${SIGNAL}` });
  if (derpMapUrl) q.set('derpmap', derpMapUrl);
  await p.goto(`${base}?${q}#${room}`);
  await p.waitForFunction(() => window.__cl);
  return p;
}

const connected = (pages, count = 1, timeout = 40000) => Promise.all(pages.map((p) => p.waitForFunction((n) => __cl.peerCount() >= n, count, { timeout })));
const close = (pages) => Promise.all(pages.map((p) => p.context().close()));

try {
  {
    const room = `slow-${randomUUID()}`;
    const tailcatReqs = [];
    const pages = await Promise.all([
      page(room, { delay: true, onTailcatReq: (u) => tailcatReqs.push(u) }),
      page(room, { delay: true, onTailcatReq: (u) => tailcatReqs.push(u) }),
    ]);
    await connected(pages);
    for (const p of pages) assert.equal(await p.evaluate(() => __cl.stats.joins), 1);
    assert.equal(tailcatReqs.length, 0, `slow direct WebRTC must download 0 bytes of tailcat, saw: ${tailcatReqs.join(', ')}`);
    for (const p of pages) {
      const report = await p.evaluate(() => __cl.connectionReport());
      assert.equal(report.current.settings.turnServers, 0);
      assert.equal(report.current.tailcat.state, 'idle');
      assert(report.current.attempts.some((a) => a.state === 'connected' && a.path?.kind === 'direct'));
      assert(report.current.relays.some((r) => r.state === 'open'));
    }
    console.log('PASS slow negotiation survives past the old 12-second room reset (0 KB tailcat fetched)');
    console.log('PASS diagnostics distinguish a selected direct path from unconfigured TURN');
    await close(pages);
  }
  {
    const room = `blocked-${randomUUID()}`;
    const noFallback = { iceServers: [], tailcat: false };
    const pages = await Promise.all([
      page(room, { block: true, config: noFallback }),
      page(room, { block: true, config: noFallback }),
    ]);
    await Promise.all(pages.map((p) => p.waitForFunction(() => document.getElementById('hint').textContent.includes("Couldn't connect"), null, { timeout: 65000 })));
    for (const p of pages) {
      assert.equal(await p.evaluate(() => __cl.peerCount()), 0);
      assert.match(await p.evaluate(() => __cl.stats.connectionError), /after exchanging SDP/);
      assert.equal(await p.evaluate(() => __cl.stats.joins), 1);
      const report = await p.evaluate(() => __cl.connectionReport());
      assert(report.current.discovered > 0);
      assert.equal(report.current.app.connectedPeers, 0);
      assert.equal(report.current.tailcat.state, 'disabled');
      assert(report.current.events.some((e) => e.kind === 'join-error' && e.category === 'route-failed'));
      assert(!JSON.stringify(report).includes(room), 'reports must not contain raw room names');
      await p.evaluate(() => { window.__blockIce = false; });
    }
    console.log('PASS a real failed ICE negotiation reports connection failure when fallback is disabled');
    // A new reachable peer arrives after the route becomes available. The
    // existing pages must clear their error without reloading or losing state.
    pages.push(await page(room, { config: noFallback }));
    await connected(pages);
    for (const p of pages) assert.equal(await p.evaluate(() => document.getElementById('hint').textContent.includes("Couldn't connect")), false);
    console.log('PASS a successful connection clears the failure on the existing page');
    await close(pages);
  }
  {
    // Real end-to-end tailcat WASM fallback over a local WebSocket DERP server
    // with WebRTC completely blocked on both peers.
    localDerp = await startLocalDerp();
    const room = `tailcat-${randomUUID()}`;
    const tailcatReqs = [];
    const pages = await Promise.all([
      page(room, { block: true, derpMapUrl: localDerp.derpMapUrl, onTailcatReq: (u) => tailcatReqs.push(u) }),
      page(room, { block: true, derpMapUrl: localDerp.derpMapUrl, onTailcatReq: (u) => tailcatReqs.push(u) }),
    ]);
    await connected(pages, 1, 70000);
    assert(tailcatReqs.some((u) => u.includes('tailcat.wasm')), 'blocked peers must lazy-load tailcat WASM');
    await pages[0].evaluate(() => __cl.joinAs('Ana'));
    await pages[1].evaluate(() => __cl.joinAs('Ben'));
    await Promise.all(pages.map((p) => p.waitForFunction(() => __cl.ui().dealable.length === 2, null, { timeout: 20000 })));
    for (const p of pages) {
      assert.equal(await p.evaluate(() => document.getElementById('hint').textContent.includes("Couldn't connect")), false);
      const report = await p.evaluate(() => __cl.connectionReport());
      assert.equal(report.current.tailcat.activePeers, 1);
      assert.equal(report.current.tailcat.state, 'listening');
      assert.equal(report.current.app.connectedPeers, 1);
      const serialized = JSON.stringify(report);
      for (const secret of ['127.0.0.1', 'Ana', 'Ben', room]) assert(!serialized.includes(secret), `report leaked ${secret}`);
      assert(!/tc[A-Za-z0-9_-]{20,}/.test(serialized), 'report must not contain raw tailcat addresses');
    }
    console.log('PASS blocked-ICE peers connect and sync game state over tailcat WASM/DERP with zero secret leaks');

    // Verify bfcache pagehide -> pageshow cleans up and reconnects cleanly.
    await pages[0].evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })));
    await pages[0].waitForFunction(() => __cl.peerCount() === 0, null, { timeout: 10000 });
    await pages[0].evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
    await connected(pages, 1, 60000);
    console.log('PASS tailcat fallback survives pagehide -> pageshow (bfcache) without stale state');

    // H1 regression: when the last fallback peer leaves cleanly, the survivor must
    // return to idle ("Waiting for others" / "Reconnecting"), NOT "Connecting another way" or "Couldn't connect".
    await pages[1].evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide')));
    await new Promise((r) => setTimeout(r, 150));
    await pages[1].context().close();
    await pages[0].waitForFunction(() => __cl.peerCount() === 0, null, { timeout: 10000 });
    await pages[0].waitForFunction(() => {
      const h = document.getElementById('hint')?.textContent ?? '';
      return !h.includes('Connecting another way') && !h.includes("Couldn't connect");
    }, null, { timeout: 10000 });
    const afterLeave = await pages[0].evaluate(() => __cl.connectionReport());
    assert.equal(afterLeave.current.tailcat.state, 'idle');
    console.log('PASS clean peer departure returns fallback survivor to idle status (no false error)');
    await close([pages[0]]);
  }
  {
    // M2 regression: exercise the real production Nostr signaling path (lib.subscribe / lib.createEvent)
    // end-to-end with blocked ICE and local DERP.
    mockNostr = await startMockNostrRelay();
    const room = `nostr-tc-${randomUUID()}`;
    const pages = await Promise.all([
      page(room, { block: true, nostrRelays: mockNostr.url, derpMapUrl: localDerp.derpMapUrl }),
      page(room, { block: true, nostrRelays: mockNostr.url, derpMapUrl: localDerp.derpMapUrl }),
    ]);
    await connected(pages, 1, 70000);
    await pages[0].evaluate(() => __cl.joinAs('Nora'));
    await pages[1].evaluate(() => __cl.joinAs('Omar'));
    await Promise.all(pages.map((p) => p.waitForFunction(() => __cl.ui().dealable.length === 2, null, { timeout: 20000 })));
    for (const p of pages) {
      const rep = await p.evaluate(() => __cl.connectionReport());
      assert.equal(rep.current.mode, 'nostr');
      assert.equal(rep.current.tailcat.activePeers, 1);
    }
    console.log('PASS production Nostr signaling path establishes tailcat fallback and syncs state');
    await close(pages);
  }
  {
    // Hybrid 3-player room: Alice & Bob stay direct WebRTC (0 KB tailcat at start),
    // Carol joins with ICE blocked -> Alice & Bob lazily bridge to Carol via tailcat.
    const room = `hybrid-${randomUUID()}`;
    const abTailcatReqs = [];
    const alice = await page(room, { derpMapUrl: localDerp.derpMapUrl, onTailcatReq: (u) => abTailcatReqs.push(u) });
    const bob = await page(room, { derpMapUrl: localDerp.derpMapUrl, onTailcatReq: (u) => abTailcatReqs.push(u) });
    await connected([alice, bob], 1, 30000);
    assert.equal(abTailcatReqs.length, 0, 'direct peers must not load tailcat before a blocked peer joins');
    const carol = await page(room, { block: true, derpMapUrl: localDerp.derpMapUrl });
    await connected([alice, bob, carol], 2, 70000);
    await alice.evaluate(() => __cl.joinAs('Ana'));
    await bob.evaluate(() => __cl.joinAs('Ben'));
    await carol.evaluate(() => __cl.joinAs('Cal'));
    await Promise.all([alice, bob, carol].map((p) => p.waitForFunction(() => __cl.ui().dealable.length === 3, null, { timeout: 20000 })));
    const aRep = await alice.evaluate(() => __cl.connectionReport());
    const cRep = await carol.evaluate(() => __cl.connectionReport());
    assert(aRep.current.attempts.some((a) => a.state === 'connected' && a.path?.kind === 'direct'), 'Alice & Bob keep direct WebRTC');
    assert.equal(aRep.current.tailcat.activePeers, 1, 'Alice bridges to Carol over tailcat');
    assert.equal(cRep.current.tailcat.activePeers, 2, 'Carol connects to both Alice and Bob over tailcat');
    // M1 regression: after Carol departs cleanly, Alice & Bob remain direct with 0 tailcat peers.
    await carol.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide')));
    await new Promise((r) => setTimeout(r, 150));
    await carol.context().close();
    await Promise.all([alice, bob].map((p) => p.waitForFunction(() => __cl.peerCount() === 1, null, { timeout: 10000 })));
    assert.equal((await alice.evaluate(() => __cl.connectionReport())).current.tailcat.activePeers, 0);
    assert.equal((await bob.evaluate(() => __cl.connectionReport())).current.tailcat.activePeers, 0);
    console.log('PASS hybrid 3-player room keeps direct WebRTC between healthy peers while bridging blocked peer over tailcat');
    await close([alice, bob]);
  }
  {
    // Multi-map failover: dead primary DERP map automatically fails over to live secondary.
    const room = `derp-failover-${randomUUID()}`;
    const failoverMaps = `https://127.0.0.1:1/dead-derpmap.json,${localDerp.derpMapUrl}`;
    const pages = await Promise.all([
      page(room, { block: true, derpMapUrl: failoverMaps }),
      page(room, { block: true, derpMapUrl: failoverMaps }),
    ]);
    await connected(pages, 1, 70000);
    await pages[0].evaluate(() => __cl.joinAs('Ada'));
    await pages[1].evaluate(() => __cl.joinAs('Bo'));
    await Promise.all(pages.map((p) => p.waitForFunction(() => __cl.ui().dealable.length === 2, null, { timeout: 20000 })));
    for (const p of pages) {
      const rep = await p.evaluate(() => __cl.connectionReport());
      assert(rep.current.events.some((e) => e.kind === 'tailcat-map-failover' && e.from === 0 && e.to === 1), 'expected failover event 0 -> 1');
      assert.equal(rep.current.tailcat.activePeers, 1);
    }
    console.log('PASS dead primary DERP map automatically fails over to secondary and syncs gameplay');
    await close(pages);
  }
  {
    const room = `config-down-${randomUUID()}`;
    const pages = await Promise.all([page(room, { config: { iceServersUrl: './missing-credentials' } }), page(room)]);
    await connected(pages);
    const report = await pages[0].evaluate(() => __cl.connectionReport());
    assert.equal(report.current.settings.state, 'failed');
    assert.equal(report.current.settings.source, 'credentials');
    assert.equal(report.current.settings.status, 404);
    await pages[0].reload();
    await pages[0].waitForFunction(() => window.__cl);
    const reloaded = await pages[0].evaluate(() => __cl.connectionReport());
    assert.equal(reloaded.previous[0].session, report.current.session);
    assert.equal(reloaded.previous[0].settings.status, 404);
    console.log('PASS unavailable relay credentials still allow a direct connection');
    console.log('PASS a reload preserves the previous connection report');
    await close(pages);
  }
  {
    await server.stopRelay();
    const p = await page(`discovery-down-${randomUUID()}`);
    await p.evaluate(() => __cl.watch());
    await p.click('#menuBtn');
    await p.click('#connectionBtn');
    await p.waitForFunction(() => document.getElementById('connectionHeadline').textContent.includes('Cannot reach room discovery'), null, { timeout: 20000 });
    assert.equal((await p.evaluate(() => __cl.connectionReport())).current.discovered, 0);
    // Clipboard denial must leave a selectable report on the phone.
    await p.evaluate(() => { Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => { throw new Error('denied'); } } }); });
    await p.click('#connectionCopy');
    await p.waitForFunction(() => !document.getElementById('connectionReport').hidden);
    assert.equal(JSON.parse(await p.inputValue('#connectionReport')).current.schema, 1);
    const download = p.waitForEvent('download');
    await p.click('#connectionSave');
    assert.match((await download).suggestedFilename(), /^shamrock-connection-.*\.json$/);
    await server.startRelay();
    await p.waitForFunction(async () => (await __cl.connectionReport()).current.relays.some((r) => r.state === 'open'), null, { timeout: 40000 });
    console.log('PASS discovery outage, clipboard fallback, report download and relay recovery');
    await close([p]);
  }
  if (process.env.TURN_BIN) {
    await mkdir(new URL('./out/', import.meta.url), { recursive: true });
    turnLog = await open(new URL('./out/turn.log', import.meta.url), 'w');
    const credential = randomUUID();
    turn = spawn(process.env.TURN_BIN, [
      '-n', '--no-cli', '--no-tls', '--listening-ip=127.0.0.1', '--relay-ip=127.0.0.1',
      `--listening-port=${TURN}`, '--min-port=8840', '--max-port=8859', '--allow-loopback-peers',
      '--no-multicast-peers', '--realm=shamrock-harness', `--user=shamrock:${credential}`, '--lt-cred-mech',
      '--relay-threads=1', '--log-file=stdout', `--pidfile=/tmp/shamrock-turn-${process.pid}.pid`,
    ], { stdio: ['ignore', turnLog.fd, turnLog.fd] });
    await new Promise((resolve, reject) => {
      turn.once('error', reject);
      turn.once('exit', (code) => reject(new Error(`TURN exited with ${code}`)));
      setTimeout(resolve, 1000);
    });
    const room = `turn-${randomUUID()}`;
    // TCP transport covers the fallback needed when UDP is blocked.
    const ice = [{ urls: `turn:127.0.0.1:${TURN}?transport=tcp`, username: 'shamrock', credential }];
    const pages = await Promise.all([page(room, { config: { iceServersUrl: './test-ice' }, ice }), page(room, { config: { iceServers: ice }, ice })]);
    await connected(pages);
    for (const p of pages) {
      assert.equal(await p.evaluate(async () => {
        for (const pc of window.__rtc) {
          const stats = await pc.getStats();
          for (const row of stats.values()) {
            if (row.type === 'candidate-pair' && row.state === 'succeeded' && stats.get(row.localCandidateId)?.candidateType === 'relay') return true;
          }
        }
        return false;
      }), true, 'connection must actually use TURN');
    }
    await pages[0].evaluate(() => __cl.joinAs('Ana'));
    await pages[1].evaluate(() => __cl.joinAs('Ben'));
    await Promise.all(pages.map((p) => p.waitForFunction(() => __cl.ui().dealable.length === 2)));
    for (const p of pages) {
      const report = await p.evaluate(() => __cl.connectionReport());
      assert.equal(report.current.settings.turnServers, 1);
      assert(report.current.attempts.some((a) => a.state === 'connected' && a.path?.kind === 'turn'));
      for (const secret of [credential, '127.0.0.1', 'Ana', 'Ben', room]) assert(!JSON.stringify(report).includes(secret), `report leaked ${secret}`);
    }
    console.log('PASS game state syncs over TURN/TCP with direct connections disabled');
    console.log('PASS diagnostics verify TURN is actually in use without exposing credentials or ICE addresses');
    await close(pages);
  } else console.log('SKIP TURN transport (set TURN_BIN to a coturn executable)');
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  await server.close();
  if (turn && turn.exitCode === null) {
    const exited = new Promise((resolve) => turn.once('exit', resolve));
    turn.kill();
    await exited;
  }
  if (mockNostr) await mockNostr.close();
  if (localDerp) {
    if (localDerp.proc.exitCode === null) {
      const exited = new Promise((resolve) => localDerp.proc.once('exit', resolve));
      localDerp.proc.kill();
      await exited;
    }
    await rm(localDerp.bin, { force: true });
  }
  await turnLog?.close();
}
