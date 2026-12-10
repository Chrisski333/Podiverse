'use strict';
// Synchronisation through WordPress (plugin 'CastSpace Sync for WordPress', folder wordpress/castspace-sync of this repository). Runs in
// the update process; sync.js does the merging, this file is the storage it uses instead of a folder ('store') and the registration.
//
// Keys (the same derivation as the plugin's page in the browser, assets/admin.js):
//   master = PBKDF2-SHA256(password, 'castspace-sync:v1:' + user name in lower case, 600,000 rounds, 32 bytes)
//   auth   = HMAC-SHA256(master, 'auth')  - proves the password to WordPress (which stores only a hash of it)
//   enc    = HMAC-SHA256(master, 'enc')   - encrypts the data (AES-256-GCM); never leaves the device
// So WordPress never learns the password nor the key of the data: it stores data it cannot read (end-to-end encryption).
// Each device has its own Ed25519 key pair and signs every request (see rest.php of the plugin); WordPress knows only the public key.
// The registration: the device sends user name, auth, its public key and the SHA-256 of a registration code it shows; the user enters the
// code in WordPress, which then activates the device.
// Stored data of a device: 'CSS1' + IV (12 bytes) + tag (16 bytes) + AES-256-GCM of the gzipped sync file (format of sync.js); the
// additional data of the encryption is the device id, so the server cannot pass off the data of one device as another's.
const crypto = require('crypto');

const ITERATIONS = 600000;
const MAGIC = Buffer.from('CSS1');
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // (without 0/O and 1/I, which are easily confused)

class WpError extends Error {
  constructor(code, status, message) { super(message || code); this.code = code; this.status = status; }
}

// Keys from the password (asynchronous: 600,000 rounds take a moment)
function deriveKeys(password, user) {
  return new Promise((resolve, reject) => {
    crypto.pbkdf2(String(password).normalize('NFC'), 'castspace-sync:v1:' + String(user).trim().toLowerCase(), ITERATIONS, 32, 'sha256', (err, master) => {
      if (err) { reject(err); return; }
      const mac = (label) => crypto.createHmac('sha256', master).update(label).digest();
      resolve({ auth: mac('auth').toString('hex'), enc: mac('enc') });
    });
  });
}
// New key pair of the device: private key (PKCS#8, base64) and public key (32 bytes, hex)
function newKeyPair() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  return { priv: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'), pub: publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex') };
}
// Registration code of 8 characters ('K7Q4-M2XP') and its hash as the plugin computes it
function newCode() {
  let c = '';
  for (const b of crypto.randomBytes(8)) c += CODE_CHARS[b % 32];
  return { code: c.slice(0, 4) + '-' + c.slice(4), hash: crypto.createHash('sha256').update(c).digest('hex') };
}

function encrypt(gz, key, deviceId) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(Buffer.from(deviceId));
  const body = Buffer.concat([c.update(gz), c.final()]);
  return Buffer.concat([MAGIC, iv, c.getAuthTag(), body]);
}
function decrypt(buf, key, deviceId) {
  if (buf.length < 32 || !buf.subarray(0, 4).equals(MAGIC)) throw new WpError('bad_data');
  const d = crypto.createDecipheriv('aes-256-gcm', key, buf.subarray(4, 16));
  d.setAAD(Buffer.from(deviceId));
  d.setAuthTag(buf.subarray(16, 32));
  return Buffer.concat([d.update(buf.subarray(32)), d.final()]); // (throws if the data was changed or encrypted with another key)
}

// http(s) only; plain http only for the own computer (tests) - everything else needs HTTPS
function checkUrl(u) {
  let x; try { x = new URL(u); } catch { throw new WpError('bad_url'); }
  if (x.protocol === 'https:') return;
  if (x.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(x.hostname)) return;
  throw new WpError(x.protocol === 'http:' ? 'https' : 'bad_url');
}

async function jsonOf(res) {
  let j = null; try { j = await res.json(); } catch { /* no JSON */ }
  if (!res.ok) throw new WpError((j && j.code) || 'http_' + res.status, res.status, j && j.message);
  return j || {};
}

