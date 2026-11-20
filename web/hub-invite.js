// Inviting people to an offline table: QR codes for the host phone's Wi-Fi
// (when it made its own hotspot), for the game, and for the Android app.
import qrcode from './vendor/qrcode.js';
import { hubInfo } from './hub.js';

const $ = (id) => document.getElementById(id);

/** An SVG QR code for `text`. */
export function qrSvg(text) {
  const q = qrcode(0, 'M');
  q.addData(text);
  q.make();
  return q.createSvgTag({ cellSize: 4, margin: 4, scalable: true });
}

// The Wi-Fi QR format phones' cameras read (escape \ ; , : ").
const wifiEsc = (s) => s.replace(/([\\;,:"])/g, '\\$1');
export const wifiQrText = ({ ssid, password }) =>
  `WIFI:T:${password ? 'WPA' : 'nopass'};S:${wifiEsc(ssid)};${password ? `P:${wifiEsc(password)};` : ''};`;

function card(title, note, text, extra = '') {
  const d = document.createElement('div');
  d.className = 'qrCard';
  d.innerHTML = `<h3></h3><div class="qr"></div><p></p>${extra}`;
  d.querySelector('h3').textContent = title;
  d.querySelector('p').textContent = note;
  d.querySelector('.qr').innerHTML = qrSvg(text);
  return d;
}

export async function openHubInvite({ hub, room, url, closeSheets }) {
  closeSheets();
  const list = $('hubCodes');
  list.replaceChildren(Object.assign(document.createElement('p'), { textContent: 'Asking the host phone…' }));
  $('hubInviteSheet').classList.add('open');
  let info = {};
  try { info = await hubInfo(hub); } catch {}
  const addr = info.addresses?.[0] ?? hub;
  const cards = [];
  let n = 1;
  if (info.wifi?.ssid) {
    cards.push(card(`${n++} · Join this phone’s Wi-Fi`,
      `Scan with the camera, or pick “${info.wifi.ssid}” in Wi-Fi settings${info.wifi.password ? ` (password ${info.wifi.password})` : ''}. If the phone warns there’s no internet, stay connected.`,
      wifiQrText(info.wifi)));
  }
  cards.push(card(`${n++} · Open the game`,
    info.wifi?.ssid ? 'Then scan this. It opens in the browser; no app or internet needed.' : 'On the same Wi-Fi as this phone, scan this. It opens in the browser; no app or internet needed.',
    `http://${addr}/join?room=${encodeURIComponent(room)}`));
  if (info.app) {
    cards.push(card('Or get the Android app',
      'Optional. Downloads the app from this phone; allow the install when asked. In the app, tap Join and pick this phone.',
      `http://${addr}/app`));
  }
  // For a device without a camera that reads codes.
  const addrs = document.createElement('details');
  addrs.className = 'tip';
  addrs.innerHTML = '<summary>Can’t scan?</summary><p></p>';
  addrs.querySelector('p').textContent = `On the same Wi-Fi, open http://${addr}/join in a browser.`;
  list.replaceChildren(...cards, addrs);
}

if ($('hubInviteClose')) $('hubInviteClose').onclick = () => $('hubInviteSheet').classList.remove('open');
