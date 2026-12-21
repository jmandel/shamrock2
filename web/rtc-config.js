// Deployment settings, separate from room links and saved games. A credential
// endpoint can mint browser-scoped TURN credentials without exposing its API key.
let serverClock = null;
export const discoveryTime = () => serverClock ? serverClock.ms + performance.now() - serverClock.tick : Date.now();

const DEFAULT_DERP_MAP_URL = 'https://tailcat.dev/derpmap.json';
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

function sampleClock(response, start, tick) {
  const duration = performance.now() - tick;
  const date = Date.parse(response.headers.get('Date'));
  // HTTP Date has one-second precision. Ignore Age: GitHub Pages' CDN stamps
  // Date when it serves a cached copy and still sends Age (up to 600 s), so
  // adding it would put each device's clock ahead by its copy's age.
  if (!Number.isFinite(date) || Math.abs(Date.now() - start - duration) >= 1000) return null;
  serverClock = { ms: date + 500, tick: tick + duration / 2 };
  return { clockOffsetMs: Math.round((serverClock.ms - start - duration / 2) / 1000) * 1000, clockUncertaintyMs: Math.ceil(duration / 2) + 1000, discoveryClock: 'server' };
}

export async function refreshDiscoveryClock() {
  const url = new URL('./network.json', import.meta.url);
  url.searchParams.set('clock', crypto.randomUUID());
  const start = Date.now(), tick = performance.now();
  const response = await fetch(url, { method: 'HEAD', cache: 'no-store', signal: AbortSignal.timeout(5000) });
  const clock = response.ok && sampleClock(response, start, tick);
  if (!clock) throw new Error('Server clock unavailable');
  return clock;
}

function parseTailcatConfig(config, derpOverride) {
  // Query ?derpmap=... (single URL or comma-separated failover list) is restricted
  // strictly to loopback for local testing so a crafted invite URL cannot redirect
  // fallback traffic to an arbitrary server.
  if (derpOverride) {
    const urls = [];
    for (const part of String(derpOverride).split(',')) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      try {
        const u = new URL(trimmed, location.href);
        if ((u.protocol === 'http:' || u.protocol === 'https:') && LOOPBACK_HOSTS.has(u.hostname)) {
          urls.push(u.toString());
        }
      } catch {}
    }
    if (urls.length) return { enabled: true, derpMapUrl: urls[0], derpMapUrls: urls };
  }
  if (config?.tailcat === false) return { enabled: false, derpMapUrl: null, derpMapUrls: [] };
  if (config?.tailcat && typeof config.tailcat === 'object') {
    const rawList = Array.isArray(config.tailcat.derpMapUrls)
      ? config.tailcat.derpMapUrls
      : (typeof config.tailcat.derpMapUrl === 'string' ? [config.tailcat.derpMapUrl] : []);
    const urls = [...new Set(rawList.filter((u) => typeof u === 'string' && /^https?:\/\//.test(u)))];
    if (urls.length) return { enabled: true, derpMapUrl: urls[0], derpMapUrls: urls };
    return { enabled: false, derpMapUrl: null, derpMapUrls: [] };
  }
  return { enabled: false, derpMapUrl: null, derpMapUrls: [] };
}

export async function loadNetworkConfig(report = () => {}, { derpOverride = null } = {}) {
  serverClock = null;
  let stage = 'configuration';
  let clock = { clockOffsetMs: null, clockUncertaintyMs: null, discoveryClock: 'device' };
  let tailcat = { enabled: false, derpMapUrl: null, derpMapUrls: [] };
  const get = async (url) => {
    const start = Date.now(), tick = performance.now();
    const response = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(5000) });
    // Compare only our own site's response, never a credential provider.
    if (stage === 'configuration') clock = sampleClock(response, start, tick) ?? clock;
    if (!response.ok) {
      const error = new Error('Could not load connection relay settings');
      error.status = response.status;
      throw error;
    }
    return response.json();
  };
  try {
    const config = await get(new URL('./network.json', import.meta.url));
    tailcat = parseTailcatConfig(config, derpOverride);
    if (config.iceServersUrl) stage = 'credentials';
    const data = config.iceServersUrl ? await get(new URL(config.iceServersUrl, import.meta.url)) : config;
    const servers = Array.isArray(data) ? data : data.iceServers;
    if (!Array.isArray(servers) || servers.some((server) => {
      const urls = typeof server?.urls === 'string' ? [server.urls] : server?.urls;
      return !Array.isArray(urls) || !urls.length || urls.some((url) => typeof url !== 'string' || !/^stuns?:|^turns?:/.test(url))
        || (urls.some((url) => /^turns?:/.test(url)) && (typeof server.username !== 'string' || typeof server.credential !== 'string'));
    })) throw new Error('Invalid connection relay settings');
    report({ state: 'loaded', source: stage, turnServers: servers.filter((s) => [s.urls].flat().some((url) => /^turns?:/.test(url))).length, tailcatEnabled: tailcat.enabled, ...clock });
    return { iceServers: servers, tailcat };
  } catch (error) {
    report({ state: 'failed', source: stage, status: error.status ?? null, turnServers: 0, tailcatEnabled: tailcat.enabled, ...clock });
    return { iceServers: [], tailcat };
  }
}

export async function loadIceServers(report = () => {}) {
  const { iceServers } = await loadNetworkConfig(report);
  return iceServers;
}

export { DEFAULT_DERP_MAP_URL };
