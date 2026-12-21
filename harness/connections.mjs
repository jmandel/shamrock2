// Exercise connection negotiation itself, including the case the ordinary
// game harness misses: signaling succeeds but WebRTC cannot find a route.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, open } from 'node:fs/promises';
import { chromium } from 'playwright';
import { serve } from './serve.mjs';

const PORT = Number(process.env.PORT ?? 8837), SIGNAL = Number(process.env.SIGNAL ?? 8838), TURN = Number(process.env.TURN ?? 8839);
const base = `http://localhost:${PORT}/`;
const server = await serve({ port: PORT, relayPort: SIGNAL, quiet: true });
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM ?? undefined });
const errors = [];
const contexts = [];
let turn, turnLog;

async function page(room, { delay = false, block = false, config, ice } = {}) {
  const context = await browser.newContext();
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
  if (config) await context.route('**/network.json', (route) => route.fulfill({ json: config }));
  if (ice) await context.route('**/test-ice', (route) => route.fulfill({ json: ice }));
  const p = await context.newPage();
  p.on('pageerror', (e) => errors.push(e.message));
  const q = new URLSearchParams({ signal: `ws://localhost:${SIGNAL}` });
  await p.goto(`${base}?${q}#${room}`);
  await p.waitForFunction(() => window.__cl);
  return p;
}

const connected = (pages, count = 1, timeout = 40000) => Promise.all(pages.map((p) => p.waitForFunction((n) => __cl.peerCount() >= n, count, { timeout })));
const close = (pages) => Promise.all(pages.map((p) => p.context().close()));

