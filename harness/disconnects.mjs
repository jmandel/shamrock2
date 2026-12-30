// What the others see when a player drops off: nothing for a blip (a reload,
// a phone switching apps), one steady change if they stay gone, one back.
import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { serve } from './serve.mjs';

const PORT = 8961, RELAY = 8962;
const out = new URL('./out/disconnects/', import.meta.url).pathname;
await mkdir(out, { recursive: true });
const server = await serve({ port: PORT, relayPort: RELAY, quiet: true });
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM, args: ['--disable-features=WebRtcHideLocalIpsWithMdns'] });
const errors = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const url = `http://localhost:${PORT}/?signal=ws://localhost:${RELAY}#blip-${Date.now().toString(36)}`;

async function open(name, viewport) {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: 1 });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(`${name}: ${e.message}`));
  await page.goto(url);
  await page.waitForFunction(() => window.__cl?.tools);
  await page.evaluate((name) => window.__cl.joinAs(name), name);
  return { name, ctx, page, tool: (n, a = {}) => page.evaluate(([n, a]) => window.__cl.tools[n](a), [n, a]) };
}
/** Record every different look of the strip (and any board resize) from now on. */
const watch = (p) => p.page.evaluate(() => {
  const look = () => {
    const shown = (id) => !document.getElementById(id).hidden;
    const c = document.getElementById('c');
    return JSON.stringify({ hint: document.getElementById('hint').textContent, blinking: document.getAnimations().filter((a) => a.effect?.getTiming().iterations === Infinity).length,
      invite: shown('invite'), go: shown('go'), alt: shown('alt'), away: document.querySelectorAll('#segs .away').length, board: `${c.clientWidth}x${c.clientHeight}` });
  };
  const t0 = performance.now();
  let last = look();
  window.__looks = [{ t: 0, look: JSON.parse(last) }];
  clearInterval(window.__looking);
  window.__looking = setInterval(() => { const now = look(); if (now !== last) { last = now; window.__looks.push({ t: Math.round(performance.now() - t0), look: JSON.parse(now) }); } }, 15);
});
const looks = (p) => p.page.evaluate(() => window.__looks);
const show = (label, ls) => { console.log(`  ${label}: ${ls.length - 1} change(s)`); for (const l of ls) console.log(`    ${String(l.t).padStart(6)} ms ${JSON.stringify(l.look)}`); };
const linked = (p, n) => p.page.waitForFunction((n) => window.__cl.peerCount() === n, n, { timeout: 40000 });

try {
  const A = await open('Ana', { width: 390, height: 844 });
  let B = await open('Ben', { width: 1100, height: 800 });
  await linked(A, 1); await linked(B, 1);
  await A.tool('start_round');
  await B.page.waitForFunction(() => window.__cl.ui().phase === 'writing');
  await sleep(1500);

  console.log('Ben reloads his page');
  await watch(A);
  await B.page.reload(); await B.page.waitForFunction(() => window.__cl?.ui().seated);
  await linked(B, 1); await linked(A, 1); await sleep(1500);
  const blip = await looks(A);
  show('Ana sees', blip);
  await A.page.screenshot({ path: `${out}after-blip.png` });

  console.log('Ben closes the page and stays away');
  await watch(A);
  await B.ctx.close();
  await sleep(25000);
  const gone = await looks(A);
  show('Ana sees', gone);
  await A.page.screenshot({ path: `${out}gone.png` });

  console.log('Ben comes back');
  await watch(A);
  B = await open('Ben', { width: 1100, height: 800 });
  await linked(A, 1); await sleep(1500);
  const back = await looks(A);
  show('Ana sees', back);

  assert.equal(blip.length, 1, 'a reload changes nothing on the other screen');
  // (Their connection and their name can arrive a frame apart.)
  const words = (ls) => ls.map((l) => l.look.hint).filter((h, i, a) => h !== a[i - 1]);
  assert.deepEqual(words(gone), ['0 of 4 clues written', 'Reconnecting to the table…'], 'staying away is one change');
  assert.ok(gone[1].t > 9000, 'and not at once');
  assert.deepEqual(words(back), ['Reconnecting to the table…', '0 of 4 clues written'], 'coming back is one change');
  assert.ok([...blip, ...gone, ...back].every((l) => !l.look.blinking), 'nothing blinks');
  assert.deepEqual(errors, []);
  console.log('PASS');
} finally { await browser.close(); await server.close(); }