// Finds the address of the synchronisation: the one shown on the plugin's page, or just the address of the website
// (then /wp-json/castspace-sync/v1, and for websites without 'pretty' addresses ?rest_route=/castspace-sync/v1). Returns the base address.
async function discover(fetch, input) {
  let u = String(input || '').trim().replace(/\/+$/, '');
  // (without a scheme: https - only the own computer is reached with http, see checkUrl)
  if (!/^[a-z]+:\/\//i.test(u)) u = (/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i.test(u) ? 'http://' : 'https://') + u;
  checkUrl(u);
  const tries = /\/wp-json\/|rest_route=/.test(u) ? [u] : [u, u + '/wp-json/castspace-sync/v1', u + '/?rest_route=/castspace-sync/v1'];
  let last = new WpError('not_found');
  for (const base of tries) {
    try {
      const res = await fetch(base + '/config', { headers: { Accept: 'application/json' } });
      const j = await res.json().catch(() => null);
      if (res.ok && j && j.app === 'castspace-sync') return { base, config: j };
    } catch (e) { last = new WpError('network', 0, String((e && e.message) || e)); }
  }
  throw last;
}

// Registers this device: { url, user, password, deviceId, name, platform, app } -> { code, secret, base, user, expires }
// secret = { priv, pub, enc } is stored by the main process (encrypted with the key store of the system).
async function register(fetch, p) {
  const { base, config } = await discover(fetch, p.url);
  if (config.iterations && config.iterations !== ITERATIONS) throw new WpError('version');
  const keys = await deriveKeys(p.password, p.user);
  const kp = newKeyPair();
  const code = newCode();
  const res = await fetch(base + '/register', { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ user: p.user, auth: keys.auth, device: p.deviceId, name: p.name, platform: p.platform, app: p.app, pubkey: kp.pub, code: code.hash }) });
  const j = await jsonOf(res);
  return { code: code.code, expires: j.expires * 1000, base, user: j.user || p.user, secret: { priv: kp.priv, pub: kp.pub, enc: keys.enc.toString('base64') } };
}

// Storage for sync.js. cfg = { base, user, deviceId, secret: { priv, enc } }, fetch = Electron's net.fetch.
// state: 'active', 'pending' (waiting for the code), 'password' (the password was changed in WordPress), 'removed' (the device was removed
// or its code expired), 'forbidden' (the user may no longer synchronise); interval = minutes between two rounds (setting of the plugin).
function store(fetch, cfg) {
  const priv = crypto.createPrivateKey({ key: Buffer.from(cfg.secret.priv, 'base64'), format: 'der', type: 'pkcs8' });
  let enc = Buffer.from(cfg.secret.enc, 'base64');
  let lastTs = 0, written = false;
  const s = { kind: 'wp', state: 'unknown', interval: 5, expires: 0 };
  // Signed request; the time stamps are strictly increasing (the plugin refuses a time it has seen)
  async function req(method, route, body) {
    const data = body === undefined ? '' : JSON.stringify(body);
    const ts = Math.max(Date.now(), lastTs + 1); lastTs = ts;
    const msg = [method, route, cfg.user, cfg.deviceId, ts, crypto.createHash('sha256').update(data).digest('hex')].join('\n');
    const sig = crypto.sign(null, Buffer.from(msg), priv).toString('base64');
    const res = await fetch(cfg.base + route, { method, body: data || undefined, headers: {
      Accept: 'application/json', ...(data ? { 'Content-Type': 'application/json' } : {}),
      'X-CastSpace-User': cfg.user, 'X-CastSpace-Device': cfg.deviceId, 'X-CastSpace-Time': String(ts), 'X-CastSpace-Signature': sig } });
    try { const j = await jsonOf(res); if (j.interval) s.interval = j.interval; return j; } catch (e) { noteError(e); throw e; }
  }
  // Errors that change the state of the device
  function noteError(e) {
    const st = { unknown_device: 'removed', password: 'password', pending: 'pending', forbidden: 'forbidden' }[e.code];
    if (st) s.state = st;
  }
  Object.assign(s, {
    // Asks for the state (also while waiting for the registration code)
    async check() { const j = await req('GET', '/status'); s.state = j.state; s.expires = (j.expires || 0) * 1000; return s.state; },
    // The other devices: [{ name: device id, key: tag, device: { name, platform, written, version } }]
    async list() {
      const j = await req('GET', '/files');
      return (j.files || []).map((f) => ({ name: f.device, key: f.etag, info: { name: f.name, platform: f.platform, written: f.updated * 1000, version: f.app } }));
    },
    async read(name) { const j = await req('GET', '/file/' + name); return decrypt(Buffer.from(j.data, 'base64'), enc, name); },
    async write(gz) { await req('PUT', '/file', { data: encrypt(gz, enc, cfg.deviceId).toString('base64') }); written = true; },
    // (whether the own data was sent since the start - sync.js skips writing unchanged data only then)
    exists: () => written,
    // New password (after it was changed in WordPress): proves it and uses the new key from now on. Returns the new key (base64).
    async repass(password) {
      const keys = await deriveKeys(password, cfg.user);
      await req('POST', '/repass', { auth: keys.auth });
      enc = keys.enc; s.state = 'active'; written = false;
      return keys.enc.toString('base64');
    },
    // Leaves the synchronisation (switched off in the app); errors do not matter - the device is forgotten here anyway
    async leave() { try { await req('DELETE', '/device'); } catch { /* offline or removed already */ } },
    // Rounds: the other devices are read every 'interval' minutes, the own data written at most that often (10 s after a change)
    timing() { const p = Math.max(1, s.interval) * 60e3; return { exportDelay: 10e3, maxWait: p, poll: p, minGap: p }; },
  });
  return s;
}

module.exports = { deriveKeys, register, store, discover, encrypt, decrypt, newCode, WpError, ITERATIONS };