try {
  {
    const room = `slow-${randomUUID()}`;
    const pages = await Promise.all([page(room, { delay: true }), page(room, { delay: true })]);
    await connected(pages);
    for (const p of pages) assert.equal(await p.evaluate(() => __cl.stats.joins), 1);
    for (const p of pages) {
      const report = await p.evaluate(() => __cl.connectionReport());
      assert.equal(report.current.settings.turnServers, 0);
      assert.equal(report.current.relayFallback.state, 'idle');
      assert.equal(report.current.relayFallback.packetsSent, 0);
      assert(report.current.attempts.some((a) => a.state === 'connected' && a.path?.kind === 'direct'));
      assert(report.current.relays.some((r) => r.state === 'open'));
    }
    console.log('PASS slow negotiation survives past the old 12-second room reset (zero relay fallback traffic)');
    console.log('PASS diagnostics distinguish a selected direct path from unconfigured TURN');
    await close(pages);
  }
  {
    const room = `blocked-${randomUUID()}`;
    const noFallback = { iceServers: [], relayFallback: false };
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
      assert.equal(report.current.relayFallback.state, 'disabled');
      assert(report.current.events.some((e) => e.kind === 'join-error' && e.category === 'route-failed'));
      assert(!JSON.stringify(report).includes(room), 'reports must not contain raw room names');
      await p.evaluate(() => { window.__blockIce = false; });
    }
    console.log('PASS a real failed ICE negotiation reports connection failure when fallback is disabled');
    pages.push(await page(room, { config: noFallback }));
    await connected(pages);
    for (const p of pages) assert.equal(await p.evaluate(() => document.getElementById('hint').textContent.includes("Couldn't connect")), false);
    console.log('PASS a successful connection clears the failure on the existing page');
    await close(pages);
  }
  {
    // End-to-end E2E-encrypted WebSocket fallback with WebRTC completely blocked on both peers.
    const room = `relay-fallback-${randomUUID()}`;
    const pages = await Promise.all([page(room, { block: true }), page(room, { block: true })]);
    await connected(pages, 1, 65000);
    await pages[0].evaluate(() => __cl.joinAs('Ana'));
    await pages[1].evaluate(() => __cl.joinAs('Ben'));
    await Promise.all(pages.map((p) => p.waitForFunction(() => __cl.ui().dealable.length === 2, null, { timeout: 15000 })));
    for (const p of pages) {
      assert.equal(await p.evaluate(() => document.getElementById('hint').textContent.includes("Couldn't connect")), false);
      const report = await p.evaluate(() => __cl.connectionReport());
      assert.equal(report.current.relayFallback.activePeers, 1);
      assert.equal(report.current.relayFallback.state, 'active');
      const serialized = JSON.stringify(report);
      assert(!serialized.includes(room), 'report must not contain raw room name');
    }
    console.log('PASS blocked-ICE peers connect and sync game state over encrypted WS relay fallback');

    // Verify bfcache pagehide -> pageshow cleans up and reconnects cleanly.
    await pages[0].evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })));
    await pages[0].waitForFunction(() => __cl.peerCount() === 0, null, { timeout: 10000 });
    await pages[0].evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
    await connected(pages, 1, 65000);
    console.log('PASS encrypted WS relay fallback survives pagehide -> pageshow (bfcache)');

    // Clean peer departure returns fallback survivor to idle status (no false error).
    await pages[1].evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide')));
    await new Promise((r) => setTimeout(r, 150));
    await pages[1].context().close();
    await pages[0].waitForFunction(() => __cl.peerCount() === 0, null, { timeout: 10000 });
    await pages[0].waitForFunction(() => {
      const h = document.getElementById('hint')?.textContent ?? '';
      return !h.includes('Connecting another way') && !h.includes("Couldn't connect");
    }, null, { timeout: 10000 });
    const afterLeave = await pages[0].evaluate(() => __cl.connectionReport());
    assert.equal(afterLeave.current.relayFallback.state, 'idle');
    console.log('PASS clean peer departure returns fallback survivor to idle status (no false error)');
    await close([pages[0]]);
  }
  {
    // Hybrid 3-player room: Alice & Bob stay direct WebRTC (0 relay packets),
    // Carol joins with ICE blocked -> Alice & Bob bridge Carol via encrypted WS relay.
    const room = `hybrid-${randomUUID()}`;
    const alice = await page(room);
    const bob = await page(room);
    await connected([alice, bob], 1, 30000);
    assert.equal((await alice.evaluate(() => __cl.connectionReport())).current.relayFallback.packetsSent, 0);
    const carol = await page(room, { block: true });
    await connected([alice, bob, carol], 2, 65000);
    await alice.evaluate(() => __cl.joinAs('Ana'));
    await bob.evaluate(() => __cl.joinAs('Ben'));
    await carol.evaluate(() => __cl.joinAs('Cal'));
    await Promise.all([alice, bob, carol].map((p) => p.waitForFunction(() => __cl.ui().dealable.length === 3, null, { timeout: 15000 })));
    const aRep = await alice.evaluate(() => __cl.connectionReport());
    const cRep = await carol.evaluate(() => __cl.connectionReport());
    assert(aRep.current.attempts.some((a) => a.state === 'connected' && a.path?.kind === 'direct'), 'Alice & Bob keep direct WebRTC');
    assert.equal(aRep.current.relayFallback.activePeers, 1, 'Alice bridges to Carol over relay');
    assert.equal(cRep.current.relayFallback.activePeers, 2, 'Carol connects to both Alice and Bob over relay');
    await carol.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide')));
    await new Promise((r) => setTimeout(r, 150));
    await carol.context().close();
    await Promise.all([alice, bob].map((p) => p.waitForFunction(() => __cl.peerCount() === 1, null, { timeout: 10000 })));
    assert.equal((await alice.evaluate(() => __cl.connectionReport())).current.relayFallback.activePeers, 0);
    assert.equal((await bob.evaluate(() => __cl.connectionReport())).current.relayFallback.activePeers, 0);
    console.log('PASS hybrid 3-player room keeps direct WebRTC between healthy peers while bridging blocked peer over relay');
    await close([alice, bob]);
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
    const credential = randomUUID().replace(/-/g, '');
    turn = spawn(process.env.TURN_BIN, [
      '-n', '--no-tls', '--no-dtls', '--no-cli', '--no-multicast-peers', '--allow-loopback-peers',
      '--fingerprint', '--lt-cred-mech', '-r', 'shamrock.test', '-u', `shamrock:${credential}`,
      '-L', '127.0.0.1', '-E', '127.0.0.1', '-p', String(TURN), '--min-port=49152', '--max-port=49200',
      '--log-file=stdout',
    ], { stdio: ['ignore', turnLog.fd, turnLog.fd] });
    await new Promise((r) => setTimeout(r, 800));
    const room = `turn-${randomUUID()}`;
    const config = { iceServersUrl: './test-ice' };
    const ice = [{ urls: `turn:127.0.0.1:${TURN}?transport=tcp`, username: 'shamrock', credential }];
    const pages = await Promise.all([page(room, { config, ice }), page(room, { config, ice })]);
    await connected(pages);
    for (const p of pages) {
      const report = await p.evaluate(() => __cl.connectionReport());
      assert.equal(report.current.settings.state, 'loaded');
      assert.equal(report.current.settings.turnServers, 1);
      assert(report.current.attempts.some((a) => a.state === 'connected' && a.path?.kind === 'turn'));
      assert(!JSON.stringify(report).includes(credential), 'reports must not retain TURN credentials');
    }
    await pages[0].evaluate(() => __cl.joinAs('Ana'));
    await pages[1].evaluate(() => __cl.joinAs('Ben'));
    await Promise.all(pages.map((p) => p.waitForFunction(() => __cl.ui().dealable.length === 2)));
    console.log('PASS TURN relay transport connects and syncs game state');
    await close(pages);
  } else {
    console.log('SKIP TURN transport (set TURN_BIN to a coturn executable)');
  }
  assert.deepEqual(errors, [], `page errors: ${errors.join('; ')}`);
} finally {
  await Promise.allSettled(contexts.map((c) => c.close()));
  turn?.kill();
  await turnLog?.close();
  await browser.close();
  await server.close();
}
